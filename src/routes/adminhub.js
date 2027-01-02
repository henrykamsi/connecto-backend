/* =====================================================================
 * Connecto Admin HQ  (your private administration panel)
 * File: src/routes/adminhub.js
 *
 *   early mount:  app.use(adminhub.guard)          -> makes blocks, suspensions,
 *                 restrictions, maintenance, switches and forced logout REAL
 *   router mount: app.use("/api/v1", adminhub.router)
 *
 *   Panel page:   /api/v1/<PANEL_SLUG>     (secret link, then email + password)
 *   Admin API:    /api/v1/hq/...           (needs the control panel login token)
 * ===================================================================== */

const express = require("express");
const crypto = require("crypto");
const jwt = require("jsonwebtoken");
const { v4: uuidv4 } = require("uuid");
const env = require("../config/env");
const { query, run } = require("../db");

let notifySvc = null;
try { notifySvc = require("../services/notifications"); } catch (e) { /* optional */ }
let insights = null;
try { insights = require("./insights"); } catch (e) { /* optional */ }

const router = express.Router();
const PANEL_SLUG = process.env.ADMIN_PANEL_SLUG || "hq-3f9a7c1d52e84b60";

/* ------------------------------ helpers ------------------------------ */
const DAY = 86400000;
const iso = (ms) => new Date(ms).toISOString();
const nowIso = () => iso(Date.now());
function num(v) { const n = Number(v); return Number.isFinite(n) ? n : 0; }
async function rows(sql, p) { try { return (await query(sql, p || [])).rows || []; } catch (e) { return []; } }
async function one(sql, p) { const r = await rows(sql, p); return r[0] || null; }
function s(v, n) { return v == null ? "" : String(v).trim().slice(0, n || 200); }
const DURATIONS = {
  "1min": 60000, "1hour": 3600000, "24hours": DAY, "1day": DAY, "7days": 7 * DAY, "30days": 30 * DAY,
  "60days": 60 * DAY, "90days": 90 * DAY, "180days": 180 * DAY, "365days": 365 * DAY
};
function expiryFor(duration) {
  const d = String(duration || "").toLowerCase().replace(/\s+/g, "");
  let ms = DURATIONS[d];
  if (!ms) { const m = d.match(/^(\d+)(min|mins|hour|hours|h|day|days|d)$/); if (m) ms = Number(m[1]) * (/^m/.test(m[2]) ? 60000 : /^h/.test(m[2]) ? 3600000 : DAY); }
  return ms ? iso(Date.now() + ms) : null; // null = forever
}

/* ------------------------------ tables ------------------------------ */
let ready = null;
function ensureTables() {
  if (!ready) {
    ready = (async () => {
      await run("CREATE TABLE IF NOT EXISTS user_force_logout (user_id TEXT PRIMARY KEY, after_ms INTEGER NOT NULL)");
      await run("CREATE TABLE IF NOT EXISTS admin_meta (key TEXT PRIMARY KEY, value TEXT)");
      await run(`CREATE TABLE IF NOT EXISTS post_admin_flags (
        post_id TEXT PRIMARY KEY, mode TEXT NOT NULL, stage INTEGER, until TEXT, note TEXT, by_admin TEXT,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`);
      await run(`CREATE TABLE IF NOT EXISTS admin_messages (
        id TEXT PRIMARY KEY, title TEXT, body TEXT, audience TEXT, targeted INTEGER DEFAULT 0, delivered INTEGER DEFAULT 0,
        by_admin TEXT, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`);
      try {
        await run("INSERT OR IGNORE INTO feature_flags (key, value, description, category) VALUES ('email_sending_enabled','true','Allow the server to send any email','general')");
      } catch (e) { /* feature_flags is created by the control panel module */ }
      console.log("[HQ] tables ready");
    })().catch((e) => { ready = null; throw e; });
  }
  return ready;
}
ensureTables().catch((e) => console.error("[HQ] table init failed:", e.message));

async function getMeta(key) { const r = await one("SELECT value FROM admin_meta WHERE key=$1", [key]); return r ? r.value : null; }
async function setMeta(key, value) {
  await run("INSERT INTO admin_meta (key,value) VALUES ($1,$2) ON CONFLICT(key) DO UPDATE SET value=excluded.value", [key, value == null ? null : String(value)]);
}

/* ------------------------------ guard v2 (enforcement) ------------------------------ */
let sec = null;
try { sec = require("./accountsec"); } catch (e) { console.error("[HQ] accountsec missing:", e.message); }
const cache = { flags: { at: 0, v: {} }, global: { at: 0, v: 0 }, users: new Map(), ceo: { at: 0, v: new Set() }, hidden: { at: 0, search: new Set(), profile: new Set() }, devices: new Map() };

const KEYS = ["login", "post", "comment", "react", "message", "follow", "call", "upload", "feed", "reels", "search", "profile_hidden", "search_hidden", "no_viral", "no_notify"];
const ALIAS = { posting: "post", story: "post", stories: "post", publish: "post", commenting: "comment", like: "react", reaction: "react", messaging: "message", chat: "message", dm: "message", calls: "call", calling: "call", following: "follow", media: "upload", photo: "upload", video: "upload" };
function canon(x) { const k = String(x || "").toLowerCase().trim(); return ALIAS[k] || k; }

async function flags() {
  if (Date.now() - cache.flags.at < 10000) return cache.flags.v;
  const r = await rows("SELECT key, value FROM feature_flags");
  const v = {};
  r.forEach((x) => { v[x.key] = String(x.value).toLowerCase(); });
  cache.flags = { at: Date.now(), v };
  return v;
}
async function globalLogoutAfter() {
  if (Date.now() - cache.global.at < 10000) return cache.global.v;
  const v = num(await getMeta("global_logout_after"));
  cache.global = { at: Date.now(), v };
  return v;
}
async function ceoSet() {
  if (Date.now() - cache.ceo.at < 20000) return cache.ceo.v;
  const raw = (await getMeta("ceo_user_ids")) || "";
  const v = new Set(raw.split(",").map((x) => x.trim()).filter(Boolean));
  cache.ceo = { at: Date.now(), v };
  return v;
}
async function hiddenSets() {
  if (Date.now() - cache.hidden.at < 30000) return cache.hidden;
  const t = nowIso();
  const search = new Set(), profile = new Set();
  for (const r of await rows("SELECT user_id, restrictions FROM user_restrictions WHERE expires_at IS NULL OR expires_at > $1", [t])) {
    let l = []; try { l = JSON.parse(r.restrictions).map(canon); } catch (e) { /* ignore */ }
    if (l.includes("search_hidden") || l.includes("profile_hidden")) search.add(r.user_id);
    if (l.includes("profile_hidden")) profile.add(r.user_id);
  }
  cache.hidden = { at: Date.now(), search, profile };
  return cache.hidden;
}
async function userState(uid) {
  const c = cache.users.get(uid);
  if (c && Date.now() - c.at < 20000) return c.v;
  const t = nowIso();
  const [b, su, re, fl, hold, ac] = await Promise.all([
    one("SELECT reason, expires_at FROM user_blocks WHERE user_id=$1 AND (expires_at IS NULL OR expires_at > $2) ORDER BY blocked_at DESC LIMIT 1", [uid, t]),
    one("SELECT reason, expires_at FROM user_suspensions WHERE user_id=$1 AND (expires_at IS NULL OR expires_at > $2) ORDER BY suspended_at DESC LIMIT 1", [uid, t]),
    rows("SELECT restrictions, expires_at FROM user_restrictions WHERE user_id=$1 AND (expires_at IS NULL OR expires_at > $2)", [uid, t]),
    one("SELECT after_ms FROM user_force_logout WHERE user_id=$1", [uid]),
    sec ? sec.holdState(uid) : null,
    one("SELECT account_status FROM users WHERE id=$1", [uid])
  ]);
  const restr = new Map(); // key -> expires_at (null = forever)
  re.forEach((r) => {
    try { JSON.parse(r.restrictions).forEach((x) => { const k = canon(x); if (!restr.has(k) || restr.get(k) !== null) restr.set(k, r.expires_at || null); }); } catch (e) { /* ignore */ }
  });
  const v = { blocked: b, suspended: su, restr, forceAfter: fl ? num(fl.after_ms) : 0, hold, deleted: !!(ac && String(ac.account_status) === "deleted") };
  if (cache.users.size > 5000) cache.users.clear();
  cache.users.set(uid, { at: Date.now(), v });
  return v;
}
function forget(uid) { if (uid) { cache.users.delete(String(uid)); if (sec) sec.forgetHold(String(uid)); } else { cache.users.clear(); if (sec) sec.forgetHold(); } cache.hidden.at = 0; cache.ceo.at = 0; }

