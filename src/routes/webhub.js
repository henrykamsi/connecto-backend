/* =====================================================================
 * [WEBHUB] Website Security Hub API + website control
 * File: src/routes/webhub.js     mount: app.use("/api/v1", require("./src/routes/webhub").router)
 *
 *  Public   GET  /web/config                 what the website needs (on/off, download link, texts)
 *  Login    POST /web/login                  email or username + password
 *           POST /web/login/verify           authenticator code, or the 6 digit code we email
 *           POST /web/login/resend
 *  Hub      GET  /web/me, /web/me/requests, /web/me/devices         (X-Web-Token)
 *           POST /web/ping, /web/logout
 *           POST /web/me/requests/:id/decision   { approve }  = "It was me" / "It wasn't me"
 *           POST /web/me/devices/logout, /web/me/devices/logout-all
 *           POST /web/me/report, /web/me/delete
 *  Admin    admin.get / admin.save  (dashboard "Website" tab)
 * The web token lives only in server memory and ends after N minutes of no activity.
 * It is NOT an app login: the phone's own sessions are never touched except by "log out".
 * ===================================================================== */
const express = require('express');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const { query, run } = require('../db');

const router = express.Router();
/* [WEBHUB-SAFE] every handler answers, even on a crash; database numbers (BigInt) are converted so JSON never throws */
function safeHandler(h) {
  return function (req, res, next) {
    const send = res.json.bind(res);
    res.json = function (body) {
      try { return send(JSON.parse(JSON.stringify(body, (k, v) => (typeof v === 'bigint' ? Number(v) : v)))); }
      catch (e) { console.error('[WEBHUB] json:', e.message); return res.headersSent ? res : res.status(500).type('json').send('{"success":false,"error":"SERVER_ERROR","message":"Server error: could not build the answer."}'); }
    };
    Promise.resolve().then(() => h(req, res, next)).catch((e) => {
      console.error('[WEBHUB]', req.path, e && e.message);
      if (!res.headersSent) res.status(500).type('json').send(JSON.stringify({ success: false, error: 'SERVER_ERROR', message: 'Server error: ' + String((e && e.message) || e).slice(0, 160) }));
    });
  };
}
['get', 'post'].forEach((m) => { const o = router[m].bind(router); router[m] = (p, ...h) => o(p, ...h.map(safeHandler)); });
const DEFAULTS = {
  site_on: '1',
  preview_message: 'The Connecto website is not available right now. You can still sign in to your Security Hub.',
  signup_on: '1', hub_on: '1', delete_on: '1',
  download_url: '', support_email: '', contact_inbox: '',
  idle_minutes: '5', email_code_login: '1',
  app_package: 'com.hgt.social',
  launch_on: '1', launch_text: 'Launching January 2027',
  banner_on: '0', banner_text: ''
};
const PUBLIC_KEYS = ['site_on', 'preview_message', 'signup_on', 'hub_on', 'delete_on', 'download_url', 'support_email', 'idle_minutes', 'app_package', 'launch_on', 'launch_text', 'banner_on', 'banner_text'];
const BOOL = ['site_on', 'signup_on', 'hub_on', 'delete_on', 'email_code_login', 'launch_on', 'banner_on'];

let ready = null;
function ensure() {
  if (!ready) ready = (async () => {
    await run('CREATE TABLE IF NOT EXISTS web_settings (k TEXT PRIMARY KEY, v TEXT)');
  })().catch((e) => { ready = null; throw e; });
  return ready;
}
let cache = null, cacheAt = 0;
async function settings(fresh) {
  if (!fresh && cache && Date.now() - cacheAt < 8000) return cache;
  const S = Object.assign({}, DEFAULTS);
  try { await ensure(); for (const r of (await query('SELECT k, v FROM web_settings')).rows) if (r.k in DEFAULTS) S[r.k] = String(r.v == null ? '' : r.v); } catch (e) { /* defaults */ }
  cache = S; cacheAt = Date.now();
  return S;
}
async function getInbox() { try { return String((await settings()).contact_inbox || '').trim(); } catch (e) { return ''; } }

