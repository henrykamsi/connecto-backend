/* =====================================================================
 * Connecto Insights  (your own analytics: sees EVERYTHING, no gaps)
 * File: src/routes/insights.js
 *
 *   mount 1 (early, before the login routes):  app.use(insights.tracker)
 *   mount 2 (with the other routers):          app.use("/api/v1", insights.router)
 *
 * What it records
 *   - Every API action the app makes (login, register, 2FA, device approval,
 *     post, comment, reaction, follow, message, profile view, ...). Named
 *     actions get a friendly name, everything else is logged as api_<verb>.
 *   - Every event the Android app sends to POST /api/v1/track (screens, buttons,
 *     app opens with their traffic source, ...).
 *   - Every email Brevo sends (sent / failed).
 *   - Presence: POST /api/v1/presence/ping every ~45s while the app is open.
 *
 * Dashboard:  https://YOUR-RENDER-URL/api/v1/admin/analytics
 *   (sign in with your control panel email + password; ANALYTICS_KEY is optional)
 * ===================================================================== */

const express = require("express");
const crypto = require("crypto");
const jwt = require("jsonwebtoken");
const { v4: uuidv4 } = require("uuid");
const env = require("../config/env");
const { query, run } = require("../db");

let realtime = null;
try { realtime = require("../websocket/realtime"); } catch (e) { /* optional */ }

const router = express.Router();

const ONLINE_WINDOW_MS = 90 * 1000;   // pinged in the last 90s = online
const KEEP_DAYS = 90;                 // raw events are kept this long

/* ------------------------------ helpers ------------------------------ */
function stamp(ms) { return new Date(ms).toISOString().slice(0, 19).replace("T", " "); }
function ago(ms) { return stamp(Date.now() - ms); }
const DAY = 86400000;
function num(v) { const n = Number(v); return Number.isFinite(n) ? n : 0; }
function cleanName(s) { s = String(s || "").toLowerCase().replace(/[^a-z0-9_]/g, "_").slice(0, 40); return s || null; }
function cleanStr(s, n) { return s == null ? null : String(s).slice(0, n || 120); }

function userFromReq(req) {
  try {
    const h = req.headers.authorization || "";
    if (!h.startsWith("Bearer ")) return null;
    return jwt.verify(h.slice(7), env.jwt.secret).sub || null;
  } catch (e) { return null; }
}
function auth(req, res, next) {
  const id = userFromReq(req);
  if (!id) return res.status(401).json({ success: false, error: "AUTH_REQUIRED" });
  req.userId = id;
  next();
}
async function resolveAll(o) {
  const ks = Object.keys(o);
  const vs = await Promise.all(ks.map((k) => o[k]));
  const out = {};
  ks.forEach((k, i) => { out[k] = vs[i]; });
  return out;
}
async function safe(fn, fallback) { try { return await fn(); } catch (e) { return fallback === undefined ? null : fallback; } }

/* ------------------------------ tables ------------------------------ */
let ready = null;
function ensureTables() {
  if (!ready) {
    ready = (async () => {
      await run(`CREATE TABLE IF NOT EXISTS app_events (
        id TEXT PRIMARY KEY,
        user_id TEXT,
        device_id TEXT,
        name TEXT NOT NULL,
        screen TEXT,
        path TEXT,
        ok INTEGER,
        props TEXT,
        source TEXT NOT NULL DEFAULT 'server',
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`);
      await run("CREATE INDEX IF NOT EXISTS idx_ev_time ON app_events(created_at)");
      await run("CREATE INDEX IF NOT EXISTS idx_ev_name ON app_events(name, created_at)");
      await run("CREATE INDEX IF NOT EXISTS idx_ev_user ON app_events(user_id, created_at)");
      await run(`CREATE TABLE IF NOT EXISTS presence (
        user_id TEXT PRIMARY KEY,
        device_id TEXT,
        screen TEXT,
        state TEXT NOT NULL DEFAULT 'on',
        last_ping TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`);
      console.log("[INSIGHTS] tables ready");
    })().catch((e) => { ready = null; throw e; });
  }
  return ready;
}
ensureTables().catch((e) => console.error("[INSIGHTS] table init failed:", e.message));

/* ------------------------------ event queue ------------------------------
 * Events are queued in memory and written in the background, so tracking can
 * never slow down or break a user request. */
const queue = [];
function record(ev) {
  try {
    if (queue.length > 5000) queue.shift();
    queue.push({
      id: uuidv4(),
      user_id: ev.user_id || null,
      device_id: cleanStr(ev.device_id, 80),
      name: ev.name,
      screen: cleanStr(ev.screen, 60),
      path: cleanStr(ev.path, 120),
      ok: ev.ok == null ? null : (ev.ok ? 1 : 0),
      props: ev.props ? cleanStr(typeof ev.props === "string" ? ev.props : JSON.stringify(ev.props), 800) : null,
      source: ev.source || "server",
      created_at: stamp(ev.ts || Date.now())
    });
    if (queue.length >= 40) flush();
  } catch (e) { /* never throw */ }
}
let flushing = false;
async function flush() {
  if (flushing || !queue.length) return;
  flushing = true;
  try {
    await ensureTables();
    const batch = queue.splice(0, 200);
    for (const e of batch) {
      try {
        await run(
          "INSERT INTO app_events (id,user_id,device_id,name,screen,path,ok,props,source,created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)",
          [e.id, e.user_id, e.device_id, e.name, e.screen, e.path, e.ok, e.props, e.source, e.created_at]
        );
      } catch (err) { /* drop a bad row, keep going */ }
    }
  } catch (e) { /* ignore */ } finally { flushing = false; }
  if (queue.length) setTimeout(flush, 50);
}
if (!process.env.CONNECTO_DISABLE_CRON) {
  setInterval(flush, 4000).unref();
  setInterval(() => {
    run("DELETE FROM app_events WHERE created_at < $1", [ago(KEEP_DAYS * DAY)]).catch(() => {});
  }, 6 * 3600 * 1000).unref();
}

