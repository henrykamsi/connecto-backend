/* =====================================================================
 * [ACCOUNT] Profile settings, account security, devices, deactivate, post statistics
 * File: src/routes/account.js
 *   app.use("/api/v1", require("./src/routes/account").hide)     (hides deactivated people)
 *   app.use("/api/v1", require("./src/routes/account").router)
 * ===================================================================== */
const express = require("express");
const crypto = require("crypto");
const jwt = require("jsonwebtoken");
const bcrypt = require("bcryptjs");
const env = require("../config/env");
const { query, run } = require("../db");
const auth = require("../middleware/auth");
let b2 = null; try { b2 = require("../providers/b2"); } catch (e) { /* media signing optional */ }

const router = express.Router();
const DAY = 86400000;
const NAME_WAIT_MS = 7 * DAY;
const s = (v, n) => (v == null ? "" : String(v).trim().slice(0, n || 200));
const num = (v, d) => { const n = Number(v); return Number.isFinite(n) ? n : (d || 0); };
const nowStr = () => new Date().toISOString().slice(0, 19).replace("T", " ");
const sha = (x) => crypto.createHash("sha256").update(String(x)).digest("hex");
async function rows(sql, p) { try { return (await query(sql, p || [])).rows || []; } catch (e) { console.error("[ACCOUNT] sql:", e.message); return []; } }
async function one(sql, p) { return (await rows(sql, p))[0] || null; }
function parseTs(v) {
  if (v == null || v === "") return 0;
  if (typeof v === "number") return v;
  const t = String(v);
  const d = new Date(t.replace(" ", "T") + (/[zZ]|[+-]\d\d:?\d\d$/.test(t) ? "" : "Z"));
  return isNaN(d.getTime()) ? 0 : d.getTime();
}
function bad(res, code, error, message, extra) { return res.status(code).json(Object.assign({ success: false, error, message }, extra || {})); }
function maskEmail(e) { const [a, b] = String(e || "").split("@"); if (!b) return ""; return a.slice(0, 2) + "***@" + b; }

/* ------------------------------ tables / columns ------------------------------ */
global.__revokedSessions = global.__revokedSessions || new Set();
const deact = new Set();
async function refreshDeact() {
  const r = await rows("SELECT id FROM users WHERE account_status='deactivated'");
  deact.clear(); r.forEach((x) => deact.add(String(x.id)));
}
let ready = null;
function ensure() {
  if (!ready) {
    ready = (async () => {
      for (const sql of [
        "ALTER TABLE users ADD COLUMN name_last_changed_at TEXT",
        "ALTER TABLE users ADD COLUMN category_last_changed_at TEXT",
        "ALTER TABLE users ADD COLUMN birth_date TEXT",
        "ALTER TABLE users ADD COLUMN deactivated_at TEXT",
        "ALTER TABLE posts ADD COLUMN deact_hidden INTEGER DEFAULT 0"
      ]) { try { await run(sql); } catch (e) { /* already there */ } }
      await run("CREATE TABLE IF NOT EXISTS email_change_req (user_id TEXT PRIMARY KEY, new_email TEXT NOT NULL, old_hash TEXT NOT NULL, new_hash TEXT NOT NULL, expires_at INTEGER NOT NULL, tries INTEGER NOT NULL DEFAULT 0, sent_at INTEGER NOT NULL DEFAULT 0, sends INTEGER NOT NULL DEFAULT 0, window_start INTEGER NOT NULL DEFAULT 0)");
      const rs = await rows("SELECT id FROM sessions WHERE revoked_at IS NOT NULL ORDER BY created_at DESC LIMIT 20000");
      rs.forEach((x) => global.__revokedSessions.add(String(x.id)));
      await refreshDeact();
      console.log("[ACCOUNT] ready, deactivated:", deact.size);
    })().catch((e) => { ready = null; throw e; });
  }
  return ready;
}
ensure().catch((e) => console.error("[ACCOUNT] init failed:", e.message));
setInterval(() => { refreshDeact().catch(() => {}); }, 120000).unref();

