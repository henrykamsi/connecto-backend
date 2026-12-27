/**
 * social3.js  --  sharing, unread counts, save counter, fake likes  [SOCIAL3]
 *
 *  1) Share as message : POST /posts/:id/share-message  {user_ids:[...]}   -> a chat message with a post preview card + notification
 *  2) Share to friends : POST /posts/:id/share-friends                     -> notification to every friend + one place in their feed
 *                        (normal position, NOT boosted, shown once)
 *  3) Unread           : GET  /chat/unread-summary   and  unread_count on the chat list
 *  4) Save counter     : save_count on every post the app receives
 *  5) Following list   : GET  /social/following-ids  (the app can fill every Follow button from this at start)
 *  6) Fake likes       : dashboard adds likes that show in the post counter and in the profile total
 *
 * Mounted BEFORE social2 so that it runs last on the way out.
 */
const express = require('express');
const jwt = require('jsonwebtoken');
const { v4: uuidv4 } = require('uuid');
const env = require('../config/env');
const { query, run } = require('../db');
let realtime = null;
try { realtime = require('../websocket/realtime'); } catch (_) { }

const router = express.Router();

function softUserId(req) {
  const h = req.headers.authorization || '';
  if (!h.startsWith('Bearer ')) return null;
  try { return String(jwt.verify(h.slice(7), env.jwt.secret).sub); } catch (_) { return null; }
}
function auth(req, res, next) {
  const id = softUserId(req);
  if (!id) return res.status(401).json({ success: false, error: 'AUTH_REQUIRED' });
  req.userId = id; next();
}
function wrap(fn) { return (req, res, next) => Promise.resolve(fn(req, res, next)).catch((e) => { console.error('[SOCIAL3]', req.path, e && e.message); if (!res.headersSent) res.status(500).json({ success: false, error: 'SERVER_ERROR', message: 'Something went wrong.' }); }); }
function marks(n, from) { return Array.from({ length: n }, (_, i) => '$' + (i + from)).join(','); }
async function rows(sql, p) { try { return (await query(sql, p || [])).rows || []; } catch (e) { return []; } }
const nameOf = (u) => ((u.first_name || '') + ' ' + (u.surname || '')).trim() || u.username || 'Someone';

let ready = null;
function ensure() {
  if (!ready) {
    ready = (async () => {
      await run('CREATE TABLE IF NOT EXISTS friend_shares (id TEXT PRIMARY KEY, post_id TEXT NOT NULL, sharer_id TEXT NOT NULL, friend_id TEXT NOT NULL, created_ms INTEGER NOT NULL, shown INTEGER NOT NULL DEFAULT 0)');
      await run('CREATE INDEX IF NOT EXISTS idx_fs_friend ON friend_shares(friend_id, shown)');
      await run('CREATE UNIQUE INDEX IF NOT EXISTS idx_fs_unique ON friend_shares(post_id, sharer_id, friend_id)');
      await run('CREATE TABLE IF NOT EXISTS post_fake_likes (post_id TEXT PRIMARY KEY, count INTEGER NOT NULL DEFAULT 0, updated_ms INTEGER NOT NULL DEFAULT 0)');
      try { await run('ALTER TABLE messages ADD COLUMN shared_post_id TEXT'); } catch (_) { }
    })().catch((e) => { ready = null; throw e; });
  }
  return ready;
}

async function notifyUser(userId, actorId, type, title, body, targetType, targetId, data) {
  try { await require('../services/notifications').notify({ userId, actorId, type, title, body, targetType, targetId, data: data || {} }); }
  catch (e) { try { await require('../services/fcm').sendToUser(userId, { title, body }, { type, target_type: targetType, target_id: targetId }); } catch (_) { } }
}

/* ---------------------------- post preview (for chat cards and notifications) ---------------------------- */
async function previewOf(postId) {
  const p = (await rows('SELECT p.id, p.text, p.author_id, p.deleted_at, u.first_name, u.surname, u.username FROM posts p JOIN users u ON u.id=p.author_id WHERE p.id=$1 LIMIT 1', [postId]))[0];
  if (!p || p.deleted_at) return null;
  const m = (await rows("SELECT type, storage_key FROM media WHERE post_id=$1 AND deleted_at IS NULL ORDER BY CASE WHEN type='video' THEN 0 ELSE 1 END LIMIT 1", [postId]))[0];
  let kind = 'text', thumb = null;
  if (m) {
    kind = String(m.type || '').toLowerCase().indexOf('video') >= 0 ? 'video' : 'image';
    if (kind === 'image' && m.storage_key) {
      try { thumb = String(m.storage_key).indexOf('http') === 0 ? m.storage_key : await require('../providers/b2').signedDownload(m.storage_key, 3600); } catch (_) { }
    }
  }
  return { id: p.id, kind, media_type: kind === 'text' ? null : kind, text: String(p.text || '').slice(0, 140), author_id: p.author_id, author_name: nameOf(p), username: p.username, thumb_url: thumb };
}

