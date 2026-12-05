/* =====================================================================
 * Connecto Account Security
 * File: src/routes/accountsec.js
 *
 *  - Security hold: lock an account until the owner proves it is them with a code
 *    (email or system notification), then forces a new password.
 *  - Suspicious-activity queue + "Was this you?" answers.
 *  - Hate-speech filter that really blocks posts/comments and masks old text.
 *  - IP location capture (kept separate from the location people type).
 *  - Strikes (policy violations).
 *
 *  adminhub.js uses this module; mount router: app.use("/api/v1", sec.router)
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
const DAY = 86400000;
const iso = (ms) => new Date(ms).toISOString();
const ts = (ms) => new Date(ms).toISOString().slice(0, 19).replace("T", " ");
const nowIso = () => iso(Date.now());
function num(v) { const n = Number(v); return Number.isFinite(n) ? n : 0; }
function s(v, n) { return v == null ? "" : String(v).trim().slice(0, n || 200); }
async function rows(sql, p) { try { return (await query(sql, p || [])).rows || []; } catch (e) { return []; } }
async function one(sql, p) { return (await rows(sql, p))[0] || null; }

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

/* ------------------------------ tables ------------------------------ */
let ready = null;
function ensureTables() {
  if (!ready) {
    ready = (async () => {
      await run(`CREATE TABLE IF NOT EXISTS account_holds (
        user_id TEXT PRIMARY KEY, reason TEXT, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, created_by TEXT,
        code_hash TEXT, code_expires INTEGER DEFAULT 0, attempts INTEGER DEFAULT 0, last_send INTEGER DEFAULT 0,
        window_start INTEGER DEFAULT 0, window_sends INTEGER DEFAULT 0, verified_at INTEGER DEFAULT 0)`);
      await run(`CREATE TABLE IF NOT EXISTS suspicious_events (
        id TEXT PRIMARY KEY, user_id TEXT NOT NULL, kind TEXT NOT NULL, severity TEXT DEFAULT 'medium', details TEXT,
        status TEXT NOT NULL DEFAULT 'open', asked_at TEXT, answer TEXT, resolved_by TEXT, resolved_at TEXT,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`);
      await run("CREATE INDEX IF NOT EXISTS idx_susp_status ON suspicious_events(status, created_at)");
      await run(`CREATE TABLE IF NOT EXISTS user_geo (
        id TEXT PRIMARY KEY, user_id TEXT NOT NULL, ip TEXT, country TEXT, region TEXT, city TEXT,
        at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`);
      await run("CREATE INDEX IF NOT EXISTS idx_geo_user ON user_geo(user_id, at)");
      await run(`CREATE TABLE IF NOT EXISTS user_strikes (
        id TEXT PRIMARY KEY, user_id TEXT NOT NULL, post_id TEXT, policy TEXT, note TEXT, by_admin TEXT,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`);
      await run(`CREATE TABLE IF NOT EXISTS banned_devices (
        device_id TEXT PRIMARY KEY, user_id TEXT, reason TEXT, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`);
      console.log("[SECURITY] tables ready");
    })().catch((e) => { ready = null; throw e; });
  }
  return ready;
}
ensureTables().catch((e) => console.error("[SECURITY] table init failed:", e.message));

/* ------------------------------ system notices ------------------------------ */
async function systemNotice(userId, type, body, data) {
  if (!notifySvc) return null;
  try {
    const r = await notifySvc.notify({ userId, type, title: "Connecto System Notification", body, data: data || {} });
    return r === false ? null : (r || true);
  } catch (e) { return null; }
}