/* ------------------------------ hide deactivated people from everyone ------------------------------ */
function isDeactObj(o) {
  if (!o || typeof o !== "object") return false;
  for (const k of ["author_id", "user_id", "other_user_id", "actor_id", "sender_id"]) { if (o[k] && deact.has(String(o[k]))) return true; }
  if (o.username && o.id && deact.has(String(o.id))) return true;
  return false;
}
function strip(v, depth) {
  if (depth > 6 || v == null || typeof v !== "object") return v;
  if (Array.isArray(v)) {
    const out = [];
    for (const it of v) { if (isDeactObj(it)) continue; out.push(strip(it, depth + 1)); }
    return out;
  }
  for (const k of Object.keys(v)) { const x = v[k]; if (x && typeof x === "object") v[k] = strip(x, depth + 1); }
  return v;
}
function hide(req, res, next) {
  if (!deact.size) return next();
  const m = req.path.match(/^\/users\/([^\/]+)/);
  if (m && deact.has(m[1])) return res.status(404).json({ success: false, error: "USER_NOT_FOUND" });
  if (req.method === "POST" && /^\/chat\/conversations\/?$/.test(req.path)) {
    const b = req.body || {};
    for (const k of ["userId", "otherUserId", "recipientId", "user_id", "targetUserId", "participantId"]) {
      if (b[k] && deact.has(String(b[k]))) return res.status(404).json({ success: false, error: "USER_NOT_FOUND" });
    }
  }
  if (req.method === "GET") {
    const orig = res.json.bind(res);
    res.json = (body) => { try { body = strip(body, 0); } catch (e) { /* send as is */ } return orig(body); };
  }
  next();
}

/* ------------------------------ profile info ------------------------------ */
const CATEGORIES = [
  { name: "Creator" }, { name: "Explorer" }, { name: "Musician", locked: true, note: "Coming soon" },
  { name: "Business" }, { name: "Entertainment" }, { name: "Sports" }, { name: "Education" },
  { name: "Technology" }, { name: "Fashion" }, { name: "Food" }, { name: "Travel" }, { name: "Health" }, { name: "Other" }
];

async function twofaOn(uid) {
  try { const row = await require("./twofa")._test.getRow(uid); return !!(row && Number(row.enabled) === 1); } catch (e) { return false; }
}

router.get("/account/profile", auth, async (req, res) => {
  try {
    await ensure();
    const u = await one("SELECT id, first_name, surname, username, category, bio, birth_date, email, email_verified, name_last_changed_at FROM users WHERE id=$1", [req.user.id]);
    if (!u) return bad(res, 404, "NOT_FOUND", "Account not found.");
    const last = parseTs(u.name_last_changed_at);
    const next = last ? last + NAME_WAIT_MS : 0;
    res.json({
      success: true,
      firstName: u.first_name || "", surname: u.surname || "", username: u.username || "", usernameLocked: true,
      category: u.category || "", categories: CATEGORIES, bio: u.bio || "", birthDate: u.birth_date || "",
      email: u.email || "", emailMasked: maskEmail(u.email), emailVerified: Number(u.email_verified) === 1,
      canChangeName: !next || Date.now() >= next, nextNameChangeAt: next && Date.now() < next ? next : 0,
      nameLastChangedAt: last || 0, twofaEnabled: await twofaOn(req.user.id)
    });
  } catch (e) { console.error("[ACCOUNT] profile:", e.message); bad(res, 500, "FAILED", "Could not load your profile."); }
});

