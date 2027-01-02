/**
 * commentsx.js  --  comment likes and reactions, replies, typing, paging, post reaction summary  [COMMENTSX]
 * Additive: the old comment routes keep working. New routes live under /cx.
 */
const express = require('express');
const jwt = require('jsonwebtoken');
const { v4: uuidv4 } = require('uuid');
const env = require('../config/env');
const { query, run } = require('../db');

const router = express.Router();
const TYPES = ['like', 'laugh', 'smile', 'love', 'sad', 'angry', 'dislike'];
const str = (v, n) => (v == null ? '' : String(v).trim().slice(0, n || 200));
const fail = (res, code, error, message) => res.status(code).json({ success: false, error, message: message || error });

let ready = null;
function ensure() {
  if (!ready) {
    ready = (async () => {
      await run('CREATE TABLE IF NOT EXISTS comment_reactions (comment_id TEXT NOT NULL, user_id TEXT NOT NULL, type TEXT NOT NULL, created_at TEXT, PRIMARY KEY (comment_id, user_id))');
      await run('CREATE INDEX IF NOT EXISTS idx_comment_reactions_c ON comment_reactions(comment_id)');
    })().catch((e) => { ready = null; throw e; });
  }
  return ready;
}
async function rows(sql, p) { await ensure(); return (await query(sql, p || [])).rows || []; }
async function one(sql, p) { return (await rows(sql, p))[0] || null; }
function userOf(req) {
  try {
    const t = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    const d = jwt.verify(t, env.jwt.secret);
    return d && d.sub ? d.sub : null;
  } catch (e) { return null; }
}
const ph = (n, from) => Array.from({ length: n }, (_, i) => '$' + (i + (from || 1))).join(',');
const on = (v) => !(v === 0 || v === '0' || v === false || v === 'false');

/* ---------- top reaction types on posts (first three different ones) ---------- */
const topCache = new Map();
async function topFor(ids) {
  const now = Date.now();
  const need = ids.filter((id) => { const c = topCache.get(id); return !c || now - c.t > 20000; });
  if (need.length) {
    const got = await rows('SELECT post_id, type, COUNT(*) AS c FROM reactions WHERE post_id IN (' + ph(need.length) + ') GROUP BY post_id, type', need);
    const by = {};
    got.forEach((r) => { (by[r.post_id] = by[r.post_id] || []).push({ type: String(r.type || 'like'), c: Number(r.c) }); });
    need.forEach((id) => {
      const list = (by[id] || []).sort((a, b) => b.c - a.c).slice(0, 3).map((x) => x.type);
      topCache.set(id, { t: now, top: list });
    });
    if (topCache.size > 5000) topCache.clear();
  }
  const out = {};
  ids.forEach((id) => { const c = topCache.get(id); out[id] = c ? c.top : []; });
  return out;
}
function collectPosts(node, depth, acc) {
  if (!node || typeof node !== 'object' || depth > 7) return;
  if (Array.isArray(node)) { node.forEach((x) => collectPosts(x, depth + 1, acc)); return; }
  if (typeof node.id === 'string' && 'reaction_count' in node && 'author_id' in node) acc.push(node);
  Object.keys(node).forEach((k) => { const v = node[k]; if (v && typeof v === 'object') collectPosts(v, depth + 1, acc); });
}
function annotate(req, res, next) {
  if (req.method !== 'GET' || req.path.indexOf('/hq/') === 0 || req.path.indexOf('/app/') === 0) return next();
  const orig = res.json.bind(res);
  res.json = function (body) {
    try {
      const posts = []; collectPosts(body, 0, posts);
      if (!posts.length) return orig(body);
      const ids = Array.from(new Set(posts.map((p) => p.id)));
      topFor(ids).then((m) => { posts.forEach((p) => { p.reaction_top = m[p.id] || []; }); orig(body); }).catch(() => orig(body));
      return res;
    } catch (e) { return orig(body); }
  };
  next();
}
router.use(annotate);

