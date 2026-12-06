/* =====================================================================
 * Connecto Batch 2: appeals, in-app "Contact us", permanent delete,
 * deleted-account rules, mandatory security method.
 * File: src/routes/batch2.js
 * Mounted from adminhub.js (no change to server.js):
 *    router.use(batch2.router)   user side  (/appeals, /contact, /security/required)
 *    batch2.admin(router, deps)  admin side (/hq/appeals, /hq/contact-messages, /hq/users/:id/purge)
 * Set CONTACT_INBOX (an environment variable on Render) to the address that should
 * receive "Contact us" messages. Messages are always saved and shown in the dashboard too.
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
const HOUR = 3600000;
const iso = (ms) => new Date(ms).toISOString();
function s(v, n) { return v == null ? "" : String(v).trim().slice(0, n || 200); }
async function rows(sql, p) { try { return (await query(sql, p || [])).rows || []; } catch (e) { return []; } }
async function one(sql, p) { return (await rows(sql, p))[0] || null; }
const esc = (v) => String(v == null ? "" : v).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

let ready = null;
function ensureTables() {
  if (ready) return ready;
  ready = (async () => {
    await run("CREATE TABLE IF NOT EXISTS appeals (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, email TEXT, username TEXT, kind TEXT, reason TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', admin_note TEXT, no_security INTEGER DEFAULT 0, created_at TEXT NOT NULL, decided_at TEXT, decided_by TEXT)");
    await run("CREATE INDEX IF NOT EXISTS idx_appeals_user ON appeals(user_id, created_at)");
    await run("CREATE INDEX IF NOT EXISTS idx_appeals_status ON appeals(status, created_at)");
    await run("CREATE TABLE IF NOT EXISTS contact_msgs (id TEXT PRIMARY KEY, user_id TEXT, email TEXT NOT NULL, title TEXT NOT NULL, message TEXT NOT NULL, ip TEXT, emailed INTEGER DEFAULT 0, read_at TEXT, created_at TEXT NOT NULL)");
  })().catch((e) => { ready = null; throw e; });
  return ready;
}

/* ---------------- small in-memory rate limiter ---------------- */
const hits = new Map();
function limited(key, max, windowMs) {
  const now = Date.now();
  const arr = (hits.get(key) || []).filter((t) => now - t < windowMs);
  if (arr.length >= max) { hits.set(key, arr); return true; }
  arr.push(now); hits.set(key, arr);
  if (hits.size > 5000) hits.clear();
  return false;
}
const ipOf = (req) => String(req.headers["x-forwarded-for"] || req.ip || "").split(",")[0].trim().slice(0, 60);

/* ---------------- security methods ---------------- */
async function hasSecurity(uid) {
  const a = await one("SELECT enabled FROM user_2fa WHERE user_id=$1", [uid]);
  if (a && Number(a.enabled) === 1) return true;
  const r = await one("SELECT rc_lookup, sq_question FROM user_recovery WHERE user_id=$1", [uid]);
  return !!(r && (r.rc_lookup || r.sq_question));
}
async function methods(uid) {
  const a = await one("SELECT enabled FROM user_2fa WHERE user_id=$1", [uid]);
  const r = await one("SELECT rc_lookup, sq_question FROM user_recovery WHERE user_id=$1", [uid]);
  return { twofa: !!(a && Number(a.enabled) === 1), recoveryCode: !!(r && r.rc_lookup), securityQuestion: !!(r && r.sq_question) };
}

/* ---------------- who is calling (token, or email/username + password) ---------------- */
async function who(req) {
  const h = String(req.headers.authorization || "");
  if (h.startsWith("Bearer ")) {
    try {
      const p = jwt.verify(h.slice(7), env.jwt.secret);
      const u = await one("SELECT id, email, username, account_status FROM users WHERE id=$1", [String(p.sub)]);
      if (u) return u;
    } catch (e) { /* fall through to password */ }
  }
  const b = req.body || {};
  const ident = s(b.identifier || b.email || b.username, 120).toLowerCase();
  const pw = String(b.password || "");
  if (!ident || !pw) return null;
  if (limited("appeal-auth:" + ident, 8, HOUR) || limited("appeal-auth-ip:" + ipOf(req), 30, HOUR)) return "LIMIT";
  const u = await one("SELECT id, email, username, password_hash, account_status FROM users WHERE lower(email)=$1 OR lower(username)=$1 LIMIT 1", [ident]);
  if (!u || !u.password_hash) return null;
  let ok = false;
  try { ok = await bcrypt.compare(pw, u.password_hash); } catch (e) { ok = false; }
  if (!ok) return null;
  delete u.password_hash;
  return u;
}