/* ---------------------------- 1) share as message ---------------------------- */
async function conversationWith(me, other) {
  const ex = (await rows('SELECT c.id FROM conversations c JOIN conversation_members a ON a.conversation_id=c.id JOIN conversation_members b ON b.conversation_id=c.id WHERE a.user_id=$1 AND b.user_id=$2 AND c.type=\'direct\' LIMIT 1', [me, other]))[0];
  if (ex) return ex.id;
  const id = uuidv4();
  await run("INSERT INTO conversations (id, type, created_by) VALUES ($1,'direct',$2)", [id, me]);
  await run('INSERT INTO conversation_members (id, conversation_id, user_id) VALUES ($1,$2,$3),($4,$2,$5)', [uuidv4(), id, me, uuidv4(), other]);
  return id;
}

router.post('/posts/:id/share-message', auth, wrap(async (req, res) => {
  await ensure();
  const me = req.userId, postId = String(req.params.id || '');
  const ids = Array.from(new Set((Array.isArray(req.body && req.body.user_ids) ? req.body.user_ids : (req.body && req.body.user_id ? [req.body.user_id] : [])).map(String))).filter((x) => x && x !== me).slice(0, 20);
  if (!ids.length) return res.status(400).json({ success: false, error: 'NO_RECIPIENT', message: 'Choose at least one friend.' });
  const prev = await previewOf(postId);
  if (!prev) return res.status(404).json({ success: false, error: 'POST_NOT_FOUND', message: 'This post is not available.' });
  const flag = (await rows('SELECT share_enabled FROM posts WHERE id=$1', [postId]))[0];
  if (flag && flag.share_enabled !== null && flag.share_enabled !== undefined && Number(flag.share_enabled) === 0) return res.status(403).json({ success: false, error: 'SHARE_OFF', message: 'Sharing is turned off for this post.' });
  const meRow = (await rows('SELECT first_name, surname, username FROM users WHERE id=$1', [me]))[0] || {};
  const note = String((req.body && req.body.text) || '').trim().slice(0, 500);
  const sent = [];
  for (const other of ids) {
    const exists = (await rows('SELECT id FROM users WHERE id=$1 LIMIT 1', [other]))[0];
    if (!exists) continue;
    const convId = await conversationWith(me, other);
    const mid = uuidv4(), nowIso = new Date().toISOString();
    await run("INSERT INTO messages (id, conversation_id, sender_id, body, message_type, media_url, sent_at, shared_post_id) VALUES ($1,$2,$3,$4,'post',NULL,$5,$6)", [mid, convId, me, note || 'Shared a post', nowIso, postId]);
    try { await run('UPDATE conversations SET updated_at=$1 WHERE id=$2', [nowIso, convId]); } catch (_) { }
    const message = { id: mid, conversation_id: convId, sender_id: me, body: note || 'Shared a post', message_type: 'post', sent_at: nowIso, shared_post: prev, username: meRow.username, first_name: meRow.first_name, surname: meRow.surname };
    let online = false;
    try { online = !!(realtime && realtime.isOnline(other)); if (online) realtime.sendToUser(other, { type: 'MESSAGE', conversationId: convId, message }); } catch (_) { }
    if (!(online && realtime && realtime.activeConversation && realtime.activeConversation(other) === convId)) {
      await notifyUser(other, me, 'MESSAGE', nameOf(meRow), 'Sent you a ' + (prev.kind === 'video' ? 'video' : prev.kind === 'image' ? 'photo' : 'post'), 'conversation', convId, { conversation_id: convId, post_id: postId, message_id: mid, sender_id: me });
    }
    sent.push({ user_id: other, conversation_id: convId, message_id: mid });
  }
  res.json({ success: true, sent });
}));

