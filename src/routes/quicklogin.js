/**
 * quicklogin.js  --  fingerprint / phone-lock login  [QUICKLOGIN]
 * Routes are outside /auth/ on purpose: a fingerprint login skips 2FA and new-device approval.
 * Safety: token stored encrypted on the phone, hashed here, expires (default 7 days), tied to the
 * password (any password change kills it), fingerprint sessions can never extend the window,
 * dashboard can switch it off for everyone or for one person.
 */
const express = require('express');
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const { v4: uuidv4 } = require('uuid');
const env = require('../config/env');
const { query, run } = require('../db');

const router = express.Router();
const DEFAULTS = { qk_on: '1', qk_days: '7' };
const sha = (v) => crypto.createHash('sha256').update(v).digest('hex');
const th = (t) => sha('ql:' + t);
const pwfp = (h) => sha('pw:' + String(h || '')).slice(0, 16);
const iso = (ms) => new Date(ms).toISOString();
const str = (v, n) => (v == null ? '' : String(v).trim().slice(0, n || 200));
const ipOf = (req) => String(req.headers['x-forwarded-for'] || req.ip || '').split(',')[0].trim() || 'ip';
const fail = (res, code, error, message, extra) => res.status(code).json(Object.assign({ success: false, error, message }, extra || {}));

let ready = null;
function ensure() {
  if (!ready) {
    ready = (async () => {
      await run('CREATE TABLE IF NOT EXISTS quick_settings (k TEXT PRIMARY KEY, v TEXT)');
      await run('CREATE TABLE IF NOT EXISTS quick_logins (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, token_hash TEXT NOT NULL, pw_fp TEXT, label TEXT, ip TEXT, created_at TEXT, expires_at TEXT, last_used_at TEXT, revoked_at TEXT)');
      await run('CREATE INDEX IF NOT EXISTS idx_quick_logins_hash ON quick_logins(token_hash)');
      await run('CREATE TABLE IF NOT EXISTS quick_disabled (user_id TEXT PRIMARY KEY, created_at TEXT)');
    })().catch((e) => { ready = null; throw e; });
  }
  return ready;
}
async function rows(sql, p) { await ensure(); return (await query(sql, p || [])).rows || []; }
async function one(sql, p) { return (await rows(sql, p))[0] || null; }
async function settings() {
  const out = Object.assign({}, DEFAULTS);
  (await rows('SELECT k, v FROM quick_settings')).forEach((x) => { if (x.k in DEFAULTS) out[x.k] = String(x.v == null ? '' : x.v); });
  return out;
}
const daysOf = (S) => { const n = Math.round(Number(S.qk_days)); return n >= 1 && n <= 90 ? n : 7; };

/* same session shape as normal login */
async function createSession(userId, req, body) {
  body = body || {};
  const sessionId = uuidv4();
  await run('INSERT INTO sessions (id,user_id,device_type,device_model,os_version,app_version,ip_address) VALUES($1,$2,$3,$4,$5,$6,$7)',
    [sessionId, userId, 'quicklogin', body.deviceName || null, body.osVersion || null, body.appVersion || null, req.ip || null]);
  const refresh = crypto.randomBytes(48).toString('hex');
  let hashSecret = (v) => sha(v);
  try { hashSecret = require('../utils/security').hashSecret; } catch (e) { /* fallback */ }
  const days = Number((env.jwt && env.jwt.refreshTokenExpiresDays) || 60);
  await run('INSERT INTO refresh_tokens (id,user_id,session_id,token_hash,device_id,device_name,device_type,os_version,app_version,ip_address,user_agent,expires_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)',
    [uuidv4(), userId, sessionId, hashSecret(refresh), body.deviceId || null, body.deviceName || null, 'quicklogin', body.osVersion || null, body.appVersion || null, req.ip || null, (req.headers && req.headers['user-agent']) || null, iso(Date.now() + days * 86400000)]);
  const accessToken = jwt.sign({ sub: userId, sessionId, type: 'access' }, env.jwt.secret, { expiresIn: env.jwt.expiresIn });
  return { accessToken, refreshToken: refresh, sessionId };
}

const hits = new Map();
function limited(key, max, ms) {
  const now = Date.now(); const a = (hits.get(key) || []).filter((t) => now - t < ms);
  a.push(now); hits.set(key, a); if (hits.size > 5000) hits.clear();
  return a.length > max;
}
function bearerUser(req) {
  try {
    const t = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    const d = jwt.verify(t, env.jwt.secret);
    return d && d.sub ? d : null;
  } catch (e) { return null; }
}

