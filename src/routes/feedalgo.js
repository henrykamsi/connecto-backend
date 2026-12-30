/* =====================================================================
 * Connecto Feed Algorithm v2  ("staged distribution")
 * File: src/routes/feedalgo.js        mount: app.use("/api/v1", router)
 *       (must be mounted BEFORE the old smart-feed router so it takes over)
 *
 * How it works, in one paragraph:
 *   A new post is first shown to the author's followers/friends plus a SMALL
 *   test audience of strangers who like that kind of content. The server
 *   measures how that test audience reacts (watch time, likes, comments,
 *   shares, skips, hides, reports). If the reaction is strong the post is
 *   promoted to the next, bigger audience stage. If it is weak it stops
 *   spreading (it still reaches followers). Strong posts keep climbing until
 *   they reach the VIRAL stage. Bad reactions, reports or a warning label
 *   pull a post out of distribution.
 *
 * This is the only feed engine: the old random-mix feed was retired.
 * ===================================================================== */

const express = require("express");
const jwt = require("jsonwebtoken");
const { v4: uuidv4 } = require("uuid");
const env = require("../config/env");
const { query, run } = require("../db");
const boostGate = require("./boostgate"); /* [BOOST-GATE] */

let b2 = null;
try { b2 = require("../providers/b2"); } catch (e) { /* media signing optional */ }

const router = express.Router();

/* ---------------------------------------------------------------------
 * TUNING: every number you may want to change is here
 * ------------------------------------------------------------------- */
const CFG = {
  // Stage k may show the post to this many NON-followers in total.
  // stage 0 = test, 1 = small, 2 = growing, 3 = wide, 4 = VIRAL, 5 = mega
  STAGE_REACH: [30, 150, 600, 2500, 10000, Infinity],
  // to move up from stage k the post must have been served to this share of the cap
  ADVANCE_AFTER_SHARE: 0.8,
  // quality gate to leave stage k: pass if (watch quality >= Q[k]) OR (engagement >= E[k])
  Q: [0.20, 0.25, 0.30, 0.35, 0.40],
  E: [0.03, 0.04, 0.05, 0.06, 0.07],
  MAX_NEGATIVE_RATE: 0.25,        // (skips + hides + 3*reports) / served
  VIRAL_STAGE: 4,                 // stage at which a post counts as "viral"
  WATCH_QUALIFIED_MS: 10000,      // a view counts as "good" when watched this long (video)
  SKIP_MS: 1500,                  // watched less than this = skipped
  COMPLETE_RATIO: 0.9,            // watched 90% = completed
  BOOST_WINDOW_HOURS: 72,         // a post can be pushed to strangers for this long...
  VIRAL_WINDOW_HOURS: 168,        // ...or this long once it is viral
  REPORTS_TO_LIMIT: 3,            // this many reports stops all stranger distribution
  HIDES_TO_LIMIT: 5,
  RECENCY_HALF_LIFE_H: 18,
  RESEEN_BLOCK_HOURS: 12,         // do not show the same post again within this time
  MIX: { follow: 0.50, boosted: 0.35, explore: 0.15 },
  PRIOR_WEIGHT: 20                // new posts start with an average score, not zero
};

/* ------------------------------ helpers ------------------------------ */
function clamp(n, lo, hi) { return Math.max(lo, Math.min(hi, n)); }
function shuffle(a) { const r = [...a]; for (let i = r.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [r[i], r[j]] = [r[j], r[i]]; } return r; }
function ph(n, start = 1) { return Array.from({ length: n }, (_, i) => "$" + (i + start)).join(","); }
function enabled() { return String(process.env.FEED_V2 || "on").toLowerCase() !== "off"; }

function auth(req, res, next) {
  try {
    const h = req.headers.authorization || "";
    if (!h.startsWith("Bearer ")) return res.status(401).json({ success: false, error: "AUTH_REQUIRED" });
    const p = jwt.verify(h.slice(7), env.jwt.secret);
    req.userId = p.sub;
    next();
  } catch (e) {
    return res.status(401).json({ success: false, error: "INVALID_SESSION" });
  }
}
function softUser(req) {
  try {
    const h = req.headers.authorization || "";
    if (!h.startsWith("Bearer ")) return null;
    return jwt.verify(h.slice(7), env.jwt.secret).sub || null;
  } catch (e) { return null; }
}

