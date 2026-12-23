/**
 * socialrules.js -- Connecto post rules (runs in front of the old post and comment routes)
 *
 *  - [666] and [xxx] are replaced in posts and comments
 *  - @highlight in a post tells all followers AND friends (limit per day is a dashboard setting)
 *  - @Look_Up@Connecto sends the post or comment to the dashboard "Look Up" list
 *  - hashtag rules from the dashboard: who may use a tag, boost chance, spam when too many # and @
 *  - tag / collaborate: people tagged in a post get a notification when the post is live
 *  - GET /mentions/people : friends and followers list (online dot only for connected people)
 *  - GET /hashtags/check  : tells the app which tags the person may not use
 * Nothing here edits the old routes. If anything fails here, the post goes through as before.
 */
const express = require('express');
const jwt = require('jsonwebtoken');
const { v4: uuidv4 } = require('uuid');
const env = require('../config/env');
const { query, run } = require('../db');

const router = express.Router();

const DEFAULTS = {
  max_tags: '10',            // most people one post can tag
  spam_limit: '5',           // more than this many # and @ in one post = spam
  spam_factor: '80',         // reach left (percent) for spam posts
  spam_heavy_at: '10',       // this many # and @ or more = heavy spam
  spam_factor_heavy: '70',
  highlight_per_day: '2',    // @highlight notifications one person can send per day
  highlight_on: '1'
};

let ready = null;
function ensure() {
  if (!ready) {
    ready = (async () => {
      await run('CREATE TABLE IF NOT EXISTS social_settings (k TEXT PRIMARY KEY, v TEXT)');
      await run('CREATE TABLE IF NOT EXISTS hashtag_rules (tag TEXT PRIMARY KEY, boost_pct INTEGER NOT NULL DEFAULT 0, boost_stage INTEGER NOT NULL DEFAULT 2, boost_hours INTEGER NOT NULL DEFAULT 24, verified_only INTEGER NOT NULL DEFAULT 0, creators_only INTEGER NOT NULL DEFAULT 0, countries TEXT NOT NULL DEFAULT \'\', min_followers INTEGER NOT NULL DEFAULT 0, max_followers INTEGER NOT NULL DEFAULT 0, active INTEGER NOT NULL DEFAULT 1, uses INTEGER NOT NULL DEFAULT 0, created_at TEXT)');
      await run('CREATE TABLE IF NOT EXISTS lookup_flags (id TEXT PRIMARY KEY, kind TEXT, ref_id TEXT, post_id TEXT, user_id TEXT, text TEXT, status TEXT NOT NULL DEFAULT \'new\', created_at TEXT)');
      await run('CREATE TABLE IF NOT EXISTS post_tags (post_id TEXT NOT NULL, user_id TEXT NOT NULL, by_user TEXT, notified INTEGER NOT NULL DEFAULT 0, created_at TEXT, PRIMARY KEY (post_id, user_id))');
      await run('CREATE TABLE IF NOT EXISTS post_spam (post_id TEXT PRIMARY KEY, marks INTEGER, factor INTEGER, created_at TEXT)');
      try { await run('CREATE TABLE IF NOT EXISTS post_highlights (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, post_id TEXT, day TEXT NOT NULL, followers_notified INTEGER DEFAULT 0, created_at TEXT DEFAULT CURRENT_TIMESTAMP)'); } catch (_) { }
    })().catch((e) => { ready = null; throw e; });
  }
  return ready;
}

let cache = { at: 0, v: null };
async function settings() {
  if (cache.v && Date.now() - cache.at < 8000) return cache.v;
  await ensure();
  const out = Object.assign({}, DEFAULTS);
  (await query('SELECT k, v FROM social_settings')).rows.forEach((x) => { if (x.k in DEFAULTS) out[x.k] = String(x.v); });
  cache = { at: Date.now(), v: out };
  return out;
}
const num = (v, d) => { const n = Number(v); return isFinite(n) ? n : d; };

