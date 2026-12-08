/**
 * stories.js  --  24-hour stories. They are NOT posts: they never reach the feed, reels or a profile.
 * They only appear in the story carousel of the owner, the owner's friends and the owner's followers.
 *
 *   POST   /api/v1/stories                  { media_id, caption }   (media_id = a file already uploaded the normal way)
 *   GET    /api/v1/stories/feed             carousel: your stories first, then people you follow / are friends with
 *   POST   /api/v1/stories/:id/view         marks it seen (once per person)
 *   POST   /api/v1/stories/:id/react        { emoji }
 *   DELETE /api/v1/stories/:id/react
 *   POST   /api/v1/stories/:id/comments     { body }
 *   GET    /api/v1/stories/:id/viewers      owner only: who viewed, who reacted, who commented
 *   DELETE /api/v1/stories/:id              owner only
 */
const express = require('express');
const jwt = require('jsonwebtoken');
const { v4: uuidv4 } = require('uuid');
const env = require('../config/env');
const { query, run } = require('../db');
let b2 = null;
try { b2 = require('../providers/b2'); } catch (_) { }

const router = express.Router();
const HOURS = 24;
const EMOJIS = ['❤️', '👍', '😂', '😮', '😢', '🔥', '👏', '😍'];

function auth(req, res, next) {
  const h = req.headers.authorization || '';
  if (!h.startsWith('Bearer ')) return res.status(401).json({ success: false, error: 'AUTH_REQUIRED' });
  try { req.userId = String(jwt.verify(h.slice(7), env.jwt.secret).sub); next(); }
  catch (_) { return res.status(401).json({ success: false, error: 'INVALID_SESSION' }); }
}
function toIso(v) {
  if (!v) return null;
  const s = String(v);
  return /[zZ]$|[+-]\d\d:?\d\d$/.test(s) ? s : s.replace(' ', 'T') + 'Z';
}
function marks(n, from) { return Array.from({ length: n }, (_, i) => '$' + (i + from)).join(','); }

let ready = null;
function ensure() {
  if (!ready) {
    ready = (async () => {
      await run('CREATE TABLE IF NOT EXISTS stories (id TEXT PRIMARY KEY, user_id TEXT, media_url TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP)');
      for (const c of ['media_type TEXT', 'storage_key TEXT', 'caption TEXT', 'expires_at TEXT', 'deleted_at TEXT']) {
        try { await run('ALTER TABLE stories ADD COLUMN ' + c); } catch (_) { }
      }
      await run('CREATE TABLE IF NOT EXISTS story_views (story_id TEXT NOT NULL, user_id TEXT NOT NULL, created_at TEXT DEFAULT CURRENT_TIMESTAMP, PRIMARY KEY (story_id, user_id))');
      await run('CREATE TABLE IF NOT EXISTS story_reactions (story_id TEXT NOT NULL, user_id TEXT NOT NULL, emoji TEXT NOT NULL, created_at TEXT DEFAULT CURRENT_TIMESTAMP, PRIMARY KEY (story_id, user_id))');
      await run('CREATE TABLE IF NOT EXISTS story_comments (id TEXT PRIMARY KEY, story_id TEXT NOT NULL, user_id TEXT NOT NULL, body TEXT NOT NULL, created_at TEXT DEFAULT CURRENT_TIMESTAMP)');
      await run('CREATE INDEX IF NOT EXISTS idx_stories_user ON stories(user_id, expires_at)');
    })().catch((e) => { ready = null; console.error('[STORIES] init:', e.message); throw e; });
  }
  return ready;
}
ensure().catch(() => { });

async function signUrl(key) {
  if (!key) return null;
  if (String(key).indexOf('http') === 0) return key;
  try { return await b2.signedDownload(key, 6 * 3600); } catch (e) { console.error('[STORIES] sign:', e.message); return null; }
}

