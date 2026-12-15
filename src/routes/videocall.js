/**
 * videocall.js -- one-to-one and group video / audio calls on Agora.
 *
 *  app:   GET  /api/v1/vc/config          what I may do right now (limits, minutes left, when it renews)
 *         POST /api/v1/vc/start           {receiverId, type:'video'|'audio'}  -> call + Agora token
 *         POST /api/v1/vc/:id/accept      receiver answers -> Agora token
 *         POST /api/v1/vc/:id/decline
 *         POST /api/v1/vc/:id/end
 *         POST /api/v1/vc/:id/invite      {userId}  add one more person (group call)
 *         POST /api/v1/vc/:id/token       renew my token
 *         GET  /api/v1/vc/:id/status      poll: status, seconds left, people in the call
 *  admin: GET/POST /hq/video-call, /hq/video-call/config, /certificate, /test, /user, /end-all
 *
 * The Agora App Certificate is typed in the dashboard, stored encrypted, and never sent to the app.
 * The old /api/v1/calls routes are not touched.
 */
const express = require('express');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const zlib = require('zlib');
const { v4: uuidv4 } = require('uuid');
const env = require('../config/env');
const { query, run } = require('../db');

const router = express.Router();
const iso = () => new Date().toISOString();
const s = (v, n) => String(v == null ? '' : v).slice(0, n || 200);
const num = (v, d) => { const n = Number(v); return Number.isFinite(n) ? n : d; };

/* ------------------------------------------------------------------ tables + settings */
let ready = null;
function ensureTables() {
  if (ready) return ready;
  ready = (async () => {
    await run('CREATE TABLE IF NOT EXISTS vc_cfg (k TEXT PRIMARY KEY, v TEXT)');
    await run(`CREATE TABLE IF NOT EXISTS vc_calls (
      id TEXT PRIMARY KEY, channel TEXT, caller_id TEXT, call_type TEXT, status TEXT, max_seconds INTEGER,
      created_at TEXT, accepted_at TEXT, ended_at TEXT, seconds INTEGER DEFAULT 0, end_reason TEXT)`);
    await run('CREATE INDEX IF NOT EXISTS idx_vc_calls_caller ON vc_calls(caller_id, created_at)');
    await run('CREATE INDEX IF NOT EXISTS idx_vc_calls_status ON vc_calls(status)');
    await run(`CREATE TABLE IF NOT EXISTS vc_part (
      call_id TEXT NOT NULL, user_id TEXT NOT NULL, uid INTEGER, status TEXT, invited_at TEXT, joined_at TEXT, left_at TEXT,
      PRIMARY KEY (call_id, user_id))`);
    await run('CREATE INDEX IF NOT EXISTS idx_vc_part_user ON vc_part(user_id, status)');
    await run(`CREATE TABLE IF NOT EXISTS vc_user (
      user_id TEXT PRIMARY KEY, blocked INTEGER DEFAULT 0, min_followers INTEGER DEFAULT -1, max_call_minutes INTEGER DEFAULT -1,
      period_max_calls INTEGER DEFAULT -1, period_max_minutes INTEGER DEFAULT -1, updated_at TEXT)`);
  })().catch((e) => { ready = null; console.error('[VC] tables:', e.message); throw e; });
  return ready;
}
ensureTables().catch(() => { });

const DEF = {
  enabled: 1, min_followers: 0, max_call_minutes: 10, ring_seconds: 45, max_participants: 4,
  period_unit: 'day', period_count: 1, period_max_calls: 0, period_max_minutes: 0, anchor: '2026-01-01'
};
async function cfgRaw() {
  await ensureTables();
  const out = {};
  try { for (const x of (await query('SELECT k, v FROM vc_cfg')).rows) out[x.k] = x.v; } catch (_) { }
  return out;
}
async function cfgGet() {
  const raw = await cfgRaw();
  const c = { ...DEF };
  for (const k of Object.keys(DEF)) {
    if (raw[k] === undefined || raw[k] === null) continue;
    c[k] = typeof DEF[k] === 'number' ? (Number(raw[k]) || 0) : String(raw[k]);
  }
  c.app_id = String(raw.app_id || process.env.AGORA_APP_ID || '').trim();
  return c;
}
async function cfgSet(k, v) {
  await ensureTables();
  await run('INSERT INTO vc_cfg (k, v) VALUES ($1, $2) ON CONFLICT (k) DO UPDATE SET v = excluded.v', [k, String(v)]);
}

/* ------------------------------------------------------------------ certificate (encrypted) */
const MASTER = () => process.env.CONTROL_ENCRYPTION_KEY || '';
function enc(text) {
  const k = MASTER();
  if (!k || k.length < 64) return 'plain:' + Buffer.from(text).toString('base64');
  const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', Buffer.from(k, 'hex'), iv);
  const data = Buffer.concat([c.update(text, 'utf8'), c.final()]);
  return 'enc:' + Buffer.concat([iv, c.getAuthTag(), data]).toString('base64');
}
function dec(v) {
  try {
    if (!v) return '';
    if (v.startsWith('plain:')) return Buffer.from(v.slice(6), 'base64').toString('utf8');
    if (v.startsWith('enc:')) {
      const raw = Buffer.from(v.slice(4), 'base64'), d = crypto.createDecipheriv('aes-256-gcm', Buffer.from(MASTER(), 'hex'), raw.subarray(0, 12));
      d.setAuthTag(raw.subarray(12, 28));
      return Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString('utf8');
    }
  } catch (_) { }
  return '';
}
async function getCreds() {
  const raw = await cfgRaw();
  const appId = String(raw.app_id || process.env.AGORA_APP_ID || '').trim();
  const cert = (raw.cert_enc ? dec(raw.cert_enc) : '') || String(process.env.AGORA_APP_CERTIFICATE || '').trim();
  const lk = { url: String(raw.lk_url || '').trim(), key: String(raw.lk_key || '').trim(), secret: raw.lk_secret_enc ? dec(raw.lk_secret_enc) : '' };
  return { appId, cert, fromDashboard: !!raw.cert_enc, provider: raw.provider === 'livekit' ? 'livekit' : 'agora', lk };
}

