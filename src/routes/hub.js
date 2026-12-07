/* =====================================================================
 * Connecto Notification Hub (inside the app)
 * File: src/routes/hub.js     (mounted from adminhub.js, nothing to add to server.js)
 *
 * A login request from a new device is answered ONLY here:
 *   1. POST /hub/login      email + password (again, even though the app is signed in) -> hub token
 *   2. GET  /hub/items      pending requests (live for 3 minutes) + recent answered ones
 *   3. POST /hub/decision/:id   { approve: true|false }   ("It was me" / "It wasn't me")
 *   GET  /hub/count         how many requests wait (for the red +1; needs no hub login)
 * The hub token lasts 10 minutes of inactivity and lives only in server memory.
 * ===================================================================== */
const express = require("express");
const crypto = require("crypto");
const jwt = require("jsonwebtoken");
const bcrypt = require("bcryptjs");
const env = require("../config/env");
const { query, run } = require("../db");

const router = express.Router();
const IDLE_MS = 10 * 60 * 1000;
const tokens = new Map(); /* token -> { uid, last } */
const tries = new Map();

async function rows(sql, p) { try { return (await query(sql, p || [])).rows || []; } catch (e) { return []; } }
async function one(sql, p) { return (await rows(sql, p))[0] || null; }

function valid(uid, tok) {
  const t = tokens.get(String(tok || ""));
  if (!t || t.uid !== String(uid)) return false;
  if (Date.now() - t.last > IDLE_MS) { tokens.delete(String(tok)); return false; }
  t.last = Date.now();
  return true;
}
function limited(key, max, windowMs) {
  const now = Date.now();
  const arr = (tries.get(key) || []).filter((x) => now - x < windowMs);
  if (arr.length >= max) { tries.set(key, arr); return true; }
  arr.push(now); tries.set(key, arr);
  if (tries.size > 5000) tries.clear();
  return false;
}
function needAuth(req, res, next) {
  const h = String(req.headers.authorization || "");
  if (!h.startsWith("Bearer ")) return res.status(401).json({ success: false, error: "AUTH_REQUIRED" });
  try { req.uid = String(jwt.verify(h.slice(7), env.jwt.secret).sub); next(); }
  catch (e) { res.status(401).json({ success: false, error: "INVALID_SESSION" }); }
}
function needHub(req, res, next) {
  if (!valid(req.uid, req.headers["x-hub-token"])) return res.status(403).json({ success: false, error: "HUB_LOGIN_REQUIRED", message: "Please sign in to the Notification Hub again." });
  next();
}

router.post("/hub/login", needAuth, async (req, res) => {
  try {
    if (limited("hub:" + req.uid, 6, 15 * 60000)) return res.status(429).json({ success: false, error: "TOO_MANY", message: "Too many tries. Please wait a few minutes." });
    const email = String((req.body && (req.body.email || req.body.username || req.body.identifier)) || "").trim().toLowerCase();
    const pw = String((req.body && req.body.password) || "");
    const u = await one("SELECT email, username, password_hash FROM users WHERE id=$1", [req.uid]);
    let ok = false;
    /* one hub = one account: the email or username must belong to the account signed in on this phone */
    if (u && u.password_hash && email && (String(u.email || "").toLowerCase() === email || String(u.username || "").toLowerCase() === email)) {
      try { ok = await bcrypt.compare(pw, u.password_hash); } catch (e) { ok = false; }
    }
    if (!ok) return res.status(401).json({ success: false, error: "BAD_CREDENTIALS", message: "Email or password is not correct." });
    const tok = crypto.randomBytes(24).toString("hex");
    tokens.set(tok, { uid: req.uid, last: Date.now() });
    if (tokens.size > 5000) for (const [k, v] of tokens) if (Date.now() - v.last > IDLE_MS) tokens.delete(k);
    res.json({ success: true, hubToken: tok, idleMinutes: 10 });
  } catch (e) { res.status(500).json({ success: false, error: "SERVER_ERROR" }); }
});

router.post("/hub/logout", needAuth, (req, res) => {
  tokens.delete(String(req.headers["x-hub-token"] || ""));
  res.json({ success: true });
});

/* the red +1: needs no hub login, only says HOW MANY, nothing else */
router.get("/hub/count", needAuth, async (req, res) => {
  const r = await one("SELECT COUNT(*) n FROM device_requests WHERE user_id=$1 AND status='pending' AND expires_at > $2", [req.uid, Date.now()]);
  res.json({ success: true, count: Number((r && r.n) || 0), serverNow: Date.now() });
});

router.get("/hub/items", needAuth, needHub, async (req, res) => {
  const now = Date.now();
  await run("UPDATE device_requests SET status='expired', payload_enc=NULL WHERE user_id=$1 AND status='pending' AND expires_at <= $2", [req.uid, now]).catch(() => {});
  const pending = await rows("SELECT id,label,ip,location,created_at,expires_at FROM device_requests WHERE user_id=$1 AND status='pending' AND expires_at > $2 ORDER BY created_at DESC LIMIT 20", [req.uid, now]);
  const recent = await rows("SELECT id,label,location,status,created_at,decided_at FROM device_requests WHERE user_id=$1 AND status<>'pending' AND created_at > $2 ORDER BY created_at DESC LIMIT 15", [req.uid, now - 24 * 3600000]);
  res.json({ success: true, serverNow: now, pending, recent });
});

router.post("/hub/decision/:id", needAuth, needHub, async (req, res) => {
  try {
    const dt = require("./devicetrust");
    const out = await dt.decideCore(req.uid, req.params.id, !!(req.body && (req.body.approve === true || req.body.approve === "true")));
    res.status(out.code).json(out.body);
  } catch (e) { res.status(500).json({ success: false, error: "DECISION_FAILED" }); }
});

router.post("/hub/read-all", needAuth, needHub, async (req, res) => {
  await run("UPDATE notifications SET read_at=COALESCE(read_at,CURRENT_TIMESTAMP) WHERE recipient_id=$1 AND target_type='device_request'", [req.uid]).catch(() => {});
  res.json({ success: true });
});

module.exports = { router, valid, _test: { tokens } };
