/* =====================================================================
 * Connecto Creator Program
 * File: src/routes/creator.js   (mount: app.use("/api/v1", require("./src/routes/creator").router))
 *
 *  - System-generated DAILY + WEEKLY challenges (smart templates + admin control)
 *  - Auto-check of progress, BX points, bonuses, leaderboard, push notifications
 *  - Apply for Creator (eligibility, social-link criteria, password check)
 *  - Content-monetization program: 10,000 BX in 3 weeks (+1 last-chance week), originals,
 *    account age, hours online, max skipped daily challenges
 *  - Originality fingerprint for videos
 *  - Admin API (/hq/creator/*) loaded from adminhub2.js
 * ===================================================================== */
const express = require("express");
const crypto = require("crypto");
const jwt = require("jsonwebtoken");
const bcrypt = require("bcryptjs");
const { v4: uuidv4 } = require("uuid");
const env = require("../config/env");
const { query, run } = require("../db");

let notifySvc = null;
try { notifySvc = require("../services/notifications"); } catch (e) { /* optional */ }

const router = express.Router();
const MIN = 60000, HOUR = 3600000, DAY = 86400000;
const ts = (ms) => new Date(ms).toISOString().slice(0, 19).replace("T", " ");
const s = (v, n) => (v == null ? "" : String(v).trim().slice(0, n || 200));
async function rows(sql, p) { try { return (await query(sql, p || [])).rows || []; } catch (e) { return []; } }
async function one(sql, p) { return (await rows(sql, p))[0] || null; }
const num = (v, d) => { const n = Number(v); return Number.isFinite(n) ? n : (d || 0); };
const fail = (res, code, error, message, extra) => res.status(code).json(Object.assign({ success: false, error, message }, extra || {}));
function authUser(req) {
  try {
    const h = req.headers.authorization || "";
    if (!h.startsWith("Bearer ")) return null;
    return jwt.verify(h.slice(7), env.jwt.secret).sub || null;
  } catch (e) { return null; }
}
function needAuth(req, res, next) {
  const id = authUser(req);
  if (!id) return fail(res, 401, "UNAUTHORIZED", "Please sign in again.");
  req.uid = id; next();
}

/* ------------------------------ settings (admin can change all of them) ------------------------------ */
const DEFAULT_CFG = {
  bx_target: 10000,          // BX needed for content monetization
  window_days: 21,           // 3 weeks from applying
  extra_days: 7,             // one last-chance week
  min_originals: 5,          // original posts inside the window
  min_account_days: 20,      // profile age for monetization
  min_online_hours: 250,     // total hours online
  max_failed_daily: 5,       // this many skipped daily challenges = never approved
  apply_min_account_days: 7, // before applying for Creator
  apply_min_posts: 1,
  apply_min_following: 2,
  tz_offset_min: 60,         // Africa/Lagos
  daily_count: 4,
  weekly_count: 3,
  perfect_day_bonus: 100,
  first_finish_bonus: 75,    // first 3 people to finish a challenge
  deadline_hour: 12          // daily must be done before 12:00 the next day
};
let cfgCache = { at: 0, v: null };
async function cfg() {
  if (cfgCache.v && Date.now() - cfgCache.at < 30000) return cfgCache.v;
  const out = Object.assign({}, DEFAULT_CFG);
  for (const r of await rows("SELECT k, v FROM creator_cfg")) if (r.k in out) out[r.k] = num(r.v, out[r.k]);
  cfgCache = { at: Date.now(), v: out };
  return out;
}

/* ------------------------------ tables ------------------------------ */
let ready = null;
function ensureTables() {
  if (ready) return ready;
  ready = (async () => {
    await run("CREATE TABLE IF NOT EXISTS creator_cfg (k TEXT PRIMARY KEY, v TEXT)");
    await run("CREATE TABLE IF NOT EXISTS creator_countries (name TEXT PRIMARY KEY)");
    await run("CREATE TABLE IF NOT EXISTS bx_wallet (user_id TEXT PRIMARY KEY, balance INTEGER NOT NULL DEFAULT 0, lifetime INTEGER NOT NULL DEFAULT 0, updated_at INTEGER)");
    await run("CREATE TABLE IF NOT EXISTS bx_ledger (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, amount INTEGER NOT NULL, reason TEXT, ref TEXT, created_at INTEGER NOT NULL, UNIQUE(user_id, ref))");
    await run("CREATE INDEX IF NOT EXISTS idx_bx_ledger_time ON bx_ledger(created_at)");
    await run(`CREATE TABLE IF NOT EXISTS challenge_templates (
      id TEXT PRIMARY KEY, kind TEXT NOT NULL, title TEXT NOT NULL, description TEXT, metric TEXT NOT NULL,
      target INTEGER NOT NULL DEFAULT 1, reward INTEGER NOT NULL DEFAULT 100, route TEXT, params TEXT,
      active INTEGER NOT NULL DEFAULT 1, weight INTEGER NOT NULL DEFAULT 5, once INTEGER NOT NULL DEFAULT 0,
      source TEXT NOT NULL DEFAULT 'system', created_at INTEGER)`);
    await run(`CREATE TABLE IF NOT EXISTS challenges (
      id TEXT PRIMARY KEY, user_id TEXT NOT NULL, template_id TEXT, kind TEXT NOT NULL, period_key TEXT NOT NULL,
      title TEXT NOT NULL, description TEXT, metric TEXT NOT NULL, target INTEGER NOT NULL, reward INTEGER NOT NULL,
      route TEXT, params TEXT, progress INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'open',
      period_start INTEGER NOT NULL, deadline INTEGER NOT NULL, done_at INTEGER, source TEXT, created_at INTEGER NOT NULL,
      admin_decision TEXT, admin_note TEXT, UNIQUE(user_id, template_id, period_key))`);
    await run("CREATE INDEX IF NOT EXISTS idx_challenges_user ON challenges(user_id, status, kind)");
    await run(`CREATE TABLE IF NOT EXISTS creator_applications (
      id TEXT PRIMARY KEY, user_id TEXT NOT NULL, links TEXT, country TEXT, status TEXT NOT NULL DEFAULT 'pending',
      applied_at INTEGER NOT NULL, extended INTEGER NOT NULL DEFAULT 0, window_end INTEGER NOT NULL,
      criteria TEXT, reviewed_at INTEGER, reviewer TEXT, reviewer_note TEXT, cancel_reason TEXT, qualified_at INTEGER)`);
    await run("CREATE INDEX IF NOT EXISTS idx_creator_app_user ON creator_applications(user_id, applied_at)");
    await run("CREATE TABLE IF NOT EXISTS content_fingerprints (hash TEXT PRIMARY KEY, post_id TEXT, user_id TEXT, created_at INTEGER)");
    await run("CREATE TABLE IF NOT EXISTS post_originality (post_id TEXT PRIMARY KEY, user_id TEXT, original INTEGER NOT NULL, dup_of TEXT, created_at INTEGER)");
    await run("CREATE TABLE IF NOT EXISTS user_online (user_id TEXT PRIMARY KEY, seconds INTEGER NOT NULL DEFAULT 0, last_ms INTEGER)");
    await run("CREATE TABLE IF NOT EXISTS online_days (user_id TEXT NOT NULL, day TEXT NOT NULL, PRIMARY KEY (user_id, day))");
    await run("CREATE TABLE IF NOT EXISTS creator_events (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, type TEXT NOT NULL, ref TEXT, at INTEGER NOT NULL)");
    await run("CREATE INDEX IF NOT EXISTS idx_cev ON creator_events(user_id, type, at)");
    await run("CREATE TABLE IF NOT EXISTS creator_time (user_id TEXT NOT NULL, bucket INTEGER NOT NULL, seconds INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (user_id, bucket))");
    try { await run("ALTER TABLE users ADD COLUMN monetization_enabled INTEGER NOT NULL DEFAULT 0"); } catch (e) { /* exists */ }
    await seedTemplates();
    await seedCountries();
  })().catch((e) => { ready = null; throw e; });
  return ready;
}
router.use(async (req, res, next) => { try { await ensureTables(); } catch (e) { console.error("[CREATOR] tables:", e.message); } next(); });

/* ------------------------------ templates the system picks from ------------------------------ */
const TEMPLATES = [
  // id, kind, title, description, metric, target, reward, route, params, weight, once
  ["s_photo", "daily", "Add your profile photo", "A face makes friends trust you.", "set_photo", 1, 150, "profile_photo", null, 10, 1],
  ["s_bio", "daily", "Write your bio", "Tell people who you are in one line.", "set_bio", 1, 150, "profile_bio", null, 10, 1],
  ["s_interests", "daily", "Choose your interests", "We will fill your feed with what you love.", "set_interests", 1, 150, "interests", null, 10, 1],
  ["d_post2", "daily", "Post 2 original videos or photos today", "Both must be 100% yours. Copied content does not count.", "post_original", 2, 250, "compose", null, 9, 0],
  ["d_post1", "daily", "Share 1 original post today", "Anything that is really yours.", "post_original", 1, 120, "compose", null, 6, 0],
  ["d_topic", "daily", "Create a post about: {topic}", "Make it original and make it fun.", "post_original", 1, 200, "compose", null, 4, 0],
  ["d_follow3", "daily", "Follow 3 people", "Find people who share your interests.", "follow_users", 3, 100, "friends", null, 6, 0],
  ["d_follow5v", "daily", "Follow 5 people, 1 or 2 of them verified", "Verified creators help you learn fast.", "follow_users", 5, 200, "friends", { verified: 1 }, 5, 0],
  ["d_watch", "daily", "Watch 5 reels", "Watch each one for at least 2 seconds.", "watch_post", 5, 100, "reels", null, 7, 0],
  ["d_like", "daily", "Like 5 posts", "Show some love to other creators.", "like_post", 5, 100, "home", null, 6, 0],
  ["d_comment", "daily", "Comment on 2 posts", "A kind comment goes a long way.", "comment", 2, 100, "home", null, 5, 0],
  ["d_chat", "daily", "Chat with someone you love", "Send 3 messages to a friend.", "send_message", 3, 100, "chats", null, 5, 0],
  ["d_open", "daily", "Open Connecto today", "Come say hi.", "open_app", 1, 50, "home", null, 3, 0],
  ["d_top", "daily", "Watch a post by {creator}", "See what a top creator is posting.", "watch_top", 1, 150, "post", null, 6, 0],
  ["w_posts5", "weekly", "Post 5 original posts this week", "Posting often is the fastest way to grow.", "post_original", 5, 1000, "compose", null, 10, 0],
  ["w_follow15", "weekly", "Follow 15 people this week", "Build your circle.", "follow_users", 15, 500, "friends", null, 6, 0],
  ["w_streak5", "weekly", "Open Connecto on 5 different days", "Show up and the algorithm shows you.", "open_app", 5, 500, "home", null, 8, 0],
  ["w_chat10", "weekly", "Send 10 messages to friends", "Connect with the people you love.", "send_message", 10, 400, "chats", null, 5, 0],
  ["w_watch50", "weekly", "Watch 50 reels", "Learn what people enjoy.", "watch_post", 50, 500, "reels", null, 6, 0],
  ["w_comment10", "weekly", "Comment on 10 posts", "Be part of the conversation.", "comment", 10, 400, "home", null, 5, 0],
  ["w_like30", "weekly", "Like 30 posts", "Spread the love.", "like_post", 30, 500, "home", null, 5, 0]
];
const TOPICS = ["your favourite food and why", "something you learned this week", "a place you love", "your morning routine", "a song that lifts your mood", "a talent most people don't know you have", "advice you'd give your younger self", "your favourite local snack", "how you relax after a long day", "a small win you had this week"];