/* ---------- comments turned off by the creator, and reply notifications ---------- */
router.post('/posts/:postId/comments', async (req, res, next) => {
  try {
    const p = await one('SELECT comments_enabled FROM posts WHERE id=$1', [req.params.postId]);
    if (p && !on(p.comments_enabled)) return fail(res, 403, 'COMMENTS_OFF', 'Comments are turned off for this post.');
  } catch (e) { /* let the normal route decide */ }
  const uid = userOf(req);
  const parentId = req.body && req.body.parentId ? String(req.body.parentId) : null;
  if (uid && parentId) {
    const orig = res.json.bind(res);
    res.json = function (body) {
      try {
        if (body && body.success && body.comment && body.comment.id) {
          (async () => {
            const par = await one('SELECT author_id FROM comments WHERE id=$1', [parentId]);
            const post = await one('SELECT author_id FROM posts WHERE id=$1', [req.params.postId]);
            if (par && par.author_id && par.author_id !== uid && (!post || par.author_id !== post.author_id)) {
              const me = await one('SELECT first_name FROM users WHERE id=$1', [uid]);
              await require('../services/notifications').notify({
                userId: par.author_id, actorId: uid, type: 'COMMENT_REPLIED', title: 'New reply',
                body: (me && me.first_name ? me.first_name : 'Someone') + ' replied to your comment',
                targetType: 'post', targetId: req.params.postId
              });
            }
          })().catch((e) => console.error('[COMMENTSX] reply notify:', e.message));
        }
      } catch (e) { /* ignore */ }
      return orig(body);
    };
  }
  next();
});

/* ---------- paged comments ---------- */
const COLS = 'c.id, c.body, c.author_id, c.parent_comment_id, c.created_at, u.first_name, u.surname, u.username, u.profile_photo_media_id, CAST(u.is_verified AS INTEGER) AS author_verified, pu.username AS reply_to_username';
const FROM = 'FROM comments c JOIN users u ON u.id = c.author_id LEFT JOIN comments pc ON pc.id = c.parent_comment_id LEFT JOIN users pu ON pu.id = pc.author_id';
const shared = new Map(); // key -> { t, data }

async function buildPage(postId, parentId, offset, limit) {
  const key = postId + '|' + (parentId || '') + '|' + offset + '|' + limit;
  const hit = shared.get(key);
  if (hit && Date.now() - hit.t < 8000) return hit.data;
  let list;
  if (parentId) {
    list = await rows('SELECT ' + COLS + ' ' + FROM + ' WHERE c.parent_comment_id=$1 AND c.deleted_at IS NULL ORDER BY c.created_at ASC LIMIT ' + (limit + 1) + ' OFFSET ' + offset, [parentId]);
  } else {
    list = await rows('SELECT ' + COLS + ' ' + FROM + ' WHERE c.post_id=$1 AND c.parent_comment_id IS NULL AND c.deleted_at IS NULL ORDER BY c.created_at DESC LIMIT ' + (limit + 1) + ' OFFSET ' + offset, [postId]);
  }
  const more = list.length > limit;
  if (more) list = list.slice(0, limit);
  let replies = [];
  if (!parentId && list.length) {
    const ids = list.map((c) => c.id);
    replies = await rows('SELECT ' + COLS + ', c.parent_comment_id AS pid ' + FROM + ' WHERE c.parent_comment_id IN (' + ph(ids.length) + ') AND c.deleted_at IS NULL ORDER BY c.created_at ASC', ids);
  }
  const all = list.concat(replies);
  const counts = {};
  if (all.length) {
    const ids = all.map((c) => c.id);
    const rc = await rows('SELECT comment_id, type, COUNT(*) AS n FROM comment_reactions WHERE comment_id IN (' + ph(ids.length) + ') GROUP BY comment_id, type', ids);
    rc.forEach((r) => { const o = (counts[r.comment_id] = counts[r.comment_id] || {}); o[r.type] = Number(r.n); });
  }
  const replyCount = {};
  if (!parentId && list.length) {
    const ids = list.map((c) => c.id);
    const rr = await rows('SELECT parent_comment_id AS p, COUNT(*) AS n FROM comments WHERE parent_comment_id IN (' + ph(ids.length) + ') AND deleted_at IS NULL GROUP BY parent_comment_id', ids);
    rr.forEach((r) => { replyCount[r.p] = Number(r.n); });
  }
  const shape = (c) => {
    const cn = counts[c.id] || {};
    const types = Object.keys(cn).filter((t) => t !== 'dislike').sort((a, b) => cn[b] - cn[a]);
    const total = types.reduce((a, t) => a + cn[t], 0);
    return Object.assign({}, c, { pid: undefined, reaction_count: total, reaction_top: types.slice(0, 3), reply_count: replyCount[c.id] || 0 });
  };
  const top = list.map(shape);
  const rep = replies.map(shape);
  top.forEach((t) => { t.replies = rep.filter((r) => r.parent_comment_id === t.id).slice(0, 2); });
  const data = { comments: top, has_more: more, all_ids: all.map((c) => c.id) };
  shared.set(key, { t: Date.now(), data });
  if (shared.size > 800) shared.clear();
  return data;
}

