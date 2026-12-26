/**
 * payouts.js  --  Connecto manual payouts  [PAYOUTS]
 *
 * Squad transfers are not available, so withdrawals are paid by you from the dashboard:
 *   - a user saves ONE payout account (more only if you allow it)
 *   - a withdrawal needs: a saved payout account, an amount at or above the threshold
 *   - the app fee (a percent you set in the dashboard) is taken from the amount
 *   - the wallet is charged at once; status is pending until you approve (paid) or decline
 *   - decline: the amount comes back, the fee does not
 *
 * Mounted BEFORE money.js so that the old /wallet/withdraw (Squad lookup) is switched off.
 */
const express = require('express');
const jwt = require('jsonwebtoken');
const { v4: uuidv4 } = require('uuid');
const env = require('../config/env');
const { query, run } = require('../db');

const router = express.Router();

const DEFAULTS = {
  payout_on: '1',
  withdraw_fee_pct: '5',          // percent of the withdrawal amount kept by the app
  payout_max_default: '1',        // saved payout accounts one user may have
  payout_banks: ['OPay|100004', 'PalmPay|100033', 'UBA|000004', 'First Bank|000016', 'Access Bank|000014', 'Fidelity Bank|000007', 'Moniepoint|090405', 'GTBank|000013'].join('\n')
};