/* the app calls this after a normal email + password login */
router.post('/quick-login/enroll', async (req, res) => {
  try {
    const d = bearerUser(req);
    if (!d) return fail(res, 401, 'UNAUTHORIZED', 'Please log in again.');
    const sess = await one('SELECT device_type FROM sessions WHERE id=$1', [d.sessionId]);
    if (sess && sess.device_type === 'quicklogin') return res.json({ success: true, skipped: true });
    const S = await settings();
    if (S.qk_on !== '1') return fail(res, 403, 'QUICK_LOGIN_OFF', 'Fingerprint login is switched off right now.');
    if (await one('SELECT user_id FROM quick_disabled WHERE user_id=$1', [d.sub])) return fail(res, 403, 'QUICK_LOGIN_DISABLED', 'Fingerprint login is switched off for this account.');
    const u = await one('SELECT id, password_hash FROM users WHERE id=$1', [d.sub]);
    if (!u) return fail(res, 404, 'NOT_FOUND', 'Account not found.');
    const days = daysOf(S);
    const token = crypto.randomBytes(40).toString('hex');
    const now = Date.now();
    await run('INSERT INTO quick_logins (id,user_id,token_hash,pw_fp,label,ip,created_at,expires_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8)',
      [uuidv4(), u.id, th(token), pwfp(u.password_hash), str((req.body || {}).label, 80), ipOf(req), iso(now), iso(now + days * 86400000)]);
    const old = await rows('SELECT id FROM quick_logins WHERE user_id=$1 AND revoked_at IS NULL ORDER BY created_at DESC', [u.id]);
    for (const o of old.slice(5)) await run('UPDATE quick_logins SET revoked_at=$1 WHERE id=$2', [iso(now), o.id]);
    res.json({ success: true, token, days, expires_at: iso(now + days * 86400000) });
  } catch (e) { console.error('[QUICKLOGIN] enroll:', e.message); fail(res, 500, 'SERVER', 'Something went wrong.'); }
});

router.post('/quick-login/login', async (req, res) => {
  try {
    const b = req.body || {};
    if (limited('ql:' + ipOf(req), 30, 5 * 60000)) return fail(res, 429, 'TOO_MANY', 'Too many tries. Please wait a few minutes.');
    const token = str(b.token, 200);
    if (!token) return fail(res, 400, 'INVALID_TOKEN', 'Log in with your email and password once to switch on fingerprint login.');
    const S = await settings();
    if (S.qk_on !== '1') return fail(res, 403, 'QUICK_LOGIN_OFF', 'Fingerprint login is switched off right now. Please log in with your email and password.');
    const q = await one('SELECT * FROM quick_logins WHERE token_hash=$1 AND revoked_at IS NULL', [th(token)]);
    if (!q) return fail(res, 401, 'INVALID_TOKEN', 'Please log in with your email and password once to switch fingerprint login back on.');
    if (new Date(q.expires_at).getTime() <= Date.now()) return fail(res, 401, 'QUICK_LOGIN_EXPIRED', 'For your safety, please log in with your email and password again.');
    if (await one('SELECT user_id FROM quick_disabled WHERE user_id=$1', [q.user_id])) return fail(res, 403, 'QUICK_LOGIN_DISABLED', 'Fingerprint login is off for your account. Please log in with your email and password.');
    const u = await one('SELECT * FROM users WHERE id=$1', [q.user_id]);
    if (!u) return fail(res, 401, 'INVALID_TOKEN', 'Please log in with your email and password.');
    if (q.pw_fp !== pwfp(u.password_hash)) return fail(res, 401, 'QUICK_LOGIN_EXPIRED', 'Your password changed. Please log in with your email and password.');
    try {
      const bl = await one('SELECT reason FROM user_blocks WHERE user_id=$1 AND (expires_at IS NULL OR expires_at > CURRENT_TIMESTAMP) LIMIT 1', [u.id]);
      if (bl) return res.status(403).json({ success: false, blocked: true, reason: bl.reason || '', error: 'ACCOUNT_BLOCKED', message: 'This account is blocked.' });
      const sp = await one('SELECT reason FROM user_suspensions WHERE user_id=$1 AND (expires_at IS NULL OR expires_at > CURRENT_TIMESTAMP) LIMIT 1', [u.id]);
      if (sp) return res.status(403).json({ success: false, suspended: true, reason: sp.reason || '', error: 'ACCOUNT_SUSPENDED', message: 'This account is suspended.' });
    } catch (e) { /* tables may differ: same as normal login */ }
    const session = await createSession(u.id, req, b);
    await run('UPDATE quick_logins SET last_used_at=$1 WHERE id=$2', [iso(Date.now()), q.id]);
    try { await run("INSERT INTO security_events (user_id,event_type,ip_address,metadata) VALUES($1,'SECURITY_QUICK_LOGIN',$2,$3)", [u.id, req.ip, JSON.stringify({ deviceName: b.deviceName || null })]); } catch (e) { /* optional */ }
    res.json({ success: true, user: { id: u.id, name: u.first_name, surname: u.surname, email: u.email, username: u.username }, ...session, expires_at: q.expires_at });
  } catch (e) { console.error('[QUICKLOGIN] login:', e.message); fail(res, 500, 'SERVER', 'Something went wrong. Please try again.'); }
});

