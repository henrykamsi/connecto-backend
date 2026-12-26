/**
 * recharge.js  --  Connecto user recharge (pay to keep using the app)  [RECHARGE]
 *
 *  - you start a recharge for ALL users or for chosen users, with an amount (and an optional end time)
 *  - a person in it sees "PAY TO CONTINUE USING THE APP." with a Pay Now button
 *  - they may skip: then they are in Restriction Mode (only the feed opens, every tap shows the unlock pop-up)
 *  - payment goes through Squad (GTCO). The money is accepted ONLY after the server asks Squad
 *    itself and the amount matches. The webhook signature is checked and recorded too.
 *  - paid = unlocked for good (until you start a new recharge). The person gets a push.
 *  - if you set an end time and it passes, everyone still unpaid is unlocked by itself (with a push)
 *  - the dashboard shows who paid, who is locked, who is in restriction mode, who never opened the app,
 *    and who opened the payment and left
 */
const express = require('express');
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const { v4: uuidv4 } = require('uuid');
const env = require('../config/env');
const { query, run } = require('../db');

const router = express.Router();
const REF = 'connecto-rc-';
const UNIT_MS = { minutes: 60000, hours: 3600000, days: 86400000, weeks: 604800000 };
const HEADLINE = 'PAY TO CONTINUE USING THE APP.';

let ready = null;
function ensure() {
  if (!ready) {
    ready = (async () => {
      await run('CREATE TABLE IF NOT EXISTS recharge_campaigns (id TEXT PRIMARY KEY, title TEXT, amount_ngn INTEGER NOT NULL, scope TEXT NOT NULL, allow_skip INTEGER NOT NULL DEFAULT 1, expires_ms INTEGER NOT NULL DEFAULT 0, active INTEGER NOT NULL DEFAULT 1, created_ms INTEGER NOT NULL, ended_ms INTEGER NOT NULL DEFAULT 0, created_at TEXT)');
      await run('CREATE TABLE IF NOT EXISTS recharge_targets (campaign_id TEXT NOT NULL, user_id TEXT NOT NULL, status TEXT NOT NULL DEFAULT \'locked\', first_seen_ms INTEGER NOT NULL DEFAULT 0, last_seen_ms INTEGER NOT NULL DEFAULT 0, pay_tapped_ms INTEGER NOT NULL DEFAULT 0, left_ms INTEGER NOT NULL DEFAULT 0, skipped_ms INTEGER NOT NULL DEFAULT 0, paid_ms INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (campaign_id, user_id))');
      await run('CREATE INDEX IF NOT EXISTS idx_rc_targets_user ON recharge_targets(user_id)');
      await run('CREATE TABLE IF NOT EXISTS recharge_payments (ref TEXT PRIMARY KEY, campaign_id TEXT NOT NULL, user_id TEXT NOT NULL, amount_ngn INTEGER NOT NULL, status TEXT NOT NULL DEFAULT \'pending\', sig_ok INTEGER NOT NULL DEFAULT -1, created_ms INTEGER NOT NULL, paid_ms INTEGER NOT NULL DEFAULT 0)');
      await run('CREATE INDEX IF NOT EXISTS idx_rc_pay_user ON recharge_payments(user_id)');
      await run('CREATE TABLE IF NOT EXISTS recharge_events (id TEXT PRIMARY KEY, campaign_id TEXT NOT NULL, user_id TEXT NOT NULL, type TEXT NOT NULL, at_ms INTEGER NOT NULL)');
      await run('CREATE INDEX IF NOT EXISTS idx_rc_events ON recharge_events(campaign_id, user_id)');
    })().catch((e) => { ready = null; throw e; });
  }
  return ready;
}
async function rows(sql, p) { try { return (await query(sql, p || [])).rows || []; } catch (e) { console.error('[RECHARGE]', e.message); return []; } }
const N = (n) => 'N' + Number(n).toLocaleString('en-NG');
const nameOf = (u) => ((u.first_name || '') + ' ' + (u.surname || '')).trim() || u.username || 'User';