function restrictionFor(method, path) {
  if (method === "GET") {
    if (/^\/feed/.test(path)) return "feed";
    if (/^\/reels/.test(path)) return "reels";
    if (/^\/search/.test(path)) return "search";
    return null;
  }
  if (/^\/posts\/:id\/comments?$/.test(path)) return "comment";
  if (/^\/posts\/:id\/(react|reaction|reactions|like)/.test(path)) return "react";
  if (/^\/posts$/.test(path) || /^\/stories/.test(path) || /^\/reels$/.test(path)) return "post";
  if (/\/messages$/.test(path)) return "message";
  if (/^\/calls/.test(path)) return "call";
  if (/\/follow$/.test(path)) return "follow";
  if (/^\/media/.test(path)) return "upload";
  return null;
}
function normPath(p) {
  return p.replace(/^\/api\/v1/, "")
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, ":id")
    .replace(/\/[0-9]{3,}(?=\/|$)/g, "/:id").replace(/\/+$/, "") || "/";
}
const RESTRICT_TEXT = {
  login: "Logging in", post: "Posting", comment: "Commenting", react: "Reacting", message: "Messaging", follow: "Following people",
  call: "Calling", upload: "Uploading", feed: "Your feed", reels: "Reels", search: "Search"
};
/* feature switch -> what it turns off (a switch set to "false" blocks it) */
const SWITCHES = [
  /* matched by KEYWORD anywhere in the path, so it works whatever the app calls the route */
  ["posting_enabled", ["POST", "PUT"], /^\/(posts|post|feed\/post|content\/posts?)(\/create|\/new|\/publish)?$/, "Posting is paused right now."],
  ["stories_enabled", ["POST", "PUT"], /^\/stor(y|ies)(\/|$)/, "Stories are paused right now."],
  ["comments_enabled", ["POST", "PUT"], /\/comments?(\/|$)/, "Commenting is paused right now."],
  ["reactions_enabled", ["POST", "PUT", "DELETE"], /\/(react|reacts|reaction|reactions|like|likes|unlike)(\/|$)/, "Reactions are paused right now."],
  ["follows_enabled", ["POST", "PUT", "DELETE"], /\/(follow|follows|unfollow|following|friends?\/request)(\/|$)/, "Following is paused right now."],
  ["reels_enabled", ["GET"], /^\/reels?(\/|$)/, "Reels are paused right now."],
  ["search_enabled", ["GET", "POST"], /^\/search(\/|$)/, "Search is paused right now."],
  ["feed_enabled", ["GET"], /^\/feed(\/|$)/, "The feed is paused right now."],
  ["chat_enabled", ["POST", "PUT"], /^\/(chat|chats|messages?|conversations?|dm)(\/|$)/, "Chat is paused right now."],
  ["calls_enabled", ["*"], /^\/(calls?|agora|rtc)(\/|$)/, "Calls are paused right now."]
];
const SAFE_WRITE = /^\/(auth|security|account|system|track|presence|notifications|device|devices|2fa|twofa)(\/|$)/;
const HOLD_OK = /^\/(security\/hold|account\/status|auth\/logout|system\/status|notifications|track|presence)/;
const WRITE_CHECK = /^\/(posts|stories|reels|comments|users\/(me|profile)|profile|bio|messages)/;

function sendErr(res, status, error, extra) { return res.status(status).json({ success: false, error, ...extra }); }
function remaining(exp) { return exp || null; }

async function guard(req, res, next) {
  try {
    const raw = (req.originalUrl || req.url || "").split("?")[0];
    if (!raw.startsWith("/api/v1")) return next();
    const path = normPath(raw);
    if (path.startsWith("/hq") || path.startsWith("/" + PANEL_SLUG) || path === "/system/status" || path === "/health") return next();
    /* blocked, suspended and signed-out people must still be able to appeal and write to us */
    if (/^\/(appeals|contact)(\/|$)/.test(path)) return next();
    await ensureTables().catch(() => {});
    const method = req.method;
    if (method === "OPTIONS") return next();
    const f = await flags();

    let uid = null, payload = null;
    const h = req.headers.authorization || "";
    if (h.startsWith("Bearer ")) {
      try { payload = jwt.verify(h.slice(7), env.jwt.secret); uid = payload && payload.sub ? String(payload.sub) : null; } catch (e) { payload = null; }
    }
    const ceo = !!(uid && (await ceoSet()).has(uid));

    if (!ceo) {
      if (f.maintenance_mode === "true") {
        return sendErr(res, 503, "MAINTENANCE", { maintenance: true, message: (await getMeta("maintenance_message")) || "Connecto is being updated. Please come back soon." });
      }
      if (f.signup_enabled === "false" && method === "POST" && /^\/auth\/(register|signup|sign-up)/.test(path)) {
        return sendErr(res, 403, "SIGNUP_DISABLED", { message: "New sign-ups are paused right now." });
      }
      if (f.login_enabled === "false" && method === "POST" && /^\/auth\/login/.test(path)) {
        return sendErr(res, 503, "FEATURE_DISABLED", { message: "Logging in is paused right now. Please try again later." });
      }
      if (f.read_only_mode === "true" && method !== "GET" && method !== "HEAD" && !SAFE_WRITE.test(path)) {
        return sendErr(res, 503, "FEATURE_DISABLED", { message: "Connecto is in read-only mode right now. You can browse, but not post or send." });
      }
      for (const [flag, ms, re, msg] of SWITCHES) {
        if (f[flag] === "false" && (ms.includes("*") || ms.includes(method)) && re.test(path)) return sendErr(res, 503, "FEATURE_DISABLED", { message: msg, feature: flag });
      }
      /* force update: apps that tell us their version and are older than the minimum are told to update */
      const minV = num(await getMeta("min_app_version"));
      const appV = num(req.headers["x-app-version"]);
      if (minV > 0 && appV > 0 && appV < minV && !SAFE_WRITE.test(path)) {
        return sendErr(res, 426, "UPDATE_REQUIRED", { message: "Please update Connecto to keep using it.", minAppVersion: minV });
      }
      if (f.image_upload_enabled === "false" && f.video_upload_enabled === "false" && method === "POST" && /^\/(media|upload|uploads)(\/|$)/.test(path)) {
        return sendErr(res, 503, "FEATURE_DISABLED", { message: "Uploads are paused right now." });
      }
      if (sec) {
        const dev = String(req.headers["x-device-id"] || "").slice(0, 80);
        if (dev) {
          let bd = cache.devices.get(dev);
          if (!bd || Date.now() - bd.at > 30000) {
            bd = { at: Date.now(), v: !!(await one("SELECT 1 x FROM banned_devices WHERE device_id=$1", [dev])) };
            if (cache.devices.size > 3000) cache.devices.clear();
            cache.devices.set(dev, bd);
          }
          if (bd.v) return sendErr(res, 403, "ACCOUNT_BLOCKED", { blocked: true, reason: "This device is not allowed on Connecto.", expires_at: null });
        }
      }
    }

    /* a deleted account cannot be used to sign up again, and cannot be found/recovered */
    if (!ceo && /^\/auth\/(register|signup|sign-up|check-email|find-account)/.test(path)) {
      const b = req.body || {}, q = req.query || {};
      const em = s(b.email || q.email || b.identifier || q.identifier || b.username, 160).toLowerCase();
      if (em) {
        const dx = await one("SELECT account_status FROM users WHERE lower(email)=$1 OR lower(username)=$1 LIMIT 1", [em]);
        if (dx && String(dx.account_status) === "deleted") {
          return sendErr(res, 409, "ACCOUNT_DELETED", { deleted: true, message: "This account was deleted, so this email cannot be used to sign up. Use Contact us if you think this is a mistake." });
        }
      }
    }

    /* login attempt: tell blocked / suspended / login-restricted people WHY */
    if (method === "POST" && /^\/auth\/login/.test(path) && !ceo) {
      const b = req.body || {};
      const ident = s(b.identifier || b.email || b.username || b.mobile || b.phone, 120).toLowerCase();
      if (ident) {
        const u = await one("SELECT id, account_status FROM users WHERE lower(email)=$1 OR lower(username)=$1 OR lower(COALESCE(mobile,''))=$1 LIMIT 1", [ident]);
        if (u && !(await ceoSet()).has(String(u.id))) {
          if (String(u.account_status) === "deleted") return sendErr(res, 403, "ACCOUNT_DELETED", { deleted: true, message: "This account has been deleted and cannot log in." });
          const st = await userState(String(u.id));
          if (st.blocked) return sendErr(res, 403, "ACCOUNT_BLOCKED", { blocked: true, reason: st.blocked.reason || "", expires_at: st.blocked.expires_at || null });
          if (st.suspended) return sendErr(res, 403, "ACCOUNT_SUSPENDED", { suspended: true, reason: st.suspended.reason || "", expires_at: st.suspended.expires_at || null });
          if (st.restr.has("login")) return sendErr(res, 403, "ACCOUNT_SUSPENDED", { suspended: true, reason: "Logging in to this account is temporarily restricted.", expires_at: st.restr.get("login") });
        }
      }
      return next();
    }

    if (!uid) return next();

    const g = await globalLogoutAfter();
    const st = await userState(uid);
    const issued = num(payload.iat) * 1000;
    if (issued && (issued < g || issued < st.forceAfter)) {
      return sendErr(res, 401, "INVALID_SESSION", { forcedLogout: true, message: "You were signed out by Connecto. Please log in again." });
    }
    if (sec) sec.captureGeo(uid, req.headers["x-forwarded-for"] || req.ip);

    if (!ceo) {
      if (st.deleted && path !== "/account/status" && !/^\/auth\/logout/.test(path)) return sendErr(res, 403, "ACCOUNT_DELETED", { deleted: true, message: "This account has been deleted." });
      if (st.blocked) return sendErr(res, 403, "ACCOUNT_BLOCKED", { blocked: true, reason: st.blocked.reason || "", expires_at: st.blocked.expires_at || null });
      if (st.suspended) return sendErr(res, 403, "ACCOUNT_SUSPENDED", { suspended: true, reason: st.suspended.reason || "", expires_at: st.suspended.expires_at || null });
      if (st.restr.has("login") && path !== "/account/status" && path !== "/auth/logout") {
        return sendErr(res, 403, "ACCOUNT_SUSPENDED", { suspended: true, reason: "Access to this account is temporarily restricted.", expires_at: st.restr.get("login") });
      }
      if (st.hold && !HOLD_OK.test(path)) {
        return sendErr(res, 403, "SECURITY_HOLD", { hold: true, reason: st.hold.reason || "Security check required", message: "Verify it's you to continue." });
      }
      const need = restrictionFor(method, path);
      if (need && (st.restr.has(need) || st.restr.has("all"))) {
        const exp = st.restr.get(need) || st.restr.get("all");
        return sendErr(res, 403, "RESTRICTED", { restriction: need, expires_at: exp || null, message: (RESTRICT_TEXT[need] || "This") + " is temporarily restricted on your account." });
      }
      if (/^\/users\/:id$/.test(path) && method === "GET") {
        const tid = (raw.split("/").filter(Boolean).pop() || "");
        if (tid && tid !== uid && (await hiddenSets()).profile.has(tid)) return sendErr(res, 404, "NOT_FOUND", { message: "User not found." });
      }
    }

    /* hate-speech filter: refuse on write, mask on read */
    if (sec && !ceo) {
      const re = await sec.matcher();
      if (re) {
        if ((method === "POST" || method === "PUT" || method === "PATCH") && WRITE_CHECK.test(path) && req.body && sec.scanBody(req.body, re, 0)) {
          if (insights && insights.record) insights.record({ user_id: uid, name: "content_blocked", path, ok: false, device_id: req.headers["x-device-id"] });
          return sendErr(res, 422, "CONTENT_POLICY", { message: "This contains language that is not allowed on Connecto. Please edit it and try again." });
        }
      }
      if (method === "GET" && /^\/(feed|search|posts|reels|comments|users|stories|explore|trending|hashtags|tags)/.test(path)) {
        const hid = /^\/(search|feed|explore|trending)/.test(path) ? await hiddenSets() : null;
        if (re || (hid && hid.search.size)) {
          const orig = res.json.bind(res);
          res.json = (body) => {
            try {
              if (body && typeof body === "object") {
                if (hid && hid.search.size) body = sec.dropHidden(body, hid.search, 0);
                if (re) body = sec.maskDeep(body, re, 0);
              }
            } catch (e) { /* never break a response */ }
            return orig(body);
          };
        }
      }
    }
  } catch (e) {
    /* enforcement must never take the app down, but it must never fail silently either */
    try {
      console.error("[HQ-GUARD] error:", e && e.stack ? e.stack.split("\n").slice(0, 3).join(" | ") : e);
      global.__hqGuardErrors = (global.__hqGuardErrors || []).concat([{ at: nowIso(), path: (req.originalUrl || "").slice(0, 80), error: String(e && e.message || e).slice(0, 200) }]).slice(-20);
    } catch (e2) { /* ignore */ }
  }
  next();
}