/* ------------------------------ tables ------------------------------ */
let ready = null;
function ensureTables() {
  if (!ready) {
    ready = (async () => {
      await run(`CREATE TABLE IF NOT EXISTS post_stats (
        post_id TEXT PRIMARY KEY,
        stage INTEGER NOT NULL DEFAULT 0,
        state TEXT NOT NULL DEFAULT 'testing',
        served INTEGER NOT NULL DEFAULT 0,
        nf_served INTEGER NOT NULL DEFAULT 0,
        views2 INTEGER NOT NULL DEFAULT 0,
        watch10 INTEGER NOT NULL DEFAULT 0,
        completes INTEGER NOT NULL DEFAULT 0,
        skips INTEGER NOT NULL DEFAULT 0,
        hides INTEGER NOT NULL DEFAULT 0,
        watch_ms_total INTEGER NOT NULL DEFAULT 0,
        watch_events INTEGER NOT NULL DEFAULT 0,
        likes INTEGER NOT NULL DEFAULT 0,
        comments INTEGER NOT NULL DEFAULT 0,
        shares INTEGER NOT NULL DEFAULT 0,
        reports INTEGER NOT NULL DEFAULT 0,
        quality REAL NOT NULL DEFAULT 0,
        engagement REAL NOT NULL DEFAULT 0,
        negative REAL NOT NULL DEFAULT 0,
        reason TEXT,
        viral_at TEXT,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`);
      await run(`CREATE TABLE IF NOT EXISTS feed_served (
        user_id TEXT NOT NULL, post_id TEXT NOT NULL, source TEXT,
        served_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (user_id, post_id))`);
      await run(`CREATE TABLE IF NOT EXISTS post_hides (
        user_id TEXT NOT NULL, post_id TEXT NOT NULL, author_id TEXT, category TEXT,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (user_id, post_id))`);
      await run(`CREATE TABLE IF NOT EXISTS user_signals (
        user_id TEXT NOT NULL, kind TEXT NOT NULL, key TEXT NOT NULL,
        score REAL NOT NULL DEFAULT 0, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (user_id, kind, key))`);
      await run(`CREATE TABLE IF NOT EXISTS post_views (
        id TEXT PRIMARY KEY, post_id TEXT NOT NULL, user_id TEXT NOT NULL,
        viewed_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, UNIQUE(post_id, user_id))`);
      await run("CREATE INDEX IF NOT EXISTS idx_post_stats_state ON post_stats(state, stage)");
      try { await run("ALTER TABLE posts ADD COLUMN category TEXT"); } catch (e) {}
      try { await run("ALTER TABLE posts ADD COLUMN view_count INTEGER DEFAULT 0"); } catch (e) {}
      console.log("[FEED-V2] tables ready");
    })().catch((e) => { ready = null; throw e; });
  }
  return ready;
}
ensureTables().catch((e) => console.error("[FEED-V2] table init failed:", e.message));

/* ---------------------------------------------------------------------
 * 1) STAGE LOGIC (pure, easy to test)
 * ------------------------------------------------------------------- */

/** Computes quality / engagement / negative rates with a "starting average" so tiny samples are not extreme. */
function rates(s) {
  const served = Number(s.served || 0);
  const w = CFG.PRIOR_WEIGHT;
  const good = Number(s.watch10 || 0) + 0.35 * Math.max(0, Number(s.views2 || 0) - Number(s.watch10 || 0));
  const quality = (good + 0.22 * w) / (served + w);
  const eng = (Number(s.likes || 0) + 3 * Number(s.comments || 0) + 5 * Number(s.shares || 0));
  const engagement = (eng + 0.03 * w) / (served + w);
  const negative = (Number(s.skips || 0) + 2 * Number(s.hides || 0) + 3 * Number(s.reports || 0)) / (served + w);
  return { quality, engagement, negative };
}

/**
 * Decides the next stage/state of a post.
 * input: stats row + { ageHours, warned, deleted }
 * output: { stage, state, reason }
 */
function evaluate(s, ctx) {
  const stage = Number(s.stage || 0);
  const r = rates(s);

  if (ctx.deleted) return { stage, state: "removed", reason: "post deleted", ...r };
  if (ctx.warned) return { stage, state: "limited", reason: "warning label: removed from boosting", ...r };
  if (Number(s.reports || 0) >= CFG.REPORTS_TO_LIMIT) return { stage, state: "limited", reason: "too many reports", ...r };
  if (Number(s.hides || 0) >= CFG.HIDES_TO_LIMIT && r.negative > CFG.MAX_NEGATIVE_RATE) {
    return { stage, state: "limited", reason: "many people hid it", ...r };
  }

  const window = stage >= CFG.VIRAL_STAGE ? CFG.VIRAL_WINDOW_HOURS : CFG.BOOST_WINDOW_HOURS;
  if (ctx.ageHours > window) {
    return { stage, state: stage >= CFG.VIRAL_STAGE ? "viral_ended" : "contained", reason: "boost window over", ...r };
  }

  const cap = CFG.STAGE_REACH[stage];
  const tested = Number(s.nf_served || 0);
  const needed = Number.isFinite(cap) ? Math.ceil(cap * CFG.ADVANCE_AFTER_SHARE) : Infinity;

  if (stage < CFG.STAGE_REACH.length - 1 && tested >= needed) {
    const passQuality = r.quality >= CFG.Q[stage];
    const passEngage = r.engagement >= CFG.E[stage];
    if ((passQuality || passEngage) && r.negative <= CFG.MAX_NEGATIVE_RATE) {
      const next = stage + 1;
      return {
        stage: next,
        state: next >= CFG.VIRAL_STAGE ? "viral" : next >= 2 ? "boosted" : "testing",
        reason: "passed stage " + stage + " (quality " + r.quality.toFixed(2) + ", engagement " + r.engagement.toFixed(2) + ")",
        ...r
      };
    }
    if (tested >= cap) {
      return { stage, state: "contained", reason: "audience reaction was too weak to grow (quality " + r.quality.toFixed(2) + ", engagement " + r.engagement.toFixed(2) + ")", ...r };
    }
  }
  const state = stage >= CFG.VIRAL_STAGE ? "viral" : stage >= 2 ? "boosted" : "testing";
  return { stage, state, reason: s.reason || "collecting reactions", ...r };
}

const GROWING = new Set(["testing", "boosted", "viral"]);

/* ---------------------------------------------------------------------
 * 2) BACKGROUND JOB: refresh counters + move posts between stages
 * ------------------------------------------------------------------- */
async function safeRows(sql, params) { try { return (await query(sql, params)).rows; } catch (e) { return []; } }