async function rows(sql, p) { try { return (await query(sql, p || [])).rows || []; } catch (e) { return []; } }
async function one(sql, p) { return (await rows(sql, p))[0] || null; }
const s = (v, n) => String(v == null ? '' : v).trim().slice(0, n || 200);
const sha = (x) => crypto.createHash('sha256').update(String(x)).digest('hex');
const esc = (x) => String(x == null ? '' : x).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
function clientIp(req) {
  const xf = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return (xf || (req.socket && req.socket.remoteAddress) || '').replace(/^::ffff:/, '');
}
function parseTs(v) {
  if (v == null || v === '') return 0;
  if (typeof v === 'number') return v;
  let t = String(v); if (/^\d+$/.test(t)) return Number(t);
  if (t.indexOf('T') < 0) t = t.replace(' ', 'T'); if (!/[zZ]|[+-]\d\d:?\d\d$/.test(t)) t += 'Z';
  const n = new Date(t).getTime(); return isFinite(n) ? n : 0;
}
function maskEmail(e) { e = String(e || ''); const i = e.indexOf('@'); if (i < 1) return e; return e[0] + '***' + e.slice(i > 1 ? i - 1 : i); }

/* ---------- limits ---------- */
const tries = new Map();
function limited(key, max, windowMs) {
  const now = Date.now(); const arr = (tries.get(key) || []).filter((x) => now - x < windowMs);
  if (arr.length >= max) { tries.set(key, arr); return true; }
  arr.push(now); tries.set(key, arr); if (tries.size > 8000) tries.clear(); return false;
}

/* ---------- memory: tickets (login steps) and web tokens ---------- */
const tickets = new Map(); /* id -> { uid, step, codeHash, exp, tries, sends } */
const tokens = new Map();  /* token -> { uid, last, ip } */
function sweep() { const now = Date.now(); for (const [k, v] of tickets) if (v.exp < now) tickets.delete(k); if (tokens.size > 5000) for (const [k, v] of tokens) if (now - v.last > 3600000) tokens.delete(k); }
function idleMs(S) { const m = Math.max(1, Math.min(60, Number(S.idle_minutes) || 5)); return m * 60000; }

async function webAuth(req, res, next) {
  try {
    const S = await settings();
    const tok = String(req.headers['x-web-token'] || '');
    const t = tokens.get(tok);
    if (!t) return res.status(401).json({ success: false, error: 'WEB_SESSION_EXPIRED', message: 'Please log in again.' });
    if (Date.now() - t.last > idleMs(S)) { tokens.delete(tok); return res.status(401).json({ success: false, error: 'WEB_SESSION_EXPIRED', message: 'Your session ended after ' + Math.round(idleMs(S) / 60000) + ' minutes without activity. Please log in again.' }); }
    if (S.hub_on !== '1') return res.status(403).json({ success: false, error: 'HUB_OFF', message: 'The Security Hub is switched off for now.' });
    if (String(req.query && req.query.poll) !== '1') t.last = Date.now(); /* background refresh must not keep a session alive */
    req.uid = t.uid; req.webToken = tok; req.S = S;
    next();
  } catch (e) { res.status(500).json({ success: false, error: 'SERVER_ERROR' }); }
}

/* ---------- geo (approximate, from the IP) ---------- */
const geoCache = new Map();
async function geo(ip) {
  if (!ip || /^(127\.|10\.|192\.168\.|::1|172\.(1[6-9]|2\d|3[01])\.)/.test(ip)) return null;
  const c = geoCache.get(ip); if (c && Date.now() - c.at < 3600000) return c.v;
  let v = null;
  try {
    const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), 2500);
    const r = await fetch('http://ip-api.com/json/' + encodeURIComponent(ip) + '?fields=status,country,regionName,city,lat,lon,isp', { signal: ctl.signal });
    clearTimeout(t); const j = await r.json();
    if (j && j.status === 'success') v = { lat: j.lat, lon: j.lon, city: j.city || '', region: j.regionName || '', country: j.country || '', isp: j.isp || '' };
  } catch (e) { /* no map */ }
  geoCache.set(ip, { at: Date.now(), v }); if (geoCache.size > 2000) geoCache.clear();
  return v;
}

