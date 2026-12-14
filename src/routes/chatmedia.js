/**
 * chatmedia.js -- photos, videos and voice notes inside chats (mounted by chat-live.js at /api/v1/chat/live/media)
 *
 *  GET  /info          limits + the "temporary" notice shown to users
 *  POST /upload-url    step 1: signed link straight to storage (checks type, size, length, membership)
 *  POST /send          step 2: after the upload, create the chat message (live + push, like a text message)
 *  GET  /file/:id      redirect to the real file (cleared files answer 410)
 *  POST /delete        sender removes one of their own messages for everybody (text or media)
 *  admin: GET /hq/chat-media, POST /hq/chat-media/wipe, POST /hq/chat-media/config
 * Plain text sending (chat-live /send) is not touched at all.
 */
const express = require('express');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const { v4: uuidv4 } = require('uuid');
const env = require('../config/env');
const { query, run } = require('../db');
const realtime = require('../websocket/realtime');

const router = express.Router();

const MB = 1024 * 1024;
const LIMITS = {
  image: { maxBytes: 12 * MB, maxMs: 0, types: ['image/jpeg', 'image/png', 'image/webp'], label: 'Photo', body: '📷 Photo' },
  video: { maxBytes: 100 * MB, maxMs: 5 * 60 * 1000, types: ['video/mp4', 'video/quicktime', 'video/webm'], label: 'Video', body: '🎬 Video' },
  voice: { maxBytes: 3 * MB, maxMs: 125 * 1000, types: ['audio/mp4', 'audio/aac', 'audio/mpeg', 'audio/ogg', 'audio/webm', 'audio/m4a', 'audio/x-m4a'], label: 'Voice', body: '🎤 Voice message' }
};
const EXT = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'video/mp4': 'mp4', 'video/quicktime': 'mov', 'video/webm': 'webm',
  'audio/mp4': 'm4a', 'audio/m4a': 'm4a', 'audio/x-m4a': 'm4a', 'audio/aac': 'aac', 'audio/mpeg': 'mp3', 'audio/ogg': 'ogg', 'audio/webm': 'webm' };
const CLEARED_TEXT = { voice: 'Voice record cleared', image: 'Photo removed (chat media is temporary)', video: 'Video removed (chat media is temporary)' };
const NOTICE = 'Photos, videos and voice notes in chats are temporary. They are deleted automatically after a while, so save anything important.';

const iso = () => new Date().toISOString();
const s = (v, n) => String(v == null ? '' : v).slice(0, n || 200);
function toIso(v) { if (!v) return null; const t = String(v); return /[zZ]$|[+-]\d\d:?\d\d$/.test(t) ? t : t.replace(' ', 'T') + 'Z'; }

let ready = null;
function ensureTables() {
  if (ready) return ready;
  ready = (async () => {
    await run(`CREATE TABLE IF NOT EXISTS chat_media (
      message_id TEXT PRIMARY KEY, conversation_id TEXT, user_id TEXT, kind TEXT, storage_key TEXT, size INTEGER,
      duration_ms INTEGER, created_at TEXT, cleared_at TEXT)`);
    await run('CREATE INDEX IF NOT EXISTS idx_chat_media_kind ON chat_media(kind, cleared_at)');
    await run('CREATE TABLE IF NOT EXISTS chat_media_cfg (k TEXT PRIMARY KEY, v TEXT)');
    try { await run("ALTER TABLE chat_media ADD COLUMN store TEXT DEFAULT 'main'"); } catch (_) { }
    await run('CREATE TABLE IF NOT EXISTS chat_voice_plays (message_id TEXT NOT NULL, user_id TEXT NOT NULL, plays INTEGER DEFAULT 0, updated_at TEXT, PRIMARY KEY (message_id, user_id))');
  })().catch((e) => { ready = null; console.error('[CHATMEDIA] tables:', e.message); throw e; });
  return ready;
}
ensureTables().catch(() => { });