function userId(req) {
  const h = String(req.headers.authorization || '');
  if (!h.startsWith('Bearer ')) return null;
  try { return String(jwt.verify(h.slice(7), env.jwt.secret).sub); } catch (_) { return null; }
}
function needUser(req, res, next) {
  const id = userId(req);
  if (!id) return res.status(401).json({ success: false, error: 'AUTH_REQUIRED' });
  req.uid = id; next();
}

/* ------------------------------ text rules ------------------------------ */
const NAME_666 = 'HENRY Okwuabudike';
const NAME_XXX = 'Connecto';
function fixText(t) {
  return String(t).replace(/\[666\]/g, NAME_666).replace(/\[xxx\]/gi, NAME_XXX);
}
const LOOKUP_RE = /@look_up@connecto/i;
const TAG_RE = /#([\p{L}\p{N}_]{1,40})/gu;
const AT_RE = /@([\p{L}\p{N}_]{1,40})/gu;
function tagsOf(t) { const o = []; let m; TAG_RE.lastIndex = 0; while ((m = TAG_RE.exec(t))) o.push(m[1].toLowerCase()); return Array.from(new Set(o)); }
function marksOf(t) { return (String(t).match(TAG_RE) || []).length + (String(t).match(AT_RE) || []).length; }

async function followersCount(uid) {
  try { return Number((await query('SELECT COUNT(*) AS c FROM follows WHERE following_id=$1', [uid])).rows[0].c || 0); } catch (_) { return 0; }
}
async function eligibility(uid, rule) {
  if (!rule || !Number(rule.active)) return { ok: true };
  const u = (await query('SELECT is_verified, country FROM users WHERE id=$1 LIMIT 1', [uid])).rows[0] || {};
  if (Number(rule.verified_only) && !Number(u.is_verified)) return { ok: false };
  const list = String(rule.countries || '').split(',').map((x) => x.trim().toLowerCase()).filter(Boolean);
  if (list.length && list.indexOf(String(u.country || '').trim().toLowerCase()) < 0) return { ok: false };
  if (Number(rule.creators_only)) {
    let c = false;
    try { c = (await query('SELECT 1 FROM stars_config WHERE user_id=$1 AND enabled=1 LIMIT 1', [uid])).rows.length > 0; } catch (_) { }
    if (!c) { try { c = (await query('SELECT 1 FROM ad_revenue_config WHERE user_id=$1 AND enabled=1 LIMIT 1', [uid])).rows.length > 0; } catch (_) { } }
    if (!c) return { ok: false };
  }
  const mn = Number(rule.min_followers || 0), mx = Number(rule.max_followers || 0);
  if (mn || mx) {
    const f = await followersCount(uid);
    if (f < mn || (mx && f > mx)) return { ok: false };
  }
  return { ok: true };
}
async function rulesFor(tags) {
  if (!tags.length) return [];
  const out = [];
  for (const t of tags.slice(0, 30)) {
    const r = (await query('SELECT * FROM hashtag_rules WHERE tag=$1 LIMIT 1', [t])).rows[0];
    if (r) out.push(r);
  }
  return out;
}