async function seedTemplates() {
  for (const t of TEMPLATES) {
    await run(
      "INSERT INTO challenge_templates (id,kind,title,description,metric,target,reward,route,params,active,weight,once,source,created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,1,$10,$11,'system',$12) ON CONFLICT(id) DO NOTHING",
      [t[0], t[1], t[2], t[3], t[4], t[5], t[6], t[7], t[8] ? JSON.stringify(t[8]) : null, t[9], t[10], Date.now()]
    );
  }
}
async function seedCountries() {
  const c = await one("SELECT COUNT(*) AS n FROM creator_countries");
  if (!c || Number(c.n) === 0) await run("INSERT INTO creator_countries (name) VALUES ('Nigeria') ON CONFLICT DO NOTHING");
}

/* ------------------------------ time helpers ------------------------------ */
function dayStart(ms, off) { const d = new Date(ms + off * MIN); return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) - off * MIN; }
function weekStart(ms, off) { const d0 = dayStart(ms, off); const dow = (new Date(d0 + off * MIN).getUTCDay() + 6) % 7; return d0 - dow * DAY; }
function dayKey(ms, off) { return new Date(ms + off * MIN).toISOString().slice(0, 10); }

/* ------------------------------ wallet ------------------------------ */
async function award(uid, amount, reason, ref) {
  amount = Math.round(num(amount, 0));
  if (!amount) return false;
  ref = ref || uuidv4();
  if (await one("SELECT 1 AS x FROM bx_ledger WHERE user_id=$1 AND ref=$2", [uid, ref])) return false;
  try {
    await run("INSERT INTO bx_ledger (id,user_id,amount,reason,ref,created_at) VALUES ($1,$2,$3,$4,$5,$6)", [uuidv4(), uid, amount, reason || "", ref, Date.now()]);
  } catch (e) { return false; }   // already given (unique key)
  await run("INSERT INTO bx_wallet (user_id,balance,lifetime,updated_at) VALUES ($1,$2,$2,$3) ON CONFLICT(user_id) DO UPDATE SET balance=balance+$2, lifetime=lifetime+MAX($2,0), updated_at=$3", [uid, amount, Date.now()]);
  return true;
}
async function balanceOf(uid) { const w = await one("SELECT balance, lifetime FROM bx_wallet WHERE user_id=$1", [uid]); return { balance: num(w && w.balance), lifetime: num(w && w.lifetime) }; }
async function bxSince(uid, ms) { const r = await one("SELECT COALESCE(SUM(amount),0) AS t FROM bx_ledger WHERE user_id=$1 AND created_at>=$2", [uid, ms]); return num(r && r.t); }

async function sysNotify(userId, type, title, body, data) {
  if (!notifySvc) return false;
  try { await notifySvc.notify({ userId, type, title, body, targetType: "creator", targetId: null, data: data || {} }); return true; } catch (e) { return false; }
}

/* ------------------------------ who is a creator ------------------------------ */
/* every account must have at least ONE sign-in safety net: 2FA, recovery code or security question */
async function hasSecurity(uid) {
  try {
    const a = await one("SELECT enabled FROM user_2fa WHERE user_id=$1", [uid]);
    if (a && Number(a.enabled) === 1) return true;
  } catch (e) { /* table may not exist yet */ }
  try {
    const r = await one("SELECT rc_lookup, sq_question FROM user_recovery WHERE user_id=$1", [uid]);
    if (r && (r.rc_lookup || r.sq_question)) return true;
  } catch (e) { /* ignore */ }
  return false;
}
async function isCreator(uid) {
  const u = await one("SELECT account_type FROM users WHERE id=$1", [uid]);
  if (u && String(u.account_type) === "creator") return true;
  return !!(await one("SELECT id FROM creator_applications WHERE user_id=$1 LIMIT 1", [uid]));
}

/* ------------------------------ measuring progress ------------------------------ */
async function countSince(table, col, whereCol, uid, ms) {
  const r = await one(`SELECT COUNT(*) AS n FROM ${table} WHERE ${whereCol}=$1 AND ${col}>=$2`, [uid, ts(ms)]);
  return num(r && r.n);
}
async function isOriginalPost(postId) {
  const o = await one("SELECT original FROM post_originality WHERE post_id=$1", [postId]);
  if (o) return Number(o.original) === 1;
  // no fingerprint yet: weak check using file size + duration + dimensions (same file posted twice)
  const m = await one("SELECT size, duration, width, height, created_at FROM media WHERE post_id=$1 AND size>0 ORDER BY created_at ASC LIMIT 1", [postId]);
  if (m && num(m.size) > 0) {
    const dup = await one(
      "SELECT m.post_id FROM media m JOIN posts p ON p.id=m.post_id WHERE m.post_id<>$1 AND m.size=$2 AND COALESCE(m.duration,0)=$3 AND COALESCE(m.width,0)=$4 AND COALESCE(m.height,0)=$5 AND p.created_at < (SELECT created_at FROM posts WHERE id=$1) LIMIT 1",
      [postId, m.size, num(m.duration), num(m.width), num(m.height)]
    );
    if (dup) return false;
  }
  return true;
}
async function originalPostsSince(uid, ms, limit) {
  const ps = await rows("SELECT id FROM posts WHERE author_id=$1 AND deleted_at IS NULL AND created_at>=$2 ORDER BY created_at ASC LIMIT $3", [uid, ts(ms), limit || 60]);
  let n = 0;
  for (const p of ps) if (await isOriginalPost(p.id)) n++;
  return n;
}
async function measure(uid, ch) {
  const since = Number(ch.period_start);
  const p = (() => { try { return ch.params ? JSON.parse(ch.params) : {}; } catch (e) { return {}; } })();
  switch (ch.metric) {
    case "post_original": return originalPostsSince(uid, since, 40);
    case "follow_users": {
      const total = await countSince("follows", "created_at", "follower_id", uid, since);
      if (p.verified) {
        const v = await one("SELECT COUNT(*) AS n FROM follows f JOIN users u ON u.id=f.following_id WHERE f.follower_id=$1 AND f.created_at>=$2 AND COALESCE(u.is_verified,0)=1", [uid, ts(since)]);
        if (num(v && v.n) < Number(p.verified)) return Math.min(total, Number(ch.target) - 1);
      }
      return total;
    }
    case "watch_post": {
      const db = await countSince("post_views", "viewed_at", "user_id", uid, since);
      const ev = await one("SELECT COUNT(DISTINCT ref) AS n FROM creator_events WHERE user_id=$1 AND type='watch' AND at>=$2", [uid, since]);
      return Math.max(db, num(ev && ev.n));
    }
    case "spend_time": {
      const r = await one("SELECT COALESCE(SUM(seconds),0) AS t FROM creator_time WHERE user_id=$1 AND bucket>=$2", [uid, Math.floor(since / 300000) * 300000]);
      return Math.floor(num(r && r.t) / 60);
    }
    case "like_post": return countSince("reactions", "created_at", "user_id", uid, since);
    case "comment": return countSince("comments", "created_at", "author_id", uid, since);
    case "send_message": return countSince("messages", "sent_at", "sender_id", uid, since);
    case "open_app": { const r = await one("SELECT COUNT(*) AS n FROM online_days WHERE user_id=$1 AND day>=$2", [uid, dayKey(since, (await cfg()).tz_offset_min)]); return num(r && r.n); }
    case "set_photo": { const u = await one("SELECT profile_photo_media_id AS v FROM users WHERE id=$1", [uid]); return u && u.v ? 1 : 0; }
    case "set_bio": { const u = await one("SELECT bio AS v FROM users WHERE id=$1", [uid]); return u && String(u.v || "").trim().length >= 3 ? 1 : 0; }
    case "set_interests": { const r = await one("SELECT COUNT(*) AS n FROM user_interests WHERE user_id=$1", [uid]); return num(r && r.n) >= 1 ? 1 : 0; }
    case "watch_top": {
      if (p.postId) { const r = await one("SELECT COUNT(*) AS n FROM post_views WHERE user_id=$1 AND post_id=$2", [uid, p.postId]); if (num(r && r.n) > 0) return 1; }
      if (p.authorId) { const r = await one("SELECT COUNT(*) AS n FROM post_views v JOIN posts po ON po.id=v.post_id WHERE v.user_id=$1 AND po.author_id=$2 AND v.viewed_at>=$3", [uid, p.authorId, ts(since)]); return num(r && r.n) > 0 ? 1 : 0; }
      return 0;
    }
    default: return 0;
  }
}