async function withViewer(uid, data) {
  const ids = data.all_ids || [];
  let mine = {};
  if (uid && ids.length) {
    const r = await rows('SELECT comment_id, type FROM comment_reactions WHERE user_id=$1 AND comment_id IN (' + ph(ids.length, 2) + ')', [uid].concat(ids));
    r.forEach((x) => { mine[x.comment_id] = x.type; });
  }
  const copy = JSON.parse(JSON.stringify(data.comments));
  copy.forEach((c) => { c.viewer_reaction = mine[c.id] || null; (c.replies || []).forEach((r) => { r.viewer_reaction = mine[r.id] || null; }); });
  return copy;
}

router.get('/cx/posts/:id/comments', async (req, res) => {
  try {
    const uid = userOf(req); if (!uid) return fail(res, 401, 'UNAUTHORIZED', 'Please log in again.');
    const offset = Math.max(0, parseInt(req.query.offset, 10) || 0);
    const limit = Math.min(30, Math.max(1, parseInt(req.query.limit, 10) || 10));
    const p = await one('SELECT comments_enabled FROM posts WHERE id=$1', [req.params.id]);
    if (p && !on(p.comments_enabled)) return res.json({ success: true, disabled: true, comments: [], has_more: false, total: 0 });
    const data = await buildPage(req.params.id, null, offset, limit);
    const comments = await withViewer(uid, data);
    let total = null;
    if (offset === 0) { const t = await one('SELECT COUNT(*) AS n FROM comments WHERE post_id=$1 AND deleted_at IS NULL', [req.params.id]); total = t ? Number(t.n) : null; }
    res.set('Cache-Control', 'private, max-age=5');
    res.json({ success: true, disabled: false, comments, has_more: data.has_more, total });
  } catch (e) { console.error('[COMMENTSX] page:', e.message); fail(res, 500, 'SERVER', 'Could not load comments.'); }
});

router.get('/cx/comments/:id/replies', async (req, res) => {
  try {
    const uid = userOf(req); if (!uid) return fail(res, 401, 'UNAUTHORIZED', 'Please log in again.');
    const offset = Math.max(0, parseInt(req.query.offset, 10) || 0);
    const limit = Math.min(30, Math.max(1, parseInt(req.query.limit, 10) || 10));
    const par = await one('SELECT post_id FROM comments WHERE id=$1', [req.params.id]);
    if (!par) return fail(res, 404, 'NOT_FOUND', 'Comment not found.');
    const data = await buildPage(par.post_id, req.params.id, offset, limit);
    const comments = await withViewer(uid, data);
    res.json({ success: true, comments, has_more: data.has_more });
  } catch (e) { console.error('[COMMENTSX] replies:', e.message); fail(res, 500, 'SERVER', 'Could not load replies.'); }
});