router.post("/account/profile/name", auth, async (req, res) => {
  try {
    await ensure();
    const first = s(req.body && req.body.firstName, 40), last = s(req.body && req.body.surname, 40);
    const ok = /^[\p{L}][\p{L}\p{M}'. -]{0,39}$/u;
    if (!ok.test(first) || !ok.test(last)) return bad(res, 400, "BAD_NAME", "Use real letters for your first name and surname (up to 40).");
    const u = await one("SELECT first_name, surname, name_last_changed_at FROM users WHERE id=$1", [req.user.id]);
    if (!u) return bad(res, 404, "NOT_FOUND", "Account not found.");
    if (u.first_name === first && u.surname === last) return bad(res, 400, "SAME_NAME", "That is already your name.");
    const lastAt = parseTs(u.name_last_changed_at);
    if (lastAt && Date.now() < lastAt + NAME_WAIT_MS) {
      return bad(res, 429, "NAME_WAIT", "You can change your name again after the 7 days are over.", { nextNameChangeAt: lastAt + NAME_WAIT_MS });
    }
    await run("UPDATE users SET first_name=$2, surname=$3, name_last_changed_at=$4, updated_at=CURRENT_TIMESTAMP WHERE id=$1", [req.user.id, first, last, nowStr()]);
    res.json({ success: true, firstName: first, surname: last, nextNameChangeAt: Date.now() + NAME_WAIT_MS });
  } catch (e) { console.error("[ACCOUNT] name:", e.message); bad(res, 500, "FAILED", "Could not save your name."); }
});

router.post("/account/profile/info", auth, async (req, res) => {
  try {
    await ensure();
    const b = req.body || {};
    const sets = [], vals = [req.user.id];
    if (b.category !== undefined) {
      const c = s(b.category, 40);
      const cur = await one("SELECT category FROM users WHERE id=$1", [req.user.id]);
      const opt = CATEGORIES.find((x) => x.name.toLowerCase() === c.toLowerCase());
      if (opt && opt.locked) return bad(res, 400, "COMING_SOON", opt.name + " is not ready yet.");
      if (!opt && !(cur && cur.category === c)) return bad(res, 400, "BAD_CATEGORY", "Choose a category from the list.");
      vals.push(opt ? opt.name : c); sets.push("category=$" + vals.length);
      vals.push(nowStr()); sets.push("category_last_changed_at=$" + vals.length);
    }
    if (b.bio !== undefined) { vals.push(s(b.bio, 300)); sets.push("bio=$" + vals.length); }
    if (b.birthDate !== undefined) {
      const d = s(b.birthDate, 10);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return bad(res, 400, "BAD_DATE", "Choose a valid date of birth.");
      const t = new Date(d + "T00:00:00Z").getTime();
      const age = (Date.now() - t) / (365.25 * DAY);
      if (isNaN(t) || age < 13 || age > 110) return bad(res, 400, "BAD_DATE", "Choose a valid date of birth (you must be 13 or older).");
      vals.push(d); sets.push("birth_date=$" + vals.length);
    }
    if (!sets.length) return bad(res, 400, "NOTHING", "Nothing to save.");
    await run("UPDATE users SET " + sets.join(", ") + ", updated_at=CURRENT_TIMESTAMP WHERE id=$1", vals);
    res.json({ success: true });
  } catch (e) { console.error("[ACCOUNT] info:", e.message); bad(res, 500, "FAILED", "Could not save."); }
});

/* ------------------------------ password ------------------------------ */
const pwFails = new Map();
router.post("/account/password", auth, async (req, res) => {
  try {
    const b = req.body || {};
    const oldP = String(b.oldPassword || ""), newP = String(b.newPassword || ""), conf = String(b.confirmPassword || "");
    const rec = pwFails.get(req.user.id) || { n: 0, at: 0 };
    if (Date.now() - rec.at > 15 * 60000) { rec.n = 0; }
    if (rec.n >= 5) return bad(res, 429, "TOO_MANY", "Too many wrong tries. Please wait 15 minutes.");
    if (!oldP) return bad(res, 400, "OLD_REQUIRED", "Type your old password first.");
    if (newP.length < 8) return bad(res, 400, "SHORT", "The new password must be at least 8 characters.");
    if (newP.length > 64) return bad(res, 400, "LONG", "The new password is too long (64 characters at most).");
    if (newP !== conf) return bad(res, 400, "MISMATCH", "The new password and the confirm password are not the same.");
    if (newP === oldP) return bad(res, 400, "SAME", "The new password cannot be the same as your old password.");
    const u = await one("SELECT password_hash FROM users WHERE id=$1", [req.user.id]);
    if (!u || !u.password_hash) return bad(res, 400, "NO_PASSWORD", "This account has no password.");
    const good = await bcrypt.compare(oldP, u.password_hash);
    if (!good) { rec.n++; rec.at = Date.now(); pwFails.set(req.user.id, rec); return bad(res, 400, "WRONG_OLD", "Your old password is not correct."); }
    const hash = await bcrypt.hash(newP, 12);
    await run("UPDATE users SET password_hash=$2, updated_at=CURRENT_TIMESTAMP WHERE id=$1", [req.user.id, hash]);
    pwFails.delete(req.user.id);
    res.json({ success: true, message: "Your password was changed." });
  } catch (e) { console.error("[ACCOUNT] password:", e.message); bad(res, 500, "FAILED", "Could not change the password."); }
});

/* ------------------------------ connected devices ------------------------------ */
async function userTokens(uid) { return rows("SELECT * FROM refresh_tokens WHERE user_id=$1", [uid]); }
function groupKey(t) { return t.device_id ? String(t.device_id) : "t:" + t.id; }

async function revokeTokens(uid, tokenRows) {
  for (const t of tokenRows) { if (!t.revoked_at) await run("UPDATE refresh_tokens SET revoked_at=CURRENT_TIMESTAMP WHERE id=$1 AND user_id=$2", [t.id, uid]); }
  const sids = [...new Set(tokenRows.map((t) => t.session_id).filter(Boolean).map(String))];
  for (const sid of sids) {
    await run("UPDATE sessions SET revoked_at=CURRENT_TIMESTAMP WHERE id=$1 AND user_id=$2", [sid, uid]);
    global.__revokedSessions.add(sid);
  }
}

router.get("/account/devices", auth, async (req, res) => {
  try {
    await ensure();
    const uid = req.user.id, sid = req.auth && req.auth.sessionId;
    const all = await userTokens(uid);
    const nowMs = Date.now();
    const live = all.filter((t) => !t.revoked_at && parseTs(t.expires_at) > nowMs);
    const mine = sid ? all.find((t) => String(t.session_id) === String(sid)) : null;
    const curKey = mine ? groupKey(mine) : null;
    const trusted = {};
    (await rows("SELECT * FROM trusted_devices WHERE user_id=$1", [uid])).forEach((r) => { trusted[String(r.device_id)] = r; });
    const groups = {};
    for (const t of live) {
      const k = groupKey(t);
      const created = parseTs(t.created_at);
      const g = groups[k] || (groups[k] = { id: k, tok: t, first: created, last: created });
      if (created > g.last) { g.last = created; g.tok = t; }
      if (created && (!g.first || created < g.first)) g.first = created;
    }
    const list = Object.keys(groups).map((k) => {
      const g = groups[k], t = g.tok, tr = t.device_id ? trusted[String(t.device_id)] : null;
      const last = Math.max(g.last || 0, tr ? num(tr.last_seen) : 0);
      return {
        id: k, name: t.device_name || t.device_type || "Unknown device", type: t.device_type || "", os: t.os_version || "",
        appVersion: t.app_version || "", ip: t.ip_address || "", location: (tr && tr.location) || "",
        lastSeenMs: last, firstSeenMs: (tr && num(tr.first_seen)) || g.first || 0,
        current: curKey === k, trusted: !!tr
      };
    });
    list.sort((a, b) => (b.current ? 1 : 0) - (a.current ? 1 : 0) || b.lastSeenMs - a.lastSeenMs);
    res.json({ success: true, devices: list, now: nowMs });
  } catch (e) { console.error("[ACCOUNT] devices:", e.message); bad(res, 500, "FAILED", "Could not load your devices."); }
});

router.post("/account/devices/logout", auth, async (req, res) => {
  try {
    const uid = req.user.id, id = s(req.body && req.body.id, 200);
    if (!id) return bad(res, 400, "BAD_INPUT", "Choose a device.");
    const sid = req.auth && req.auth.sessionId;
    const all = await userTokens(uid);
    const target = all.filter((t) => groupKey(t) === id);
    if (!target.length) return bad(res, 404, "NOT_FOUND", "That device is not connected any more.");
    const loggedOutCurrent = !!(sid && target.some((t) => String(t.session_id) === String(sid)));
    await revokeTokens(uid, target);
    if (!id.startsWith("t:")) await run("DELETE FROM trusted_devices WHERE user_id=$1 AND device_id=$2", [uid, id]).catch(() => {});
    res.json({ success: true, loggedOutCurrent });
  } catch (e) { console.error("[ACCOUNT] logout device:", e.message); bad(res, 500, "FAILED", "Could not log that device out."); }
});

router.post("/account/devices/logout-all", auth, async (req, res) => {
  try {
    const uid = req.user.id;
    await revokeTokens(uid, await userTokens(uid));
    await run("DELETE FROM trusted_devices WHERE user_id=$1", [uid]).catch(() => {});
    res.json({ success: true, loggedOutCurrent: true });
  } catch (e) { console.error("[ACCOUNT] logout all:", e.message); bad(res, 500, "FAILED", "Could not log the devices out."); }
});

/* ------------------------------ change email (two codes + authenticator when it is on) ------------------------------ */
function emailHtml(title, body, code) {
  return '<div style="font-family:Arial,sans-serif;max-width:420px;margin:auto"><h2 style="color:#1877F2">' + title + "</h2><p>" + body +
    '</p><p style="font-size:34px;letter-spacing:8px;font-weight:bold">' + code + "</p><p>It expires in 10 minutes. If this was not you, do not share the code and change your password.</p></div>";
}
router.post("/account/email/start", auth, async (req, res) => {
  try {
    await ensure();
    const uid = req.user.id;
    const newEmail = s(req.body && req.body.newEmail, 120).toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(newEmail)) return bad(res, 400, "BAD_EMAIL", "Type a valid email address.");
    const u = await one("SELECT email, first_name FROM users WHERE id=$1", [uid]);
    if (!u || !u.email) return bad(res, 400, "NO_EMAIL", "This account has no email address.");
    if (String(u.email).toLowerCase() === newEmail) return bad(res, 400, "SAME_EMAIL", "That is already your email.");
    if (await one("SELECT id FROM users WHERE lower(email)=$1 AND id<>$2", [newEmail, uid])) return bad(res, 409, "EMAIL_TAKEN", "That email is already used on another account.");
    const send = global.__sendBrevoEmail;
    if (typeof send !== "function") return bad(res, 503, "EMAIL_UNAVAILABLE", "Email is not available right now. Try again later.");
    const prev = await one("SELECT * FROM email_change_req WHERE user_id=$1", [uid]);
    const now = Date.now();
    let sends = 0, win = now;
    if (prev) {
      if (now - num(prev.sent_at) < 60000) return bad(res, 429, "WAIT", "Please wait a minute before asking for new codes.");
      if (now - num(prev.window_start) < 3600000) { sends = num(prev.sends); win = num(prev.window_start); }
      if (sends >= 5) return bad(res, 429, "TOO_MANY", "Too many codes asked. Try again in an hour.");
    }
    const oldCode = String(crypto.randomInt(0, 1000000)).padStart(6, "0");
    const newCode = String(crypto.randomInt(0, 1000000)).padStart(6, "0");
    const a = await send(u.email, "Connecto: confirm your email change", emailHtml("Confirm your email change", "Hi " + (u.first_name || "there") + ", someone asked to change the email of your Connecto account to <b>" + newEmail + "</b>. Your code:", oldCode));
    const b2r = await send(newEmail, "Connecto: confirm your new email", emailHtml("Confirm your new email", "Use this code to confirm that <b>" + newEmail + "</b> is your own email:", newCode));
    if (!a || !a.sent || !b2r || !b2r.sent) return bad(res, 502, "EMAIL_FAILED", "Could not send the codes. Check the new email and try again.");
    await run(
      `INSERT INTO email_change_req (user_id,new_email,old_hash,new_hash,expires_at,tries,sent_at,sends,window_start)
       VALUES ($1,$2,$3,$4,$5,0,$6,$7,$8)
       ON CONFLICT(user_id) DO UPDATE SET new_email=$2, old_hash=$3, new_hash=$4, expires_at=$5, tries=0, sent_at=$6, sends=$7, window_start=$8`,
      [uid, newEmail, sha(uid + ":old:" + oldCode), sha(uid + ":new:" + newCode), now + 600000, now, sends + 1, win]
    );
    res.json({ success: true, oldEmailMasked: maskEmail(u.email), newEmailMasked: maskEmail(newEmail), needsAuthenticator: await twofaOn(uid), expiresIn: 600 });
  } catch (e) { console.error("[ACCOUNT] email start:", e.message); bad(res, 500, "FAILED", "Could not start the email change."); }
});