/* ------------------------------ banned words (hate speech filter) ------------------------------ */
const LEET = { a: "a@4", b: "b8", e: "e3", g: "g9", i: "i1!|", l: "l1|", o: "o0", s: "s$5", t: "t7", z: "z2" };
function esc(c) { return c.replace(/[.*+?^${}()|[\]\\\-]/g, "\\$&"); }
function patternFor(word) {
  const w = String(word || "").toLowerCase().trim();
  if (w.length < 2) return null;
  const parts = [];
  for (const ch of w) {
    if (/\s/.test(ch)) { parts.push("\\s+"); continue; }
    if (!/[a-z0-9]/.test(ch)) { parts.push(esc(ch)); continue; }
    const set = (LEET[ch] || ch) + "*";               // '*' lets "f***" match "fuck"
    parts.push("[" + set.split("").map(esc).join("") + "]");
  }
  return parts.join("[\\s._\\-]{0,2}");
}
let bwCache = { at: 0, re: null, n: 0 };
async function matcher() {
  if (Date.now() - bwCache.at < 30000) return bwCache.re;
  const list = (await rows("SELECT word FROM banned_words")).map((r) => String(r.word || "").trim()).filter(Boolean);
  const pats = list.map(patternFor).filter(Boolean);
  let re = null;
  if (pats.length) {
    try { re = new RegExp("(?<![a-z0-9])(?:" + pats.join("|") + ")(?![a-z0-9])", "gi"); } catch (e) { re = null; }
  }
  bwCache = { at: Date.now(), re, n: pats.length };
  return re;
}
function resetWords() { bwCache.at = 0; }
function hasBanned(text, re) {
  if (!re || !text) return false;
  re.lastIndex = 0;
  return re.test(String(text));
}
function maskText(text, re) {
  if (!re || typeof text !== "string" || !text) return text;
  re.lastIndex = 0;
  return text.replace(re, (m) => "*".repeat(Math.min(m.length, 12)));
}
const TEXT_KEYS = new Set(["text", "content", "caption", "description", "comment", "body", "bio", "title", "message", "about", "headline"]);
function scanBody(obj, re, depth) {
  if (!obj || depth > 4) return false;
  if (typeof obj === "string") return false;
  if (Array.isArray(obj)) return obj.some((x) => scanBody(x, re, depth + 1));
  for (const k of Object.keys(obj)) {
    const v = obj[k];
    if (typeof v === "string" && TEXT_KEYS.has(k) && hasBanned(v, re)) return true;
    if (v && typeof v === "object" && scanBody(v, re, depth + 1)) return true;
  }
  return false;
}
function maskDeep(node, re, depth) {
  if (!node || depth > 8) return node;
  if (Array.isArray(node)) { for (let i = 0; i < node.length; i++) node[i] = maskDeep(node[i], re, depth + 1); return node; }
  if (typeof node === "object") {
    for (const k of Object.keys(node)) {
      const v = node[k];
      if (typeof v === "string") { if (TEXT_KEYS.has(k)) node[k] = maskText(v, re); }
      else if (v && typeof v === "object") node[k] = maskDeep(v, re, depth + 1);
    }
  }
  return node;
}
function dropHidden(node, hidden, depth) {
  if (!node || depth > 6) return node;
  if (Array.isArray(node)) {
    return node.filter((x) => !(x && typeof x === "object" && (hidden.has(x.id) || hidden.has(x.user_id) || hidden.has(x.author_id) || hidden.has(x.username))))
      .map((x) => dropHidden(x, hidden, depth + 1));
  }
  if (typeof node === "object") {
    for (const k of Object.keys(node)) { if (node[k] && typeof node[k] === "object") node[k] = dropHidden(node[k], hidden, depth + 1); }
  }
  return node;
}

/* ------------------------------ strikes ------------------------------ */
async function addStrike(userId, postId, policy, note, adminId) {
  await ensureTables();
  await run("INSERT INTO user_strikes (id,user_id,post_id,policy,note,by_admin) VALUES ($1,$2,$3,$4,$5,$6)", [uuidv4(), userId, postId || null, policy, note || null, adminId || null]);
  const c = num((await one("SELECT COUNT(*) c FROM user_strikes WHERE user_id=$1 AND created_at >= $2", [userId, ts(Date.now() - 30 * DAY)]) || {}).c);
  return c;
}