function notifyUser(uid, title, body, type) {
  try { require('../services/fcm').sendToUser(uid, { title, body }, { type: type || 'WEB_HUB', target_type: 'hub', target_id: '' }).catch(() => { }); } catch (e) { /* optional */ }
}
function emailCode(to, name, code, why) {
  const send = global.__sendBrevoEmail;
  if (typeof send !== 'function') return Promise.resolve({ sent: false });
  const html = '<div style="font-family:Arial,sans-serif;max-width:420px;margin:auto"><h2 style="color:#1877F2">Connecto</h2><p>Hi ' + esc(name || 'there') + ',</p><p>' + esc(why) + '</p><p style="font-size:34px;letter-spacing:8px;font-weight:bold">' + esc(code) + '</p><p>It expires in 10 minutes. If this was not you, do not share the code and change your password.</p></div>';
  return Promise.resolve(send(to, 'Your Connecto web login code', html)).catch(() => ({ sent: false }));
}
function sentOk(r) { return !!(r && (r.sent === true || r.ok === true || (r.sent === undefined && r.ok !== false))); }

/* ---------------------------------- public config ---------------------------------- */
router.get('/web/config', async (req, res) => {
  const S = await settings();
  const out = {}; for (const k of PUBLIC_KEYS) out[k] = S[k];
  res.set('Cache-Control', 'no-store');
  res.json({ success: true, config: out });
});

/* ---------------------------------- login ---------------------------------- */
function issue(uid, ip, S) {
  const token = crypto.randomBytes(32).toString('hex');
  tokens.set(token, { uid, last: Date.now(), ip });
  return { token, idleMinutes: Math.round(idleMs(S) / 60000) };
}
async function userCard(uid) { return one('SELECT id, first_name, surname, username, email FROM users WHERE id=$1', [uid]); }

router.post('/web/login', async (req, res) => {
  try {
    sweep();
    const S = await settings();
    if (S.hub_on !== '1') return res.status(403).json({ success: false, error: 'HUB_OFF', message: 'The Security Hub is switched off for now.' });
    const ip = clientIp(req);
    const idf = s((req.body || {}).identifier, 200).toLowerCase();
    const pw = String((req.body || {}).password || '');
    if (!idf || !pw) return res.status(400).json({ success: false, error: 'MISSING', message: 'Enter your email or username and your password.' });
    if (limited('wl:ip:' + ip, 25, 15 * 60000) || limited('wl:id:' + idf, 8, 15 * 60000)) return res.status(429).json({ success: false, error: 'TOO_MANY', message: 'Too many tries. Please wait a few minutes.' });
    const u = await one('SELECT id, first_name, surname, username, email, password_hash, account_status FROM users WHERE (lower(email)=$1 OR lower(username)=$1) AND deleted_at IS NULL LIMIT 1', [idf]);
    let ok = false;
    try { ok = await bcrypt.compare(pw, (u && u.password_hash) || '$2a$12$invalidinvalidinvalidinvalidinvalidinvalidinvalidinvali'); } catch (e) { ok = false; }
    if (!u || !u.password_hash || !ok) return res.status(401).json({ success: false, error: 'BAD_CREDENTIALS', message: 'Email, username or password is not correct.' });
    if (String(u.account_status || 'active') !== 'active') return res.status(403).json({ success: false, error: 'NOT_ACTIVE', message: 'This account cannot sign in here right now.' });
    let tf = null, row = null;
    try { tf = require('./twofa')._test; row = await tf.getRow(u.id); } catch (e) { tf = null; row = null; }
    const id = crypto.randomBytes(24).toString('hex');
    if (row && Number(row.enabled) === 1) {
      tickets.set(id, { uid: u.id, step: 'totp', exp: Date.now() + 10 * 60000, tries: 0, sends: 0 });
      return res.json({ success: true, step: 'totp', ticket: id, message: 'Open your authenticator app and type the 6-digit code.' });
    }
    if (S.email_code_login === '1') {
      const code = String(crypto.randomInt(100000, 1000000));
      const r = await emailCode(u.email, u.first_name, code, 'Use this code to sign in to the Connecto Security Hub on the website.');
      if (!sentOk(r)) return res.status(502).json({ success: false, error: 'EMAIL_SEND_FAILED', message: 'We could not send the code to your email. Please try again.' });
      tickets.set(id, { uid: u.id, step: 'email', codeHash: sha(code), exp: Date.now() + 10 * 60000, tries: 0, sends: 1, lastSend: Date.now() });
      return res.json({ success: true, step: 'email', ticket: id, sentTo: maskEmail(u.email), message: 'We sent a 6-digit code to ' + maskEmail(u.email) + '.' });
    }
    const t = issue(u.id, ip, S);
    notifyUser(u.id, 'Website login', 'Your account was opened in the Connecto website Security Hub.', 'WEB_LOGIN');
    res.json({ success: true, step: 'done', token: t.token, idleMinutes: t.idleMinutes, user: { first_name: u.first_name, surname: u.surname, username: u.username } });
  } catch (e) { console.error('[WEBHUB] login:', e.message); res.status(500).json({ success: false, error: 'SERVER_ERROR', message: 'Something went wrong. Please try again.' }); }
});