/* Emails can be switched off from the panel */
global.__emailsEnabled = async function () {
  try { return (await flags()).email_sending_enabled !== "false"; } catch (e) { return true; }
};

/* ------------------------------ public status ------------------------------ */
/* ------------------------------ admin auth ------------------------------ */
async function adminAuth(req, res, next) {
  try {
    const h = String(req.headers.authorization || "");
    if (!h.startsWith("Bearer ")) return res.status(401).json({ success: false, error: "LOGIN_REQUIRED" });
    const hash = crypto.createHash("sha256").update(h.slice(7)).digest("hex");
    const r = await one(
      `SELECT s.admin_id, s.expires_at, s.revoked_at, a.email, a.is_active FROM control_sessions s
         JOIN control_admins a ON a.id = s.admin_id WHERE s.token_hash = $1 LIMIT 1`, [hash]);
    if (!r || r.revoked_at || !r.is_active || new Date(r.expires_at) < new Date()) {
      return res.status(401).json({ success: false, error: "LOGIN_REQUIRED" });
    }
    req.admin = { id: r.admin_id, email: r.email };
    await ensureTables().catch(() => {});
    next();
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
}
async function audit(req, action, targetType, targetId, newValue, label) {
  try {
    await run(
      `INSERT INTO control_audit_log (id, admin_id, admin_email, action, target_type, target_id, target_label, new_value, ip_address, user_agent)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [uuidv4(), req.admin.id, req.admin.email, action, targetType || null, targetId || null, label || null,
        newValue == null ? null : JSON.stringify(newValue), req.ip || null, s(req.headers["user-agent"], 200)]);
  } catch (e) { /* audit must not break the action */ }
}
const wrap = (fn) => async (req, res) => {
  try { await fn(req, res); } catch (e) { res.status(500).json({ success: false, error: e.message }); }
};

router.get("/hq/me", adminAuth, (req, res) => res.json({ success: true, admin: req.admin, slug: PANEL_SLUG }));

/* ------------------------------ USERS ------------------------------ */
async function activeSets(ids) {
  const out = { blocked: new Set(), suspended: new Set(), restricted: new Set() };
  if (!ids.length) return out;
  const t = nowIso();
  const ph = ids.map((_, i) => "$" + (i + 2)).join(",");
  for (const [k, table] of [["blocked", "user_blocks"], ["suspended", "user_suspensions"], ["restricted", "user_restrictions"]]) {
    (await rows(`SELECT DISTINCT user_id FROM ${table} WHERE (expires_at IS NULL OR expires_at > $1) AND user_id IN (${ph})`, [t, ...ids])).forEach((r) => out[k].add(r.user_id));
  }
  return out;
}

router.get("/hq/users", adminAuth, wrap(async (req, res) => {
  const q = s(req.query.q, 60).toLowerCase();
  const filter = s(req.query.filter, 20) || "all";
  const page = Math.max(0, num(req.query.page));
  const size = 25;
  const t = nowIso();
  const where = ["1=1"], params = [];
  if (q) { params.push("%" + q + "%"); where.push(`(lower(u.email) LIKE $${params.length} OR lower(u.username) LIKE $${params.length} OR lower(u.first_name||' '||u.surname) LIKE $${params.length})`); }
  const actives = (table) => { params.push(t); return `u.id IN (SELECT user_id FROM ${table} WHERE expires_at IS NULL OR expires_at > $${params.length})`; };
  if (filter === "blocked") where.push(actives("user_blocks"));
  else if (filter === "suspended") where.push(actives("user_suspensions"));
  else if (filter === "restricted") where.push(actives("user_restrictions"));
  else if (filter === "verified") where.push("u.is_verified=1");
  else if (filter === "unverified") where.push("COALESCE(u.is_verified,0)=0");
  else if (filter === "twofa") where.push("u.id IN (SELECT user_id FROM user_2fa WHERE enabled=1)");
  else if (filter === "no2fa") where.push("u.id NOT IN (SELECT user_id FROM user_2fa WHERE enabled=1)");
  else if (filter === "deleted") where.push("u.account_status='deleted'");
  else if (filter === "new") { params.push(iso(Date.now() - 7 * DAY)); where.push(`u.created_at >= $${params.length}`); }
  else if (filter === "online" && insights) {
    const on = await insights._test.onlineNow();
    const ids = on.map((o) => o.user_id);
    if (!ids.length) return res.json({ success: true, users: [], total: 0, page, size });
    const base = params.length;
    ids.forEach((id) => params.push(id));
    where.push(`u.id IN (${ids.map((_, i) => "$" + (base + i + 1)).join(",")})`);
  }
  const W = where.join(" AND ");
  const total = num((await one(`SELECT COUNT(*) c FROM users u WHERE ${W}`, params) || {}).c);
  const list = await rows(
    `SELECT u.id, u.username, u.first_name, u.surname, u.email, u.country, u.state, u.is_verified, u.account_status, u.created_at,
            (SELECT 1 FROM user_2fa t WHERE t.user_id=u.id AND t.enabled=1) twofa,
            (SELECT MAX(last_seen_at) FROM sessions s WHERE s.user_id=u.id) last_seen,
            (SELECT COUNT(*) FROM posts p WHERE p.author_id=u.id AND p.deleted_at IS NULL) posts
       FROM users u WHERE ${W} ORDER BY u.created_at DESC LIMIT ${size} OFFSET ${page * size}`, params);
  const ids = list.map((u) => u.id);
  const sets = await activeSets(ids);
  const onl = insights ? new Set((await insights._test.onlineNow()).map((o) => o.user_id)) : new Set();
  res.json({
    success: true, total, page, size,
    users: list.map((u) => ({
      ...u, twofa: !!u.twofa, posts: num(u.posts), online: onl.has(u.id),
      blocked: sets.blocked.has(u.id), suspended: sets.suspended.has(u.id), restricted: sets.restricted.has(u.id)
    }))
  });
}));

router.get("/hq/users/:id", adminAuth, wrap(async (req, res) => {
  const id = req.params.id;
  const u = await one("SELECT * FROM users WHERE id=$1", [id]);
  if (!u) return res.status(404).json({ success: false, error: "NOT_FOUND" });
  delete u.password_hash;
  const t = nowIso();
  const cnt = async (sql) => num((await one(sql, [id]) || {}).c);
  const out = {
    user: u,
    twofa: !!(await one("SELECT 1 x FROM user_2fa WHERE user_id=$1 AND enabled=1", [id])),
    stats: {
      posts: await cnt("SELECT COUNT(*) c FROM posts WHERE author_id=$1 AND deleted_at IS NULL"),
      comments: await cnt("SELECT COUNT(*) c FROM comments WHERE author_id=$1 AND deleted_at IS NULL"),
      followers: await cnt("SELECT COUNT(*) c FROM follows WHERE following_id=$1"),
      following: await cnt("SELECT COUNT(*) c FROM follows WHERE follower_id=$1"),
      messages: await cnt("SELECT COUNT(*) c FROM messages WHERE sender_id=$1"),
      reportsAgainst: await cnt("SELECT COUNT(*) c FROM reports WHERE reported_user_id=$1")
    },
    block: await one("SELECT * FROM user_blocks WHERE user_id=$1 AND (expires_at IS NULL OR expires_at > $2) ORDER BY blocked_at DESC LIMIT 1", [id, t]),
    suspension: await one("SELECT * FROM user_suspensions WHERE user_id=$1 AND (expires_at IS NULL OR expires_at > $2) ORDER BY suspended_at DESC LIMIT 1", [id, t]),
    restriction: await one("SELECT * FROM user_restrictions WHERE user_id=$1 AND (expires_at IS NULL OR expires_at > $2) ORDER BY restricted_at DESC LIMIT 1", [id, t]),
    sessions: await rows("SELECT device_type, device_model, os_version, app_version, last_seen_at, created_at, revoked_at FROM sessions WHERE user_id=$1 ORDER BY last_seen_at DESC LIMIT 8", [id]),
    devices: await rows("SELECT * FROM trusted_devices WHERE user_id=$1 LIMIT 10", [id]),
    events: await rows("SELECT name, screen, path, ok, created_at FROM app_events WHERE user_id=$1 ORDER BY created_at DESC LIMIT 25", [id]),
    forcedLogoutAt: (await one("SELECT after_ms FROM user_force_logout WHERE user_id=$1", [id]) || {}).after_ms || null
  };
  if (out.restriction) { try { out.restriction.restrictions = JSON.parse(out.restriction.restrictions); } catch (e) { /* keep */ } }
  (out.devices || []).forEach((d) => { delete d.push_token; delete d.fcm_token; });
  res.json({ success: true, ...out });
}));

async function userLabel(id) { const u = await one("SELECT username, email FROM users WHERE id=$1", [id]); return u ? (u.username || u.email) : id; }

router.post("/hq/users/:id/block", adminAuth, wrap(async (req, res) => {
  const id = req.params.id, duration = s(req.body.duration, 12) || "forever", reason = s(req.body.reason, 300);
  await run("INSERT INTO user_blocks (id,user_id,duration,reason,blocked_by,expires_at) VALUES ($1,$2,$3,$4,$5,$6)", [uuidv4(), id, duration, reason, req.admin.id, expiryFor(duration)]);
  await audit(req, "USER_BLOCKED", "user", id, { duration, reason }, await userLabel(id));
  forget(id); res.json({ success: true });
}));
router.post("/hq/users/:id/suspend", adminAuth, wrap(async (req, res) => {
  const id = req.params.id, duration = s(req.body.duration, 12) || "30days", reason = s(req.body.reason, 300);
  await run("INSERT INTO user_suspensions (id,user_id,duration,reason,suspended_by,expires_at) VALUES ($1,$2,$3,$4,$5,$6)", [uuidv4(), id, duration, reason, req.admin.id, expiryFor(duration)]);
  await audit(req, "USER_SUSPENDED", "user", id, { duration, reason }, await userLabel(id));
  forget(id); res.json({ success: true });
}));
router.post("/hq/users/:id/restrict", adminAuth, wrap(async (req, res) => {
  const id = req.params.id, duration = s(req.body.duration, 12) || "30days";
  const list = Array.isArray(req.body.restrictions) ? req.body.restrictions.map((x) => s(x, 20).toLowerCase()).filter(Boolean) : [];
  if (!list.length) return res.status(400).json({ success: false, error: "PICK_AT_LEAST_ONE" });
  await run("INSERT INTO user_restrictions (id,user_id,restrictions,duration,restricted_by,expires_at) VALUES ($1,$2,$3,$4,$5,$6)", [uuidv4(), id, JSON.stringify(list), duration, req.admin.id, expiryFor(duration)]);
  await audit(req, "USER_RESTRICTED", "user", id, { list, duration }, await userLabel(id));
  forget(id); res.json({ success: true });
}));
router.post("/hq/users/:id/lift", adminAuth, wrap(async (req, res) => {
  const id = req.params.id, kind = s(req.body.kind, 12) || "all";
  if (kind === "block" || kind === "all") await run("DELETE FROM user_blocks WHERE user_id=$1", [id]);
  if (kind === "suspend" || kind === "all") await run("DELETE FROM user_suspensions WHERE user_id=$1", [id]);
  if (kind === "restrict" || kind === "all") await run("DELETE FROM user_restrictions WHERE user_id=$1", [id]);
  await audit(req, "USER_LIFTED_" + kind.toUpperCase(), "user", id, null, await userLabel(id));
  forget(id); res.json({ success: true });
}));
router.post("/hq/users/:id/force-logout", adminAuth, wrap(async (req, res) => {
  const id = req.params.id;
  await run("INSERT INTO user_force_logout (user_id, after_ms) VALUES ($1,$2) ON CONFLICT(user_id) DO UPDATE SET after_ms=excluded.after_ms", [id, Date.now()]);
  await rows("UPDATE sessions SET revoked_at=CURRENT_TIMESTAMP WHERE user_id=$1 AND revoked_at IS NULL", [id]);
  let forgot = false;
  if (req.body && req.body.forgetDevices) { try { await run("DELETE FROM trusted_devices WHERE user_id=$1", [id]); forgot = true; } catch (e) { /* table may differ */ }
    /* [FORCEVERIFY] next login must pass a security step */
    try { await require("./devicetrust").forceVerify(id); } catch (e) { console.error("[FORCEVERIFY]", e.message); } }
  await audit(req, "USER_FORCE_LOGOUT", "user", id, { forgetDevices: forgot }, await userLabel(id));
  forget(id); res.json({ success: true, forgotDevices: forgot });
}));
router.post("/hq/users/:id/verify", adminAuth, wrap(async (req, res) => {
  const id = req.params.id, on = req.body.on !== false;
  if (on) await run("UPDATE users SET is_verified=1, verified_label=$1, updated_at=CURRENT_TIMESTAMP WHERE id=$2", [s(req.body.label, 60) || "Verified Account", id]);
  else await run("UPDATE users SET is_verified=0, verified_label=NULL, updated_at=CURRENT_TIMESTAMP WHERE id=$1", [id]);
  await audit(req, on ? "USER_VERIFIED" : "USER_UNVERIFIED", "user", id, null, await userLabel(id));
  res.json({ success: true });
}));
router.post("/hq/users/:id/reset-2fa", adminAuth, wrap(async (req, res) => {
  const id = req.params.id;
  await run("DELETE FROM user_2fa WHERE user_id=$1", [id]);
  await rows("UPDATE users SET two_factor_enabled=0 WHERE id=$1", [id]);
  await audit(req, "USER_2FA_RESET", "user", id, null, await userLabel(id));
  res.json({ success: true });
}));
router.post("/hq/users/:id/send-reset-email", adminAuth, wrap(async (req, res) => {
  const u = await one("SELECT email FROM users WHERE id=$1", [req.params.id]);
  if (!u) return res.status(404).json({ success: false, error: "NOT_FOUND" });
  const port = process.env.PORT || 3000;
  const r = await fetch(`http://127.0.0.1:${port}/api/v1/auth/forgot-password`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: u.email })
  });
  await audit(req, "USER_PASSWORD_RESET_SENT", "user", req.params.id, { status: r.status }, u.email);
  res.json({ success: r.ok, status: r.status });
}));
router.post("/hq/users/:id/change-email", adminAuth, wrap(async (req, res) => {
  const email = s(req.body.email, 200).toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return res.status(400).json({ success: false, error: "BAD_EMAIL" });
  const dup = await one("SELECT id FROM users WHERE lower(email)=$1 AND id<>$2", [email, req.params.id]);
  if (dup) return res.status(409).json({ success: false, error: "EMAIL_IN_USE" });
  const old = await one("SELECT email FROM users WHERE id=$1", [req.params.id]);
  await run("UPDATE users SET email=$1, updated_at=CURRENT_TIMESTAMP WHERE id=$2", [email, req.params.id]);
  await audit(req, "USER_EMAIL_CHANGED", "user", req.params.id, { from: old && old.email, to: email });
  res.json({ success: true });
}));
router.post("/hq/users/:id/account", adminAuth, wrap(async (req, res) => {
  const id = req.params.id, action = s(req.body.action, 10);
  if (action === "delete") {
    await run("UPDATE users SET account_status='deleted', deleted_at=CURRENT_TIMESTAMP WHERE id=$1", [id]);
    await run("INSERT INTO user_force_logout (user_id, after_ms) VALUES ($1,$2) ON CONFLICT(user_id) DO UPDATE SET after_ms=excluded.after_ms", [id, Date.now()]);
  } else if (action === "restore") {
    await run("UPDATE users SET account_status='active', deleted_at=NULL WHERE id=$1", [id]);
  } else return res.status(400).json({ success: false, error: "BAD_ACTION" });
  await audit(req, "USER_ACCOUNT_" + action.toUpperCase(), "user", id, null, await userLabel(id));
  forget(id); res.json({ success: true });
}));
router.post("/hq/users/:id/notify", adminAuth, wrap(async (req, res) => {
  const title = s(req.body.title, 80) || "Connecto System Notification", body = s(req.body.body, 400);
  if (!body || !notifySvc) return res.status(400).json({ success: false, error: "BODY_REQUIRED" });
  await notifySvc.notify({ userId: req.params.id, type: "SYSTEM_ADMIN_MESSAGE", title, body });
  await audit(req, "USER_NOTIFIED", "user", req.params.id, { title }, await userLabel(req.params.id));
  res.json({ success: true });
}));