async function event(cid, uid, type) {
  try { await run('INSERT INTO recharge_events (id, campaign_id, user_id, type, at_ms) VALUES ($1,$2,$3,$4,$5)', [uuidv4(), cid, uid, type, Date.now()]); } catch (_) { }
}
async function tell(userId, type, title, body, data) {
  try { await require('../services/notifications').notify({ userId, type, title, body, targetType: 'recharge', targetId: '', data: data || {} }); return; } catch (e) { /* plain push instead */ }
  try { await require('../services/fcm').sendToUser(userId, { title, body }, { type, target_type: 'recharge', target_id: '' }); } catch (e) { /* best effort */ }
}
function tellMany(ids, type, title, body) {
  const list = ids.slice();
  (async () => { for (const id of list) { await tell(id, type, title, body); await new Promise((r) => setTimeout(r, 40)); } })().catch(() => { });
}

/* ---------------------------- campaigns that apply right now ---------------------------- */
let cache = { at: 0, list: [] };
async function activeCampaigns(force) {
  if (!force && Date.now() - cache.at < 4000) return cache.list;
  const list = await rows('SELECT * FROM recharge_campaigns WHERE active=1 ORDER BY created_ms DESC');
  cache = { at: Date.now(), list };
  return list;
}
function dropCache() { cache = { at: 0, list: [] }; }

async function state(uid) {
  await ensure();
  const now = Date.now();
  const cs = (await activeCampaigns()).filter((c) => !Number(c.expires_ms) || Number(c.expires_ms) > now);
  for (const c of cs) {
    let t = (await rows('SELECT status, last_seen_ms FROM recharge_targets WHERE campaign_id=$1 AND user_id=$2 LIMIT 1', [c.id, uid]))[0];
    if (!t) {
      if (c.scope !== 'all') continue;
      try { await run("INSERT INTO recharge_targets (campaign_id, user_id, status) VALUES ($1,$2,'locked')", [c.id, uid]); } catch (_) { }
      t = { status: 'locked', last_seen_ms: 0 };
    }
    if (t.status === 'locked' || t.status === 'restricted') {
      await run('UPDATE recharge_targets SET last_seen_ms=$1, first_seen_ms=CASE WHEN first_seen_ms=0 THEN $1 ELSE first_seen_ms END WHERE campaign_id=$2 AND user_id=$3', [now, c.id, uid]);
      if (now - Number(t.last_seen_ms || 0) > 30 * 60000) await event(c.id, uid, 'opened_app');
      return { mode: t.status, campaign_id: c.id, title: c.title || 'Recharge', amount_ngn: Number(c.amount_ngn), allow_skip: Number(c.allow_skip) === 1, expires_ms: Number(c.expires_ms) || 0, headline: HEADLINE };
    }
  }
  return { mode: 'none' };
}

/* ---------------------------- Squad: ask Squad itself ---------------------------- */
async function squadVerify(ref) {
  const squad = require('../providers/squad');
  const c = await squad.getSquadCreds();
  if (!c.secretKey) throw new Error('Squad key missing');
  const base = String(c.secretKey).indexOf('sandbox_') === 0 ? 'https://sandbox-api-d.squadco.com' : 'https://api-d.squadco.com';
  const r = await fetch(base + '/transaction/verify/' + encodeURIComponent(ref), { headers: { Authorization: 'Bearer ' + c.secretKey, accept: 'application/json' } });
  const j = await r.json().catch(() => ({}));
  const d = j.data || {};
  return { ok: r.ok && j.success !== false && String(d.transaction_status || '').toLowerCase() === 'success', amountRaw: Number(d.transaction_amount || 0) };
}
/* Squad signs the body with HMAC-SHA512 (secret key) in x-squad-encrypted-body. 1 = matches, 0 = wrong, -1 = could not check */
async function signatureState(req) {
  try {
    const h = String((req.headers && (req.headers['x-squad-encrypted-body'] || req.headers['X-Squad-Encrypted-Body'])) || '').trim();
    if (!h) return -1;
    const c = await require('../providers/squad').getSquadCreds();
    if (!c.secretKey) return -1;
    const raw = Buffer.isBuffer(req.rawBody) ? req.rawBody : Buffer.from(JSON.stringify(req.body || {}));
    const want = crypto.createHmac('sha512', c.secretKey).update(raw).digest('hex');
    const a = Buffer.from(want.toLowerCase()), b = Buffer.from(h.toLowerCase());
    return a.length === b.length && crypto.timingSafeEqual(a, b) ? 1 : 0;
  } catch (e) { return -1; }
}