async function tick() {
  await ensureTables();
  // new posts get a stats row
  await run(
    `INSERT OR IGNORE INTO post_stats (post_id)
     SELECT id FROM posts WHERE deleted_at IS NULL AND created_at >= datetime('now','-8 days')`
  );

  const posts = await safeRows(
    `SELECT s.*, p.created_at AS p_created, p.warning_label AS p_warn, p.deleted_at AS p_deleted
       FROM post_stats s JOIN posts p ON p.id = s.post_id
      WHERE p.created_at >= datetime('now','-8 days') ORDER BY p.created_at DESC LIMIT 3000`, []);
  if (!posts.length) return;

  const likes = {}, comments = {}, shares = {}, reports = {}, views = {};
  for (const r of await safeRows("SELECT post_id, COUNT(*) c FROM reactions WHERE created_at >= datetime('now','-9 days') GROUP BY post_id", [])) likes[r.post_id] = Number(r.c);
  for (const r of await safeRows("SELECT post_id, COUNT(*) c FROM comments WHERE deleted_at IS NULL AND created_at >= datetime('now','-9 days') GROUP BY post_id", [])) comments[r.post_id] = Number(r.c);
  for (const r of await safeRows("SELECT post_id, COUNT(*) c FROM shares GROUP BY post_id", [])) shares[r.post_id] = Number(r.c);
  /* [ADMIN-BOOST] reports table uses post_id; older shape used reported_post_id */
  for (const r of await safeRows("SELECT post_id, COUNT(*) c FROM reports WHERE post_id IS NOT NULL GROUP BY post_id", [])) reports[r.post_id] = Number(r.c);
  for (const r of await safeRows("SELECT reported_post_id AS post_id, COUNT(*) c FROM reports WHERE reported_post_id IS NOT NULL GROUP BY reported_post_id", [])) reports[r.post_id] = (reports[r.post_id] || 0) + Number(r.c);
  const adminFlags = {};
  for (const r of await safeRows("SELECT post_id, mode, stage, until FROM post_admin_flags", [])) adminFlags[r.post_id] = r;
  for (const r of await safeRows("SELECT post_id, COUNT(*) c FROM post_views GROUP BY post_id", [])) views[r.post_id] = Number(r.c);

  let moved = 0;
  for (const s of posts) {
    const merged = {
      ...s,
      likes: likes[s.post_id] || 0,
      comments: comments[s.post_id] || 0,
      shares: shares[s.post_id] || 0,
      reports: reports[s.post_id] || 0,
      views2: Math.max(Number(s.views2 || 0), views[s.post_id] || 0)
    };
    const created = new Date(String(s.p_created).replace(" ", "T") + "Z").getTime();
    const ageHours = (Date.now() - created) / 3600000;
    let out = evaluate(merged, { ageHours, warned: !!s.p_warn, deleted: !!s.p_deleted });
    const af = adminFlags[s.post_id];
    if (af && !s.p_deleted) {
      if (af.mode === "boost" && (!af.until || new Date(af.until) > new Date())) {
        out = { stage: Math.max(Number(s.stage || 0), Number(af.stage || 4)), state: Number(af.stage || 4) >= 4 ? "viral" : "boosted", reason: "boosted by Connecto admin", ...rates(merged) };
      } else if (af.mode === "limit") {
        out = { stage: Number(s.stage || 0), state: "limited", reason: "limited by Connecto admin", ...rates(merged) };
      }
    }
    if (out.stage !== Number(s.stage) || out.state !== s.state) moved++;
    await run(
      `UPDATE post_stats SET stage=$2, state=$3, reason=$4, likes=$5, comments=$6, shares=$7, reports=$8, views2=$9,
              quality=$10, engagement=$11, negative=$12,
              viral_at = CASE WHEN $3='viral' AND viral_at IS NULL THEN CURRENT_TIMESTAMP ELSE viral_at END,
              updated_at=CURRENT_TIMESTAMP
        WHERE post_id=$1`,
      [s.post_id, out.stage, out.state, out.reason, merged.likes, merged.comments, merged.shares, merged.reports,
       merged.views2, out.quality, out.engagement, out.negative]
    );
  }
  if (moved) console.log("[FEED-V2] tick: " + moved + " posts changed stage/state");
}

/* ---------------------------------------------------------------------
 * 3) SIGNALS FROM THE APP
 * ------------------------------------------------------------------- */

/**
 * POST /api/v1/posts/:id/view      body (new app): { watchedMs, durationMs }
 * A view = ONE per person per post, only after real watching:
 *   10 seconds, or 90% of the video if the video is shorter than 10 seconds.
 * Coming back and watching again NEVER adds another view.
 * Old app versions send no body: they are still counted once (set VIEW_STRICT=on to refuse them).
 */