async function currentRestriction(uid) {
  const t = iso(Date.now());
  const b = await one("SELECT reason, expires_at FROM user_blocks WHERE user_id=$1 AND (expires_at IS NULL OR expires_at > $2) ORDER BY blocked_at DESC LIMIT 1", [uid, t]);
  if (b) return { kind: "blocked", reason: b.reason || "" };
  const su = await one("SELECT reason, expires_at FROM user_suspensions WHERE user_id=$1 AND (expires_at IS NULL OR expires_at > $2) ORDER BY suspended_at DESC LIMIT 1", [uid, t]);
  if (su) return { kind: "suspended", reason: su.reason || "" };
  const rs = await rows("SELECT restrictions FROM user_restrictions WHERE user_id=$1 AND (expires_at IS NULL OR expires_at > $2)", [uid, t]);
  for (const r of rs) { try { if (JSON.parse(r.restrictions).map((x) => String(x).toLowerCase()).includes("login")) return { kind: "suspended", reason: "Logging in is restricted" }; } catch (e) { /* ignore */ } }
  return null;
}

async function lastAppeal(uid) {
  return one("SELECT id, status, created_at FROM appeals WHERE user_id=$1 ORDER BY created_at DESC LIMIT 1", [uid]);
}
function nextAppealAt(last) { return last ? iso(new Date(last.created_at).getTime() + DAY) : null; }

/* ============================ USER SIDE ============================ */

/* How is my appeal doing, and may I send one now? */
router.post("/appeals/status", async (req, res) => {
  try {
    await ensureTables();
    const u = await who(req);
    if (u === "LIMIT") return res.status(429).json({ success: false, error: "TOO_MANY_ATTEMPTS", message: "Too many tries. Please wait a while." });
    if (!u) return res.status(401).json({ success: false, error: "BAD_CREDENTIALS", message: "Email or password is not correct." });
    const last = await lastAppeal(u.id);
    const nxt = nextAppealAt(last);
    const canAppeal = !nxt || new Date(nxt).getTime() <= Date.now();
    res.json({ success: true, canAppeal, nextAt: canAppeal ? null : nxt, last: last ? { status: last.status, createdAt: last.created_at } : null });
  } catch (e) { res.status(500).json({ success: false, error: "SERVER_ERROR", message: e.message }); }
});

/* Send an appeal. One per user per day. Reason: 20 to 600 characters. */
router.post("/appeals", async (req, res) => {
  try {
    await ensureTables();
    const u = await who(req);
    if (u === "LIMIT") return res.status(429).json({ success: false, error: "TOO_MANY_ATTEMPTS", message: "Too many tries. Please wait a while." });
    if (!u) return res.status(401).json({ success: false, error: "BAD_CREDENTIALS", message: "Email or password is not correct." });
    const reason = s(req.body && req.body.reason, 2000).replace(/\s+/g, " ");
    if (reason.length < 20) return res.status(400).json({ success: false, error: "REASON_TOO_SHORT", message: "Please explain in at least 20 characters." });
    if (reason.length > 600) return res.status(400).json({ success: false, error: "REASON_TOO_LONG", message: "Please keep it under 600 characters." });
    if (new Set(reason.toLowerCase().replace(/[^a-z0-9]/g, "")).size < 6) return res.status(400).json({ success: false, error: "REASON_TOO_SHORT", message: "Please write a real explanation." });

    let kind = null;
    if (String(u.account_status) === "deleted") kind = "deleted";
    else { const r = await currentRestriction(u.id); kind = r ? r.kind : null; }
    if (!kind) return res.status(400).json({ success: false, error: "NOT_RESTRICTED", message: "Your account is not blocked or suspended." });

    const last = await lastAppeal(u.id);
    const nxt = nextAppealAt(last);
    if (nxt && new Date(nxt).getTime() > Date.now()) {
      return res.status(429).json({ success: false, error: "APPEAL_LIMIT", message: "You can send one appeal per day. You can appeal again after the time shown.", nextAt: nxt });
    }
    await run("UPDATE appeals SET status='superseded' WHERE user_id=$1 AND status='pending'", [u.id]);
    const id = uuidv4();
    const noSec = (await hasSecurity(u.id)) ? 0 : 1;
    await run("INSERT INTO appeals (id,user_id,email,username,kind,reason,status,no_security,created_at) VALUES ($1,$2,$3,$4,$5,$6,'pending',$7,$8)", [id, u.id, u.email, u.username, kind, reason, noSec, iso(Date.now())]);
    res.json({ success: true, id, nextAt: iso(Date.now() + DAY), message: "Your appeal was sent. We will review it." });
  } catch (e) { res.status(500).json({ success: false, error: "SERVER_ERROR", message: e.message }); }
});

