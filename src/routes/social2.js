/**
 * social2.js  --  follows / likes / views / friends that STAY saved, plus live "online".
 *
 * Mounted BEFORE the feed routes, so it can
 *  1) add the viewer's own state to every list of posts the app receives
 *     (feed, reels, profile, one post):  viewer_has_reacted, viewer_follows_author,
 *     viewer_friend_state ("none" | "requested" | "incoming" | "friends"), fresh view_count / reaction_count
 *     -> the Follow button and the like no longer reset when you reopen the app
 *  2) fix profile numbers:  friends (was counted twice), total_likes (all likes on the person's posts)
 *  3) add is_online / last_seen to a profile, tied to the same heartbeat + live connection the chat uses
 *  4) friend requests:  send, cancel, accept, decline (by the sender's id), unfriend, suggestions
 *  5) count a view after 10 seconds of real watching.  The old counter shared a table with the
 *     "seen in the feed" marker, so a post you had only scrolled past could never be counted.
 *     Views are now kept in their own table.
 */
const express = require('express');
const jwt = require('jsonwebtoken');
const { v4: uuidv4 } = require('uuid');
const env = require('../config/env');
const { query, run } = require('../db');
let realtime = null;
try { realtime = require('../websocket/realtime'); } catch (_) { }

const router = express.Router();
const ONLINE_WINDOW_MS = 90 * 1000;

/* ---------------- helpers ---------------- */
function softUserId(req) {
  const h = req.headers.authorization || '';
  if (!h.startsWith('Bearer ')) return null;
  try { return String(jwt.verify(h.slice(7), env.jwt.secret).sub); } catch (_) { return null; }
}
function auth(req, res, next) {
  const id = softUserId(req);
  if (!id) return res.status(401).json({ success: false, error: 'AUTH_REQUIRED' });
  req.userId = id;
  next();
}
function marks(n, from) { return Array.from({ length: n }, (_, i) => '$' + (i + from)).join(','); }
function parseTs(v) {
  if (!v) return 0;
  const s = String(v);
  const t = Date.parse(/[zZ]$|[+-]\d\d:?\d\d$/.test(s) ? s : s.replace(' ', 'T') + 'Z');
  return isNaN(t) ? 0 : t;
}
function toIso(v) {
  if (!v) return null;
  const s = String(v);
  return /[zZ]$|[+-]\d\d:?\d\d$/.test(s) ? s : s.replace(' ', 'T') + 'Z';
}
function isOnlineNow(userId, lastSeen) {
  try { if (realtime && realtime.isOnline && realtime.isOnline(String(userId))) return true; } catch (_) { }
  const t = parseTs(lastSeen);
  return t > 0 && Date.now() - t < ONLINE_WINDOW_MS;
}

let ready = null;
function ensure() {
  if (!ready) {
    ready = (async () => {
      await run(`CREATE TABLE IF NOT EXISTS post_view_credits (
        post_id TEXT NOT NULL, user_id TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (post_id, user_id))`);
      try { await run('ALTER TABLE users ADD COLUMN last_seen TEXT'); } catch (_) { }
      try { await run('ALTER TABLE friend_requests ADD COLUMN updated_at TEXT'); } catch (_) { }
    })().catch((e) => { ready = null; console.error('[SOCIAL2] init:', e.message); });
  }
  return ready;
}
ensure();