/* ------------------------------ generating challenges ------------------------------ */
function pickWeighted(list, n) {
  const pool = list.slice(); const out = [];
  while (out.length < n && pool.length) {
    const total = pool.reduce((a, t) => a + Math.max(0.01, num(t.weight, 5)), 0);
    let r = Math.random() * total, idx = 0;
    for (; idx < pool.length; idx++) { r -= Math.max(0.01, num(pool[idx].weight, 5)); if (r <= 0) break; }
    out.push(pool.splice(Math.min(idx, pool.length - 1), 1)[0]);
  }
  return out;
}
async function topCreatorFor(uid) {
  let cands = await rows("SELECT u.id, u.first_name, u.username, (SELECT COUNT(*) FROM follows f WHERE f.following_id=u.id) AS fc FROM users u WHERE u.id<>$1 AND COALESCE(u.is_verified,0)=1 AND COALESCE(u.account_status,'active')='active' ORDER BY fc DESC LIMIT 10", [uid]);
  if (!cands.length) cands = await rows("SELECT u.id, u.first_name, u.username, (SELECT COUNT(*) FROM follows f WHERE f.following_id=u.id) AS fc FROM users u WHERE u.id<>$1 AND COALESCE(u.account_status,'active')='active' ORDER BY fc DESC LIMIT 10", [uid]);
  if (!cands.length) return null;
  const c = cands[Math.floor(Math.random() * Math.min(5, cands.length))];
  let post = await one("SELECT id FROM posts WHERE author_id=$1 AND deleted_at IS NULL ORDER BY COALESCE(view_count,0) DESC, created_at DESC LIMIT 1", [c.id]);
  if (!post) post = await one("SELECT id FROM posts WHERE author_id=$1 AND deleted_at IS NULL ORDER BY created_at DESC LIMIT 1", [c.id]);
  if (!post) return null;
  return { authorId: c.id, name: c.first_name || c.username || "a top creator", postId: post.id };
}
async function insertChallenge(uid, t, kind, periodKey, periodStart, deadline, extra) {
  let title = t.title, params = t.params ? (() => { try { return JSON.parse(t.params); } catch (e) { return {}; } })() : {};
  if (extra) { Object.assign(params, extra.params || {}); if (extra.topic) title = title.replace("{topic}", extra.topic); if (extra.creator) title = title.replace("{creator}", extra.creator); }
  let route = t.route;
  if (route === "post" && params.postId) route = "post:" + params.postId;
  const id = uuidv4();
  await run(
    `INSERT INTO challenges (id,user_id,template_id,kind,period_key,title,description,metric,target,reward,route,params,progress,status,period_start,deadline,source,created_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,0,'open',$13,$14,$15,$16) ON CONFLICT(user_id, template_id, period_key) DO NOTHING`,
    [id, uid, t.id, kind, periodKey, title.replace("{topic}", "anything you love").replace("{creator}", "a top creator"), t.description || "", t.metric, num(t.target, 1), num(t.reward, 100), route, JSON.stringify(params), periodStart, deadline, t.source || "system", Date.now()]
  );
  return id;
}
/** Make sure today's daily + this week's weekly challenges exist for this creator. Returns how many were created. */
async function ensureChallenges(uid) {
  const C = await cfg(), now = Date.now(), off = C.tz_offset_min;
  let created = 0;
  const dStart = dayStart(now, off), dKey = dayKey(now, off);
  const wStart = weekStart(now, off), wKey = "W" + dayKey(wStart, off);
  const haveDaily = (await one("SELECT v FROM creator_cfg WHERE k=$1", ["gen:" + uid + ":" + dKey])) ||
    (num((await one("SELECT COUNT(*) AS n FROM challenges WHERE user_id=$1 AND kind='daily' AND period_key=$2 AND source IN ('system','admin')", [uid, dKey]))?.n) > 0 ? { v: 1 } : null);
  if (!haveDaily) {
    await run("INSERT INTO creator_cfg (k,v) VALUES ($1,'1') ON CONFLICT(k) DO NOTHING", ["gen:" + uid + ":" + dKey]);
    const all = await rows("SELECT * FROM challenge_templates WHERE kind='daily' AND active=1");
    const u = await one("SELECT created_at FROM users WHERE id=$1", [uid]);
    const ageDays = u ? (now - new Date(String(u.created_at).replace(" ", "T") + "Z").getTime()) / DAY : 99;
    const chosen = [];
    // 1) one-time setup tasks the user has not finished yet (max 2 a day)
    const setups = [];
    for (const t of all.filter((x) => Number(x.once) === 1)) {
      const done = await measure(uid, { metric: t.metric, period_start: 0, params: t.params });
      if (!done) setups.push(t);
    }
    chosen.push(...setups.slice(0, 2));
    // 2) the built-in posting task (new accounts: 2 original posts a day)
    const SYS_POST = ["d_post2", "d_post1", "d_topic"];
    const postT = all.find((x) => x.id === (ageDays < 14 ? "d_post2" : (Math.random() < 0.4 ? "d_topic" : "d_post1")));
    if (postT) chosen.push(postT);
    // 3) everything else by CHANCE %: 100 = every creator, every day; 0 = never picked by the system
    const used = new Set(chosen.map((x) => x.id));
    const rest = all.filter((x) => Number(x.once) !== 1 && !used.has(x.id) && !SYS_POST.includes(x.id) && num(x.weight, 5) > 0);
    const always = rest.filter((x) => num(x.weight, 5) >= 100);
    const optional = rest.filter((x) => num(x.weight, 5) < 100);
    chosen.push(...always);
    chosen.push(...pickWeighted(optional, Math.max(0, C.daily_count + 1 - chosen.length)));
    for (const t of chosen) {
      const extra = {};
      if (t.id === "d_topic") extra.topic = TOPICS[Math.floor(Math.random() * TOPICS.length)];
      if (t.metric === "watch_top") {
        const top = await topCreatorFor(uid);
        if (!top) continue;
        extra.creator = top.name; extra.params = { authorId: top.authorId, postId: top.postId };
      }
      const deadline = dStart + DAY + C.deadline_hour * HOUR;
      await insertChallenge(uid, t, "daily", dKey, dStart, deadline, extra); created++;
    }
  }
  const haveWeekly = (await one("SELECT v FROM creator_cfg WHERE k=$1", ["gen:" + uid + ":" + wKey])) ||
    (num((await one("SELECT COUNT(*) AS n FROM challenges WHERE user_id=$1 AND kind='weekly' AND period_key=$2 AND source IN ('system','admin')", [uid, wKey]))?.n) > 0 ? { v: 1 } : null);
  if (!haveWeekly) {
    await run("INSERT INTO creator_cfg (k,v) VALUES ($1,'1') ON CONFLICT(k) DO NOTHING", ["gen:" + uid + ":" + wKey]);
    const all = await rows("SELECT * FROM challenge_templates WHERE kind='weekly' AND active=1");
    const must = all.filter((x) => x.id === "w_posts5");
    const rest = all.filter((x) => x.id !== "w_posts5" && num(x.weight, 5) > 0);
    const always = rest.filter((x) => num(x.weight, 5) >= 100);
    const chosen = must.concat(always, pickWeighted(rest.filter((x) => num(x.weight, 5) < 100), Math.max(0, C.weekly_count - must.length - always.length)));
    for (const t of chosen) { await insertChallenge(uid, t, "weekly", wKey, wStart, wStart + 7 * DAY + C.deadline_hour * HOUR, null); created++; }
  }
  return created;
}

/** Check open challenges, finish the done ones, mark late ones as missed. */
async function refresh(uid) {
  const C = await cfg(), now = Date.now(), completed = [];
  const open = await rows("SELECT * FROM challenges WHERE user_id=$1 AND status='open'", [uid]);
  for (const ch of open) {
    let prog = Number(ch.progress);
    try { prog = await measure(uid, ch); } catch (e) { /* keep old */ }
    if (prog >= Number(ch.target)) {
      await run("UPDATE challenges SET progress=$2, status='done', done_at=$3 WHERE id=$1 AND status='open'", [ch.id, Number(ch.target), now]);
      completed.push({ id: ch.id, title: ch.title, reward: Number(ch.reward) });
      await award(uid, ch.reward, "Challenge: " + ch.title, "ch:" + ch.id);
      // first three people to finish this challenge get a bonus
      const firsts = await one("SELECT COUNT(*) AS n FROM challenges WHERE template_id=$1 AND period_key=$2 AND status='done' AND done_at<=$3", [ch.template_id, ch.period_key, now]);
      if (num(firsts && firsts.n) <= 3 && C.first_finish_bonus > 0) {
        if (await award(uid, C.first_finish_bonus, "First to finish: " + ch.title, "first:" + ch.id)) await sysNotify(uid, "SYSTEM_CHALLENGE", "⚡ First to finish!", "You were one of the first to finish \"" + ch.title + "\". +" + C.first_finish_bonus + " BX bonus.", { route: "challenges" });
      }
      await sysNotify(uid, "SYSTEM_CHALLENGE", "Challenge done ✅", "\"" + ch.title + "\" is complete. +" + ch.reward + " BX added to your balance.", { route: "challenges", bx: String(ch.reward) });
    } else if (now > Number(ch.deadline)) {
      await run("UPDATE challenges SET progress=$2, status='missed' WHERE id=$1 AND status='open'", [ch.id, prog]);
    } else if (prog !== Number(ch.progress)) {
      await run("UPDATE challenges SET progress=$2 WHERE id=$1", [ch.id, prog]);
    }
  }
  // perfect day: every daily of a day finished -> bonus
  const days = await rows("SELECT period_key, COUNT(*) AS n, SUM(CASE WHEN status='done' THEN 1 ELSE 0 END) AS d FROM challenges WHERE user_id=$1 AND kind='daily' GROUP BY period_key ORDER BY period_key DESC LIMIT 3", [uid]);
  for (const d of days) {
    if (num(d.n) >= 3 && num(d.n) === num(d.d) && C.perfect_day_bonus > 0) {
      if (await award(uid, C.perfect_day_bonus, "Perfect day " + d.period_key, "perfect:" + d.period_key))
        await sysNotify(uid, "SYSTEM_CHALLENGE", "🌟 Perfect day!", "You finished every daily challenge. +" + C.perfect_day_bonus + " BX bonus.", { route: "challenges" });
    }
  }
  return completed;
}
/* instant check after something the user just did (like, watch, comment, post...) - never slows the request down */
const lastFast = new Map();
async function fastRefresh(uid) {
  try {
    const t = Date.now();
    if (t - (lastFast.get(uid) || 0) < 400) return [];
    lastFast.set(uid, t);
    if (lastFast.size > 5000) lastFast.clear();
    const has = await one("SELECT 1 AS x FROM challenges WHERE user_id=$1 AND status='open' LIMIT 1", [uid]);
    if (!has) return [];
    return await refresh(uid);
  } catch (e) { return []; }
}

function view(ch) {
  const pct = Math.max(0, Math.min(100, Math.round((num(ch.progress) / Math.max(1, num(ch.target, 1))) * 100)));
  return { id: ch.id, kind: ch.kind, title: ch.title, description: ch.description, target: num(ch.target), progress: Math.min(num(ch.progress), num(ch.target)), percent: pct, remainingPercent: 100 - pct, reward: num(ch.reward), route: ch.route, metric: ch.metric, status: ch.status, deadline: num(ch.deadline), done: ch.status === "done" };
}

