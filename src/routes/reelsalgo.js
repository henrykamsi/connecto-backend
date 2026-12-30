/* [REELS-ALGO] GET /api/v1/reels  (replaces the old newest-first list)
 *  - never shows your own videos
 *  - a reel you were served is hidden for 12 hours, then comes back little by little (oldest first)
 *  - 40% people you follow, 35% friends, 25% strangers (strangers follow the viral ladder: test, grow, viral)
 *  - new videos from followed people and friends you have not seen come first
 *  - videos boosted from the dashboard go to everyone (see boostgate.js) */
const express = require('express');
const jwt = require('jsonwebtoken');
const env = require('../config/env');
const { query, run } = require('../db');
const gate = require('./boostgate');

const router = express.Router();
const MIX = { following: 0.40, friend: 0.35, stranger: 0.25 };
const STAGE_REACH = [30, 150, 600, 2500, 10000, Infinity];
const clamp = (n, a, b) => Math.max(a, Math.min(b, n));
async function rows(sql, p) { try { return (await query(sql, p || [])).rows || []; } catch (e) { return []; } }

function auth(req, res, next) {
  const h = req.headers.authorization || '';
  if (!h.startsWith('Bearer ')) return res.status(401).json({ success: false, error: 'AUTH_REQUIRED' });
  try { req.userId = String(jwt.verify(h.slice(7), env.jwt.secret).sub); next(); }
  catch (_) { return res.status(401).json({ success: false, error: 'INVALID_SESSION' }); }
}

const COLS =
  "p.id, p.text, p.author_id, p.created_at, COALESCE(p.view_count,0) AS view_count, p.category, COALESCE(p.audience,'everyone') AS audience, p.warning_label, " +
  "u.first_name, u.surname, u.username, u.profile_photo_media_id, u.is_verified AS author_verified, " +
  "(SELECT m.storage_key FROM media m WHERE m.post_id=p.id AND m.type='video' AND m.deleted_at IS NULL LIMIT 1) AS media_url, 'video' AS media_type, " +
  "(SELECT COUNT(*) FROM reactions r WHERE r.post_id=p.id) AS reaction_count, " +
  "(SELECT COUNT(*) FROM comments c WHERE c.post_id=p.id AND c.deleted_at IS NULL) AS comment_count, " +
  "(SELECT 1 FROM reactions r WHERE r.post_id=p.id AND r.user_id=$1 LIMIT 1) AS viewer_reacted_int";
const VIDEO = "EXISTS (SELECT 1 FROM media m WHERE m.post_id=p.id AND m.type='video' AND m.deleted_at IS NULL)";
const LIVE = "p.deleted_at IS NULL AND (p.status IS NULL OR p.status='published') AND u.account_status='active'";