/* ------------------------------ suspicious events ------------------------------ */
async function recordSuspicious(userId, kind, severity, details) {
  try {
    await ensureTables();
    const dup = await one("SELECT id FROM suspicious_events WHERE user_id=$1 AND kind=$2 AND created_at >= $3 AND status IN ('open','asked')", [userId, kind, ts(Date.now() - DAY)]);
    if (dup) return dup.id;
    const id = uuidv4();
    await run("INSERT INTO suspicious_events (id,user_id,kind,severity,details) VALUES ($1,$2,$3,$4,$5)", [id, userId, kind, severity || "medium", details ? JSON.stringify(details).slice(0, 800) : null]);
    return id;
  } catch (e) { return null; }
}

async function runDetectors() {
  try {
    await ensureTables();
    const hour = ts(Date.now() - 3600000), day = ts(Date.now() - DAY);
    const fl = async (name, min, kind, sev, label) => {
      for (const r of await rows("SELECT user_id, COUNT(*) c FROM app_events WHERE name=$1 AND user_id IS NOT NULL AND created_at >= $2 GROUP BY user_id HAVING COUNT(*) >= $3", [name, hour, min])) {
        await recordSuspicious(r.user_id, kind, sev, { count: num(r.c), window: "1h", what: label });
      }
    };
    await fl("post_created", 20, "mass_posting", "medium", "posts in one hour");
    await fl("comment_created", 60, "mass_commenting", "medium", "comments in one hour");
    await fl("follow", 80, "mass_following", "medium", "follows in one hour");
    for (const r of await rows("SELECT user_id, COUNT(*) c FROM app_events WHERE name='content_blocked' AND user_id IS NOT NULL AND created_at >= $1 GROUP BY user_id HAVING COUNT(*) >= 3", [day])) {
      await recordSuspicious(r.user_id, "policy_violations", "medium", { count: num(r.c), window: "24h", what: "blocked by the hate-speech filter" });
    }
    for (const r of await rows("SELECT reported_user_id user_id, COUNT(*) c FROM reports WHERE COALESCE(status,'pending')='pending' AND reported_user_id IS NOT NULL GROUP BY reported_user_id HAVING COUNT(*) >= 3")) {
      await recordSuspicious(r.user_id, "many_reports", "high", { count: num(r.c), what: "pending reports" });
    }
    for (const r of await rows("SELECT user_id, COUNT(*) c FROM app_events WHERE name LIKE 'twofa_%' AND ok=0 AND user_id IS NOT NULL AND created_at >= $1 GROUP BY user_id HAVING COUNT(*) >= 5", [hour])) {
      await recordSuspicious(r.user_id, "failed_2fa", "high", { count: num(r.c), window: "1h" });
    }
    for (const r of await rows("SELECT user_id, device_id, ip, location FROM device_requests WHERE status='declined' AND decided_at >= $1", [Date.now() - DAY])) {
      await recordSuspicious(r.user_id, "unknown_device_declined", "high", { device: r.device_id, ip: r.ip, location: r.location, what: "owner said \"It wasn't me\" to a new-device login" });
    }
  } catch (e) { /* detectors must never crash the server */ }
}
if (!process.env.CONNECTO_DISABLE_CRON) {
  setInterval(runDetectors, 5 * 60 * 1000).unref();
  setTimeout(runDetectors, 60 * 1000).unref();
}