async function settle(ref, sig) {
  await ensure();
  const p = (await rows('SELECT * FROM recharge_payments WHERE ref=$1 LIMIT 1', [ref]))[0];
  if (!p) return { found: false };
  if (p.status === 'paid') return { found: true, status: 'paid', pay: p };
  if (typeof sig === 'number' && sig >= 0) await run('UPDATE recharge_payments SET sig_ok=$1 WHERE ref=$2', [sig, ref]);
  let v;
  try { v = await squadVerify(ref); } catch (e) { console.error('[RECHARGE verify]', e.message); return { found: true, status: 'pending', pay: p }; }
  if (!v.ok) return { found: true, status: 'pending', pay: p };
  if (v.amountRaw !== Number(p.amount_ngn) * 100) {
    console.error('[RECHARGE] amount mismatch for', ref, 'paid', v.amountRaw, 'expected', Number(p.amount_ngn) * 100);
    await run("UPDATE recharge_payments SET status='mismatch' WHERE ref=$1 AND status='pending'", [ref]);
    return { found: true, status: 'mismatch', pay: p };
  }
  const now = Date.now();
  const w = await run("UPDATE recharge_payments SET status='paid', paid_ms=$1 WHERE ref=$2 AND status='pending'", [now, ref]);
  if (w && w.rowsAffected) {
    await run("UPDATE recharge_targets SET status='paid', paid_ms=$1 WHERE campaign_id=$2 AND user_id=$3", [now, p.campaign_id, p.user_id]);
    await event(p.campaign_id, p.user_id, 'paid');
    await tell(p.user_id, 'RECHARGE_PAID', 'Payment received', 'Thank you. ' + N(p.amount_ngn) + ' received. Your app is unlocked.', { campaign_id: p.campaign_id });
  }
  return { found: true, status: 'paid', pay: p };
}

/* ---------------------------- auth ---------------------------- */
async function auth(req, res, next) {
  try {
    const h = String(req.headers.authorization || '');
    if (!h.startsWith('Bearer ')) return res.status(401).json({ success: false, error: 'AUTH_REQUIRED' });
    const p = jwt.verify(h.slice(7), env.jwt.secret);
    const u = await query('SELECT id, email FROM users WHERE id=$1 LIMIT 1', [p.sub]);
    if (!u.rows.length) return res.status(401).json({ success: false, error: 'USER_NOT_FOUND' });
    req.user = u.rows[0];
    next();
  } catch (e) { res.status(401).json({ success: false, error: 'INVALID_SESSION' }); }
}
function wrap(fn) { return (req, res, next) => Promise.resolve(fn(req, res, next)).catch((e) => { console.error('[RECHARGE]', req.path, e && e.message); if (!res.headersSent) res.status(500).json({ success: false, error: 'SERVER_ERROR', message: 'Something went wrong.' }); }); }

/* ---------------------------- app routes ---------------------------- */
router.get('/recharge/state', auth, wrap(async (req, res) => { res.json(Object.assign({ success: true }, await state(req.user.id))); }));

router.post('/recharge/skip', auth, wrap(async (req, res) => {
  const st = await state(req.user.id);
  if (st.mode === 'none') return res.json({ success: true, mode: 'none' });
  if (!st.allow_skip) return res.status(403).json({ success: false, error: 'NO_SKIP', message: 'Payment is needed to continue.' });
  if (st.mode === 'locked') {
    await run("UPDATE recharge_targets SET status='restricted', skipped_ms=$1 WHERE campaign_id=$2 AND user_id=$3 AND status='locked'", [Date.now(), st.campaign_id, req.user.id]);
    await event(st.campaign_id, req.user.id, 'skipped');
  }
  res.json(Object.assign({ success: true }, await state(req.user.id)));
}));

