/* [HQ3] Admin power tools + unique usernames.
 *   Admin:  set/generate a user's password, password look-up (status only), rename username,
 *           duplicate-username scan + fix, deleted accounts, sign-up codes, full wipe helper.
 *   Public: GET /users/username-available?u=name  -> {available, suggestions}
 *   Boot:   fixes duplicate usernames once, then locks usernames with a unique index. */
const express = require('express');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const { query, run } = require('../db');

const router = express.Router();
const s = (v, n) => (v == null ? '' : String(v).trim().slice(0, n || 200));
async function rows(sql, p) { try { return (await query(sql, p || [])).rows || []; } catch (e) { return []; } }
async function one(sql, p) { return (await rows(sql, p))[0] || null; }
const clean = (u) => String(u || '').toLowerCase().replace(/[^a-z0-9_]/g, '').slice(0, 32);
const RESERVED = ['connecto', 'official', 'admin', 'administrator', 'support', 'security', 'help', 'moderator', 'team', 'ceo', 'root'];

async function taken(name, exceptId) {
  const r = await one('SELECT id FROM users WHERE lower(username)=lower($1)' + (exceptId ? ' AND id<>$2' : '') + ' LIMIT 1', exceptId ? [name, exceptId] : [name]);
  return !!r;
}
/* up to n free names close to the wanted one */
async function suggest(base, n, exceptId) {
  base = clean(base) || 'user';
  const out = [];
  const tryName = async (c) => {
    c = clean(c);
    if (c.length < 3 || RESERVED.includes(c) || out.includes(c)) return;
    if (!(await taken(c, exceptId))) out.push(c);
  };
  for (let i = 2; out.length < (n || 3) && i < 60; i++) {
    await tryName(base.slice(0, 32 - String(i).length - 1) + '_' + i);
    if (out.length < (n || 3) && i % 3 === 0) await tryName(base.slice(0, 29) + Math.floor(100 + Math.random() * 900));
  }
  return out;
}
global.__suggestUsernames = suggest;

/* ---------- duplicates ---------- */
async function duplicates() {
  return rows(`SELECT lower(username) AS name, COUNT(*) AS n FROM users
               WHERE username IS NOT NULL AND username<>'' GROUP BY lower(username) HAVING COUNT(*)>1 ORDER BY n DESC`);
}
async function fixDuplicates() {
  let changed = 0;
  for (const d of await duplicates()) {
    const list = await rows('SELECT id, username FROM users WHERE lower(username)=$1 ORDER BY created_at ASC, id ASC', [d.name]);
    for (const u of list.slice(1)) {            // the oldest account keeps the name
      const free = (await suggest(u.username, 1, u.id))[0];
      if (!free) continue;
      await run('UPDATE users SET username=$1, updated_at=CURRENT_TIMESTAMP WHERE id=$2', [free, u.id]);
      changed++;
    }
  }
  return changed;
}
async function lockIndex() {
  try {
    await run("CREATE UNIQUE INDEX IF NOT EXISTS idx_users_username_ci ON users(lower(username)) WHERE username IS NOT NULL AND username<>''");
    return true;
  } catch (e) { console.error('[HQ3] unique username index:', e.message); return false; }
}
let booted = false;
async function boot() {
  if (booted) return; booted = true;
  try { const n = await fixDuplicates(); if (n) console.log('[HQ3] renamed ' + n + ' duplicate usernames'); await lockIndex(); }
  catch (e) { console.error('[HQ3] boot:', e.message); }
}
setTimeout(boot, 8000);

router.get('/users/username-available', async (req, res) => {
  try {
    const u = clean(req.query.u);
    if (!/^[a-z0-9_]{3,32}$/.test(u)) return res.json({ success: true, available: false, valid: false, message: 'Use 3-32 letters, numbers or underscores.', suggestions: [] });
    let me = null;
    try { const jwt = require('jsonwebtoken'); const env = require('../config/env'); const h = req.headers.authorization || ''; if (h.startsWith('Bearer ')) me = jwt.verify(h.slice(7), env.jwt.secret).sub; } catch (_) { /* anonymous is fine */ }
    const bad = RESERVED.includes(u) || (await taken(u, me));
    res.json({ success: true, valid: true, available: !bad, message: bad ? 'That username is taken. Try one of these.' : 'Available', suggestions: bad ? await suggest(u, 3, me) : [] });
  } catch (e) { res.status(500).json({ success: false, error: 'SERVER_ERROR' }); }
});

/* ---------- wipe everything of one user (storage files + every row) ---------- */
async function wipeUser(id) {
  let files = 0;
  try {
    const b2 = require('../providers/b2');
    const m = await rows('SELECT storage_key FROM media WHERE owner_id=$1 AND storage_key IS NOT NULL', [id]);
    for (const r of m) { try { await b2.remove(r.storage_key); files++; } catch (_) { /* file already gone */ } }
  } catch (_) { /* storage not configured */ }
  const out = await require('./batch2')._test.purgeUser(id);
  return { rows: out.rows, files };
}