/* ------------------------------ screen content the admin edits ------------------------------ */
const DEFAULT_CONTENT = {
  header: { text: "Creator Challenges", bg: "#1877F2", fg: "#FFFFFF" },
  title: "Earn BX every day",
  description: "Finish your daily and weekly challenges to earn BX. BX is what unlocks content monetization.",
  readMore: {
    label: "Read more",
    text: "Challenges never stop. Even after you are approved for content monetization, your daily and weekly challenges keep coming. Skipping too many of them can turn monetization off again. The BX target you reach is what makes you eligible; staying active is what keeps you eligible."
  },
  buttons: [{ label: "How it works", url: "app:how", bg: "#E7F0FF", fg: "#1877F2" }]
};
async function getContent() {
  const r = await one("SELECT v FROM creator_cfg WHERE k='screen_content'");
  let c = {};
  try { c = r && r.v ? JSON.parse(r.v) : {}; } catch (e) { c = {}; }
  return {
    header: Object.assign({}, DEFAULT_CONTENT.header, c.header || {}),
    title: c.title != null ? c.title : DEFAULT_CONTENT.title,
    description: c.description != null ? c.description : DEFAULT_CONTENT.description,
    readMore: Object.assign({}, DEFAULT_CONTENT.readMore, c.readMore || {}),
    buttons: Array.isArray(c.buttons) ? c.buttons.slice(0, 6) : DEFAULT_CONTENT.buttons
  };
}
/* ------------------------------ keeping monetization ------------------------------ */
async function upkeepFor(uid, C) {
  const app = await one("SELECT * FROM creator_applications WHERE user_id=$1 ORDER BY applied_at DESC LIMIT 1", [uid]);
  const approved = !!(app && app.status === "approved");
  const since = Date.now() - C.window_days * DAY;
  const skipped = num((await one("SELECT COUNT(*) AS n FROM challenges WHERE user_id=$1 AND kind='daily' AND status='missed' AND deadline>=$2 AND COALESCE(admin_decision,'')<>'excused'", [uid, since]))?.n);
  return { approved, revoked: !!(app && app.status === "revoked"), skipped, maxSkipped: C.max_failed_daily, windowDays: C.window_days,
    text: approved ? `Monetization stays on only while you keep doing your challenges. You have skipped ${skipped} of ${C.max_failed_daily} allowed daily challenges in the last ${C.window_days} days.` : null };
}
async function upkeep() {
  const C = await cfg();
  const apps = await rows("SELECT * FROM creator_applications WHERE status='approved' LIMIT 2000");
  for (const a of apps) {
    try {
      const u = await upkeepFor(a.user_id, C);
      if (u.skipped >= C.max_failed_daily) {
        const reason = `You skipped ${u.skipped} daily challenges in ${C.window_days} days, so content monetization was turned off. You can apply again.`;
        await run("UPDATE creator_applications SET status='revoked', cancel_reason=$2 WHERE id=$1 AND status='approved'", [a.id, reason]);
        try { await run("UPDATE users SET monetization_enabled=0 WHERE id=$1", [a.user_id]); } catch (e) { /* ignore */ }
        await sysNotify(a.user_id, "SYSTEM_CREATOR", "Content monetization turned off", reason, { route: "creator_apply" });
      } else if (u.skipped === C.max_failed_daily - 1 && C.max_failed_daily > 1) {
        const k = "warn:" + a.user_id + ":" + u.skipped;
        if (!(await one("SELECT v FROM creator_cfg WHERE k=$1", [k]))) {
          await run("INSERT INTO creator_cfg (k,v) VALUES ($1,'1') ON CONFLICT(k) DO NOTHING", [k]);
          await sysNotify(a.user_id, "SYSTEM_CREATOR", "⚠️ One more skipped challenge", "Your content monetization will be turned off if you skip one more daily challenge. Open Challenges now.", { route: "challenges" });
        }
      }
    } catch (e) { /* next */ }
  }
}
async function isBadge(uid) {
  const u = await one("SELECT monetization_enabled FROM users WHERE id=$1", [uid]);
  if (u && Number(u.monetization_enabled) === 1) return true;
  return !!(await one("SELECT id FROM creator_applications WHERE user_id=$1 AND status='approved' LIMIT 1", [uid]));
}
router.get("/creator/badge/:id", async (req, res) => { try { res.json({ success: true, creator: await isBadge(req.params.id) }); } catch (e) { res.json({ success: true, creator: false }); } });
router.post("/creator/badges", async (req, res) => {
  try {
    const ids = (Array.isArray(req.body && req.body.ids) ? req.body.ids : []).map((x) => String(x)).slice(0, 100), out = [];
    for (const id of ids) if (await isBadge(id)) out.push(id);
    res.json({ success: true, creators: out });
  } catch (e) { res.json({ success: true, creators: [] }); }
});
/* public: what the Challenges screen header / text / buttons look like (edited from the dashboard) */
router.get("/creator/content", async (req, res) => { try { res.json({ success: true, content: await getContent() }); } catch (e) { res.json({ success: true, content: DEFAULT_CONTENT }); } });

/* the app reports something that the server cannot see by itself (watching a reel for 2 seconds) */
router.post("/creator/event", needAuth, async (req, res) => {
  try {
    const b = req.body || {}, type = s(b.type, 20), ref = s(b.postId || b.ref, 80), ms = num(b.ms, 0);
    if (type === "watch" && ref && ms >= 2000) {
      const dup = await one("SELECT 1 AS x FROM creator_events WHERE user_id=$1 AND type='watch' AND ref=$2 AND at>=$3", [req.uid, ref, Date.now() - 60000]);
      if (!dup) await run("INSERT INTO creator_events (id,user_id,type,ref,at) VALUES ($1,$2,'watch',$3,$4)", [uuidv4(), req.uid, ref, Date.now()]);
    }
    const completed = await refresh(req.uid);
    res.json({ success: true, completed });
  } catch (e) { res.json({ success: true, completed: [] }); }
});
/* things the server sees by itself: react to them the moment they happen */
router.use(async (req, res, next) => {
  try {
    const m = req.method;
    if (m === "GET" || m === "OPTIONS" || m === "HEAD") return next();
    const pth = req.path;
    const hit = /^\/posts$/.test(pth) || /\/(react|reacts|reaction|reactions|like|likes)(\/|$)/.test(pth) || /\/comments?$/.test(pth) || /\/follow$/.test(pth) || /^\/(messages|chat\/messages)$/.test(pth) || /\/messages$/.test(pth) || /^\/posts\/[^/]+\/view$/.test(pth);
    if (!hit) return next();
    const uid = authUser(req);
    if (!uid) return next();
    if (/^\/posts\/[^/]+\/view$/.test(pth) && m === "POST") {
      const wm = num(req.body && req.body.watchedMs, 0), id = req.params && req.params.id ? req.params.id : pth.split("/")[2];
      if (wm >= 2000) { try { await ensureTables(); await run("INSERT INTO creator_events (id,user_id,type,ref,at) VALUES ($1,$2,'watch',$3,$4)", [uuidv4(), uid, id, Date.now()]); } catch (e) { /* ignore */ } }
    }
    res.on("finish", () => { if (res.statusCode < 400) setTimeout(() => { fastRefresh(uid); }, 150); });
  } catch (e) { /* never block */ }
  next();
});

/* ------------------------------ user endpoints: challenges ------------------------------ */
router.get("/creator/challenges", needAuth, async (req, res) => {
  try {
    if (!(await isCreator(req.uid))) return res.json({ success: true, enabled: false, message: "Challenges are for Creator accounts." });
    if (!(await hasSecurity(req.uid))) return res.json({ success: true, enabled: false, needsSecurity: true, message: "Turn on two-step verification, a recovery code or a security question in Settings > Security to use Challenges." });
    await ensureChallenges(req.uid);
    await refresh(req.uid);
    const C = await cfg(), now = Date.now(), off = C.tz_offset_min;
    const dKey = dayKey(now, off), wKey = "W" + dayKey(weekStart(now, off), off);
    const daily = (await rows("SELECT * FROM challenges WHERE user_id=$1 AND kind='daily' AND (period_key=$2 OR (source='given' AND status='open')) ORDER BY status DESC, reward DESC", [req.uid, dKey])).map(view);
    const weekly = (await rows("SELECT * FROM challenges WHERE user_id=$1 AND kind='weekly' AND (period_key=$2 OR (source='given' AND status='open')) ORDER BY status DESC, reward DESC", [req.uid, wKey])).map(view);
    const wallet = await balanceOf(req.uid);
    const wEnd = weekStart(now, off) + 7 * DAY;
    const app = await one("SELECT * FROM creator_applications WHERE user_id=$1 ORDER BY applied_at DESC LIMIT 1", [req.uid]);
    res.json({
      success: true, enabled: true, bx: wallet.balance, bxTarget: C.bx_target,
      daily, weekly, weeklyDaysLeft: Math.max(0, Math.ceil((wEnd - now) / DAY)),
      dailyResetsAt: dayStart(now, off) + DAY + C.deadline_hour * HOUR,
      hasApplication: !!app, applicationStatus: app ? app.status : null,
      dailyEndsAt: dayStart(now, off) + DAY + C.deadline_hour * HOUR, weeklyEndsAt: wEnd + C.deadline_hour * HOUR - 0,
      serverNow: now, approved: !!(app && app.status === "approved"),
      upkeep: await upkeepFor(req.uid, C),
      content: await getContent()
    });
  } catch (e) { console.error("[CREATOR] challenges:", e.message); fail(res, 500, "SERVER", "Something went wrong. Please try again."); }
});

router.get("/creator/leaderboard", needAuth, async (req, res) => {
  try {
    const C = await cfg(), scope = req.query.scope === "all" ? "all" : "week";
    const since = scope === "all" ? 0 : weekStart(Date.now(), C.tz_offset_min);
    const top = await rows(
      `SELECT l.user_id, SUM(l.amount) AS bx, u.first_name, u.surname, u.username, u.profile_photo_media_id AS photo, COALESCE(u.is_verified,0) AS verified
       FROM bx_ledger l JOIN users u ON u.id=l.user_id WHERE l.created_at>=$1 GROUP BY l.user_id ORDER BY bx DESC LIMIT 50`, [since]);
    const list = top.map((r, i) => ({ rank: i + 1, userId: r.user_id, name: [r.first_name, r.surname].filter(Boolean).join(" ") || r.username, username: r.username, photo: r.photo || null, verified: Number(r.verified) === 1, bx: num(r.bx), me: r.user_id === req.uid }));
    let me = list.find((x) => x.me);
    if (!me) {
      const mine = await bxSince(req.uid, since);
      const ahead = await one("SELECT COUNT(*) AS n FROM (SELECT user_id, SUM(amount) AS t FROM bx_ledger WHERE created_at>=$1 GROUP BY user_id) WHERE t>$2", [since, mine]);
      me = { rank: num(ahead && ahead.n) + 1, bx: mine, me: true };
    }
    res.json({ success: true, scope, leaderboard: list, me });
  } catch (e) { fail(res, 500, "SERVER", "Something went wrong."); }
});

router.get("/creator/wallet", needAuth, async (req, res) => {
  try {
    const w = await balanceOf(req.uid);
    const hist = await rows("SELECT amount, reason, created_at FROM bx_ledger WHERE user_id=$1 ORDER BY created_at DESC LIMIT 50", [req.uid]);
    res.json({ success: true, ...w, history: hist });
  } catch (e) { fail(res, 500, "SERVER", "Something went wrong."); }
});

/* ------------------------------ originality fingerprint ------------------------------ */
router.post("/creator/fingerprint", needAuth, async (req, res) => {
  try {
    const postId = s(req.body && req.body.postId, 80), hash = s(req.body && req.body.hash, 128).toLowerCase();
    if (!postId || !/^[a-f0-9]{32,128}$/.test(hash)) return fail(res, 400, "BAD_INPUT", "Missing fingerprint.");
    const post = await one("SELECT id, author_id FROM posts WHERE id=$1", [postId]);
    if (!post || post.author_id !== req.uid) return fail(res, 404, "NOT_FOUND", "We could not find that post.");
    const ex = await one("SELECT post_id, user_id FROM content_fingerprints WHERE hash=$1", [hash]);
    if (ex && ex.post_id !== postId) {
      await run("INSERT INTO post_originality (post_id,user_id,original,dup_of,created_at) VALUES ($1,$2,0,$3,$4) ON CONFLICT(post_id) DO UPDATE SET original=0, dup_of=$3", [postId, req.uid, ex.post_id, Date.now()]);
      return res.json({ success: true, original: false, message: "This video was already posted on Connecto, so it will not count as original." });
    }
    await run("INSERT INTO content_fingerprints (hash,post_id,user_id,created_at) VALUES ($1,$2,$3,$4) ON CONFLICT(hash) DO NOTHING", [hash, postId, req.uid, Date.now()]);
    await run("INSERT INTO post_originality (post_id,user_id,original,created_at) VALUES ($1,$2,1,$3) ON CONFLICT(post_id) DO UPDATE SET original=1", [postId, req.uid, Date.now()]);
    res.json({ success: true, original: true });
  } catch (e) { fail(res, 500, "SERVER", "Something went wrong."); }
});