/* ------------------------------ IP location (separate from typed location) ------------------------------ */
const geoSeen = new Map();       // userId -> last capture ms
const geoCache = new Map();      // ip -> {at, v}
function cleanIp(ip) { return String(ip || "").split(",")[0].trim().replace(/^::ffff:/, ""); }
function isPrivate(ip) { return !ip || /^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|::1|fc|fd)/i.test(ip); }
async function lookup(ip) {
  const c = geoCache.get(ip);
  if (c && Date.now() - c.at < 6 * 3600000) return c.v;
  let v = null;
  try {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), 3000);
    const r = await fetch("http://ip-api.com/json/" + encodeURIComponent(ip) + "?fields=status,country,regionName,city", { signal: ctl.signal });
    clearTimeout(t);
    const j = await r.json();
    if (j && j.status === "success") v = { country: j.country || null, region: j.regionName || null, city: j.city || null };
  } catch (e) { /* offline */ }
  if (geoCache.size > 2000) geoCache.clear();
  geoCache.set(ip, { at: Date.now(), v });
  return v;
}
async function captureGeo(userId, rawIp) {
  try {
    const ip = cleanIp(rawIp);
    if (!userId || isPrivate(ip)) return;
    if (Date.now() - (geoSeen.get(userId) || 0) < 6 * 3600000) return;
    geoSeen.set(userId, Date.now());
    if (geoSeen.size > 5000) geoSeen.clear();
    await ensureTables();
    const v = await lookup(ip);
    if (!v) return;
    const prev = await one("SELECT country FROM user_geo WHERE user_id=$1 ORDER BY at DESC LIMIT 1", [userId]);
    await run("INSERT INTO user_geo (id,user_id,ip,country,region,city) VALUES ($1,$2,$3,$4,$5,$6)", [uuidv4(), userId, ip, v.country, v.region, v.city]);
    if (prev && prev.country && v.country && prev.country !== v.country) {
      await recordSuspicious(userId, "new_country", "medium", { from: prev.country, to: v.country, city: v.city, what: "signed in from a different country than before" });
    }
  } catch (e) { /* ignore */ }
}

/* ------------------------------ security hold ------------------------------ */
const holdCache = new Map();
async function holdState(uid) {
  const c = holdCache.get(uid);
  if (c && Date.now() - c.at < 15000) return c.v;
  await ensureTables().catch(() => {});
  const v = await one("SELECT user_id, reason, created_at FROM account_holds WHERE user_id=$1", [uid]);
  if (holdCache.size > 5000) holdCache.clear();
  holdCache.set(uid, { at: Date.now(), v });
  return v;
}
function forgetHold(uid) { if (uid) holdCache.delete(uid); else holdCache.clear(); }
let changeHook = null;
function changed(uid) { forgetHold(uid); try { if (changeHook) changeHook(uid); } catch (e) { /* ignore */ } }

async function createHold(userId, reason, adminId) {
  await ensureTables();
  await run(
    `INSERT INTO account_holds (user_id, reason, created_by, code_hash, code_expires, attempts, last_send, window_start, window_sends, verified_at)
     VALUES ($1,$2,$3,NULL,0,0,0,0,0,0)
     ON CONFLICT(user_id) DO UPDATE SET reason=excluded.reason, created_by=excluded.created_by, created_at=CURRENT_TIMESTAMP,
       code_hash=NULL, code_expires=0, attempts=0, last_send=0, window_start=0, window_sends=0, verified_at=0`,
    [userId, s(reason, 200) || "Security check", adminId || null]);
  changed(userId);
}
async function liftHold(userId) { await run("DELETE FROM account_holds WHERE user_id=$1", [userId]); changed(userId); }

function hashCode(uid, code) { return crypto.createHash("sha256").update(uid + ":" + code + ":" + env.jwt.secret).digest("hex"); }
function maskEmail(e) { const [a, d] = String(e || "").split("@"); return a ? a.slice(0, 2) + "***@" + (d || "") : ""; }

async function sessionRecent(uid) {
  const r = await one("SELECT 1 x FROM sessions WHERE user_id=$1 AND revoked_at IS NULL AND last_seen_at >= $2 LIMIT 1", [uid, iso(Date.now() - DAY).slice(0, 19).replace("T", " ")]);
  return !!r;
}