/* ---------------- who is related to whom (batch) ---------------- */
async function relationsFor(viewer, otherIds) {
  const out = { follows: new Set(), friends: new Set(), sent: new Set(), incoming: new Map() };
  const ids = Array.from(new Set(otherIds.filter(Boolean).map(String))).filter((x) => x !== viewer).slice(0, 200);
  if (!viewer || !ids.length) return out;
  const m = marks(ids.length, 2);
  try {
    (await query(`SELECT following_id AS x FROM follows WHERE follower_id=$1 AND following_id IN (${m})`, [viewer, ...ids]))
      .rows.forEach((r) => out.follows.add(String(r.x)));
  } catch (_) { }
  try {
    (await query(
      `SELECT user_a_id AS a, user_b_id AS b FROM friendships WHERE (user_a_id=$1 AND user_b_id IN (${m})) OR (user_b_id=$1 AND user_a_id IN (${m}))`,
      [viewer, ...ids]
    )).rows.forEach((r) => out.friends.add(String(r.a) === viewer ? String(r.b) : String(r.a)));
  } catch (_) { }
  try {
    (await query(
      `SELECT id, sender_id, receiver_id FROM friend_requests WHERE status='pending' AND ((sender_id=$1 AND receiver_id IN (${m})) OR (receiver_id=$1 AND sender_id IN (${m})))`,
      [viewer, ...ids]
    )).rows.forEach((r) => {
      if (String(r.sender_id) === viewer) out.sent.add(String(r.receiver_id));
      else out.incoming.set(String(r.sender_id), String(r.id));
    });
  } catch (_) { }
  return out;
}
function friendState(rel, id) {
  if (rel.friends.has(id)) return 'friends';
  if (rel.sent.has(id)) return 'requested';
  if (rel.incoming.has(id)) return 'incoming';
  return 'none';
}

/* ---------------- 1) decorate lists of posts ---------------- */
async function decoratePosts(viewer, posts) {
  const list = posts.filter((p) => p && typeof p === 'object' && p.id);
  if (!list.length) return;
  const ids = Array.from(new Set(list.map((p) => String(p.id)))).slice(0, 200);
  const authors = list.map((p) => p.author_id).filter(Boolean);

  const liked = new Set();
  const counts = {};
  if (viewer) {
    try {
      (await query(`SELECT post_id FROM reactions WHERE user_id=$1 AND post_id IN (${marks(ids.length, 2)})`, [viewer, ...ids]))
        .rows.forEach((r) => liked.add(String(r.post_id)));
    } catch (_) { }
  }
  try {
    (await query(
      `SELECT p.id AS id, COALESCE(p.view_count,0) AS vc, (SELECT COUNT(*) FROM reactions r WHERE r.post_id=p.id) AS rc FROM posts p WHERE p.id IN (${marks(ids.length, 1)})`,
      ids
    )).rows.forEach((r) => { counts[String(r.id)] = { vc: Number(r.vc || 0), rc: Number(r.rc || 0) }; });
  } catch (_) { }
  const rel = await relationsFor(viewer, authors);

  list.forEach((p) => {
    const id = String(p.id);
    const a = p.author_id ? String(p.author_id) : '';
    if (viewer) p.viewer_has_reacted = liked.has(id);
    if (counts[id]) { p.view_count = counts[id].vc; p.reaction_count = counts[id].rc; }
    p.viewer_follows_author = !!a && rel.follows.has(a);
    p.viewer_friend_state = a ? friendState(rel, a) : 'none';
  });
}