/* Contact us from inside the app (works for signed-out and blocked people) */
router.post("/contact", async (req, res) => {
  try {
    await ensureTables();
    const b = req.body || {};
    const email = s(b.email, 160).toLowerCase();
    const title = s(b.title, 100).replace(/\s+/g, " ");
    const message = s(b.message, 2000);
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return res.status(400).json({ success: false, error: "BAD_EMAIL", message: "Please enter a valid email so we can reply." });
    if (title.length < 3) return res.status(400).json({ success: false, error: "TITLE_TOO_SHORT", message: "Please add a short title." });
    if (message.length < 10) return res.status(400).json({ success: false, error: "MESSAGE_TOO_SHORT", message: "Please write a little more." });
    if (limited("contact-ip:" + ipOf(req), 6, HOUR) || limited("contact-mail:" + email, 3, HOUR)) {
      return res.status(429).json({ success: false, error: "TOO_MANY", message: "You have sent several messages already. Please wait a little." });
    }
    const u = await one("SELECT id, username FROM users WHERE lower(email)=$1 LIMIT 1", [email]);
    const id = uuidv4();
    await run("INSERT INTO contact_msgs (id,user_id,email,title,message,ip,created_at) VALUES ($1,$2,$3,$4,$5,$6,$7)", [id, u ? u.id : null, email, title, message, ipOf(req), iso(Date.now())]);
    let emailed = false;
    const inbox = s(process.env.CONTACT_INBOX, 200);
    if (inbox && typeof global.__sendBrevoEmail === "function") {
      try {
        const html = '<div style="font-family:Arial,sans-serif;font-size:15px;color:#111"><p><b>New message from the Connecto app</b></p>' +
          "<p><b>From:</b> " + esc(email) + (u ? " (user @" + esc(u.username) + ")" : " (no account found with this email)") + "</p>" +
          "<p><b>Title:</b> " + esc(title) + "</p><p style=\"white-space:pre-wrap\">" + esc(message) + "</p>" +
          '<p style="color:#666;font-size:12px">Reply directly to this person at ' + esc(email) + ".</p></div>";
        const r = await global.__sendBrevoEmail(inbox, "[Connecto app] " + title, html);
        emailed = !!(r && (r.ok !== false));
        if (emailed) await run("UPDATE contact_msgs SET emailed=1 WHERE id=$1", [id]);
      } catch (e) { emailed = false; }
    }
    res.json({ success: true, id, emailed, message: "Message sent. We will reply to " + email + "." });
  } catch (e) { res.status(500).json({ success: false, error: "SERVER_ERROR", message: e.message }); }
});