/* ------------------------------ fan-out helpers ------------------------------ */
async function nameOf(uid) {
  const r = (await query('SELECT first_name, surname, username FROM users WHERE id=$1 LIMIT 1', [uid])).rows[0] || {};
  return r.first_name || r.username || 'Someone';
}
async function highlightAll(uid, postId, S) {
  const day = new Date(Date.now() + 3600000).toISOString().slice(0, 10);
  const rowId = uuidv4();
  await run('INSERT INTO post_highlights (id, user_id, post_id, day) VALUES ($1,$2,$3,$4)', [rowId, uid, postId, day]);
  const limit = Math.max(num(S.highlight_per_day, 2), 0);
  const first = await query('SELECT id FROM post_highlights WHERE user_id=$1 AND day=$2 ORDER BY rowid ASC LIMIT ' + limit, [uid, day]);
  if (!first.rows.some((r) => r.id === rowId)) return 0;
  const ids = new Set();
  (await query('SELECT follower_id AS id FROM follows WHERE following_id=$1 LIMIT 20000', [uid])).rows.forEach((r) => ids.add(String(r.id)));
  try {
    (await query('SELECT user_a_id, user_b_id FROM friendships WHERE user_a_id=$1 OR user_b_id=$1 LIMIT 20000', [uid])).rows.forEach((r) => ids.add(String(r.user_a_id === uid ? r.user_b_id : r.user_a_id)));
  } catch (_) { }
  ids.delete(String(uid));
  const list = Array.from(ids);
  const name = await nameOf(uid);
  const { notify } = require('../services/notifications');
  let sent = 0;
  for (let i = 0; i < list.length; i += 10) {
    await Promise.all(list.slice(i, i + 10).map(async (fid) => {
      try { await notify({ userId: fid, actorId: uid, type: 'HIGHLIGHT', title: 'Highlighted post', body: name + ' highlighted a post for you to take a look at', targetType: 'post', targetId: postId }); sent++; } catch (_) { }
    }));
  }
  try { await run('UPDATE post_highlights SET followers_notified=$1 WHERE id=$2', [sent, rowId]); } catch (_) { }
  return sent;
}

async function afterPostCreated(uid, postId, text, tagged, hadLookup, S) {
  try {
    if (/@highlight\b/i.test(text) && S.highlight_on === '1') await highlightAll(uid, postId, S);
  } catch (e) { console.error('[SOCIAL highlight]', e.message); }
  try {
    if (hadLookup) await run('INSERT INTO lookup_flags (id, kind, ref_id, post_id, user_id, text, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7)', [uuidv4(), 'post', postId, postId, uid, String(text).slice(0, 1000), new Date().toISOString()]);
  } catch (e) { console.error('[SOCIAL lookup]', e.message); }
  let factor = 100;
  try {
    const marks = marksOf(text);
    if (marks > num(S.spam_limit, 5)) {
      factor = marks >= num(S.spam_heavy_at, 10) ? num(S.spam_factor_heavy, 70) : num(S.spam_factor, 80);
      await run('INSERT OR REPLACE INTO post_spam (post_id, marks, factor, created_at) VALUES ($1,$2,$3,$4)', [postId, marks, factor, new Date().toISOString()]);
    }
  } catch (e) { console.error('[SOCIAL spam]', e.message); }
  try {
    const rules = (await rulesFor(tagsOf(text))).filter((r) => Number(r.active));
    for (const r of rules) { try { await run('UPDATE hashtag_rules SET uses = uses + 1 WHERE tag=$1', [r.tag]); } catch (_) { } }
    const best = rules.filter((r) => Number(r.boost_pct) > 0).sort((a, b) => Number(b.boost_pct) - Number(a.boost_pct))[0];
    if (best && Math.random() * 100 < Number(best.boost_pct) * factor / 100) {
      const until = new Date(Date.now() + Math.max(num(best.boost_hours, 24), 1) * 3600000).toISOString();
      await run("INSERT INTO post_admin_flags (post_id, mode, stage, until, by_admin) VALUES ($1,'boost',$2,$3,$4) ON CONFLICT(post_id) DO UPDATE SET mode='boost', stage=excluded.stage, until=excluded.until, by_admin=excluded.by_admin", [postId, Math.min(Math.max(num(best.boost_stage, 2), 1), 6), until, 'hashtag']);
      try { await run('INSERT OR IGNORE INTO post_stats (post_id) VALUES ($1)', [postId]); } catch (_) { }
    }
  } catch (e) { console.error('[SOCIAL boost]', e.message); }
  try {
    if (tagged.length) {
      const name = await nameOf(uid);
      const { notify } = require('../services/notifications');
      for (const t of tagged) {
        await run('INSERT OR IGNORE INTO post_tags (post_id, user_id, by_user, notified, created_at) VALUES ($1,$2,$3,1,$4)', [postId, t, uid, new Date().toISOString()]);
        try { await notify({ userId: t, actorId: uid, type: 'TAG_COLLAB', title: 'You were tagged', body: name + ' tagged you in this video', targetType: 'post', targetId: postId, data: { destination: 'feed' } }); } catch (e) { console.error('[SOCIAL tag notify]', e.message); }
      }
    }
  } catch (e) { console.error('[SOCIAL tags]', e.message); }
}