/* ------------------------------ POSTS ------------------------------ */
router.get("/hq/posts", adminAuth, wrap(async (req, res) => {
  const filter = s(req.query.filter, 12) || "recent";
  const q = s(req.query.q, 60).toLowerCase();
  const page = Math.max(0, num(req.query.page));
  const size = 20;
  const where = [], params = [];
  if (filter === "deleted") where.push("p.deleted_at IS NOT NULL"); else where.push("p.deleted_at IS NULL");
  if (q) { params.push("%" + q + "%"); where.push(`(lower(COALESCE(p.text,'')) LIKE $${params.length} OR lower(u.username) LIKE $${params.length})`); }
  let order = "p.created_at DESC";
  if (filter === "top") { params.push(iso(Date.now() - 30 * DAY)); where.push(`p.created_at >= $${params.length}`); order = "score DESC"; }
  if (filter === "low") { params.push(iso(Date.now() - DAY)); where.push(`p.created_at < $${params.length}`); params.push(iso(Date.now() - 30 * DAY)); where.push(`p.created_at >= $${params.length}`); order = "score ASC, p.created_at DESC"; }
  if (filter === "viral") where.push("COALESCE(ps.stage,0) >= 4");
  if (filter === "boosted") where.push("af.mode='boost'");
  const build = (withReports) => `SELECT p.id, substr(COALESCE(p.text,''),1,120) text, p.author_id, u.username, p.created_at, p.deleted_at, p.warning_label,
      (SELECT COUNT(*) FROM reactions r WHERE r.post_id=p.id) likes,
      (SELECT COUNT(*) FROM comments c WHERE c.post_id=p.id AND c.deleted_at IS NULL) comments,
      (SELECT COUNT(*) FROM post_views v WHERE v.post_id=p.id) views,
      ${withReports ? "(SELECT COUNT(*) FROM reports rp WHERE rp.post_id=p.id)" : "0"} reports,
      (SELECT type FROM media m WHERE m.post_id=p.id LIMIT 1) media_type,
      ps.stage, ps.state, af.mode admin_mode,
      ((SELECT COUNT(*) FROM reactions r2 WHERE r2.post_id=p.id)*3 + (SELECT COUNT(*) FROM comments c2 WHERE c2.post_id=p.id AND c2.deleted_at IS NULL)*5 + (SELECT COUNT(*) FROM post_views v2 WHERE v2.post_id=p.id)) score
    FROM posts p JOIN users u ON u.id=p.author_id
    LEFT JOIN post_stats ps ON ps.post_id=p.id LEFT JOIN post_admin_flags af ON af.post_id=p.id
    WHERE ${where.join(" AND ")} ${filter === "reported" ? "" : ""}
    ORDER BY ${order} LIMIT ${size} OFFSET ${page * size}`;
  let list = [];
  try { list = (await query(build(true), params)).rows; } catch (e) { list = (await query(build(false), params)).rows; }
  if (filter === "reported") list = list.filter((p) => num(p.reports) > 0);
  res.json({ success: true, page, size, posts: list.map((p) => ({ ...p, likes: num(p.likes), comments: num(p.comments), views: num(p.views), reports: num(p.reports), score: num(p.score) })) });
}));