async function cfgGet() {
  await ensureTables();
  const out = { image_days: 30, video_days: 14, voice_days: 0, enabled: 1, image_enabled: 1, video_enabled: 1, voice_enabled: 1,
    voice_max_seconds: 60, voice_play_limit: 0, image_daily_max: 0, video_daily_max: 0, voice_daily_max: 0, daily_mb: 0 };
  try {
    const r = await query('SELECT k, v FROM chat_media_cfg');
    for (const x of r.rows) if (x.k in out) out[x.k] = Number(x.v) || 0;
  } catch (_) { }
  return out;
}

function authUser(req, res, next) {
  const h = req.headers.authorization || '';
  if (!h.startsWith('Bearer ')) return res.status(401).json({ success: false, error: 'AUTH_REQUIRED' });
  try { req.userId = String(jwt.verify(h.slice(7), env.jwt.secret).sub); next(); }
  catch (_) { return res.status(401).json({ success: false, error: 'INVALID_SESSION' }); }
}
async function isMember(convId, userId) {
  const r = await query('SELECT 1 FROM conversation_members WHERE conversation_id=$1 AND user_id=$2 LIMIT 1', [convId, userId]);
  return r.rows.length > 0;
}
async function otherMembers(convId, userId) {
  const r = await query('SELECT user_id FROM conversation_members WHERE conversation_id=$1 AND user_id != $2', [convId, userId]);
  return r.rows.map((x) => String(x.user_id));
}

/* ---- storage helpers: the separate "chat storage" (set in the dashboard) when it is switched on, else the normal bucket ---- */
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
const regionOf = (endpoint) => { const m = String(endpoint || '').match(/s3\.([a-z0-9-]+)\./i); return m ? m[1] : 'us-east-1'; };
async function cfgRaw() {
  await ensureTables();
  const o = {};
  try { for (const x of (await query('SELECT k, v FROM chat_media_cfg')).rows) o[x.k] = x.v; } catch (_) { }
  return o;
}
async function chatStore() {
  const o = await cfgRaw();
  if (String(o.st_active) !== '1') return null;
  const c = { endpoint: o.st_endpoint || '', keyId: o.st_key_id || '', applicationKey: dec(o.st_app_key), bucket: o.st_bucket || '', region: regionOf(o.st_endpoint) };
  return c.endpoint && c.keyId && c.applicationKey && c.bucket ? c : null;
}
function clientFor(c) {
  const { S3Client } = require('@aws-sdk/client-s3');
  return new S3Client({ endpoint: c.endpoint, region: c.region, credentials: { accessKeyId: c.keyId, secretAccessKey: c.applicationKey }, forcePathStyle: true });
}
/* which = 'chat' | 'main' | undefined (undefined = whatever is active now) */
async function s3(which) {
  const cs = which === 'main' ? null : await chatStore();
  if (cs) return { c: cs, client: clientFor(cs), store: 'chat' };
  const c = await require('../providers/b2').getB2Creds();
  if (!c.endpoint || !c.keyId || !c.applicationKey) throw new Error('STORAGE_NOT_CONFIGURED');
  return { c, client: clientFor(c), store: 'main' };
}
async function presignPut(key, contentType) {
  const { PutObjectCommand } = require('@aws-sdk/client-s3');
  const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');
  const { c, client, store } = await s3();
  const url = await getSignedUrl(client, new PutObjectCommand({ Bucket: c.bucket, Key: key, ContentType: contentType }), { expiresIn: 900 });
  return { url, store };
}
async function presignGet(key, store) {
  const { GetObjectCommand } = require('@aws-sdk/client-s3');
  const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');
  const { c, client } = await s3(store === 'chat' ? 'chat' : 'main');
  return getSignedUrl(client, new GetObjectCommand({ Bucket: c.bucket, Key: key }), { expiresIn: 3600 });
}
async function headSize(key, store) {
  const { HeadObjectCommand } = require('@aws-sdk/client-s3');
  const { c, client } = await s3(store === 'chat' ? 'chat' : 'main');
  const r = await client.send(new HeadObjectCommand({ Bucket: c.bucket, Key: key }));
  return Number(r.ContentLength || 0);
}
async function removeObject(key, store) {
  try {
    const { DeleteObjectCommand } = require('@aws-sdk/client-s3');
    const { c, client } = await s3(store === 'chat' ? 'chat' : 'main');
    await client.send(new DeleteObjectCommand({ Bucket: c.bucket, Key: key }));
    return true;
  } catch (_) { return false; }
}

