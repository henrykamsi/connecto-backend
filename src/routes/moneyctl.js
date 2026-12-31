/**
 * moneyctl.js  --  Connecto money control  [MONEYCTL]
 *
 *  - add / remove money on a wallet (with a title and reason, the person gets a notification)
 *  - freeze withdrawals for minutes, hours, days, weeks or forever ("Currently unavailable")
 *  - not payable: part of the balance stays visible but cannot be withdrawn until a time you set
 *  - content bonus: pay a creator extra for one post or reel; the creator sees it
 *  - ad revenue status the app can ask before it shows the Watch button
 *  - the dashboard lists (users, ad views, posts)
 */
const express = require('express');
const jwt = require('jsonwebtoken');
const { v4: uuidv4 } = require('uuid');
const env = require('../config/env');
const { query, run } = require('../db');

const router = express.Router();
const FOREVER_DAYS = 36500;
const UNIT_MS = { minutes: 60000, hours: 3600000, days: 86400000, weeks: 604800000 };

let ready = null;
function ensure() {
  if (!ready) {
    ready = (async () => {
      await run('CREATE TABLE IF NOT EXISTS wallet_freezes (user_id TEXT PRIMARY KEY, until_ms INTEGER NOT NULL, forever INTEGER NOT NULL DEFAULT 0, reason TEXT, created_at TEXT)');
      await run('CREATE TABLE IF NOT EXISTS wallet_holds (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, amount_ngn INTEGER NOT NULL, release_ms INTEGER NOT NULL, forever INTEGER NOT NULL DEFAULT 0, note TEXT, created_at TEXT, released INTEGER NOT NULL DEFAULT 0)');
      await run('CREATE INDEX IF NOT EXISTS idx_wallet_holds_user ON wallet_holds(user_id)');
      await run('CREATE TABLE IF NOT EXISTS content_bonuses (id TEXT PRIMARY KEY, post_id TEXT NOT NULL, creator_id TEXT NOT NULL, amount_ngn INTEGER NOT NULL, note TEXT, created_at TEXT)');
      await run('CREATE INDEX IF NOT EXISTS idx_bonus_post ON content_bonuses(post_id)');
      await run('CREATE INDEX IF NOT EXISTS idx_bonus_creator ON content_bonuses(creator_id)');
    })().catch((e) => { ready = null; throw e; });
  }
  return ready;
}
const num = (v, d) => { const n = Number(v); return isFinite(n) ? n : d; };
async function rows(sql, p) { try { return (await query(sql, p || [])).rows || []; } catch (e) { return []; } }
const money = () => require('./money');

/* ---------------------------- the state of one wallet ---------------------------- */
async function state(uid) {
  await ensure();
  const now = Date.now();
  const w = (await rows('SELECT balance_ngn, pending_ngn FROM wallets WHERE user_id=$1 LIMIT 1', [uid]))[0] || {};
  const available = Number(w.balance_ngn || 0), pending = Number(w.pending_ngn || 0);
  const fz = (await rows('SELECT until_ms, forever FROM wallet_freezes WHERE user_id=$1 LIMIT 1', [uid]))[0];
  const frozen = !!fz && (Number(fz.forever) === 1 || Number(fz.until_ms) > now);
  const holds = (await rows('SELECT id, amount_ngn, release_ms, forever, note FROM wallet_holds WHERE user_id=$1 AND released=0', [uid]))
    .filter((h) => Number(h.forever) === 1 || Number(h.release_ms) > now);
  const held = Math.min(holds.reduce((a, h) => a + Number(h.amount_ngn), 0), available);
  const timed = holds.filter((h) => Number(h.forever) !== 1).map((h) => Number(h.release_ms)).sort((a, b) => a - b);
  return {
    available_ngn: available, pending_ngn: pending, not_payable_ngn: held, payable_ngn: Math.max(available - held, 0),
    next_release_ms: timed.length ? timed[0] : 0,
    frozen, frozen_until_ms: frozen && Number(fz.forever) !== 1 ? Number(fz.until_ms) : 0, frozen_forever: frozen && Number(fz.forever) === 1,
    message: frozen ? 'Currently unavailable.' : ''
  };
}

function durationMs(value, unit) {
  if (unit === 'forever') return { forever: true, ms: 0 };
  const n = Math.floor(Number(value));
  if (!isFinite(n) || n < 1) return { error: 'Type a number of 1 or more.' };
  const u = UNIT_MS[unit];
  if (!u) return { error: 'Choose minutes, hours, days, weeks or forever.' };
  if (n * u >= FOREVER_DAYS * 86400000) return { forever: true, ms: 0 };
  return { forever: false, ms: n * u };
}