router.post("/hq/posts/:id/delete", adminAuth, wrap(async (req, res) => {
  await run("UPDATE posts SET deleted_at=CURRENT_TIMESTAMP WHERE id=$1", [req.params.id]);
  await audit(req, "POST_DELETED", "post", req.params.id, { reason: s(req.body.reason, 200) });
  res.json({ success: true });
}));
router.post("/hq/posts/:id/restore", adminAuth, wrap(async (req, res) => {
  await run("UPDATE posts SET deleted_at=NULL WHERE id=$1", [req.params.id]);
  await audit(req, "POST_RESTORED", "post", req.params.id);
  res.json({ success: true });
}));
/* [UPDATEHUB] dashboard API */
const UH = () => require("./updatehub");
router.get("/hq/update", adminAuth, wrap(async (req, res) => { res.json(Object.assign({ success: true }, await UH().admin.summary())); }));
router.post("/hq/update/upload", adminAuth, UH().admin.rawBody, wrap(async (req, res) => { const r = await UH().admin.upload(Buffer.isBuffer(req.body) ? req.body : null, String(req.query.name || "")); if (r.error) return res.status(400).json({ success: false, error: r.error }); await audit(req, "APP_APK_UPLOADED", "app_release", r.key, { size: r.size, versionCode: r.versionCode }); res.json(Object.assign({ success: true }, r)); }));
router.post("/hq/update/release", adminAuth, wrap(async (req, res) => { const r = await UH().admin.release(req.body || {}, req.admin && req.admin.id); if (r.error) return res.status(400).json({ success: false, error: r.error }); await audit(req, "APP_RELEASE_PUBLISHED", "app_release", r.id, req.body); res.json({ success: true, id: r.id }); }));
router.post("/hq/update/release/:id/text", adminAuth, wrap(async (req, res) => { const r = await UH().admin.editText(req.params.id, req.body || {}); if (r.error) return res.status(400).json({ success: false, error: r.error }); await audit(req, "APP_RELEASE_TEXT", "app_release", req.params.id, req.body); res.json({ success: true }); }));
router.post("/hq/update/release/:id/remove", adminAuth, wrap(async (req, res) => { const r = await UH().admin.removeRelease(req.params.id); if (r.error) return res.status(400).json({ success: false, error: r.error }); await audit(req, "APP_RELEASE_REMOVED", "app_release", req.params.id); res.json({ success: true }); }));
router.post("/hq/update/locks", adminAuth, wrap(async (req, res) => { const b = req.body || {}; const r = await UH().admin.lock(b.features, b.minVersion, b.message); if (r.error) return res.status(400).json({ success: false, error: r.error }); await audit(req, "APP_LOCKED", "app_lock", "locks", b); res.json({ success: true, count: r.count }); }));
router.post("/hq/update/unlock", adminAuth, wrap(async (req, res) => { const r = await UH().admin.unlock((req.body || {}).features); await audit(req, "APP_UNLOCKED", "app_lock", "locks", req.body); res.json({ success: true, count: r.count }); }));
router.post("/hq/update/release/:id/publish", adminAuth, wrap(async (req, res) => { const r = await UH().admin.publishDraft(req.params.id); if (r.error) return res.status(400).json({ success: false, error: r.error }); await audit(req, "APP_RELEASE_LIVE", "app_release", req.params.id); res.json({ success: true }); }));
router.post("/hq/update/unlock-all", adminAuth, wrap(async (req, res) => { await UH().admin.unlockAll(); await audit(req, "APP_UNLOCKED_ALL", "app_lock", "all"); res.json({ success: true }); }));
/* [MONEYCORE] dashboard API */
const MN = () => require("./money");
router.get("/hq/money", adminAuth, wrap(async (req, res) => { res.json(Object.assign({ success: true }, await MN().admin.overview())); }));
router.post("/hq/money/settings", adminAuth, wrap(async (req, res) => { const r = await MN().admin.save(req.body || {}); if (r.error) return res.status(400).json({ success: false, error: r.error }); await audit(req, "MONEY_SETTINGS", "money", "settings", req.body); res.json({ success: true }); }));
router.post("/hq/money/block", adminAuth, wrap(async (req, res) => { const b = req.body || {}; const r = await MN().admin.block(b.username, b.feature, !!b.on, b.reason); if (r.error) return res.status(400).json({ success: false, error: r.error }); await audit(req, b.on ? "MONEY_BLOCK" : "MONEY_UNBLOCK", "money", String(b.username), b); res.json({ success: true }); }));
router.get("/hq/money/withdrawals", adminAuth, wrap(async (req, res) => { res.json(Object.assign({ success: true }, await MN().admin.withdrawals())); }));
router.post("/hq/money/withdrawals/:id/:action", adminAuth, wrap(async (req, res) => { const a = req.params.action; if (["auto", "manual", "decline"].indexOf(a) < 0) return res.status(400).json({ success: false, error: "Bad action" }); const r = await MN().admin.decide(req.params.id, a); if (r.error) return res.status(400).json({ success: false, error: r.error }); await audit(req, "MONEY_WITHDRAWAL_" + a.toUpperCase(), "withdrawal", req.params.id); res.json({ success: true }); }));
/* [SOCIALRULES] dashboard API */
const SO = () => require("./socialrules");
router.get("/hq/social", adminAuth, wrap(async (req, res) => { res.json(Object.assign({ success: true }, await SO().admin.overview())); }));
router.post("/hq/social/settings", adminAuth, wrap(async (req, res) => { const r = await SO().admin.saveSettings(req.body || {}); if (r.error) return res.status(400).json({ success: false, error: r.error }); await audit(req, "SOCIAL_SETTINGS", "social", "settings", req.body); res.json({ success: true }); }));
router.post("/hq/hashtags", adminAuth, wrap(async (req, res) => { const r = await SO().admin.saveRule(req.body || {}); if (r.error) return res.status(400).json({ success: false, error: r.error }); await audit(req, "HASHTAG_RULE", "hashtag", r.tag, req.body); res.json({ success: true }); }));
router.post("/hq/hashtags/delete", adminAuth, wrap(async (req, res) => { await SO().admin.deleteRule((req.body || {}).tag); await audit(req, "HASHTAG_RULE_DELETED", "hashtag", String((req.body || {}).tag)); res.json({ success: true }); }));
router.get("/hq/lookups", adminAuth, wrap(async (req, res) => { res.json(Object.assign({ success: true }, await SO().admin.lookups(String(req.query.status || "new")))); }));
router.post("/hq/lookups/:id/:action", adminAuth, wrap(async (req, res) => { const a = req.params.action; if (a === "done") await SO().admin.lookupDone(req.params.id, true); else if (a === "reopen") await SO().admin.lookupDone(req.params.id, false); else if (a === "delete") await SO().admin.lookupDelete(req.params.id); else return res.status(400).json({ success: false, error: "Bad action" }); res.json({ success: true }); }));
router.get("/hq/money/squad", adminAuth, wrap(async (req, res) => { res.json(Object.assign({ success: true }, await require("./money").admin.squadStatus())); }));
router.post("/hq/money/squad", adminAuth, wrap(async (req, res) => { const r = await require("./money").admin.squadSave(req.body || {}); if (r.error) return res.status(400).json({ success: false, error: r.error }); await audit(req, "SQUAD_KEYS_SAVED", "money", "squad"); res.json({ success: true }); }));
router.post("/hq/money/squad/test", adminAuth, wrap(async (req, res) => { res.json(Object.assign({ success: true }, await require("./money").admin.squadTest())); }));
router.get("/hq/money/banks", adminAuth, wrap(async (req, res) => { try { res.json(Object.assign({ success: true }, await require("./money").admin.banks())); } catch (e) { res.status(400).json({ success: false, error: String(e.message).slice(0, 160) }); } }));
router.post("/hq/money/lookup", adminAuth, wrap(async (req, res) => { const b = req.body || {}; const r = await require("./money").admin.lookup(b.bank_code, b.account_number); if (r.error) return res.status(400).json({ success: false, error: r.error }); res.json({ success: true, account_name: r.account_name }); }));
/* [WEBHUB] dashboard API */
router.get("/hq/web", adminAuth, wrap(async (req, res) => { res.json(Object.assign({ success: true }, await require("./webhub").admin.get())); }));
router.post("/hq/web/save", adminAuth, wrap(async (req, res) => { const r = await require("./webhub").admin.save(req.body || {}); if (r.error) return res.status(400).json({ success: false, error: r.error }); await audit(req, "WEBSITE_SETTINGS", "website", "settings", {}); res.json({ success: true }); }));
/* [PAYOUTS] dashboard API */
router.get("/hq/payouts", adminAuth, wrap(async (req, res) => { res.json(Object.assign({ success: true }, await require("./payouts").admin.get())); }));
router.post("/hq/payouts/save", adminAuth, wrap(async (req, res) => { const r = await require("./payouts").admin.save(req.body || {}); if (r.error) return res.status(400).json({ success: false, error: r.error }); await audit(req, "PAYOUT_SETTINGS", "payouts", "settings", {}); res.json({ success: true }); }));
router.post("/hq/payouts/decide", adminAuth, wrap(async (req, res) => { const b = req.body || {}; const r = await require("./payouts").admin.decide(b.id, b.action); if (r.error) return res.status(400).json({ success: false, error: r.error }); await audit(req, "PAYOUT_" + String(b.action).toUpperCase(), "withdrawal", String(b.id)); res.json({ success: true }); }));
router.post("/hq/payouts/account/remove", adminAuth, wrap(async (req, res) => { const r = await require("./payouts").admin.removeAccount((req.body || {}).id); if (r.error) return res.status(400).json({ success: false, error: r.error }); await audit(req, "PAYOUT_ACCOUNT_REMOVED", "payout", String((req.body || {}).id)); res.json({ success: true }); }));
router.post("/hq/payouts/limit", adminAuth, wrap(async (req, res) => { const b = req.body || {}; const r = b.clear ? await require("./payouts").admin.clearLimit(b.user_id) : await require("./payouts").admin.setLimit(b.username, b.max); if (r.error) return res.status(400).json({ success: false, error: r.error }); await audit(req, "PAYOUT_LIMIT", "payout", String(b.username || b.user_id || "")); res.json({ success: true }); }));
/* [MONEYCTL] dashboard API */
router.get("/hq/mc/users", adminAuth, wrap(async (req, res) => { res.json(Object.assign({ success: true }, await require("./moneyctl").admin.users(req.query.q, req.query.filter))); }));
router.get("/hq/mc/user/:id", adminAuth, wrap(async (req, res) => { res.json(Object.assign({ success: true }, await require("./moneyctl").admin.detail(req.params.id))); }));
router.post("/hq/mc/adjust", adminAuth, wrap(async (req, res) => { const b = req.body || {}; const r = await require("./moneyctl").admin.adjust(b.user, b.amount, b.mode, b.title, b.reason); if (r.error) return res.status(400).json({ success: false, error: r.error }); await audit(req, "MONEY_" + String(b.mode).toUpperCase(), "wallet", String(b.user), { amount: b.amount, title: b.title }); res.json({ success: true, state: r.state, name: r.name }); }));
router.post("/hq/mc/freeze", adminAuth, wrap(async (req, res) => { const b = req.body || {}; const r = await require("./moneyctl").admin.freeze(b.user, b.value, b.unit, b.reason); if (r.error) return res.status(400).json({ success: false, error: r.error }); await audit(req, "WALLET_FREEZE", "wallet", String(b.user), { value: b.value, unit: b.unit }); res.json({ success: true, state: r.state, name: r.name }); }));
router.post("/hq/mc/unfreeze", adminAuth, wrap(async (req, res) => { const b = req.body || {}; const r = await require("./moneyctl").admin.unfreeze(b.user); if (r.error) return res.status(400).json({ success: false, error: r.error }); await audit(req, "WALLET_UNFREEZE", "wallet", String(b.user)); res.json({ success: true, state: r.state }); }));
router.post("/hq/mc/hold", adminAuth, wrap(async (req, res) => { const b = req.body || {}; const r = await require("./moneyctl").admin.hold(b.user, b.amount, b.value, b.unit, b.note); if (r.error) return res.status(400).json({ success: false, error: r.error }); await audit(req, "WALLET_NOT_PAYABLE", "wallet", String(b.user), { amount: b.amount }); res.json({ success: true, state: r.state, name: r.name }); }));
router.post("/hq/mc/hold/release", adminAuth, wrap(async (req, res) => { const b = req.body || {}; const r = await require("./moneyctl").admin.releaseHold(b.id); if (r.error) return res.status(400).json({ success: false, error: r.error }); await audit(req, "WALLET_HOLD_RELEASED", "wallet", String(b.id)); res.json({ success: true }); }));
router.post("/hq/mc/adclear", adminAuth, wrap(async (req, res) => { const n = await require("./money").admin.adClear(); await audit(req, "ADREV_CLEAR", "money", "adrev", { removed: n }); res.json({ success: true, removed: n }); }));
router.get("/hq/mc/adlog", adminAuth, wrap(async (req, res) => { res.json(Object.assign({ success: true }, await require("./moneyctl").admin.adlog())); }));
router.get("/hq/mc/posts", adminAuth, wrap(async (req, res) => { res.json(Object.assign({ success: true }, await require("./moneyctl").admin.posts(req.query.range, req.query.date, req.query.q))); }));
router.post("/hq/mc/bonus", adminAuth, wrap(async (req, res) => { const b = req.body || {}; const r = await require("./moneyctl").admin.bonus(b.post_id, b.amount, b.note); if (r.error) return res.status(400).json({ success: false, error: r.error }); await audit(req, "CONTENT_BONUS", "post", String(b.post_id), { amount: b.amount }); res.json({ success: true }); }));
/* [RECHARGE] dashboard API */
router.get("/hq/rc/overview", adminAuth, wrap(async (req, res) => { res.json(Object.assign({ success: true }, await require("./recharge").admin.overview())); }));
router.get("/hq/rc/find", adminAuth, wrap(async (req, res) => { res.json(Object.assign({ success: true }, await require("./recharge").admin.find(req.query.q))); }));
router.get("/hq/rc/people", adminAuth, wrap(async (req, res) => { res.json(Object.assign({ success: true }, await require("./recharge").admin.people(req.query.id, req.query.group, req.query.q))); }));
router.post("/hq/rc/create", adminAuth, wrap(async (req, res) => { const b = req.body || {}; const r = await require("./recharge").admin.create(b); if (r.error) return res.status(400).json({ success: false, error: r.error }); await audit(req, "RECHARGE_START", "recharge", String(r.id), { scope: b.scope, amount: b.amount, targeted: r.targeted }); res.json({ success: true, id: r.id, targeted: r.targeted }); }));
router.post("/hq/rc/end", adminAuth, wrap(async (req, res) => { const b = req.body || {}; const r = await require("./recharge").admin.end(b.id); if (r.error) return res.status(400).json({ success: false, error: r.error }); await audit(req, "RECHARGE_END", "recharge", String(b.id)); res.json({ success: true, unlocked: r.unlocked }); }));
router.post("/hq/rc/unlock", adminAuth, wrap(async (req, res) => { const b = req.body || {}; const r = await require("./recharge").admin.unlock(b.id, b.user); if (r.error) return res.status(400).json({ success: false, error: r.error }); await audit(req, "RECHARGE_UNLOCK", "recharge", String(b.id), { user: b.user }); res.json({ success: true, name: r.name }); }));
/* [SOCIAL3] dashboard API */
router.get("/hq/fl/find", adminAuth, wrap(async (req, res) => { res.json(Object.assign({ success: true }, await require("./social3").admin.find(req.query.q))); }));
router.get("/hq/fl/posts", adminAuth, wrap(async (req, res) => { const r = await require("./social3").admin.posts(req.query.user); if (r.error) return res.status(400).json({ success: false, error: r.error }); res.json(Object.assign({ success: true }, r)); }));
router.post("/hq/fl/add", adminAuth, wrap(async (req, res) => { const b = req.body || {}; const r = await require("./social3").admin.addLikes(b.post_id, b.amount); if (r.error) return res.status(400).json({ success: false, error: r.error }); await audit(req, "FAKE_LIKES", "post", String(b.post_id), { amount: b.amount }); res.json({ success: true, fake_likes: r.fake_likes }); }));
/* [QUICKLOGIN] dashboard API */
router.get("/hq/ql", adminAuth, wrap(async (req, res) => { res.json(Object.assign({ success: true }, await require("./quicklogin").admin.get())); }));
router.post("/hq/ql", adminAuth, wrap(async (req, res) => { const r = await require("./quicklogin").admin.save(req.body || {}); if (r.error) return res.status(400).json({ success: false, error: r.error }); await audit(req, "QUICKLOGIN_SAVE", "auth", "quicklogin", r.changed); res.json({ success: true }); }));
router.post("/hq/ql/disable", adminAuth, wrap(async (req, res) => { const r = await require("./quicklogin").admin.disableUser((req.body || {}).user); if (r.error) return res.status(400).json({ success: false, error: r.error }); await audit(req, "QUICKLOGIN_USER_OFF", "user", String(r.id)); res.json({ success: true, name: r.name }); }));
router.post("/hq/ql/enable", adminAuth, wrap(async (req, res) => { await require("./quicklogin").admin.enableUser((req.body || {}).user_id); await audit(req, "QUICKLOGIN_USER_ON", "user", String((req.body || {}).user_id || "")); res.json({ success: true }); }));
router.post("/hq/ql/force", adminAuth, wrap(async (req, res) => { await require("./quicklogin").admin.forceAll(); await audit(req, "QUICKLOGIN_FORCE_ALL", "auth", "quicklogin"); res.json({ success: true }); }));
/* [GLOWSHOP] dashboard API */
router.get("/hq/gs", adminAuth, wrap(async (req, res) => { res.json(Object.assign({ success: true }, await require("./glowshop").admin.get())); }));
router.post("/hq/gs", adminAuth, wrap(async (req, res) => { const r = await require("./glowshop").admin.save(req.body || {}); if (r.error) return res.status(400).json({ success: false, error: r.error }); await audit(req, "GLOWSHOP_SAVE", "shop", "glow", req.body); res.json({ success: true }); }));
router.get("/hq/gs/find", adminAuth, wrap(async (req, res) => { res.json({ success: true, users: await require("./glowshop").admin.find(req.query.q) }); }));
router.post("/hq/gs/grant", adminAuth, wrap(async (req, res) => { const r = await require("./glowshop").admin.grant(req.body || {}); if (r.error) return res.status(400).json({ success: false, error: r.error }); await audit(req, "GLOWSHOP_GRANT", "user", String((req.body || {}).user_id || ""), req.body); res.json({ success: true }); }));
router.post("/hq/gs/revoke", adminAuth, wrap(async (req, res) => { const b = req.body || {}; await require("./glowshop").admin.revoke(b.user_id, b.reason); await audit(req, "GLOWSHOP_REVOKE", "user", String(b.user_id || ""), { reason: b.reason }); res.json({ success: true }); }));
router.post("/hq/gs/report-done", adminAuth, wrap(async (req, res) => { await require("./glowshop").admin.reportDone((req.body || {}).id); res.json({ success: true }); }));
/* [ADNET] dashboard API */
router.get("/hq/adnet", adminAuth, wrap(async (req, res) => { res.json(Object.assign({ success: true }, await require("./adnet").admin.get())); }));
router.post("/hq/adnet", adminAuth, wrap(async (req, res) => { const r = await require("./adnet").admin.save(req.body || {}); if (r.error) return res.status(400).json({ success: false, error: r.error }); await audit(req, "ADNET_SAVE", "ads", "networks", r.changed); res.json(Object.assign({ success: true }, await require("./adnet").admin.get())); }));
/* [CDN] dashboard API */
router.get("/hq/cdn", adminAuth, wrap(async (req, res) => { res.json(Object.assign({ success: true }, await require("../providers/cdn").admin.get())); }));
router.post("/hq/cdn", adminAuth, wrap(async (req, res) => { const r = await require("../providers/cdn").admin.save(req.body || {}); if (r.error) return res.status(400).json({ success: false, error: r.error }); await audit(req, "CDN_SAVE", "cdn", "settings", r.changed); res.json(Object.assign({ success: true }, await require("../providers/cdn").admin.get())); }));
router.post("/hq/cdn/hide", adminAuth, wrap(async (req, res) => { const r = await require("../providers/cdn").admin.hide(); await audit(req, "CDN_HIDE_BROKEN", "cdn", "videos", { hidden: r.hidden }); res.json(Object.assign({ success: true }, r)); }));
router.post("/hq/cdn/unhide", adminAuth, wrap(async (req, res) => { const r = await require("../providers/cdn").admin.unhide(); await audit(req, "CDN_UNHIDE", "cdn", "videos", { restored: r.restored }); res.json(Object.assign({ success: true }, r)); }));
router.post("/hq/cdn/auto", adminAuth, wrap(async (req, res) => { const r = await require("../providers/cdn").admin.setAuto(!!(req.body && req.body.on)); await audit(req, "CDN_AUTO_HIDE", "cdn", "setting", r); res.json(Object.assign({ success: true }, r)); }));
router.post("/hq/cdn/scan", adminAuth, wrap(async (req, res) => { res.json(Object.assign({ success: true }, await require("../providers/cdn").admin.scan())); }));
router.post("/hq/cdn/test", adminAuth, wrap(async (req, res) => { res.json(Object.assign({ success: true }, await require("../providers/cdn").admin.test())); }));
router.post("/hq/cdn/reset", adminAuth, wrap(async (req, res) => { await require("../providers/cdn").admin.resetUsage(); await audit(req, "CDN_RESET", "cdn", "usage"); res.json({ success: true }); }));
/* [ADS] dashboard API */
router.get("/hq/ads", adminAuth, wrap(async (req, res) => { res.json(Object.assign({ success: true }, await require("./ads").admin.summary())); }));
router.post("/hq/ads/cfg", adminAuth, wrap(async (req, res) => { const A = require("./ads"); const c = await A.saveCfg(req.body || {}); await audit(req, "ADS_SETTINGS", "ads", "settings", req.body); res.json({ success: true, cfg: c }); }));
router.get("/hq/ads/:id/stats", adminAuth, wrap(async (req, res) => { const r = await require("./ads").admin.stats(req.params.id); if (!r) return res.status(404).json({ success: false, error: "Ad not found." }); res.json(Object.assign({ success: true }, r)); }));
router.post("/hq/ads", adminAuth, wrap(async (req, res) => { const r = await require("./ads").admin.create(req.body || {}, req.admin && req.admin.id); if (r.error) return res.status(400).json({ success: false, error: r.error }); await audit(req, "AD_CREATED", "ad", r.id, req.body); res.json({ success: true, id: r.id }); }));
router.post("/hq/ads/:id/status", adminAuth, wrap(async (req, res) => { const ok = await require("./ads").admin.setStatus(req.params.id, String((req.body || {}).status || "")); if (!ok) return res.status(400).json({ success: false, error: "Bad status." }); await audit(req, "AD_STATUS", "ad", req.params.id, req.body); res.json({ success: true }); }));
router.get("/hq/feed-settings", adminAuth, wrap(async (req, res) => {
  const g = require("./boostgate"); const c = await g.getCfg(true);
  res.json({ success: true, hide_minutes: c.hideMin, never_empty: c.neverEmpty, options: g.HIDE_OPTIONS });
}));
router.post("/hq/feed-settings", adminAuth, wrap(async (req, res) => {
  const g = require("./boostgate");
  if (req.body.hide_minutes !== undefined) {
    const n = parseInt(req.body.hide_minutes, 10);
    if (!(n >= 1 && n <= 2880)) return res.status(400).json({ success: false, error: "Choose a time from the list." });
    await g.setCfg("hide_minutes", n);
  }
  if (req.body.never_empty !== undefined) await g.setCfg("never_empty", req.body.never_empty ? "1" : "0");
  await audit(req, "FEED_SETTINGS", "feed", "settings", req.body);
  const c = await g.getCfg(true);
  res.json({ success: true, hide_minutes: c.hideMin, never_empty: c.neverEmpty, options: g.HIDE_OPTIONS });
}));
router.post("/hq/posts/:id/boost", adminAuth, wrap(async (req, res) => {
  const id = req.params.id;
  const hours = Math.min(720, Math.max(1, num(req.body.hours) || 72));
  const stage = Math.min(5, Math.max(2, num(req.body.stage) || 4));
  const until = iso(Date.now() + hours * 3600000);
  await run("INSERT INTO post_admin_flags (post_id, mode, stage, until, by_admin) VALUES ($1,'boost',$2,$3,$4) ON CONFLICT(post_id) DO UPDATE SET mode='boost', stage=excluded.stage, until=excluded.until, by_admin=excluded.by_admin", [id, stage, until, req.admin.id]);
  await rows("INSERT OR IGNORE INTO post_stats (post_id) VALUES ($1)", [id]);
  await rows("UPDATE post_stats SET stage=MAX(stage,$2), state=$3, reason='boosted by Connecto admin', updated_at=CURRENT_TIMESTAMP WHERE post_id=$1", [id, stage, stage >= 4 ? "viral" : "boosted"]);
  await audit(req, "POST_BOOSTED", "post", id, { hours, stage });
  res.json({ success: true, until });
}));
router.post("/hq/posts/:id/limit", adminAuth, wrap(async (req, res) => {
  const id = req.params.id;
  await run("INSERT INTO post_admin_flags (post_id, mode, by_admin) VALUES ($1,'limit',$2) ON CONFLICT(post_id) DO UPDATE SET mode='limit', stage=NULL, until=NULL, by_admin=excluded.by_admin", [id, req.admin.id]);
  await rows("INSERT OR IGNORE INTO post_stats (post_id) VALUES ($1)", [id]);
  await rows("UPDATE post_stats SET state='limited', reason='limited by Connecto admin', updated_at=CURRENT_TIMESTAMP WHERE post_id=$1", [id]);
  await audit(req, "POST_LIMITED", "post", id);
  res.json({ success: true });
}));
router.post("/hq/posts/:id/clear-flag", adminAuth, wrap(async (req, res) => {
  await run("DELETE FROM post_admin_flags WHERE post_id=$1", [req.params.id]);
  await rows("UPDATE post_stats SET state='testing', reason='admin flag cleared', updated_at=CURRENT_TIMESTAMP WHERE post_id=$1", [req.params.id]);
  await audit(req, "POST_FLAG_CLEARED", "post", req.params.id);
  res.json({ success: true });
}));
router.post("/hq/posts/:id/label", adminAuth, wrap(async (req, res) => {
  const text = s(req.body.text, 120);
  if (text) {
    await run("UPDATE posts SET warning_label=$1, warning_label_style=$2 WHERE id=$3", [text, s(req.body.style, 20) || "faded", req.params.id]);
    await rows("INSERT INTO warning_labels (id, post_id, text, style, added_by) VALUES ($1,$2,$3,$4,$5)", [uuidv4(), req.params.id, text, s(req.body.style, 20) || "faded", req.admin.id]);
  } else {
    await run("UPDATE posts SET warning_label=NULL, warning_label_style=NULL WHERE id=$1", [req.params.id]);
  }
  await audit(req, text ? "POST_LABELLED" : "POST_LABEL_REMOVED", "post", req.params.id, { text });
  res.json({ success: true });
}));