const H = { presignPut, headSize, removeObject, presignGet };

/* ---- small in-memory rate limit: 40 uploads per 10 minutes per person ---- */
const hits = new Map();
function limited(uid) {
  const now = Date.now();
  const list = (hits.get(uid) || []).filter((t) => now - t < 600000);
  if (list.length >= 40) { hits.set(uid, list); return true; }
  list.push(now); hits.set(uid, list); return false;
}

router.get('/info', authUser, async (req, res) => {
  const cfg = await cfgGet();
  res.json({ success: true, enabled: !!cfg.enabled, notice: NOTICE,
    switches: { image: !!cfg.image_enabled, video: !!cfg.video_enabled, voice: !!cfg.voice_enabled },
    voice_play_limit: cfg.voice_play_limit,
    limits: { image_mb: 12, video_mb: 100, video_seconds: 300, voice_seconds: cfg.voice_max_seconds }, auto_delete_days: { image: cfg.image_days, video: cfg.video_days, voice: cfg.voice_days } });
});

router.post('/upload-url', authUser, async (req, res) => {
  try {
    await ensureTables();
    const cfg = await cfgGet();
    if (!cfg.enabled) return res.status(403).json({ success: false, error: 'CHAT_MEDIA_OFF', message: 'Sending files in chat is switched off for now.' });
    const kind = s(req.body.kind, 10);
    const L0 = LIMITS[kind];
    if (!L0) return res.status(400).json({ success: false, error: 'BAD_KIND' });
    const L = kind === 'voice' ? Object.assign({}, L0, { maxMs: (cfg.voice_max_seconds + 5) * 1000 }) : L0;
    if (!cfg[kind + '_enabled']) return res.status(403).json({ success: false, error: 'KIND_OFF', message: (kind === 'image' ? 'Sending photos' : kind === 'video' ? 'Sending videos' : 'Voice messages') + ' is switched off for now.' });
    const convId = s(req.body.conversationId, 80);
    if (!convId || !(await isMember(convId, req.userId))) return res.status(403).json({ success: false, error: 'NOT_A_MEMBER' });
    let type = s(req.body.contentType, 60).toLowerCase();
    if (!L.types.includes(type)) return res.status(422).json({ success: false, error: 'UNSUPPORTED_TYPE', message: 'This file type is not allowed.' });
    const size = Number(req.body.size) || 0;
    if (size <= 0 || size > L.maxBytes) return res.status(413).json({ success: false, error: 'TOO_LARGE', message: 'File is too large (max ' + Math.round(L.maxBytes / MB) + ' MB).' });
    const dur = Number(req.body.durationMs) || 0;
    if (L.maxMs && dur > L.maxMs) return res.status(413).json({ success: false, error: 'TOO_LONG', message: kind === 'video' ? 'Videos can be 5 minutes at most.' : 'Voice notes can be ' + cfg.voice_max_seconds + ' seconds at most.' });
    /* daily limits (0 = no limit) */
    const dayStart = new Date(); dayStart.setUTCHours(0, 0, 0, 0);
    const used = (await query('SELECT kind, COUNT(*) n, COALESCE(SUM(size),0) b FROM chat_media WHERE user_id=$1 AND created_at >= $2 GROUP BY kind', [req.userId, dayStart.toISOString()])).rows;
    const usedN = Number((used.find((x) => x.kind === kind) || {}).n || 0), usedB = used.reduce((a, x) => a + Number(x.b || 0), 0);
    const maxN = cfg[kind + '_daily_max'];
    if (maxN > 0 && usedN >= maxN) return res.status(429).json({ success: false, error: 'DAILY_LIMIT', message: 'You reached today\'s limit for ' + (kind === 'image' ? 'photos' : kind === 'video' ? 'videos' : 'voice messages') + '. Try again tomorrow.' });
    if (cfg.daily_mb > 0 && usedB + size > cfg.daily_mb * MB) return res.status(429).json({ success: false, error: 'DAILY_STORAGE', message: 'You reached today\'s file-sending limit. Try again tomorrow.' });
    if (limited(req.userId)) return res.status(429).json({ success: false, error: 'SLOW_DOWN', message: 'You are sending too many files. Try again in a few minutes.' });
    const key = 'chat/' + convId + '/' + req.userId + '/' + crypto.randomUUID() + '.' + (EXT[type] || 'bin');
    const put = await H.presignPut(key, type);
    res.json({ success: true, key, uploadUrl: put.url, contentType: type });
  } catch (e) { res.status(500).json({ success: false, error: e.message === 'STORAGE_NOT_CONFIGURED' ? 'STORAGE_NOT_CONFIGURED' : 'SERVER_ERROR' }); }
});