/* Emails: server.js calls this for every Brevo email (see the installer patch). */
global.__trackEmail = function (to, subject, result) {
  try {
    const sent = !!(result && (result.sent === true || result.success === true));
    const domain = String(to || "").split("@")[1] || "";
    record({
      name: sent ? "email_sent" : "email_failed",
      ok: sent,
      props: { subject: cleanStr(subject, 80), domain, reason: sent ? null : cleanStr(result && (result.reason || result.error), 60) }
    });
  } catch (e) { /* ignore */ }
};

/* ------------------------------ server-side tracker ------------------------------ */
const SKIP = /^\/(track|presence|health|admin\/analytics|device-approval\/heartbeat|posts\/[^/]+\/view|feed\/signals|notifications\/unread-count)/;

function normalize(p) {
  return p
    .replace(/^\/api\/v1/, "")
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, ":id")
    .replace(/\/[0-9]{3,}(?=\/|$)/g, "/:id")
    .replace(/\/[A-Za-z0-9_-]{24,}(?=\/|$)/g, "/:id")
    .replace(/\/+$/, "") || "/";
}

function classify(method, path, status, body) {
  const ok = status >= 200 && status < 400 && !(body && body.success === false);
  const b = body || {};
  if (method === "POST" && /^\/auth\/login/.test(path)) {
    if (b.deviceApprovalRequired) return { name: "login_device_approval", ok: true };
    if (b.twoFactorRequired || b.requires2fa || b.challengeId) return { name: "login_2fa_challenge", ok: true };
    if (status === 429) return { name: "login_locked", ok: false };
    return { name: ok && (b.accessToken || b.token || (b.data && b.data.accessToken) || (b.tokens && b.tokens.accessToken) || b.user) ? "login_success" : "login_failed", ok };
  }
  if (method === "POST" && /^\/auth\/(register|signup|sign-up)/.test(path)) return { name: ok ? "register_success" : "register_failed", ok };
  if (method === "POST" && /^\/auth\/logout/.test(path)) return { name: "logout", ok };
  if (method === "POST" && /^\/auth\/(forgot|reset)/.test(path)) return { name: "password_reset_" + (/reset/.test(path) ? "done" : "requested"), ok };
  if (method === "POST" && /^\/auth\/(verify|confirm)/.test(path)) return { name: "email_verify_attempt", ok };
  if (/(^|\/)(2fa|twofa)(\/|$)/.test(path)) {
    const last = path.split("/").filter(Boolean).pop().replace(/[^a-z0-9_]/gi, "_");
    return { name: "twofa_" + last, ok };
  }
  if (method === "POST" && /^\/device-approval\//.test(path)) {
    return { name: "device_" + path.split("/").filter(Boolean).pop().replace(/[^a-z0-9_]/gi, "_"), ok };
  }
  if (method === "POST" && /^\/posts$/.test(path)) return { name: "post_created", ok };
  if (method === "DELETE" && /^\/posts\/:id$/.test(path)) return { name: "post_deleted", ok };
  if (method === "POST" && /^\/posts\/:id\/(react|reaction|reactions|like)/.test(path)) return { name: "post_reaction", ok };
  if (method === "POST" && /^\/posts\/:id\/comments?$/.test(path)) return { name: "comment_created", ok };
  if (method === "POST" && /^\/posts\/:id\/(share|repost)/.test(path)) return { name: "post_shared", ok };
  if (method === "POST" && /^\/users\/:id\/follow$/.test(path)) return { name: "follow", ok };
  if (method === "DELETE" && /^\/users\/:id\/follow$/.test(path)) return { name: "unfollow", ok };
  if (method === "POST" && /(^|\/)view\/:id$/.test(path)) return { name: "profile_viewed", ok };
  if (method === "POST" && /\/messages$/.test(path)) return { name: "message_sent", ok };
  if (method === "POST" && /^\/stories/.test(path)) return { name: "story_created", ok };
  if (method === "GET" && /^\/feed\/smart$/.test(path)) return { name: "feed_loaded", ok };
  if (method === "GET") return null; // other reads are not logged (too noisy)
  return { name: "api_" + method.toLowerCase(), ok };
}

function tracker(req, res, next) {
  try {
    const method = req.method;
    if (method === "OPTIONS" || method === "HEAD") return next();
    const raw = (req.originalUrl || req.url || "").split("?")[0];
    if (!raw.startsWith("/api/v1")) return next();
    const path = normalize(raw);
    if (SKIP.test(path)) return next();

    let body = null;
    const origJson = res.json;
    res.json = function (b) { body = b; return origJson.apply(this, arguments); };

    res.on("finish", () => {
      try {
        const c = classify(method, path, res.statusCode, body);
        if (!c) return;
        let uid = userFromReq(req);
        if (!uid && body) {
          uid = (body.user && body.user.id) || (body.data && body.data.user && body.data.user.id) || null;
          if (!uid) {
            const t = body.accessToken || body.token || (body.data && body.data.accessToken) || (body.tokens && body.tokens.accessToken);
            if (t) { try { const d = jwt.decode(t); uid = d && d.sub; } catch (e) { /* ignore */ } }
          }
        }
        record({
          user_id: uid,
          device_id: req.headers["x-device-id"],
          name: c.name,
          path: method + " " + path,
          ok: c.ok && res.statusCode < 400,
          props: res.statusCode >= 400 ? { status: res.statusCode, error: body && (body.error || body.message) ? String(body.error || body.message).slice(0, 60) : undefined } : null,
          source: "server"
        });
      } catch (e) { /* ignore */ }
    });
  } catch (e) { /* ignore */ }
  next();
}