router.post('/recharge/pay', auth, wrap(async (req, res) => {
  const st = await state(req.user.id);
  if (st.mode === 'none') return res.json({ success: true, mode: 'none', message: 'Nothing to pay.' });
  const ref = REF + uuidv4().replace(/-/g, '');
  await run("INSERT INTO recharge_payments (ref, campaign_id, user_id, amount_ngn, status, created_ms) VALUES ($1,$2,$3,$4,'pending',$5)", [ref, st.campaign_id, req.user.id, st.amount_ngn, Date.now()]);
  await run('UPDATE recharge_targets SET pay_tapped_ms=$1 WHERE campaign_id=$2 AND user_id=$3', [Date.now(), st.campaign_id, req.user.id]);
  await event(st.campaign_id, req.user.id, 'pay_tapped');
  let url = null;
  try { url = await require('../providers/squad').initTransaction({ email: req.user.email, amountKobo: st.amount_ngn * 100, reference: ref, callbackUrl: 'connecto://payment-return?ref=' + ref }); }
  catch (e) { console.error('[RECHARGE init]', e.message); }
  if (!url) { await run("UPDATE recharge_payments SET status='failed' WHERE ref=$1", [ref]); return res.status(502).json({ success: false, error: 'PAY_UNAVAILABLE', message: 'Could not open the payment page. Try again in a moment.' }); }
  res.json({ success: true, reference: ref, amount_ngn: st.amount_ngn, checkout_url: url });
}));

router.get('/recharge/status/:ref', auth, wrap(async (req, res) => {
  await ensure();
  const ref = String(req.params.ref || '');
  const p = (await rows('SELECT user_id FROM recharge_payments WHERE ref=$1 LIMIT 1', [ref]))[0];
  if (!p || p.user_id !== req.user.id) return res.status(404).json({ success: false, error: 'NOT_FOUND' });
  const r = await settle(ref);
  res.json(Object.assign({ success: true, status: r.status }, await state(req.user.id)));
}));

router.post('/recharge/event', auth, wrap(async (req, res) => {
  const type = String((req.body || {}).type || '');
  if (['returned_unpaid', 'saw_lock', 'saw_popup'].indexOf(type) < 0) return res.json({ success: true });
  const st = await state(req.user.id);
  if (st.mode === 'none') return res.json({ success: true });
  if (type === 'returned_unpaid') await run('UPDATE recharge_targets SET left_ms=$1 WHERE campaign_id=$2 AND user_id=$3', [Date.now(), st.campaign_id, req.user.id]);
  await event(st.campaign_id, req.user.id, type);
  res.json({ success: true });
}));

/* Squad calls this. Not a recharge payment: the next handler (Stars) carries on. */
router.post('/payments/webhook', async (req, res, next) => {
  try {
    const b = req.body || {};
    const ref = String(b.transaction_ref || b.reference || (b.Body && b.Body.transaction_ref) || '');
    if (ref.indexOf(REF) !== 0) return next();
    const sig = await signatureState(req);
    try { await settle(ref, sig); } catch (e) { console.error('[RECHARGE webhook]', e.message); }
    return res.status(200).json({ success: true });
  } catch (e) { return res.status(200).json({ success: true }); }
});

/* ---------------------------- time is up: unlock the ones who did not pay ---------------------------- */
async function sweep() {
  try {
    await ensure();
    const now = Date.now();
    const due = await rows('SELECT id, title FROM recharge_campaigns WHERE active=1 AND expires_ms>0 AND expires_ms<=$1', [now]);
    for (const c of due) {
      const w = await run('UPDATE recharge_campaigns SET active=0, ended_ms=$1 WHERE id=$2 AND active=1', [now, c.id]);
      if (!w || !w.rowsAffected) continue;
      const ids = (await rows("SELECT user_id FROM recharge_targets WHERE campaign_id=$1 AND status IN ('locked','restricted')", [c.id])).map((x) => x.user_id);
      await run("UPDATE recharge_targets SET status='expired' WHERE campaign_id=$1 AND status IN ('locked','restricted')", [c.id]);
      dropCache();
      tellMany(ids, 'RECHARGE_OPEN', 'App unlocked', 'The app is open for you again. Thank you for your patience.');
    }
  } catch (e) { console.error('[RECHARGE sweep]', e.message); }
}
setInterval(sweep, 60000).unref();

/* ---------------------------- dashboard ---------------------------- */
const LIKE = (q) => '%' + String(q).toLowerCase().replace(/[%_]/g, '') + '%';
async function findUser(key) {
  const k = String(key || '').trim().replace(/^@/, '');
  if (!k) return null;
  return (await rows('SELECT id, first_name, surname, username, email FROM users WHERE id=$1 OR lower(username)=lower($1) OR lower(email)=lower($1) LIMIT 1', [k]))[0] || null;
}
function duration(value, unit) {
  const n = Math.floor(Number(value));
  if (!isFinite(n) || n < 1) return { error: 'Type the time as a number of 1 or more, or leave it empty.' };
  const u = UNIT_MS[unit];
  if (!u) return { error: 'Choose minutes, hours, days or weeks.' };
  return { ms: n * u };
}