router.post("/account/email/confirm", auth, async (req, res) => {
  try {
    const uid = req.user.id, b = req.body || {};
    const r = await one("SELECT * FROM email_change_req WHERE user_id=$1", [uid]);
    if (!r || num(r.expires_at) < Date.now()) return bad(res, 400, "EXPIRED", "The codes expired. Ask for new codes.");
    if (num(r.tries) >= 5) { await run("DELETE FROM email_change_req WHERE user_id=$1", [uid]); return bad(res, 429, "TOO_MANY", "Too many wrong tries. Ask for new codes."); }
    const oc = s(b.oldCode, 8), nc = s(b.newCode, 8);
    const okCodes = sha(uid + ":old:" + oc) === r.old_hash && sha(uid + ":new:" + nc) === r.new_hash;
    let okTotp = true;
    if (await twofaOn(uid)) {
      okTotp = false;
      try {
        const T = require("./twofa")._test, row = await T.getRow(uid);
        const v = await T.verifyForUser(uid, T.decrypt(row.secret_enc), s(b.authenticatorCode, 10), Number(row.last_step));
        okTotp = !!(v && v.ok);
      } catch (e) { okTotp = false; }
    }
    if (!okCodes || !okTotp) {
      await run("UPDATE email_change_req SET tries=tries+1 WHERE user_id=$1", [uid]);
      return bad(res, 400, okCodes ? "BAD_AUTH_CODE" : "BAD_CODE", okCodes ? "The authenticator code is not correct." : "One of the codes is not correct.");
    }
    const old = await one("SELECT email, first_name FROM users WHERE id=$1", [uid]);
    if (await one("SELECT id FROM users WHERE lower(email)=$1 AND id<>$2", [r.new_email, uid])) return bad(res, 409, "EMAIL_TAKEN", "That email is already used on another account.");
    await run("UPDATE users SET email=$2, email_verified=1, updated_at=CURRENT_TIMESTAMP WHERE id=$1", [uid, r.new_email]);
    await run("DELETE FROM email_change_req WHERE user_id=$1", [uid]);
    try { if (old && old.email && global.__sendBrevoEmail) await global.__sendBrevoEmail(old.email, "Your Connecto email was changed", "<p>The email of your Connecto account was changed to " + r.new_email + ". If this was not you, contact support at once.</p>"); } catch (e) { /* notice is best effort */ }
    res.json({ success: true, email: r.new_email });
  } catch (e) { console.error("[ACCOUNT] email confirm:", e.message); bad(res, 500, "FAILED", "Could not change the email."); }
});