/* ------------------------------ client routes ------------------------------ */
const rl = new Map();
function limited(key, max) {
  const now = Date.now();
  const a = (rl.get(key) || []).filter((t) => now - t < 60000);
  a.push(now);
  rl.set(key, a);
  if (rl.size > 5000) rl.clear();
  return a.length > max;
}

router.post("/track", async (req, res) => {
  try {
    const uid = userFromReq(req);
    const ip = (req.headers["x-forwarded-for"] || req.ip || "").toString().split(",")[0].trim();
    if (limited("t:" + (uid || ip), 40)) return res.status(429).json({ success: false });
    const list = Array.isArray(req.body && req.body.events) ? req.body.events.slice(0, 50) : [];
    const device = cleanStr(req.headers["x-device-id"] || (req.body && req.body.deviceId), 80);
    let n = 0;
    for (const e of list) {
      const name = cleanName(e && e.name);
      if (!name) continue;
      let props = null;
      if (e.props && typeof e.props === "object") props = e.props;
      record({
        user_id: uid, device_id: device, name,
        screen: e.screen, props, source: "app",
        ts: Number.isFinite(Number(e.ts)) && Math.abs(Date.now() - Number(e.ts)) < 3 * DAY ? Number(e.ts) : Date.now()
      });
      n++;
    }
    res.json({ success: true, accepted: n });
  } catch (e) { res.json({ success: true, accepted: 0 }); }
});

router.post("/presence/ping", auth, async (req, res) => {
  try {
    await ensureTables();
    const state = req.body && req.body.state === "off" ? "off" : "on";
    await run(
      `INSERT INTO presence (user_id, device_id, screen, state, last_ping) VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT(user_id) DO UPDATE SET device_id=excluded.device_id, screen=excluded.screen, state=excluded.state, last_ping=excluded.last_ping`,
      [req.userId, cleanStr(req.headers["x-device-id"], 80), cleanStr(req.body && req.body.screen, 60), state, stamp(Date.now())]
    );
    res.json({ success: true });
  } catch (e) { res.json({ success: false }); }
});

/* ------------------------------ dashboard data ------------------------------ */
async function adminOk(req) {
  // Option A: the same email + password you use for the control panel (/control-api/login)
  try {
    const h = String(req.headers.authorization || "");
    if (h.startsWith("Bearer ")) {
      const hash = crypto.createHash("sha256").update(h.slice(7)).digest("hex");
      const r = await query(
        `SELECT s.expires_at, s.revoked_at, a.is_active FROM control_sessions s
           JOIN control_admins a ON a.id = s.admin_id WHERE s.token_hash = $1 LIMIT 1`, [hash]);
      const row = r.rows && r.rows[0];
      if (row && !row.revoked_at && row.is_active && new Date(row.expires_at) > new Date()) return "ok";
    }
  } catch (e) { /* fall through */ }
  // Option B (optional): a secret key in the ANALYTICS_KEY environment variable
  const key = process.env.ANALYTICS_KEY;
  const given = String((req.headers && req.headers["x-analytics-key"]) || "");
  if (key && given) {
    const a = crypto.createHash("sha256").update(given).digest();
    const b = crypto.createHash("sha256").update(key).digest();
    if (crypto.timingSafeEqual(a, b)) return "ok";
  }
  return "bad";
}

async function one(sql, params) {
  const r = await query(sql, params || []);
  return r.rows && r.rows[0] ? r.rows[0] : {};
}
async function many(sql, params) {
  const r = await query(sql, params || []);
  return r.rows || [];
}
function displayName(r) {
  const n = `${r.first_name || ""} ${r.surname || ""}`.trim();
  return n || r.username || String(r.user_id || r.id || "").slice(0, 8);
}

async function onlineNow() {
  const since = stamp(Date.now() - ONLINE_WINDOW_MS);
  const rows = await safe(() => many(
    `SELECT p.user_id, p.screen, p.last_ping, u.username, u.first_name, u.surname, u.country, u.state
       FROM presence p JOIN users u ON u.id = p.user_id
      WHERE p.state='on' AND p.last_ping >= $1 ORDER BY p.last_ping DESC LIMIT 300`, [since]), []);
  const seen = new Set(rows.map((r) => r.user_id));
  // older app versions: they only hold a websocket, so also count those
  if (realtime && realtime.isOnline) {
    const cand = await safe(() => many(
      `SELECT DISTINCT s.user_id, u.username, u.first_name, u.surname, u.country, u.state
         FROM sessions s JOIN users u ON u.id = s.user_id
        WHERE s.last_seen_at >= $1 AND s.revoked_at IS NULL LIMIT 300`, [ago(10 * 60000)]), []);
    for (const c of cand) {
      if (!seen.has(c.user_id) && realtime.isOnline(c.user_id)) { rows.push({ ...c, screen: null, last_ping: null }); seen.add(c.user_id); }
    }
  }
  return rows;
}