const pwOk = (p) => typeof p === 'string' && p.length >= 8 && p.length <= 100;
function tempPassword() {
  const A = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789';
  let p = ''; for (let i = 0; i < 10; i++) p += A[crypto.randomInt(A.length)];
  return p + crypto.randomInt(10, 99);
}
async function applyPassword(id, plain) {
  const hash = await bcrypt.hash(plain, 12);
  await run('UPDATE users SET password_hash=$1, updated_at=CURRENT_TIMESTAMP WHERE id=$2', [hash, id]);
  for (const sql of ['UPDATE refresh_tokens SET revoked_at=CURRENT_TIMESTAMP WHERE user_id=$1', 'UPDATE sessions SET revoked_at=CURRENT_TIMESTAMP WHERE user_id=$1']) { try { await run(sql, [id]); } catch (_) { /* table differs */ } }
}

function admin(r, d) {
  const { adminAuth, wrap, audit, forget } = d;
  const lab = (u) => (u && (u.username || u.email)) || '';
  const user = (id) => one('SELECT id, email, username, first_name, surname, account_status, is_owner, created_at, updated_at, password_hash FROM users WHERE id=$1', [id]);

  /* change password: the old one stops working at once, the person is signed out everywhere */
  r.post('/hq/users/:id/set-password', adminAuth, wrap(async (req, res) => {
    const u = await user(req.params.id);
    if (!u) return res.status(404).json({ success: false, error: 'NOT_FOUND' });
    const pw = (req.body || {}).password;
    if (!pwOk(pw)) return res.status(400).json({ success: false, error: 'BAD_PASSWORD', message: 'Use 8 to 100 characters.' });
    await applyPassword(u.id, pw);
    try { forget && forget(u.id); } catch (_) { /* ignore */ }
    await audit(req, 'USER_PASSWORD_SET', 'user', u.id, { by: 'admin' }, lab(u));
    res.json({ success: true });
  }));
  r.post('/hq/users/:id/temp-password', adminAuth, wrap(async (req, res) => {
    const u = await user(req.params.id);
    if (!u) return res.status(404).json({ success: false, error: 'NOT_FOUND' });
    const pw = tempPassword();
    await applyPassword(u.id, pw);
    try { forget && forget(u.id); } catch (_) { /* ignore */ }
    await audit(req, 'USER_PASSWORD_TEMP', 'user', u.id, { by: 'admin' }, lab(u));
    res.json({ success: true, password: pw });
  }));
  /* password look-up: passwords are stored scrambled (bcrypt) and cannot be read back by anyone */
  r.get('/hq/users/:id/password-info', adminAuth, wrap(async (req, res) => {
    const u = await user(req.params.id);
    if (!u) return res.status(404).json({ success: false, error: 'NOT_FOUND' });
    const h = String(u.password_hash || '');
    res.json({ success: true, hasPassword: !!h, scheme: h.startsWith('$2') ? 'bcrypt (one-way, cannot be read)' : (h ? 'unknown' : 'none'), cost: h.startsWith('$2') ? Number(h.split('$')[2]) || null : null, lastUpdated: u.updated_at, canRead: false });
  }));

  r.post('/hq/users/:id/username', adminAuth, wrap(async (req, res) => {
    const u = await user(req.params.id);
    if (!u) return res.status(404).json({ success: false, error: 'NOT_FOUND' });
    const name = clean((req.body || {}).username);
    if (!/^[a-z0-9_]{3,32}$/.test(name)) return res.status(400).json({ success: false, error: 'BAD_USERNAME', message: 'Use 3-32 letters, numbers or underscores.' });
    if (await taken(name, u.id)) return res.status(409).json({ success: false, error: 'USERNAME_TAKEN', message: 'Taken. Try: ' + (await suggest(name, 3, u.id)).join(', ') });
    await run('UPDATE users SET username=$1, updated_at=CURRENT_TIMESTAMP WHERE id=$2', [name, u.id]);
    try { forget && forget(u.id); } catch (_) { /* ignore */ }
    await audit(req, 'USER_USERNAME_SET', 'user', u.id, { from: u.username, to: name }, name);
    res.json({ success: true, username: name });
  }));
  /* [CHANGE-NAME] first name, last name and username in one go */
  r.get('/hq/users/:id/name-check', adminAuth, wrap(async (req, res) => {
    const u = await user(req.params.id);
    if (!u) return res.status(404).json({ success: false, error: 'NOT_FOUND' });
    const name = clean(req.query.u);
    if (!/^[a-z0-9_]{3,32}$/.test(name)) return res.json({ success: true, state: 'bad', message: 'Use 3-32 letters, numbers or underscores (no spaces).' });
    if (String(u.username || '').toLowerCase() === name) return res.json({ success: true, state: 'same', message: 'This is their current username.' });
    if (await taken(name, u.id)) return res.json({ success: true, state: 'taken', message: 'Already used by someone else. Try: ' + ((await suggest(name, 3, u.id)).join(', ') || 'another name'), suggestions: await suggest(name, 3, u.id) });
    res.json({ success: true, state: 'free', message: 'Available' });
  }));
  r.post('/hq/users/:id/name', adminAuth, wrap(async (req, res) => {
    const u = await user(req.params.id);
    if (!u) return res.status(404).json({ success: false, error: 'NOT_FOUND' });
    const b = req.body || {};
    const nm = (v) => String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f]/g, '').replace(/\s+/g, ' ').trim().slice(0, 50);
    const fn = nm(b.first_name), sn = nm(b.surname), un = b.username === undefined ? '' : clean(b.username);
    const set = [], args = []; const add = (c, v) => { args.push(v); set.push(c + '=$' + args.length); };
    if (fn && fn !== (u.first_name || '')) add('first_name', fn);
    if (sn && sn !== (u.surname || '')) add('surname', sn);
    if (un && un.toLowerCase() !== String(u.username || '').toLowerCase()) {
      if (!/^[a-z0-9_]{3,32}$/.test(un)) return res.status(400).json({ success: false, error: 'BAD_USERNAME', message: 'Use 3-32 letters, numbers or underscores (no spaces).' });
      if (await taken(un, u.id)) return res.status(409).json({ success: false, error: 'USERNAME_TAKEN', message: 'That username is already used by someone else. Try: ' + (await suggest(un, 3, u.id)).join(', ') });
      add('username', un);
    } else if (un && un !== String(u.username || '')) add('username', un);
    if (!set.length) return res.json({ success: true, changed: false, message: 'Nothing to change.' });
    args.push(u.id);
    try { await run('UPDATE users SET ' + set.join(', ') + ', updated_at=CURRENT_TIMESTAMP WHERE id=$' + args.length, args); }
    catch (e) { return res.status(409).json({ success: false, error: 'USERNAME_TAKEN', message: 'That username is already used by someone else.' }); }
    try { forget && forget(u.id); } catch (_) { /* ignore */ }
    await audit(req, 'USER_NAME_SET', 'user', u.id, { from: [u.first_name, u.surname, u.username].join(' | '), to: [fn || u.first_name, sn || u.surname, un || u.username].join(' | ') }, un || u.username);
    res.json({ success: true, changed: true, first_name: fn || u.first_name, surname: sn || u.surname, username: un || u.username });
  }));
  r.get('/hq/usernames/duplicates', adminAuth, wrap(async (req, res) => {
    const list = await duplicates();
    const out = [];
    for (const dd of list.slice(0, 50)) out.push({ name: dd.name, count: dd.n, users: await rows('SELECT id, email, created_at FROM users WHERE lower(username)=$1 ORDER BY created_at ASC', [dd.name]) });
    res.json({ success: true, groups: out, locked: !!(await one("SELECT name FROM sqlite_master WHERE type='index' AND name='idx_users_username_ci'")) });
  }));
  r.post('/hq/usernames/fix', adminAuth, wrap(async (req, res) => {
    const n = await fixDuplicates(); const locked = await lockIndex();
    await audit(req, 'USERNAMES_FIXED', 'system', 'usernames', { renamed: n }, 'usernames');
    res.json({ success: true, renamed: n, locked });
  }));

  r.get('/hq/deleted-accounts', adminAuth, wrap(async (req, res) => {
    res.json({ success: true, items: await rows("SELECT id, email, username, first_name, surname, deleted_at, created_at FROM users WHERE account_status='deleted' ORDER BY deleted_at DESC LIMIT 200") });
  }));
  r.get('/hq/signup-codes', adminAuth, wrap(async (req, res) => {
    const list = await rows('SELECT email, expires_at, tries, used_at, last_sent_at, sends_hour, created_at FROM signup_codes ORDER BY last_sent_at DESC LIMIT 200');
    const now = Date.now();
    res.json({ success: true, items: list.map((x) => Object.assign({}, x, { state: x.used_at ? 'used' : Date.parse(x.expires_at) < now ? 'expired' : Number(x.tries) >= 6 ? 'locked' : 'waiting' })), waiting: list.filter((x) => !x.used_at && Date.parse(x.expires_at) >= now).length });
  }));
  r.post('/hq/signup-codes/clear', adminAuth, wrap(async (req, res) => {
    const email = s((req.body || {}).email, 254).toLowerCase();
    if (email) await run('DELETE FROM signup_codes WHERE email=$1', [email]);
    else await run("DELETE FROM signup_codes WHERE used_at IS NOT NULL OR expires_at < $1", [new Date().toISOString()]);
    res.json({ success: true });
  }));
}

module.exports = { router, admin, wipeUser, suggest, fixDuplicates };