/* ------------------------------ schema + settings ------------------------------ */
let ready = null;
function ensure() {
  if (!ready) {
    ready = (async () => {
      await run('CREATE TABLE IF NOT EXISTS payout_settings (k TEXT PRIMARY KEY, v TEXT)');
      await run('CREATE TABLE IF NOT EXISTS payout_accounts (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, bank_code TEXT NOT NULL, bank_name TEXT NOT NULL, first_name TEXT NOT NULL, surname TEXT NOT NULL, account_number TEXT NOT NULL, email TEXT, created_at TEXT NOT NULL)');
      await run('CREATE INDEX IF NOT EXISTS idx_payout_user ON payout_accounts(user_id)');
      await run('CREATE TABLE IF NOT EXISTS payout_limits (user_id TEXT PRIMARY KEY, max_accounts INTEGER NOT NULL)');
      for (const col of ['fee_ngn INTEGER NOT NULL DEFAULT 0', 'net_ngn INTEGER', 'bank_name TEXT', 'payout_id TEXT', 'email TEXT']) {
        try { await run('ALTER TABLE withdrawal_requests ADD COLUMN ' + col); } catch (_) { /* already there */ }
      }
    })().catch((e) => { ready = null; throw e; });
  }
  return ready;
}
let cache = { at: 0, v: null };
async function settings() {
  if (cache.v && Date.now() - cache.at < 5000) return cache.v;
  await ensure();
  const r = await query('SELECT k, v FROM payout_settings');
  const out = Object.assign({}, DEFAULTS);
  r.rows.forEach((x) => { if (x.k in DEFAULTS) out[x.k] = String(x.v); });
  cache = { at: Date.now(), v: out };
  return out;
}
const num = (v, d) => { const n = Number(v); return isFinite(n) ? n : d; };
function parseBanks(text) {
  const out = [], seen = {};
  String(text || '').split(/\r?\n/).forEach((l) => {
    const p = l.split('|');
    const name = String(p[0] || '').trim().slice(0, 40), code = String(p[1] || '').trim().replace(/[^0-9A-Za-z]/g, '').slice(0, 12);
    if (name && code && !seen[code]) { seen[code] = 1; out.push({ code, name }); }
  });
  return out;
}
async function threshold() {
  try { return num((await require('./money').settings()).withdraw_threshold, 7500); } catch (_) { return 7500; }
}
function maskAcct(n) {
  const s = String(n || '');
  if (s.length < 3) return s;
  return s[0] + '*'.repeat(s.length - 2) + s[s.length - 1];
}
function maskEmail(e) {
  const [a, b] = String(e || '').split('@');
  if (!b) return '';
  return a.slice(0, 2) + '***@' + b;
}
const cleanName = (v) => String(v || '').trim().replace(/\s+/g, ' ').slice(0, 40);
const nameOk = (v) => /^[A-Za-z][A-Za-z' .-]{0,39}$/.test(v);

/* ------------------------------ auth (same token check the money screens use) ------------------------------ */
async function auth(req, res, next) {
  try {
    const h = String(req.headers.authorization || '');
    if (!h.startsWith('Bearer ')) return res.status(401).json({ success: false, error: 'AUTH_REQUIRED' });
    const p = jwt.verify(h.slice(7), env.jwt.secret);
    const u = await query('SELECT id, email, first_name, surname, username FROM users WHERE id=$1 LIMIT 1', [p.sub]);
    if (!u.rows.length) return res.status(401).json({ success: false, error: 'USER_NOT_FOUND' });
    req.user = u.rows[0];
    next();
  } catch (e) { res.status(401).json({ success: false, error: 'INVALID_SESSION' }); }
}
function wrap(fn) { return (req, res, next) => Promise.resolve(fn(req, res, next)).catch((e) => { console.error('[PAYOUTS]', req.path, e && e.message); if (!res.headersSent) res.status(500).json({ success: false, error: 'SERVER_ERROR', message: 'Something went wrong. Please try again.' }); }); }

async function limitFor(uid, S) {
  const r = await query('SELECT max_accounts FROM payout_limits WHERE user_id=$1 LIMIT 1', [uid]);
  return r.rows.length ? Number(r.rows[0].max_accounts) : Math.max(1, Math.floor(num(S.payout_max_default, 1)));
}
async function balanceOf(uid) {
  const r = await query('SELECT balance_ngn FROM wallets WHERE user_id=$1 LIMIT 1', [uid]);
  return r.rows.length ? Number(r.rows[0].balance_ngn || 0) : 0;
}
function accountView(a) {
  return { id: a.id, bank_code: a.bank_code, bank_name: a.bank_name, first_name: a.first_name, surname: a.surname, account_name: a.first_name + ' ' + a.surname, account_masked: maskAcct(a.account_number), created_at: a.created_at };
}
function txView(w) {
  return {
    id: w.id, reference: w.squad_reference, status: w.status === 'processing' ? 'pending' : w.status,
    amount_ngn: Number(w.amount_ngn), fee_ngn: Number(w.fee_ngn || 0), net_ngn: Number(w.net_ngn != null ? w.net_ngn : Number(w.amount_ngn) - Number(w.fee_ngn || 0)),
    bank_name: w.bank_name || w.bank_code, account_name: w.account_name, account_masked: maskAcct(w.account_number),
    created_at: w.created_at, processed_at: w.processed_at || null
  };
}

/* ------------------------------ the old Squad withdraw is off ------------------------------ */
router.post('/wallet/withdraw', (req, res) => res.status(410).json({ success: false, error: 'UPDATE_APP', message: 'Withdrawals have moved. Please update the app and use Payout settings.' }));

/* ------------------------------ user routes ------------------------------ */
router.get('/payout/config', auth, wrap(async (req, res) => {
  await ensure();
  const S = await settings();
  const uid = req.user.id;
  const mine = await query('SELECT COUNT(*) AS c FROM payout_accounts WHERE user_id=$1', [uid]);
  const have = Number(mine.rows[0].c || 0), max = await limitFor(uid, S);
  res.json({
    success: true, on: S.payout_on === '1', banks: parseBanks(S.payout_banks), threshold_ngn: await threshold(),
    fee_pct: num(S.withdraw_fee_pct, 5), balance_ngn: await balanceOf(uid),
    accounts: have, max_accounts: max, can_add: have < max, email_hint: maskEmail(req.user.email),
    wallet: await require('./moneyctl').state(uid) /* [MONEYCTL] */
  });
}));

router.get('/payout/accounts', auth, wrap(async (req, res) => {
  await ensure();
  const r = await query('SELECT * FROM payout_accounts WHERE user_id=$1 ORDER BY created_at DESC', [req.user.id]);
  res.json({ success: true, accounts: r.rows.map(accountView) });
}));

/* body: bank_code, first_name, surname, account_number, email, preview (true = only check and show the masked view) */
router.post('/payout/accounts', auth, wrap(async (req, res) => {
  await ensure();
  const S = await settings();
  if (S.payout_on !== '1') return res.status(403).json({ success: false, error: 'UNAVAILABLE', message: 'Payout settings are not available right now.' });
  const b = req.body || {}, uid = req.user.id;
  const bank = parseBanks(S.payout_banks).find((x) => x.code === String(b.bank_code || ''));
  if (!bank) return res.status(400).json({ success: false, error: 'BAD_BANK', message: 'Choose one of the banks in the list.' });
  const first = cleanName(b.first_name), sur = cleanName(b.surname);
  if (!nameOk(first) || !nameOk(sur)) return res.status(400).json({ success: false, error: 'BAD_NAME', message: 'Type your name and surname using letters only.' });
  const acct = String(b.account_number || '').replace(/\D/g, '');
  if (acct.length !== 10) return res.status(400).json({ success: false, error: 'BAD_ACCOUNT', message: 'The account number must be 10 digits.' });
  const email = String(b.email || '').trim().toLowerCase();
  if (!email || email !== String(req.user.email || '').trim().toLowerCase()) return res.status(400).json({ success: false, error: 'EMAIL_MISMATCH', message: 'Type the same email you use on your Connecto profile.' });
  const have = Number((await query('SELECT COUNT(*) AS c FROM payout_accounts WHERE user_id=$1', [uid])).rows[0].c || 0);
  if (have >= await limitFor(uid, S)) return res.status(403).json({ success: false, error: 'LIMIT_REACHED', message: 'You already saved a payout account. Contact support if you need to change it.' });
  const row = { id: uuidv4(), bank_code: bank.code, bank_name: bank.name, first_name: first, surname: sur, account_number: acct, created_at: new Date().toISOString() };
  if (b.preview === true || b.preview === 'true') return res.json({ success: true, preview: accountView(row) });
  const dup = await query('SELECT 1 FROM payout_accounts WHERE user_id=$1 AND bank_code=$2 AND account_number=$3 LIMIT 1', [uid, bank.code, acct]);
  if (dup.rows.length) return res.status(409).json({ success: false, error: 'ALREADY_SAVED', message: 'This account is already saved.' });
  await run('INSERT INTO payout_accounts (id,user_id,bank_code,bank_name,first_name,surname,account_number,email,created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)', [row.id, uid, row.bank_code, row.bank_name, row.first_name, row.surname, row.account_number, email, row.created_at]);
  res.json({ success: true, account: accountView(row) });
}));

const wdLock = new Set();
router.post('/payout/withdraw', auth, async (req, res) => {
  const uid = req.user.id;
  if (wdLock.has(uid)) return res.status(429).json({ success: false, error: 'BUSY', message: 'Please wait a moment.' });
  wdLock.add(uid);
  try {
    await ensure();
    const S = await settings();
    if (S.payout_on !== '1') return res.status(403).json({ success: false, error: 'UNAVAILABLE', message: 'Withdrawals are not available right now.' });
    const b = req.body || {};
    const acct = (await query('SELECT * FROM payout_accounts WHERE id=$1 AND user_id=$2 LIMIT 1', [String(b.payout_id || ''), uid])).rows[0];
    if (!acct) return res.status(404).json({ success: false, error: 'PAYOUT_NOT_FOUND', message: 'Save a payout account first.' });
    const amount = parseInt(b.amount_ngn, 10);
    const th = await threshold();
    const st = await require('./moneyctl').state(uid); /* [MONEYCTL] */
    if (st.frozen) return res.status(403).json({ success: false, error: 'UNAVAILABLE', message: 'Currently unavailable.' });
    if (!(amount > 0)) return res.status(400).json({ success: false, error: 'BAD_AMOUNT', message: 'Type the amount.' });
    if (amount < th) return res.status(400).json({ success: false, error: 'BELOW_THRESHOLD', threshold_ngn: th, message: 'The smallest withdrawal is \u20A6' + th + '.' });
    const balance = await balanceOf(uid);
    if (amount > balance) return res.status(400).json({ success: false, error: 'INSUFFICIENT', balance_ngn: balance, message: 'You do not have that much available.' });
    if (amount > st.payable_ngn) return res.status(400).json({ success: false, error: 'NOT_PAYABLE', payable_ngn: st.payable_ngn, message: 'Only \u20A6' + st.payable_ngn + ' is payable right now.' });
    const pct = Math.min(Math.max(num(S.withdraw_fee_pct, 5), 0), 100);
    const fee = Math.round(amount * pct / 100), net = amount - fee;
    const d = await run('UPDATE wallets SET balance_ngn = balance_ngn - $1, updated_at=CURRENT_TIMESTAMP WHERE user_id=$2 AND balance_ngn >= $1', [amount, uid]);
    if (!d || !d.rowsAffected) return res.status(400).json({ success: false, error: 'INSUFFICIENT', message: 'You do not have that much available.' });
    const id = uuidv4(), ref = 'CNW' + Date.now().toString(36).toUpperCase() + Math.random().toString(36).slice(2, 6).toUpperCase();
    try {
      await run("INSERT INTO withdrawal_requests (id,user_id,amount_ngn,bank_code,account_number,account_name,squad_reference,status,fee_ngn,net_ngn,bank_name,payout_id,email) VALUES ($1,$2,$3,$4,$5,$6,$7,'pending',$8,$9,$10,$11,$12)",
        [id, uid, amount, acct.bank_code, acct.account_number, acct.first_name + ' ' + acct.surname, ref, fee, net, acct.bank_name, acct.id, acct.email]);
    } catch (e) {
      await run('UPDATE wallets SET balance_ngn = balance_ngn + $1, updated_at=CURRENT_TIMESTAMP WHERE user_id=$2', [amount, uid]);
      throw e;
    }
    try { await run('INSERT INTO wallet_transactions (id, user_id, amount_ngn, type, reference, description) VALUES ($1,$2,$3,$4,$5,$6)', [uuidv4(), uid, -amount, 'withdrawal', ref, 'Withdrawal request (charge \u20A6' + fee + ')']); } catch (_) { /* history only */ }
    const w = (await query('SELECT * FROM withdrawal_requests WHERE id=$1', [id])).rows[0];
    res.json({ success: true, message: 'Your payment has been received by our team. We will process it as soon as possible.', transaction: txView(w), balance_ngn: balance - amount });
  } catch (e) {
    console.error('[PAYOUTS] withdraw', e && e.message);
    res.status(500).json({ success: false, error: 'SERVER_ERROR', message: 'Could not send the request. Nothing was taken. Try again.' });
  } finally { wdLock.delete(uid); }
});

router.get('/payout/transactions', auth, wrap(async (req, res) => {
  await ensure();
  const r = await query('SELECT * FROM withdrawal_requests WHERE user_id=$1 ORDER BY created_at DESC LIMIT 60', [req.user.id]);
  res.json({ success: true, transactions: r.rows.map(txView) });
}));
router.get('/payout/transactions/:id', auth, wrap(async (req, res) => {
  await ensure();
  const r = (await query('SELECT * FROM withdrawal_requests WHERE id=$1 AND user_id=$2 LIMIT 1', [req.params.id, req.user.id])).rows[0];
  if (!r) return res.status(404).json({ success: false, error: 'NOT_FOUND' });
  res.json({ success: true, transaction: txView(r), sender_name: ((req.user.first_name || '') + ' ' + (req.user.surname || '')).trim() });
}));

/* ------------------------------ dashboard ------------------------------ */
const admin = {
  DEFAULTS,
  async get() {
    await ensure();
    const S = await settings();
    const wd = (await query("SELECT w.*, u.username, u.first_name AS ufirst, u.surname AS usur FROM withdrawal_requests w LEFT JOIN users u ON u.id=w.user_id ORDER BY CASE w.status WHEN 'pending' THEN 0 ELSE 1 END, w.created_at DESC LIMIT 100")).rows.map((w) => Object.assign(txView(w), { user_id: w.user_id, username: w.username, user_name: ((w.ufirst || '') + ' ' + (w.usur || '')).trim(), account_number: w.account_number, email: w.email || '' }));
    const accts = (await query('SELECT a.*, u.username FROM payout_accounts a LEFT JOIN users u ON u.id=a.user_id ORDER BY a.created_at DESC LIMIT 100')).rows.map((a) => ({ id: a.id, user_id: a.user_id, username: a.username, bank_name: a.bank_name, account_name: a.first_name + ' ' + a.surname, account_number: a.account_number, email: a.email, created_at: a.created_at }));
    const lim = (await query('SELECT l.user_id, l.max_accounts, u.username FROM payout_limits l LEFT JOIN users u ON u.id=l.user_id ORDER BY l.max_accounts DESC LIMIT 100')).rows;
    return { settings: S, withdrawals: wd, accounts: accts, limits: lim, threshold_ngn: await threshold() };
  },
  async save(body) {
    await ensure();
    const b = body || {}, out = {};
    if ('payout_on' in b) out.payout_on = (b.payout_on === true || b.payout_on === '1' || b.payout_on === 'true') ? '1' : '0';
    if ('withdraw_fee_pct' in b) {
      const n = Number(b.withdraw_fee_pct);
      if (!isFinite(n) || n < 0 || n > 100) return { error: 'The fee must be a percent between 0 and 100.' };
      out.withdraw_fee_pct = String(Math.round(n * 100) / 100);
    }
    if ('payout_max_default' in b) {
      const n = Math.floor(Number(b.payout_max_default));
      if (!isFinite(n) || n < 1 || n > 20) return { error: 'Payout accounts per user must be from 1 to 20.' };
      out.payout_max_default = String(n);
    }
    if ('payout_banks' in b) {
      const list = parseBanks(b.payout_banks);
      if (!list.length) return { error: 'Add at least one bank, one per line like: OPay|100004' };
      out.payout_banks = list.map((x) => x.name + '|' + x.code).join('\n');
    }
    for (const k of Object.keys(out)) await run('INSERT INTO payout_settings (k, v) VALUES ($1,$2) ON CONFLICT(k) DO UPDATE SET v=excluded.v', [k, out[k]]);
    cache.at = 0;
    return { ok: true };
  },
  async removeAccount(id) {
    await ensure();
    const r = await run('DELETE FROM payout_accounts WHERE id=$1', [String(id || '')]);
    if (!r || !r.rowsAffected) return { error: 'Account not found.' };
    return { ok: true };
  },
  async setLimit(who, max) {
    await ensure();
    const key = String(who || '').trim().replace(/^@/, '');
    if (!key) return { error: 'Type the username.' };
    const u = (await query('SELECT id FROM users WHERE id=$1 OR lower(username)=lower($1) LIMIT 1', [key])).rows[0];
    if (!u) return { error: 'User not found.' };
    const n = Math.floor(Number(max));
    if (!isFinite(n) || n < 1 || n > 999) return { error: 'Type a number from 1 to 999.' };
    await run('INSERT INTO payout_limits (user_id, max_accounts) VALUES ($1,$2) ON CONFLICT(user_id) DO UPDATE SET max_accounts=excluded.max_accounts', [u.id, n]);
    return { ok: true };
  },
  async clearLimit(userId) { await ensure(); await run('DELETE FROM payout_limits WHERE user_id=$1', [String(userId || '')]); return { ok: true }; },
  async decide(id, action) {
    await ensure();
    const a = action === 'approve' ? 'manual' : action;
    if (['manual', 'decline'].indexOf(a) < 0) return { error: 'Bad action.' };
    return require('./money').admin.decide(String(id || ''), a);
  }
};

router.get('/app/payouts-ui.js', (req, res) => {
  try {
    res.set('Content-Type', 'application/javascript; charset=utf-8');
    res.set('Cache-Control', 'no-store');
    res.send(require('fs').readFileSync(require('path').join(__dirname, 'payouts-ui.client.js'), 'utf8'));
  } catch (e) { res.status(404).send('// not found'); }
});

module.exports = { router, admin, settings, parseBanks, _test: { maskAcct, maskEmail } };