/* [LIVEKIT] calls can run on Agora (default) or LiveKit. The LiveKit secret stays on the server. */
const lkHost = (u) => String(u || '').replace(/^wss?:\/\//i, '').replace(/\/+$/, '');
function lkJwt(lk, grant, seconds, identity) {
  return jwt.sign({ video: grant, name: String(identity) }, lk.secret, { algorithm: 'HS256', issuer: lk.key, subject: String(identity), expiresIn: Math.max(60, Math.floor(seconds)) });
}
function lkCall(lk, method, body, grant) {
  return new Promise((resolve) => {
    const https = require('https');
    const data = JSON.stringify(body || {});
    const rq = https.request({ host: lkHost(lk.url), path: '/twirp/livekit.RoomService/' + method, method: 'POST', timeout: 10000,
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data), Authorization: 'Bearer ' + lkJwt(lk, grant, 60, 'server') } },
      (r) => { let b = ''; r.on('data', (d) => (b += d)); r.on('end', () => resolve({ status: r.statusCode, body: b })); });
    rq.on('error', (e) => resolve({ status: 0, body: e.message }));
    rq.on('timeout', () => { rq.destroy(); resolve({ status: 0, body: 'timeout' }); });
    rq.write(data); rq.end();
  });
}
function credsOk(cr) { return cr.provider === 'livekit' ? !!(cr.lk && cr.lk.url && cr.lk.key && cr.lk.secret) : !!(cr.appId && cr.cert); }
function access(cr, channel, uid, userId, seconds) {
  if (cr.provider === 'livekit') {
    return { provider: 'livekit', url: cr.lk.url, appId: '', token: lkJwt(cr.lk, { roomJoin: true, room: channel, canPublish: true, canSubscribe: true, canPublishData: true }, seconds, userId) };
  }
  return { provider: 'agora', url: '', appId: cr.appId, token: makeToken(cr.appId, cr.cert, channel, uid, seconds) };
}
function lkEndRoom(cr, room) {
  if (cr.provider === 'livekit' && credsOk(cr)) lkCall(cr.lk, 'DeleteRoom', { room }, { roomCreate: true, roomAdmin: true, room }).catch(() => { });
}
async function lkTest(cr) {
  const lk = cr.lk;
  if (!/^wss:\/\/[a-z0-9.-]+$/i.test(lk.url || '')) return { success: true, ok: false, message: 'The LiveKit URL must look like wss://your-project.livekit.cloud' };
  if (!lk.key) return { success: true, ok: false, message: 'The LiveKit API key is missing.' };
  if (!lk.secret) return { success: true, ok: false, message: 'The LiveKit API secret is missing. Type it and press Save.' };
  const r = await lkCall(lk, 'ListRooms', {}, { roomList: true });
  if (r.status === 200) return { success: true, ok: true, message: 'LiveKit accepted your keys and answered. Calls can use LiveKit.' };
  if (r.status === 401 || r.status === 403) return { success: true, ok: false, message: 'LiveKit refused the keys (key or secret is wrong). Copy them again from LiveKit.' };
  if (r.status === 0) return { success: true, ok: false, message: 'Could not reach LiveKit (' + r.body + '). Check the URL.' };
  return { success: true, ok: false, message: 'LiveKit answered with code ' + r.status + '.' };
}

/* ------------------------------------------------------------------ Agora token (version 007) */
const u16 = (n) => { const b = Buffer.alloc(2); b.writeUInt16LE(n); return b; };
const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32LE(n >>> 0); return b; };
const pstr = (x) => { const b = Buffer.isBuffer(x) ? x : Buffer.from(String(x), 'utf8'); return Buffer.concat([u16(b.length), b]); };
const hmac = (key, msg) => crypto.createHmac('sha256', key).update(msg).digest();

function ownToken(appId, cert, channel, uid, seconds) {
  const issue = Math.floor(Date.now() / 1000);
  const salt = crypto.randomInt(1, 99999999);
  const key = hmac(u32(salt), hmac(u32(issue), cert));
  const uidStr = uid ? String(uid) : '';
  const privs = [[1, seconds], [2, seconds], [3, seconds], [4, seconds]];
  const svc = Buffer.concat([u16(1), u16(privs.length), ...privs.map((p) => Buffer.concat([u16(p[0]), u32(p[1])])), pstr(channel), pstr(uidStr)]);
  const info = Buffer.concat([pstr(appId), u32(issue), u32(seconds), u32(salt), u16(1), svc]);
  const sig = hmac(key, info);
  return '007' + zlib.deflateSync(Buffer.concat([pstr(sig), info])).toString('base64');
}
function libToken(appId, cert, channel, uid, seconds) {
  let lib; try { lib = require('agora-token'); } catch (_) { return null; }
  try { return lib.RtcTokenBuilder.buildTokenWithUid(appId, cert, channel, uid, lib.RtcRole.PUBLISHER, seconds, seconds); } catch (e) { return null; }
}
function makeToken(appId, cert, channel, uid, seconds) {
  seconds = Math.max(60, Math.min(86400, Math.floor(seconds)));
  return libToken(appId, cert, channel, uid, seconds) || ownToken(appId, cert, channel, uid, seconds);
}
/* reads a 007 token back so the dashboard test can check the layout */
function parseToken(tok) {
  const raw = zlib.inflateSync(Buffer.from(String(tok).slice(3), 'base64'));
  let p = 0; const rd16 = () => { const v = raw.readUInt16LE(p); p += 2; return v; }; const rd32 = () => { const v = raw.readUInt32LE(p); p += 4; return v; };
  const rdS = () => { const n = rd16(); const v = raw.subarray(p, p + n).toString('utf8'); p += n; return v; };
  rdS(); const appId = rdS(); rd32(); const expire = rd32(); rd32(); const n = rd16();
  const services = [];
  for (let i = 0; i < n; i++) {
    const type = rd16(); const np = rd16(); const pr = [];
    for (let j = 0; j < np; j++) { const k = rd16(); const v = rd32(); pr.push(k + ':' + v); }
    const ch = rdS(); const uid = rdS();
    services.push({ type, privileges: pr.join(','), channel: ch, uid });
  }
  return { appId, expire, services };
}