router.post("/posts/:id/view", async (req, res) => {
  try {
    const uid = softUser(req);
    if (!uid) return res.status(401).json({ success: false, error: "AUTH_REQUIRED" });
    await ensureTables();
    const postId = req.params.id;
    const post = (await query("SELECT author_id, COALESCE(view_count,0) AS vc FROM posts WHERE id=$1 AND deleted_at IS NULL", [postId])).rows[0];
    if (!post) return res.status(404).json({ success: false, error: "NOT_FOUND" });

    const body = req.body || {};
    const hasWatch = body.watchedMs !== undefined && body.watchedMs !== null;
    if (hasWatch) {
      const watched = Math.max(0, Number(body.watchedMs) || 0);
      const dur = Math.max(0, Number(body.durationMs) || 0);
      const need = dur > 0 && dur < CFG.WATCH_QUALIFIED_MS ? dur * 0.9 : CFG.WATCH_QUALIFIED_MS;
      if (watched + 400 < need) {
        return res.json({ success: true, counted: false, reason: "too_short", viewCount: Number(post.vc) });
      }
    } else if (String(process.env.VIEW_STRICT || "off").toLowerCase() === "on") {
      return res.json({ success: true, counted: false, reason: "update_app", viewCount: Number(post.vc) });
    }
    if (post.author_id === uid) return res.json({ success: true, counted: false, reason: "own_post", viewCount: Number(post.vc) });

    const ins = await query(
      "INSERT OR IGNORE INTO post_views (id, post_id, user_id) VALUES ($1,$2,$3) RETURNING id",
      [uuidv4(), postId, uid]
    );
    if (!ins.rows.length) return res.json({ success: true, counted: false, reason: "already_counted", viewCount: Number(post.vc) });

    await run("UPDATE posts SET view_count = COALESCE(view_count,0) + 1 WHERE id=$1", [postId]);
    await run("INSERT OR IGNORE INTO post_stats (post_id) VALUES ($1)", [postId]);
    await run("UPDATE post_stats SET views2 = views2 + 1 WHERE post_id=$1", [postId]);
    res.json({ success: true, counted: true, viewCount: Number(post.vc) + 1 });
  } catch (e) {
    console.error("[FEED-V2] view:", e.message);
    res.status(500).json({ success: false, error: "VIEW_FAILED" });
  }
});

async function bump(userId, kind, key, delta) {
  if (!key) return;
  await run(
    `INSERT INTO user_signals (user_id,kind,key,score) VALUES ($1,$2,$3,$4)
     ON CONFLICT(user_id,kind,key) DO UPDATE SET score = MAX(-1, MIN(3, score*0.98 + $4)), updated_at=CURRENT_TIMESTAMP`,
    [userId, kind, key, delta]
  );
}

/**
 * POST /api/v1/feed/signals
 * { events: [ { postId, type: "watch"|"skip"|"hide"|"share", ms, duration } ] }
 * "watch" is sent when the user leaves a video/post: ms = how long they watched.
 */
async function processEvents(userId, events) {
  await ensureTables();
  let used = 0;
  for (const ev of events.slice(0, 50)) {
    const postId = String((ev && ev.postId) || "");
    if (!postId) continue;
    const p = (await query("SELECT author_id, category FROM posts WHERE id=$1 LIMIT 1", [postId])).rows[0];
    if (!p || p.author_id === userId) continue;
    await run("INSERT OR IGNORE INTO post_stats (post_id) VALUES ($1)", [postId]);
    const type = String(ev.type || "watch");
    const ms = Math.max(0, Number(ev.ms) || 0);
    const dur = Math.max(0, Number(ev.duration) || 0);

    if (type === "watch") {
      const qualified = ms >= CFG.WATCH_QUALIFIED_MS || (dur > 0 && dur < CFG.WATCH_QUALIFIED_MS * 1.5 && ms >= dur * 0.6);
      const skipped = ms < CFG.SKIP_MS;
      const complete = dur > 0 && ms >= dur * CFG.COMPLETE_RATIO;
      await run(
        `UPDATE post_stats SET watch_ms_total = watch_ms_total + $2, watch_events = watch_events + 1,
                watch10 = watch10 + $3, skips = skips + $4, completes = completes + $5 WHERE post_id=$1`,
        [postId, Math.round(ms), qualified ? 1 : 0, skipped ? 1 : 0, complete ? 1 : 0]
      );
      const d = qualified ? 0.15 : skipped ? -0.06 : 0.03;
      await bump(userId, "author", p.author_id, d);
      if (p.category) await bump(userId, "topic", p.category, d);
    } else if (type === "skip") {
      await run("UPDATE post_stats SET skips = skips + 1 WHERE post_id=$1", [postId]);
      await bump(userId, "author", p.author_id, -0.06);
    } else if (type === "hide") {
      await run("UPDATE post_stats SET hides = hides + 1 WHERE post_id=$1", [postId]);
      await run("INSERT OR IGNORE INTO post_hides (user_id,post_id,author_id,category) VALUES ($1,$2,$3,$4)", [userId, postId, p.author_id, p.category || null]);
      await bump(userId, "author", p.author_id, -0.5);
      if (p.category) await bump(userId, "topic", p.category, -0.3);
    } else if (type === "share") {
      await bump(userId, "author", p.author_id, 0.25);
    }
    used++;
  }
  return used;
}

router.post("/feed/signals", auth, async (req, res) => {
  try {
    const events = Array.isArray(req.body && req.body.events) ? req.body.events : [];
    res.json({ success: true, used: await processEvents(req.userId, events) });
  } catch (e) {
    console.error("[FEED-V2] signals:", e.message);
    res.status(500).json({ success: false, error: "SIGNALS_FAILED" });
  }
});

// "Not interested in this"
router.post("/feed/not-interested", auth, async (req, res) => {
  try {
    const used = await processEvents(req.userId, [{ postId: req.body && req.body.postId, type: "hide" }]);
    res.json({ success: true, used });
  } catch (e) {
    res.status(500).json({ success: false, error: "HIDE_FAILED" });
  }
});

/* ---------------------------------------------------------------------
 * 4) THE FEED
 * ------------------------------------------------------------------- */