router.post('/web/login/verify', async (req, res) => {
  try {
    const S = await settings(); const ip = clientIp(req);
    const tk = tickets.get(String((req.body || {}).ticket || ''));
    const code = String((req.body || {}).code || '').replace(/\s/g, '');
    if (!tk || tk.exp < Date.now()) return res.status(401).json({ success: false, error: 'TICKET_EXPIRED', message: 'This login expired. Please start again.' });
    if (limited('wv:ip:' + ip, 40, 15 * 60000)) return res.status(429).json({ success: false, error: 'TOO_MANY', message: 'Too many tries. Please wait a few minutes.' });
    if (!/^\d{6}$/.test(code)) return res.status(400).json({ success: false, error: 'BAD_CODE', message: 'Type the 6-digit code.' });
    if (tk.tries >= 5) { for (const [k, v] of tickets) if (v === tk) tickets.delete(k); return res.status(429).json({ success: false, error: 'TOO_MANY', message: 'Too many wrong codes. Please log in again.' }); }
    let good = false;
    if (tk.step === 'email') {
      const a = Buffer.from(sha(code)), b = Buffer.from(String(tk.codeHash));
      good = a.length === b.length && crypto.timingSafeEqual(a, b);
    } else {
      const tf = require('./twofa')._test;
      const out = await tf.withUserLock(tk.uid, async () => {
        const row = await tf.getRow(tk.uid);
        if (!row || Number(row.enabled) !== 1) return { ok: true };
        const v = await tf.verifyForUser(tk.uid, tf.decrypt(row.secret_enc), code, Number(row.last_step));
        if (!v.ok) return { ok: false, status: v.status, body: v.body };
        await run('UPDATE user_2fa SET last_step=$2 WHERE user_id=$1', [tk.uid, v.step]);
        return { ok: true };
      });
      if (!out.ok) { tk.tries++; return res.status(out.status || 401).json(Object.assign({ success: false, error: 'INVALID_CODE', message: 'That code is not correct.' }, out.body || {})); }
      good = true;
    }
    if (!good) { tk.tries++; return res.status(401).json({ success: false, error: 'INVALID_CODE', message: 'That code is not correct.', attemptsLeft: Math.max(0, 5 - tk.tries) }); }
    for (const [k, v] of tickets) if (v === tk) tickets.delete(k);
    const t = issue(tk.uid, ip, S); const u = await userCard(tk.uid);
    notifyUser(tk.uid, 'Website login', 'Your account was opened in the Connecto website Security Hub.', 'WEB_LOGIN');
    res.json({ success: true, token: t.token, idleMinutes: t.idleMinutes, user: u ? { first_name: u.first_name, surname: u.surname, username: u.username } : {} });
  } catch (e) { console.error('[WEBHUB] verify:', e.message); res.status(500).json({ success: false, error: 'SERVER_ERROR', message: 'Something went wrong. Please try again.' }); }
});

router.post('/web/login/resend', async (req, res) => {
  try {
    const tk = tickets.get(String((req.body || {}).ticket || ''));
    if (!tk || tk.exp < Date.now() || tk.step !== 'email') return res.status(401).json({ success: false, error: 'TICKET_EXPIRED', message: 'This login expired. Please start again.' });
    if (tk.sends >= 4) return res.status(429).json({ success: false, error: 'TOO_MANY', message: 'Too many codes. Please start again later.' });
    if (Date.now() - (tk.lastSend || 0) < 45000) return res.status(429).json({ success: false, error: 'WAIT', message: 'Please wait a little before asking for another code.' });
    const u = await one('SELECT first_name, email FROM users WHERE id=$1', [tk.uid]);
    const code = String(crypto.randomInt(100000, 1000000));
    const r = await emailCode(u && u.email, u && u.first_name, code, 'Use this code to sign in to the Connecto Security Hub on the website.');
    if (!sentOk(r)) return res.status(502).json({ success: false, error: 'EMAIL_SEND_FAILED', message: 'We could not send the code. Please try again.' });
    tk.codeHash = sha(code); tk.tries = 0; tk.sends++; tk.lastSend = Date.now(); tk.exp = Date.now() + 10 * 60000;
    res.json({ success: true, message: 'A new code was sent.' });
  } catch (e) { res.status(500).json({ success: false, error: 'SERVER_ERROR' }); }
});