/* ------------------------------ online time (hooked onto the existing presence ping) ------------------------------ */
router.use(["/presence/ping", "/track"], async (req, res, next) => {
  try {
    const uid = authUser(req);
    if (uid && req.method === "POST" && !(req.body && req.body.state === "off")) {
      const now = Date.now(), off = (await cfg()).tz_offset_min;
      const r = await one("SELECT seconds, last_ms FROM user_online WHERE user_id=$1", [uid]);
      let add = 0;
      if (r && r.last_ms && now - Number(r.last_ms) <= 120000) add = Math.round((now - Number(r.last_ms)) / 1000);
      await run("INSERT INTO user_online (user_id,seconds,last_ms) VALUES ($1,$2,$3) ON CONFLICT(user_id) DO UPDATE SET seconds=seconds+$2, last_ms=$3", [uid, add, now]);
      await run("INSERT INTO online_days (user_id, day) VALUES ($1,$2) ON CONFLICT DO NOTHING", [uid, dayKey(now, off)]);
      if (add > 0) await run("INSERT INTO creator_time (user_id,bucket,seconds) VALUES ($1,$2,$3) ON CONFLICT(user_id,bucket) DO UPDATE SET seconds=seconds+$3", [uid, Math.floor(now / 300000) * 300000, add]);
      res.on("finish", () => { setTimeout(() => { fastRefresh(uid); }, 100); });
    }
  } catch (e) { /* never block the ping */ }
  next();
});

/* ------------------------------ apply for creator ------------------------------ */
const LINK_RULES = {
  tiktok: /^(https?:\/\/)?(www\.|vm\.)?tiktok\.com\/@?[\w.\-]+/i,
  facebook: /^(https?:\/\/)?(www\.|m\.|web\.)?(facebook\.com|fb\.com)\/.+/i,
  instagram: /^(https?:\/\/)?(www\.)?instagram\.com\/[\w.\-]+/i,
  x: /^(https?:\/\/)?(www\.)?(x\.com|twitter\.com)\/[\w.\-]+/i,
  youtube: /^(https?:\/\/)?(www\.|m\.)?youtube\.com\/(@|c\/|channel\/|user\/)[\w.\-]+/i
};
const SOCIAL_CRITERIA = [
  "Your profile photo must be on the account.",
  "Your name (full name, or at least your surname) must be on the profile.",
  "The account must have posted a good amount of content.",
  "The account must have at least 10 followers."
];
/* [COUNTRY-MATCH] */
const normC = (x) => String(x || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/&/g, " and ").replace(/[^a-z0-9]+/g, " ").replace(/\bthe\b/g, " ").replace(/\s+/g, " ").trim();
const C_ALIAS = { "ivory coast": "cote d ivoire", "czech republic": "czechia", "swaziland": "eswatini", "burma": "myanmar", "usa": "united states", "us": "united states", "united states of america": "united states", "uk": "united kingdom", "great britain": "united kingdom", "england": "united kingdom", "uae": "united arab emirates", "holland": "netherlands", "cape verde": "cabo verde", "east timor": "timor leste", "republic of the congo": "congo", "democratic republic of the congo": "dr congo", "korea republic of": "south korea", "republic of korea": "south korea", "turkiye": "turkey" };
const cKey = (x) => { const k = normC(x); return C_ALIAS[k] || k; };
function countryKeys(v) {
  const out = new Set(); const raw = String(v || "").trim(); if (!raw) return out;
  const parts = [raw]; if (raw.indexOf(",") >= 0) parts.push(raw.split(",").pop());
  for (const p0 of parts) {
    const p = p0.trim(); if (!p) continue;
    out.add(cKey(p));
    if (/^[A-Za-z]{2}$/.test(p)) { try { const nm = new Intl.DisplayNames(["en"], { type: "region" }).of(p.toUpperCase()); if (nm) out.add(cKey(nm)); } catch (e) { /* ignore */ } }
  }
  return out;
}
async function countryIsEligible(u) {
  if (!u) return false;
  const have = new Set(); [u.country, u.geo_country, u.typed_location].forEach((v) => countryKeys(v).forEach((k) => have.add(k)));
  if (!have.size) return false;
  const on = await rows("SELECT name FROM creator_countries");
  return on.some((r) => have.has(cKey(r.name)));
}
async function eligibility(uid) {
  const C = await cfg(), now = Date.now();
  const u = (await one("SELECT created_at, country, geo_country, typed_location FROM users WHERE id=$1", [uid])) || (await one("SELECT created_at, country FROM users WHERE id=$1", [uid]));
  const ageDays = u ? Math.floor((now - new Date(String(u.created_at).replace(" ", "T") + "Z").getTime()) / DAY) : 0;
  const posts = await originalPostsSince(uid, 0, 20);
  const following = num((await one("SELECT COUNT(*) AS n FROM follows WHERE follower_id=$1", [uid]))?.n);
  const eng = num((await one("SELECT (SELECT COUNT(*) FROM reactions WHERE user_id=$1)+(SELECT COUNT(*) FROM comments WHERE author_id=$1) AS n", [uid]))?.n);
  const secOk = await hasSecurity(uid);
  const okCountry = await countryIsEligible(u);
  const items = [
    { key: "posts", label: `Post at least ${C.apply_min_posts} original post${C.apply_min_posts > 1 ? "s" : ""}`, met: posts >= C.apply_min_posts, value: posts, need: C.apply_min_posts, hint: "Tap Create post and share something that is really yours.", route: "compose" },
    { key: "age", label: `Account is more than ${C.apply_min_account_days} days old`, met: ageDays >= C.apply_min_account_days, value: ageDays, need: C.apply_min_account_days, hint: `Come back in ${Math.max(0, C.apply_min_account_days - ageDays)} day(s).`, route: null },
    { key: "country", label: "You live in an eligible country", met: okCountry, value: u ? u.country : null, need: 1, hint: "Creator is only open in some countries for now. We add more often.", route: null },
    { key: "following", label: `Follow at least ${C.apply_min_following} people`, met: following >= C.apply_min_following, value: following, need: C.apply_min_following, hint: "Open Friends and follow a few people.", route: "friends" },
    { key: "security", label: "Turn on a security step (authenticator, recovery code or security question)", met: secOk, value: secOk ? 1 : 0, need: 1, hint: "Tap here, open Security and turn on at least one step.", route: "security" },
    { key: "engage", label: "Engage with other people's posts (nice to have)", met: eng > 0, value: eng, need: 1, hint: "Like or comment on a few posts.", route: "home", optional: true }
  ];
  return { items, canApply: items.filter((x) => !x.optional).every((x) => x.met), country: u ? u.country : null };
}
router.get("/creator/info", needAuth, async (req, res) => {
  const C = await cfg();
  res.json({
    success: true,
    socialCriteria: SOCIAL_CRITERIA,
    platforms: Object.keys(LINK_RULES),
    reviewDays: "1 to 14",
    note: "Meeting these rules does not guarantee approval. A human reviewer checks your account and history.",
    monetization: monetizationRules(C),
    howItWorks: howItWorks(C)
  });
});
function monetizationRules(C) {
  return [
    `Earn ${C.bx_target.toLocaleString("en-US")} BX within ${Math.round(C.window_days / 7)} weeks of applying`,
    `Post at least ${C.min_originals} original posts in those weeks (copied videos do not count)`,
    `Your account must be at least ${C.min_account_days} days old`,
    `Spend at least ${C.min_online_hours} hours in the app in total`,
    `Do not skip ${C.max_failed_daily} or more daily challenges`,
    "A human reviewer checks your account before approval"
  ];
}
function howItWorks(C) {
  return [
    { title: "What are challenges?", body: "Every day and every week Connecto gives you small tasks like posting, following people, watching reels or updating your bio. Tap a task to jump straight to the right screen." },
    { title: "BX points", body: `Each finished challenge adds BX to your balance. You also get bonuses for a perfect day and for being one of the first to finish. You need ${C.bx_target.toLocaleString("en-US")} BX to qualify for content monetization.` },
    { title: "Daily and weekly", body: `Daily challenges must be finished before ${C.deadline_hour}:00 the next day. Weekly challenges show how many days are left. Skipped challenges are recorded and can lower your chance.` },
    { title: "Content monetization", body: "After you are approved, you earn money for the views your original posts get. The rate is shown on your earnings page. Only original content counts." },
    { title: "Your 3 weeks", body: `After you apply you have ${Math.round(C.window_days / 7)} weeks to meet all the criteria. If you miss, you get one last-chance week. If you still miss, your application is cancelled and you can apply again from the start.` },
    { title: "Fair play", body: "Copied or re-uploaded videos are detected and marked as not original. Approval is always decided by a human reviewer." }
  ];
}
router.get("/creator/eligibility", needAuth, async (req, res) => {
  try { res.json({ success: true, ...(await eligibility(req.uid)), socialCriteria: SOCIAL_CRITERIA }); }
  catch (e) { fail(res, 500, "SERVER", "Something went wrong."); }
});
router.get("/creator/application", needAuth, async (req, res) => {
  try {
    const a = await one("SELECT * FROM creator_applications WHERE user_id=$1 ORDER BY applied_at DESC LIMIT 1", [req.uid]);
    if (!a) return res.json({ success: true, exists: false });
    res.json({ success: true, exists: true, id: a.id, status: a.status, appliedAt: num(a.applied_at), reviewNote: a.reviewer_note || null, cancelReason: a.cancel_reason || null, canReapply: ["cancelled", "rejected", "revoked"].includes(a.status) });
  } catch (e) { fail(res, 500, "SERVER", "Something went wrong."); }
});
router.post("/creator/apply", needAuth, async (req, res) => {
  try {
    const b = req.body || {};
    const links = {};
    for (const k of Object.keys(LINK_RULES)) { const v = s(b.links && b.links[k], 300); if (v) { if (!LINK_RULES[k].test(v)) return fail(res, 400, "BAD_LINK", `The ${k} link does not look right. Paste the link to your profile page.`); links[k] = v; } }
    if (!Object.keys(links).length) return fail(res, 400, "NO_LINK", "Add at least one profile link (TikTok, Facebook, Instagram, X or YouTube).");
    const last = await one("SELECT * FROM creator_applications WHERE user_id=$1 ORDER BY applied_at DESC LIMIT 1", [req.uid]);
    if (last && ["pending", "qualified", "approved"].includes(last.status)) return fail(res, 409, "ALREADY", "You already have a Creator application.");
    const el = await eligibility(req.uid);
    if (!el.canApply) return fail(res, 400, "NOT_ELIGIBLE", "Your account does not meet all the starting requirements yet.", { items: el.items });
    const key = "apply:" + req.uid;
    const hits = await one("SELECT COUNT(*) AS n FROM creator_applications WHERE user_id=$1 AND applied_at>$2", [req.uid, Date.now() - DAY]);
    if (num(hits && hits.n) >= 3) return fail(res, 429, "TOO_MANY", "Please try again tomorrow.");
    const u = await one("SELECT password_hash FROM users WHERE id=$1", [req.uid]);
    if (u && u.password_hash) {
      const ok = await bcrypt.compare(String(b.password || ""), u.password_hash);
      if (!ok) return fail(res, 401, "WRONG_PASSWORD", "Your password was incorrect.");
    }
    const C = await cfg(), now = Date.now();
    const id = uuidv4();
    await run("INSERT INTO creator_applications (id,user_id,links,country,status,applied_at,extended,window_end,criteria) VALUES ($1,$2,$3,$4,'pending',$5,0,$6,$7)",
      [id, req.uid, JSON.stringify(links), el.country, now, now + C.window_days * DAY, JSON.stringify(el.items.map((x) => ({ key: x.key, met: x.met, value: x.value })))]);
    try { await run("UPDATE users SET account_type='creator' WHERE id=$1", [req.uid]); } catch (e) { /* ignore */ }
    await sysNotify(req.uid, "SYSTEM_CREATOR", "Creator application submitted", "We have received your application. We are reviewing it. This can take 1 to 14 days.", { route: "creator_apply" });
    res.status(201).json({ success: true, id, message: "Your application for Creator has been submitted." });
  } catch (e) { console.error("[CREATOR] apply:", e.message); fail(res, 500, "SERVER", "We could not submit your application. Please try again."); }
});