/* ------------------------------ deactivate / reactivate ------------------------------ */
router.post("/account/deactivate", auth, async (req, res) => {
  try {
    await ensure();
    const uid = req.user.id;
    const u = await one("SELECT password_hash FROM users WHERE id=$1", [uid]);
    const pw = String((req.body && req.body.password) || "");
    if (!pw || !u || !(await bcrypt.compare(pw, u.password_hash || ""))) return bad(res, 400, "WRONG_PASSWORD", "Your password is not correct.");
    await run("UPDATE users SET account_status='deactivated', deactivated_at=$2, updated_at=CURRENT_TIMESTAMP WHERE id=$1", [uid, nowStr()]);
    await run("UPDATE posts SET status='deactivated', deact_hidden=1 WHERE author_id=$1 AND deleted_at IS NULL AND (status IS NULL OR status='published')", [uid]).catch((e) => console.error("[ACCOUNT] hide posts:", e.message));
    deact.add(String(uid));
    res.json({ success: true });
  } catch (e) { console.error("[ACCOUNT] deactivate:", e.message); bad(res, 500, "FAILED", "Could not deactivate the account."); }
});

router.post("/account/reactivate", async (req, res) => {
  try {
    await ensure();
    let uid = null;
    try { const h = req.headers.authorization || ""; if (h.startsWith("Bearer ")) uid = jwt.verify(h.slice(7), env.jwt.secret).sub; } catch (e) { uid = null; }
    if (!uid) return bad(res, 401, "AUTH_REQUIRED", "Please log in again.");
    const u = await one("SELECT account_status FROM users WHERE id=$1", [uid]);
    if (!u) return bad(res, 404, "NOT_FOUND", "Account not found.");
    if (u.account_status !== "deactivated") return res.json({ success: true, alreadyActive: u.account_status === "active" });
    await run("UPDATE users SET account_status='active', deactivated_at=NULL, updated_at=CURRENT_TIMESTAMP WHERE id=$1", [uid]);
    await run("UPDATE posts SET status='published', deact_hidden=0 WHERE author_id=$1 AND deact_hidden=1", [uid]).catch(() => {});
    deact.delete(String(uid));
    res.json({ success: true });
  } catch (e) { console.error("[ACCOUNT] reactivate:", e.message); bad(res, 500, "FAILED", "Could not activate the account."); }
});