const POST_COLS =
  "p.id, p.author_id, p.text, p.audience, p.comments_enabled, p.share_enabled, p.created_at, p.warning_label, p.warning_label_style, " +
  "p.category, p.is_ai_content, u.first_name, u.surname, u.username, u.profile_photo_media_id, u.is_verified AS author_verified, " +
  "(SELECT COUNT(*) FROM reactions r WHERE r.post_id=p.id) AS reaction_count, " +
  "(SELECT COUNT(*) FROM comments c WHERE c.post_id=p.id AND c.deleted_at IS NULL) AS comment_count, " +
  "COALESCE(p.view_count, 0) AS view_count, " +
  "(SELECT m.storage_key FROM media m WHERE m.post_id=p.id AND m.deleted_at IS NULL ORDER BY m.created_at ASC LIMIT 1) AS media_key, " +
  "(SELECT m.type FROM media m WHERE m.post_id=p.id AND m.deleted_at IS NULL ORDER BY m.created_at ASC LIMIT 1) AS media_type, " +
  "COALESCE(s.stage,0) AS _stage, COALESCE(s.state,'testing') AS _state, COALESCE(s.served,0) AS _served, COALESCE(s.nf_served,0) AS _nf, " +
  "COALESCE(s.quality,0.22) AS _quality, COALESCE(s.engagement,0.03) AS _eng";

const BASE_WHERE =
  "p.deleted_at IS NULL AND (p.status IS NULL OR p.status='published') AND p.author_id <> $1 " +
  "AND p.author_id NOT IN (SELECT blocked_id FROM blocks WHERE blocker_id=$1) " +
  "AND p.author_id NOT IN (SELECT blocker_id FROM blocks WHERE blocked_id=$1) " +
  "AND p.id NOT IN (SELECT post_id FROM post_hides WHERE user_id=$1)";

/* [LIKES] tells the app which posts this person already liked, so a like survives closing the app */
async function addViewerFlags(uid, posts) {
  try {
    if (!posts || !posts.length) return posts;
    const ids = posts.map((p) => p.id).filter(Boolean);
    if (!ids.length) return posts;
    const got = await safeRows("SELECT post_id FROM reactions WHERE user_id=$1 AND post_id IN (" + ph(ids.length, 2) + ")", [uid].concat(ids));
    const set = new Set(got.map((r) => r.post_id));
    posts.forEach((p) => { p.viewer_has_reacted = set.has(p.id); });
  } catch (e) { console.error("[LIKES-FLAG]", e.message); }
  return posts;
}
async function signMedia(rows) {
  return Promise.all(rows.map(async (r) => {
    let url = null;
    if (r.media_key) {
      try {
        url = String(r.media_key).indexOf("http") === 0 ? r.media_key : (b2 ? await b2.signedDownload(r.media_key, 3600) : null);
      } catch (e) { console.error("[FEED-V2-SIGN]", e.message); }
    }
    const { media_key, _stage, _state, _served, _nf, _quality, _eng, _score, ...rest } = r;
    return { ...rest, media_url: url };
  }));
}

function relevance(p, ctx) {
  const ageH = Math.max(0, (Date.now() - new Date(String(p.created_at).replace(" ", "T") + "Z").getTime()) / 3600000);
  const recency = Math.pow(0.5, ageH / CFG.RECENCY_HALF_LIFE_H);
  const aff = clamp((ctx.author[p.author_id] || 0) + (ctx.following.has(p.author_id) ? 0.5 : 0) + (ctx.friends.has(p.author_id) ? 0.3 : 0), -1, 1.5);
  const topic = p.category ? clamp((ctx.interests.has(p.category) ? 0.7 : 0) + (ctx.topic[p.category] || 0), -1, 1.2) : 0;
  const quality = clamp(Number(p._quality) / 0.5, 0, 1.5);
  const eng = clamp(Number(p._eng) / 0.1, 0, 1.5);
  const viralBoost = Number(p._stage) >= 2 ? 1 + 0.12 * Number(p._stage) : 1;
  const penalty = p._state === "limited" ? 0.25 : 1;
  const jitter = 1 + Math.random() * 0.15;
  return (0.35 * aff + 0.25 * topic + 0.25 * quality + 0.15 * eng + 0.05) * recency * viralBoost * penalty * jitter;
}

function diversify(list, limit) {
  const out = [];
  const pool = [...list];
  while (out.length < limit && pool.length) {
    let idx = pool.findIndex((p) => {
      const a = out[out.length - 1], b = out[out.length - 2];
      if (a && b && a.author_id === p.author_id && b.author_id === p.author_id) return false; // max 2 in a row per author
      if (a && b && a.media_type === p.media_type && b.media_type === p.media_type && (out[out.length - 3] || {}).media_type === p.media_type) return false;
      return true;
    });
    if (idx < 0) idx = 0;
    out.push(pool.splice(idx, 1)[0]);
  }
  return out;
}