/* ------------------------------ REPORTS and MODERATION ------------------------------ */
/* [REPORTS-SEE] works with whatever column names the reports table has, and shows 'open' reports as waiting */
router.get("/hq/reports", adminAuth, wrap(async (req, res) => {
  try {
    const status = s(req.query.status, 12) || "pending";
    let cols = new Set();
    try { cols = new Set((await query("PRAGMA table_info(reports)")).rows.map((x) => String(x.name))); } catch (_) { }
    const has = (c) => cols.has(c);
    const pc = has("reported_post_id") && has("post_id") ? "COALESCE(r.reported_post_id, r.post_id)" : has("reported_post_id") ? "r.reported_post_id" : has("post_id") ? "r.post_id" : "NULL";
    const mc = has("reported_message_id") && has("message_id") ? "COALESCE(r.reported_message_id, r.message_id)" : has("reported_message_id") ? "r.reported_message_id" : has("message_id") ? "r.message_id" : "NULL";
    const uc = has("reported_user_id") ? "r.reported_user_id" : "NULL";
    const sc = has("status") ? "COALESCE(r.status,'pending')" : "'pending'";
    const where = status === "all" ? "1=1" : status === "pending" ? sc + " IN ('pending','open')" : sc + " = $1";
    const list = (await query(
      "SELECT r.id, r.category, r.description, " + sc + " AS status, r.created_at, " + pc + " AS post_id, " + mc + " AS message_id, COALESCE(" + uc + ", p.author_id) AS reported_user_id, r.reporter_id, " +
      "ru.username AS reported_username, rp.username AS reporter_username, substr(COALESCE(p.text,''),1,120) AS post_text " +
      "FROM reports r LEFT JOIN posts p ON p.id = " + pc + " LEFT JOIN users ru ON ru.id = COALESCE(" + uc + ", p.author_id) LEFT JOIN users rp ON rp.id = r.reporter_id " +
      "WHERE " + where + " ORDER BY r.created_at DESC LIMIT 100", status === "all" || status === "pending" ? [] : [status])).rows;
    res.json({ success: true, reports: list });
  } catch (e) { console.error("[REPORTS-SEE]", e.message); res.status(500).json({ success: false, error: "Reports could not be read: " + e.message }); }
}));
router.post("/hq/reports/:id/resolve", adminAuth, wrap(async (req, res) => {
  const status = s(req.body.status, 12) === "dismissed" ? "dismissed" : "resolved";
  await run("UPDATE reports SET status=$1, reviewed_at=CURRENT_TIMESTAMP WHERE id=$2", [status, req.params.id]);
  await audit(req, "REPORT_" + status.toUpperCase(), "report", req.params.id);
  res.json({ success: true });
}));
router.get("/hq/moderation", adminAuth, wrap(async (req, res) => {
  res.json({
    success: true,
    events: await rows("SELECT * FROM moderation_events ORDER BY created_at DESC LIMIT 100"),
    labelled: await rows("SELECT p.id, substr(COALESCE(p.text,''),1,100) text, p.warning_label, u.username FROM posts p JOIN users u ON u.id=p.author_id WHERE p.warning_label IS NOT NULL AND p.warning_label<>'' AND p.deleted_at IS NULL ORDER BY p.created_at DESC LIMIT 50")
  });
}));