async function loadOut(id) {
  const r = await query(`SELECT m.id, m.conversation_id, m.body, m.message_type, m.sender_id, m.sent_at, m.delivered_at, m.read_at, m.seen_at,
      m.edited_at, m.deleted_at, m.media_url, u.username, u.first_name, u.surname
      FROM messages m LEFT JOIN users u ON u.id = m.sender_id WHERE m.id=$1 LIMIT 1`, [id]);
  const m = r.rows[0];
  if (!m) return null;
  return { id: m.id, conversation_id: m.conversation_id, body: m.body, message_type: m.message_type, sender_id: m.sender_id,
    sent_at: toIso(m.sent_at), delivered_at: toIso(m.delivered_at), read_at: toIso(m.read_at), seen_at: toIso(m.seen_at),
    edited_at: toIso(m.edited_at), deleted_at: toIso(m.deleted_at), media_url: m.media_url, username: m.username, first_name: m.first_name, surname: m.surname };
}

router.post('/send', authUser, async (req, res) => {
  try {
    await ensureTables();
    const me = req.userId;
    const kind = s(req.body.kind, 10);
    const L0 = LIMITS[kind];
    if (!L0) return res.status(400).json({ success: false, error: 'BAD_KIND' });
    const cfgS = await cfgGet();
    const L = kind === 'voice' ? Object.assign({}, L0, { maxMs: (cfgS.voice_max_seconds + 5) * 1000 }) : L0;
    const convId = s(req.body.conversationId, 80);
    if (!convId || !(await isMember(convId, me))) return res.status(403).json({ success: false, error: 'NOT_A_MEMBER' });
    const key = s(req.body.key, 300);
    const store = (await chatStore()) ? 'chat' : 'main';
    if (!key.startsWith('chat/' + convId + '/' + me + '/')) return res.status(400).json({ success: false, error: 'BAD_KEY' });
    let size = 0;
    try { size = await H.headSize(key, store); } catch (_) { return res.status(409).json({ success: false, error: 'UPLOAD_NOT_FOUND', message: 'The file did not reach storage. Try again.' }); }
    if (size <= 0 || size > L.maxBytes) { await H.removeObject(key, store); return res.status(413).json({ success: false, error: 'TOO_LARGE' }); }
    let dur = Math.max(0, Math.min(Number(req.body.durationMs) || 0, L.maxMs || 0));
    const caption = s(req.body.caption, 500).trim();
    const id = uuidv4();
    const base = (process.env.PUBLIC_BASE_URL || (((/^(localhost|127\.)/.test(String(req.get('host')||''))) ? req.protocol : 'https') + '://' + req.get('host'))).replace(/\/+$/, ''); /* [HTTPS-FIX] */
    const url = base + '/api/v1/chat/live/media/file/' + id + (dur ? '?d=' + dur : '');
    const body = caption || L.body;
    const nowIso = iso();
    await run('INSERT INTO messages (id, conversation_id, sender_id, body, message_type, media_url, sent_at) VALUES ($1,$2,$3,$4,$5,$6,$7)', [id, convId, me, body, kind, url, nowIso]);
    await run('INSERT INTO chat_media (message_id, conversation_id, user_id, kind, storage_key, size, duration_ms, created_at, store) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)', [id, convId, me, kind, key, size, dur, nowIso, store]);
    try { await run('UPDATE conversations SET updated_at=$1 WHERE id=$2', [nowIso, convId]); } catch (_) { }

    const recipients = await otherMembers(convId, me);
    if (recipients.some((r) => realtime.isOnline(r))) {
      await run('UPDATE messages SET delivered_at=COALESCE(delivered_at,CURRENT_TIMESTAMP), received_at=COALESCE(received_at,CURRENT_TIMESTAMP) WHERE id=$1', [id]);
    }
    const message = await loadOut(id);
    message.duration_ms = dur;
    const name = [message.first_name, message.surname].filter(Boolean).join(' ') || message.username || 'New message';
    for (const r of recipients) {
      const online = realtime.isOnline(r);
      if (online) realtime.sendToUser(r, { type: 'MESSAGE', conversationId: convId, message });
      if (!(online && realtime.activeConversation(r) === convId)) {
        try { require('../services/fcm').sendToUser(r, { title: name, body: L.body }, { type: 'MESSAGE', target_type: 'conversation', target_id: convId, conversationId: convId, senderId: me }).catch(() => { }); } catch (_) { }
      }
    }
    res.status(201).json({ success: true, message });
  } catch (e) { console.error('[CHATMEDIA send]', e.message); res.status(500).json({ success: false, error: 'SERVER_ERROR' }); }
});