/* [LIKES] makes sure every reel says whether this person already liked it */
async function addViewerFlags(uid, posts) {
  try {
    const ids = (posts || []).map((p) => p.id).filter(Boolean);
    if (!ids.length) return posts;
    const got = await rows("SELECT post_id FROM reactions WHERE user_id=$1 AND post_id IN (" + ids.map((_, i) => "$" + (i + 2)).join(",") + ")", [uid].concat(ids));
    const set = new Set(got.map((r) => r.post_id));
    posts.forEach((p) => { p.viewer_has_reacted = set.has(p.id); });
  } catch (e) { console.error("[LIKES-FLAG]", e.message); }
  return posts;
}
router.get('/reels', auth, async (req, res) => {
  try {
    await gate.ensure();
    const uid = req.userId; const limit = clamp(Number(req.query.limit || 10), 1, 30);
    const now = Date.now();
    const cfg = await gate.getCfg(); const hideMs = cfg.hideMin * 60000;
    const [fol, fr, bl1, bl2, hid, seenR, ints, asig, tsig] = await Promise.all([
      rows('SELECT following_id AS id FROM follows WHERE follower_id=$1', [uid]),
      rows('SELECT CASE WHEN user_a_id=$1 THEN user_b_id ELSE user_a_id END AS id FROM friendships WHERE user_a_id=$1 OR user_b_id=$1', [uid]),
      rows('SELECT blocked_id AS id FROM blocks WHERE blocker_id=$1', [uid]),
      rows('SELECT blocker_id AS id FROM blocks WHERE blocked_id=$1', [uid]),
      rows('SELECT post_id FROM post_hides WHERE user_id=$1', [uid]),
      rows('SELECT post_id, seen_at FROM reel_seen WHERE user_id=$1 AND seen_at >= $2', [uid, new Date(now - 7 * 86400000).toISOString()]),
      rows('SELECT interest FROM user_interests WHERE user_id=$1', [uid]),
      rows("SELECT key, score FROM user_signals WHERE user_id=$1 AND kind='author'", [uid]),
      rows("SELECT key, score FROM user_signals WHERE user_id=$1 AND kind='topic'", [uid])
    ]);
    const following = new Set(fol.map((x) => x.id)), friends = new Set(fr.map((x) => x.id));
    const blocked = new Set([...bl1, ...bl2].map((x) => x.id)), hidden = new Set(hid.map((x) => x.post_id));
    const interests = new Set(ints.map((x) => x.interest));
    const aS = {}, tS = {}; asig.forEach((r) => { aS[r.key] = Number(r.score); }); tsig.forEach((r) => { tS[r.key] = Number(r.score); });
    const seenAt = {}; seenR.forEach((r) => { seenAt[r.post_id] = gate.ts(r.seen_at); });

    /* 1) dashboard boosts: everyone, nobody can skip them */
    const bz = await gate.eligible(uid, 'reels', limit, true);
    const boostIds = bz.items.map((x) => x.id);
    if (bz.debug) console.log('[BOOST-GATE] reels user=' + uid + ' ' + bz.debug);
    let boosted = [];
    if (boostIds.length) {
      const ph = boostIds.map((_, i) => '$' + (i + 2)).join(',');
      const got = await rows('SELECT ' + COLS + ', s.stage AS _stage FROM posts p JOIN users u ON u.id=p.author_id LEFT JOIN post_stats s ON s.post_id=p.id WHERE ' + LIVE + ' AND p.id IN (' + ph + ')', [uid, ...boostIds]);
      const byId = {}; got.forEach((r) => { byId[r.id] = r; });
      boosted = bz.items.map((x) => byId[x.id] ? { ...byId[x.id], _src: 'boost', _level: x.level } : null).filter(Boolean);
    }
    const taken = new Set(boosted.map((p) => p.id));

    /* 2) everything else */
    const cand = await rows(
      'SELECT ' + COLS + ', COALESCE(s.stage,0) AS _stage, s.state AS _state, COALESCE(s.nf_served,0) AS _nf, COALESCE(s.quality,0.22) AS _q, COALESCE(s.engagement,0.03) AS _e ' +
      'FROM posts p JOIN users u ON u.id=p.author_id LEFT JOIN post_stats s ON s.post_id=p.id WHERE ' + LIVE + ' AND p.author_id<>$1 AND ' + VIDEO + " AND p.created_at >= datetime('now','-30 days') ORDER BY p.created_at DESC LIMIT 600", [uid]);
    const fresh = [], recycle = [], held = [];
    for (const p of cand) {
      if (taken.has(p.id) || hidden.has(p.id) || blocked.has(p.author_id) || p.audience === 'only_me' || p.audience === 'private') continue;
      const rel = friends.has(p.author_id) ? 'friend' : following.has(p.author_id) ? 'following' : 'stranger';
      if (rel === 'stranger') {
        if (p.audience !== 'everyone') continue;
        if (p._state === 'limited' || p._state === 'removed') continue;
        const cap = STAGE_REACH[Number(p._stage)];
        if (['testing', 'boosted', 'viral'].indexOf(p._state) >= 0 && Number.isFinite(cap) && Number(p._nf) >= cap) continue;
      }
      p._rel = rel; p._t = gate.ts(p.created_at);
      const ageH = Math.max(0, (now - p._t) / 3600000);
      const aff = clamp((aS[p.author_id] || 0) + (rel === 'following' ? 0.5 : 0) + (rel === 'friend' ? 0.3 : 0), -1, 1.5);
      const top = p.category ? clamp((interests.has(p.category) ? 0.7 : 0) + (tS[p.category] || 0), -1, 1.2) : 0;
      let sc = (0.35 * aff + 0.25 * top + 0.25 * clamp(Number(p._q) / 0.5, 0, 1.5) + 0.15 * clamp(Number(p._e) / 0.1, 0, 1.5) + 0.05) * Math.pow(0.5, ageH / 36) *
        (Number(p._stage) >= 2 ? 1 + 0.12 * Number(p._stage) : 1) * (1 + Math.random() * 0.15);
      if (ageH > 72) sc *= 0.6;                       // older than 3 days is pushed down
      p._score = sc;
      const at = seenAt[p.id];
      p._at = at || 0;
      if (!at) fresh.push(p); else if (now - at >= hideMs) recycle.push(p); else held.push(p);
    }
    const L = Math.max(0, limit - boosted.length);
    const lists = {
      friend: fresh.filter((p) => p._rel === 'friend').sort((a, b) => b._t - a._t),               // newest unseen first
      following: fresh.filter((p) => p._rel === 'following').sort((a, b) => b._t - a._t),
      stranger: fresh.filter((p) => p._rel === 'stranger').sort((a, b) => b._score - a._score)
    };
    const picked = []; const count = { friend: 0, following: 0, stranger: 0 };
    while (picked.length < L) {
      let best = null, bd = -1e9;
      for (const k of Object.keys(MIX)) { if (!lists[k].length) continue; const d = MIX[k] * (picked.length + 1) - count[k]; if (d > bd) { bd = d; best = k; } }
      if (!best) break;
      picked.push(lists[best].shift()); count[best]++;
    }
    if (picked.length < L) {                       // not enough new ones: bring back old ones slowly (seen longest ago first)
      recycle.sort((a, b) => a._at - b._at);
      for (const p of recycle) { if (picked.length >= L) break; picked.push(p); }
    }
    if (cfg.neverEmpty && picked.length < L) {      /* [PLAN-B] never empty: rotate posts watched before, the one watched longest ago first */
      held.sort((a, b) => a._at - b._at);
      for (const p of held) { if (picked.length >= L) break; p._rel = p._rel + '-repeat'; picked.push(p); }
      if (picked.length < L) {                       /* still short: now and then their own videos */
        const mine = await rows('SELECT ' + COLS + ' FROM posts p JOIN users u ON u.id=p.author_id WHERE ' + LIVE + ' AND p.author_id=$1 AND ' + VIDEO + ' ORDER BY RANDOM() LIMIT 2', [uid]);
        for (const p of mine) { if (picked.length >= L) break; p._rel = 'own-repeat'; picked.push(p); }
      }
    }
    /* boosted: Viral first, High and Medium spread between the others */
    const out = gate.place(picked, boosted);

    /* 3) remember what was served (hidden for 12 hours) and count it for the viral ladder */
    const iso = new Date().toISOString();
    for (const p of out) {
      try {
        await run('INSERT INTO reel_seen (user_id, post_id, seen_at) VALUES ($1,$2,$3) ON CONFLICT(user_id, post_id) DO UPDATE SET seen_at=excluded.seen_at', [uid, p.id, iso]);
        const stranger = p._src === 'boost' || p._rel === 'stranger' || p._rel === 'stranger-repeat';
        await run('INSERT OR IGNORE INTO post_stats (post_id) VALUES ($1)', [p.id]);
        await run('UPDATE post_stats SET served = served + 1, nf_served = nf_served + $2 WHERE post_id=$1', [p.id, stranger ? 1 : 0]);
      } catch (e) { /* counting must never break reels */ }
    }
    let b2 = null; try { b2 = require('../providers/b2'); } catch (e) { }
    const posts = await Promise.all(out.map(async (row) => {
      let url = null;
      if (row.media_url) { try { url = String(row.media_url).indexOf('http') === 0 ? row.media_url : await b2.signedDownload(row.media_url, 3600); } catch (e) { console.error('[REELS-MEDIA-SIGN]', e.message); } }
      const { viewer_reacted_int, _src, _rel, _t, _score, _at, _stage, _state, _nf, _q, _e, _level, audience, ...rest } = row;
      return { ...rest, media_url: url, viewer_has_reacted: Number(viewer_reacted_int) === 1, source: _src || _rel || 'recycled' };
    }));
    await addViewerFlags(uid, posts); /* [LIKES] */
    res.json({ success: true, posts, engine: 'connecto-reels-v1', pagination: { limit, offset: Number(req.query.offset || 0), returned: posts.length } });
  } catch (e) {
    console.error('[REELS-ALGO]', e.message);
    res.status(500).json({ success: false, error: 'REELS_FAILED' });
  }
});

module.exports = { router };