function hook(res, fn) {
  const original = res.json.bind(res);
  res.json = function (payload) {
    const out = original(payload);
    try {
      const ok = payload && payload.success !== false && res.statusCode < 400;
      if (ok) setImmediate(() => Promise.resolve(fn(payload)).catch((e) => console.error('[SOCIAL hook]', e.message)));
    } catch (_) { }
    return out;
  };
}

/* ------------------------------ POST /posts ------------------------------ */
router.post('/posts', async (req, res, next) => {
  try {
    const uid = userId(req);
    if (!uid || !req.body || typeof req.body.body !== 'string') return next();
    await ensure();
    const S = await settings();
    req.body.body = fixText(req.body.body);
    const text = req.body.body;

    const tags = tagsOf(text);
    if (tags.length) {
      const rules = await rulesFor(tags);
      for (const r of rules) {
        const e = await eligibility(uid, r);
        if (!e.ok) return res.status(403).json({ success: false, error: 'HASHTAG_NOT_ELIGIBLE', tag: r.tag, message: '#' + r.tag + ' is not eligible for your account' });
      }
    }

    let tagged = [];
    if (Array.isArray(req.body.tagged_user_ids)) {
      tagged = Array.from(new Set(req.body.tagged_user_ids.map(String))).filter((x) => x && x !== uid).slice(0, Math.max(num(S.max_tags, 10), 0));
    }
    const scheduled = !!req.body.scheduledTime;
    const hadLookup = LOOKUP_RE.test(text);
    if (scheduled) { tagged = []; }
    hook(res, (payload) => {
      const postId = payload && ((payload.post && payload.post.id) || payload.id || payload.postId);
      if (!postId) return;
      const isPrivate = req.body.visibility === 'private' || req.body.privacy === 'private';
      return afterPostCreated(uid, String(postId), text, isPrivate ? [] : tagged, hadLookup, scheduled || isPrivate ? Object.assign({}, S, { highlight_on: '0' }) : S);
    });
    return next();
  } catch (e) { console.error('[SOCIAL posts]', e.message); return next(); }
});

/* ------------------------------ POST /posts/:postId/comments ------------------------------ */
router.post('/posts/:postId/comments', async (req, res, next) => {
  try {
    const uid = userId(req);
    if (!uid || !req.body || typeof req.body.body !== 'string') return next();
    await ensure();
    req.body.body = fixText(req.body.body);
    const text = req.body.body;
    if (LOOKUP_RE.test(text)) {
      const postId = req.params.postId;
      hook(res, (payload) => {
        const c = (payload && (payload.comment || payload.data)) || payload || {};
        return run('INSERT INTO lookup_flags (id, kind, ref_id, post_id, user_id, text, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7)', [uuidv4(), 'comment', String(c.id || ''), postId, uid, text.slice(0, 1000), new Date().toISOString()]);
      });
    }
    return next();
  } catch (e) { return next(); }
});