router.get("/security/hold", auth, async (req, res) => {
  try {
    const h = await holdState(req.userId);
    if (!h) return res.json({ success: true, hold: false });
    const u = await one("SELECT email FROM users WHERE id=$1", [req.userId]);
    res.json({ success: true, hold: true, reason: h.reason, emailHint: maskEmail(u && u.email), channels: { email: true, notification: await sessionRecent(req.userId) } });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

router.post("/security/hold/send", auth, async (req, res) => {
  try {
    const uid = req.userId;
    const h = await one("SELECT * FROM account_holds WHERE user_id=$1", [uid]);
    if (!h) return res.status(400).json({ success: false, error: "NO_HOLD" });
    const channel = req.body && req.body.channel === "notification" ? "notification" : "email";
    const now = Date.now();
    if (now - num(h.last_send) < 60000) {
      return res.status(429).json({ success: false, error: "WAIT", retryAfter: Math.ceil((60000 - (now - num(h.last_send))) / 1000), message: "Please wait before asking for another code." });
    }
    let wStart = num(h.window_start), wSends = num(h.window_sends);
    if (now - wStart > 3600000) { wStart = now; wSends = 0; }
    if (wSends >= 5) return res.status(429).json({ success: false, error: "TOO_MANY", message: "Too many codes requested. Try again in an hour." });
    const code = String(crypto.randomInt(0, 1000000)).padStart(6, "0");
    let sent = false;
    if (channel === "notification") {
      if (!(await sessionRecent(uid))) return res.status(400).json({ success: false, error: "NOT_AVAILABLE", message: "No recent signed-in device. Use email instead." });
      sent = !!(await systemNotice(uid, "SYSTEM_VERIFICATION_CODE", `Your Connecto security code is ${code}. It expires in 10 minutes. Never share it with anyone.`));
    } else {
      const u = await one("SELECT email FROM users WHERE id=$1", [uid]);
      if (u && global.__sendBrevoEmail) {
        const html = `<div style="font-family:Arial,sans-serif;max-width:420px"><h2>Confirm it's you</h2><p>Your Connecto security code is:</p><p style="font-size:32px;font-weight:bold;letter-spacing:6px">${code}</p><p>It expires in 10 minutes. If you did not expect this, do not share the code.</p></div>`;
        const r = await global.__sendBrevoEmail(u.email, "Your Connecto security code", html);
        sent = !!(r && (r.sent === true || r.success === true));
      }
    }
    if (!sent) return res.status(502).json({ success: false, error: "SEND_FAILED", message: "We could not send the code. Try the other option or try again shortly." });
    await run("UPDATE account_holds SET code_hash=$2, code_expires=$3, attempts=0, last_send=$4, window_start=$5, window_sends=$6 WHERE user_id=$1",
      [uid, hashCode(uid, code), now + 10 * 60000, now, wStart || now, wSends + 1]);
    res.json({ success: true, channel, expiresInSeconds: 600, resendInSeconds: 60 });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

router.post("/security/hold/verify", auth, async (req, res) => {
  try {
    const uid = req.userId;
    const h = await one("SELECT * FROM account_holds WHERE user_id=$1", [uid]);
    if (!h) return res.status(400).json({ success: false, error: "NO_HOLD" });
    const code = s(req.body && req.body.code, 10);
    if (!h.code_hash || Date.now() > num(h.code_expires)) return res.status(400).json({ success: false, error: "EXPIRED", message: "That code has expired. Ask for a new one." });
    if (num(h.attempts) >= 5) return res.status(429).json({ success: false, error: "LOCKED", message: "Too many wrong tries. Ask for a new code." });
    if (hashCode(uid, code) !== h.code_hash) {
      await run("UPDATE account_holds SET attempts = attempts + 1 WHERE user_id=$1", [uid]);
      return res.status(400).json({ success: false, error: "WRONG_CODE", message: "That code is not right." });
    }
    await run("UPDATE account_holds SET verified_at=$2, code_hash=NULL WHERE user_id=$1", [uid, Date.now()]);
    res.json({ success: true });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

router.post("/security/hold/complete", auth, async (req, res) => {
  try {
    const uid = req.userId;
    const h = await one("SELECT * FROM account_holds WHERE user_id=$1", [uid]);
    if (!h) return res.status(400).json({ success: false, error: "NO_HOLD" });
    if (!num(h.verified_at) || Date.now() - num(h.verified_at) > 15 * 60000) return res.status(400).json({ success: false, error: "VERIFY_FIRST", message: "Confirm the code first." });
    const pw = String((req.body && req.body.newPassword) || ""), pw2 = String((req.body && req.body.confirmPassword) || "");
    if (pw !== pw2) return res.status(400).json({ success: false, error: "MISMATCH", message: "The two passwords do not match." });
    if (pw.length < 8 || !/[A-Za-z]/.test(pw) || !/[0-9]/.test(pw)) return res.status(400).json({ success: false, error: "WEAK", message: "Use at least 8 characters with letters and numbers." });
    const hash = await bcrypt.hash(pw, 12);
    await run("UPDATE users SET password_hash=$1, updated_at=CURRENT_TIMESTAMP WHERE id=$2", [hash, uid]);
    await run("INSERT INTO user_force_logout (user_id, after_ms) VALUES ($1,$2) ON CONFLICT(user_id) DO UPDATE SET after_ms=excluded.after_ms", [uid, Date.now()]);
    await run("UPDATE sessions SET revoked_at=CURRENT_TIMESTAMP WHERE user_id=$1 AND revoked_at IS NULL", [uid]).catch(() => {});
    await liftHold(uid);
    changed(uid);
    res.json({ success: true, loginAgain: true });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

/* "Was this you?" */
router.post("/security/suspicious/:id/answer", auth, async (req, res) => {
  try {
    const ev = await one("SELECT * FROM suspicious_events WHERE id=$1", [req.params.id]);
    if (!ev || ev.user_id !== req.userId) return res.status(404).json({ success: false, error: "NOT_FOUND" });
    if (ev.answer) return res.json({ success: true, answer: ev.answer, already: true });
    const yes = req.body && (req.body.answer === "yes" || req.body.itWasMe === true);
    await run("UPDATE suspicious_events SET answer=$2, status=$3, resolved_at=CURRENT_TIMESTAMP, resolved_by='user' WHERE id=$1", [ev.id, yes ? "yes" : "no", yes ? "confirmed_owner" : "hijack_suspected"]);
    if (!yes) {
      await run("INSERT INTO user_force_logout (user_id, after_ms) VALUES ($1,$2) ON CONFLICT(user_id) DO UPDATE SET after_ms=excluded.after_ms", [req.userId, Date.now()]);
      await createHold(req.userId, "You told us this was not you", null);
      changed(req.userId);
      await recordSuspicious(req.userId, "owner_denied_activity", "high", { about: ev.kind });
    }
    res.json({ success: true, answer: yes ? "yes" : "no", secured: !yes });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

async function askUser(eventId) {
  const ev = await one("SELECT * FROM suspicious_events WHERE id=$1", [eventId]);
  if (!ev) return false;
  let what = "unusual activity on your account";
  try { const d = JSON.parse(ev.details || "{}"); if (d.what) what = d.what + (d.count ? " (" + d.count + ")" : "") + (d.location ? " near " + d.location : "") + (d.to ? " from " + d.to : ""); } catch (e) { /* ignore */ }
  await run("UPDATE suspicious_events SET status='asked', asked_at=CURRENT_TIMESTAMP WHERE id=$1 AND status='open'", [eventId]);
  await systemNotice(ev.user_id, "SYSTEM_SUSPICIOUS", `We noticed ${what}. Was this you?`, { suspicious_id: eventId, kind: ev.kind });
  return true;
}

module.exports = {
  setChangeHook(fn) { changeHook = fn; },
  router, ensureTables, matcher, resetWords, hasBanned, scanBody, maskDeep, maskText, dropHidden,
  addStrike, recordSuspicious, runDetectors, captureGeo, holdState, forgetHold, createHold, liftHold, askUser, systemNotice,
  _test: { patternFor, hashCode }
};