/* ------------------------------------------------------------------ helpers */
function authUser(req, res, next) {
  const h = req.headers.authorization || '';
  if (!h.startsWith('Bearer ')) return res.status(401).json({ success: false, error: 'AUTH_REQUIRED' });
  try { req.userId = String(jwt.verify(h.slice(7), env.jwt.secret).sub); next(); }
  catch (_) { return res.status(401).json({ success: false, error: 'INVALID_SESSION' }); }
}
const fail = (res, code, error, message, extra) => res.status(code).json({ success: false, error, message, ...(extra || {}) });

function uidFor(userId) {
  const h = crypto.createHash('md5').update(String(userId)).digest();
  const n = h.readUInt32BE(0) & 0x7fffffff;
  return n === 0 ? 1 : n;
}
async function userCard(id) {
  try {
    const r = await query('SELECT * FROM users WHERE id=$1 LIMIT 1', [id]);
    if (!r.rows.length) return null;
    const u = r.rows[0];
    return { id: String(u.id), username: u.username || '', name: [u.first_name, u.surname].filter(Boolean).join(' ') || u.username || 'Someone', photo: u.profile_photo_url || '' };
  } catch (e) { console.error('[VIDEO-CALL] userCard:', e.message); return null; }
}
async function followers(userId) {
  try { return Number((await query('SELECT COUNT(*) AS n FROM follows WHERE following_id=$1', [userId])).rows[0].n || 0); } catch (_) { return 0; }
}
async function override(userId) {
  try { const r = await query('SELECT * FROM vc_user WHERE user_id=$1 LIMIT 1', [userId]); return r.rows[0] || null; } catch (_) { return null; }
}
/* the limit that applies to one person: their own number when set (not -1), else the global one */
function pick(ov, key, glob) { return ov && ov[key] !== undefined && ov[key] !== null && Number(ov[key]) >= 0 ? Number(ov[key]) : glob; }

/* the current renewal window: hours / days / months / years counted from the anchor date */
function windowOf(c, now) {
  const anchor = new Date(String(c.anchor || '2026-01-01') + 'T00:00:00Z');
  const a = isNaN(anchor.getTime()) ? new Date('2026-01-01T00:00:00Z') : anchor;
  const n = Math.max(1, Math.floor(c.period_count || 1));
  const unit = c.period_unit;
  if (unit === 'hour' || unit === 'day') {
    const len = n * (unit === 'hour' ? 3600e3 : 86400e3);
    const k = Math.max(0, Math.floor((now - a.getTime()) / len));
    return { start: new Date(a.getTime() + k * len), next: new Date(a.getTime() + (k + 1) * len) };
  }
  const step = n * (unit === 'year' ? 12 : 1);
  const months = (now2 => (now2.getUTCFullYear() - a.getUTCFullYear()) * 12 + now2.getUTCMonth() - a.getUTCMonth())(new Date(now));
  let k = Math.max(0, Math.floor(months / step));
  const at = (kk) => new Date(Date.UTC(a.getUTCFullYear(), a.getUTCMonth() + kk * step, a.getUTCDate()));
  if (at(k).getTime() > now) k = Math.max(0, k - 1);
  return { start: at(k), next: at(k + 1) };
}
async function limitsFor(userId, c) {
  const ov = await override(userId);
  const L = {
    blocked: !!(ov && Number(ov.blocked) === 1),
    minFollowers: pick(ov, 'min_followers', c.min_followers),
    maxCallMinutes: pick(ov, 'max_call_minutes', c.max_call_minutes),
    maxCalls: pick(ov, 'period_max_calls', c.period_max_calls),
    maxMinutes: pick(ov, 'period_max_minutes', c.period_max_minutes)
  };
  const w = windowOf(c, Date.now());
  let used = { n: 0, sec: 0 };
  try {
    const r = await query('SELECT COUNT(*) AS n, COALESCE(SUM(seconds),0) AS sec FROM vc_calls WHERE caller_id=$1 AND accepted_at IS NOT NULL AND created_at >= $2', [userId, w.start.toISOString()]);
    used = { n: Number(r.rows[0].n || 0), sec: Number(r.rows[0].sec || 0) };
  } catch (_) { }
  L.usedCalls = used.n; L.usedMinutes = Math.floor(used.sec / 60); L.usedSeconds = used.sec;
  L.renewsAt = w.next.toISOString();
  L.secondsLeftInPeriod = L.maxMinutes > 0 ? Math.max(0, L.maxMinutes * 60 - used.sec) : null;
  L.callsLeft = L.maxCalls > 0 ? Math.max(0, L.maxCalls - used.n) : null;
  L.perCallSeconds = Math.max(60, Math.min(14400, (L.maxCallMinutes > 0 ? L.maxCallMinutes : 240) * 60));
  if (L.secondsLeftInPeriod !== null) L.perCallSeconds = Math.min(L.perCallSeconds, L.secondsLeftInPeriod);
  return L;
}
function renewText(iso2) {
  try { return new Date(iso2).toUTCString().replace(' GMT', ' UTC'); } catch (_) { return iso2; }
}