/* Does the signed-in user still have to set up a safety net? */
router.get("/security/required", async (req, res) => {
  try {
    const h = String(req.headers.authorization || "");
    if (!h.startsWith("Bearer ")) return res.status(401).json({ success: false, error: "AUTH_REQUIRED" });
    let p; try { p = jwt.verify(h.slice(7), env.jwt.secret); } catch (e) { return res.status(401).json({ success: false, error: "INVALID_SESSION" }); }
    const m = await methods(String(p.sub));
    res.json({ success: true, ...m, required: !(m.twofa || m.recoveryCode || m.securityQuestion) });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

/* ---------------- Security centre: turning a method OFF needs a "proof" ---------------- */
const proofs = new Map(); /* token -> { uid, exp, via } */
function newProof(uid, via) {
  const tok = crypto.randomBytes(24).toString("hex");
  proofs.set(tok, { uid: String(uid), exp: Date.now() + 5 * 60000, via });
  if (proofs.size > 5000) for (const [k, v] of proofs) if (v.exp < Date.now()) proofs.delete(k);
  return tok;
}
function consumeProof(uid, tok) {
  const p = proofs.get(String(tok || ""));
  if (!p) return false;
  proofs.delete(String(tok));
  return p.uid === String(uid) && p.exp > Date.now();
}
function needAuth(req, res, next) {
  const h = String(req.headers.authorization || "");
  if (!h.startsWith("Bearer ")) return res.status(401).json({ success: false, error: "AUTH_REQUIRED" });
  try { const p = jwt.verify(h.slice(7), env.jwt.secret); req.uid = String(p.sub); next(); } catch (e) { res.status(401).json({ success: false, error: "INVALID_SESSION" }); }
}
function lazy(mod) { try { return require(mod)._test; } catch (e) { return null; } }

router.get("/security/center", needAuth, async (req, res) => {
  try {
    const m = await methods(req.uid);
    const q = await one("SELECT sq_question FROM user_recovery WHERE user_id=$1", [req.uid]);
    const a = await one("SELECT secret_enc FROM user_2fa WHERE user_id=$1", [req.uid]);
    res.json({ success: true, authenticator: { on: m.twofa, hasSecret: !!(a && a.secret_enc) }, recoveryCode: { on: m.recoveryCode }, securityQuestion: { on: m.securityQuestion, question: q && q.sq_question ? q.sq_question : null }, required: !(m.twofa || m.recoveryCode || m.securityQuestion) });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

/* Pass ONE of your security steps -> get a 5 minute proof that allows turning things off */
router.post("/security/proof", needAuth, async (req, res) => {
  try {
    if (limited("proof:" + req.uid, 10, 15 * 60000)) return res.status(429).json({ success: false, error: "TOO_MANY", message: "Too many tries. Please wait a few minutes." });
    const b = req.body || {}, method = s(b.method, 20);
    if (method === "authenticator") {
      const tf = lazy("./twofa"); const row = tf && await tf.getRow(req.uid);
      if (!row || Number(row.enabled) !== 1) return res.status(400).json({ success: false, error: "NOT_ON", message: "The authenticator is not turned on." });
      const out = await tf.withUserLock(req.uid, async () => {
        const v = await tf.verifyForUser(req.uid, tf.decrypt(row.secret_enc), b.code, Number(row.last_step));
        if (!v.ok) return { status: v.status || 400, body: { success: false, error: "WRONG_CODE", message: "That code is not right or has expired." } };
        await run("UPDATE user_2fa SET last_step=$2 WHERE user_id=$1", [req.uid, v.step]);
        return { status: 200, body: { success: true, proof: newProof(req.uid, method) } };
      });
      return res.status(out.status).json(out.body);
    }
    if (method === "recovery") {
      const rc = lazy("./recovery"); const r = await one("SELECT rc_lookup FROM user_recovery WHERE user_id=$1", [req.uid]);
      if (!r || !r.rc_lookup) return res.status(400).json({ success: false, error: "NOT_ON", message: "You have no recovery code." });
      if (!rc || rc.codeLookup(b.code) !== r.rc_lookup) return res.status(400).json({ success: false, error: "WRONG_CODE", message: "That recovery code is not right." });
      return res.json({ success: true, proof: newProof(req.uid, method) });
    }
    if (method === "question") {
      const rc = lazy("./recovery"); const r = await one("SELECT sq_answer_hash FROM user_recovery WHERE user_id=$1", [req.uid]);
      if (!r || !r.sq_answer_hash) return res.status(400).json({ success: false, error: "NOT_ON", message: "You have no security question." });
      let okA = false; try { okA = !!rc && await bcrypt.compare(rc.normAnswer(b.answer), r.sq_answer_hash); } catch (e) { okA = false; }
      if (!okA) return res.status(400).json({ success: false, error: "WRONG_ANSWER", message: "That answer is not right." });
      return res.json({ success: true, proof: newProof(req.uid, method) });
    }
    res.status(400).json({ success: false, error: "BAD_METHOD" });
  } catch (e) { res.status(500).json({ success: false, error: "SERVER_ERROR", message: e.message }); }
});

/* Turn a method off (needs a proof; at least one must always stay on) */
router.post("/security/off", needAuth, async (req, res) => {
  try {
    const what = s(req.body && req.body.what, 20);
    if (!["authenticator", "recovery", "question"].includes(what)) return res.status(400).json({ success: false, error: "BAD_METHOD" });
    const m = await methods(req.uid);
    const on = { authenticator: m.twofa, recovery: m.recoveryCode, question: m.securityQuestion };
    if (!on[what]) return res.json({ success: true, already: true });
    const others = Object.keys(on).filter((k) => k !== what && on[k]).length;
    if (others === 0) return res.status(409).json({ success: false, error: "LAST_METHOD", message: "At least one security step must stay on. Turn on another one first." });
    if (!consumeProof(req.uid, req.body && req.body.proof)) return res.status(403).json({ success: false, error: "PROOF_REQUIRED", message: "Please confirm with one of your security steps first." });
    if (what === "authenticator") { await run("UPDATE user_2fa SET enabled=0 WHERE user_id=$1", [req.uid]); await run("DELETE FROM twofa_challenges WHERE user_id=$1", [req.uid]).catch(() => {}); }
    else if (what === "recovery") await run("UPDATE user_recovery SET rc_lookup=NULL WHERE user_id=$1", [req.uid]);
    else await run("UPDATE user_recovery SET sq_question=NULL, sq_answer_hash=NULL WHERE user_id=$1", [req.uid]);
    res.json({ success: true });
  } catch (e) { res.status(500).json({ success: false, error: "SERVER_ERROR", message: e.message }); }
});

/* ============================ ADMIN SIDE ============================ */
/* Tables that must never be touched by a permanent delete */
const KEEP = /^(sqlite_|admin|hq_|audit|control|ctrl_|provider|credentials|app_config|appeals$|contact_msgs$|schema|migrations)/i;
const USER_COLS = ["user_id", "author_id", "owner_id", "follower_id", "following_id", "sender_id", "recipient_id", "receiver_id", "actor_id", "viewer_id", "creator_id", "supporter_id", "blocker_id", "blocked_id", "reporter_id", "from_user_id", "to_user_id", "target_user_id", "uploader_id", "host_id", "caller_id", "callee_id", "invited_by", "referrer_id", "mentioned_user_id", "requester_id", "addressee_id", "friend_id", "participant_id", "member_id"];

async function purgeUser(id) {
  const out = { tables: 0, rows: 0 };
  const tables = (await rows("SELECT name FROM sqlite_master WHERE type='table'")).map((r) => r.name).filter((n) => /^[A-Za-z0-9_]+$/.test(n) && !KEEP.test(n));
  const colsOf = {};
  for (const t of tables) colsOf[t] = (await rows("SELECT name FROM pragma_table_info('" + t + "')")).map((r) => r.name);

  const del = async (t, where, p) => {
    try { const r = await query("DELETE FROM " + t + " WHERE " + where, p); out.rows += Number((r && (r.rowsAffected || r.rowCount)) || 0); } catch (e) { /* table/column differs: skip */ }
  };
  /* 1. everything that hangs off this person's posts / comments / chats */
  if (tables.includes("posts")) {
    for (const t of tables) {
      if (t === "posts" || !colsOf[t].includes("post_id")) continue;
      await del(t, "post_id IN (SELECT id FROM posts WHERE author_id=$1)", [id]); out.tables++;
    }
  }
  if (tables.includes("comments")) {
    for (const t of tables) {
      if (t === "comments" || !colsOf[t].includes("comment_id")) continue;
      await del(t, "comment_id IN (SELECT id FROM comments WHERE author_id=$1)", [id]);
    }
  }
  /* 2. every row that points at the user */
  for (const t of tables) {
    if (t === "users") continue;
    const cols = USER_COLS.filter((c) => colsOf[t].includes(c));
    if (!cols.length) continue;
    await del(t, cols.map((c) => c + "=$1").join(" OR "), [id]); out.tables++;
  }
  /* 3. the account itself - the email is free again */
  await del("users", "id=$1", [id]);
  return out;
}

function admin(r, d) {
  const { adminAuth, wrap, audit, forget, one: dOne } = d;
  const find = dOne || one;

  r.get("/hq/appeals", adminAuth, wrap(async (req, res) => {
    await ensureTables();
    const st = s(req.query.status, 12) || "pending";
    const list = await rows(st === "all"
      ? "SELECT * FROM appeals WHERE status<>'superseded' ORDER BY created_at DESC LIMIT 200"
      : "SELECT * FROM appeals WHERE status=$1 ORDER BY created_at DESC LIMIT 200", st === "all" ? [] : [st]);
    for (const a of list) {
      const cur = await currentRestriction(a.user_id);
      a.current = cur; /* what the restriction is right now */
      const u = await one("SELECT account_status FROM users WHERE id=$1", [a.user_id]);
      a.account_status = u ? u.account_status : "gone";
    }
    const c = await one("SELECT COUNT(*) n FROM appeals WHERE status='pending'");
    res.json({ success: true, items: list, pending: Number((c && c.n) || 0) });
  }));

  r.post("/hq/appeals/:id/decision", adminAuth, wrap(async (req, res) => {
    await ensureTables();
    const a = await one("SELECT * FROM appeals WHERE id=$1", [req.params.id]);
    if (!a) return res.status(404).json({ success: false, error: "NOT_FOUND" });
    if (a.status !== "pending") return res.status(409).json({ success: false, error: "ALREADY_DECIDED" });
    const action = s(req.body.action, 10), note = s(req.body.note, 300);
    if (action !== "approve" && action !== "decline") return res.status(400).json({ success: false, error: "BAD_ACTION" });
    if (action === "approve") {
      await run("DELETE FROM user_blocks WHERE user_id=$1", [a.user_id]).catch(() => {});
      await run("DELETE FROM user_suspensions WHERE user_id=$1", [a.user_id]).catch(() => {});
      await run("DELETE FROM user_restrictions WHERE user_id=$1", [a.user_id]).catch(() => {});
      await run("UPDATE users SET account_status='active', deleted_at=NULL WHERE id=$1 AND account_status='deleted'", [a.user_id]).catch(() => {});
    }
    await run("UPDATE appeals SET status=$1, admin_note=$2, decided_at=$3, decided_by=$4 WHERE id=$5", [action === "approve" ? "approved" : "declined", note, iso(Date.now()), req.admin && req.admin.id, a.id]);
    try { forget(a.user_id); } catch (e) { /* ignore */ }
    if (notifySvc) {
      try {
        await notifySvc.notify({ userId: a.user_id, type: "SYSTEM_ADMIN_MESSAGE", title: "Connecto System Notification",
          body: action === "approve" ? "Your appeal was approved. You can use Connecto again." : "Your appeal was reviewed and declined." + (note ? " " + note : "") });
      } catch (e) { /* ignore */ }
    }
    await audit(req, action === "approve" ? "APPEAL_APPROVED" : "APPEAL_DECLINED", "user", a.user_id, { appeal: a.id, note }, a.username || a.email);
    res.json({ success: true });
  }));

  r.get("/hq/contact-messages", adminAuth, wrap(async (req, res) => {
    await ensureTables();
    const list = await rows("SELECT * FROM contact_msgs ORDER BY created_at DESC LIMIT 200");
    res.json({ success: true, items: list, unread: list.filter((m) => !m.read_at).length, inboxSet: !!s(process.env.CONTACT_INBOX, 200) });
  }));
  r.post("/hq/contact-messages/:id/read", adminAuth, wrap(async (req, res) => {
    await ensureTables();
    await run("UPDATE contact_msgs SET read_at=$1 WHERE id=$2", [iso(Date.now()), req.params.id]);
    res.json({ success: true });
  }));

  /* Delete forever: account must be deleted first, and DELETE must be typed in capitals */
  r.post("/hq/users/:id/purge", adminAuth, wrap(async (req, res) => {
    const id = req.params.id;
    if (s(req.body && req.body.confirm, 20) !== "DELETE") return res.status(400).json({ success: false, error: "TYPE_DELETE", message: "Type DELETE in capital letters to confirm." });
    const u = await find("SELECT id, email, username, account_status, is_owner FROM users WHERE id=$1", [id]);
    if (!u) return res.status(404).json({ success: false, error: "NOT_FOUND" });
    if (String(u.account_status) !== "deleted") return res.status(409).json({ success: false, error: "DELETE_FIRST", message: "Delete the account first, then delete it permanently." });
    if (Number(u.is_owner) === 1) return res.status(403).json({ success: false, error: "OWNER_PROTECTED", message: "The owner account cannot be deleted." });
    const ceo = ((await one("SELECT value FROM admin_meta WHERE key='ceo_user_ids'")) || {}).value || "";
    if (String(ceo).split(",").map((x) => x.trim()).includes(String(id))) return res.status(403).json({ success: false, error: "CEO_PROTECTED", message: "Remove CEO bypass first." });
    const out = await purgeUser(id);
    try { forget(id); } catch (e) { /* ignore */ }
    await audit(req, "USER_PURGED", "user", id, { email: u.email, username: u.username, rows: out.rows }, u.username || u.email);
    res.json({ success: true, removedRows: out.rows });
  }));
}

module.exports = { router, admin, ensureTables, hasSecurity, methods, consumeProof, _test: { purgeUser, currentRestriction, limited } };