/* ---------- reactions on comments ---------- */
router.post('/cx/comments/:id/react', async (req, res) => {
  try {
    const uid = userOf(req); if (!uid) return fail(res, 401, 'UNAUTHORIZED', 'Please log in again.');
    const type = str(req.body && req.body.type, 12);
    if (TYPES.indexOf(type) < 0) return fail(res, 400, 'BAD_TYPE', 'Unknown reaction.');
    const c = await one('SELECT id, author_id, post_id FROM comments WHERE id=$1', [req.params.id]);
    if (!c) return fail(res, 404, 'NOT_FOUND', 'Comment not found.');
    const had = await one('SELECT type FROM comment_reactions WHERE comment_id=$1 AND user_id=$2', [c.id, uid]);
    await run('DELETE FROM comment_reactions WHERE comment_id=$1 AND user_id=$2', [c.id, uid]);
    await run('INSERT INTO comment_reactions (comment_id, user_id, type, created_at) VALUES ($1,$2,$3,$4)', [c.id, uid, type, new Date().toISOString()]);
    for (const k of Array.from(shared.keys())) if (k.indexOf(c.post_id + '|') === 0 || k.indexOf('|' + c.id + '|') > 0) shared.delete(k);
    if (!had && type !== 'dislike' && c.author_id && c.author_id !== uid) {
      try {
        const me = await one('SELECT first_name FROM users WHERE id=$1', [uid]);
        await require('../services/notifications').notify({
          userId: c.author_id, actorId: uid, type: 'COMMENT_REACTED', title: 'New reaction',
          body: (me && me.first_name ? me.first_name : 'Someone') + ' reacted to your comment', targetType: 'post', targetId: c.post_id
        });
      } catch (e) { console.error('[COMMENTSX] notify:', e.message); }
    }
    res.json({ success: true, type });
  } catch (e) { console.error('[COMMENTSX] react:', e.message); fail(res, 500, 'SERVER', 'Something went wrong.'); }
});

const unreact = async (req, res) => {
  try {
    const uid = userOf(req); if (!uid) return fail(res, 401, 'UNAUTHORIZED', 'Please log in again.');
    const c = await one('SELECT post_id FROM comments WHERE id=$1', [req.params.id]);
    await run('DELETE FROM comment_reactions WHERE comment_id=$1 AND user_id=$2', [req.params.id, uid]);
    if (c) for (const k of Array.from(shared.keys())) if (k.indexOf(c.post_id + '|') === 0 || k.indexOf('|' + req.params.id + '|') > 0) shared.delete(k);
    res.json({ success: true });
  } catch (e) { fail(res, 500, 'SERVER', 'Something went wrong.'); }
};
router.delete('/cx/comments/:id/react', unreact);
router.post('/cx/comments/:id/unreact', unreact);

/* ---------- "N people are typing" ---------- */
const typing = new Map(); // postId -> Map(userId -> ts)
router.post('/cx/posts/:id/typing', (req, res) => {
  const uid = userOf(req); if (!uid) return fail(res, 401, 'UNAUTHORIZED', 'Please log in again.');
  let m = typing.get(req.params.id); if (!m) { m = new Map(); typing.set(req.params.id, m); }
  m.set(uid, Date.now());
  if (typing.size > 3000) typing.clear();
  res.json({ success: true });
});
router.get('/cx/posts/:id/typing', (req, res) => {
  const uid = userOf(req); if (!uid) return fail(res, 401, 'UNAUTHORIZED', 'Please log in again.');
  const m = typing.get(req.params.id); let n = 0;
  if (m) { const now = Date.now(); for (const [k, t] of Array.from(m.entries())) { if (now - t > 6000) m.delete(k); else if (k !== uid) n++; } }
  res.json({ success: true, count: n });
});

module.exports = { router };