router.get('/quick-login/status', async (req, res) => {
  try {
    const S = await settings();
    res.json({ success: true, on: S.qk_on === '1', days: daysOf(S) });
  } catch (e) { fail(res, 500, 'SERVER', 'Something went wrong.'); }
});

router.post('/quick-login/revoke', async (req, res) => {
  try {
    const token = str((req.body || {}).token, 200);
    if (token) await run('UPDATE quick_logins SET revoked_at=$1 WHERE token_hash=$2', [iso(Date.now()), th(token)]);
    res.json({ success: true });
  } catch (e) { fail(res, 500, 'SERVER', 'Something went wrong.'); }
});

const admin = {
  async get() {
    const S = await settings();
    const now = iso(Date.now()); const day = iso(Date.now() - 86400000);
    const a = await one('SELECT COUNT(DISTINCT user_id) AS n FROM quick_logins WHERE revoked_at IS NULL AND expires_at > $1', [now]);
    const t = await one('SELECT COUNT(*) AS n FROM quick_logins WHERE last_used_at > $1', [day]);
    const dis = await rows('SELECT d.user_id, d.created_at, u.username, u.email, u.first_name, u.surname FROM quick_disabled d LEFT JOIN users u ON u.id=d.user_id ORDER BY d.created_at DESC LIMIT 100');
    const recent = await rows('SELECT q.created_at, q.expires_at, q.last_used_at, q.label, u.username, u.email FROM quick_logins q LEFT JOIN users u ON u.id=q.user_id WHERE q.revoked_at IS NULL ORDER BY q.created_at DESC LIMIT 30');
    return { settings: { on: S.qk_on === '1', days: daysOf(S) }, enrolled: Number(a && a.n || 0), used_today: Number(t && t.n || 0), disabled: dis, recent };
  },
  async save(b) {
    const days = Math.round(Number(b.days));
    if (!(days >= 1 && days <= 90)) return { error: 'Days must be a number from 1 to 90.' };
    await ensure();
    for (const [k, v] of [['qk_on', b.on ? '1' : '0'], ['qk_days', String(days)]]) {
      await run('INSERT INTO quick_settings (k,v) VALUES($1,$2) ON CONFLICT(k) DO UPDATE SET v=$2', [k, v]);
    }
    return { ok: true, changed: { on: !!b.on, days } };
  },
  async disableUser(k) {
    k = str(k, 200); if (!k) return { error: 'Type an email or username.' };
    const u = await one('SELECT id, username, first_name, surname FROM users WHERE id=$1 OR lower(username)=lower($1) OR lower(email)=lower($1) LIMIT 1', [k]);
    if (!u) return { error: 'No person found with that email or username.' };
    await run('INSERT INTO quick_disabled (user_id, created_at) VALUES($1,$2) ON CONFLICT(user_id) DO NOTHING', [u.id, iso(Date.now())]);
    await run('UPDATE quick_logins SET revoked_at=$1 WHERE user_id=$2 AND revoked_at IS NULL', [iso(Date.now()), u.id]);
    return { ok: true, id: u.id, name: ((u.first_name || '') + ' ' + (u.surname || '')).trim() || u.username };
  },
  async enableUser(id) { await ensure(); await run('DELETE FROM quick_disabled WHERE user_id=$1', [String(id || '')]); return { ok: true }; },
  async forceAll() { await ensure(); const now = iso(Date.now()); await run('UPDATE quick_logins SET revoked_at=$1 WHERE revoked_at IS NULL', [now]); return { ok: true }; }
};

router.get('/app/quicklogin-ui.js', (req, res) => {
  try {
    res.set('Content-Type', 'application/javascript; charset=utf-8');
    res.set('Cache-Control', 'no-store');
    res.send(require('fs').readFileSync(require('path').join(__dirname, 'quicklogin-ui.client.js'), 'utf8'));
  } catch (e) { res.status(404).send('// not found'); }
});

module.exports = { router, admin };