const admin = {
  state,
  sweep,
  async find(q) {
    await ensure();
    if (!q || !String(q).trim()) return { users: [] };
    const list = await rows("SELECT id, first_name, surname, username, email FROM users WHERE COALESCE(account_status,'active')<>'deleted' AND (lower(first_name||' '||surname) LIKE $1 OR lower(username) LIKE $1 OR lower(email) LIKE $1) ORDER BY created_at DESC LIMIT 8", [LIKE(q)]);
    return { users: list.map((u) => ({ id: u.id, name: nameOf(u), username: u.username, email: u.email })) };
  },
  async overview() {
    await ensure();
    const cs = await rows('SELECT * FROM recharge_campaigns ORDER BY created_ms DESC LIMIT 30');
    const out = [];
    for (const c of cs) {
      const g = await rows('SELECT status, COUNT(*) AS n, SUM(CASE WHEN last_seen_ms=0 THEN 1 ELSE 0 END) AS unseen, SUM(CASE WHEN pay_tapped_ms>0 THEN 1 ELSE 0 END) AS tapped FROM recharge_targets WHERE campaign_id=$1 GROUP BY status', [c.id]);
      const by = {}; let total = 0, neverOpened = 0, left = 0;
      g.forEach((x) => { by[x.status] = Number(x.n); total += Number(x.n); if (x.status === 'locked' || x.status === 'restricted') { neverOpened += Number(x.unseen || 0); left += Number(x.tapped || 0); } });
      const pay = (await rows("SELECT COALESCE(SUM(amount_ngn),0) AS s, COUNT(*) AS n FROM recharge_payments WHERE campaign_id=$1 AND status='paid'", [c.id]))[0] || {};
      out.push({ id: c.id, title: c.title, amount_ngn: Number(c.amount_ngn), scope: c.scope, allow_skip: Number(c.allow_skip) === 1, expires_ms: Number(c.expires_ms), active: Number(c.active) === 1, created_ms: Number(c.created_ms), ended_ms: Number(c.ended_ms),
        counts: { total, paid: by.paid || 0, locked: by.locked || 0, restricted: by.restricted || 0, unlocked: (by.unlocked || 0) + (by.expired || 0), never_opened: neverOpened, left }, collected_ngn: Number(pay.s || 0) });
    }
    return { campaigns: out };
  },
  async create(b) {
    await ensure();
    b = b || {};
    const amount = Math.floor(Number(b.amount));
    if (!isFinite(amount) || amount < 100 || amount > 10000000) return { error: 'Type the amount in naira (100 or more).' };
    const scope = b.scope === 'all' ? 'all' : 'users';
    let ids = [];
    if (scope === 'users') {
      const keys = String(b.users || '').split(/[\s,;]+/).map((x) => x.trim()).filter(Boolean);
      if (!keys.length) return { error: 'Add at least one user.' };
      const bad = [];
      for (const k of keys) { const u = await findUser(k); if (u) { if (ids.indexOf(u.id) < 0) ids.push(u.id); } else bad.push(k); }
      if (bad.length) return { error: 'Not found: ' + bad.join(', ') };
    } else if (b.confirm_all !== true) return { error: 'Confirm that this locks the app for everyone.' };
    let expires = 0;
    if (b.value !== undefined && b.value !== null && String(b.value).trim() !== '') {
      const d = duration(b.value, b.unit); if (d.error) return { error: d.error };
      expires = Date.now() + d.ms;
    }
    const id = uuidv4(), now = Date.now();
    const title = String(b.title || '').trim().slice(0, 60) || 'Recharge';
    await run('INSERT INTO recharge_campaigns (id, title, amount_ngn, scope, allow_skip, expires_ms, active, created_ms, created_at) VALUES ($1,$2,$3,$4,$5,$6,1,$7,$8)', [id, title, amount, scope, b.allow_skip === false ? 0 : 1, expires, now, new Date(now).toISOString()]);
    if (scope === 'all') {
      await run("INSERT INTO recharge_targets (campaign_id, user_id, status) SELECT $1, id, 'locked' FROM users WHERE COALESCE(account_status,'active') <> 'deleted'", [id]);
      ids = (await rows('SELECT user_id FROM recharge_targets WHERE campaign_id=$1', [id])).map((x) => x.user_id);
    } else for (const uid of ids) await run("INSERT INTO recharge_targets (campaign_id, user_id, status) VALUES ($1,$2,'locked')", [id, uid]);
    dropCache();
    if (b.notify !== false) tellMany(ids, 'RECHARGE_LOCK', 'Payment needed', 'Please pay ' + N(amount) + ' to continue using Connecto.');
    return { ok: true, id, targeted: ids.length };
  },
  async people(cid, group, q) {
    await ensure();
    const p = [String(cid || '')];
    let where = 't.campaign_id=$1';
    const g = String(group || 'all');
    if (g === 'paid') where += " AND t.status='paid'";
    else if (g === 'locked') where += " AND t.status='locked'";
    else if (g === 'restricted') where += " AND t.status='restricted'";
    else if (g === 'never') where += " AND t.status IN ('locked','restricted') AND t.last_seen_ms=0";
    else if (g === 'left') where += " AND t.status IN ('locked','restricted') AND t.pay_tapped_ms>0";
    else if (g === 'unlocked') where += " AND t.status IN ('unlocked','expired')";
    if (q && String(q).trim()) { p.push(LIKE(q)); where += ' AND (lower(u.first_name||\' \'||u.surname) LIKE $2 OR lower(u.username) LIKE $2 OR lower(u.email) LIKE $2)'; }
    const list = await rows('SELECT t.user_id, t.status, t.first_seen_ms, t.last_seen_ms, t.pay_tapped_ms, t.left_ms, t.skipped_ms, t.paid_ms, u.first_name, u.surname, u.username, u.email FROM recharge_targets t JOIN users u ON u.id=t.user_id WHERE ' + where + ' ORDER BY t.paid_ms DESC, t.last_seen_ms DESC LIMIT 200', p);
    return { people: list.map((x) => ({ id: x.user_id, name: nameOf(x), username: x.username, email: x.email, status: x.status, first_seen_ms: Number(x.first_seen_ms), last_seen_ms: Number(x.last_seen_ms), pay_tapped_ms: Number(x.pay_tapped_ms), left_ms: Number(x.left_ms), skipped_ms: Number(x.skipped_ms), paid_ms: Number(x.paid_ms) })) };
  },
  async end(cid) {
    await ensure();
    const w = await run('UPDATE recharge_campaigns SET active=0, ended_ms=$1 WHERE id=$2 AND active=1', [Date.now(), String(cid || '')]);
    if (!w || !w.rowsAffected) return { error: 'This recharge is already ended.' };
    const ids = (await rows("SELECT user_id FROM recharge_targets WHERE campaign_id=$1 AND status IN ('locked','restricted')", [cid])).map((x) => x.user_id);
    await run("UPDATE recharge_targets SET status='unlocked' WHERE campaign_id=$1 AND status IN ('locked','restricted')", [cid]);
    dropCache();
    tellMany(ids, 'RECHARGE_OPEN', 'App unlocked', 'The app is open for you again.');
    return { ok: true, unlocked: ids.length };
  },
  async unlock(cid, who) {
    await ensure();
    const u = await findUser(who); if (!u) return { error: 'User not found.' };
    const w = await run("UPDATE recharge_targets SET status='unlocked' WHERE campaign_id=$1 AND user_id=$2 AND status IN ('locked','restricted')", [String(cid || ''), u.id]);
    if (!w || !w.rowsAffected) return { error: 'This person is not locked in this recharge.' };
    await tell(u.id, 'RECHARGE_OPEN', 'App unlocked', 'The app is open for you again.');
    return { ok: true, name: nameOf(u) };
  }
};

router.get('/app/recharge-ui.js', (req, res) => {
  try {
    res.set('Content-Type', 'application/javascript; charset=utf-8');
    res.set('Cache-Control', 'no-store');
    res.send(require('fs').readFileSync(require('path').join(__dirname, 'recharge-ui.client.js'), 'utf8'));
  } catch (e) { res.status(404).send('// not found'); }
});

module.exports = { router, admin, state, settle };