router.post('/web/ping', webAuth, (req, res) => res.json({ success: true }));
router.post('/web/logout', (req, res) => { tokens.delete(String(req.headers['x-web-token'] || '')); res.json({ success: true }); });

/* ---------------------------------- hub ---------------------------------- */
router.get('/web/me', webAuth, async (req, res) => {
  const u = await userCard(req.uid);
  if (!u) return res.status(404).json({ success: false, error: 'NOT_FOUND' });
  res.json({ success: true, user: { first_name: u.first_name, surname: u.surname, username: u.username, email: maskEmail(u.email) }, idleMinutes: Math.round(idleMs(req.S) / 60000), delete_on: req.S.delete_on === '1', now: Date.now() });
});

router.get('/web/me/requests', webAuth, async (req, res) => {
  const now = Date.now();
  await run("UPDATE device_requests SET status='expired', payload_enc=NULL WHERE user_id=$1 AND status='pending' AND expires_at <= $2", [req.uid, now]).catch(() => { });
  const pending = await rows("SELECT id,label,ip,location,created_at,expires_at FROM device_requests WHERE user_id=$1 AND status='pending' AND expires_at > $2 ORDER BY created_at DESC LIMIT 20", [req.uid, now]);
  const recent = await rows("SELECT id,label,ip,location,status,created_at,decided_at FROM device_requests WHERE user_id=$1 AND status<>'pending' AND created_at > $2 ORDER BY created_at DESC LIMIT 15", [req.uid, now - 24 * 3600000]);
  for (const p of pending) {
    const g = await geo(p.ip);
    if (g) { p.lat = g.lat; p.lon = g.lon; p.city = g.city; p.region = g.region; p.country = g.country; p.isp = g.isp; }
  }
  res.json({ success: true, now, pending, recent });
});

router.post('/web/me/requests/:id/decision', webAuth, async (req, res) => {
  try {
    const approve = !!(req.body && (req.body.approve === true || req.body.approve === 'true'));
    const dt = require('./devicetrust');
    const out = await dt.decideCore(req.uid, req.params.id, approve);
    if (out.code === 200 && out.body && out.body.success && (out.body.status === 'approved' || out.body.status === 'declined')) {
      notifyUser(req.uid, approve ? 'Login approved' : 'Login blocked', approve ? 'You approved a new login from the website Security Hub.' : 'You blocked a new login from the website Security Hub.', 'WEB_DECISION');
    }
    res.status(out.code).json(out.body);
  } catch (e) { res.status(500).json({ success: false, error: 'DECISION_FAILED' }); }
});