router.use((req, res, next) => {
  if (req.method !== 'GET') return next();
  const url = String(req.originalUrl || req.url || '').split('?')[0];
  const isPostsish = /^\/api\/v1\/(feed|reels|posts|me\/bookmarks|users\/[^/]+\/posts|search)/.test(url);
  const mUser = url.match(/^\/api\/v1\/users\/([^/]+)$/);
  const mStats = url.match(/^\/api\/v1\/users\/([^/]+)\/stats$/);
  const mRel = url.match(/^\/api\/v1\/users\/([^/]+)\/relationship$/);
  if (!isPostsish && !mUser && !mStats && !mRel) return next();

  const viewer = softUserId(req);
  const original = res.json.bind(res);
  res.json = function (body) {
    (async () => {
      try {
        await ensure();
        if (!body || typeof body !== 'object' || body.success === false) return body;

        if (isPostsish) {
          const lists = [];
          if (Array.isArray(body.posts)) lists.push(...body.posts);
          if (body.post && typeof body.post === 'object') lists.push(body.post);
          if (Array.isArray(body.videos)) lists.push(...body.videos);
          if (lists.length) await decoratePosts(viewer, lists);
        }

        if (mUser && body.user) {
          const id = String(mUser[1]);
          let lastSeen = body.user.last_seen;
          if (lastSeen === undefined) {
            try { const r = await query('SELECT last_seen FROM users WHERE id=$1 LIMIT 1', [id]); lastSeen = r.rows.length ? r.rows[0].last_seen : null; } catch (_) { }
          }
          body.user.last_seen = toIso(lastSeen);
          body.user.is_online = isOnlineNow(id, lastSeen);
        }

        if (mStats && body.stats) {
          const id = String(mStats[1]);
          try {
            const f = await query(
              'SELECT COUNT(DISTINCT CASE WHEN user_a_id=$1 THEN user_b_id ELSE user_a_id END) AS c FROM friendships WHERE user_a_id=$1 OR user_b_id=$1', [id]);
            body.stats.friends = Number(f.rows[0].c || 0);
          } catch (_) { }
          try {
            const l = await query(
              'SELECT COUNT(*) AS c FROM reactions r JOIN posts p ON p.id=r.post_id WHERE p.author_id=$1 AND p.deleted_at IS NULL', [id]);
            body.stats.total_likes = Number(l.rows[0].c || 0);
          } catch (_) { body.stats.total_likes = 0; }
        }

        if (mRel && viewer) {
          const id = String(mRel[1]);
          if (!body.isSelf) {
            const rel = await relationsFor(viewer, [id]);
            body.isFollowing = rel.follows.has(id);
            body.isFriend = rel.friends.has(id);
            body.friendRequestSent = rel.sent.has(id);
            body.friendRequestReceived = rel.incoming.has(id);
            body.incomingRequestId = rel.incoming.get(id) || null;
            body.friendState = friendState(rel, id);
          }
        }
      } catch (e) {
        console.error('[SOCIAL2] decorate:', e.message);
      }
      return body;
    })().then((b) => original(b), () => original(body));
    return res;
  };
  next();
});

/* ---------------- 2) friend requests ---------------- */
async function nameOf(userId) {
  try {
    const r = await query('SELECT first_name, username FROM users WHERE id=$1 LIMIT 1', [userId]);
    return r.rows.length ? (r.rows[0].first_name || r.rows[0].username || 'Someone') : 'Someone';
  } catch (_) { return 'Someone'; }
}
async function notifySafe(args) {
  try { await require('../services/notifications').notify(args); } catch (e) { console.error('[SOCIAL2] notify:', e.message); }
}
async function makeFriends(a, b) {
  try { await run('INSERT INTO friendships(user_a_id,user_b_id) VALUES($1,$2) ON CONFLICT DO NOTHING', [a, b]); } catch (_) { }
  try { await run('INSERT INTO friendships(user_a_id,user_b_id) VALUES($1,$2) ON CONFLICT DO NOTHING', [b, a]); } catch (_) { }
}