/* ---------------------------- 2) share to friends (feed + notification) ---------------------------- */
router.post('/posts/:id/share-friends', auth, wrap(async (req, res) => {
  await ensure();
  const me = req.userId, postId = String(req.params.id || '');
  const prev = await previewOf(postId);
  if (!prev) return res.status(404).json({ success: false, error: 'POST_NOT_FOUND', message: 'This post is not available.' });
  const flag = (await rows('SELECT share_enabled FROM posts WHERE id=$1', [postId]))[0];
  if (flag && flag.share_enabled !== null && flag.share_enabled !== undefined && Number(flag.share_enabled) === 0) return res.status(403).json({ success: false, error: 'SHARE_OFF', message: 'Sharing is turned off for this post.' });
  const meRow = (await rows('SELECT first_name, surname, username FROM users WHERE id=$1', [me]))[0] || {};
  const friends = (await rows('SELECT DISTINCT CASE WHEN user_a_id=$1 THEN user_b_id ELSE user_a_id END AS fid FROM friendships WHERE user_a_id=$1 OR user_b_id=$1 LIMIT 500', [me])).map((r) => String(r.fid));
  let n = 0;
  for (const f of friends) {
    const w = await run('INSERT INTO friend_shares (id, post_id, sharer_id, friend_id, created_ms) VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING', [uuidv4(), postId, me, f, Date.now()]).catch(() => null);
    if (!w || !w.rowsAffected) continue;
    n++;
    notifyUser(f, me, 'POST_SHARED_FEED', nameOf(meRow) + ' shared a ' + (prev.kind === 'video' ? 'reel' : 'post'), prev.text ? prev.text.slice(0, 80) : 'Tap to watch', 'post', postId, { post_id: postId, media_type: prev.media_type, open: prev.kind === 'video' ? 'reels' : 'feed', sharer_id: me });
  }
  res.json({ success: true, friends: n });
}));

/* ---------------------------- 3) unread ---------------------------- */
async function unreadByConversation(me, convIds) {
  const out = {};
  if (!convIds || !convIds.length) return out;
  const list = convIds.slice(0, 300);
  (await rows(`SELECT conversation_id AS cid, COUNT(*) AS c FROM messages WHERE conversation_id IN (${marks(list.length, 2)}) AND sender_id<>$1 AND read_at IS NULL AND deleted_at IS NULL GROUP BY conversation_id`, [me, ...list])).forEach((r) => { out[String(r.cid)] = Number(r.c || 0); });
  return out;
}
router.get('/chat/unread-summary', auth, wrap(async (req, res) => {
  const me = req.userId;
  const convs = (await rows('SELECT conversation_id AS cid FROM conversation_members WHERE user_id=$1', [me])).map((r) => String(r.cid));
  const by = await unreadByConversation(me, convs);
  const list = Object.keys(by).filter((k) => by[k] > 0).map((k) => ({ conversation_id: k, unread: by[k] }));
  res.json({ success: true, total: list.reduce((a, b) => a + b.unread, 0), conversations: list });
}));

/* ---------------------------- 5) following list ---------------------------- */
router.get('/social/following-ids', auth, wrap(async (req, res) => {
  const ids = (await rows('SELECT following_id AS id FROM follows WHERE follower_id=$1 LIMIT 5000', [req.userId])).map((r) => String(r.id));
  res.json({ success: true, ids });
}));