let sumCache = { at: 0, v: null, p: null };
async function summary() {
  if (sumCache.v && Date.now() - sumCache.at < 20000) return sumCache.v;
  if (sumCache.p) return sumCache.p;
  sumCache.p = summaryRaw().then((v) => { sumCache = { at: Date.now(), v, p: null }; return v; }, (e) => { sumCache.p = null; throw e; });
  return sumCache.p;
}
async function summaryRaw() {
  await ensureTables();
  await flush();
  const t1 = ago(DAY), t7 = ago(7 * DAY), t30 = ago(30 * DAY), t14 = ago(14 * DAY);
  const out = { generatedAt: new Date().toISOString() };

  /* ---------- users ---------- */
  out.users = {
    total: num((await safe(() => one("SELECT COUNT(*) c FROM users WHERE deleted_at IS NULL"), {})).c),
    newToday: num((await safe(() => one("SELECT COUNT(*) c FROM users WHERE created_at >= $1", [t1]), {})).c),
    new7d: num((await safe(() => one("SELECT COUNT(*) c FROM users WHERE created_at >= $1", [t7]), {})).c),
    new30d: num((await safe(() => one("SELECT COUNT(*) c FROM users WHERE created_at >= $1", [t30]), {})).c),
    emailVerified: await safe(async () => num((await one("SELECT COUNT(*) c FROM users WHERE email_verified_at IS NOT NULL AND deleted_at IS NULL")).c)),
    twofaOn: num((await safe(() => one("SELECT COUNT(*) c FROM user_2fa WHERE enabled=1"), {})).c),
    loggedInAccounts: num((await safe(() => one("SELECT COUNT(DISTINCT user_id) c FROM sessions WHERE revoked_at IS NULL"), {})).c)
  };
  out.users.twofaOff = Math.max(0, out.users.total - out.users.twofaOn);
  out.users.loggedOutAccounts = Math.max(0, out.users.total - out.users.loggedInAccounts);

  /* ---------- active users (DAU / WAU / MAU) ---------- */
  /* DAU/WAU/MAU = distinct people who did ANYTHING (each source is read on its own, so one missing table can't zero the count) */
  const SOURCES = [
    ["app_events", "SELECT DISTINCT user_id u FROM app_events WHERE user_id IS NOT NULL AND created_at >= $1"],
    ["sessions", "SELECT DISTINCT user_id u FROM sessions WHERE last_seen_at >= $1"],
    ["presence", "SELECT DISTINCT user_id u FROM presence WHERE last_ping >= $1"],
    ["posts", "SELECT DISTINCT author_id u FROM posts WHERE created_at >= $1"],
    ["comments", "SELECT DISTINCT author_id u FROM comments WHERE created_at >= $1"],
    ["reactions", "SELECT DISTINCT user_id u FROM reactions WHERE created_at >= $1"],
    ["messages", "SELECT DISTINCT sender_id u FROM messages WHERE sent_at >= $1"],
    ["post_views", "SELECT DISTINCT viewer_id u FROM post_views WHERE created_at >= $1"],
    ["follows", "SELECT DISTINCT follower_id u FROM follows WHERE created_at >= $1"],
    ["logins", "SELECT DISTINCT user_id u FROM sessions WHERE created_at >= $1"]
  ];
  const usedSources = new Set();
  const activeSet = async (t) => {
    const set = new Set();
    for (const [name, sql] of SOURCES) {
      try { const r = await many(sql, [t]); if (r.length || true) usedSources.add(name); r.forEach((x) => { if (x.u) set.add(String(x.u)); }); } catch (e) { /* source not available */ }
    }
    return set;
  };
  const s30 = await activeSet(t30), s7 = await activeSet(t7), s1 = await activeSet(t1);
  const dau = s1.size, wau = s7.size, mau = s30.size;
  out.active = { dau, wau, mau, stickiness: mau ? Math.round((dau / mau) * 100) : 0, sources: Array.from(usedSources), note: "Counts every person who posted, commented, reacted, messaged, viewed, followed, logged in or opened the app in the window. Older app versions that do not report opens are still counted through their actions." };
  out.activeTrend = await safe(() => many(
    `SELECT substr(created_at,1,10) d, COUNT(DISTINCT user_id) users, COUNT(*) events
       FROM app_events WHERE created_at >= $1 GROUP BY d ORDER BY d`, [t14]), []);

  /* ---------- presence: online / offline / chatting ---------- */
  const online = await onlineNow();
  const chattingIds = new Set();
  if (realtime && realtime.activeConversation) {
    for (const o of online) { if (realtime.activeConversation(o.user_id)) chattingIds.add(o.user_id); }
  }
  const recentSenders = await safe(() => many("SELECT DISTINCT sender_id FROM messages WHERE sent_at >= $1", [ago(2 * 60000)]), []);
  for (const r of recentSenders) chattingIds.add(r.sender_id);
  const mapUser = (r) => ({
    id: r.user_id, name: displayName(r), username: r.username, country: r.country || null,
    state: r.state || null, screen: r.screen || null, lastPing: r.last_ping || null
  });
  const onlineList = online.map(mapUser);
  out.presence = {
    onlineCount: onlineList.length,
    offlineCount: Math.max(0, out.users.total - onlineList.length),
    chattingNow: onlineList.filter((u) => chattingIds.has(u.id)).length,
    notChattingNow: onlineList.filter((u) => !chattingIds.has(u.id)).length,
    online: onlineList.slice(0, 100).map((u) => ({ ...u, chatting: chattingIds.has(u.id) })),
    recentlyOffline: await safe(() => many(
      `SELECT p.user_id, p.last_ping, p.screen, u.username, u.first_name, u.surname, u.country, u.state
         FROM presence p JOIN users u ON u.id = p.user_id
        WHERE NOT (p.state='on' AND p.last_ping >= $1) ORDER BY p.last_ping DESC LIMIT 50`, [stamp(Date.now() - ONLINE_WINDOW_MS)]), []).then((r) => r.map(mapUser)),
    onlineByCountry: Object.entries(onlineList.reduce((m, u) => { const k = u.country || "Unknown"; m[k] = (m[k] || 0) + 1; return m; }, {})).sort((a, b) => b[1] - a[1]).map(([country, count]) => ({ country, count }))
  };

  /* ---------- geography ---------- */
  out.geo = await resolveAll({
    usersByCountry: safe(() => many(
      "SELECT COALESCE(NULLIF(country,''),'Unknown') k, COUNT(*) c FROM users WHERE deleted_at IS NULL GROUP BY k ORDER BY c DESC LIMIT 25"), []),
    usersByState: safe(() => many(
      "SELECT COALESCE(NULLIF(country,''),'Unknown') country, COALESCE(NULLIF(state,''),'Unknown') k, COUNT(*) c FROM users WHERE deleted_at IS NULL GROUP BY country, k ORDER BY c DESC LIMIT 25"), []),
    activeByCountry30d: safe(() => many(
      `SELECT COALESCE(NULLIF(u.country,''),'Unknown') k, COUNT(*) c FROM users u
        WHERE u.id IN (SELECT user_id FROM app_events WHERE user_id IS NOT NULL AND created_at >= $1
                       UNION SELECT user_id FROM sessions WHERE last_seen_at >= $2
                       UNION SELECT user_id FROM presence WHERE last_ping >= $3)
        GROUP BY k ORDER BY c DESC LIMIT 25`, [t30, t30, t30]), []),
    activeByState30d: safe(() => many(
      `SELECT COALESCE(NULLIF(u.country,''),'Unknown') country, COALESCE(NULLIF(u.state,''),'Unknown') k, COUNT(*) c FROM users u
        WHERE u.id IN (SELECT user_id FROM app_events WHERE user_id IS NOT NULL AND created_at >= $1
                       UNION SELECT user_id FROM sessions WHERE last_seen_at >= $2
                       UNION SELECT user_id FROM presence WHERE last_ping >= $3)
        GROUP BY country, k ORDER BY c DESC LIMIT 25`, [t30, t30, t30]), [])
  });


  /* ---------- posts ---------- */
  const pc = async (t) => num((await safe(() => one("SELECT COUNT(*) c FROM posts WHERE deleted_at IS NULL AND created_at >= $1", [t]), {})).c);
  const recent = await safe(() => many(
    `SELECT p.id, substr(COALESCE(p.text,''),1,70) title, u.username, p.created_at,
            (SELECT COUNT(*) FROM reactions r WHERE r.post_id = p.id) likes,
            (SELECT COUNT(*) FROM comments c WHERE c.post_id = p.id AND c.deleted_at IS NULL) comments,
            (SELECT COUNT(*) FROM post_views v WHERE v.post_id = p.id) views
       FROM posts p JOIN users u ON u.id = p.author_id
      WHERE p.deleted_at IS NULL AND p.created_at >= $1 ORDER BY p.created_at DESC LIMIT 500`, [t30]), []);
  const scored = recent.map((p) => ({ ...p, likes: num(p.likes), comments: num(p.comments), views: num(p.views), score: num(p.likes) * 3 + num(p.comments) * 5 + num(p.views) }));
  const old = scored.filter((p) => new Date(String(p.created_at).replace(" ", "T") + "Z").getTime() < Date.now() - DAY);
  out.posts = {
    today: await pc(t1), last7d: await pc(t7), last30d: await pc(t30),
    perDay: await safe(() => many("SELECT substr(created_at,1,10) d, COUNT(*) c FROM posts WHERE deleted_at IS NULL AND created_at >= $1 GROUP BY d ORDER BY d", [t14]), []),
    viral: num((await safe(() => one("SELECT COUNT(*) c FROM post_stats WHERE stage >= 4"), {})).c),
    top: [...scored].sort((a, b) => b.score - a.score).slice(0, 10),
    lowest: [...old].sort((a, b) => a.score - b.score).slice(0, 10)
  };

  /* ---------- chat ---------- */
  const mc = async (t) => num((await safe(() => one("SELECT COUNT(*) c FROM messages WHERE sent_at >= $1", [t]), {})).c);
  out.chat = {
    messagesToday: await mc(t1), messages7d: await mc(t7), messages30d: await mc(t30),
    chattersToday: num((await safe(() => one("SELECT COUNT(DISTINCT sender_id) c FROM messages WHERE sent_at >= $1", [t1]), {})).c),
    activeConversationsToday: num((await safe(() => one("SELECT COUNT(DISTINCT conversation_id) c FROM messages WHERE sent_at >= $1", [t1]), {})).c)
  };

  /* ---------- profiles ---------- */
  const pv = async (t) => {
    const a = await safe(() => one("SELECT COUNT(*) c FROM profile_views WHERE created_at >= $1", [t]));
    if (a) return num(a.c);
    const b = await safe(() => one("SELECT COUNT(*) c FROM profile_views WHERE viewed_at >= $1", [t]), {});
    return num(b.c);
  };
  out.profileViews = { today: await pv(t1), last7d: await pv(t7), last30d: await pv(t30) };

  /* ---------- events: funnels, buttons, screens, traffic ---------- */
  const count = async (names, t) => {
    const ph = names.map((_, i) => "$" + (i + 2)).join(",");
    const rows = await safe(() => many(`SELECT name, COUNT(*) c FROM app_events WHERE created_at >= $1 AND name IN (${ph}) GROUP BY name`, [t, ...names]), []);
    const m = {}; names.forEach((n) => (m[n] = 0)); rows.forEach((r) => (m[r.name] = num(r.c))); return m;
  };
  const funnel = ["register_success", "register_failed", "login_success", "login_failed", "login_locked", "login_device_approval", "login_2fa_challenge", "logout", "email_sent", "email_failed", "password_reset_requested", "email_verify_attempt"];
  out.funnel = { last24h: await count(funnel, t1), last30d: await count(funnel, t30) };
  out.security = await resolveAll({
    twofaEvents30d: safe(() => many("SELECT name, SUM(CASE WHEN ok=1 THEN 1 ELSE 0 END) ok, SUM(CASE WHEN ok=1 THEN 0 ELSE 1 END) failed FROM app_events WHERE created_at >= $1 AND name LIKE 'twofa_%' GROUP BY name ORDER BY name", [t30]), []),
    deviceEvents30d: safe(() => many("SELECT name, COUNT(*) c FROM app_events WHERE created_at >= $1 AND name LIKE 'device_%' GROUP BY name ORDER BY c DESC", [t30]), [])
  });

  out.emails = await resolveAll({
    bySubject30d: safe(() => many(
      "SELECT json_extract(props,'$.subject') subject, name, COUNT(*) c FROM app_events WHERE created_at >= $1 AND name IN ('email_sent','email_failed') GROUP BY subject, name ORDER BY c DESC LIMIT 30", [t30]), []),
    failureReasons30d: safe(() => many(
      "SELECT json_extract(props,'$.reason') reason, COUNT(*) c FROM app_events WHERE created_at >= $1 AND name='email_failed' GROUP BY reason ORDER BY c DESC LIMIT 10", [t30]), [])
  });

  out.events = await resolveAll({
    top30d: safe(() => many(
      "SELECT name, COUNT(*) c, COUNT(DISTINCT user_id) users FROM app_events WHERE created_at >= $1 AND name NOT LIKE 'api\\_%' ESCAPE '\\' GROUP BY name ORDER BY c DESC LIMIT 40", [t30]), []),
    topApi30d: safe(() => many(
      "SELECT path, COUNT(*) c, SUM(CASE WHEN ok=1 THEN 0 ELSE 1 END) failed FROM app_events WHERE created_at >= $1 AND name LIKE 'api\\_%' ESCAPE '\\' GROUP BY path ORDER BY c DESC LIMIT 25", [t30]), []),
    topScreens30d: safe(() => many(
      "SELECT screen k, COUNT(*) c, COUNT(DISTINCT user_id) users FROM app_events WHERE created_at >= $1 AND name='screen_view' GROUP BY screen ORDER BY c DESC LIMIT 25", [t30]), []),
    topButtons30d: safe(() => many(
      "SELECT json_extract(props,'$.button') button, screen, COUNT(*) c, COUNT(DISTINCT user_id) users FROM app_events WHERE created_at >= $1 AND name='button_click' GROUP BY button, screen ORDER BY c DESC LIMIT 40", [t30]), []),
    traffic30d: safe(() => many(
      "SELECT COALESCE(json_extract(props,'$.source'),'organic') k, COUNT(*) c, COUNT(DISTINCT user_id) users FROM app_events WHERE created_at >= $1 AND name='app_foreground' GROUP BY k ORDER BY c DESC", [t30]), []),
    deviceModels30d: safe(() => many(
      "SELECT COALESCE(json_extract(props,'$.model'),'unknown') k, COUNT(DISTINCT user_id) c FROM app_events WHERE created_at >= $1 AND name='app_foreground' GROUP BY k ORDER BY c DESC LIMIT 15", [t30]), [])
  });


  /* ---------- retention ---------- */
  const ret = async (day) => {
    const r = await safe(() => one(
      `SELECT COUNT(*) total,
              SUM(CASE WHEN EXISTS (SELECT 1 FROM app_events e WHERE e.user_id = u.id
                    AND e.created_at >= datetime(u.created_at, '+${day} day') AND e.created_at < datetime(u.created_at, '+${day + 1} day')) THEN 1 ELSE 0 END) back
         FROM users u WHERE u.created_at >= $1 AND u.created_at < $2`, [ago(40 * DAY), ago((day + 1) * DAY)]), {});
    const total = num(r.total), back = num(r.back);
    return { cohort: total, returned: back, percent: total ? Math.round((back / total) * 100) : 0 };
  };
  out.retention = { day1: await ret(1), day7: await ret(7), day30: await ret(30) };

  return out;
}