// send (also re-send after a decline). If they already asked YOU, this accepts it.
router.post('/social/friend-request/:userId', auth, async (req, res) => {
  try {
    await ensure();
    const me = req.userId, other = String(req.params.userId);
    if (me === other) return res.status(400).json({ success: false, error: 'CANNOT_ADD_YOURSELF' });

    const already = await query(
      'SELECT 1 FROM friendships WHERE (user_a_id=$1 AND user_b_id=$2) OR (user_a_id=$2 AND user_b_id=$1) LIMIT 1', [me, other]);
    if (already.rows.length) return res.json({ success: true, state: 'friends' });

    const theirs = await query(
      "SELECT id FROM friend_requests WHERE sender_id=$1 AND receiver_id=$2 AND status='pending' LIMIT 1", [other, me]);
    if (theirs.rows.length) {
      await run("UPDATE friend_requests SET status='accepted', updated_at=CURRENT_TIMESTAMP WHERE id=$1", [theirs.rows[0].id]);
      await makeFriends(me, other);
      await notifySafe({ userId: other, actorId: me, type: 'FRIEND_ACCEPTED', title: 'Friend request accepted',
        body: `${await nameOf(me)} accepted your friend request`, targetType: 'user', targetId: me });
      return res.json({ success: true, state: 'friends' });
    }

    const mine = await query('SELECT id, status FROM friend_requests WHERE sender_id=$1 AND receiver_id=$2 LIMIT 1', [me, other]);
    if (mine.rows.length) {
      if (mine.rows[0].status === 'pending') return res.json({ success: true, state: 'requested' });
      await run("UPDATE friend_requests SET status='pending', updated_at=CURRENT_TIMESTAMP, created_at=CURRENT_TIMESTAMP WHERE id=$1", [mine.rows[0].id]);
    } else {
      await run('INSERT INTO friend_requests (id,sender_id,receiver_id) VALUES($1,$2,$3)', [uuidv4(), me, other]);
    }
    await notifySafe({ userId: other, actorId: me, type: 'FRIEND_REQUESTED', title: 'Friend request',
      body: `${await nameOf(me)} sent you a friend request`, targetType: 'user', targetId: me });
    res.status(201).json({ success: true, state: 'requested' });
  } catch (e) {
    console.error('[SOCIAL2] send:', e.message);
    res.status(500).json({ success: false, error: e.message });
  }
});