/* ---------------------------- decorate what the app receives ---------------------------- */
async function fakeCounts(ids) {
  const out = {};
  if (!ids.length) return out;
  (await rows(`SELECT post_id, count FROM post_fake_likes WHERE post_id IN (${marks(ids.length, 1)}) AND count>0`, ids)).forEach((r) => { out[String(r.post_id)] = Number(r.count || 0); });
  return out;
}
async function savedCounts(ids) {
  const out = {};
  if (!ids.length) return out;
  (await rows(`SELECT post_id, COUNT(*) AS c FROM bookmarks WHERE post_id IN (${marks(ids.length, 1)}) GROUP BY post_id`, ids)).forEach((r) => { out[String(r.post_id)] = Number(r.c || 0); });
  return out;
}
async function decoratePosts(posts) {
  const list = posts.filter((p) => p && typeof p === 'object' && p.id);
  if (!list.length) return;
  const ids = Array.from(new Set(list.map((p) => String(p.id)))).slice(0, 200);
  const [fk, sv] = await Promise.all([fakeCounts(ids), savedCounts(ids)]);
  list.forEach((p) => {
    const id = String(p.id);
    if (fk[id]) p.reaction_count = Number(p.reaction_count || 0) + fk[id];
    p.save_count = sv[id] || 0;
  });
}
async function decorateMessages(msgs) {
  const list = msgs.filter((m) => m && typeof m === 'object' && m.id);
  if (!list.length) return;
  const ids = Array.from(new Set(list.map((m) => String(m.id)))).slice(0, 300);
  const sp = {};
  (await rows(`SELECT id, shared_post_id FROM messages WHERE id IN (${marks(ids.length, 1)}) AND shared_post_id IS NOT NULL`, ids)).forEach((r) => { sp[String(r.id)] = String(r.shared_post_id); });
  const need = Array.from(new Set(Object.values(sp)));
  if (!need.length) return;
  const cache = {};
  for (const pid of need) cache[pid] = await previewOf(pid);
  list.forEach((m) => { const pid = sp[String(m.id)]; if (pid) { m.message_type = 'post'; m.shared_post = cache[pid] || { id: pid, kind: 'gone', text: 'This post is no longer available.' }; } });
}

async function injectFriendShares(viewer, token, posts) {
  const pend = await rows('SELECT id, post_id, sharer_id FROM friend_shares WHERE friend_id=$1 AND shown=0 ORDER BY created_ms DESC LIMIT 2', [viewer]);
  if (!pend.length) return;
  const have = new Set(posts.map((p) => p && String(p.id)));
  let at = 1;
  for (const s of pend) {
    await run('UPDATE friend_shares SET shown=1 WHERE id=$1', [s.id]);
    if (have.has(String(s.post_id))) continue;
    try {
      const r = await fetch('http://127.0.0.1:' + (process.env.PORT || 3000) + '/api/v1/posts/' + encodeURIComponent(s.post_id), { headers: { Authorization: token } });
      const j = await r.json().catch(() => ({}));
      const post = j && (j.post || (j.id ? j : null));
      if (!post || !post.id) continue;
      const u = (await rows('SELECT first_name, surname, username FROM users WHERE id=$1', [s.sharer_id]))[0] || {};
      post.shared_by_name = nameOf(u);
      post.shared_by_id = s.sharer_id;
      posts.splice(Math.min(at, posts.length), 0, post);
      at += 3;
    } catch (_) { }
  }
}

router.use((req, res, next) => {
  if (req.method !== 'GET') return next();
  const url = String(req.originalUrl || req.url || '').split('?')[0];
  const isPosts = /^\/api\/v1\/(feed|reels|posts|me\/bookmarks|users\/[^/]+\/posts|search)/.test(url);
  const isFeed = /^\/api\/v1\/feed\/?$/.test(url);
  const isConvs = /^\/api\/v1\/chat\/conversations(\/v2)?\/?$/.test(url);
  const isMsgs = /^\/api\/v1\/chat\/conversations\/[^/]+\/messages/.test(url);
  const mStats = url.match(/^\/api\/v1\/users\/([^/]+)\/stats$/);
  if (!isPosts && !isConvs && !isMsgs && !mStats) return next();
  const viewer = softUserId(req);
  const token = req.headers.authorization || '';
  const original = res.json.bind(res);
  res.json = function (body) {
    (async () => {
      try {
        await ensure();
        if (!body || typeof body !== 'object' || body.success === false) return;
        if (isPosts) {
          const lists = [];
          if (Array.isArray(body.posts)) lists.push(...body.posts);
          if (body.post && typeof body.post === 'object') lists.push(body.post);
          if (Array.isArray(body.videos)) lists.push(...body.videos);
          if (isFeed && viewer && Array.isArray(body.posts) && body.posts.length) await injectFriendShares(viewer, token, body.posts);
          const all = [];
          if (Array.isArray(body.posts)) all.push(...body.posts);
          if (body.post && typeof body.post === 'object') all.push(body.post);
          if (Array.isArray(body.videos)) all.push(...body.videos);
          if (all.length) await decoratePosts(all);
        }
        if (isConvs && viewer && Array.isArray(body.conversations)) {
          const by = await unreadByConversation(viewer, body.conversations.map((c) => String(c.id)));
          body.conversations.forEach((c) => { c.unread_count = by[String(c.id)] || 0; });
          body.unread_total = Object.values(by).reduce((a, b) => a + b, 0);
        }
        if (isMsgs && Array.isArray(body.messages)) await decorateMessages(body.messages);
        if (mStats && body.stats) {
          const r = await rows('SELECT COALESCE(SUM(f.count),0) AS s FROM post_fake_likes f JOIN posts p ON p.id=f.post_id WHERE p.author_id=$1 AND p.deleted_at IS NULL', [String(mStats[1])]);
          body.stats.total_likes = Number(body.stats.total_likes || 0) + Number((r[0] && r[0].s) || 0);
        }
      } catch (e) { console.error('[SOCIAL3 decorate]', e.message); }
      finally { original(body); }
    })();
    return res;
  };
  next();
});