router.get("/admin/analytics/summary", async (req, res) => {
  if ((await adminOk(req)) !== "ok") return res.status(401).json({ success: false, error: "LOGIN_REQUIRED" });
  try { res.json({ success: true, data: await summary() }); }
  catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

router.get("/admin/analytics", (req, res) => {
  let slug = "hq-3f9a7c1d52e84b60";
  try { slug = require("./adminhub").PANEL_SLUG; } catch (e) { /* keep default */ }
  res.redirect("/api/v1/" + slug);
});

/* ------------------------------ dashboard page ------------------------------ */
const PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Connecto Insights</title>
<style>
:root{--bg:#0f1115;--card:#181b22;--line:#262a33;--fg:#e8eaf0;--mut:#8b93a5;--acc:#4f8cff;--ok:#33c481;--bad:#ff5d6c}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:14px/1.45 system-ui,sans-serif}
header{position:sticky;top:0;background:var(--bg);border-bottom:1px solid var(--line);padding:12px 16px;display:flex;justify-content:space-between;align-items:center;z-index:2}
h1{font-size:17px;margin:0}small,.mut{color:var(--mut)}main{padding:16px;max-width:1200px;margin:auto}
h2{font-size:13px;letter-spacing:.06em;text-transform:uppercase;color:var(--mut);margin:26px 0 10px}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:10px}
.k{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:12px}
.k b{display:block;font-size:24px;margin-top:2px}.k span{color:var(--mut);font-size:12px}
.two{display:grid;grid-template-columns:repeat(auto-fit,minmax(320px,1fr));gap:12px}
.box{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:12px;overflow:auto}
.box h3{margin:0 0 8px;font-size:13px}
table{width:100%;border-collapse:collapse}td,th{padding:5px 6px;border-bottom:1px solid var(--line);text-align:left;font-size:13px}th{color:var(--mut);font-weight:500}
td.n,th.n{text-align:right;font-variant-numeric:tabular-nums}.dot{display:inline-block;width:8px;height:8px;border-radius:50%;background:var(--ok);margin-right:6px}
.chat{background:var(--acc);color:#fff;border-radius:6px;padding:1px 6px;font-size:11px;margin-left:6px}.bad{color:var(--bad)}.ok{color:var(--ok)}
.bar{height:6px;background:var(--acc);border-radius:3px}
</style></head><body>
<header><h1>Connecto Insights</h1><small id="st">loading...</small></header><main id="m"></main>
<script>
var KEY=new URLSearchParams(location.search).get('key')||'';
var TOK='';try{TOK=sessionStorage.getItem('ctok')||''}catch(e){}
function hdr(){var h={};if(KEY)h['x-analytics-key']=KEY;if(TOK)h['Authorization']='Bearer '+TOK;return h}
function loginForm(msg){document.getElementById('st').textContent='sign in';document.getElementById('m').innerHTML='<div class="box" style="max-width:360px;margin:40px auto"><h3>Admin sign in</h3><p class="mut">Use your control panel email and password.</p><input id="em" type="email" placeholder="Email" style="width:100%;padding:10px;margin:6px 0;border-radius:8px;border:1px solid var(--line);background:var(--bg);color:var(--fg)"><input id="pw" type="password" placeholder="Password" style="width:100%;padding:10px;margin:6px 0;border-radius:8px;border:1px solid var(--line);background:var(--bg);color:var(--fg)"><button onclick="doLogin()" style="width:100%;padding:10px;border:0;border-radius:8px;background:var(--acc);color:#fff;font-size:15px">Sign in</button><p class="bad" id="le">'+esc(msg||'')+'</p></div>'}
function doLogin(){fetch('/control-api/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({email:document.getElementById('em').value,password:document.getElementById('pw').value})}).then(function(r){return r.json()}).then(function(j){if(j&&j.token){TOK=j.token;try{sessionStorage.setItem('ctok',TOK)}catch(e){}load()}else document.getElementById('le').textContent='Wrong email or password'}).catch(function(){document.getElementById('le').textContent='Could not reach the server'})}
function esc(s){return String(s==null?'':s).replace(/[&<>"]/g,function(c){return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]})}
function n(v){v=Number(v)||0;if(v>=1e6)return (v/1e6).toFixed(1).replace(/\\.0$/,'')+'M';if(v>=1e4)return (v/1e3).toFixed(1).replace(/\\.0$/,'')+'K';return String(v)}
function K(l,v,s){return '<div class="k"><span>'+esc(l)+'</span><b>'+esc(v)+'</b>'+(s?'<span>'+esc(s)+'</span>':'')+'</div>'}
function T(title,cols,rows){var h='<div class="box"><h3>'+esc(title)+'</h3><table><tr>'+cols.map(function(c){return '<th class="'+(c[2]||'')+'">'+esc(c[0])+'</th>'}).join('')+'</tr>';
 if(!rows||!rows.length)h+='<tr><td colspan="'+cols.length+'" class="mut">no data yet</td></tr>';
 (rows||[]).forEach(function(r){h+='<tr>'+cols.map(function(c){var v=typeof c[1]==='function'?c[1](r):r[c[1]];return '<td class="'+(c[2]||'')+'">'+(c[3]?v:esc(v))+'</td>'}).join('')+'</tr>'});return h+'</table></div>'}
function pair(o){return Object.keys(o||{}).map(function(k){return [k,o[k]]})}
function load(){
 fetch(location.pathname.replace(/\\/$/,'')+'/summary',{headers:hdr()}).then(function(r){return r.json()}).then(function(j){
  if(!j.success){if(j.error==='LOGIN_REQUIRED'){loginForm();return}document.getElementById('st').textContent=j.error||'error';return}
  var d=j.data,u=d.users,a=d.active,p=d.presence,po=d.posts,c=d.chat,f=d.funnel,h='';
  h+='<h2>Right now</h2><div class="grid">'+K('Online now',n(p.onlineCount))+K('Offline',n(p.offlineCount))+K('Chatting now',n(p.chattingNow))+K('Online, not chatting',n(p.notChattingNow))+K('Logged-in accounts',n(u.loggedInAccounts))+K('Logged-out accounts',n(u.loggedOutAccounts))+'</div>';
  h+='<h2>Active users</h2><div class="grid">'+K('DAU (24h)',n(a.dau))+K('WAU (7d)',n(a.wau))+K('MAU (30d)',n(a.mau))+K('Stickiness',a.stickiness+'%','DAU / MAU')+K('Day-1 retention',d.retention.day1.percent+'%',d.retention.day1.returned+' of '+d.retention.day1.cohort)+K('Day-7 retention',d.retention.day7.percent+'%',d.retention.day7.returned+' of '+d.retention.day7.cohort)+K('Day-30 retention',d.retention.day30.percent+'%',d.retention.day30.returned+' of '+d.retention.day30.cohort)+'</div>';
  h+='<div class="two" style="margin-top:12px">'+T('Active users per day',[['Day','d'],['Users','users','n'],['Events','events','n']],d.activeTrend)+T('Online now',[['Who',function(r){return '<span class="dot"></span>'+esc(r.name)+(r.chatting?'<span class="chat">chatting</span>':'')},'','1'],['Where',function(r){return [r.state,r.country].filter(Boolean).join(', ')}],['Screen','screen']],p.online)+T('Recently offline',[['Who','name'],['Where',function(r){return [r.state,r.country].filter(Boolean).join(', ')}],['Last seen','lastPing']],p.recentlyOffline)+T('Online by country',[['Country','country'],['Online','count','n']],p.onlineByCountry)+'</div>';
  h+='<h2>Accounts</h2><div class="grid">'+K('Total accounts',n(u.total))+K('New today',n(u.newToday))+K('New 7 days',n(u.new7d))+K('New 30 days',n(u.new30d))+K('Email verified',u.emailVerified==null?'?':n(u.emailVerified))+K('2FA enabled',n(u.twofaOn))+K('2FA not enabled',n(u.twofaOff))+'</div>';
  h+='<h2>Sign-up, login, security (30 days)</h2><div class="grid">'+pair(f.last30d).map(function(x){return K(x[0].replace(/_/g,' '),n(x[1]),'24h: '+n(f.last24h[x[0]]))}).join('')+'</div>';
  h+='<div class="two" style="margin-top:12px">'+T('2FA actions',[['Action','name'],['OK','ok','n'],['Failed','failed','n']],d.security.twofaEvents30d)+T('Device approval',[['Action','name'],['Count','c','n']],d.security.deviceEvents30d)+'</div>';
  h+='<h2>Emails (Brevo)</h2><div class="two">'+T('By subject',[['Subject','subject'],['Result','name'],['Count','c','n']],d.emails.bySubject30d)+T('Failure reasons',[['Reason','reason'],['Count','c','n']],d.emails.failureReasons30d)+'</div>';
  h+='<h2>Posts</h2><div class="grid">'+K('Posts today',n(po.today))+K('Posts 7 days',n(po.last7d))+K('Posts 30 days',n(po.last30d))+K('Viral posts',n(po.viral))+'</div>';
  var pc=[['Post',function(r){return esc(r.title||'(media post)')+' <span class="mut">@'+esc(r.username)+'</span>'},'','1'],['Likes','likes','n'],['Comments','comments','n'],['Views','views','n'],['Score','score','n']];
  h+='<div class="two" style="margin-top:12px">'+T('Highest engagement (30d)',pc,po.top)+T('Lowest engagement (older than 24h)',pc,po.lowest)+T('Posts per day',[['Day','d'],['Posts','c','n']],po.perDay)+'</div>';
  h+='<h2>Chat and profiles</h2><div class="grid">'+K('Messages today',n(c.messagesToday))+K('Messages 7d',n(c.messages7d))+K('Messages 30d',n(c.messages30d))+K('People chatting today',n(c.chattersToday))+K('Active chats today',n(c.activeConversationsToday))+K('Profile views today',n(d.profileViews.today))+K('Profile views 7d',n(d.profileViews.last7d))+K('Profile views 30d',n(d.profileViews.last30d))+'</div>';
  h+='<h2>Where users are</h2><div class="two">'+T('Accounts by country',[['Country','k'],['Accounts','c','n']],d.geo.usersByCountry)+T('Active in last 30 days by country',[['Country','k'],['Users','c','n']],d.geo.activeByCountry30d)+T('Accounts by state',[['State',function(r){return r.k+', '+r.country}],['Accounts','c','n']],d.geo.usersByState)+T('Active in last 30 days by state',[['State',function(r){return r.k+', '+r.country}],['Users','c','n']],d.geo.activeByState30d)+'</div>';
  h+='<h2>Traffic and clicks (30 days)</h2><div class="two">'+T('Where opens come from',[['Source','k'],['Opens','c','n'],['Users','users','n']],d.events.traffic30d)+T('Top screens',[['Screen','k'],['Views','c','n'],['Users','users','n']],d.events.topScreens30d)+T('Top buttons',[['Button','button'],['Screen','screen'],['Clicks','c','n'],['Users','users','n']],d.events.topButtons30d)+T('Devices',[['Model','k'],['Users','c','n']],d.events.deviceModels30d)+T('All app events',[['Event','name'],['Count','c','n'],['Users','users','n']],d.events.top30d)+T('API actions',[['Endpoint','path'],['Count','c','n'],['Failed','failed','n']],d.events.topApi30d)+'</div>';
  document.getElementById('m').innerHTML=h;document.getElementById('st').textContent='updated '+new Date(d.generatedAt).toLocaleTimeString()+' (refreshes every 30s)';
 }).catch(function(e){document.getElementById('st').textContent='could not load: '+e.message});
}
load();setInterval(function(){if(TOK||KEY)load()},30000);
</script></body></html>`;

module.exports = { router, tracker, record, _test: { classify, normalize, summary, flush, onlineNow } };