/* ------------------------------ post statistics ------------------------------ */
let TCOL = null;
async function timeCol() {
  if (TCOL) return TCOL;
  try { await query("SELECT viewed_at FROM post_views LIMIT 1"); TCOL = "viewed_at"; } catch (e) { TCOL = "created_at"; }
  return TCOL;
}
async function mediaOf(row) {
  let url = null;
  if (row.media_key) { try { url = String(row.media_key).indexOf("http") === 0 ? row.media_key : (b2 ? await b2.signedDownload(row.media_key, 3600) : null); } catch (e) { url = null; } }
  return url;
}
const MEDIA_SQL =
  "(SELECT m.storage_key FROM media m WHERE m.post_id=p.id AND m.deleted_at IS NULL ORDER BY m.created_at ASC LIMIT 1) AS media_key, " +
  "(SELECT m.type FROM media m WHERE m.post_id=p.id AND m.deleted_at IS NULL ORDER BY m.created_at ASC LIMIT 1) AS media_type";

router.get("/account/posts", auth, async (req, res) => {
  try {
    const limit = Math.min(Math.max(num(req.query.limit, 20), 1), 50), offset = Math.max(num(req.query.offset, 0), 0);
    const r = await rows(
      "SELECT p.id, p.text, p.created_at, COALESCE(p.view_count,0) AS views, " +
      "(SELECT COUNT(*) FROM reactions x WHERE x.post_id=p.id) AS reactions, " +
      "(SELECT COUNT(*) FROM comments c WHERE c.post_id=p.id AND c.deleted_at IS NULL) AS comments, " + MEDIA_SQL +
      " FROM posts p WHERE p.author_id=$1 AND p.deleted_at IS NULL ORDER BY p.created_at DESC LIMIT $2 OFFSET $3", [req.user.id, limit, offset]);
    const posts = [];
    for (const x of r) {
      posts.push({ id: x.id, text: x.text || "", createdAt: x.created_at, views: num(x.views), reactions: num(x.reactions), comments: num(x.comments), mediaType: x.media_type || "", mediaUrl: await mediaOf(x) });
    }
    res.json({ success: true, posts, hasMore: r.length === limit });
  } catch (e) { console.error("[ACCOUNT] posts:", e.message); bad(res, 500, "FAILED", "Could not load your posts."); }
});

const HOURS = [1, 3, 6, 12, 24, 48, 72, 168];
const HLABEL = { 1: "1h", 3: "3h", 6: "6h", 12: "12h", 24: "1d", 48: "2d", 72: "3d", 168: "7d" };
function pct(n, d) { return d > 0 ? Math.round((n / d) * 1000) / 10 : 0; }
function countUpTo(times, limitMs) { let c = 0; for (const t of times) if (t <= limitMs) c++; return c; }