router.get("/feed/smart", auth, async (req, res) => {
  try {
    await ensureTables();
    const uid = req.userId;
    const limit = clamp(Number(req.query.limit || 20), 1, 50);

    const fcfg = await boostGate.getCfg(); /* [PLAN-B] */
    const [fol, fr, ints, author, topic, recentServed, liked] = await Promise.all([
      safeRows("SELECT following_id AS id FROM follows WHERE follower_id=$1", [uid]),
      safeRows("SELECT CASE WHEN user_a_id=$1 THEN user_b_id ELSE user_a_id END AS id FROM friendships WHERE user_a_id=$1 OR user_b_id=$1", [uid]),
      safeRows("SELECT interest FROM user_interests WHERE user_id=$1", [uid]),
      safeRows("SELECT key, score FROM user_signals WHERE user_id=$1 AND kind='author'", [uid]),
      safeRows("SELECT key, score FROM user_signals WHERE user_id=$1 AND kind='topic'", [uid]),
      safeRows("SELECT post_id FROM feed_served WHERE user_id=$1 AND served_at > datetime('now','-" + fcfg.hideMin + " minutes')", [uid]),
      safeRows("SELECT p.author_id AS id, COUNT(*) c FROM reactions r JOIN posts p ON p.id=r.post_id WHERE r.user_id=$1 AND r.created_at > datetime('now','-30 days') GROUP BY p.author_id", [uid])
    ]);
    const ctx = {
      following: new Set(fol.map((x) => x.id)),
      friends: new Set(fr.map((x) => x.id)),
      interests: new Set(ints.map((x) => x.interest)),
      author: {}, topic: {}
    };
    author.forEach((r) => { ctx.author[r.key] = Number(r.score); });
    topic.forEach((r) => { ctx.topic[r.key] = Number(r.score); });
    liked.forEach((r) => { ctx.author[r.id] = (ctx.author[r.id] || 0) + Math.min(0.6, Number(r.c) * 0.08); });
    const seenSet = new Set(recentServed.map((x) => x.post_id));
    const close = [...new Set([...ctx.following, ...ctx.friends])];

    /* [BOOST-GATE] dashboard boosts go to everyone. The rest: 40% people you follow, 35% friends, 25% strangers */
    const bz = await boostGate.eligible(uid, "feed", limit, false);
    const room = Math.max(0, limit - bz.items.length);
    const wantFol = Math.round(room * 0.40), wantFr = Math.round(room * 0.35), wantS = Math.max(0, room - wantFol - wantFr);
    const wantB = Math.max(1, Math.round(wantS * 0.6)), wantE = Math.max(1, wantS - wantB);
    const tsx = (x) => { const t = new Date(String(x).replace(" ", "T") + (String(x).indexOf("T") >= 0 ? "" : "Z")).getTime(); return Number.isFinite(t) ? t : 0; };
    const rankFresh = (arr, src) => arr.filter((p) => !seenSet.has(p.id)).map((p) => ({ ...p, _score: tsx(p.created_at) / 1e13, source: src })).sort((a, b) => b._score - a._score);

    // A) people you follow / friends (last 3 days)
    let poolF = [];
    if (close.length) {
      const sql = "SELECT " + POST_COLS + " FROM posts p JOIN users u ON u.id=p.author_id LEFT JOIN post_stats s ON s.post_id=p.id " +
        "WHERE " + BASE_WHERE + " AND p.author_id IN (" + ph(close.length, 2) + ") AND p.created_at >= datetime('now','-3 days') " +
        "AND COALESCE(p.audience,'everyone') NOT IN ('only_me','private') ORDER BY p.created_at DESC LIMIT 150";
      poolF = await safeRows(sql, [uid, ...close]);
    }
    // B) boosted pool: posts the algorithm is currently pushing to strangers (budget not used up yet)
    const poolBsql = "SELECT " + POST_COLS + " FROM posts p JOIN users u ON u.id=p.author_id JOIN post_stats s ON s.post_id=p.id " +
      "WHERE " + BASE_WHERE + " AND s.state IN ('testing','boosted','viral') AND COALESCE(p.audience,'everyone')='everyone' " +
      "AND (p.privacy IS NULL OR p.privacy='public') AND p.created_at >= datetime('now','-7 days') " +
      "AND s.nf_served < CASE s.stage WHEN 0 THEN " + CFG.STAGE_REACH[0] + " WHEN 1 THEN " + CFG.STAGE_REACH[1] + " WHEN 2 THEN " + CFG.STAGE_REACH[2] +
      " WHEN 3 THEN " + CFG.STAGE_REACH[3] + " WHEN 4 THEN " + CFG.STAGE_REACH[4] + " ELSE 1000000000 END " +
      "ORDER BY s.stage DESC, s.updated_at DESC LIMIT 250";
    let poolB = (await safeRows(poolBsql, [uid])).filter((p) => !ctx.following.has(p.author_id) && !ctx.friends.has(p.author_id));
    // C) exploration: brand-new public posts that have no stats row yet
    const poolEsql = "SELECT " + POST_COLS + " FROM posts p JOIN users u ON u.id=p.author_id LEFT JOIN post_stats s ON s.post_id=p.id " +
      "WHERE " + BASE_WHERE + " AND s.post_id IS NULL AND COALESCE(p.audience,'everyone')='everyone' AND (p.privacy IS NULL OR p.privacy='public') " +
      "AND p.created_at >= datetime('now','-2 days') ORDER BY p.created_at DESC LIMIT 60";
    const poolE = (await safeRows(poolEsql, [uid])).filter((p) => !ctx.following.has(p.author_id) && !ctx.friends.has(p.author_id));

    // stranger budget: a post may not be pushed past its stage limit, and limited posts are never pushed
    const withinBudget = (p) => {
      if (ctx.following.has(p.author_id) || ctx.friends.has(p.author_id)) return true;
      if (p._state === "limited" || p._state === "removed") return false;
      if (GROWING.has(p._state)) {
        const cap = CFG.STAGE_REACH[Number(p._stage)];
        if (Number.isFinite(cap) && Number(p._nf) >= cap) return false;
      }
      return true;
    };
    const rank = (arr, src, fresh) => arr
      .filter((p) => withinBudget(p))
      .filter((p) => (fresh ? !seenSet.has(p.id) : true))
      .map((p) => ({ ...p, _score: relevance(p, ctx), source: src }))
      .sort((a, b) => b._score - a._score);

    const chosen = new Map();
    const take = (arr, n) => { let k = 0; for (const p of arr) { if (k >= n) break; if (!chosen.has(p.id)) { chosen.set(p.id, p); k++; } } };
    take(rankFresh(poolF.filter((p) => ctx.friends.has(p.author_id)), "friend"), wantFr);
    take(rankFresh(poolF.filter((p) => !ctx.friends.has(p.author_id)), "following"), wantFol);
    take(rank(poolB, "boosted", true), wantB);
    take(rank(poolE, "explore", true), wantE);

    // fill gaps with whatever fresh candidates remain, then (last resort) already-seen ones
    if (chosen.size < room) take(rank([...poolF, ...poolB, ...poolE], "more", true), room - chosen.size);
    if (chosen.size < room) {
      const wide = await safeRows(
        "SELECT " + POST_COLS + " FROM posts p JOIN users u ON u.id=p.author_id LEFT JOIN post_stats s ON s.post_id=p.id WHERE " + BASE_WHERE +
        " AND COALESCE(p.audience,'everyone')='everyone' AND (p.privacy IS NULL OR p.privacy='public') ORDER BY p.created_at DESC LIMIT 100", [uid]);
      take(rank(wide, "wide", true), room - chosen.size);
    }
    if (fcfg.neverEmpty && chosen.size < room) {
      take(rank([...poolF, ...poolB, ...poolE], "rewatch", false), room - chosen.size);
    }

    // order: best first, mixed so the same author/type never repeats too often
    /* [BOOST-GATE] mix followers / friends / strangers in turns, newest unseen friend and follower posts first */
    const rr = { friend: [], following: [], stranger: [] };
    [...chosen.values()].sort((a, b) => b._score - a._score).forEach((p) => { rr[p.source === "friend" ? "friend" : p.source === "following" ? "following" : "stranger"].push(p); });
    const MIXR = { friend: 0.35, following: 0.40, stranger: 0.25 }, cnt = { friend: 0, following: 0, stranger: 0 }, rrList = [];
    while (rrList.length < room) {
      let best = null, bd = -1e9;
      for (const k of Object.keys(MIXR)) { if (!rr[k].length) continue; const d = MIXR[k] * (rrList.length + 1) - cnt[k]; if (d > bd) { bd = d; best = k; } }
      if (!best) break;
      rrList.push(rr[best].shift()); cnt[best]++;
    }
    if (fcfg.neverEmpty && rrList.length < room) {   /* [PLAN-B] never empty: rotate what was watched before (oldest first), then now and then their own */
      const skip = new Set([...rrList.map((p) => p.id), ...bz.items.map((x) => x.id)]);
      const fill = await safeRows("SELECT " + POST_COLS + ", fs.served_at AS _seen FROM posts p JOIN users u ON u.id=p.author_id LEFT JOIN post_stats s ON s.post_id=p.id LEFT JOIN feed_served fs ON fs.post_id=p.id AND fs.user_id=$1 WHERE " + BASE_WHERE + " AND COALESCE(p.audience,'everyone')='everyone' AND (p.privacy IS NULL OR p.privacy='public') ORDER BY (fs.served_at IS NOT NULL), fs.served_at ASC, p.created_at DESC LIMIT 80", [uid]);
      for (const p of fill) { if (rrList.length >= room) break; if (!skip.has(p.id)) { skip.add(p.id); rrList.push({ ...p, source: "repeat" }); } }
      if (rrList.length < room) {
        const own = await safeRows("SELECT " + POST_COLS + " FROM posts p JOIN users u ON u.id=p.author_id LEFT JOIN post_stats s ON s.post_id=p.id WHERE p.author_id=$1 AND p.deleted_at IS NULL AND (p.status IS NULL OR p.status='published') ORDER BY RANDOM() LIMIT 1", [uid]);
        if (own.length && !skip.has(own[0].id)) rrList.push({ ...own[0], source: "own-repeat" });
      }
    }
    let ordered = diversify(rrList, room);
    const bset = new Set(bz.items.map((x) => x.id));
    ordered = ordered.filter((p) => !bset.has(p.id));
    const have = new Set(ordered.map((p) => p.id));
    const bids = bz.items.map((x) => x.id).filter((id) => !have.has(id));
    if (bids.length) {
      const rowsB = await safeRows("SELECT " + POST_COLS + " FROM posts p JOIN users u ON u.id=p.author_id LEFT JOIN post_stats s ON s.post_id=p.id WHERE p.id IN (" + ph(bids.length) + ")", bids);
      const byId = {}; rowsB.forEach((r) => { byId[r.id] = r; });
      const bl = bz.items.filter((x) => !have.has(x.id) && byId[x.id]).map((x) => ({ ...byId[x.id], source: "boost", _level: x.level }));
      ordered = boostGate.place(ordered, bl);
    }
    /* your own new post: shown once at the very top, then never again */
    if (Number(req.query.offset || 0) === 0) {
      const mine = await safeRows("SELECT " + POST_COLS + " FROM posts p JOIN users u ON u.id=p.author_id LEFT JOIN post_stats s ON s.post_id=p.id WHERE p.author_id=$1 AND p.deleted_at IS NULL AND (p.status IS NULL OR p.status='published') AND p.created_at >= datetime('now','-3 hours') AND p.id NOT IN (SELECT post_id FROM feed_served WHERE user_id=$1) ORDER BY p.created_at DESC LIMIT 1", [uid]);
      if (mine.length) { const nv = ordered.filter((p) => p._level >= 5).length; ordered.splice(nv, 0, { ...mine[0], source: "own" }); }
    }

    // remember what was served + spend the stranger budget
    for (const p of ordered) {
      const isStranger = !ctx.following.has(p.author_id) && !ctx.friends.has(p.author_id) && String(p.source).indexOf("own") !== 0;
      try {
        await run("INSERT INTO feed_served (user_id,post_id,source) VALUES ($1,$2,$3) ON CONFLICT(user_id,post_id) DO UPDATE SET served_at=CURRENT_TIMESTAMP, source=$3", [uid, p.id, p.source]);
        await run("INSERT OR IGNORE INTO post_stats (post_id) VALUES ($1)", [p.id]);
        await run("UPDATE post_stats SET served = served + 1, nf_served = nf_served + $2 WHERE post_id=$1", [p.id, isStranger ? 1 : 0]);
      } catch (e) { /* counting must never break the feed */ }
    }

    const signed = await signMedia(ordered);
    await addViewerFlags(uid, signed); /* [LIKES] */
    if (bz.debug) console.log("[BOOST-GATE] feed user=" + uid + " " + bz.debug);
    res.json({
      success: true,
      posts: signed,
      mix: CFG.MIX,
      engine: "connecto-feed-v2",
      emphasis: "ranked",
      pagination: { limit, offset: Number(req.query.offset || 0), returned: signed.length },
      interests_used: [...ctx.interests]
    });
  } catch (e) {
    console.error("[FEED-V2] ranking failed, serving the simple safety feed:", e.message);
    try {
      const limit = clamp(Number(req.query.limit || 20), 1, 50);
      const rows = await safeRows(
        "SELECT " + POST_COLS + " FROM posts p JOIN users u ON u.id=p.author_id LEFT JOIN post_stats s ON s.post_id=p.id WHERE " + BASE_WHERE +
        " AND COALESCE(p.audience,'everyone')='everyone' AND (p.privacy IS NULL OR p.privacy='public') ORDER BY p.created_at DESC LIMIT " + limit, [req.userId]);
      const signed = await signMedia(rows.map((r) => ({ ...r, source: "safety" })));
      await addViewerFlags(req.userId, signed); /* [LIKES] */
      res.json({ success: true, posts: signed, engine: "connecto-feed-v2-safety", emphasis: "safety", pagination: { limit, offset: 0, returned: signed.length } });
    } catch (e2) {
      res.status(500).json({ success: false, error: "FEED_FAILED" });
    }
  }
});

