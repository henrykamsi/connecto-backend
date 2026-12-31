/**
 * money.js  --  Connecto money core (part 1)
 *
 * Mounted BEFORE the old monetization routes in server.js, so the routes below replace the
 * old ones of the same path. Everything else keeps working as it did.
 *
 *  - dashboard-controlled settings (pay per ad view, user share, hold days, Stars amounts and fee, threshold ...)
 *  - pending balance and available balance (money first lands in "pending", a timer releases it)
 *  - Stars: fixed amounts only; a payment is credited ONLY after Squad itself confirms it (verify call)
 *  - Ad Revenue: server-side limits, user share percentage, statistics
 *  - Withdraw: becomes a request that you pay from the dashboard (account name checked by Squad on the server)
 *  - Invite is switched off
 */
const express = require('express');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const { v4: uuidv4 } = require('uuid');
const env = require('../config/env');
const { query, run } = require('../db');

const router = express.Router();

const DEFAULTS = {
  adrev_on: '1',
  stars_on: '1',
  adrev_pay_ngn: '2',          // naira a creator earns for one counted ad view
  adrev_user_pct: '90',        // of all views, this percent are counted for the creator
  adrev_hold_days: '0',        // days the money stays pending
  adrev_view_gap_sec: '15',    // one visitor can watch again only after this many seconds
  adrev_daily_cap: '30',       // views one visitor can give one creator per day
  stars_packages: '500,850,1500,2400',
  stars_fee_pct: '30',         // percent the platform keeps
  stars_hold_days: '0',        // 0 = straight to available balance
  withdraw_threshold: '7500',
  adrev_keep_days: '7',        // ad analytics older than this are wiped
  adrev_auto_clear: '1',       // 1 = wipe old ad analytics automatically
  unavailable_message: 'Currently not available.'
};

/* ------------------------------ schema + settings ------------------------------ */
let ready = null;
function ensure() {
  if (!ready) {
    ready = (async () => {
      await run('CREATE TABLE IF NOT EXISTS money_settings (k TEXT PRIMARY KEY, v TEXT)');
      await run('CREATE TABLE IF NOT EXISTS money_credits (ref TEXT PRIMARY KEY, user_id TEXT, amount_ngn INTEGER, created_at TEXT)');
      await run('CREATE TABLE IF NOT EXISTS wallet_pending (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, amount_ngn INTEGER NOT NULL, type TEXT, ref TEXT, matures_at TEXT NOT NULL, released INTEGER NOT NULL DEFAULT 0, created_at TEXT)');
      await run('CREATE TABLE IF NOT EXISTS money_blocks (user_id TEXT NOT NULL, feature TEXT NOT NULL, reason TEXT, created_at TEXT, PRIMARY KEY (user_id, feature))');
      try { await run('ALTER TABLE wallets ADD COLUMN pending_ngn INTEGER NOT NULL DEFAULT 0'); } catch (_) { }
      try { await run('ALTER TABLE ad_revenue_clicks ADD COLUMN amount_ngn INTEGER NOT NULL DEFAULT 0'); } catch (_) { }
      await run('CREATE TABLE IF NOT EXISTS adrev_attempts (id TEXT PRIMARY KEY, viewer_id TEXT, creator_ref TEXT, code TEXT, detail TEXT, created_at TEXT)');
      /* [ADREV-FIX] one time: ad money goes straight to the available wallet, and money already waiting is released */
      try {
        const m = await query("SELECT v FROM money_settings WHERE k='_adrev_hold_fix' LIMIT 1");
        if (!m.rows.length) {
          await run("UPDATE money_settings SET v='0' WHERE k='adrev_hold_days'");
          await run("UPDATE wallet_pending SET matures_at=$1 WHERE released=0 AND type='ad_revenue'", [new Date(Date.now() - 1000).toISOString()]);
          await run("INSERT INTO money_settings (k, v) VALUES ('_adrev_hold_fix','1')");
        }
      } catch (_) { }
    })().catch((e) => { ready = null; throw e; });
  }
  return ready;
}

let cache = { at: 0, v: null };
async function settings() {
  if (cache.v && Date.now() - cache.at < 8000) return cache.v;
  await ensure();
  const r = await query('SELECT k, v FROM money_settings');
  const out = Object.assign({}, DEFAULTS);
  r.rows.forEach((x) => { if (x.k in DEFAULTS) out[x.k] = String(x.v); });
  cache = { at: Date.now(), v: out };
  return out;
}
const num = (v, d) => { const n = Number(v); return isFinite(n) ? n : d; };
function packagesOf(S) {
  const list = String(S.stars_packages).split(',').map((x) => parseInt(x, 10)).filter((x) => x >= 50 && x <= 1000000);
  return list.length ? list : [500, 850, 1500, 2400];
}

async function isBlocked(userId, feature) {
  await ensure();
  const r = await query('SELECT 1 FROM money_blocks WHERE user_id=$1 AND feature=$2 LIMIT 1', [String(userId), feature]);
  return r.rows.length > 0;
}

/* ------------------------------ auth ------------------------------ */
async function auth(req, res, next) {
  try {
    const h = String(req.headers.authorization || '');
    if (!h.startsWith('Bearer ')) return res.status(401).json({ success: false, error: 'AUTH_REQUIRED' });
    const p = jwt.verify(h.slice(7), env.jwt.secret);
    const u = await query('SELECT id, email, first_name, surname, username, created_at FROM users WHERE id=$1 LIMIT 1', [p.sub]);
    if (!u.rows.length) return res.status(401).json({ success: false, error: 'USER_NOT_FOUND' });
    req.user = u.rows[0];
    next();
  } catch (e) { res.status(401).json({ success: false, error: 'INVALID_SESSION' }); }
}