/* ------------------------------------------------------------------ push + live events */
async function push(userId, data, ttlMs) {
  try {
    const fcm = require('../services/fcm');
    if (!(await fcm.initFCM())) return;
    const { getMessaging } = require('firebase-admin/messaging');
    const r = await query('SELECT token FROM device_tokens WHERE user_id=$1 AND active=1 UNION SELECT token FROM account_push_tokens WHERE user_id=$1 AND active=1', [userId]);
    if (!r.rows.length) return;
    const strData = Object.fromEntries(Object.entries(data).map(([k, v]) => [k, String(v == null ? '' : v)]));
    await getMessaging().sendEachForMulticast({ tokens: r.rows.map((x) => x.token), android: { priority: 'high', ttl: ttlMs || 45000 }, data: strData });
  } catch (e) { console.error('[VC push]', e.message); }
}
function live(userId, payload) {
  try { const rt = require('../websocket/realtime'); if (rt.isOnline(userId)) rt.sendToUser(userId, payload); } catch (_) { }
}

async function parts(callId) {
  return (await query('SELECT user_id, uid, status FROM vc_part WHERE call_id=$1', [callId])).rows;
}
async function loadCall(id) {
  const r = await query('SELECT * FROM vc_calls WHERE id=$1 LIMIT 1', [id]);
  return r.rows[0] || null;
}
async function busy(userId) {
  const r = await query(
    `SELECT 1 FROM vc_part p JOIN vc_calls c ON c.id = p.call_id
     WHERE p.user_id=$1 AND p.status IN ('ringing','joined') AND c.status IN ('ringing','active') AND c.created_at >= $2 LIMIT 1`,
    [userId, new Date(Date.now() - 4 * 3600e3).toISOString()]);
  return r.rows.length > 0;
}

/* close a call exactly once and tell everybody */
async function finalize(call, reason) {
  const now = iso();
  let seconds = 0;
  if (call.accepted_at) seconds = Math.max(0, Math.min(Number(call.max_seconds) || 0, Math.floor((Date.now() - new Date(call.accepted_at).getTime()) / 1000)));
  const status = call.status === 'ringing' ? (reason === 'declined' ? 'declined' : reason === 'cancelled' ? 'cancelled' : 'missed') : 'ended';
  const r = await run("UPDATE vc_calls SET status=$1, ended_at=$2, seconds=$3, end_reason=$4 WHERE id=$5 AND status IN ('ringing','active')", [status, now, seconds, reason, call.id]);
  const changed = r && (r.rowsAffected !== undefined ? r.rowsAffected : r.changes !== undefined ? r.changes : 1);
  if (!changed) return false;
  try { lkEndRoom(await getCreds(), call.channel); } catch (_) { }
  await run("UPDATE vc_part SET status=CASE WHEN status='joined' THEN 'left' ELSE 'missed' END, left_at=$1 WHERE call_id=$2 AND status IN ('ringing','joined')", [now, call.id]);
  const all = await parts(call.id);
  for (const p of all) {
    live(String(p.user_id), { type: 'VC_ENDED', callId: call.id, reason });
    push(String(p.user_id), { type: 'VC_CANCEL', callId: call.id, reason }, 30000);
  }
  return true;
}

/* [RINGING] the receiver's phone tells the server it is really ringing, so the caller can show "Ringing" */
const ringingSeen = new Map();

/* ------------------------------------------------------------------ app routes */
router.get('/config', authUser, async (req, res) => {
  try {
    const c = await cfgGet(); const L = await limitsFor(req.userId, c);
    const my = await followers(req.userId);
    let can = true, reason = '';
    if (!c.enabled) { can = false; reason = 'Video calls are switched off right now.'; }
    else if (L.blocked) { can = false; reason = 'Video calls are not available on your account.'; }
    else if (my < L.minFollowers) { can = false; reason = 'You need at least ' + L.minFollowers + ' followers to make video calls. You have ' + my + '.'; }
    else if (L.callsLeft === 0) { can = false; reason = 'You used all your video calls for now. They renew on ' + renewText(L.renewsAt) + '.'; }
    else if (L.secondsLeftInPeriod === 0) { can = false; reason = 'You used all your video call minutes for now. They renew on ' + renewText(L.renewsAt) + '.'; }
    res.json({ success: true, enabled: !!c.enabled, canCall: can, reason, appId: c.app_id, provider: (await getCreds()).provider, ringSeconds: c.ring_seconds,
      maxCallMinutes: Math.floor(L.perCallSeconds / 60), minFollowers: L.minFollowers, myFollowers: my,
      usage: { usedMinutes: L.usedMinutes, usedCalls: L.usedCalls, maxMinutes: L.maxMinutes, maxCalls: L.maxCalls, renewsAt: L.renewsAt } });
  } catch (e) { console.error('[VC config]', e.message); res.status(500).json({ success: false, error: 'SERVER_ERROR' }); }
});