/* ------------------------------ monetization program progress ------------------------------ */
async function programMetrics(a) {
  const C = await cfg(), now = Date.now();
  const bx = await bxSince(a.user_id, num(a.applied_at));
  const originals = await originalPostsSince(a.user_id, num(a.applied_at), 80);
  const u = await one("SELECT created_at FROM users WHERE id=$1", [a.user_id]);
  const ageDays = u ? Math.floor((now - new Date(String(u.created_at).replace(" ", "T") + "Z").getTime()) / DAY) : 0;
  const on = await one("SELECT seconds FROM user_online WHERE user_id=$1", [a.user_id]);
  const hours = Math.round((num(on && on.seconds) / 3600) * 10) / 10;
  const failed = num((await one("SELECT COUNT(*) AS n FROM challenges WHERE user_id=$1 AND kind='daily' AND status='missed' AND deadline>=$2 AND COALESCE(admin_decision,'')<>'excused'", [a.user_id, num(a.applied_at)]))?.n);
  const items = [
    { key: "bx", label: `${C.bx_target.toLocaleString("en-US")} BX`, value: bx, need: C.bx_target, met: bx >= C.bx_target, route: "challenges" },
    { key: "originals", label: `${C.min_originals} original posts`, value: originals, need: C.min_originals, met: originals >= C.min_originals, route: "compose" },
    { key: "age", label: `Account ${C.min_account_days}+ days old`, value: ageDays, need: C.min_account_days, met: ageDays >= C.min_account_days, route: null },
    { key: "hours", label: `${C.min_online_hours} hours in the app`, value: hours, need: C.min_online_hours, met: hours >= C.min_online_hours, route: "home" },
    { key: "failed", label: `Fewer than ${C.max_failed_daily} skipped daily challenges`, value: failed, need: C.max_failed_daily, met: failed < C.max_failed_daily, route: "challenges", inverse: true }
  ];
  return { items, allMet: items.every((x) => x.met), failedDaily: failed, bx };
}
async function evaluate(a) {
  if (!a || !["pending"].includes(a.status)) return a;
  const C = await cfg(), now = Date.now();
  const m = await programMetrics(a);
  if (m.allMet) {
    await run("UPDATE creator_applications SET status='qualified', qualified_at=$2 WHERE id=$1 AND status='pending'", [a.id, now]);
    await sysNotify(a.user_id, "SYSTEM_CREATOR", "🎉 You met every monetization rule", "A human reviewer will now check your account. We will tell you the result.", { route: "challenges" });
    a.status = "qualified"; return a;
  }
  const failNow = m.failedDaily >= C.max_failed_daily;
  if (failNow || now > num(a.window_end)) {
    if (!failNow && !Number(a.extended)) {
      await run("UPDATE creator_applications SET extended=1, window_end=$2 WHERE id=$1", [a.id, now + C.extra_days * DAY]);
      await sysNotify(a.user_id, "SYSTEM_CREATOR", "Last chance week", `You did not meet every rule in ${Math.round(C.window_days / 7)} weeks. You get ONE extra week. Finish the rest now.`, { route: "challenges" });
      a.extended = 1; a.window_end = now + C.extra_days * DAY; return a;
    }
    const missing = m.items.filter((x) => !x.met).map((x) => x.label);
    const reason = failNow ? `You skipped ${m.failedDaily} daily challenges.` : "Not every rule was met in time: " + missing.join(", ");
    await run("UPDATE creator_applications SET status='cancelled', cancel_reason=$2 WHERE id=$1 AND status='pending'", [a.id, reason]);
    await sysNotify(a.user_id, "SYSTEM_CREATOR", "Application cancelled", reason + " You can apply again and start fresh.", { route: "creator_apply" });
    a.status = "cancelled"; a.cancel_reason = reason;
  }
  return a;
}
router.get("/creator/program", needAuth, async (req, res) => {
  try {
    const C = await cfg();
    let a = await one("SELECT * FROM creator_applications WHERE user_id=$1 ORDER BY applied_at DESC LIMIT 1", [req.uid]);
    if (!a) return res.json({ success: true, exists: false, rules: monetizationRules(C), howItWorks: howItWorks(C) });
    a = await evaluate(a);
    const m = await programMetrics(a);
    const left = Math.max(0, Math.ceil((num(a.window_end) - Date.now()) / DAY));
    res.json({
      success: true, exists: true, status: a.status, extended: Number(a.extended) === 1, daysLeft: left,
      lastChance: Number(a.extended) === 1 && a.status === "pending", items: m.items, bx: m.bx, bxTarget: C.bx_target,
      cancelReason: a.cancel_reason || null, canReapply: ["cancelled", "rejected", "revoked"].includes(a.status),
      rules: monetizationRules(C), howItWorks: howItWorks(C)
    });
  } catch (e) { console.error("[CREATOR] program:", e.message); fail(res, 500, "SERVER", "Something went wrong."); }
});

/* ------------------------------ background jobs ------------------------------ */
async function dailyDrop() {
  const C = await cfg(), now = Date.now(), key = dayKey(now, C.tz_offset_min);
  const last = await one("SELECT v FROM creator_cfg WHERE k='last_drop'");
  if (last && last.v === key) return 0;
  const local = new Date(now + C.tz_offset_min * MIN).getUTCHours();
  if (local < 6) return 0;   // drop after 06:00 local
  await run("INSERT INTO creator_cfg (k,v) VALUES ('last_drop',$1) ON CONFLICT(k) DO UPDATE SET v=$1", [key]);
  const users = await rows("SELECT id FROM users WHERE account_type='creator' AND COALESCE(account_status,'active')='active' LIMIT 3000");
  let n = 0;
  for (const u of users) {
    try {
      await ensureChallenges(u.id);
      await sysNotify(u.id, "CHALLENGE", "New daily challenges are here 🎯", "Finish them before 12:00 tomorrow to earn BX.", { route: "challenges" });
      n++;
    } catch (e) { /* next */ }
  }
  return n;
}
async function sweep() {
  await run("UPDATE challenges SET status='missed' WHERE status='open' AND deadline < $1", [Date.now()]);
  const apps = await rows("SELECT * FROM creator_applications WHERE status='pending' LIMIT 500");
  for (const a of apps) { try { await evaluate(a); } catch (e) { /* next */ } }
  try { await upkeep(); } catch (e) { /* next */ }
}
if (!process.env.CONNECTO_DISABLE_CRON) {
  const t1 = setInterval(() => ensureTables().then(dailyDrop).catch((e) => console.error("[CREATOR] drop:", e.message)), 20 * MIN);
  const t2 = setInterval(() => ensureTables().then(sweep).catch((e) => console.error("[CREATOR] sweep:", e.message)), 30 * MIN);
  if (t1.unref) t1.unref(); if (t2.unref) t2.unref();
}

/* =====================================================================
 * ADMIN API  (called from adminhub2.js:  require("./creator").admin(router, H))
 * ===================================================================== */