/* devices = phones with a live app login */
async function liveTokens(uid) { return rows('SELECT * FROM refresh_tokens WHERE user_id=$1', [uid]); }
const gkey = (t) => (t.device_id ? String(t.device_id) : 't:' + t.id);
async function revoke(uid, list) {
  for (const t of list) if (!t.revoked_at) await run('UPDATE refresh_tokens SET revoked_at=CURRENT_TIMESTAMP WHERE id=$1 AND user_id=$2', [t.id, uid]);
  const sids = [...new Set(list.map((t) => t.session_id).filter(Boolean).map(String))];
  for (const sid of sids) {
    await run('UPDATE sessions SET revoked_at=CURRENT_TIMESTAMP WHERE id=$1 AND user_id=$2', [sid, uid]).catch(() => { });
    try { if (global.__revokedSessions) global.__revokedSessions.add(sid); } catch (e) { /* optional */ }
  }
}
router.get('/web/me/devices', webAuth, async (req, res) => {
  const now = Date.now();
  const live = (await liveTokens(req.uid)).filter((t) => !t.revoked_at && parseTs(t.expires_at) > now);
  const trusted = {}; (await rows('SELECT * FROM trusted_devices WHERE user_id=$1', [req.uid])).forEach((r) => { trusted[String(r.device_id)] = r; });
  const groups = {};
  for (const t of live) { const k = gkey(t); const c = parseTs(t.created_at); const g = groups[k] || (groups[k] = { tok: t, first: c, last: c }); if (c > g.last) { g.last = c; g.tok = t; } if (c && (!g.first || c < g.first)) g.first = c; }
  const list = Object.keys(groups).map((k) => {
    const g = groups[k], t = g.tok, tr = t.device_id ? trusted[String(t.device_id)] : null;
    return { id: k, name: t.device_name || t.device_type || 'Unknown device', type: t.device_type || '', os: t.os_version || '', appVersion: t.app_version || '', ip: t.ip_address || '', location: (tr && tr.location) || '', lastSeenMs: Math.max(g.last || 0, tr ? Number(tr.last_seen) || 0 : 0), firstSeenMs: (tr && Number(tr.first_seen)) || g.first || 0, trusted: !!tr };
  }).sort((a, b) => b.lastSeenMs - a.lastSeenMs);
  res.json({ success: true, devices: list, now });
});
router.post('/web/me/devices/logout', webAuth, async (req, res) => {
  const id = s((req.body || {}).id, 200); if (!id) return res.status(400).json({ success: false, error: 'BAD_INPUT', message: 'Choose a device.' });
  const target = (await liveTokens(req.uid)).filter((t) => gkey(t) === id);
  if (!target.length) return res.status(404).json({ success: false, error: 'NOT_FOUND', message: 'That device is not connected any more.' });
  await revoke(req.uid, target);
  if (id.indexOf('t:') !== 0) await run('DELETE FROM trusted_devices WHERE user_id=$1 AND device_id=$2', [req.uid, id]).catch(() => { });
  res.json({ success: true });
});
router.post('/web/me/devices/logout-all', webAuth, async (req, res) => {
  await revoke(req.uid, await liveTokens(req.uid));
  await run('DELETE FROM trusted_devices WHERE user_id=$1', [req.uid]).catch(() => { });
  res.json({ success: true });
});

router.post('/web/me/report', webAuth, async (req, res) => {
  try {
    const u = await userCard(req.uid); const b = req.body || {};
    const kind = s(b.kind, 40) || 'Other', who = s(b.target, 160), details = s(b.details, 1800);
    if (details.length < 10) return res.status(400).json({ success: false, error: 'SHORT', message: 'Please write a little more.' });
    if (limited('wr:' + req.uid, 6, 3600000)) return res.status(429).json({ success: false, error: 'TOO_MANY', message: 'You have sent several reports already. Please wait a little.' });
    const title = ('Report: ' + kind).slice(0, 100);
    const message = (who ? 'About: ' + who + '\n\n' : '') + details + '\n\n(Sent from the website Security Hub by @' + u.username + ')';
    const id = crypto.randomUUID();
    await run('CREATE TABLE IF NOT EXISTS contact_msgs (id TEXT PRIMARY KEY, user_id TEXT, email TEXT NOT NULL, title TEXT NOT NULL, message TEXT NOT NULL, ip TEXT, emailed INTEGER DEFAULT 0, read_at TEXT, created_at TEXT NOT NULL)');
    await run('INSERT INTO contact_msgs (id,user_id,email,title,message,ip,created_at) VALUES ($1,$2,$3,$4,$5,$6,$7)', [id, req.uid, String(u.email || '').toLowerCase(), title, message, clientIp(req), new Date().toISOString()]);
    const inbox = (await getInbox()) || s(process.env.CONTACT_INBOX, 200);
    if (inbox && typeof global.__sendBrevoEmail === 'function') {
      try { const r = await global.__sendBrevoEmail(inbox, '[Connecto web] ' + title, '<div style="font-family:Arial,sans-serif;font-size:15px"><p><b>' + esc(title) + '</b></p><p>From: ' + esc(u.email) + ' (@' + esc(u.username) + ')</p><p style="white-space:pre-wrap">' + esc(message) + '</p></div>'); if (sentOk(r)) await run('UPDATE contact_msgs SET emailed=1 WHERE id=$1', [id]); } catch (e) { /* saved anyway */ }
    }
    res.json({ success: true, id });
  } catch (e) { console.error('[WEBHUB] report:', e.message); res.status(500).json({ success: false, error: 'SERVER_ERROR', message: 'Could not send the report. Please try again.' }); }
});