/* ---------------------------- dashboard: fake likes ---------------------------- */
const LIKE = (q) => '%' + String(q).toLowerCase().replace(/[%_]/g, '') + '%';
const admin = {
  async find(q) {
    await ensure();
    if (!q || !String(q).trim()) return { users: [] };
    const k = String(q).trim().replace(/^@/, '');
    const list = await rows("SELECT id, first_name, surname, username, email FROM users WHERE id=$2 OR lower(first_name||' '||surname) LIKE $1 OR lower(username) LIKE $1 OR lower(email) LIKE $1 ORDER BY created_at DESC LIMIT 10", [LIKE(k), k]);
    return { users: list.map((u) => ({ id: u.id, name: nameOf(u), username: u.username, email: u.email })) };
  },
  async posts(userKey) {
    await ensure();
    const k = String(userKey || '').trim().replace(/^@/, '');
    const u = (await rows('SELECT id, first_name, surname, username FROM users WHERE id=$1 OR lower(username)=lower($1) OR lower(email)=lower($1) LIMIT 1', [k]))[0];
    if (!u) return { error: 'User not found.' };
    const list = await rows(`SELECT p.id, p.text, p.created_at,
        (SELECT m.type FROM media m WHERE m.post_id=p.id AND m.deleted_at IS NULL LIMIT 1) AS mtype,
        (SELECT COUNT(*) FROM reactions r WHERE r.post_id=p.id) AS real_likes,
        COALESCE((SELECT count FROM post_fake_likes f WHERE f.post_id=p.id),0) AS fake_likes
      FROM posts p WHERE p.author_id=$1 AND p.deleted_at IS NULL ORDER BY p.created_at DESC LIMIT 60`, [u.id]);
    return { user: { id: u.id, name: nameOf(u), username: u.username }, posts: list.map((p) => ({ id: p.id, snippet: String(p.text || '').slice(0, 100), created_at: p.created_at, kind: p.mtype ? (String(p.mtype).indexOf('video') >= 0 ? 'Video' : 'Photo') : 'Text', real_likes: Number(p.real_likes || 0), fake_likes: Number(p.fake_likes || 0) })) };
  },
  async addLikes(postId, amount) {
    await ensure();
    const n = Math.trunc(Number(amount));
    if (!isFinite(n) || n === 0 || Math.abs(n) > 1000000) return { error: 'Type a number of likes (use a minus sign to take some away).' };
    const p = (await rows('SELECT id FROM posts WHERE id=$1 AND deleted_at IS NULL LIMIT 1', [String(postId || '')]))[0];
    if (!p) return { error: 'Post not found.' };
    const cur = (await rows('SELECT count FROM post_fake_likes WHERE post_id=$1', [p.id]))[0];
    const next = Math.max(0, Number((cur && cur.count) || 0) + n);
    if (cur) await run('UPDATE post_fake_likes SET count=$1, updated_ms=$2 WHERE post_id=$3', [next, Date.now(), p.id]);
    else await run('INSERT INTO post_fake_likes (post_id, count, updated_ms) VALUES ($1,$2,$3)', [p.id, next, Date.now()]);
    return { ok: true, fake_likes: next };
  }
};

router.get('/app/fakelikes-ui.js', (req, res) => {
  try { res.set('Content-Type', 'application/javascript; charset=utf-8'); res.set('Cache-Control', 'no-store'); res.send(require('fs').readFileSync(require('path').join(__dirname, 'fakelikes-ui.client.js'), 'utf8')); }
  catch (e) { res.status(404).send('// not found'); }
});

module.exports = { router, admin, previewOf };