function summarize(t) {
  const out = [];
  if (t.typicalViews > 0) {
    const ratio = t.views / t.typicalViews;
    if (ratio >= 1.15) out.push("This post is doing " + (Math.round(ratio * 10) / 10) + "x better than your typical post.");
    else if (ratio <= 0.85) out.push("This post is getting fewer views than your typical post (" + (Math.round(ratio * 10) / 10) + "x).");
    else out.push("This post is performing about the same as your typical posts.");
  } else out.push("This is one of your first posts with data, so there is nothing to compare it with yet.");
  if (t.views > 0) {
    if (t.followerPct >= 70) out.push("Most of the people who watched (" + t.followerPct + "%) are your followers, so it mostly reached your existing audience.");
    else if (t.nonFollowerPct >= 40) out.push(t.nonFollowerPct + "% of the viewers are strangers who do not follow you yet, so new people are discovering you. Replying to comments can turn them into followers.");
    else out.push("Your audience is a mix: " + t.followerPct + "% followers and " + t.nonFollowerPct + "% people who do not follow you.");
    if (t.topCountry) out.push("Most viewers are in " + t.topCountry.name + " (" + t.topCountry.pct + "%).");
    if (t.topAge) out.push("The biggest age group is " + t.topAge.label + " (" + t.topAge.pct + "% of viewers).");
    const rate = pct(t.engagement, t.views);
    out.push("Engagement rate: " + rate + "% (" + t.engagement + " reactions, comments and shares from " + t.views + " views).");
  } else out.push("Nobody has watched it for 10 seconds yet. Check back later.");
  return out.join(" ");
}