router.post('/start', authUser, async (req, res) => {
  try {
    const me = req.userId; const receiverId = s(req.body.receiverId, 80); const type = req.body.type === 'audio' ? 'audio' : 'video';
    if (!receiverId || receiverId === me) return fail(res, 400, 'BAD_REQUEST', 'Choose someone to call.');
    const c = await cfgGet();
    if (!c.enabled) return fail(res, 403, 'CALLS_OFF', 'Video calls are switched off right now.');
    const cr = await getCreds();
    if (!credsOk(cr)) return fail(res, 503, 'NOT_READY', 'Video calls are not set up yet.');
    const L = await limitsFor(me, c);
    if (L.blocked) return fail(res, 403, 'CALLS_BLOCKED', 'Video calls are not available on your account.');
    const my = await followers(me);
    if (my < L.minFollowers) return fail(res, 403, 'NEED_FOLLOWERS', 'You need at least ' + L.minFollowers + ' followers to make video calls. You have ' + my + '.');
    if (L.callsLeft === 0) return fail(res, 403, 'QUOTA_CALLS', 'You used all your video calls for now. They renew on ' + renewText(L.renewsAt) + '.', { renewsAt: L.renewsAt });
    if (L.secondsLeftInPeriod !== null && L.secondsLeftInPeriod < 60) return fail(res, 403, 'QUOTA_MINUTES', 'You used all your video call minutes for now. They renew on ' + renewText(L.renewsAt) + '.', { renewsAt: L.renewsAt });
    const recent = await query('SELECT COUNT(*) AS n FROM vc_calls WHERE caller_id=$1 AND created_at >= $2', [me, new Date(Date.now() - 60e3).toISOString()]);
    if (Number(recent.rows[0].n || 0) >= 8) return fail(res, 429, 'SLOW_DOWN', 'Too many calls in a minute. Please wait a little.');
    const other = await userCard(receiverId);
    if (!other) return fail(res, 404, 'NOT_FOUND', 'That person was not found.');
    try {
      const b = await query('SELECT 1 FROM blocks WHERE (blocker_id=$1 AND blocked_id=$2) OR (blocker_id=$2 AND blocked_id=$1) LIMIT 1', [me, receiverId]);
      if (b.rows.length) return fail(res, 403, 'BLOCKED', 'You cannot call this person.');
    } catch (_) { }
    if (await busy(me)) return fail(res, 409, 'ALREADY_IN_CALL', 'You are already in a call.');
    if (await busy(receiverId)) return fail(res, 409, 'BUSY', other.name + ' is on another call.');

    const id = uuidv4(); const channel = 'c' + id.replace(/-/g, '').slice(0, 24); const now = iso();
    await run('INSERT INTO vc_calls (id, channel, caller_id, call_type, status, max_seconds, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7)', [id, channel, me, type, 'ringing', L.perCallSeconds, now]);
    const myUid = uidFor(me); let rUid = uidFor(receiverId); if (rUid === myUid) rUid = (rUid % 2147483000) + 7;
    await run('INSERT INTO vc_part (call_id, user_id, uid, status, invited_at, joined_at) VALUES ($1,$2,$3,$4,$5,$6)', [id, me, myUid, 'joined', now, now]);
    await run('INSERT INTO vc_part (call_id, user_id, uid, status, invited_at) VALUES ($1,$2,$3,$4,$5)', [id, receiverId, rUid, 'ringing', now]);

    const meCard = await userCard(me);
    const ring = {
      type: 'VC_INCOMING', callId: id, channel, callType: type, callerId: me, callerName: meCard ? meCard.name : 'Someone',
      callerPhoto: meCard ? meCard.photo : '', ringSeconds: c.ring_seconds,
      title: (meCard ? meCard.name : 'Someone') + ' is calling you', body: type === 'audio' ? 'Incoming voice call' : 'Incoming video call'
    };
    live(receiverId, ring);
    push(receiverId, ring, (c.ring_seconds + 5) * 1000);

    const acc = access(cr, channel, myUid, me, c.ring_seconds + L.perCallSeconds + 60);
    const token = acc.token;
    console.log('[VC-LOG] start provider=' + acc.provider + (acc.provider === 'agora' ? ' appId=' + String(acc.appId).slice(0, 4) + '...' + String(acc.appId).slice(-4) : ' url=' + acc.url));
    res.status(201).json({ success: true, call: { id, channel, uid: myUid, token, appId: acc.appId, provider: acc.provider, url: acc.url, type, maxSeconds: L.perCallSeconds, ringSeconds: c.ring_seconds }, receiver: other });
  } catch (e) { console.error('[VC start]', e.message); res.status(500).json({ success: false, error: 'SERVER_ERROR', message: 'Could not start the call.' }); }
});

router.post('/:id/accept', authUser, async (req, res) => {
  try {
    const call = await loadCall(s(req.params.id, 80));
    if (!call) return fail(res, 404, 'NOT_FOUND', 'Call not found.');
    if (!['ringing', 'active'].includes(call.status)) return fail(res, 410, 'CALL_ENDED', 'This call has ended.');
    const p = (await query('SELECT * FROM vc_part WHERE call_id=$1 AND user_id=$2', [call.id, req.userId])).rows[0];
    if (!p) return fail(res, 403, 'NOT_INVITED', 'This call is not for you.');
    const cr = await getCreds();
    if (!credsOk(cr)) return fail(res, 503, 'NOT_READY', 'Video calls are not set up yet.');
    const now = iso();
    if (call.status === 'ringing') await run("UPDATE vc_calls SET status='active', accepted_at=$1 WHERE id=$2 AND status='ringing'", [now, call.id]);
    await run("UPDATE vc_part SET status='joined', joined_at=$1 WHERE call_id=$2 AND user_id=$3", [now, call.id, req.userId]);
    const fresh = await loadCall(call.id);
    const left = Math.max(60, Math.floor(Number(fresh.max_seconds) - (Date.now() - new Date(fresh.accepted_at || now).getTime()) / 1000));
    const acc = access(cr, call.channel, Number(p.uid), req.userId, left + 30);
    const token = acc.token;
    for (const o of await parts(call.id)) if (String(o.user_id) !== req.userId) live(String(o.user_id), { type: 'VC_ACCEPTED', callId: call.id, userId: req.userId });
    res.json({ success: true, call: { id: call.id, channel: call.channel, uid: Number(p.uid), token, appId: acc.appId, provider: acc.provider, url: acc.url, type: call.call_type, maxSeconds: left } });
  } catch (e) { console.error('[VC accept]', e.message); res.status(500).json({ success: false, error: 'SERVER_ERROR' }); }
});

router.post('/:id/decline', authUser, async (req, res) => {
  try {
    const call = await loadCall(s(req.params.id, 80));
    if (!call) return res.json({ success: true });
    await run("UPDATE vc_part SET status='declined', left_at=$1 WHERE call_id=$2 AND user_id=$3 AND status='ringing'", [iso(), call.id, req.userId]);
    const left = (await parts(call.id)).filter((p) => ['ringing', 'joined'].includes(p.status) && String(p.user_id) !== String(call.caller_id));
    if (call.status === 'ringing' && !left.length) await finalize(call, 'declined');
    res.json({ success: true });
  } catch (e) { res.status(500).json({ success: false, error: 'SERVER_ERROR' }); }
});