router.get('/file/:id', async (req, res) => {
  try {
    await ensureTables();
    const r = await query('SELECT storage_key, cleared_at, store FROM chat_media WHERE message_id=$1 LIMIT 1', [s(req.params.id, 80)]);
    if (!r.rows.length) return res.status(404).json({ success: false, error: 'NOT_FOUND' });
    if (r.rows[0].cleared_at) return res.status(410).json({ success: false, error: 'CLEARED' });
    const url = await H.presignGet(r.rows[0].storage_key, r.rows[0].store);
    res.set('Cache-Control', 'private, max-age=300');
    res.redirect(302, url);
  } catch (e) { res.status(500).json({ success: false, error: 'SERVER_ERROR' }); }
});

router.post('/delete', authUser, async (req, res) => {
  try {
    await ensureTables();
    const id = s(req.body.messageId, 80);
    const m = await query('SELECT id, conversation_id, sender_id, deleted_at FROM messages WHERE id=$1 LIMIT 1', [id]);
    if (!m.rows.length) return res.status(404).json({ success: false, error: 'NOT_FOUND' });
    const row = m.rows[0];
    if (String(row.sender_id) !== req.userId) return res.status(403).json({ success: false, error: 'NOT_YOURS' });
    await run('UPDATE messages SET deleted_at=COALESCE(deleted_at,$1), media_url=NULL WHERE id=$2', [iso(), id]);
    const cm = await query('SELECT storage_key, cleared_at, store FROM chat_media WHERE message_id=$1', [id]);
    if (cm.rows.length && !cm.rows[0].cleared_at) {
      await H.removeObject(cm.rows[0].storage_key, cm.rows[0].store);
      await run('UPDATE chat_media SET cleared_at=$1 WHERE message_id=$2', [iso(), id]);
    }
    const message = await loadOut(id);
    for (const r of await otherMembers(String(row.conversation_id), req.userId)) {
      if (realtime.isOnline(r)) realtime.sendToUser(r, { type: 'EDITED', conversationId: String(row.conversation_id), message });
    }
    res.json({ success: true, message });
  } catch (e) { res.status(500).json({ success: false, error: 'SERVER_ERROR' }); }
});