router.post('/web/me/delete', webAuth, async (req, res) => {
  try {
    if (req.S.delete_on !== '1') return res.status(403).json({ success: false, error: 'DELETE_OFF', message: 'Deleting an account on the website is switched off for now. Please use the app.' });
    if (limited('wd:' + req.uid, 6, 10 * 60000)) return res.status(429).json({ success: false, error: 'TOO_MANY_TRIES', message: 'Too many wrong passwords. Try again in 10 minutes.' });
    const pw = String((req.body || {}).password || '');
    if (!pw) return res.status(400).json({ success: false, error: 'PASSWORD_REQUIRED', message: 'Enter your password.' });
    const u = await one('SELECT id, password_hash FROM users WHERE id=$1', [req.uid]);
    let ok = false; try { ok = !!(u && u.password_hash) && await bcrypt.compare(pw, u.password_hash); } catch (e) { ok = false; }
    if (!ok) return res.status(403).json({ success: false, error: 'WRONG_PASSWORD', message: 'That password is not correct.' });
    let wiped = false;
    try { await require('./adminhq3').wipeUser(req.uid); wiped = !(await one('SELECT id FROM users WHERE id=$1', [req.uid])); } catch (e) { console.error('[WEBHUB] wipe:', e.message); }
    if (!wiped) await run("UPDATE users SET deleted_at=CURRENT_TIMESTAMP, account_status='deleted', password_hash='x', email='deleted_'||id||'@deleted.invalid' WHERE id=$1", [req.uid]).catch(() => { });
    for (const sql of ['UPDATE refresh_tokens SET revoked_at=CURRENT_TIMESTAMP WHERE user_id=$1', 'UPDATE sessions SET revoked_at=CURRENT_TIMESTAMP WHERE user_id=$1']) await run(sql, [req.uid]).catch(() => { });
    for (const [k, v] of tokens) if (v.uid === req.uid) tokens.delete(k);
    res.json({ success: true, message: 'Account deleted.' });
  } catch (e) { console.error('[WEBHUB] delete:', e.message); res.status(500).json({ success: false, error: 'SERVER_ERROR', message: 'Could not delete the account. Try again.' }); }
});

/* dashboard script */
router.get('/app/web-ui.js', (req, res) => {
  try { res.set('Content-Type', 'application/javascript; charset=utf-8'); res.set('Cache-Control', 'no-store'); res.send(require('fs').readFileSync(require('path').join(__dirname, 'web-ui.client.js'), 'utf8')); }
  catch (e) { res.status(404).send('/* missing */'); }
});

/* ---------------------------------- dashboard ---------------------------------- */
const admin = {
  async get() { const S = await settings(true); return { settings: S, bools: BOOL, hub_requests_live: tokens.size }; },
  async save(b) {
    await ensure(); b = b || {};
    for (const k of Object.keys(DEFAULTS)) {
      if (!(k in b)) continue;
      let v = b[k];
      if (BOOL.indexOf(k) >= 0) v = (v === true || v === '1' || v === 1 || v === 'true') ? '1' : '0';
      else v = s(v, k === 'preview_message' || k === 'banner_text' ? 400 : 240);
      if (k === 'idle_minutes') { const n = Math.round(Number(v)); if (!(n >= 1 && n <= 60)) return { error: 'Idle minutes must be from 1 to 60.' }; v = String(n); }
      if ((k === 'download_url') && v && !/^https:\/\/[^\s"|]+$/.test(v)) return { error: 'The download link must start with https:// and have no spaces.' };
      if ((k === 'support_email' || k === 'contact_inbox') && v && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(v)) return { error: 'That email address does not look right.' };
      if (k === 'app_package' && v && !/^[A-Za-z0-9_.]{3,120}$/.test(v)) return { error: 'The app package name does not look right.' };
      await run('INSERT INTO web_settings (k, v) VALUES ($1,$2) ON CONFLICT(k) DO UPDATE SET v=excluded.v', [k, v]);
    }
    cache = null;
    return { ok: true };
  }
};
module.exports = { router, admin, getInbox, settings };
