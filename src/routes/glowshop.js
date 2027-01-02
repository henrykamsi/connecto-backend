/**
 * glowshop.js  --  Profile animated glow shop  [GLOWSHOP]
 * - prices, colours and discount set from the dashboard
 * - pay with Squad (payment verified with Squad before anything is switched on)
 * - free grants from the dashboard (with reason and notification)
 * - every post, comment and user in every JSON answer gets glow_color / glow_places, so all screens can show it
 */
const express = require('express');
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const { v4: uuidv4 } = require('uuid');
const env = require('../config/env');
const { query, run } = require('../db');

const router = express.Router();
const REF = 'connecto-glow-';
const PLACES = ['profile', 'reels', 'comments', 'feed'];
const LABEL = { profile: 'Profile', reels: 'Reels', comments: 'Comments', feed: 'Feed' };
const FOREVER = '9999-12-31T00:00:00.000Z';
const DAY = 86400000;
const DEFAULTS = {
  gs_on: '1', price_profile: '300', price_reels: '400', price_comments: '450', price_feed: '500', price_all: '1500',
  discount_pct: '0', discount_label: '', discount_until: '',
  colors_mode: 'picker', colors_list: '#1DA1FF,#FFD700,#FF3B5C,#31A24C,#A855F7,#FF8A00',
  search_glow: '1', days_per_purchase: '30'
};
const iso = (ms) => new Date(ms).toISOString();
const str = (v, n) => (v == null ? '' : String(v).trim().slice(0, n || 200));
const fail = (res, code, error, message) => res.status(code).json({ success: false, error, message: message || error });