/* ---- clearing: used by the dashboard buttons and by the automatic clean-up ---- */
async function clearKind(kind, olderThanIso) {
  await ensureTables();
  let done = 0;
  for (let round = 0; round < 200; round++) {
    const r = olderThanIso
      ? await query('SELECT message_id, storage_key, store FROM chat_media WHERE kind=$1 AND cleared_at IS NULL AND created_at < $2 LIMIT 100', [kind, olderThanIso])
      : await query('SELECT message_id, storage_key, store FROM chat_media WHERE kind=$1 AND cleared_at IS NULL LIMIT 100', [kind]);
    if (!r.rows.length) break;
    for (const x of r.rows) {
      await H.removeObject(x.storage_key, x.store);
      await run('UPDATE chat_media SET cleared_at=$1 WHERE message_id=$2', [iso(), x.message_id]);
      await run('UPDATE messages SET message_type=$1, media_url=NULL, body=$2 WHERE id=$3', [kind + '_cleared', CLEARED_TEXT[kind], x.message_id]);
      done++;
    }
  }
  return done;
}


/* ---- one voice note disappears after it was played the allowed number of times ---- */
async function clearOne(messageId) {
  const r = await query('SELECT message_id, conversation_id, kind, storage_key, store, cleared_at FROM chat_media WHERE message_id=$1', [messageId]);
  const x = r.rows[0];
  if (!x || x.cleared_at) return false;
  await H.removeObject(x.storage_key, x.store);
  await run('UPDATE chat_media SET cleared_at=$1 WHERE message_id=$2', [iso(), messageId]);
  await run('UPDATE messages SET message_type=$1, media_url=NULL, body=$2 WHERE id=$3', [x.kind + '_cleared', CLEARED_TEXT[x.kind], messageId]);
  const message = await loadOut(messageId);
  for (const m of await query('SELECT user_id FROM conversation_members WHERE conversation_id=$1', [x.conversation_id]).then((q) => q.rows)) {
    if (realtime.isOnline(String(m.user_id))) realtime.sendToUser(String(m.user_id), { type: 'EDITED', conversationId: String(x.conversation_id), message });
  }
  return true;
}

/* the receiver calls this when a voice note was played (or half of it was heard). Returns how many plays are left. */
router.post('/voice/played', authUser, async (req, res) => {
  try {
    await ensureTables();
    const id = s(req.body.messageId, 80);
    const cfg = await cfgGet();
    const m = (await query("SELECT m.id, m.sender_id, m.conversation_id FROM messages m JOIN chat_media c ON c.message_id=m.id WHERE m.id=$1 AND c.kind='voice' LIMIT 1", [id])).rows[0];
    if (!m) return res.status(404).json({ success: false, error: 'NOT_FOUND' });
    if (!(await isMember(String(m.conversation_id), req.userId))) return res.status(403).json({ success: false, error: 'NOT_A_MEMBER' });
    const limit = cfg.voice_play_limit;
    if (String(m.sender_id) === req.userId || !(limit > 0)) return res.json({ success: true, limit, plays: 0, left: limit > 0 ? limit : -1, cleared: false });
    await run('INSERT INTO chat_voice_plays (message_id, user_id, plays, updated_at) VALUES ($1,$2,1,$3) ON CONFLICT(message_id, user_id) DO UPDATE SET plays=plays+1, updated_at=excluded.updated_at', [id, req.userId, iso()]);
    const mine = Number(((await query('SELECT plays FROM chat_voice_plays WHERE message_id=$1 AND user_id=$2', [id, req.userId])).rows[0] || {}).plays || 0);
    let cleared = false;
    if (mine >= limit) {
      const others = (await otherMembers(String(m.conversation_id), String(m.sender_id)));
      const done = Number(((await query('SELECT COUNT(*) n FROM chat_voice_plays WHERE message_id=$1 AND plays >= $2', [id, limit])).rows[0] || {}).n || 0);
      if (done >= others.length) cleared = await clearOne(id);
    }
    res.json({ success: true, limit, plays: mine, left: Math.max(0, limit - mine), cleared });
  } catch (e) { console.error('[CHATMEDIA played]', e.message); res.status(500).json({ success: false, error: 'SERVER_ERROR' }); }
});