/* ---- create (the file was uploaded with the normal media flow) ---- */
router.post('/stories', auth, async (req, res) => {
  try {
    await ensure();
    const mediaId = String((req.body && req.body.media_id) || '');
    const caption = String((req.body && req.body.caption) || '').trim().slice(0, 300);
    const key = String((req.body && req.body.storage_key) || '');
    let storageKey = null, type = null;
    if (mediaId) {
      const m = (await query('SELECT owner_id, type, storage_key FROM media WHERE id=$1 LIMIT 1', [mediaId])).rows[0];
      if (!m || String(m.owner_id) !== req.userId) return res.status(404).json({ success: false, error: 'MEDIA_NOT_FOUND' });
      storageKey = m.storage_key; type = String(m.type || '').toLowerCase();
    } else if (key) {
      storageKey = key;
      type = String((req.body && req.body.media_type) || 'image').toLowerCase();
    }
    if (!storageKey) return res.status(400).json({ success: false, error: 'MEDIA_REQUIRED' });
    type = type.indexOf('video') === 0 ? 'video' : 'image';
    const id = uuidv4();
    await run(
      `INSERT INTO stories (id, user_id, media_url, media_type, storage_key, caption, expires_at)
       VALUES ($1,$2,$3,$4,$5,$6, datetime('now', '+${HOURS} hours'))`,
      [id, req.userId, storageKey, type, storageKey, caption || null]);
    res.status(201).json({ success: true, story_id: id });
  } catch (e) { console.error('[STORIES] create:', e.message); res.status(500).json({ success: false, error: e.message }); }
});

/* ---- the carousel ---- */
router.get('/stories/feed', auth, async (req, res) => {
  try {
    await ensure();
    const me = req.userId;
    const rows = (await query(
      `SELECT s.id, s.user_id, s.media_type, s.storage_key, s.caption, s.created_at, s.expires_at,
              u.username, u.first_name, u.surname, u.profile_photo_media_id,
              (SELECT COUNT(*) FROM story_views v WHERE v.story_id=s.id) AS view_count,
              (SELECT COUNT(*) FROM story_reactions r WHERE r.story_id=s.id) AS like_count,
              (SELECT COUNT(*) FROM story_comments c WHERE c.story_id=s.id) AS comment_count,
              (SELECT emoji FROM story_reactions r WHERE r.story_id=s.id AND r.user_id=$1) AS my_reaction,
              (SELECT 1 FROM story_views v WHERE v.story_id=s.id AND v.user_id=$1) AS seen_int
         FROM stories s JOIN users u ON u.id=s.user_id
        WHERE s.deleted_at IS NULL AND s.expires_at > datetime('now') AND u.deleted_at IS NULL
          AND (s.user_id=$1
               OR s.user_id IN (SELECT following_id FROM follows WHERE follower_id=$1)
               OR s.user_id IN (SELECT CASE WHEN user_a_id=$1 THEN user_b_id ELSE user_a_id END FROM friendships WHERE user_a_id=$1 OR user_b_id=$1))
        ORDER BY s.created_at ASC`, [me])).rows;

    const groups = new Map();
    for (const r of rows) {
      const uid = String(r.user_id);
      if (!groups.has(uid)) {
        groups.set(uid, {
          user_id: uid, username: r.username, first_name: r.first_name, surname: r.surname,
          profile_photo_media_id: r.profile_photo_media_id, is_me: uid === me, has_unseen: false, latest: r.created_at, stories: []
        });
      }
      const g = groups.get(uid);
      const seen = uid === me ? true : Number(r.seen_int) === 1;
      if (!seen) g.has_unseen = true;
      g.latest = r.created_at;
      g.stories.push({
        id: r.id, media_url: await signUrl(r.storage_key), media_type: r.media_type || 'image', caption: r.caption,
        created_at: toIso(r.created_at), expires_at: toIso(r.expires_at), seen,
        view_count: Number(r.view_count || 0), like_count: Number(r.like_count || 0), comment_count: Number(r.comment_count || 0),
        my_reaction: r.my_reaction || null
      });
    }
    const list = Array.from(groups.values());
    list.sort((a, b) => (b.is_me - a.is_me) || ((b.has_unseen ? 1 : 0) - (a.has_unseen ? 1 : 0)) || String(b.latest).localeCompare(String(a.latest)));
    list.forEach((g) => { delete g.latest; });
    res.json({ success: true, groups: list });
  } catch (e) { console.error('[STORIES] feed:', e.message); res.status(500).json({ success: false, error: e.message }); }
});