router.get("/account/posts/:id/stats", auth, async (req, res) => {
  try {
    await ensure();
    const uid = req.user.id, id = req.params.id;
    const p = await one("SELECT p.id, p.text, p.created_at, p.audience, p.author_id, COALESCE(p.view_count,0) AS vc, " + MEDIA_SQL + " FROM posts p WHERE p.id=$1 AND p.deleted_at IS NULL", [id]);
    if (!p) return bad(res, 404, "NOT_FOUND", "Post not found.");
    if (String(p.author_id) !== String(uid)) return bad(res, 403, "NOT_YOURS", "You can only see statistics of your own posts.");
    const tc = await timeCol();
    const created = parseTs(p.created_at) || Date.now();

    const viewers = await rows("SELECT v.user_id, v." + tc + " AS t, u.country, u.gender, u.birth_date, (SELECT 1 FROM follows f WHERE f.follower_id=v.user_id AND f.following_id=$2 LIMIT 1) AS isf FROM post_views v LEFT JOIN users u ON u.id=v.user_id WHERE v.post_id=$1 ORDER BY v." + tc + " ASC LIMIT 20000", [id, uid]);
    const totalViewers = viewers.length;
    const views = Math.max(num(p.vc), totalViewers);

    const cMap = {}, ageGender = {}, buckets = ["13-17", "18-24", "25-34", "35-44", "45+", "Unknown"];
    buckets.forEach((b) => { ageGender[b] = { women: 0, men: 0, unknown: 0, total: 0 }; });
    let fol = 0;
    const times = [];
    for (const v of viewers) {
      const c = (v.country && String(v.country).trim()) || "Unknown";
      cMap[c] = (cMap[c] || 0) + 1;
      if (v.isf) fol++;
      times.push(parseTs(v.t));
      let b = "Unknown";
      const bd = parseTs(v.birth_date);
      if (bd) { const age = (Date.now() - bd) / (365.25 * DAY); b = age < 18 ? "13-17" : age < 25 ? "18-24" : age < 35 ? "25-34" : age < 45 ? "35-44" : "45+"; }
      const g = String(v.gender || "").toLowerCase();
      const k = g === "female" ? "women" : g === "male" ? "men" : "unknown";
      ageGender[b][k]++; ageGender[b].total++;
    }
    const cList = Object.keys(cMap).map((n) => ({ name: n, n: cMap[n] })).sort((a, b) => b.n - a.n);
    const topC = cList.slice(0, 3).map((x) => ({ name: x.name, pct: pct(x.n, totalViewers) }));
    const otherN = cList.slice(3).reduce((a, x) => a + x.n, 0);
    if (otherN > 0) topC.push({ name: "Other", pct: pct(otherN, totalViewers) });
    const ages = buckets.map((b) => ({ label: b, pct: pct(ageGender[b].total, totalViewers), women: pct(ageGender[b].women, totalViewers), men: pct(ageGender[b].men, totalViewers), unknown: pct(ageGender[b].unknown, totalViewers) })).filter((a) => a.pct > 0);
    const genderTot = { women: 0, men: 0, unknown: 0 };
    buckets.forEach((b) => { genderTot.women += ageGender[b].women; genderTot.men += ageGender[b].men; genderTot.unknown += ageGender[b].unknown; });

    const reactions = await rows("SELECT type, COUNT(*) AS n FROM reactions WHERE post_id=$1 GROUP BY type", [id]);
    const reactTotal = reactions.reduce((a, x) => a + num(x.n), 0);
    const comments = num((await one("SELECT COUNT(*) AS n FROM comments WHERE post_id=$1 AND deleted_at IS NULL", [id]) || {}).n);
    const shares = num((await one("SELECT COUNT(*) AS n FROM posts WHERE original_post_id=$1 AND deleted_at IS NULL", [id]) || {}).n);
    const follows = num((await one("SELECT COUNT(*) AS n FROM follows f WHERE f.following_id=$1 AND f.created_at >= $2 AND f.follower_id IN (SELECT user_id FROM post_views WHERE post_id=$3)", [uid, String(p.created_at), id]) || {}).n);
    const engagement = reactTotal + comments + shares;

    /* views over time: this post and the average of the 10 posts before it */
    const prior = await rows("SELECT id, created_at, COALESCE(view_count,0) AS vc FROM posts WHERE author_id=$1 AND id<>$2 AND deleted_at IS NULL AND created_at < $3 ORDER BY created_at DESC LIMIT 10", [uid, id, String(p.created_at)]);
    const priorTimes = {};
    if (prior.length) {
      const ph = prior.map((_, i) => "$" + (i + 1)).join(",");
      const pv = await rows("SELECT post_id, " + tc + " AS t FROM post_views WHERE post_id IN (" + ph + ") LIMIT 60000", prior.map((x) => x.id));
      for (const x of pv) (priorTimes[x.post_id] = priorTimes[x.post_id] || []).push(parseTs(x.t));
    }
    const ageH = (Date.now() - created) / 3600000;
    let cps = HOURS.filter((h) => h <= ageH);
    if (!cps.length) cps = [HOURS[0]];
    const labels = cps.map((h) => HLABEL[h]);
    const thisPost = cps.map((h) => countUpTo(times, created + h * 3600000));
    const typical = cps.map((h) => {
      let sum = 0, n = 0;
      for (const q of prior) {
        const qc = parseTs(q.created_at);
        if ((Date.now() - qc) / 3600000 < h) continue;
        sum += countUpTo(priorTimes[q.id] || [], qc + h * 3600000); n++;
      }
      return n ? Math.round((sum / n) * 10) / 10 : 0;
    });
    const priorViews = prior.map((q) => Math.max(num(q.vc), (priorTimes[q.id] || []).length));
    const typicalViews = priorViews.length ? Math.round((priorViews.reduce((a, x) => a + x, 0) / priorViews.length) * 10) / 10 : 0;

    const followerPct = pct(fol, totalViewers), nonFollowerPct = totalViewers ? Math.round((100 - followerPct) * 10) / 10 : 0;
    const topAge = ages.slice().sort((a, b) => b.pct - a.pct)[0];

    let monetized = false;
    try { const m = await one("SELECT active_method FROM monetization_choice WHERE user_id=$1", [uid]); monetized = !!(m && m.active_method); } catch (e) { monetized = false; }

    res.json({
      success: true,
      post: { id: p.id, text: p.text || "", createdAt: p.created_at, audience: p.audience || "everyone", mediaType: p.media_type || "", mediaUrl: await mediaOf(p) },
      totals: { views, viewers: totalViewers, engagement, reactions: reactTotal, comments, shares, follows },
      vsTypical: { typicalViews, ratio: typicalViews > 0 ? Math.round((views / typicalViews) * 100) / 100 : 0 },
      series: { labels, thisPost, typical },
      followerSplit: { followers: followerPct, nonFollowers: nonFollowerPct },
      sources: totalViewers ? [{ name: "Friend/follower feed", pct: followerPct }, { name: "Suggested to new people", pct: nonFollowerPct }] : [],
      countries: topC,
      ages,
      gender: { women: pct(genderTot.women, totalViewers), men: pct(genderTot.men, totalViewers), unknown: pct(genderTot.unknown, totalViewers) },
      reactionsByType: reactions.map((x) => ({ type: x.type, count: num(x.n) })),
      earnings: { enabled: monetized, amount: 0, currency: "USD", note: monetized ? "Earnings appear here when your content earns." : "Turn on content monetization to earn from your videos." },
      summary: summarize({ views, typicalViews, followerPct, nonFollowerPct, topCountry: topC[0] && topC[0].name !== "Other" ? topC[0] : null, topAge: topAge && topAge.pct > 0 ? topAge : null, engagement })
    });
  } catch (e) { console.error("[ACCOUNT] stats:", e.message); bad(res, 500, "FAILED", "Could not load the statistics."); }
});

module.exports = { router, hide, _test: { summarize, parseTs, strip, deact } };