// Open this in a browser to see which feed engine is running: https://YOUR-RENDER-URL/api/v1/feed/engine
router.get("/feed/engine", (req, res) => {
  res.json({
    engine: "connecto-feed-v2",
    active: true,
    stages: CFG.STAGE_REACH.map((n) => (Number.isFinite(n) ? n : "unlimited")),
    viral_stage: CFG.VIRAL_STAGE,
    view_rule: "one view per person after 10 seconds (or 90% of a clip shorter than 10s)"
  });
});

/* ---------------------------------------------------------------------
 * 5) CREATOR TRANSPARENCY:  "why is my post (not) spreading?"
 * ------------------------------------------------------------------- */
router.get("/posts/:id/reach", auth, async (req, res) => {
  try {
    await ensureTables();
    const p = (await query("SELECT author_id FROM posts WHERE id=$1", [req.params.id])).rows[0];
    if (!p || p.author_id !== req.userId) return res.status(404).json({ success: false, error: "NOT_FOUND" });
    const s = (await query("SELECT * FROM post_stats WHERE post_id=$1", [req.params.id])).rows[0];
    if (!s) return res.json({ success: true, state: "new", stage: 0 });
    const cap = CFG.STAGE_REACH[Number(s.stage)];
    res.json({
      success: true,
      state: s.state, stage: Number(s.stage), viral: Number(s.stage) >= CFG.VIRAL_STAGE,
      strangers_reached: Number(s.nf_served), stage_limit: Number.isFinite(cap) ? cap : null,
      watch_quality: Number(Number(s.quality).toFixed(3)), engagement: Number(Number(s.engagement).toFixed(3)),
      negative: Number(Number(s.negative).toFixed(3)), reason: s.reason,
      next_stage_needs: Number(s.stage) < CFG.Q.length
        ? { watch_quality: CFG.Q[Number(s.stage)], or_engagement: CFG.E[Number(s.stage)], max_negative: CFG.MAX_NEGATIVE_RATE } : null
    });
  } catch (e) {
    res.status(500).json({ success: false, error: "REACH_FAILED" });
  }
});

/* ------------------------------ scheduler ------------------------------ */
if (!process.env.CONNECTO_DISABLE_CRON) {
  const a = setTimeout(() => tick().catch((e) => console.error("[FEED-V2] tick:", e.message)), 60000);
  const b = setInterval(() => tick().catch((e) => console.error("[FEED-V2] tick:", e.message)), 2 * 60 * 1000);
  [a, b].forEach((t) => t && t.unref && t.unref());
}

console.log("[FEED-V2] loaded (" + (enabled() ? "ON" : "OFF") + ")");
module.exports = { router, CFG, _test: { rates, evaluate, relevance, diversify, tick } };