/* how many plays are left for me on these voice notes: {ids:[...]} */
router.post('/voice/state', authUser, async (req, res) => {
  try {
    await ensureTables();
    const cfg = await cfgGet();
    const ids = (Array.isArray(req.body.ids) ? req.body.ids : []).map((x) => s(x, 80)).filter(Boolean).slice(0, 100);
    const out = {};
    for (const id of ids) {
      const p = (await query('SELECT plays FROM chat_voice_plays WHERE message_id=$1 AND user_id=$2', [id, req.userId])).rows[0];
      out[id] = cfg.voice_play_limit > 0 ? Math.max(0, cfg.voice_play_limit - Number((p || {}).plays || 0)) : -1;
    }
    res.json({ success: true, limit: cfg.voice_play_limit, left: out });
  } catch (e) { res.status(500).json({ success: false, error: 'SERVER_ERROR' }); }
});

async function sweep() {
  try {
    const cfg = await cfgGet();
    for (const k of ['image', 'video', 'voice']) {
      const days = cfg[k + '_days'];
      if (days > 0) await clearKind(k, new Date(Date.now() - days * 86400000).toISOString());
    }
  } catch (e) { console.error('[CHATMEDIA sweep]', e.message); }
}
setTimeout(sweep, 60 * 1000).unref();
setInterval(sweep, 30 * 60 * 1000).unref();