/* ------------------------------ wallet helpers ------------------------------ */
async function ensureWallet(uid, S) {
  await ensure();
  const w = await query('SELECT * FROM wallets WHERE user_id=$1 LIMIT 1', [uid]);
  if (!w.rows.length) {
    await run('INSERT INTO wallets (user_id, balance_ngn, threshold_ngn) VALUES ($1, 0, $2)', [uid, num((S || DEFAULTS).withdraw_threshold, 7500)]);
    return (await query('SELECT * FROM wallets WHERE user_id=$1 LIMIT 1', [uid])).rows[0];
  }
  return w.rows[0];
}
function walletView(w, S) {
  return {
    user_id: w.user_id,
    balance_ngn: Number(w.balance_ngn || 0),                 /* available */
    available_ngn: Number(w.balance_ngn || 0),
    pending_ngn: Number(w.pending_ngn || 0),
    threshold_ngn: num(S.withdraw_threshold, 7500)
  };
}

/** Money for a creator. holdDays 0 = available now, otherwise pending until it matures. Safe to call twice with the same ref. */
async function credit(uid, amount, type, ref, desc, holdDays, S) {
  await ensure();
  amount = Math.floor(amount);
  if (!(amount > 0)) return false;
  try { await run('INSERT INTO money_credits (ref, user_id, amount_ngn, created_at) VALUES ($1,$2,$3,$4)', [ref, uid, amount, new Date().toISOString()]); }
  catch (e) { return false; } /* this payment was already credited */
  await ensureWallet(uid, S);
  if (holdDays > 0) {
    const at = new Date(Date.now() + holdDays * 86400000).toISOString();
    await run('INSERT INTO wallet_pending (id, user_id, amount_ngn, type, ref, matures_at, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7)', [uuidv4(), uid, amount, type, ref, at, new Date().toISOString()]);
    await run('UPDATE wallets SET pending_ngn = COALESCE(pending_ngn,0) + $1, updated_at=CURRENT_TIMESTAMP WHERE user_id=$2', [amount, uid]);
    await run('INSERT INTO wallet_transactions (id, user_id, amount_ngn, type, reference, description) VALUES ($1,$2,$3,$4,$5,$6)', [uuidv4(), uid, amount, type + '_pending', ref, desc + ' (pending)']);
  } else {
    await run('UPDATE wallets SET balance_ngn = COALESCE(balance_ngn,0) + $1, updated_at=CURRENT_TIMESTAMP WHERE user_id=$2', [amount, uid]);
    await run('INSERT INTO wallet_transactions (id, user_id, amount_ngn, type, reference, description) VALUES ($1,$2,$3,$4,$5,$6)', [uuidv4(), uid, amount, type, ref, desc]);
  }
  return true;
}

let releasing = false;
async function releaseMatured() {
  if (releasing) return;
  releasing = true;
  try {
    await ensure();
    const r = await query('SELECT id, user_id, amount_ngn, type, ref FROM wallet_pending WHERE released=0 AND matures_at <= $1 LIMIT 200', [new Date().toISOString()]);
    for (const x of r.rows) {
      await run('UPDATE wallet_pending SET released=1 WHERE id=$1 AND released=0', [x.id]);
      await run('UPDATE wallets SET balance_ngn = COALESCE(balance_ngn,0) + $1, pending_ngn = MAX(COALESCE(pending_ngn,0) - $1, 0), updated_at=CURRENT_TIMESTAMP WHERE user_id=$2', [x.amount_ngn, x.user_id]);
      await run('INSERT INTO wallet_transactions (id, user_id, amount_ngn, type, reference, description) VALUES ($1,$2,0,$3,$4,$5)', [uuidv4(), x.user_id, (x.type || 'income') + '_released', x.ref, 'Now available to withdraw']);
    }
  } catch (e) { console.error('[MONEY release]', e.message); }
  releasing = false;
}
setInterval(releaseMatured, 5 * 60 * 1000).unref();
setTimeout(releaseMatured, 20000).unref();

/* ------------------------------ Squad: verify a payment ------------------------------ */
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

async function settleStar(ref) {
  const sup = await query('SELECT * FROM stars_supporters WHERE squad_reference=$1 LIMIT 1', [ref]);
  if (!sup.rows.length) return { found: false };
  const row = sup.rows[0];
  if (row.status === 'paid') return { found: true, status: 'paid', row };
  const v = await squadVerify(ref);
  const expected = Number(row.amount_ngn);
  if (!v.ok) return { found: true, status: 'pending', row };
  if (v.amountRaw !== expected * 100) {
    console.error('[MONEY] amount mismatch for', ref, 'paid', v.amountRaw, 'expected', expected);
    await run("UPDATE stars_supporters SET status='mismatch' WHERE id=$1 AND status='pending'", [row.id]);
    return { found: true, status: 'mismatch', row };
  }
  const S = await settings();
  const done = await credit(row.creator_id, row.creator_share_ngn, 'star_support', 'star-' + ref, 'Star support received', num(S.stars_hold_days, 0), S);
  await run("UPDATE stars_supporters SET status='paid', paid_at=COALESCE(paid_at, CURRENT_TIMESTAMP) WHERE id=$1", [row.id]);
  if (done) {
    try { require('../services/fcm').sendToUser(row.creator_id, { title: 'New Star support', body: 'Someone supported you with a Star.' }, { type: 'STAR_SUPPORT', target_type: 'user', target_id: row.supporter_id }).catch(() => { }); } catch (_) { }
  }
  return { found: true, status: 'paid', row };
}