let ready = null;
function ensure() {
  if (!ready) {
    ready = (async () => {
      await run('CREATE TABLE IF NOT EXISTS glow_settings (k TEXT PRIMARY KEY, v TEXT)');
      await run('CREATE TABLE IF NOT EXISTS glow_color (user_id TEXT PRIMARY KEY, color TEXT, updated_at TEXT)');
      await run('CREATE TABLE IF NOT EXISTS glow_places (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, place TEXT NOT NULL, source TEXT NOT NULL, expires_at TEXT NOT NULL, amount_ngn INTEGER, reference TEXT, reason TEXT, created_at TEXT, revoked_at TEXT)');
      await run('CREATE INDEX IF NOT EXISTS idx_glow_places_user ON glow_places(user_id)');
      await run('CREATE TABLE IF NOT EXISTS glow_orders (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, reference TEXT NOT NULL, color TEXT, places TEXT, amount_ngn INTEGER, status TEXT, created_at TEXT, paid_at TEXT)');
      await run('CREATE INDEX IF NOT EXISTS idx_glow_orders_ref ON glow_orders(reference)');
      await run('CREATE TABLE IF NOT EXISTS glow_reports (id TEXT PRIMARY KEY, user_id TEXT, reason TEXT, message TEXT, created_at TEXT, done INTEGER DEFAULT 0)');
    })().catch((e) => { ready = null; throw e; });
  }
  return ready;
}
async function rows(sql, p) { await ensure(); return (await query(sql, p || [])).rows || []; }
async function one(sql, p) { return (await rows(sql, p))[0] || null; }
async function settings() {
  const out = Object.assign({}, DEFAULTS);
  (await rows('SELECT k, v FROM glow_settings')).forEach((x) => { if (x.k in DEFAULTS) out[x.k] = String(x.v == null ? '' : x.v); });
  return out;
}
const num = (v, d) => { const n = Math.round(Number(v)); return isFinite(n) && n >= 0 ? n : d; };
function prices(S) {
  return { profile: num(S.price_profile, 300), reels: num(S.price_reels, 400), comments: num(S.price_comments, 450), feed: num(S.price_feed, 500), all: num(S.price_all, 1500) };
}
function discount(S) {
  const pct = Math.min(90, num(S.discount_pct, 0));
  const until = S.discount_until ? new Date(S.discount_until).getTime() : 0;
  const active = pct > 0 && (!until || until > Date.now());
  return { pct: active ? pct : 0, label: S.discount_label || '', until: S.discount_until || '' };
}
function quote(S, places) {
  const P = prices(S);
  const list = PLACES.filter((p) => places.indexOf(p) >= 0);
  if (!list.length) return { error: 'Choose at least one place.' };
  const base = list.length === PLACES.length ? P.all : list.reduce((a, p) => a + P[p], 0);
  const d = discount(S);
  const total = Math.max(0, Math.round(base * (100 - d.pct) / 100));
  return { places: list, base, total, pct: d.pct };
}
const colorList = (S) => String(S.colors_list || '').split(',').map((c) => c.trim()).filter((c) => /^#[0-9A-Fa-f]{6}$/.test(c));
function checkColor(S, c) {
  c = str(c, 9).toUpperCase();
  if (!/^#[0-9A-F]{6}$/.test(c)) return null;
  if (S.colors_mode === 'list' && colorList(S).map((x) => x.toUpperCase()).indexOf(c) < 0) return null;
  return c;
}

/* ---------- glow cache used to tag every JSON answer ---------- */
let cache = { at: 0, map: new Map(), on: true, search: true };
let loading = null;
function bust() { cache.at = 0; }
async function refresh() {
  if (Date.now() - cache.at < 30000) return;
  if (loading) return loading;
  loading = (async () => {
    try {
      const S = await settings();
      const now = iso(Date.now());
      const r = await rows('SELECT p.user_id, p.place, MAX(p.expires_at) AS exp, c.color FROM glow_places p LEFT JOIN glow_color c ON c.user_id=p.user_id WHERE p.revoked_at IS NULL AND p.expires_at > $1 GROUP BY p.user_id, p.place, c.color', [now]);
      const m = new Map();
      r.forEach((x) => {
        const e = m.get(x.user_id) || { color: x.color || '#1DA1FF', places: [] };
        if (e.places.indexOf(x.place) < 0) e.places.push(x.place);
        m.set(x.user_id, e);
      });
      cache = { at: Date.now(), map: m, on: S.gs_on === '1', search: S.search_glow === '1' };
    } catch (e) { cache.at = Date.now() - 20000; } finally { loading = null; }
  })();
  return loading;
}
function tag(node, uid, isUser, skipProfile) {
  const e = cache.on ? cache.map.get(uid) : null;
  let places = e ? e.places.slice() : [];
  if (skipProfile) places = places.filter((p) => p !== 'profile');
  if (places.length) { node.glow_color = e.color; node.glow_places = places; }
  else { delete node.glow_color; node.glow_places = []; }
  if (isUser) node.has_glow = places.indexOf('profile') >= 0;
}
function walk(node, depth, skipProfile) {
  if (!node || typeof node !== 'object' || depth > 7) return;
  if (Array.isArray(node)) { for (const x of node) walk(x, depth + 1, skipProfile); return; }
  if (typeof node.author_id === 'string') tag(node, node.author_id, false, skipProfile);
  else if (typeof node.id === 'string' && ('username' in node || 'first_name' in node) && ('profile_photo_media_id' in node || 'email' in node || 'bio' in node)) tag(node, node.id, true, skipProfile);
  for (const k of Object.keys(node)) { const v = node[k]; if (v && typeof v === 'object') walk(v, depth + 1, skipProfile); }
}
async function annotate(req, res, next) {
  try {
    if (req.path.indexOf('/hq/') === 0 || req.path.indexOf('/app/') === 0) return next();
    await refresh();
    if (!cache.map.size) return next();
    const skipProfile = !cache.search && req.path.indexOf('/search') >= 0;
    const orig = res.json.bind(res);
    res.json = function (body) { try { walk(body, 0, skipProfile); } catch (e) { /* never break an answer */ } return orig(body); };
  } catch (e) { /* ignore */ }
  next();
}
router.use(annotate);

/* ---------- helpers ---------- */
function userOf(req) {
  try {
    const t = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    const d = jwt.verify(t, env.jwt.secret);
    return d && d.sub ? d.sub : null;
  } catch (e) { return null; }
}
async function tell(userId, type, title, body, data) {
  try { await require('../services/notifications').notify({ userId, type, title, body, targetType: 'shop', targetId: '', data: data || {} }); return; } catch (e) { /* fall back */ }
  try { await require('../services/fcm').sendToUser(userId, { title, body }, { type, target_type: 'shop', target_id: '' }); } catch (e) { /* best effort */ }
}
async function squadVerify(ref) {
  const squad = require('../providers/squad');
  const c = await squad.getSquadCreds();
  const base = String(c.secretKey || '').indexOf('sandbox_') === 0 ? 'https://sandbox-api-d.squadco.com' : 'https://api-d.squadco.com';
  const resp = await fetch(base + '/transaction/verify/' + encodeURIComponent(ref), { headers: { Authorization: 'Bearer ' + c.secretKey, accept: 'application/json' } });
  const j = await resp.json().catch(() => ({}));
  const d = (j && j.data) || {};
  return { ok: String(d.transaction_status || '').toLowerCase() === 'success', amountRaw: Number(d.transaction_amount) };
}
async function addPlace(userId, place, source, ms, amount, ref, reason) {
  const now = Date.now();
  const cur = await one('SELECT MAX(expires_at) AS e FROM glow_places WHERE user_id=$1 AND place=$2 AND revoked_at IS NULL AND expires_at > $3', [userId, place, iso(now)]);
  const base = cur && cur.e && cur.e !== FOREVER ? Math.max(now, new Date(cur.e).getTime()) : now;
  const exp = ms === null ? FOREVER : (cur && cur.e === FOREVER ? FOREVER : iso(base + ms));
  await run('INSERT INTO glow_places (id,user_id,place,source,expires_at,amount_ngn,reference,reason,created_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)',
    [uuidv4(), userId, place, source, exp, amount || null, ref || null, reason || null, iso(now)]);
}
async function setColor(userId, color) {
  await run('INSERT INTO glow_color (user_id,color,updated_at) VALUES($1,$2,$3) ON CONFLICT(user_id) DO UPDATE SET color=$2, updated_at=$3', [userId, color, iso(Date.now())]);
}
async function settle(ref) {
  const o = await one('SELECT * FROM glow_orders WHERE reference=$1', [ref]);
  if (!o) return { found: false };
  if (o.status === 'paid') return { found: true, status: 'paid', order: o };
  let v;
  try { v = await squadVerify(ref); } catch (e) { console.error('[GLOWSHOP verify]', e.message); return { found: true, status: 'pending', order: o }; }
  if (!v.ok) return { found: true, status: 'pending', order: o };
  if (v.amountRaw !== Number(o.amount_ngn) * 100) {
    console.error('[GLOWSHOP] amount mismatch', ref, v.amountRaw, Number(o.amount_ngn) * 100);
    await run("UPDATE glow_orders SET status='mismatch' WHERE reference=$1 AND status='pending'", [ref]);
    return { found: true, status: 'mismatch', order: o };
  }
  const w = await run("UPDATE glow_orders SET status='paid', paid_at=$1 WHERE reference=$2 AND status='pending'", [iso(Date.now()), ref]);
  if (w && w.rowsAffected) {
    const S = await settings();
    const ms = Math.max(1, num(S.days_per_purchase, 30)) * DAY;
    const places = String(o.places || '').split(',').filter(Boolean);
    await setColor(o.user_id, o.color || '#1DA1FF');
    const each = Math.round(Number(o.amount_ngn) / Math.max(1, places.length));
    for (const p of places) await addPlace(o.user_id, p, 'paid', ms, each, ref, null);
    bust();
    await tell(o.user_id, 'SHOP_GLOW_PAID', 'Your glow is on', 'Payment received. Your profile glow is active on ' + places.map((p) => LABEL[p]).join(', ') + '.', { places });
  }
  return { found: true, status: 'paid', order: o };
}

/* ---------- app routes ---------- */
router.get('/shop/glow/config', async (req, res) => {
  try {
    const S = await settings();
    const d = discount(S);
    res.json({ success: true, on: S.gs_on === '1', prices: prices(S), discount: d, colors_mode: S.colors_mode, colors: colorList(S), days: num(S.days_per_purchase, 30) });
  } catch (e) { fail(res, 500, 'SERVER', 'Something went wrong.'); }
});

router.get('/shop/glow/my', async (req, res) => {
  try {
    const uid = userOf(req); if (!uid) return fail(res, 401, 'UNAUTHORIZED', 'Please log in again.');
    const S = await settings();
    const now = Date.now();
    const list = await rows('SELECT place, source, MAX(expires_at) AS exp FROM glow_places WHERE user_id=$1 AND revoked_at IS NULL GROUP BY place, source', [uid]);
    const byPlace = {};
    list.forEach((x) => { const e = new Date(x.exp).getTime(); if (!byPlace[x.place] || e > byPlace[x.place].e) byPlace[x.place] = { e, source: x.source, exp: x.exp }; });
    const items = Object.keys(byPlace).map((p) => {
      const b = byPlace[p]; const forever = b.exp === FOREVER;
      return { place: p, label: LABEL[p], source: b.source, forever, active: b.e > now, expires_at: forever ? null : b.exp, days_left: forever ? null : Math.max(0, Math.ceil((b.e - now) / DAY)) };
    });
    const c = await one('SELECT color FROM glow_color WHERE user_id=$1', [uid]);
    const last = await one("SELECT amount_ngn, paid_at FROM glow_orders WHERE user_id=$1 AND status='paid' ORDER BY paid_at DESC LIMIT 1", [uid]);
    const held = items.map((i) => i.place);
    const q = held.length ? quote(S, held) : null;
    res.json({ success: true, color: c ? c.color : null, items, last_paid_ngn: last ? Number(last.amount_ngn) : null, last_paid_at: last ? last.paid_at : null, renew_price_ngn: q && !q.error ? q.total : null });
  } catch (e) { console.error('[GLOWSHOP] my:', e.message); fail(res, 500, 'SERVER', 'Something went wrong.'); }
});

router.post('/shop/glow/checkout', async (req, res) => {
  try {
    const uid = userOf(req); if (!uid) return fail(res, 401, 'UNAUTHORIZED', 'Please log in again.');
    const S = await settings();
    if (S.gs_on !== '1') return fail(res, 403, 'OFF', 'The glow shop is closed right now.');
    const b = req.body || {};
    const color = checkColor(S, b.color);
    if (!color) return fail(res, 400, 'BAD_COLOR', 'Please choose a colour.');
    const q = quote(S, Array.isArray(b.places) ? b.places.map(String) : []);
    if (q.error) return fail(res, 400, 'BAD_PLACES', q.error);
    const u = await one('SELECT email FROM users WHERE id=$1', [uid]);
    if (!u) return fail(res, 404, 'NOT_FOUND', 'Account not found.');
    const ref = REF + uuidv4();
    await run('INSERT INTO glow_orders (id,user_id,reference,color,places,amount_ngn,status,created_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8)', [uuidv4(), uid, ref, color, q.places.join(','), q.total, 'pending', iso(Date.now())]);
    let url = null;
    try { url = await require('../providers/squad').initTransaction({ email: u.email, amountKobo: q.total * 100, reference: ref, callbackUrl: 'connecto://payment-return?ref=' + ref }); } catch (e) { console.error('[GLOWSHOP squad]', e.message); }
    if (!url) return fail(res, 502, 'PAY_FAILED', 'Could not open the payment page. Please try again.');
    res.json({ success: true, checkout_url: url, reference: ref, amount_ngn: q.total });
  } catch (e) { console.error('[GLOWSHOP] checkout:', e.message); fail(res, 500, 'SERVER', 'Something went wrong.'); }
});

router.get('/shop/glow/order/:ref', async (req, res) => {
  try {
    const uid = userOf(req); if (!uid) return fail(res, 401, 'UNAUTHORIZED', 'Please log in again.');
    const o = await one('SELECT user_id FROM glow_orders WHERE reference=$1', [req.params.ref]);
    if (!o || o.user_id !== uid) return fail(res, 404, 'NOT_FOUND', 'Order not found.');
    const r = await settle(req.params.ref);
    res.json({ success: true, status: r.status });
  } catch (e) { fail(res, 500, 'SERVER', 'Something went wrong.'); }
});

router.post('/shop/glow/report', async (req, res) => {
  try {
    const uid = userOf(req); if (!uid) return fail(res, 401, 'UNAUTHORIZED', 'Please log in again.');
    const b = req.body || {};
    await ensure();
    await run('INSERT INTO glow_reports (id,user_id,reason,message,created_at) VALUES($1,$2,$3,$4,$5)', [uuidv4(), uid, str(b.reason, 80), str(b.message, 600), iso(Date.now())]);
    res.json({ success: true });
  } catch (e) { fail(res, 500, 'SERVER', 'Something went wrong.'); }
});

/* payment webhook: only our own references, everything else goes on to the other handlers */
router.post('/payments/webhook', async (req, res, next) => {
  try {
    const b = req.body || {};
    const ref = String(b.transaction_ref || b.reference || (b.Body && b.Body.transaction_ref) || '');
    if (ref.indexOf(REF) !== 0) return next();
    try { await settle(ref); } catch (e) { console.error('[GLOWSHOP webhook]', e.message); }
    return res.status(200).json({ success: true });
  } catch (e) { return res.status(200).json({ success: true }); }
});

/* ---------- dashboard ---------- */
const DUR = { '1h': 3600000, '1d': DAY, '2d': 2 * DAY, '1w': 7 * DAY, '1m': 30 * DAY, '5m': 150 * DAY, '1y': 365 * DAY, forever: null };
const admin = {
  async get() {
    const S = await settings();
    const now = iso(Date.now());
    const users = await rows('SELECT p.user_id, u.username, u.email, u.first_name, u.surname, c.color FROM glow_places p LEFT JOIN users u ON u.id=p.user_id LEFT JOIN glow_color c ON c.user_id=p.user_id WHERE p.revoked_at IS NULL AND p.expires_at > $1 GROUP BY p.user_id, u.username, u.email, u.first_name, u.surname, c.color ORDER BY MAX(p.created_at) DESC LIMIT 300', [now]);
    const all = await rows('SELECT id, user_id, place, source, expires_at, amount_ngn, reason, created_at FROM glow_places WHERE revoked_at IS NULL AND expires_at > $1', [now]);
    const out = users.map((u) => {
      const mine = all.filter((x) => x.user_id === u.user_id);
      const per = {};
      mine.forEach((x) => { const e = new Date(x.expires_at).getTime(); if (!per[x.place] || e > per[x.place].e) per[x.place] = { e, source: x.source, exp: x.expires_at, reason: x.reason }; });
      const places = Object.keys(per).map((p) => ({ place: p, source: per[p].source, forever: per[p].exp === FOREVER, days_left: per[p].exp === FOREVER ? null : Math.max(0, Math.ceil((per[p].e - Date.now()) / DAY)), reason: per[p].reason || '' }));
      const kind = places.every((x) => x.source === 'free') ? 'free' : (places.every((x) => x.source === 'paid') ? 'paid' : 'mixed');
      return { user_id: u.user_id, username: u.username, email: u.email, name: ((u.first_name || '') + ' ' + (u.surname || '')).trim(), color: u.color, kind, places };
    });
    const paidRev = await one("SELECT COALESCE(SUM(amount_ngn),0) AS n, COUNT(*) AS c FROM glow_orders WHERE status='paid'");
    const reports = await rows('SELECT r.id, r.reason, r.message, r.created_at, u.username FROM glow_reports r LEFT JOIN users u ON u.id=r.user_id WHERE r.done=0 ORDER BY r.created_at DESC LIMIT 30');
    return { settings: S, prices: prices(S), users: out, revenue_ngn: Number(paidRev && paidRev.n || 0), orders_paid: Number(paidRev && paidRev.c || 0), reports };
  },
  async save(b) {
    await ensure();
    const set = {};
    ['price_profile', 'price_reels', 'price_comments', 'price_feed', 'price_all'].forEach((k) => {
      const n = Math.round(Number(b[k])); if (!(n >= 0 && n <= 1000000)) set.__err = 'Prices must be numbers.'; set[k] = String(n);
    });
    if (set.__err) return { error: set.__err };
    const pct = Math.round(Number(b.discount_pct || 0)); if (!(pct >= 0 && pct <= 90)) return { error: 'Discount must be from 0 to 90.' };
    set.discount_pct = String(pct); set.discount_label = str(b.discount_label, 60);
    set.discount_until = b.discount_until ? iso(new Date(b.discount_until).getTime()) : '';
    if (b.discount_until && isNaN(new Date(b.discount_until).getTime())) return { error: 'Discount end date is not valid.' };
    set.colors_mode = b.colors_mode === 'list' ? 'list' : 'picker';
    const cl = String(b.colors_list || '').split(/[\s,]+/).filter((c) => /^#[0-9A-Fa-f]{6}$/.test(c));
    if (set.colors_mode === 'list' && !cl.length) return { error: 'Add at least one colour like #1DA1FF.' };
    set.colors_list = cl.join(',');
    set.gs_on = b.gs_on ? '1' : '0'; set.search_glow = b.search_glow ? '1' : '0';
    const d = Math.round(Number(b.days_per_purchase || 30)); set.days_per_purchase = String(d >= 1 && d <= 366 ? d : 30);
    for (const k of Object.keys(set)) await run('INSERT INTO glow_settings (k,v) VALUES($1,$2) ON CONFLICT(k) DO UPDATE SET v=$2', [k, set[k]]);
    bust();
    return { ok: true };
  },
  async find(q) {
    q = str(q, 80).toLowerCase().replace(/[%_]/g, ''); if (!q) return [];
    const like = '%' + q + '%';
    return (await rows("SELECT id, username, email, first_name, surname FROM users WHERE lower(username) LIKE $1 OR lower(email) LIKE $1 OR lower(first_name||' '||surname) LIKE $1 ORDER BY username LIMIT 5", [like]))
      .map((u) => ({ id: u.id, username: u.username, email: u.email, name: ((u.first_name || '') + ' ' + (u.surname || '')).trim() }));
  },
  async grant(b) {
    const u = await one('SELECT id, username FROM users WHERE id=$1', [str(b.user_id, 80)]);
    if (!u) return { error: 'Pick a person from the list.' };
    if (!(b.duration in DUR)) return { error: 'Choose how long.' };
    const places = b.places === 'all' || !Array.isArray(b.places) ? PLACES : PLACES.filter((p) => b.places.indexOf(p) >= 0);
    if (!places.length) return { error: 'Choose at least one place.' };
    const reason = str(b.reason, 200); if (!reason) return { error: 'Write a reason. The person sees it.' };
    const S = await settings();
    const cur = await one('SELECT color FROM glow_color WHERE user_id=$1', [u.id]);
    const col = checkColor({ colors_mode: 'picker' }, b.color) || (cur && cur.color) || (colorList(S)[0] || '#1DA1FF');
    await setColor(u.id, col);
    for (const p of places) await addPlace(u.id, p, 'free', DUR[b.duration], null, null, reason);
    bust();
    await tell(u.id, 'SHOP_GLOW_FREE', 'You got a free profile glow', reason + ' (' + places.map((p) => LABEL[p]).join(', ') + ')', { places });
    return { ok: true, username: u.username };
  },
  async revoke(userId, reason) {
    const now = iso(Date.now());
    await run("UPDATE glow_places SET revoked_at=$1 WHERE user_id=$2 AND source='free' AND revoked_at IS NULL", [now, String(userId || '')]);
    bust();
    await tell(String(userId || ''), 'SHOP_GLOW_REMOVED', 'Your free glow ended', str(reason, 200) || 'Your free profile glow was removed.', {});
    return { ok: true };
  },
  async reportDone(id) { await run('UPDATE glow_reports SET done=1 WHERE id=$1', [String(id || '')]); return { ok: true }; }
};

router.get('/app/glowshop-ui.js', (req, res) => {
  try {
    res.set('Content-Type', 'application/javascript; charset=utf-8');
    res.set('Cache-Control', 'no-store');
    res.send(require('fs').readFileSync(require('path').join(__dirname, 'glowshop-ui.client.js'), 'utf8'));
  } catch (e) { res.status(404).send('// not found'); }
});

module.exports = { router, admin };