/* ------------------------------ BROADCAST (system messages) ------------------------------ */
router.post("/hq/broadcast", adminAuth, wrap(async (req, res) => {
  const title = s(req.body.title, 80) || "Connecto System Notification", body = s(req.body.body, 500);
  const audience = s(req.body.audience, 40) || "all";
  if (!body || !notifySvc) return res.status(400).json({ success: false, error: "BODY_REQUIRED" });
  let ids = [];
  if (audience === "all") ids = await rows("SELECT id FROM users WHERE account_status='active' AND deleted_at IS NULL LIMIT 20000");
  else if (audience === "verified") ids = await rows("SELECT id FROM users WHERE account_status='active' AND is_verified=1 LIMIT 20000");
  else if (audience === "no2fa") ids = await rows("SELECT id FROM users WHERE account_status='active' AND id NOT IN (SELECT user_id FROM user_2fa WHERE enabled=1) LIMIT 20000");
  else if (audience === "online" && insights) ids = (await insights._test.onlineNow()).map((o) => ({ id: o.user_id }));
  else if (audience.startsWith("country:")) ids = await rows("SELECT id FROM users WHERE account_status='active' AND lower(country)=lower($1) LIMIT 20000", [audience.slice(8)]);
  else return res.status(400).json({ success: false, error: "BAD_AUDIENCE" });
  const msgId = uuidv4();
  await run("INSERT INTO admin_messages (id,title,body,audience,targeted,by_admin) VALUES ($1,$2,$3,$4,$5,$6)", [msgId, title, body, audience, ids.length, req.admin.id]);
  await audit(req, "BROADCAST_SENT", "broadcast", msgId, { audience, targeted: ids.length, title });
  res.json({ success: true, targeted: ids.length, id: msgId });
  // deliver in the background, 8 at a time
  (async () => {
    let done = 0, i = 0;
    const worker = async () => {
      while (i < ids.length) {
        const row = ids[i++];
        try { await notifySvc.notify({ userId: row.id, type: "SYSTEM_ADMIN_MESSAGE", title, body }); done++; } catch (e) { /* skip one user */ }
      }
    };
    await Promise.all(Array.from({ length: 8 }, worker));
    await rows("UPDATE admin_messages SET delivered=$1 WHERE id=$2", [done, msgId]);
  })().catch(() => {});
}));
router.get("/hq/broadcasts", adminAuth, wrap(async (req, res) => {
  res.json({ success: true, items: await rows("SELECT id,title,body,audience,targeted,delivered,created_at FROM admin_messages ORDER BY created_at DESC LIMIT 50") });
}));