async function visibleStory(id, me) {
  const s = (await query(
    `SELECT s.id, s.user_id FROM stories s
      WHERE s.id=$1 AND s.deleted_at IS NULL AND s.expires_at > datetime('now')
        AND (s.user_id=$2
             OR s.user_id IN (SELECT following_id FROM follows WHERE follower_id=$2)
             OR s.user_id IN (SELECT CASE WHEN user_a_id=$2 THEN user_b_id ELSE user_a_id END FROM friendships WHERE user_a_id=$2 OR user_b_id=$2))
      LIMIT 1`, [id, me])).rows[0];
  return s || null;
}

router.post('/stories/:id/view', auth, async (req, res) => {
  try {
    await ensure();
    const s = await visibleStory(String(req.params.id), req.userId);
    if (!s) return res.status(404).json({ success: false, error: 'NOT_FOUND' });
    if (String(s.user_id) !== req.userId) await run('INSERT OR IGNORE INTO story_views (story_id, user_id) VALUES ($1,$2)', [s.id, req.userId]);
    res.json({ success: true });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

router.post('/stories/:id/react', auth, async (req, res) => {
  try {
    await ensure();
    const s = await visibleStory(String(req.params.id), req.userId);
    if (!s) return res.status(404).json({ success: false, error: 'NOT_FOUND' });
    let emoji = String((req.body && req.body.emoji) || '❤️');
    if (!EMOJIS.includes(emoji)) emoji = '❤️';
    await run('INSERT INTO story_reactions (story_id, user_id, emoji) VALUES ($1,$2,$3) ON CONFLICT(story_id, user_id) DO UPDATE SET emoji=$3, created_at=CURRENT_TIMESTAMP', [s.id, req.userId, emoji]);
    if (String(s.user_id) !== req.userId) await run('INSERT OR IGNORE INTO story_views (story_id, user_id) VALUES ($1,$2)', [s.id, req.userId]);
    res.json({ success: true, emoji });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

router.delete('/stories/:id/react', auth, async (req, res) => {
  try {
    await run('DELETE FROM story_reactions WHERE story_id=$1 AND user_id=$2', [String(req.params.id), req.userId]);
    res.json({ success: true });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

router.post('/stories/:id/comments', auth, async (req, res) => {
  try {
    await ensure();
    const s = await visibleStory(String(req.params.id), req.userId);
    if (!s) return res.status(404).json({ success: false, error: 'NOT_FOUND' });
    const body = String((req.body && req.body.body) || '').trim().slice(0, 500);
    if (!body) return res.status(400).json({ success: false, error: 'EMPTY' });
    await run('INSERT INTO story_comments (id, story_id, user_id, body) VALUES ($1,$2,$3,$4)', [uuidv4(), s.id, req.userId, body]);
    if (String(s.user_id) !== req.userId) await run('INSERT OR IGNORE INTO story_views (story_id, user_id) VALUES ($1,$2)', [s.id, req.userId]);
    res.status(201).json({ success: true });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

router.get('/stories/:id/viewers', auth, async (req, res) => {
  try {
    await ensure();
    const id = String(req.params.id);
    const s = (await query('SELECT user_id FROM stories WHERE id=$1 AND deleted_at IS NULL LIMIT 1', [id])).rows[0];
    if (!s || String(s.user_id) !== req.userId) return res.status(403).json({ success: false, error: 'NOT_YOURS' });
    const viewers = (await query(
      `SELECT u.id, u.username, u.first_name, u.surname, u.profile_photo_media_id, v.created_at,
              (SELECT emoji FROM story_reactions r WHERE r.story_id=v.story_id AND r.user_id=v.user_id) AS emoji
         FROM story_views v JOIN users u ON u.id=v.user_id WHERE v.story_id=$1 ORDER BY v.created_at DESC LIMIT 300`, [id])).rows;
    const comments = (await query(
      `SELECT c.id, c.body, c.created_at, u.id AS user_id, u.username, u.first_name, u.surname, u.profile_photo_media_id,
              (SELECT emoji FROM story_reactions r WHERE r.story_id=c.story_id AND r.user_id=c.user_id) AS emoji
         FROM story_comments c JOIN users u ON u.id=c.user_id WHERE c.story_id=$1 ORDER BY c.created_at DESC LIMIT 300`, [id])).rows;
    res.json({
      success: true,
      viewers: viewers.map((v) => ({ ...v, created_at: toIso(v.created_at) })),
      comments: comments.map((c) => ({ ...c, created_at: toIso(c.created_at) })),
      like_count: viewers.filter((v) => v.emoji).length
    });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

router.delete('/stories/:id', auth, async (req, res) => {
  try {
    await run("UPDATE stories SET deleted_at=CURRENT_TIMESTAMP WHERE id=$1 AND user_id=$2", [String(req.params.id), req.userId]);
    res.json({ success: true });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

/* ---- 24 hours later they are gone for good ---- */
async function sweep() {
  try {
    await ensure();
    const old = (await query("SELECT id, storage_key FROM stories WHERE (expires_at IS NOT NULL AND expires_at <= datetime('now','-1 hour')) OR deleted_at IS NOT NULL")).rows;
    for (const s of old) {
      await run('DELETE FROM story_views WHERE story_id=$1', [s.id]);
      await run('DELETE FROM story_reactions WHERE story_id=$1', [s.id]);
      await run('DELETE FROM story_comments WHERE story_id=$1', [s.id]);
      await run('DELETE FROM stories WHERE id=$1', [s.id]);
      if (s.storage_key && b2 && b2.remove && String(s.storage_key).indexOf('http') !== 0) { try { await b2.remove(s.storage_key); } catch (_) { } }
    }
  } catch (e) { console.error('[STORIES] sweep:', e.message); }
}
if (!process.env.CONNECTO_DISABLE_CRON) { setTimeout(sweep, 60 * 1000); setInterval(sweep, 60 * 60 * 1000); }

/* ---- dashboard ---- */
function admin(r, { adminAuth, wrap }) {
  r.get('/hq/stories', adminAuth, wrap(async (req, res) => {
    await ensure();
    const n = async (sql) => { try { return Number((await query(sql)).rows[0].c || 0); } catch (_) { return 0; } };
    const live = (await query(
      `SELECT s.id, s.media_type, s.caption, s.created_at, s.expires_at, u.username,
              (SELECT COUNT(*) FROM story_views v WHERE v.story_id=s.id) AS views,
              (SELECT COUNT(*) FROM story_reactions x WHERE x.story_id=s.id) AS likes,
              (SELECT COUNT(*) FROM story_comments c WHERE c.story_id=s.id) AS comments
         FROM stories s JOIN users u ON u.id=s.user_id
        WHERE s.deleted_at IS NULL AND s.expires_at > datetime('now') ORDER BY s.created_at DESC LIMIT 100`)).rows;
    res.json({
      success: true,
      live_now: await n("SELECT COUNT(*) AS c FROM stories WHERE deleted_at IS NULL AND expires_at > datetime('now')"),
      posters_now: await n("SELECT COUNT(DISTINCT user_id) AS c FROM stories WHERE deleted_at IS NULL AND expires_at > datetime('now')"),
      views_total: await n('SELECT COUNT(*) AS c FROM story_views'),
      stories: live.map((s) => ({ ...s, created_at: toIso(s.created_at), expires_at: toIso(s.expires_at) }))
    });
  }));
  r.delete('/hq/stories/:id', adminAuth, wrap(async (req, res) => {
    await run('UPDATE stories SET deleted_at=CURRENT_TIMESTAMP WHERE id=$1', [String(req.params.id)]);
    res.json({ success: true });
  }));
}

module.exports = { router, admin, sweep };