router.post('/:id/end', authUser, async (req, res) => {
  try {
    const call = await loadCall(s(req.params.id, 80));
    if (!call) return res.json({ success: true });
    const mine = (await parts(call.id)).find((p) => String(p.user_id) === req.userId);
    if (!mine) return fail(res, 403, 'NOT_YOURS', 'This call is not yours.');
    if (call.status === 'ringing' && String(call.caller_id) === req.userId) { await finalize(call, 'cancelled'); return res.json({ success: true }); }
    await run("UPDATE vc_part SET status='left', left_at=$1 WHERE call_id=$2 AND user_id=$3 AND status='joined'", [iso(), call.id, req.userId]);
    const still = (await parts(call.id)).filter((p) => p.status === 'joined');
    if (still.length <= 1) await finalize(call, 'hangup');
    res.json({ success: true });
  } catch (e) { res.status(500).json({ success: false, error: 'SERVER_ERROR' }); }
});

router.post('/:id/invite', authUser, async (req, res) => {
  try {
    const call = await loadCall(s(req.params.id, 80));
    if (!call || !['ringing', 'active'].includes(call.status)) return fail(res, 410, 'CALL_ENDED', 'This call has ended.');
    const c = await cfgGet();
    const all = await parts(call.id);
    if (!all.some((p) => String(p.user_id) === req.userId && p.status === 'joined')) return fail(res, 403, 'NOT_IN_CALL', 'Join the call first.');
    if (all.filter((p) => ['joined', 'ringing'].includes(p.status)).length >= c.max_participants) return fail(res, 403, 'FULL', 'The call is full (' + c.max_participants + ' people).');
    const uid2 = s(req.body.userId, 80); const who = await userCard(uid2);
    if (!who) return fail(res, 404, 'NOT_FOUND', 'That person was not found.');
    if (all.some((p) => String(p.user_id) === uid2 && ['joined', 'ringing'].includes(p.status))) return fail(res, 409, 'ALREADY', 'Already in this call.');
    if (await busy(uid2)) return fail(res, 409, 'BUSY', who.name + ' is on another call.');
    let u = uidFor(uid2); while (all.some((p) => Number(p.uid) === u)) u = (u % 2147483000) + 11;
    await run('INSERT INTO vc_part (call_id, user_id, uid, status, invited_at) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (call_id, user_id) DO UPDATE SET status=excluded.status, invited_at=excluded.invited_at, uid=excluded.uid', [call.id, uid2, u, 'ringing', iso()]);
    const meCard = await userCard(req.userId);
    const ring = { type: 'VC_INCOMING', callId: call.id, channel: call.channel, callType: call.call_type, callerId: req.userId, callerName: meCard ? meCard.name : 'Someone',
      callerPhoto: meCard ? meCard.photo : '', ringSeconds: c.ring_seconds, title: (meCard ? meCard.name : 'Someone') + ' is calling you', body: 'Group call' };
    live(uid2, ring); push(uid2, ring, (c.ring_seconds + 5) * 1000);
    res.json({ success: true });
  } catch (e) { res.status(500).json({ success: false, error: 'SERVER_ERROR' }); }
});

router.post('/:id/token', authUser, async (req, res) => {
  try {
    const call = await loadCall(s(req.params.id, 80));
    if (!call || call.status !== 'active') return fail(res, 410, 'CALL_ENDED', 'This call has ended.');
    const p = (await query("SELECT uid FROM vc_part WHERE call_id=$1 AND user_id=$2 AND status='joined'", [call.id, req.userId])).rows[0];
    if (!p) return fail(res, 403, 'NOT_IN_CALL', 'Not in this call.');
    const left = Math.floor(Number(call.max_seconds) - (Date.now() - new Date(call.accepted_at).getTime()) / 1000);
    if (left < 20) return fail(res, 410, 'TIME_UP', 'Time is up.');
    const cr = await getCreds();
    res.json({ success: true, token: access(cr, call.channel, Number(p.uid), req.userId, left + 30).token });
  } catch (e) { res.status(500).json({ success: false, error: 'SERVER_ERROR' }); }
});

router.post('/:id/ringing', authUser, async (req, res) => {
  try {
    const call = await loadCall(s(req.params.id, 80));
    if (!call || call.status !== 'ringing' || String(call.caller_id) === req.userId) return res.json({ success: true });
    const mine = (await parts(call.id)).find((p) => String(p.user_id) === req.userId);
    if (!mine) return res.json({ success: true });
    const now = Date.now(); for (const [k, v] of ringingSeen) if (now - v > 600000) ringingSeen.delete(k);
    ringingSeen.set(call.id, now);
    live(String(call.caller_id), { type: 'VC_RINGING', callId: call.id });
    res.json({ success: true });
  } catch (e) { res.status(500).json({ success: false, error: 'SERVER_ERROR' }); }
});

router.get('/:id/status', authUser, async (req, res) => {
  try {
    const call = await loadCall(s(req.params.id, 80));
    if (!call) return fail(res, 404, 'NOT_FOUND', 'Call not found.');
    const all = await parts(call.id);
    if (!all.some((p) => String(p.user_id) === req.userId)) return fail(res, 403, 'NOT_YOURS', 'Not your call.');
    const left = call.accepted_at ? Math.max(0, Math.floor(Number(call.max_seconds) - (Date.now() - new Date(call.accepted_at).getTime()) / 1000)) : Number(call.max_seconds);
    res.json({ success: true, status: call.status, reason: call.end_reason || '', ringing: ringingSeen.has(call.id), secondsLeft: left,
      people: all.map((p) => ({ userId: String(p.user_id), uid: Number(p.uid), status: p.status })) });
  } catch (e) { res.status(500).json({ success: false, error: 'SERVER_ERROR' }); }
});