/* ---------------------------- notify ---------------------------- */
async function tell(userId, type, title, body, data) {
  try { await require('../services/notifications').notify({ userId, type, title, body, targetType: 'wallet', targetId: '', data: data || {} }); return; } catch (e) { /* fall back to a plain push */ }
  try { await require('../services/fcm').sendToUser(userId, { title, body }, { type, target_type: 'wallet', target_id: '' }); } catch (e) { /* best effort */ }
}
const N = (n) => 'N' + Number(n).toLocaleString('en-NG');

/* ---------------------------- auth (same token check as the other money routes) ---------------------------- */
async function auth(req, res, next) {
  try {
    const h = String(req.headers.authorization || '');
    if (!h.startsWith('Bearer ')) return res.status(401).json({ success: false, error: 'AUTH_REQUIRED' });
    const p = jwt.verify(h.slice(7), env.jwt.secret);
    const u = await query('SELECT id FROM users WHERE id=$1 LIMIT 1', [p.sub]);
    if (!u.rows.length) return res.status(401).json({ success: false, error: 'USER_NOT_FOUND' });
    req.user = u.rows[0];
    next();
  } catch (e) { res.status(401).json({ success: false, error: 'INVALID_SESSION' }); }
}
function wrap(fn) { return (req, res, next) => Promise.resolve(fn(req, res, next)).catch((e) => { console.error('[MONEYCTL]', req.path, e && e.message); if (!res.headersSent) res.status(500).json({ success: false, error: 'SERVER_ERROR', message: 'Something went wrong.' }); }); }

/* ---------------------------- app routes ---------------------------- */
router.get('/wallet/state', auth, wrap(async (req, res) => { res.json(Object.assign({ success: true }, await state(req.user.id))); }));

router.get('/ad-revenue/status', auth, wrap(async (req, res) => {
  await ensure();
  const S = await money().settings();
  const cid = String(req.query.creator_id || '').trim();
  let on = S.adrev_on === '1', why = on ? '' : S.unavailable_message;
  if (on && cid) {
    const b = await rows("SELECT 1 FROM money_blocks WHERE user_id=$1 AND feature='adrev' LIMIT 1", [cid]);
    const c = await rows('SELECT enabled FROM ad_revenue_config WHERE user_id=$1 LIMIT 1', [cid]);
    if (b.length || !c.length || Number(c[0].enabled) !== 1) { on = false; why = S.unavailable_message; }
  }
  res.json({ success: true, on, message: why, pay_ngn: num(S.adrev_pay_ngn, 2) });
}));

async function bonusRows(where, p) {
  return rows('SELECT b.id, b.post_id, b.amount_ngn, b.note, b.created_at, substr(COALESCE(po.text,\'\'),1,80) AS snippet FROM content_bonuses b LEFT JOIN posts po ON po.id=b.post_id WHERE ' + where + ' ORDER BY b.created_at DESC LIMIT 100', p);
}
router.get('/content-bonus/mine', auth, wrap(async (req, res) => {
  await ensure();
  const list = await bonusRows('b.creator_id=$1', [req.user.id]);
  res.json({ success: true, total_ngn: list.reduce((a, x) => a + Number(x.amount_ngn), 0), bonuses: list.map((x) => ({ id: x.id, post_id: x.post_id, amount_ngn: Number(x.amount_ngn), note: x.note || '', snippet: x.snippet, created_at: x.created_at })) });
}));
router.get('/content-bonus/post/:id', auth, wrap(async (req, res) => {
  await ensure();
  const list = await bonusRows('b.post_id=$1 AND b.creator_id=$2', [req.params.id, req.user.id]);
  res.json({ success: true, total_ngn: list.reduce((a, x) => a + Number(x.amount_ngn), 0), bonuses: list.map((x) => ({ id: x.id, amount_ngn: Number(x.amount_ngn), note: x.note || '', created_at: x.created_at })) });
}));

/* ---------------------------- dashboard ---------------------------- */
const LIKE = (q) => '%' + String(q).toLowerCase().replace(/[%_]/g, '') + '%';
async function findUser(key) {
  const k = String(key || '').trim().replace(/^@/, '');
  if (!k) return null;
  return (await rows('SELECT id, first_name, surname, username, email FROM users WHERE id=$1 OR lower(username)=lower($1) OR lower(email)=lower($1) LIMIT 1', [k]))[0] || null;
}
const nameOf = (u) => ((u.first_name || '') + ' ' + (u.surname || '')).trim() || u.username || 'User';