// take back a request you sent
router.delete('/social/friend-request/:userId', auth, async (req, res) => {
  try {
    await run("UPDATE friend_requests SET status='cancelled', updated_at=CURRENT_TIMESTAMP WHERE sender_id=$1 AND receiver_id=$2 AND status='pending'",
      [req.userId, String(req.params.userId)]);
    res.json({ success: true, state: 'none' });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

// accept by the SENDER's id (the notification only knows who sent it)
router.post('/social/friend-request-from/:senderId/accept', auth, async (req, res) => {
  try {
    const me = req.userId, sender = String(req.params.senderId);
    const r = await query("SELECT id FROM friend_requests WHERE sender_id=$1 AND receiver_id=$2 AND status='pending' LIMIT 1", [sender, me]);
    if (!r.rows.length) {
      const f = await query('SELECT 1 FROM friendships WHERE (user_a_id=$1 AND user_b_id=$2) OR (user_a_id=$2 AND user_b_id=$1) LIMIT 1', [me, sender]);
      return res.json({ success: true, state: f.rows.length ? 'friends' : 'none', alreadyHandled: true });
    }
    await run("UPDATE friend_requests SET status='accepted', updated_at=CURRENT_TIMESTAMP WHERE id=$1", [r.rows[0].id]);
    await makeFriends(sender, me);
    await notifySafe({ userId: sender, actorId: me, type: 'FRIEND_ACCEPTED', title: 'Friend request accepted',
      body: `${await nameOf(me)} accepted your friend request`, targetType: 'user', targetId: me });
    res.json({ success: true, state: 'friends' });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

router.post('/social/friend-request-from/:senderId/decline', auth, async (req, res) => {
  try {
    await run("UPDATE friend_requests SET status='declined', updated_at=CURRENT_TIMESTAMP WHERE sender_id=$1 AND receiver_id=$2 AND status='pending'",
      [String(req.params.senderId), req.userId]);
    res.json({ success: true, state: 'none' });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

// unfriend
router.delete('/social/friend/:userId', auth, async (req, res) => {
  try {
    await run('DELETE FROM friendships WHERE (user_a_id=$1 AND user_b_id=$2) OR (user_a_id=$2 AND user_b_id=$1)', [req.userId, String(req.params.userId)]);
    await run("UPDATE friend_requests SET status='cancelled', updated_at=CURRENT_TIMESTAMP WHERE ((sender_id=$1 AND receiver_id=$2) OR (sender_id=$2 AND receiver_id=$1)) AND status='accepted'",
      [req.userId, String(req.params.userId)]);
    res.json({ success: true, state: 'none' });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

/* people you may know: friends-of-people-you-follow first, then popular, with photos first */
router.get('/social/suggestions', auth, async (req, res) => {
  try {
    const me = req.userId;
    const limit = Math.max(1, Math.min(Number(req.query.limit || 12), 30));
    const r = await query(
      `SELECT u.id, u.first_name, u.surname, u.username, u.profile_photo_media_id, u.is_verified,
              (SELECT COUNT(*) FROM follows f WHERE f.following_id=u.id) AS followers,
              (SELECT COUNT(*) FROM follows f1 JOIN follows f2 ON f2.follower_id=f1.following_id
                 WHERE f1.follower_id=$1 AND f2.following_id=u.id) AS mutual
         FROM users u
        WHERE u.id<>$1 AND u.deleted_at IS NULL AND u.account_status='active'
          AND u.username IS NOT NULL
          AND u.id NOT IN (SELECT following_id FROM follows WHERE follower_id=$1)
          AND u.id NOT IN (SELECT CASE WHEN user_a_id=$1 THEN user_b_id ELSE user_a_id END FROM friendships WHERE user_a_id=$1 OR user_b_id=$1)
        ORDER BY mutual DESC, (u.profile_photo_media_id IS NOT NULL) DESC, followers DESC, RANDOM()
        LIMIT $2`, [me, limit]);
    const ids = r.rows.map((x) => String(x.id));
    const rel = await relationsFor(me, ids);
    res.json({
      success: true,
      users: r.rows.map((u) => ({
        id: u.id, first_name: u.first_name, surname: u.surname, username: u.username,
        profile_photo_media_id: u.profile_photo_media_id, is_verified: Number(u.is_verified || 0),
        followers: Number(u.followers || 0), mutual: Number(u.mutual || 0),
        is_following: rel.follows.has(String(u.id)), friend_state: friendState(rel, String(u.id))
      }))
    });
  } catch (e) {
    console.error('[SOCIAL2] suggestions:', e.message);
    res.status(500).json({ success: false, error: e.message });
  }
});


/* relation of me to many people at once (notification rows, suggestion cards) */
router.post('/social/relations', auth, async (req, res) => {
  try {
    const ids = Array.isArray(req.body && req.body.ids) ? req.body.ids.map(String).slice(0, 100) : [];
    const rel = await relationsFor(req.userId, ids);
    const out = {};
    ids.forEach((id) => { out[id] = { following: rel.follows.has(id), friend_state: friendState(rel, id) }; });
    res.json({ success: true, relations: out });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

/* a person's friends (shown when you tap "Friends" on a profile) */
router.get('/users/:id/friends', auth, async (req, res) => {
  try {
    const id = String(req.params.id);
    const limit = Math.max(1, Math.min(Number(req.query.limit || 100), 200));
    const r = await query(
      `SELECT u.id, u.first_name, u.surname, u.username, u.profile_photo_media_id, u.is_verified
         FROM users u
        WHERE u.deleted_at IS NULL AND u.id IN (
              SELECT CASE WHEN user_a_id=$1 THEN user_b_id ELSE user_a_id END FROM friendships WHERE user_a_id=$1 OR user_b_id=$1)
        ORDER BY u.first_name LIMIT $2`, [id, limit]);
    const rel = await relationsFor(req.userId, r.rows.map((x) => String(x.id)));
    res.json({
      success: true,
      friends: r.rows.map((u) => ({
        id: u.id, first_name: u.first_name, surname: u.surname, username: u.username,
        profile_photo_media_id: u.profile_photo_media_id, is_verified: Number(u.is_verified || 0),
        is_following: rel.follows.has(String(u.id)), friend_state: friendState(rel, String(u.id))
      }))
    });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

/* ---------------- 5) a view = 10 seconds of real watching, once per person ---------------- */
router.post('/posts/:id/view', async (req, res) => {
  try {
    const viewer = softUserId(req);
    if (!viewer) return res.status(401).json({ success: false, error: 'AUTH_REQUIRED' });
    await ensure();
    const postId = String(req.params.id);
    const p = (await query('SELECT author_id, COALESCE(view_count,0) AS vc FROM posts WHERE id=$1 AND deleted_at IS NULL', [postId])).rows[0];
    if (!p) return res.status(404).json({ success: false, error: 'NOT_FOUND' });
    const current = Number(p.vc || 0);

    const body = req.body || {};
    if (body.watchedMs !== undefined && body.watchedMs !== null) {
      const watched = Math.max(0, Number(body.watchedMs) || 0);
      const dur = Math.max(0, Number(body.durationMs) || 0);
      const need = dur > 0 && dur < 10000 ? dur * 0.9 : 10000;
      if (watched + 400 < need) return res.json({ success: true, counted: false, reason: 'too_short', viewCount: current });
    }
    if (String(p.author_id) === viewer) return res.json({ success: true, counted: false, reason: 'own_post', viewCount: current });

    const ins = await query('INSERT OR IGNORE INTO post_view_credits (post_id, user_id) VALUES ($1,$2) RETURNING post_id', [postId, viewer]);
    if (!ins.rows.length) return res.json({ success: true, counted: false, reason: 'already_counted', viewCount: current });

    await run('UPDATE posts SET view_count = COALESCE(view_count,0) + 1 WHERE id=$1', [postId]);
    try { await run('INSERT OR IGNORE INTO post_stats (post_id) VALUES ($1)', [postId]); await run('UPDATE post_stats SET views2 = views2 + 1 WHERE post_id=$1', [postId]); } catch (_) { }
    try { await run('INSERT OR IGNORE INTO post_views (id, post_id, user_id) VALUES ($1,$2,$3)', [uuidv4(), postId, viewer]); } catch (_) { }
    res.json({ success: true, counted: true, viewCount: current + 1 });
  } catch (e) {
    console.error('[SOCIAL2] view:', e.message);
    res.status(500).json({ success: false, error: 'VIEW_FAILED' });
  }
});


/* ---------------- admin dashboard: "Social" tab ---------------- */
function admin(r, { adminAuth, wrap }) {
  r.get('/hq/social', adminAuth, wrap(async (req, res) => {
    await ensure();
    const n = async (sql, p) => { try { const x = await query(sql, p || []); return Number(x.rows[0].c || 0); } catch (_) { return 0; } };
    const out = {
      follows: await n('SELECT COUNT(*) AS c FROM follows'),
      friendships: Math.floor((await n('SELECT COUNT(*) AS c FROM friendships')) / 2),
      pending: await n("SELECT COUNT(*) AS c FROM friend_requests WHERE status='pending'"),
      requests7: await n("SELECT COUNT(*) AS c FROM friend_requests WHERE created_at >= datetime('now','-7 day')"),
      accepted7: await n("SELECT COUNT(*) AS c FROM friend_requests WHERE status='accepted' AND updated_at >= datetime('now','-7 day')"),
      views_today: await n("SELECT COUNT(*) AS c FROM post_view_credits WHERE created_at >= datetime('now','-1 day')"),
      views_total: await n('SELECT COUNT(*) AS c FROM post_view_credits'),
      online_now: 0
    };
    try { out.online_now = Number((await query("SELECT COUNT(*) AS c FROM users WHERE last_seen >= datetime('now','-90 seconds')")).rows[0].c || 0); } catch (_) { }
    let recent = [];
    try {
      recent = (await query(
        `SELECT fr.status, fr.created_at, a.username AS from_user, b.username AS to_user
           FROM friend_requests fr JOIN users a ON a.id=fr.sender_id JOIN users b ON b.id=fr.receiver_id
          ORDER BY fr.created_at DESC LIMIT 30`)).rows;
    } catch (_) { }
    let top = [];
    try {
      top = (await query(
        `SELECT u.username, (SELECT COUNT(*) FROM follows f WHERE f.following_id=u.id) AS followers
           FROM users u WHERE u.deleted_at IS NULL ORDER BY followers DESC LIMIT 10`)).rows;
    } catch (_) { }
    res.json({ success: true, stats: out, recent, top });
  }));
}

module.exports = { router, admin };