/* ------------------------------ Invite is off ------------------------------ */
router.use('/invite', (req, res) => res.status(410).json({ success: false, error: 'INVITE_DISABLED', message: 'Invite is not available right now.' }));

/* ------------------------------ monetization overview ------------------------------ */
router.get('/monetization/me', auth, async (req, res) => {
  try {
    await ensure();
    const S = await settings();
    const uid = req.user.id;
    const stars = await query('SELECT * FROM stars_config WHERE user_id=$1 LIMIT 1', [uid]).catch(() => ({ rows: [] }));
    const adrev = await query('SELECT * FROM ad_revenue_config WHERE user_id=$1 LIMIT 1', [uid]).catch(() => ({ rows: [] }));
    const choice = await query('SELECT * FROM monetization_choice WHERE user_id=$1 LIMIT 1', [uid]).catch(() => ({ rows: [] }));
    const w = await ensureWallet(uid, S);
    res.json({
      success: true, stars: stars.rows[0] || null, ad_revenue: adrev.rows[0] || null,
      active_method: choice.rows[0] ? choice.rows[0].active_method : null,
      wallet: walletView(w, S), packages: packagesOf(S), stars_fee_pct: num(S.stars_fee_pct, 30),
      adrev_pay_ngn: num(S.adrev_pay_ngn, 2), view_gap_sec: num(S.adrev_view_gap_sec, 15),
      adrev_on: S.adrev_on === '1', stars_on: S.stars_on === '1'
    });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

router.get('/wallet/summary', auth, async (req, res) => {
  try {
    const S = await settings();
    const w = await ensureWallet(req.user.id, S);
    const tx = await query('SELECT * FROM wallet_transactions WHERE user_id=$1 ORDER BY created_at DESC LIMIT 50', [req.user.id]);
    res.json({ success: true, wallet: walletView(w, S), transactions: tx.rows, note: 'Earnings are paid out in the first week of each month.' });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});
/* the old Stars wallet screen reads this path: keep it working, with the new numbers */
router.get('/stars/wallet', auth, async (req, res) => {
  try {
    const S = await settings();
    const w = await ensureWallet(req.user.id, S);
    const tx = await query('SELECT * FROM wallet_transactions WHERE user_id=$1 ORDER BY created_at DESC LIMIT 50', [req.user.id]);
    res.json({ success: true, wallet: walletView(w, S), transactions: tx.rows });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

/* ------------------------------ Stars ------------------------------ */
router.post('/stars/support/init', auth, async (req, res) => {
  try {
    await ensure();
    const S = await settings();
    if (S.stars_on !== '1') return res.status(403).json({ success: false, error: 'UNAVAILABLE', message: S.unavailable_message });
    const creatorId = String((req.body && req.body.creator_id) || '').trim();
    if (!creatorId) return res.status(400).json({ success: false, error: 'CREATOR_ID_REQUIRED' });
    if (creatorId === req.user.id) return res.status(400).json({ success: false, error: 'CANNOT_SUPPORT_SELF' });
    if (await isBlocked(creatorId, 'stars')) return res.status(403).json({ success: false, error: 'UNAVAILABLE', message: S.unavailable_message });
    const cfg = await query('SELECT * FROM stars_config WHERE user_id=$1 AND enabled=1 LIMIT 1', [creatorId]);
    if (!cfg.rows.length) return res.status(404).json({ success: false, error: 'STARS_NOT_ENABLED' });

    const pk = packagesOf(S);
    let amount = parseInt(req.body && req.body.amount_ngn, 10);
    if (!amount) { amount = Number(cfg.rows[0].price_ngn) || pk[0]; if (pk.indexOf(amount) < 0) amount = pk[0]; }
    if (pk.indexOf(amount) < 0) return res.status(400).json({ success: false, error: 'INVALID_AMOUNT', packages: pk });

    const feePct = Math.min(Math.max(num(S.stars_fee_pct, 30), 0), 90);
    const platformFee = Math.floor(amount * feePct / 100);
    const creatorShare = amount - platformFee;
    const reference = 'connecto-star-' + uuidv4();
    await run("INSERT INTO stars_supporters (id, supporter_id, creator_id, amount_ngn, platform_fee_ngn, creator_share_ngn, squad_reference, status) VALUES ($1,$2,$3,$4,$5,$6,$7,'pending')", [uuidv4(), req.user.id, creatorId, amount, platformFee, creatorShare, reference]);
    let checkoutUrl = null;
    try {
      checkoutUrl = await require('../providers/squad').initTransaction({ email: req.user.email, amountKobo: amount * 100, reference, callbackUrl: 'connecto://payment-return?ref=' + reference });
    } catch (e) { console.error('[STARS-INIT-SQUAD]', e.message); }
    if (!checkoutUrl) return res.status(502).json({ success: false, error: 'PAYMENT_NOT_AVAILABLE', message: 'Could not start the payment. Try again.' });
    res.json({ success: true, reference, amount_ngn: amount, creator_share_ngn: creatorShare, platform_fee_ngn: platformFee, checkout_url: checkoutUrl });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

/* Squad calls this. We do NOT trust what it says: we ask Squad ourselves before crediting anything. */
router.post('/payments/webhook', async (req, res, next) => {
  try {
    const b = req.body || {};
    const ref = String(b.transaction_ref || b.reference || (b.Body && b.Body.transaction_ref) || '');
    if (ref.indexOf('connecto-star-') !== 0) return next(); /* not a Star: the old handler continues */
    try { await settleStar(ref); } catch (e) { console.error('[MONEY webhook]', e.message); }
    return res.status(200).json({ success: true });
  } catch (e) { return res.status(200).json({ success: true }); }
});

router.get('/payments/status/:ref', auth, async (req, res, next) => {
  try {
    const ref = String(req.params.ref || '');
    if (ref.indexOf('connecto-star-') !== 0) return next();
    let r;
    try { r = await settleStar(ref); } catch (e) { r = null; }
    const row = (await query('SELECT status, creator_share_ngn, amount_ngn, supporter_id FROM stars_supporters WHERE squad_reference=$1 LIMIT 1', [ref])).rows[0];
    if (!row) return res.status(404).json({ success: false, error: 'NOT_FOUND' });
    res.json({ success: true, status: row.status, amount_ngn: row.amount_ngn, creator_share_ngn: row.creator_share_ngn });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

router.get('/stars/analytics', auth, async (req, res) => {
  try {
    const uid = req.user.id;
    const tot = (await query("SELECT COALESCE(SUM(creator_share_ngn),0) AS t, COUNT(*) AS c FROM stars_supporters WHERE creator_id=$1 AND status='paid'", [uid])).rows[0];
    const days = (await query("SELECT substr(paid_at,1,10) AS d, SUM(creator_share_ngn) AS s, COUNT(*) AS c FROM stars_supporters WHERE creator_id=$1 AND status='paid' AND paid_at >= $2 GROUP BY substr(paid_at,1,10) ORDER BY d", [uid, new Date(Date.now() - 30 * 86400000).toISOString().slice(0, 10)])).rows;
    const fans = (await query("SELECT s.supporter_id, SUM(s.amount_ngn) AS paid, COUNT(*) AS n, u.first_name, u.surname, u.username, u.profile_photo_media_id FROM stars_supporters s JOIN users u ON u.id=s.supporter_id WHERE s.creator_id=$1 AND s.status='paid' GROUP BY s.supporter_id ORDER BY paid DESC LIMIT 20", [uid])).rows;
    res.json({
      success: true, total_earned_ngn: Number(tot.t || 0), supporters: Number(tot.c || 0),
      days: days.map((x) => ({ day: x.d, earned_ngn: Number(x.s || 0), count: Number(x.c || 0) })),
      top_fans: fans.map((f, i) => ({ rank: i + 1, user_id: f.supporter_id, paid_ngn: Number(f.paid || 0), times: Number(f.n || 0), first_name: f.first_name, surname: f.surname, username: f.username, profile_photo_media_id: f.profile_photo_media_id, top_fan: i < 3 }))
    });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

/* ------------------------------ Ad Revenue ------------------------------ */
/* [ADREV-V2] every try is written down, so the dashboard shows why a view was refused */
async function adAttempt(me, ref, code, detail) {
  try { await run('INSERT INTO adrev_attempts (id, viewer_id, creator_ref, code, detail, created_at) VALUES ($1,$2,$3,$4,$5,$6)', [uuidv4(), String(me || ''), String(ref || '').slice(0, 80), code, String(detail || '').slice(0, 160), new Date().toISOString()]); } catch (_) { }
}

/* wipes old ad analytics so the database stays small; force = everything */
async function pruneAdData(force) {
  await ensure();
  const S = await settings();
  const days = Math.max(Math.floor(num(S.adrev_keep_days, 7)), 1);
  const cond = force ? '1=1' : "datetime(created_at) < datetime('now','-" + days + " days')";
  let n = 0;
  const del = async (sql) => { try { const r = await run(sql); n += Number((r && r.rowsAffected) || 0); } catch (e) { console.error('[ADREV prune]', e.message); } };
  await del('DELETE FROM ad_revenue_clicks WHERE ' + cond);
  await del('DELETE FROM adrev_attempts WHERE ' + cond);
  await del("DELETE FROM wallet_transactions WHERE type IN ('ad_revenue','ad_revenue_pending','ad_revenue_released') AND " + cond);
  await del("DELETE FROM wallet_pending WHERE released=1 AND type='ad_revenue' AND " + cond);
  await del("DELETE FROM money_credits WHERE ref LIKE 'adrev-%' AND " + cond);
  return n;
}
function autoPrune() { settings().then((S) => { if (S.adrev_auto_clear === '1') return pruneAdData(false); }).catch(() => { }); }
setInterval(autoPrune, 60 * 60 * 1000).unref();
setTimeout(autoPrune, 90 * 1000).unref();

const viewLock = new Set();
router.post('/ad-revenue/log-view', auth, async (req, res) => {
  const me = req.user.id;
  let ref = '';
  const refuse = async (status, code, extra) => {
    await adAttempt(me, ref, code, extra && (extra.message || extra.error));
    return res.status(status).json(Object.assign({ success: false, error: code }, extra || {}));
  };
  try {
    await ensure();
    cache = { at: 0, v: null }; /* the dashboard settings are read fresh on every view */
    const S = await settings();
    const b = req.body || {};
    ref = String(b.creator_id || b.creatorId || b.creator || b.username || '').trim().replace(/^@/, '');
    if (!ref) return refuse(400, 'CREATOR_ID_REQUIRED');
    const cu = (await query('SELECT id FROM users WHERE id=$1 OR lower(username)=lower($1) LIMIT 1', [ref])).rows[0];
    if (!cu) return refuse(404, 'CREATOR_NOT_FOUND');
    const creatorId = cu.id;
    if (S.adrev_on !== '1') return refuse(403, 'UNAVAILABLE', { message: S.unavailable_message });
    if (creatorId === me) return refuse(400, 'CANNOT_SUPPORT_SELF', { message: 'You cannot earn from your own profile.' });
    if (await isBlocked(creatorId, 'adrev')) return refuse(403, 'UNAVAILABLE', { message: S.unavailable_message });
    const cfg = await query('SELECT enabled FROM ad_revenue_config WHERE user_id=$1 LIMIT 1', [creatorId]);
    const en = cfg.rows.length ? cfg.rows[0].enabled : 0;
    if (!(Number(en) === 1 || en === true || en === 'true')) return refuse(403, 'CREATOR_NOT_ENABLED', { message: S.unavailable_message });

    if (viewLock.has(me)) return refuse(429, 'RATE_LIMITED', { retryAfterSeconds: 3 });
    viewLock.add(me);
    try {
      const gap = Math.max(num(S.adrev_view_gap_sec, 15), 0);
      const last = (await query('SELECT created_at FROM ad_revenue_clicks WHERE visitor_id=$1 ORDER BY created_at DESC LIMIT 1', [me])).rows[0];
      if (last) {
        const t = Date.parse(String(last.created_at).replace(' ', 'T') + (/[zZ]|[+-]\d\d:?\d\d$/.test(String(last.created_at)) ? '' : 'Z'));
        const wait = Math.ceil(gap - (Date.now() - t) / 1000);
        if (isFinite(wait) && wait > 0) return refuse(429, 'RATE_LIMITED', { retryAfterSeconds: wait, message: 'Please wait ' + wait + ' seconds before the next ad.' });
      }
      const today = new Date().toISOString().slice(0, 10);
      const cap = num(S.adrev_daily_cap, 30);
      const n = Number((await query("SELECT COUNT(*) AS c FROM ad_revenue_clicks WHERE visitor_id=$1 AND creator_id=$2 AND substr(created_at,1,10)=$3", [me, creatorId, today])).rows[0].c || 0);
      if (n >= cap) return refuse(429, 'DAILY_LIMIT', { message: 'You have reached today\'s limit for this creator.' });

      const pct = Math.min(Math.max(num(S.adrev_user_pct, 90), 0), 100);
      const counted = Math.random() * 100 < pct;
      const pay = counted ? Math.max(Math.floor(num(S.adrev_pay_ngn, 2)), 0) : 0;
      const hold = Math.max(num(S.adrev_hold_days, 0), 0);
      const id = uuidv4();
      await run('INSERT INTO ad_revenue_clicks (id, creator_id, visitor_id, counted, amount_ngn) VALUES ($1,$2,$3,$4,$5)', [id, creatorId, me, counted ? 1 : 0, pay]);
      let credited = false;
      if (counted && pay > 0) credited = await credit(creatorId, pay, 'ad_revenue', 'adrev-' + id, 'Rewarded ad view', hold, S);
      await adAttempt(me, ref, counted ? (credited ? 'PAID' : 'COUNTED_NO_PAY') : 'NOT_COUNTED', counted ? 'N' + pay : 'outside the counted share');
      return res.json({
        success: true, counted: !!counted, amount_ngn: counted ? pay : 0, credited: !!credited, hold_days: hold, cooldown_seconds: gap,
        message: counted ? (pay > 0 ? 'The creator earned N' + pay + (hold > 0 ? ' (available after ' + hold + ' days).' : '.') : 'Thanks for watching.') : 'Thanks for watching.'
      });
    } finally { viewLock.delete(me); }
  } catch (e) { viewLock.delete(me); await adAttempt(me, ref, 'SERVER_ERROR', e.message); res.status(500).json({ success: false, error: e.message }); }
});

router.get('/ad-revenue/stats', auth, async (req, res) => {
  try {
    await ensure();
    const uid = req.user.id;
    const since = new Date(Date.now() - 29 * 86400000).toISOString().slice(0, 10);
    const today = new Date().toISOString().slice(0, 10);
    const all = (await query('SELECT COUNT(*) AS v, COALESCE(SUM(amount_ngn),0) AS e FROM ad_revenue_clicks WHERE creator_id=$1 AND counted=1', [uid])).rows[0];
    const allv = (await query('SELECT COUNT(*) AS c FROM ad_revenue_clicks WHERE creator_id=$1', [uid])).rows[0];
    const days = (await query('SELECT substr(created_at,1,10) AS d, COUNT(*) AS v, COALESCE(SUM(amount_ngn),0) AS e FROM ad_revenue_clicks WHERE creator_id=$1 AND counted=1 AND substr(created_at,1,10) >= $2 GROUP BY substr(created_at,1,10) ORDER BY d', [uid, since])).rows;
    const map = {}; days.forEach((x) => { map[x.d] = x; });
    const series = [];
    for (let i = 29; i >= 0; i--) {
      const d = new Date(Date.now() - i * 86400000).toISOString().slice(0, 10);
      series.push({ day: d, views: Number(map[d] ? map[d].v : 0), earned_ngn: Number(map[d] ? map[d].e : 0) });
    }
    const t = map[today];
    const S = await settings();
    const w = await ensureWallet(uid, S);
    res.json({
      success: true, total_all_views: Number(allv.c || 0), pay_per_view_ngn: num((await settings()).adrev_pay_ngn, 2), total_views: Number(all.v || 0), total_earned_ngn: Number(all.e || 0),
      today_views: Number(t ? t.v : 0), today_earned_ngn: Number(t ? t.e : 0),
      last30_earned_ngn: series.reduce((a, x) => a + x.earned_ngn, 0), last30_views: series.reduce((a, x) => a + x.views, 0),
      days: series, wallet: walletView(w, S), paid_note: 'Earnings are paid in the first week of each month.'
    });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});
/* the old screen reads this */
router.get('/ad-revenue/earnings', auth, async (req, res) => {
  try {
    await ensure();
    const r = (await query('SELECT COUNT(*) AS c, COALESCE(SUM(amount_ngn),0) AS e FROM ad_revenue_clicks WHERE creator_id=$1 AND counted=1', [req.user.id])).rows[0];
    res.json({ success: true, total_earned_ngn: Number(r.e || 0), counted_views: Number(r.c || 0) });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

/* ------------------------------ Withdraw = a request you pay from the dashboard ------------------------------ */
const wdLock = new Set();
router.post('/wallet/withdraw', auth, async (req, res) => {
  const uid = req.user.id;
  if (wdLock.has(uid)) return res.status(429).json({ success: false, error: 'BUSY' });
  wdLock.add(uid);
  try {
    await ensure();
    const S = await settings();
    const w = await ensureWallet(uid, S);
    const balance = Number(w.balance_ngn || 0);
    const threshold = num(S.withdraw_threshold, 7500);
    if (balance < threshold) return res.status(400).json({ success: false, error: 'BELOW_THRESHOLD', balance, threshold });
    const bankCode = String((req.body && req.body.bank_code) || '');
    const accountNumber = String((req.body && req.body.account_number) || '').replace(/\D/g, '');
    if (!bankCode || accountNumber.length !== 10) return res.status(400).json({ success: false, error: 'MISSING_FIELDS' });
    let amount = parseInt(req.body && req.body.amount_ngn, 10) || balance;
    if (amount < threshold || amount > balance) return res.status(400).json({ success: false, error: 'BAD_AMOUNT', threshold, balance });
    let name = '';
    try { name = (await require('../providers/squad').lookupAccount(bankCode, accountNumber)).account_name || ''; } catch (e) { return res.status(400).json({ success: false, error: 'ACCOUNT_NOT_VERIFIED', message: 'Could not verify this account.' }); }
    if (!name) return res.status(400).json({ success: false, error: 'ACCOUNT_NOT_VERIFIED' });
    const ref = 'connecto-wd-' + uuidv4();
    await run('UPDATE wallets SET balance_ngn = balance_ngn - $1, updated_at=CURRENT_TIMESTAMP WHERE user_id=$2', [amount, uid]);
    await run("INSERT INTO withdrawal_requests (id, user_id, amount_ngn, bank_code, account_number, account_name, squad_reference, status) VALUES ($1,$2,$3,$4,$5,$6,$7,'pending')", [uuidv4(), uid, amount, bankCode, accountNumber, name, ref]);
    await run('INSERT INTO wallet_transactions (id, user_id, amount_ngn, type, reference, description) VALUES ($1,$2,$3,$4,$5,$6)', [uuidv4(), uid, -amount, 'withdrawal', ref, 'Withdrawal request to ' + name]);
    res.json({ success: true, reference: ref, amount_ngn: amount, status: 'pending' });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
  finally { wdLock.delete(uid); }
});

/* ------------------------------ dashboard ------------------------------ */
const admin = {
  DEFAULTS,
  async overview() {
    await ensure();
    const S = await settings();
    const one = async (sql, p) => { try { return (await query(sql, p || [])).rows[0] || {}; } catch (_) { return {}; } };
    const w = await one('SELECT COALESCE(SUM(balance_ngn),0) AS a, COALESCE(SUM(pending_ngn),0) AS p, COUNT(*) AS n FROM wallets');
    const wd = await one("SELECT COUNT(*) AS n, COALESCE(SUM(amount_ngn),0) AS s FROM withdrawal_requests WHERE status='pending'");
    const stars = await one("SELECT COALESCE(SUM(amount_ngn),0) AS gross, COALESCE(SUM(platform_fee_ngn),0) AS fee, COUNT(*) AS n FROM stars_supporters WHERE status='paid'");
    const ad = await one('SELECT COUNT(*) AS v, COALESCE(SUM(amount_ngn),0) AS e FROM ad_revenue_clicks WHERE counted=1');
    const adAll = await one('SELECT COUNT(*) AS v FROM ad_revenue_clicks');
    let blocks = [];
    try { blocks = (await query('SELECT b.user_id, b.feature, b.reason, u.username FROM money_blocks b LEFT JOIN users u ON u.id=b.user_id ORDER BY b.created_at DESC LIMIT 100')).rows; } catch (_) { }
    return {
      settings: S, defaults: DEFAULTS,
      totals: {
        wallets: Number(w.n || 0), available_ngn: Number(w.a || 0), pending_ngn: Number(w.p || 0),
        withdrawals_pending: Number(wd.n || 0), withdrawals_pending_ngn: Number(wd.s || 0),
        stars_paid: Number(stars.n || 0), stars_gross_ngn: Number(stars.gross || 0), stars_platform_ngn: Number(stars.fee || 0),
        adrev_views_all: Number(adAll.v || 0), adrev_views_counted: Number(ad.v || 0), adrev_paid_ngn: Number(ad.e || 0)
      },
      blocks
    };
  },
  async save(body) {
    await ensure();
    const out = {};
    for (const k of Object.keys(DEFAULTS)) {
      if (!(k in (body || {}))) continue;
      let v = String(body[k]).trim();
      if (k === 'stars_packages') {
        const list = v.split(',').map((x) => parseInt(x, 10)).filter((x) => x >= 50 && x <= 1000000);
        if (!list.length) return { error: 'Type the Stars amounts like 500,850,1500,2400.' };
        v = list.join(',');
      } else if (k === 'unavailable_message') {
        v = v.slice(0, 120) || DEFAULTS.unavailable_message;
      } else if (k === 'adrev_on' || k === 'stars_on' || k === 'adrev_auto_clear') {
        v = (v === '1' || v === 'true') ? '1' : '0';
      } else {
        const n = Number(v);
        if (!isFinite(n) || n < 0) return { error: 'Bad number for ' + k };
        if ((k === 'adrev_user_pct' || k === 'stars_fee_pct') && n > 100) return { error: 'A percentage cannot be above 100.' };
        v = String(Math.floor(n));
      }
      out[k] = v;
    }
    for (const k of Object.keys(out)) {
      await run('INSERT INTO money_settings (k, v) VALUES ($1,$2) ON CONFLICT(k) DO UPDATE SET v=excluded.v', [k, out[k]]);
    }
    cache.at = 0;
    return { ok: true, saved: Object.keys(out) };
  },

  async withdrawals() {
    await ensure();
    const r = await query("SELECT w.id, w.user_id, w.amount_ngn, w.bank_code, w.account_number, w.account_name, w.status, w.created_at, w.processed_at, u.username, u.first_name, u.surname FROM withdrawal_requests w LEFT JOIN users u ON u.id=w.user_id ORDER BY CASE w.status WHEN 'pending' THEN 0 ELSE 1 END, w.created_at DESC LIMIT 100");
    return { items: r.rows };
  },
  async decide(id, action) {
    await ensure();
    const row = (await query('SELECT * FROM withdrawal_requests WHERE id=$1 LIMIT 1', [id])).rows[0];
    if (!row) return { error: 'Request not found.' };
    const notify = (title, body) => { try { require('../services/fcm').sendToUser(row.user_id, { title, body }, { type: 'WITHDRAWAL', target_type: 'wallet', target_id: row.id }).catch(() => { }); } catch (_) { } };
    if (action === 'decline') {
      const u = await run("UPDATE withdrawal_requests SET status='declined', processed_at=CURRENT_TIMESTAMP WHERE id=$1 AND status='pending'", [id]);
      if (!u.rowsAffected) return { error: 'This request was already handled.' };
      const refund = Math.max(Number(row.amount_ngn) - Number(row.fee_ngn || 0), 0); /* [PAYOUTS] the fee is not refunded */
      await run('UPDATE wallets SET balance_ngn = COALESCE(balance_ngn,0) + $1, updated_at=CURRENT_TIMESTAMP WHERE user_id=$2', [refund, row.user_id]);
      await run('INSERT INTO wallet_transactions (id, user_id, amount_ngn, type, reference, description) VALUES ($1,$2,$3,$4,$5,$6)', [uuidv4(), row.user_id, refund, 'withdrawal_refund', row.squad_reference, Number(row.fee_ngn || 0) > 0 ? 'Withdrawal declined: N' + refund + ' returned, the N' + row.fee_ngn + ' charge is not refunded' : 'Withdrawal declined, money returned']);
      notify('Withdrawal declined', refund > 0 ? 'Your withdrawal was declined. N' + refund + ' is back in your wallet. The charge is not refunded.' : 'Your withdrawal was declined.');
      return { ok: true };
    }
    if (action === 'manual') {
      const u = await run("UPDATE withdrawal_requests SET status='approved', processed_at=CURRENT_TIMESTAMP WHERE id=$1 AND status='pending'", [id]);
      if (!u.rowsAffected) return { error: 'This request was already handled.' };
      notify('Withdrawal approved', 'Your withdrawal was approved and paid. Open Transaction status to see your receipt.');
      return { ok: true };
    }
    if (action === 'auto') {
      const u = await run("UPDATE withdrawal_requests SET status='processing' WHERE id=$1 AND status='pending'", [id]);
      if (!u.rowsAffected) return { error: 'This request was already handled.' };
      let mid = '';
      try { mid = (await require('../providers/squad').getSquadCreds()).merchantId || ''; } catch (_) { }
      try {
        await require('../providers/squad').transfer({ bankCode: row.bank_code, accountNumber: row.account_number, accountName: row.account_name, amountKobo: row.amount_ngn * 100, reference: (mid ? mid + '_' : '') + row.squad_reference, narration: 'Connecto wallet withdrawal' });
      } catch (e) {
        await run("UPDATE withdrawal_requests SET status='pending' WHERE id=$1 AND status='processing'", [id]);
        return { error: 'Squad could not send it: ' + String(e.message).slice(0, 160) + ' (nothing was taken, you can try again or pay manually)' };
      }
      await run("UPDATE withdrawal_requests SET status='approved', processed_at=CURRENT_TIMESTAMP WHERE id=$1", [id]);
      notify('Withdrawal paid', 'Your withdrawal of N' + row.amount_ngn + ' has been sent to your bank.');
      return { ok: true };
    }
    return { error: 'Unknown action.' };
  },

  /* ---------- Squad keys, test and account lookup ---------- */
  async squadStatus() {
    const squad = require('../providers/squad');
    let c = {};
    try { c = await squad.getSquadCreds(); } catch (_) { }
    const mask = (v) => v ? String(v).slice(0, 6) + '...' + String(v).slice(-3) : '';
    return { has_secret: !!c.secretKey, has_public: !!c.publicKey, secret_preview: mask(c.secretKey), public_preview: mask(c.publicKey), live: !!c.secretKey && String(c.secretKey).indexOf('sandbox_') !== 0, has_merchant: !!c.merchantId, merchant_preview: c.merchantId || '', webhook_url: 'https://connecto-backend-luxa.onrender.com/api/v1/payments/webhook', encryption_ready: !!process.env.CONTROL_ENCRYPTION_KEY };
  },
  async squadSave(b) {
    const KEY = process.env.CONTROL_ENCRYPTION_KEY;
    if (!KEY) return { error: 'CONTROL_ENCRYPTION_KEY is not set on Render, so keys cannot be stored safely.' };
    const secretKey = String((b && b.secretKey) || '').trim(), publicKey = String((b && b.publicKey) || '').trim();
    if (!secretKey) return { error: 'Type the secret key.' };
    const crypto = require('crypto');
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', Buffer.from(KEY, 'hex'), iv);
    const enc = Buffer.concat([cipher.update(JSON.stringify({ secretKey, publicKey, webhookSecret: String((b && b.webhookSecret) || '').trim(), merchantId: String((b && b.merchantId) || '').trim() }), 'utf8'), cipher.final()]);
    const blob = Buffer.concat([iv, cipher.getAuthTag(), enc]).toString('base64');
    let cols = [];
    try { cols = (await query("SELECT name FROM pragma_table_info('provider_credentials')")).rows.map((r) => r.name); } catch (_) { }
    if (!cols.length) return { error: 'The credentials table was not found.' };
    const ex = (await query("SELECT id FROM provider_credentials WHERE category='payments' AND provider='squad' LIMIT 1")).rows[0];
    try {
      if (ex) {
        await run('UPDATE provider_credentials SET credentials_enc=$1, is_active=1 WHERE id=$2', [blob, ex.id]);
      } else {
        const row = { id: uuidv4(), category: 'payments', provider: 'squad', label: 'Squad (GTCO)', credentials_enc: blob, is_active: 1, is_primary: 1, priority: 1 };
        const names = Object.keys(row).filter((k) => cols.indexOf(k) >= 0);
        await run('INSERT INTO provider_credentials (' + names.join(',') + ') VALUES (' + names.map((_, i) => '$' + (i + 1)).join(',') + ')', names.map((k) => row[k]));
      }
    } catch (e) { return { error: 'Could not save: ' + String(e.message).slice(0, 160) }; }
    return { ok: true };
  },
  async squadTest() {
    const squad = require('../providers/squad');
    let c = {};
    try { c = await squad.getSquadCreds(); } catch (_) { }
    if (!c.secretKey) return { ok: false, message: 'No secret key is saved yet. Paste it above and tap Save keys.' };
    const live = String(c.secretKey).indexOf('sandbox_') !== 0;
    const base = live ? 'https://api-d.squadco.com' : 'https://sandbox-api-d.squadco.com';
    try {
      const r = await fetch(base + '/transaction/verify/connecto-key-test', { headers: { Authorization: 'Bearer ' + c.secretKey, accept: 'application/json' } });
      let j = {}; try { j = await r.json(); } catch (_) { }
      if (r.status === 401 || r.status === 403) return { ok: false, message: 'Squad refused this key (' + r.status + '): ' + String(j.message || '').slice(0, 120) + '. Check you copied the SECRET key for ' + (live ? 'LIVE' : 'SANDBOX') + '.' };
      return { ok: true, message: 'Squad accepted your secret key. Mode: ' + (live ? 'LIVE (real money)' : 'SANDBOX (test money)') + '.' + (c.merchantId ? '' : ' To pay withdrawals through Squad also save your Merchant ID.') };
    } catch (e) { return { ok: false, message: 'Could not reach Squad: ' + String(e.message).slice(0, 160) }; }
  },
  async banks() {
    const b = await require('../providers/squad').getBanks();
    return { banks: (Array.isArray(b) ? b : []).map((x) => ({ code: x.code || x.bank_code, name: x.name || x.bank_name })).filter((x) => x.code && x.name) };
  },
  async lookup(bankCode, acc) {
    acc = String(acc || '').replace(/\D/g, '');
    if (!bankCode || acc.length !== 10) return { error: 'Pick a bank and type a 10 digit account number.' };
    try { const r = await require('../providers/squad').lookupAccount(bankCode, acc); return { ok: true, account_name: r.account_name || '' }; }
    catch (e) { return { error: String(e.message).slice(0, 500) }; }
  },
  async adClear() { return pruneAdData(true); },
  async block(userId, feature, on, reason) {
    await ensure();
    if (['stars', 'adrev'].indexOf(feature) < 0) return { error: 'Pick Stars or Ad Revenue.' };
    let uid = String(userId || '').trim().replace(/^@/, '');
    if (!uid) return { error: 'Type the username.' };
    const u = (await query('SELECT id FROM users WHERE id=$1 OR lower(username)=lower($1) LIMIT 1', [uid])).rows[0];
    if (!u) return { error: 'User not found.' };
    if (on) await run('INSERT INTO money_blocks (user_id, feature, reason, created_at) VALUES ($1,$2,$3,$4) ON CONFLICT(user_id, feature) DO UPDATE SET reason=excluded.reason', [u.id, feature, String(reason || '').slice(0, 120), new Date().toISOString()]);
    else await run('DELETE FROM money_blocks WHERE user_id=$1 AND feature=$2', [u.id, feature]);
    return { ok: true };
  }
};

router.get('/app/money-ui.js', (req, res) => {
  try {
    res.set('Content-Type', 'application/javascript; charset=utf-8');
    res.set('Cache-Control', 'no-cache');
    res.send(require('fs').readFileSync(require('path').join(__dirname, 'money-ui.client.js'), 'utf8'));
  } catch (e) { res.status(404).send('// not found'); }
});

module.exports = { router, admin, settings, credit, releaseMatured };