function admin(r, { adminAuth, wrap, audit }) {
  r.get('/hq/chat-media', adminAuth, wrap(async (req, res) => {
    await ensureTables();
    const out = {};
    for (const k of ['voice', 'image', 'video']) {
      const a = await query('SELECT COUNT(*) AS n, COALESCE(SUM(size),0) AS b FROM chat_media WHERE kind=$1 AND cleared_at IS NULL', [k]);
      const b = await query('SELECT COUNT(*) AS n FROM chat_media WHERE kind=$1 AND cleared_at IS NOT NULL', [k]);
      out[k] = { files: Number(a.rows[0].n || 0), bytes: Number(a.rows[0].b || 0), cleared: Number(b.rows[0].n || 0) };
    }
    const raw = await cfgRaw();
    res.json({ success: true, stats: out, config: await cfgGet(), notice: NOTICE,
      storage: { active: String(raw.st_active) === '1', endpoint: raw.st_endpoint || '', keyId: raw.st_key_id || '', bucket: raw.st_bucket || '', hasKey: !!raw.st_app_key } });
  }));

  /* separate storage for everything sent in chats */
  r.post('/hq/chat-media/storage', adminAuth, wrap(async (req, res) => {
    await ensureTables();
    const set = async (k, v) => run('INSERT INTO chat_media_cfg (k, v) VALUES ($1,$2) ON CONFLICT(k) DO UPDATE SET v=excluded.v', [k, String(v)]);
    const b = req.body || {};
    if (b.endpoint !== undefined) await set('st_endpoint', s(b.endpoint, 300).trim());
    if (b.key_id !== undefined) await set('st_key_id', s(b.key_id, 200).trim());
    if (b.bucket !== undefined) await set('st_bucket', s(b.bucket, 200).trim());
    if (b.app_key && String(b.app_key).trim()) await set('st_app_key', enc(String(b.app_key).trim()));
    if (b.active !== undefined) await set('st_active', (b.active === true || b.active === 1 || b.active === '1') ? 1 : 0);
    await audit(req, 'CHAT_MEDIA_STORAGE', 'chat_media', 'storage', { active: b.active }, 'storage');
    res.json({ success: true });
  }));
  r.post('/hq/chat-media/storage/test', adminAuth, wrap(async (req, res) => {
    const b = req.body || {}, saved = await cfgRaw();
    const c = { endpoint: s(b.endpoint || saved.st_endpoint, 300).trim(), keyId: s(b.key_id || saved.st_key_id, 200).trim(),
      applicationKey: (b.app_key && String(b.app_key).trim()) || dec(saved.st_app_key), bucket: s(b.bucket || saved.st_bucket, 200).trim() };
    if (!c.endpoint || !c.keyId || !c.applicationKey || !c.bucket) return res.json({ success: true, ok: false, message: 'Fill in the endpoint, key ID, application key and bucket name first.' });
    c.region = regionOf(c.endpoint);
    try {
      const { PutObjectCommand, DeleteObjectCommand } = require('@aws-sdk/client-s3');
      const client = clientFor(c), key = 'connecto-test/' + crypto.randomUUID() + '.txt';
      await client.send(new PutObjectCommand({ Bucket: c.bucket, Key: key, Body: 'ok', ContentType: 'text/plain' }));
      try { await client.send(new DeleteObjectCommand({ Bucket: c.bucket, Key: key })); } catch (_) { }
      res.json({ success: true, ok: true, message: 'Correct. The storage is connected and files can be saved.' });
    } catch (e) {
      const code = e && (e.name || e.Code || e.code) || 'Error';
      res.json({ success: true, ok: false, message: 'Not connected (' + code + '). Check the endpoint, key ID, application key and bucket name.' });
    }
  }));
  r.post('/hq/chat-media/wipe', adminAuth, wrap(async (req, res) => {
    const kind = s(req.body.kind, 10);
    if (!CLEARED_TEXT[kind]) return res.status(400).json({ success: false, error: 'BAD_KIND' });
    const n = await clearKind(kind, null);
    await audit(req, 'CHAT_MEDIA_WIPED', 'chat_media', kind, { kind, files: n }, kind);
    res.json({ success: true, cleared: n });
  }));
  r.post('/hq/chat-media/config', adminAuth, wrap(async (req, res) => {
    await ensureTables();
    const set = async (k, v) => run('INSERT INTO chat_media_cfg (k, v) VALUES ($1,$2) ON CONFLICT(k) DO UPDATE SET v=excluded.v', [k, String(v)]);
    for (const k of ['image_days', 'video_days', 'voice_days']) {
      if (req.body[k] !== undefined) await set(k, Math.max(0, Math.min(365, parseInt(req.body[k], 10) || 0)));
    }
    for (const k of ['enabled', 'image_enabled', 'video_enabled', 'voice_enabled']) {
      if (req.body[k] !== undefined) await set(k, (req.body[k] === true || req.body[k] === 1 || req.body[k] === '1' || req.body[k] === 'true') ? 1 : 0);
    }
    const RANGES = { voice_max_seconds: [5, 300], voice_play_limit: [0, 1000], image_daily_max: [0, 100000], video_daily_max: [0, 100000], voice_daily_max: [0, 100000], daily_mb: [0, 100000] };
    for (const k of Object.keys(RANGES)) {
      if (req.body[k] === undefined) continue;
      const v = parseInt(req.body[k], 10); if (!Number.isFinite(v)) continue;
      await set(k, Math.max(RANGES[k][0], Math.min(RANGES[k][1], v)));
    }
    await audit(req, 'CHAT_MEDIA_CONFIG', 'chat_media', 'config', req.body, 'config');
    res.json({ success: true, config: await cfgGet() });
  }));
}

/* [HTTPS-FIX] old chat file links saved as http:// become https:// (the app blocks plain http) */
setTimeout(function () {
  run("UPDATE messages SET media_url = 'https://' || substr(media_url, 8) WHERE media_url LIKE 'http://%'", []).then(function (r) { if (r && r.rowsAffected) console.log('[HTTPS-FIX] fixed ' + r.rowsAffected + ' old chat links'); }).catch(function (e) { console.error('[HTTPS-FIX]', e.message); });
}, 8000);

module.exports = { router, admin, clearKind, LIMITS, _H: H };