/* ------------------------------ SWITCHES ------------------------------ */
router.get("/hq/switches", adminAuth, wrap(async (req, res) => {
  await rows("INSERT OR IGNORE INTO feature_flags (key, value, description, category) VALUES ('email_sending_enabled','true','Allow the server to send any email','general')");
  const list = await rows("SELECT key, value, description, category FROM feature_flags ORDER BY category, key");
  res.json({
    success: true, flags: list,
    maintenanceMessage: (await getMeta("maintenance_message")) || "",
    minAppVersion: num(await getMeta("min_app_version")),
    globalLogoutAt: num(await getMeta("global_logout_after")) || null
  });
}));
router.post("/hq/switches/:key", adminAuth, wrap(async (req, res) => {
  const key = s(req.params.key, 60), value = String(req.body.value) === "true" ? "true" : "false";
  const exists = await one("SELECT key FROM feature_flags WHERE key=$1", [key]);
  if (!exists) return res.status(404).json({ success: false, error: "NOT_FOUND" });
  await run("UPDATE feature_flags SET value=$1, updated_by=$2, updated_at=CURRENT_TIMESTAMP WHERE key=$3", [value, req.admin.id, key]);
  cache.flags.at = 0;
  await audit(req, "SWITCH_" + key.toUpperCase(), "switch", key, { value });
  res.json({ success: true });
}));
router.post("/hq/maintenance", adminAuth, wrap(async (req, res) => {
  const on = req.body.on === true;
  if (typeof req.body.message === "string") await setMeta("maintenance_message", s(req.body.message, 300));
  await run("UPDATE feature_flags SET value=$1, updated_by=$2, updated_at=CURRENT_TIMESTAMP WHERE key='maintenance_mode'", [on ? "true" : "false", req.admin.id]);
  cache.flags.at = 0;
  await audit(req, on ? "MAINTENANCE_ON" : "MAINTENANCE_OFF", "switch", "maintenance_mode");
  if (global.__hqBroadcast) {
    if (on) global.__hqBroadcast("SYSTEM_STATUS", "Connecto is being updated", "We are updating the app. Please come back in a little while.");
    else global.__hqBroadcast("SYSTEM_MAINTENANCE", "Connecto is back", "The update is finished. Thanks for waiting. Open the app to continue.");
  }
  res.json({ success: true });
}));
router.post("/hq/min-version", adminAuth, wrap(async (req, res) => {
  await setMeta("min_app_version", num(req.body.version));
  await audit(req, "MIN_VERSION_SET", "switch", "min_app_version", { version: num(req.body.version) });
  res.json({ success: true });
}));
router.post("/hq/global-logout", adminAuth, wrap(async (req, res) => {
  if (s(req.body.confirm, 40) !== "LOGOUT EVERYONE") return res.status(400).json({ success: false, error: "CONFIRM_REQUIRED" });
  const t = Date.now();
  await setMeta("global_logout_after", t);
  cache.global.at = 0;
  await rows("UPDATE sessions SET revoked_at=CURRENT_TIMESTAMP WHERE revoked_at IS NULL");
  await audit(req, "GLOBAL_LOGOUT", "switch", "global_logout", { at: t });
  forget();
  res.json({ success: true });
}));

/* ------------------------------ AUDIT ------------------------------ */
router.get("/hq/audit", adminAuth, wrap(async (req, res) => {
  res.json({ success: true, items: await rows("SELECT admin_email, action, target_type, target_id, target_label, new_value, created_at FROM control_audit_log ORDER BY created_at DESC LIMIT 150") });
}));

/* ------------------------------ panel page ------------------------------ */
const fs = require("fs");
const path = require("path");
function panelFile(name) { return fs.readFileSync(path.join(__dirname, "adminhub-assets", name), "utf8"); }
router.get("/" + PANEL_SLUG, (req, res) => {
  res.set({ "Cache-Control": "no-store", "X-Robots-Tag": "noindex, nofollow", "Content-Security-Policy": "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https: blob:; media-src 'self' https: blob:; connect-src 'self'; frame-ancestors 'none'" })
    .type("html").send(panelFile("panel.html").replace(/__SLUG__/g, PANEL_SLUG));
});
router.get("/" + PANEL_SLUG + "/app.js", (req, res) => {
  res.set({ "Cache-Control": "no-store", "X-Robots-Tag": "noindex" }).type("application/javascript").send(panelFile("panel.js"));
});

/* v2 extras */
require("./adminhub2")(router, { adminAuth, audit, wrap, rows, one, s, num, iso, nowIso, expiryFor, forget, userLabel, getMeta, setMeta, cache, flags, userState, canon, KEYS, PANEL_SLUG, sec });
try { router.use(require("./hub").router); } catch (e) { console.error("[HUB] hook:", e.message); }
try { require("./chatmedia").admin(router, { adminAuth, wrap, audit }); } catch (e) { console.error("[CHATMEDIA] admin hook:", e.message); }
try { require("./videocall").admin(router, { adminAuth, wrap, audit }); } catch (e) { console.error("[VIDEO-CALL] admin hook:", e.message); }
try { require("./stories").admin(router, { adminAuth, wrap, audit }); } catch (e) { console.error("[STORIES] admin hook:", e.message); }
try { require("./social2").admin(router, { adminAuth, wrap, audit }); } catch (e) { console.error("[SOCIAL2] admin hook:", e.message); }
try { const b2 = require("./batch2"); router.use(b2.router); b2.admin(router, { adminAuth, wrap, audit, forget, one }); } catch (e) { console.error("[BATCH2] hook:", e.message); }
try { require("./adminhq3").admin(router, { adminAuth, wrap, audit, forget }); } catch (e) { console.error("[HQ3] admin hook:", e.message); } /* [HQ3] admin */
try { require("./agentapi").admin(router, { adminAuth, wrap, audit, forget }); } catch (e) { console.error("[AGENT] admin hook:", e.message); } /* [AGENT] admin */
try { require("./aikeys").admin(router, { adminAuth, wrap, audit, forget }); } catch (e) { console.error("[AIKEYS] admin hook:", e.message); } /* [AIKEYS] admin */
try { require("./connectoai").admin(router, { adminAuth, wrap, audit, forget }); } catch (e) { console.error("[CONNECTO-AI] admin hook:", e.message); } /* [CONNECTO-AI] admin */
try { require("./signupcfg").admin(router, { adminAuth, wrap, audit, forget }); } catch (e) { console.error("[SIGNUP-CFG] admin hook:", e.message); }
try { require("./creator").admin(router, { adminAuth, wrap, audit }); } catch (e) { console.error("[CREATOR] admin hook:", e.message); }
if (sec) { sec.setChangeHook((uid) => forget(uid)); router.use("/", sec.router); }

module.exports = { router, guard, PANEL_SLUG, _test: { expiryFor, restrictionFor, normPath, userState } };