/* ------------------------------------------------------------------ housekeeping: time limit, nobody answered */
async function tick() {
  try {
    await ensureTables();
    const c = await cfgGet();
    const act = await query("SELECT * FROM vc_calls WHERE status='active'");
    for (const k of act.rows) {
      const el = (Date.now() - new Date(k.accepted_at).getTime()) / 1000;
      if (el >= Number(k.max_seconds) + 3) await finalize(k, 'time_limit');
      else if (el > 6 * 3600) await finalize(k, 'stale');
    }
    const rin = await query("SELECT * FROM vc_calls WHERE status='ringing'");
    for (const k of rin.rows) if ((Date.now() - new Date(k.created_at).getTime()) / 1000 > c.ring_seconds + 8) await finalize(k, 'missed');
  } catch (e) { console.error('[VC tick]', e.message); }
}
setInterval(tick, 10 * 1000).unref();

/* ------------------------------------------------------------------ dashboard */
function admin(r, { adminAuth, wrap, audit }) {
  async function summary() {
    await ensureTables();
    const c = await cfgGet(); const creds = await getCreds();
    const day = new Date(); day.setUTCHours(0, 0, 0, 0);
    const mon = new Date(Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), 1));
    const q1 = async (sql, a) => { try { return (await query(sql, a)).rows[0] || {}; } catch (_) { return {}; } };
    const today = await q1("SELECT COUNT(*) AS n FROM vc_calls WHERE accepted_at IS NOT NULL AND created_at >= $1", [day.toISOString()]);
    const month = await q1("SELECT COUNT(*) AS n, COALESCE(SUM(seconds),0) AS sec FROM vc_calls WHERE accepted_at IS NOT NULL AND created_at >= $1", [mon.toISOString()]);
    const active = await q1("SELECT COUNT(*) AS n FROM vc_calls WHERE status IN ('ringing','active')");
    let recent = [];
    try {
      recent = (await query(`SELECT c.id, c.call_type, c.status, c.seconds, c.created_at, c.end_reason, u.username AS caller
        FROM vc_calls c LEFT JOIN users u ON u.id = c.caller_id ORDER BY c.created_at DESC LIMIT 15`)).rows;
    } catch (_) { }
    return { config: c, credentials: { provider: creds.provider, lkUrl: creds.lk.url, lkKey: creds.lk.key, lkHasSecret: !!creds.lk.secret, appId: creds.appId, hasCertificate: !!creds.cert, certTail: creds.cert ? creds.cert.slice(-4) : '', source: creds.fromDashboard ? 'dashboard' : (creds.cert ? 'server settings (old)' : 'none') },
      stats: { callsToday: Number(today.n || 0), callsMonth: Number(month.n || 0), minutesMonth: Math.floor(Number(month.sec || 0) / 60), activeNow: Number(active.n || 0) },
      recent, renewsAt: windowOf(c, Date.now()).next.toISOString() };
  }

  r.get('/hq/video-call', adminAuth, wrap(async (req, res) => { res.json({ success: true, ...(await summary()) }); }));

  r.post('/hq/video-call/config', adminAuth, wrap(async (req, res) => {
    const RANGES = { enabled: [0, 1], min_followers: [0, 100000000], max_call_minutes: [1, 240], ring_seconds: [10, 120], max_participants: [2, 12],
      period_count: [1, 3650], period_max_calls: [0, 100000], period_max_minutes: [0, 1000000] };
    for (const k of Object.keys(RANGES)) {
      if (req.body[k] === undefined || req.body[k] === '') continue;
      const v = parseInt(req.body[k], 10); if (!Number.isFinite(v)) continue;
      await cfgSet(k, Math.max(RANGES[k][0], Math.min(RANGES[k][1], v)));
    }
    if (req.body.period_unit !== undefined && ['hour', 'day', 'month', 'year'].includes(String(req.body.period_unit))) await cfgSet('period_unit', String(req.body.period_unit));
    if (req.body.anchor !== undefined && /^\d{4}-\d{2}-\d{2}$/.test(String(req.body.anchor))) await cfgSet('anchor', String(req.body.anchor));
    await audit(req, 'VIDEO_CALL_CONFIG', 'video_call', 'config', req.body, 'config');
    res.json({ success: true, ...(await summary()) });
  }));

  r.post('/hq/video-call/certificate', adminAuth, wrap(async (req, res) => {
    const appId = s(req.body.app_id, 64).trim(); const cert = s(req.body.certificate, 128).trim();
    if (appId) { if (!/^[0-9a-fA-F]{32}$/.test(appId)) return res.status(400).json({ success: false, error: 'The App ID must be 32 letters and numbers.' }); await cfgSet('app_id', appId.toLowerCase()); }
    if (cert) { if (!/^[0-9a-fA-F]{32}$/.test(cert)) return res.status(400).json({ success: false, error: 'The Certificate must be 32 letters and numbers. Copy it again from the Agora console.' }); await cfgSet('cert_enc', enc(cert.toLowerCase())); }
    await audit(req, 'VIDEO_CALL_CERT', 'video_call', 'certificate', { appIdChanged: !!appId, certChanged: !!cert }, 'config');
    res.json({ success: true, ...(await summary()) });
  }));

  /* [LIVEKIT] keys and provider switch */
  r.post('/hq/video-call/livekit', adminAuth, wrap(async (req, res) => {
    let url = s(req.body.lk_url, 200).trim().replace(/\/+$/, ''); const key = s(req.body.lk_key, 80).trim(); const secret = s(req.body.lk_secret, 200).trim();
    if (url) { if (!/^wss:\/\/[a-z0-9.-]+$/i.test(url)) return res.status(400).json({ success: false, error: 'The URL must look like wss://your-project.livekit.cloud' }); await cfgSet('lk_url', url); }
    if (key) { if (!/^[A-Za-z0-9_-]{3,80}$/.test(key)) return res.status(400).json({ success: false, error: 'The API key has letters and numbers only.' }); await cfgSet('lk_key', key); }
    if (secret) { if (!/^[A-Za-z0-9_+\/=-]{20,200}$/.test(secret)) return res.status(400).json({ success: false, error: 'The API secret looks wrong. Copy it again from LiveKit.' }); await cfgSet('lk_secret_enc', enc(secret)); }
    await audit(req, 'VIDEO_CALL_LIVEKIT', 'video_call', 'livekit', { url: !!url, key: !!key, secret: !!secret }, 'config');
    res.json({ success: true, ...(await summary()) });
  }));
  r.post('/hq/video-call/provider', adminAuth, wrap(async (req, res) => {
    const p = req.body.provider === 'livekit' ? 'livekit' : 'agora';
    await cfgSet('provider', p);
    await audit(req, 'VIDEO_CALL_PROVIDER', 'video_call', 'provider', { provider: p }, 'config');
    res.json({ success: true, ...(await summary()) });
  }));

  /* checks what can be checked without a real call: format, token creation, and (when installed) Agora's own library */
  r.post('/hq/video-call/test', adminAuth, wrap(async (req, res) => {
    const cr0 = await getCreds();
    if (cr0.provider === 'livekit') return res.json(await lkTest(cr0));
    const { appId, cert } = cr0; const lines = [];
    if (!/^[0-9a-f]{32}$/i.test(appId)) return res.json({ success: true, ok: false, message: 'The App ID is missing or not 32 letters and numbers.' });
    lines.push('App ID looks right');
    if (!cert) return res.json({ success: true, ok: false, message: 'No Certificate saved yet. Type it above and press Save.' });
    if (!/^[0-9a-f]{32}$/i.test(cert)) return res.json({ success: true, ok: false, message: 'The saved Certificate is not 32 letters and numbers.' });
    lines.push('Certificate looks right');
    try {
      const mine = ownToken(appId, cert, 'test-channel', 12345, 600); const p = parseToken(mine);
      if (p.appId !== appId || p.services.length !== 1 || p.services[0].channel !== 'test-channel') throw new Error('own token did not read back');
      lines.push('Call token created and read back');
      const lib = libToken(appId, cert, 'test-channel', 12345, 600);
      if (lib) {
        const q = parseToken(lib);
        if (q.services[0].privileges !== p.services[0].privileges || q.services[0].uid !== p.services[0].uid || q.expire !== p.expire) lines.push('NOTE: Agora\'s official library makes a slightly different token. The server will use the official one.');
        else lines.push('Matches Agora\'s official library');
      } else lines.push('Agora\'s official library is not installed here (built-in token maker is used)');
    } catch (e) { return res.json({ success: true, ok: false, message: 'Token test failed: ' + e.message }); }
    res.json({ success: true, ok: true, message: lines.join(' · ') + '. Everything the server can check is correct. The final proof is the first real call between two phones.' });
  }));

  r.get('/hq/video-call/user', adminAuth, wrap(async (req, res) => {
    await ensureTables();
    const q = s(req.query.q, 60).trim().replace(/^@/, '');
    const u = (await query('SELECT id, username, first_name, surname FROM users WHERE LOWER(username)=LOWER($1) LIMIT 1', [q])).rows[0];
    if (!u) return res.status(404).json({ success: false, error: 'No user with that username.' });
    const c = await cfgGet(); const L = await limitsFor(String(u.id), c); const ov = (await override(String(u.id))) || {};
    res.json({ success: true, user: { id: String(u.id), username: u.username, name: [u.first_name, u.surname].filter(Boolean).join(' ') },
      override: { blocked: Number(ov.blocked || 0), min_followers: num(ov.min_followers, -1), max_call_minutes: num(ov.max_call_minutes, -1), period_max_calls: num(ov.period_max_calls, -1), period_max_minutes: num(ov.period_max_minutes, -1) },
      usage: { usedCalls: L.usedCalls, usedMinutes: L.usedMinutes, renewsAt: L.renewsAt }, followers: await followers(String(u.id)) });
  }));

  r.post('/hq/video-call/user', adminAuth, wrap(async (req, res) => {
    await ensureTables();
    const id = s(req.body.userId, 80); if (!id) return res.status(400).json({ success: false, error: 'userId required' });
    const n = (k) => { const v = parseInt(req.body[k], 10); return Number.isFinite(v) ? Math.max(-1, Math.min(1000000, v)) : -1; };
    await run(`INSERT INTO vc_user (user_id, blocked, min_followers, max_call_minutes, period_max_calls, period_max_minutes, updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7)
      ON CONFLICT (user_id) DO UPDATE SET blocked=excluded.blocked, min_followers=excluded.min_followers, max_call_minutes=excluded.max_call_minutes,
      period_max_calls=excluded.period_max_calls, period_max_minutes=excluded.period_max_minutes, updated_at=excluded.updated_at`,
      [id, String(req.body.blocked) === '1' ? 1 : 0, n('min_followers'), n('max_call_minutes'), n('period_max_calls'), n('period_max_minutes'), iso()]);
    await audit(req, 'VIDEO_CALL_USER', 'user', id, req.body, 'config');
    res.json({ success: true });
  }));

  r.post('/hq/video-call/end-all', adminAuth, wrap(async (req, res) => {
    await ensureTables();
    let n = 0;
    for (const k of (await query("SELECT * FROM vc_calls WHERE status IN ('ringing','active')")).rows) { if (await finalize(k, 'admin')) n++; }
    await audit(req, 'VIDEO_CALL_END_ALL', 'video_call', 'all', { ended: n }, 'config');
    res.json({ success: true, ended: n });
  }));
}

module.exports = { router, admin, tick, _H: { ownToken, parseToken, windowOf, makeToken } };