function admin(r, H) {
  const A = H.adminAuth, W = H.wrap;
  const audit = H.audit || (async () => {});
  const get = (p, fn) => r.get(p, A, W(async (req, res) => { await ensureTables(); await fn(req, res); }));
  const post = (p, fn) => r.post(p, A, W(async (req, res) => { await ensureTables(); await fn(req, res); }));

  get("/hq/creator/overview", async (req, res) => {
    const c = async (sql, p) => num((await one(sql, p))?.n);
    res.json({
      success: true,
      creators: await c("SELECT COUNT(*) AS n FROM users WHERE account_type='creator'"),
      pending: await c("SELECT COUNT(*) AS n FROM creator_applications WHERE status='pending'"),
      qualified: await c("SELECT COUNT(*) AS n FROM creator_applications WHERE status='qualified'"),
      approved: await c("SELECT COUNT(*) AS n FROM creator_applications WHERE status='approved'"),
      cancelled: await c("SELECT COUNT(*) AS n FROM creator_applications WHERE status IN ('cancelled','rejected')"),
      challengesDone: await c("SELECT COUNT(*) AS n FROM challenges WHERE status='done'"),
      challengesMissed: await c("SELECT COUNT(*) AS n FROM challenges WHERE status='missed'"),
      bxIssued: await c("SELECT COALESCE(SUM(amount),0) AS n FROM bx_ledger")
    });
  });

  get("/hq/creator/applications", async (req, res) => {
    const st = s(req.query.status, 20);
    const list = await rows(
      `SELECT a.*, u.first_name, u.surname, u.username, u.email, u.profile_photo_media_id AS photo, u.created_at AS joined
       FROM creator_applications a JOIN users u ON u.id=a.user_id ${st ? "WHERE a.status=$1" : ""} ORDER BY a.applied_at DESC LIMIT 200`, st ? [st] : []);
    const out = [];
    for (const a of list) {
      const m = await programMetrics(a);
      const crit = (() => { try { return JSON.parse(a.criteria || "[]"); } catch (e) { return []; } })();
      out.push({
        id: a.id, userId: a.user_id, name: [a.first_name, a.surname].filter(Boolean).join(" "), username: a.username, email: a.email, photo: a.photo,
        country: a.country, status: a.status, appliedAt: num(a.applied_at), windowEnd: num(a.window_end), extended: Number(a.extended) === 1,
        links: (() => { try { return JSON.parse(a.links || "{}"); } catch (e) { return {}; } })(),
        entryCriteria: crit, program: m.items, programAllMet: m.allMet, failedDaily: m.failedDaily, cancelReason: a.cancel_reason, reviewerNote: a.reviewer_note
      });
    }
    res.json({ success: true, applications: out });
  });

  post("/hq/creator/applications/:id/decision", async (req, res) => {
    const d = s(req.body.decision, 10), note = s(req.body.note, 400);
    const a = await one("SELECT * FROM creator_applications WHERE id=$1", [req.params.id]);
    if (!a) return res.status(404).json({ success: false, message: "Application not found" });
    if (d === "approve") {
      await run("UPDATE creator_applications SET status='approved', reviewed_at=$2, reviewer=$3, reviewer_note=$4 WHERE id=$1", [a.id, Date.now(), (req.admin && req.admin.id) || "admin", note]);
      try { await run("UPDATE users SET monetization_enabled=1 WHERE id=$1", [a.user_id]); } catch (e) { /* ignore */ }
      await sysNotify(a.user_id, "SYSTEM_CREATOR", "🎉 You are approved!", "Your Creator application was approved. Content monetization is now on for your original posts.", { route: "creator_apply" });
    } else if (d === "reject") {
      await run("UPDATE creator_applications SET status='rejected', reviewed_at=$2, reviewer=$3, reviewer_note=$4 WHERE id=$1", [a.id, Date.now(), (req.admin && req.admin.id) || "admin", note]);
      await sysNotify(a.user_id, "SYSTEM_CREATOR", "Creator application update", "We could not approve your application this time." + (note ? " Reason: " + note : "") + " You can apply again.", { route: "creator_apply" });
    } else return res.status(400).json({ success: false, message: "decision must be approve or reject" });
    try { await audit(req, "creator." + d, a.user_id, note); } catch (e) { /* ignore */ }
    res.json({ success: true });
  });

  get("/hq/creator/templates", async (req, res) => {
    res.json({ success: true, templates: await rows("SELECT * FROM challenge_templates ORDER BY kind, source, id") });
  });
  post("/hq/creator/templates", async (req, res) => {
    const b = req.body || {}, id = s(b.id, 60) || ("a_" + crypto.randomBytes(4).toString("hex"));
    const kind = b.kind === "weekly" ? "weekly" : "daily";
    const metrics = ["post_original", "follow_users", "watch_post", "like_post", "comment", "send_message", "open_app", "set_photo", "set_bio", "set_interests", "watch_top", "spend_time"];
    const metric = metrics.includes(b.metric) ? b.metric : "open_app";
    await run(
      `INSERT INTO challenge_templates (id,kind,title,description,metric,target,reward,route,params,active,weight,once,source,created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
       ON CONFLICT(id) DO UPDATE SET kind=$2,title=$3,description=$4,metric=$5,target=$6,reward=$7,route=$8,params=$9,active=$10,weight=$11,once=$12`,
      [id, kind, s(b.title, 140) || "New challenge", s(b.description, 300), metric, Math.max(1, num(b.target, 1)), Math.max(0, num(b.reward, 100)), s(b.route, 60) || "home", b.params ? JSON.stringify(b.params) : null,
        b.active === false || b.active === 0 ? 0 : 1, Math.max(0, Math.min(100, num(b.weight, 5))), b.once ? 1 : 0, (await one("SELECT source FROM challenge_templates WHERE id=$1", [id]))?.source || "admin", Date.now()]
    );
    // push the change to tasks users already have (so editing really edits what they see)
    const t2 = await one("SELECT * FROM challenge_templates WHERE id=$1", [id]);
    let changed = 0;
    if (t2) {
      if (!Number(t2.active)) { await run("DELETE FROM challenges WHERE template_id=$1 AND status='open'", [id]); }
      else {
        const hasHole = /\{(topic|creator)\}/.test(t2.title);
        await run("UPDATE challenges SET description=$2, metric=$3, target=$4, reward=$5, route=$6" + (hasHole ? "" : ", title=$7") + " WHERE template_id=$1 AND status='open'",
          hasHole ? [id, t2.description || "", t2.metric, t2.target, t2.reward, t2.route] : [id, t2.description || "", t2.metric, t2.target, t2.reward, t2.route, t2.title]);
        changed = num((await one("SELECT COUNT(*) AS n FROM challenges WHERE template_id=$1 AND status='open'", [id]))?.n);
      }
    }
    res.json({ success: true, id, updatedForUsers: changed });
  });
  post("/hq/creator/templates/:id/drop", async (req, res) => {
    // push this task to every creator right now (today's list or this week's list) and notify them
    const t = await one("SELECT * FROM challenge_templates WHERE id=$1", [req.params.id]);
    if (!t) return res.status(404).json({ success: false, message: "Template not found" });
    if (!Number(t.active)) return res.status(400).json({ success: false, message: "This task is turned off. Turn it on first." });
    const C = await cfg(), now = Date.now(), off = C.tz_offset_min;
    const daily = t.kind === "daily";
    const start = daily ? dayStart(now, off) : weekStart(now, off);
    const key = daily ? dayKey(now, off) : "W" + dayKey(start, off);
    const deadline = daily ? start + DAY + C.deadline_hour * HOUR : start + 7 * DAY + C.deadline_hour * HOUR;
    const users = await rows("SELECT id FROM users WHERE account_type='creator' AND COALESCE(account_status,'active')='active' LIMIT 5000");
    let n = 0;
    for (const u of users) {
      try {
        const extra = {};
        if (t.metric === "watch_top") { const top = await topCreatorFor(u.id); if (!top) continue; extra.creator = top.name; extra.params = { authorId: top.authorId, postId: top.postId }; }
        await insertChallenge(u.id, Object.assign({}, t, { source: "drop" }), t.kind, key, now, deadline, extra);
        await sysNotify(u.id, "CHALLENGE", "New challenge dropped 🎯", t.title.replace("{topic}", "").replace("{creator}", "a top creator"), { route: "challenges" });
        n++;
      } catch (e) { /* next */ }
    }
    res.json({ success: true, delivered: n });
  });
  post("/hq/creator/templates/:id/delete", async (req, res) => {
    await run("UPDATE challenge_templates SET active=0 WHERE id=$1", [req.params.id]);
    await run("DELETE FROM challenges WHERE template_id=$1 AND status='open'", [req.params.id]);   // disappears from every user's screen
    res.json({ success: true });
  });
  post("/hq/creator/templates/:id/duplicate", async (req, res) => {
    const t = await one("SELECT * FROM challenge_templates WHERE id=$1", [req.params.id]);
    if (!t) return res.status(404).json({ success: false, message: "Template not found" });
    const id = "t_" + crypto.randomBytes(4).toString("hex");
    await run("INSERT INTO challenge_templates (id,kind,title,description,metric,target,reward,route,active,weight,once,source,created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,1,$9,0,'admin',$10)",
      [id, t.kind, s(t.title, 130) + " (copy)", t.description || "", t.metric, t.target, t.reward, t.route, t.weight, Date.now()]);
    res.json({ success: true, id });
  });
  post("/hq/creator/templates/:id/remove", async (req, res) => {
    await run("DELETE FROM challenges WHERE template_id=$1 AND status='open'", [req.params.id]);
    await run("DELETE FROM challenge_templates WHERE id=$1", [req.params.id]);
    res.json({ success: true });
  });
  get("/hq/creator/content", async (req, res) => { res.json({ success: true, content: await getContent(), defaults: DEFAULT_CONTENT }); });
  post("/hq/creator/content", async (req, res) => {
    const b = req.body || {}, col = (v, d) => (/^#[0-9a-fA-F]{6}$/.test(String(v || "")) ? String(v) : d);
    const c = {
      header: { text: s(b.header && b.header.text, 80), bg: col(b.header && b.header.bg, "#1877F2"), fg: col(b.header && b.header.fg, "#FFFFFF") },
      title: s(b.title, 120), description: s(b.description, 600),
      readMore: { label: s(b.readMore && b.readMore.label, 30) || "Read more", text: s(b.readMore && b.readMore.text, 3000) },
      buttons: (Array.isArray(b.buttons) ? b.buttons : []).slice(0, 6).map((x) => ({ label: s(x.label, 30), url: s(x.url, 300), bg: col(x.bg, "#1877F2"), fg: col(x.fg, "#FFFFFF") })).filter((x) => x.label && x.url)
    };
    await run("INSERT INTO creator_cfg (k,v) VALUES ('screen_content',$1) ON CONFLICT(k) DO UPDATE SET v=$1", [JSON.stringify(c)]);
    res.json({ success: true, content: await getContent() });
  });

  get("/hq/creator/config", async (req, res) => { cfgCache.at = 0; res.json({ success: true, config: await cfg(), defaults: DEFAULT_CFG }); });
  post("/hq/creator/config", async (req, res) => {
    for (const k of Object.keys(DEFAULT_CFG)) if (k in (req.body || {})) await run("INSERT INTO creator_cfg (k,v) VALUES ($1,$2) ON CONFLICT(k) DO UPDATE SET v=$2", [k, String(num(req.body[k], DEFAULT_CFG[k]))]);
    cfgCache.at = 0; res.json({ success: true, config: await cfg() });
  });

  /* [COUNTRY-LIST] every country, from a free API (restcountries.com, then countriesnow.space), with a built-in list as backup. Never hangs. */
  const WORLD_BACKUP = ["Afghanistan","Albania","Algeria","Andorra","Angola","Antigua and Barbuda","Argentina","Armenia","Australia","Austria","Azerbaijan","Bahamas","Bahrain","Bangladesh","Barbados","Belarus","Belgium","Belize","Benin","Bhutan","Bolivia","Bosnia and Herzegovina","Botswana","Brazil","Brunei","Bulgaria","Burkina Faso","Burundi","Cambodia","Cameroon","Canada","Cape Verde","Central African Republic","Chad","Chile","China","Colombia","Comoros","DR Congo","Republic of the Congo","Costa Rica","Ivory Coast","Croatia","Cuba","Cyprus","Czechia","Denmark","Djibouti","Dominica","Dominican Republic","Ecuador","Egypt","El Salvador","Equatorial Guinea","Eritrea","Estonia","Eswatini","Ethiopia","Fiji","Finland","France","Gabon","Gambia","Georgia","Germany","Ghana","Greece","Grenada","Guatemala","Guinea","Guinea-Bissau","Guyana","Haiti","Honduras","Hungary","Iceland","India","Indonesia","Iran","Iraq","Ireland","Israel","Italy","Jamaica","Japan","Jordan","Kazakhstan","Kenya","Kiribati","Kosovo","Kuwait","Kyrgyzstan","Laos","Latvia","Lebanon","Lesotho","Liberia","Libya","Liechtenstein","Lithuania","Luxembourg","Madagascar","Malawi","Malaysia","Maldives","Mali","Malta","Marshall Islands","Mauritania","Mauritius","Mexico","Micronesia","Moldova","Monaco","Mongolia","Montenegro","Morocco","Mozambique","Myanmar","Namibia","Nauru","Nepal","Netherlands","New Zealand","Nicaragua","Niger","Nigeria","North Korea","North Macedonia","Norway","Oman","Pakistan","Palau","Palestine","Panama","Papua New Guinea","Paraguay","Peru","Philippines","Poland","Portugal","Qatar","Romania","Russia","Rwanda","Saint Kitts and Nevis","Saint Lucia","Saint Vincent and the Grenadines","Samoa","San Marino","Sao Tome and Principe","Saudi Arabia","Senegal","Serbia","Seychelles","Sierra Leone","Singapore","Slovakia","Slovenia","Solomon Islands","Somalia","South Africa","South Korea","South Sudan","Spain","Sri Lanka","Sudan","Suriname","Sweden","Switzerland","Syria","Taiwan","Tajikistan","Tanzania","Thailand","Timor-Leste","Togo","Tonga","Trinidad and Tobago","Tunisia","Turkey","Turkmenistan","Tuvalu","Uganda","Ukraine","United Arab Emirates","United Kingdom","United States","Uruguay","Uzbekistan","Vanuatu","Vatican City","Venezuela","Vietnam","Yemen","Zambia","Zimbabwe"];
  let worldCache = { at: 0, list: null };
  async function fetchJson(url, ms) {
    const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), ms);
    try { const r = await fetch(url, { signal: ctl.signal }); return await r.json(); } finally { clearTimeout(t); }
  }
  async function worldList() {
    if (worldCache.list && Date.now() - worldCache.at < 6 * 3600e3) return worldCache.list;
    let names = [];
    try { const j = await fetchJson("https://restcountries.com/v3.1/all?fields=name", 3000); if (Array.isArray(j)) names = j.map((x) => x && x.name && x.name.common).filter(Boolean); } catch (e) { /* try the next one */ }
    if (names.length < 100) { try { const j = await fetchJson("https://countriesnow.space/api/v0.1/countries/iso", 3000); if (j && Array.isArray(j.data)) names = j.data.map((x) => x && x.name).filter(Boolean); } catch (e) { /* use backup */ } }
    const good = names.length >= 100;
    const list = Array.from(new Set(good ? names : WORLD_BACKUP)).sort();
    worldCache = { at: good ? Date.now() : Date.now() - 5.5 * 3600e3, list };
    return list;
  }
  get("/hq/creator/countries", async (req, res) => {
    const on = (await rows("SELECT name FROM creator_countries ORDER BY name")).map((x) => x.name);
    const all = (await worldList()).slice();
    on.concat(["Nigeria"]).forEach((x) => { if (all.indexOf(x) < 0) all.push(x); });
    res.json({ success: true, eligible: on, all: all.sort() });
  });
  post("/hq/creator/countries", async (req, res) => {
    const list = Array.isArray(req.body && req.body.countries) ? req.body.countries.map((x) => s(x, 100)).filter(Boolean) : [];
    await run("DELETE FROM creator_countries");
    for (const c of list) await run("INSERT INTO creator_countries (name) VALUES ($1) ON CONFLICT DO NOTHING", [c]);
    res.json({ success: true, eligible: list });
  });

  get("/hq/creator/misses", async (req, res) => {
    const uid = s(req.query.userId, 80);
    const list = await rows(
      `SELECT c.id, c.user_id, c.kind, c.title, c.progress, c.target, c.deadline, c.admin_decision, c.admin_note, u.username
       FROM challenges c JOIN users u ON u.id=c.user_id WHERE c.status='missed' ${uid ? "AND c.user_id=$1" : ""} ORDER BY c.deadline DESC LIMIT 300`, uid ? [uid] : []);
    res.json({ success: true, misses: list });
  });
  post("/hq/creator/misses/:id", async (req, res) => {
    const d = s(req.body.decision, 10) === "approve" ? "excused" : "declined";   // approve = excuse it, decline = it counts against the user
    await run("UPDATE challenges SET admin_decision=$2, admin_note=$3 WHERE id=$1 AND status='missed'", [req.params.id, d, s(req.body.note, 300)]);
    res.json({ success: true, decision: d });
  });

  /* who performs their tasks: per creator done / missed / open + BX */
  get("/hq/creator/performance", async (req, res) => {
    const list = await rows(
      `SELECT c.user_id, u.username, u.first_name, u.surname,
         SUM(CASE WHEN c.status='done' THEN 1 ELSE 0 END) AS done,
         SUM(CASE WHEN c.status='missed' AND COALESCE(c.admin_decision,'')<>'excused' THEN 1 ELSE 0 END) AS missed,
         SUM(CASE WHEN c.status='missed' AND COALESCE(c.admin_decision,'')='excused' THEN 1 ELSE 0 END) AS excused,
         SUM(CASE WHEN c.status='open' THEN 1 ELSE 0 END) AS open_tasks,
         MAX(COALESCE(c.done_at,0)) AS last_done
       FROM challenges c JOIN users u ON u.id=c.user_id GROUP BY c.user_id ORDER BY done DESC, missed ASC LIMIT 300`);
    const out = [];
    for (const r of list) {
      const w = await balanceOf(r.user_id);
      const total = num(r.done) + num(r.missed);
      out.push({ userId: r.user_id, username: r.username, name: [r.first_name, r.surname].filter(Boolean).join(" "), done: num(r.done), missed: num(r.missed), excused: num(r.excused), open: num(r.open_tasks), rate: total ? Math.round((num(r.done) / total) * 100) : null, lastDone: num(r.last_done) || null, bxBalance: w.balance, bxLifetime: w.lifetime });
    }
    res.json({ success: true, people: out });
  });
  /* one task for ONE person (different user, different challenge) */
  post("/hq/creator/give", async (req, res) => {
    const b = req.body || {};
    const u = (await one("SELECT id, username FROM users WHERE id=$1 OR lower(username)=lower($1) LIMIT 1", [s(b.user, 80)]));
    if (!u) return res.status(404).json({ success: false, message: "User not found" });
    if (!(await isCreator(u.id))) return res.status(400).json({ success: false, message: "@" + u.username + " is not a Creator yet (no application), so they have no Challenges screen. Tasks can only be given to creators." });
    const metrics = ["post_original", "follow_users", "watch_post", "like_post", "comment", "send_message", "open_app", "set_photo", "set_bio", "set_interests", "watch_top", "spend_time"];
    const metric = metrics.includes(b.metric) ? b.metric : "open_app";
    const C = await cfg(), now = Date.now();
    const hours = Math.max(1, num(b.hours, 24));
    const t = { id: "g_" + crypto.randomBytes(4).toString("hex"), title: s(b.title, 140) || "A task for you", description: s(b.description, 300), metric, target: Math.max(1, num(b.target, 1)), reward: Math.max(0, num(b.reward, 100)), route: s(b.route, 60) || "home", source: "admin" };
    const kind = b.kind === "weekly" ? "weekly" : "daily";
    t.source = "given";
    const gKey = kind === "weekly" ? "W" + dayKey(weekStart(now, C.tz_offset_min), C.tz_offset_min) : dayKey(now, C.tz_offset_min);
    await insertChallenge(u.id, t, kind, gKey, now, now + hours * HOUR);
    await sysNotify(u.id, "CHALLENGE", "A new challenge for you 🎯", t.title, { route: "challenges" });
    res.json({ success: true, userId: u.id, username: u.username });
  });

  get("/hq/creator/leaderboard", async (req, res) => {
    const since = req.query.scope === "all" ? 0 : weekStart(Date.now(), (await cfg()).tz_offset_min);
    res.json({ success: true, leaderboard: await rows(
      "SELECT l.user_id, SUM(l.amount) AS bx, u.username, u.first_name FROM bx_ledger l JOIN users u ON u.id=l.user_id WHERE l.created_at>=$1 GROUP BY l.user_id ORDER BY bx DESC LIMIT 100", [since]) });
  });
  /* [BX-REDUCE] find one person's BX, change it, or reduce everybody's BX (preview first) */
  function bulkPlan(mode, value, wallets) {
    const out = []; let total = 0;
    for (const w of wallets) {
      const bal = Math.max(0, Math.round(num(w.balance, 0))); if (bal <= 0) continue;
      let take = 0;
      if (mode === "zero") take = bal;
      else if (mode === "percent") take = Math.round(bal * Math.min(100, Math.max(0, value)) / 100);
      else take = Math.min(bal, Math.max(0, Math.round(value)));
      if (take > 0) { out.push({ userId: w.user_id, take, after: bal - take }); total += take; }
    }
    return { list: out, total };
  }
  function givePlan(mode, value, wallets) {
    const out = []; let total = 0;
    for (const w of wallets) {
      const bal = Math.max(0, Math.round(num(w.balance, 0)));
      const give = mode === "givepercent" ? Math.round(bal * Math.max(0, value) / 100) : Math.round(Math.max(0, value));
      if (give > 0) { out.push({ userId: w.user_id, take: give, after: bal + give }); total += give; }
    }
    return { list: out, total };
  }
  get("/hq/creator/bx-find", async (req, res) => {
    const q = s(req.query.q, 60).replace(/^@/, "").toLowerCase();
    const u = await one("SELECT id, username, first_name, surname FROM users WHERE lower(username)=$1 LIMIT 1", [q]);
    if (!u) return res.status(404).json({ success: false, message: "No user with that username." });
    res.json({ success: true, user: { id: u.id, username: u.username, name: [u.first_name, u.surname].filter(Boolean).join(" ") }, wallet: await balanceOf(u.id) });
  });
  post("/hq/creator/bx-bulk", async (req, res) => {
    const mode = ["amount", "percent", "zero", "give", "givepercent"].indexOf(req.body.mode) >= 0 ? req.body.mode : "amount";
    const giving = mode === "give" || mode === "givepercent";
    const value = num(req.body.value, 0);
    if (mode !== "zero" && !(value > 0)) return res.status(400).json({ success: false, message: "Type a number bigger than 0." });
    if (mode === "percent" && value > 100) return res.status(400).json({ success: false, message: "A percent cannot be more than 100." });
    const wallets = giving
      ? await rows("SELECT u.id AS user_id, COALESCE((SELECT w.balance FROM bx_wallet w WHERE w.user_id=u.id),0) AS balance FROM users u WHERE u.deleted_at IS NULL LIMIT 20000")
      : await rows("SELECT user_id, balance FROM bx_wallet WHERE balance > 0 LIMIT 20000");
    const plan = giving ? givePlan(mode, value, wallets) : bulkPlan(mode, value, wallets);
    if (req.body.dry) return res.json({ success: true, dry: true, users: plan.list.length, total: plan.total });
    const batch = uuidv4().slice(0, 8); const why = "Admin " + (giving ? "give all: " : "reduce all: ") + s(req.body.reason, 100);
    let done = 0;
    for (const x of plan.list) { if (await award(x.userId, giving ? x.take : -x.take, why, "adminbulk:" + batch + ":" + x.userId)) done++; }
    res.json({ success: true, users: done, total: plan.total });
  });
  post("/hq/creator/bx", async (req, res) => {
    const uid = s(req.body.userId, 80), amt = Math.round(num(req.body.amount, 0));
    if (!uid || !amt) return res.status(400).json({ success: false, message: "userId and amount needed" });
    await award(uid, amt, "Admin: " + s(req.body.reason, 100), "admin:" + uuidv4());
    res.json({ success: true, wallet: await balanceOf(uid) });
  });
}

module.exports = { router, admin, ensureTables, ensureChallenges, refresh, upkeep, fastRefresh, getContent, isBadge, dailyDrop, sweep, award, evaluate, isOriginalPost, _test: { measure, eligibility, programMetrics, cfg, DEFAULT_CFG } };