const admin = {
  state,
  async users(q, filter) {
    await ensure();
    const p = [];
    let base = "COALESCE(u.account_status,'active') <> 'deleted'";
    if (q && String(q).trim()) {
      p.push(LIKE(q)); p.push(String(q).trim());
      base += " AND (lower(u.first_name||' '||u.surname) LIKE $1 OR lower(u.username) LIKE $1 OR lower(u.email) LIKE $1 OR u.id=$2)";
    }
    const SEL = 'SELECT u.id, u.first_name, u.surname, u.username, u.email, COALESCE(w.balance_ngn,0) AS bal, COALESCE(w.pending_ngn,0) AS pend FROM users u LEFT JOIN wallets w ON w.user_id=u.id WHERE ';
    let extra = '';
    if (filter === 'money') extra = ' AND (COALESCE(w.balance_ngn,0)>0 OR COALESCE(w.pending_ngn,0)>0)';
    if (filter === 'creators') extra = " AND (EXISTS (SELECT 1 FROM ad_revenue_config a WHERE a.user_id=u.id AND a.enabled=1) OR EXISTS (SELECT 1 FROM stars_config s WHERE s.user_id=u.id) OR EXISTS (SELECT 1 FROM monetization_choice m WHERE m.user_id=u.id))";
    let list = await rows(SEL + base + extra + ' ORDER BY bal DESC, u.created_at DESC LIMIT 40', p);
    if (!list.length && filter === 'creators') list = await rows(SEL + base + ' ORDER BY bal DESC, u.created_at DESC LIMIT 40', p);
    const out = [];
    for (const u of list) {
      const st = await state(u.id);
      const blk = await rows("SELECT 1 FROM money_blocks WHERE user_id=$1 AND feature='adrev' LIMIT 1", [u.id]);
      out.push({ id: u.id, name: nameOf(u), username: u.username, email: u.email, available_ngn: st.available_ngn, pending_ngn: st.pending_ngn, not_payable_ngn: st.not_payable_ngn, payable_ngn: st.payable_ngn, frozen: st.frozen, frozen_until_ms: st.frozen_until_ms, frozen_forever: st.frozen_forever, adrev_blocked: blk.length > 0 });
    }
    return { users: out };
  },
  async detail(uid) {
    await ensure();
    const st = await state(uid), now = Date.now();
    const holds = (await rows('SELECT id, amount_ngn, release_ms, forever, note, created_at FROM wallet_holds WHERE user_id=$1 AND released=0 ORDER BY created_at DESC', [uid])).filter((h) => Number(h.forever) === 1 || Number(h.release_ms) > now);
    const fz = (await rows('SELECT until_ms, forever, reason FROM wallet_freezes WHERE user_id=$1', [uid]))[0] || null;
    const tx = await rows('SELECT amount_ngn, type, description, created_at FROM wallet_transactions WHERE user_id=$1 ORDER BY created_at DESC LIMIT 15', [uid]);
    return { state: st, holds, freeze: fz && st.frozen ? fz : null, transactions: tx };
  },
  async adjust(who, amount, mode, title, reason) {
    await ensure();
    const u = await findUser(who); if (!u) return { error: 'User not found.' };
    const amt = Math.floor(Number(amount));
    if (!isFinite(amt) || amt < 1 || amt > 100000000) return { error: 'Type an amount in naira, 1 or more.' };
    const t = String(title || '').trim().slice(0, 80) || (mode === 'remove' ? 'Wallet adjustment' : 'Money added to your wallet');
    const why = String(reason || '').trim().slice(0, 300);
    const S = await money().settings();
    const mn = money();
    if (mode === 'add') {
      const ex = await rows('SELECT 1 FROM wallets WHERE user_id=$1', [u.id]);
      if (!ex.length) await run('INSERT INTO wallets (user_id, balance_ngn, threshold_ngn) VALUES ($1, 0, $2)', [u.id, num(S.withdraw_threshold, 7500)]);
      await run('UPDATE wallets SET balance_ngn = COALESCE(balance_ngn,0) + $1, updated_at=CURRENT_TIMESTAMP WHERE user_id=$2', [amt, u.id]);
      await run('INSERT INTO wallet_transactions (id, user_id, amount_ngn, type, reference, description) VALUES ($1,$2,$3,$4,$5,$6)', [uuidv4(), u.id, amt, 'admin_credit', 'adm-' + uuidv4(), t + (why ? ': ' + why : '')]);
      await tell(u.id, 'MONEY_ADDED', t, N(amt) + ' was added to your wallet.' + (why ? ' ' + why : ''), { amount_ngn: amt });
    } else if (mode === 'remove') {
      const d = await run('UPDATE wallets SET balance_ngn = balance_ngn - $1, updated_at=CURRENT_TIMESTAMP WHERE user_id=$2 AND balance_ngn >= $1', [amt, u.id]);
      if (!d || !d.rowsAffected) { const st = await state(u.id); return { error: nameOf(u) + ' only has ' + N(st.available_ngn) + ' available.' }; }
      await run('INSERT INTO wallet_transactions (id, user_id, amount_ngn, type, reference, description) VALUES ($1,$2,$3,$4,$5,$6)', [uuidv4(), u.id, -amt, 'admin_debit', 'adm-' + uuidv4(), t + (why ? ': ' + why : '')]);
      await tell(u.id, 'MONEY_REMOVED', t, N(amt) + ' was removed from your wallet.' + (why ? ' ' + why : ''), { amount_ngn: -amt });
    } else return { error: 'Choose add or remove.' };
    return { ok: true, state: await state(u.id), name: nameOf(u) };
  },
  async freeze(who, value, unit, reason) {
    await ensure();
    const u = await findUser(who); if (!u) return { error: 'User not found.' };
    const d = durationMs(value, unit); if (d.error) return { error: d.error };
    await run('INSERT INTO wallet_freezes (user_id, until_ms, forever, reason, created_at) VALUES ($1,$2,$3,$4,$5) ON CONFLICT(user_id) DO UPDATE SET until_ms=excluded.until_ms, forever=excluded.forever, reason=excluded.reason, created_at=excluded.created_at',
      [u.id, d.forever ? 0 : Date.now() + d.ms, d.forever ? 1 : 0, String(reason || '').slice(0, 200), new Date().toISOString()]);
    return { ok: true, state: await state(u.id), name: nameOf(u) };
  },
  async unfreeze(who) {
    await ensure();
    const u = await findUser(who); if (!u) return { error: 'User not found.' };
    await run('DELETE FROM wallet_freezes WHERE user_id=$1', [u.id]);
    return { ok: true, state: await state(u.id) };
  },
  async hold(who, amount, value, unit, note) {
    await ensure();
    const u = await findUser(who); if (!u) return { error: 'User not found.' };
    const amt = Math.floor(Number(amount));
    if (!isFinite(amt) || amt < 1) return { error: 'Type the amount that is not payable.' };
    const st = await state(u.id);
    if (amt > st.payable_ngn) return { error: 'Only ' + N(st.payable_ngn) + ' is still payable for this user.' };
    const d = durationMs(value, unit); if (d.error) return { error: d.error };
    await run('INSERT INTO wallet_holds (id, user_id, amount_ngn, release_ms, forever, note, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7)', [uuidv4(), u.id, amt, d.forever ? 0 : Date.now() + d.ms, d.forever ? 1 : 0, String(note || '').slice(0, 200), new Date().toISOString()]);
    return { ok: true, state: await state(u.id), name: nameOf(u) };
  },
  async releaseHold(id) {
    await ensure();
    const r = await run('UPDATE wallet_holds SET released=1 WHERE id=$1 AND released=0', [String(id || '')]);
    if (!r || !r.rowsAffected) return { error: 'Not found.' };
    return { ok: true };
  },
  async adlog() {
    await ensure();
    const list = await rows('SELECT c.id, c.counted, c.amount_ngn, c.created_at, cu.username AS creator, vu.username AS visitor FROM ad_revenue_clicks c LEFT JOIN users cu ON cu.id=c.creator_id LEFT JOIN users vu ON vu.id=c.visitor_id ORDER BY c.created_at DESC LIMIT 60');
    const today = new Date().toISOString().slice(0, 10);
    const t = (await rows("SELECT COUNT(*) AS v, COALESCE(SUM(amount_ngn),0) AS e FROM ad_revenue_clicks WHERE counted=1 AND substr(created_at,1,10)=$1", [today]))[0] || {};
    const bl = await rows("SELECT b.user_id, u.username, b.reason FROM money_blocks b LEFT JOIN users u ON u.id=b.user_id WHERE b.feature='adrev' ORDER BY b.created_at DESC LIMIT 100");
    let attempts = [];
    try {
      await run('CREATE TABLE IF NOT EXISTS adrev_attempts (id TEXT PRIMARY KEY, viewer_id TEXT, creator_ref TEXT, code TEXT, detail TEXT, created_at TEXT)');
      attempts = await rows('SELECT a.created_at, a.code, a.detail, a.creator_ref, vu.username AS visitor FROM adrev_attempts a LEFT JOIN users vu ON vu.id=a.viewer_id ORDER BY a.created_at DESC LIMIT 40');
    } catch (_) { }
    return { views: list, attempts: attempts, today_views: Number(t.v || 0), today_paid_ngn: Number(t.e || 0), blocked: bl };
  },
  async posts(range, date, q) {
    await ensure();
    const p = [];
    let where = "p.deleted_at IS NULL AND (p.status IS NULL OR p.status='published')";
    if (range === '24h') where += " AND p.created_at >= datetime('now','-24 hours')";
    else if (range === 'today') where += " AND substr(p.created_at,1,10) = strftime('%Y-%m-%d','now')";
    else if (range === 'date' && /^\d{4}-\d{2}-\d{2}$/.test(String(date || ''))) { p.push(String(date)); where += ' AND substr(p.created_at,1,10) = $' + p.length; }
    else if (range === '7d') where += " AND p.created_at >= datetime('now','-7 days')";
    if (q && String(q).trim()) { p.push(LIKE(q)); where += ' AND (lower(u.first_name||\' \'||u.surname) LIKE $' + p.length + ' OR lower(u.username) LIKE $' + p.length + ' OR lower(u.email) LIKE $' + p.length + ')'; }
    const base = 'SELECT p.id, p.author_id, substr(COALESCE(p.text,\'\'),1,90) AS snippet, p.created_at, u.username, u.first_name, u.surname, ' +
      'COALESCE(s.views2,0) AS views, MAX(COALESCE(s.likes,0), (SELECT COUNT(*) FROM reactions r WHERE r.post_id=p.id)) AS likes, ' +
      'MAX(COALESCE(s.comments,0), (SELECT COUNT(*) FROM comments c WHERE c.post_id=p.id AND c.deleted_at IS NULL)) AS comments, COALESCE(s.shares,0) AS shares, ' +
      '(SELECT COALESCE(SUM(b.amount_ngn),0) FROM content_bonuses b WHERE b.post_id=p.id) AS bonus';
    const from = ' FROM posts p JOIN users u ON u.id=p.author_id LEFT JOIN post_stats s ON s.post_id=p.id WHERE ' + where + ' ORDER BY p.created_at DESC LIMIT 80';
    let list = await rows(base + ", EXISTS (SELECT 1 FROM media m WHERE m.post_id=p.id AND m.type='video' AND m.deleted_at IS NULL) AS is_video" + from, p);
    if (!list.length) list = await rows(base + ', 0 AS is_video' + from, p);
    return { posts: list.map((x) => ({ id: x.id, creator_id: x.author_id, creator: ((x.first_name || '') + ' ' + (x.surname || '')).trim() || x.username, username: x.username, snippet: x.snippet, created_at: x.created_at, kind: Number(x.is_video) ? 'Reel' : 'Post', views: Number(x.views), likes: Number(x.likes), comments: Number(x.comments), shares: Number(x.shares), bonus_ngn: Number(x.bonus) })) };
  },
  async bonus(postId, amount, note) {
    await ensure();
    const post = (await rows('SELECT p.id, p.author_id, substr(COALESCE(p.text,\'\'),1,60) AS snippet FROM posts p WHERE p.id=$1 AND p.deleted_at IS NULL LIMIT 1', [String(postId || '')]))[0];
    if (!post) return { error: 'Post not found.' };
    const amt = Math.floor(Number(amount));
    if (!isFinite(amt) || amt < 1 || amt > 100000000) return { error: 'Type the bonus in naira, 1 or more.' };
    const id = uuidv4();
    const S = await money().settings();
    const ok = await money().credit(post.author_id, amt, 'content_bonus', 'bonus-' + id, 'Content bonus', 0, S);
    if (!ok) return { error: 'Could not add the bonus. Try again.' };
    await run('INSERT INTO content_bonuses (id, post_id, creator_id, amount_ngn, note, created_at) VALUES ($1,$2,$3,$4,$5,$6)', [id, post.id, post.author_id, amt, String(note || '').slice(0, 200), new Date().toISOString()]);
    await tell(post.author_id, 'CONTENT_BONUS', 'Content bonus', 'You earned a ' + N(amt) + ' bonus on your ' + (post.snippet ? 'post "' + post.snippet + '"' : 'post') + '.' + (note ? ' ' + String(note).slice(0, 120) : ''), { amount_ngn: amt, post_id: post.id });
    return { ok: true };
  }
};

router.get('/app/moneyctl-ui.js', (req, res) => {
  try {
    res.set('Content-Type', 'application/javascript; charset=utf-8');
    res.set('Cache-Control', 'no-store');
    res.send(require('fs').readFileSync(require('path').join(__dirname, 'moneyctl-ui.client.js'), 'utf8'));
  } catch (e) { res.status(404).send('// not found'); }
});

module.exports = { router, admin, state };