/* ------------------------------ for the app ------------------------------ */
router.get('/hashtags/check', needUser, async (req, res) => {
  try {
    await ensure();
    const tags = String(req.query.tags || '').split(',').map((x) => x.trim().toLowerCase().replace(/^#/, '')).filter(Boolean).slice(0, 30);
    const blocked = [];
    for (const r of await rulesFor(tags)) { const e = await eligibility(req.uid, r); if (!e.ok) blocked.push(r.tag); }
    res.json({ success: true, blocked, message: 'not eligible for your account' });
  } catch (e) { res.json({ success: true, blocked: [] }); }
});

router.get('/social/limits', needUser, async (req, res) => {
  const S = await settings();
  res.json({ success: true, max_tags: num(S.max_tags, 10), spam_limit: num(S.spam_limit, 5) });
});

/** friends first, then followers, then (when searching) other people. Online dot only for friends and followers. */
router.get('/mentions/people', needUser, async (req, res) => {
  try {
    const me = req.uid;
    const q = String(req.query.q || '').trim().toLowerCase().replace(/^@/, '');
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 30, 1), 60);
    const offset = Math.max(parseInt(req.query.offset, 10) || 0, 0);
    const people = new Map();
    const add = (r, rel) => { if (!r || String(r.id) === me) return; const k = String(r.id); const old = people.get(k); if (old) { if (rel === 'friend') old.relation = 'friend'; return; } people.set(k, { id: k, first_name: r.first_name, surname: r.surname, username: r.username, profile_photo_media_id: r.profile_photo_media_id, is_verified: r.is_verified, relation: rel }); };
    const cols = 'u.id, u.first_name, u.surname, u.username, u.profile_photo_media_id, u.is_verified';
    try {
      (await query('SELECT ' + cols + ' FROM friendships f JOIN users u ON u.id = CASE WHEN f.user_a_id=$1 THEN f.user_b_id ELSE f.user_a_id END WHERE (f.user_a_id=$1 OR f.user_b_id=$1) AND u.account_status=\'active\' LIMIT 3000', [me])).rows.forEach((r) => add(r, 'friend'));
    } catch (_) { }
    try {
      (await query('SELECT ' + cols + ' FROM follows f JOIN users u ON u.id=f.follower_id WHERE f.following_id=$1 AND u.account_status=\'active\' LIMIT 3000', [me])).rows.forEach((r) => add(r, 'follower'));
      (await query('SELECT ' + cols + ' FROM follows f JOIN users u ON u.id=f.following_id WHERE f.follower_id=$1 AND u.account_status=\'active\' LIMIT 3000', [me])).rows.forEach((r) => add(r, 'following'));
    } catch (_) { }
    let list = Array.from(people.values());
    if (q) list = list.filter((p) => String(p.username || '').toLowerCase().indexOf(q) >= 0 || (String(p.first_name || '') + ' ' + String(p.surname || '')).toLowerCase().indexOf(q) >= 0);
    const rank = { friend: 0, follower: 1, following: 2 };
    list.sort((a, b) => rank[a.relation] - rank[b.relation] || String(a.first_name || '').localeCompare(String(b.first_name || '')));
    if (q && list.length < limit + offset) {
      try {
        const o = await query('SELECT id, first_name, surname, username, profile_photo_media_id, is_verified FROM users WHERE account_status=\'active\' AND deleted_at IS NULL AND (lower(username) LIKE $1 OR lower(first_name) LIKE $1) AND id<>$2 LIMIT 30', [q + '%', me]);
        o.rows.forEach((r) => { if (!people.has(String(r.id))) { list.push({ id: String(r.id), first_name: r.first_name, surname: r.surname, username: r.username, profile_photo_media_id: r.profile_photo_media_id, is_verified: r.is_verified, relation: 'other' }); } });
      } catch (_) { }
    }
    const page = list.slice(offset, offset + limit);
    let online = new Set();
    try {
      const since = new Date(Date.now() - 120000).toISOString().replace('T', ' ').slice(0, 19);
      const ids = page.filter((p) => p.relation !== 'other').map((p) => p.id);
      for (let i = 0; i < ids.length; i += 40) {
        const part = ids.slice(i, i + 40);
        const rows = await query('SELECT user_id FROM presence WHERE user_id IN (' + part.map((_, k) => '$' + (k + 1)).join(',') + ") AND state<>'off' AND last_ping >= $" + (part.length + 1), part.concat([since]));
        rows.rows.forEach((r) => online.add(String(r.user_id)));
      }
    } catch (_) { }
    res.json({ success: true, highlight_row: offset === 0 && !q, people: page.map((p) => Object.assign({}, p, { online: p.relation !== 'other' && online.has(p.id) })), has_more: list.length > offset + limit });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

router.get('/app/social-ui.js', (req, res) => {
  try {
    res.set('Content-Type', 'application/javascript; charset=utf-8');
    res.set('Cache-Control', 'no-cache');
    res.send(require('fs').readFileSync(require('path').join(__dirname, 'social-ui.client.js'), 'utf8'));
  } catch (e) { res.status(404).send('// not found'); }
});

/* ------------------------------ dashboard ------------------------------ */
const admin = {
  async overview() {
    await ensure();
    const S = await settings();
    const rules = (await query('SELECT * FROM hashtag_rules ORDER BY tag')).rows;
    return { settings: S, defaults: DEFAULTS, rules };
  },
  async saveSettings(b) {
    await ensure();
    for (const k of Object.keys(DEFAULTS)) {
      if (!(k in (b || {}))) continue;
      const n = Number(b[k]);
      if (!isFinite(n) || n < 0) return { error: 'Bad number for ' + k };
      if (/factor/.test(k) && n > 100) return { error: 'A percent cannot be above 100.' };
      await run('INSERT INTO social_settings (k, v) VALUES ($1,$2) ON CONFLICT(k) DO UPDATE SET v=excluded.v', [k, String(Math.floor(n))]);
    }
    cache.at = 0; return { ok: true };
  },
  async saveRule(b) {
    await ensure();
    const tag = String(b.tag || '').trim().toLowerCase().replace(/^#/, '').replace(/[^\p{L}\p{N}_]/gu, '');
    if (!tag) return { error: 'Type the hashtag name.' };
    const ni = (v, lo, hi) => Math.min(Math.max(Math.floor(Number(v) || 0), lo), hi);
    const bool = (v) => (v === '1' || v === 1 || v === true || v === 'true') ? 1 : 0;
    await run('INSERT INTO hashtag_rules (tag, boost_pct, boost_stage, boost_hours, verified_only, creators_only, countries, min_followers, max_followers, active, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT(tag) DO UPDATE SET boost_pct=excluded.boost_pct, boost_stage=excluded.boost_stage, boost_hours=excluded.boost_hours, verified_only=excluded.verified_only, creators_only=excluded.creators_only, countries=excluded.countries, min_followers=excluded.min_followers, max_followers=excluded.max_followers, active=excluded.active',
      [tag, ni(b.boost_pct, 0, 100), ni(b.boost_stage, 1, 6), ni(b.boost_hours, 1, 720), bool(b.verified_only), bool(b.creators_only), String(b.countries || '').split(',').map((x) => x.trim()).filter(Boolean).join(', ').slice(0, 400), ni(b.min_followers, 0, 1e9), ni(b.max_followers, 0, 1e9), b.active === undefined ? 1 : bool(b.active), new Date().toISOString()]);
    return { ok: true, tag };
  },
  async deleteRule(tag) { await ensure(); await run('DELETE FROM hashtag_rules WHERE tag=$1', [String(tag)]); return { ok: true }; },
  async lookups(status) {
    await ensure();
    const r = await query('SELECT l.*, u.username, u.first_name, u.surname FROM lookup_flags l LEFT JOIN users u ON u.id=l.user_id WHERE l.status=$1 ORDER BY l.created_at DESC LIMIT 200', [status === 'done' ? 'done' : 'new']);
    return { items: r.rows };
  },
  async lookupDone(id, done) { await ensure(); await run('UPDATE lookup_flags SET status=$1 WHERE id=$2', [done ? 'done' : 'new', id]); return { ok: true }; },
  async lookupDelete(id) { await ensure(); await run('DELETE FROM lookup_flags WHERE id=$1', [id]); return { ok: true }; }
};

module.exports = { router, admin };
