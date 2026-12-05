/* =====================================================================
 * Connecto Recovery + Sign-up wizard + Birthdays
 * File: src/routes/recovery.js     (mount: app.use("/api/v1", require("./src/routes/recovery").router))
 *
 *  - Find my account (email or username) -> which recovery methods exist
 *  - Recover / re-authenticate with: 2FA code, recovery code, or security question (NO email is sent)
 *  - Sign-up wizard endpoints (check-email, signup, resume status, complete)
 *  - Recovery method setup (recovery code generate/custom, security question)
 *  - Countries / states proxy
 *  - Birthdays: hourly job + "Wish happy birthday" button endpoint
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
let twofa = null;
try { twofa = require("./twofa")._test; } catch (e) { /* optional */ }
let hashSecret = (v) => crypto.createHash("sha256").update(v).digest("hex");
try { hashSecret = require("../utils/security").hashSecret; } catch (e) { /* keep fallback */ }

const router = express.Router();
const MIN = 60000;
const ts = (ms) => new Date(ms).toISOString().slice(0, 19).replace("T", " ");
function s(v, n) { return v == null ? "" : String(v).trim().slice(0, n || 200); }
async function rows(sql, p) { try { return (await query(sql, p || [])).rows || []; } catch (e) { return []; } }
async function one(sql, p) { return (await rows(sql, p))[0] || null; }
function ip(req) { return String(req.headers["x-forwarded-for"] || req.ip || "").split(",")[0].trim() || "ip"; }
function fail(res, code, error, message, extra) { return res.status(code).json(Object.assign({ success: false, error, message }, extra || {})); }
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

/* ------------------------------ tables ------------------------------ */
let ready = null;
function ensureTables() {
  if (ready) return ready;
  ready = (async () => {
    await run("CREATE TABLE IF NOT EXISTS user_recovery (user_id TEXT PRIMARY KEY, rc_lookup TEXT UNIQUE, sq_question TEXT, sq_answer_hash TEXT, updated_at INTEGER)");
    await run("CREATE TABLE IF NOT EXISTS recover_limits (k TEXT PRIMARY KEY, n INTEGER NOT NULL, start_ms INTEGER NOT NULL)");
    await run("CREATE TABLE IF NOT EXISTS birthday_sent (user_id TEXT NOT NULL, year INTEGER NOT NULL, PRIMARY KEY (user_id, year))");
    await run("CREATE TABLE IF NOT EXISTS birthday_wishes (wisher_id TEXT NOT NULL, user_id TEXT NOT NULL, year INTEGER NOT NULL, PRIMARY KEY (wisher_id, user_id, year))");
    const cols = [
      "birth_date TEXT", "gender TEXT", "country TEXT", "state TEXT", "typed_location TEXT",
      "geo_country TEXT", "geo_region TEXT", "geo_city TEXT", "geo_lat REAL", "geo_lng REAL",
      "account_type TEXT", "signup_step INTEGER DEFAULT 0", "signup_done INTEGER DEFAULT 1", "terms_accepted_at TEXT"
    ];
    for (const c of cols) { try { await run("ALTER TABLE users ADD COLUMN " + c); } catch (e) { /* exists */ } }
  })().catch((e) => { ready = null; throw e; });
  return ready;
}
router.use(async (req, res, next) => { try { await ensureTables(); } catch (e) { console.error("[RECOVERY] tables:", e.message); } next(); });

/* ------------------------------ rate limit ------------------------------ */
async function hit(key, max, windowMs) {
  const now = Date.now();
  const r = await one("SELECT n, start_ms FROM recover_limits WHERE k=$1", [key]);
  if (!r || now - Number(r.start_ms) > windowMs) {
    await run("INSERT INTO recover_limits (k,n,start_ms) VALUES ($1,1,$2) ON CONFLICT(k) DO UPDATE SET n=1, start_ms=$2", [key, now]);
    return true;
  }
  if (Number(r.n) >= max) return false;
  await run("UPDATE recover_limits SET n=n+1 WHERE k=$1", [key]);
  return true;
}
async function clearHits(key) { try { await run("DELETE FROM recover_limits WHERE k=$1", [key]); } catch (e) { /* ignore */ } }

/* ------------------------------ helpers ------------------------------ */
const TERM = "[ALNUM]";
function normCode(c) { return String(c || "").toUpperCase().replace(/[^A-Z0-9]/g, ""); }
function codeLookup(c) { return crypto.createHmac("sha256", String(env.jwt.secret)).update("rc:" + normCode(c)).digest("hex"); }
function normAnswer(a) { return String(a || "").toLowerCase().replace(/\s+/g, " ").trim(); }
function genCode() {
  const A = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
  let out = "";
  for (let i = 0; i < 12; i++) out += A[crypto.randomInt(A.length)];
  return "CONN-" + out.slice(0, 4) + "-" + out.slice(4, 8) + "-" + out.slice(8, 12);
}
function maskEmail(e) {
  const [a, b] = String(e || "").split("@");
  if (!b) return "";
  return a.slice(0, 2) + "***@" + b;
}
async function methodsFor(uid) {
  const r = (await one("SELECT rc_lookup, sq_question FROM user_recovery WHERE user_id=$1", [uid])) || {};
  let twofaOn = false;
  const t = await one("SELECT enabled FROM user_2fa WHERE user_id=$1", [uid]);
  if (t && Number(t.enabled) === 1) twofaOn = true;
  return { twofa: twofaOn, recovery: !!r.rc_lookup, question: !!r.sq_question };
}
function anyMethod(m) { return !!(m.twofa || m.recovery || m.question); }
function cleanUsername(v) { return String(v || "").toLowerCase().replace(/[^a-z0-9_]/g, "_").replace(/_+/g, "_").replace(/^_|_$/g, ""); }

async function createSession(userId, req, body) {
  body = body || {};
  const sessionId = uuidv4();
  await run("INSERT INTO sessions (id,user_id,device_type,device_model,os_version,app_version,ip_address) VALUES($1,$2,$3,$4,$5,$6,$7)",
    [sessionId, userId, body.deviceType || null, body.deviceName || body.deviceId || null, body.osVersion || null, body.appVersion || null, req.ip || null]);
  const refresh = crypto.randomBytes(48).toString("hex");
  const days = Number((env.jwt && env.jwt.refreshTokenExpiresDays) || 60);
  await run("INSERT INTO refresh_tokens (id,user_id,session_id,token_hash,device_id,device_name,device_type,os_version,app_version,ip_address,user_agent,expires_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)",
    [uuidv4(), userId, sessionId, hashSecret(refresh), body.deviceId || null, body.deviceName || null, body.deviceType || null,
      body.osVersion || null, body.appVersion || null, req.ip || null, (req.headers && req.headers["user-agent"]) || null,
      new Date(Date.now() + days * 86400000).toISOString()]);
  const accessToken = jwt.sign({ sub: userId, sessionId, type: "access" }, env.jwt.secret, { expiresIn: env.jwt.expiresIn });
  return { accessToken, refreshToken: refresh, sessionId };
}
async function trustDevice(userId, body) {
  if (!body || !body.deviceId) return;
  try {
    await run("INSERT INTO trusted_devices (user_id, device_id, device_name, trusted_at, last_seen) VALUES ($1,$2,$3,$4,$4) ON CONFLICT(user_id, device_id) DO UPDATE SET last_seen=$4",
      [userId, s(body.deviceId, 120), s(body.deviceName, 120), Date.now()]);
  } catch (e) { /* table shape differs: harmless */ }
}
async function userBrief(id) {
  return one("SELECT id, first_name, surname, email, username, profile_photo_media_id FROM users WHERE id=$1", [id]);
}
function accountCard(u) {
  return {
    id: u.id,
    name: [u.first_name, u.surname].filter(Boolean).join(" ") || u.username,
    username: u.username,
    photo: u.profile_photo_media_id || null,
    emailHint: maskEmail(u.email)
  };
}
function findToken(uid) { return jwt.sign({ typ: "find", uid }, env.jwt.secret, { expiresIn: "15m" }); }
function readFind(t) {
  try { const d = jwt.verify(String(t || ""), env.jwt.secret); return d && d.typ === "find" ? d.uid : null; } catch (e) { return null; }
}

/* ------------------------------ find my account ------------------------------ */
router.post("/auth/find-account", async (req, res) => {
  try {
    const q = s(req.body && req.body.query, 160).replace(/^@/, "");
    if (q.length < 3) return fail(res, 400, "BAD_INPUT", "Enter your email or username.");
    if (!(await hit("find:ip:" + ip(req), 25, 15 * MIN)) || !(await hit("find:q:" + q.toLowerCase(), 10, 15 * MIN))) {
      return fail(res, 429, "TOO_MANY", "Too many tries. Please wait a few minutes and try again.");
    }
    const u = await one("SELECT id, first_name, surname, email, username, profile_photo_media_id FROM users WHERE lower(email)=lower($1) OR lower(username)=lower($1) LIMIT 1", [q]);
    if (!u) return res.json({ success: true, found: false, message: "No account linked or found with this credential." });
    const m = await methodsFor(u.id);
    res.json({ success: true, found: true, account: accountCard(u), methods: m, hasMethods: anyMethod(m), findToken: findToken(u.id) });
  } catch (e) { console.error("[RECOVERY] find:", e.message); fail(res, 500, "SERVER", "Something went wrong on our side. Please try again."); }
});

router.post("/auth/recover/question", async (req, res) => {
  try {
    const uid = readFind(req.body && req.body.findToken);
    if (!uid) return fail(res, 401, "EXPIRED", "That took too long. Please search for your account again.");
    const r = await one("SELECT sq_question FROM user_recovery WHERE user_id=$1", [uid]);
    if (!r || !r.sq_question) return fail(res, 404, "NO_QUESTION", "This account has no security question.");
    res.json({ success: true, question: r.sq_question });
  } catch (e) { fail(res, 500, "SERVER", "Something went wrong. Please try again."); }
});

async function verifyMethod(uid, method, code, answer) {
  if (method === "twofa") {
    if (!twofa) return { ok: false, msg: "Authenticator codes are not available right now." };
    const row = await one("SELECT secret_enc, enabled, last_step FROM user_2fa WHERE user_id=$1", [uid]);
    if (!row || Number(row.enabled) !== 1) return { ok: false, msg: "This account does not use an authenticator app." };
    const step = twofa.checkTotp(twofa.decrypt(row.secret_enc), code, Number(row.last_step));
    if (!step) return { ok: false, msg: "That code is not right. Check your authenticator app and try again." };
    await run("UPDATE user_2fa SET last_step=$2 WHERE user_id=$1", [uid, step]);
    return { ok: true };
  }
  if (method === "recovery") {
    const r = await one("SELECT rc_lookup FROM user_recovery WHERE user_id=$1", [uid]);
    if (!r || !r.rc_lookup) return { ok: false, msg: "This account has no recovery code." };
    const a = Buffer.from(codeLookup(code)), b = Buffer.from(String(r.rc_lookup));
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return { ok: false, msg: "That recovery code is not right." };
    return { ok: true };
  }
  if (method === "question") {
    const r = await one("SELECT sq_answer_hash FROM user_recovery WHERE user_id=$1", [uid]);
    if (!r || !r.sq_answer_hash) return { ok: false, msg: "This account has no security question." };
    const good = await bcrypt.compare(normAnswer(answer), r.sq_answer_hash);
    if (!good) return { ok: false, msg: "That answer is not right." };
    return { ok: true };
  }
  return { ok: false, msg: "Choose a recovery method." };
}

async function recoverFlow(req, res, changePassword) {
  const b = req.body || {};
  const uid = readFind(b.findToken);
  if (!uid) return fail(res, 401, "EXPIRED", "That took too long. Please search for your account again.");
  const method = s(b.method, 20);
  if (changePassword) {
    const pw = String(b.newPassword || "");
    if (pw.length < 8) return fail(res, 400, "WEAK_PASSWORD", "Your new password must have at least 8 characters.");
    if (pw !== String(b.confirmPassword || "")) return fail(res, 400, "MISMATCH", "The two passwords do not match.");
  }
  const key = "verify:" + uid;
  if (!(await hit(key, 5, 15 * MIN)) || !(await hit("verify:ip:" + ip(req), 30, 15 * MIN))) {
    return fail(res, 429, "TOO_MANY", "Too many wrong tries. For your safety, please wait 15 minutes and try again.");
  }
  const v = await verifyMethod(uid, method, b.code, b.answer);
  if (!v.ok) return fail(res, 401, "WRONG_PROOF", v.msg);
  await clearHits(key);
  if (changePassword) {
    const hash = await bcrypt.hash(String(b.newPassword), 12);
    await run("UPDATE users SET password_hash=$2 WHERE id=$1", [uid, hash]);
    try {
      await run("INSERT INTO user_force_logout (user_id, after_ms) VALUES ($1,$2) ON CONFLICT(user_id) DO UPDATE SET after_ms=excluded.after_ms", [uid, Date.now() - 1500]);
    } catch (e) { /* table made by admin hub */ }
  }
  const session = await createSession(uid, req, b);
  await trustDevice(uid, b);
  const u = await userBrief(uid);
  res.json({ success: true, user: u ? { id: u.id, first_name: u.first_name, surname: u.surname, email: u.email, username: u.username } : { id: uid }, ...session });
}
router.post("/auth/recover", async (req, res) => { try { await recoverFlow(req, res, true); } catch (e) { console.error("[RECOVERY] recover:", e.message); fail(res, 500, "SERVER", "Something went wrong. Please try again."); } });
router.post("/auth/reauth", async (req, res) => { try { await recoverFlow(req, res, false); } catch (e) { console.error("[RECOVERY] reauth:", e.message); fail(res, 500, "SERVER", "Something went wrong. Please try again."); } });

/* ------------------------------ sign-up wizard ------------------------------ */
router.post("/auth/check-email", async (req, res) => {
  try {
    const email = s(req.body && req.body.email, 200).toLowerCase();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return res.json({ success: true, valid: false, available: false, message: "Enter a valid email address." });
    if (!(await hit("ce:ip:" + ip(req), 60, 15 * MIN))) return fail(res, 429, "TOO_MANY", "Please slow down and try again in a moment.");
    const u = await one("SELECT id FROM users WHERE lower(email)=$1 LIMIT 1", [email]);
    if (u) return res.json({ success: true, valid: true, available: false, message: "This email is already linked with an account. Log in, or tap Find my account." });
    res.json({ success: true, valid: true, available: true });
  } catch (e) { fail(res, 500, "SERVER", "Something went wrong. Please try again."); }
});

router.post("/auth/signup", async (req, res) => {
  try {
    const b = req.body || {};
    const first = s(b.name || b.firstName, 80), last = s(b.surname, 80);
    const email = s(b.email, 200).toLowerCase();
    const pw = String(b.password || "");
    if (!first || !last) return fail(res, 400, "BAD_INPUT", "Please enter your name and surname.");
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return fail(res, 400, "BAD_INPUT", "Enter a valid email address.");
    if (pw.length < 8) return fail(res, 400, "WEAK_PASSWORD", "Your password must have at least 8 characters.");
    const dob = s(b.birthDate, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dob)) return fail(res, 400, "BAD_INPUT", "Please choose your date of birth.");
    const age = (Date.now() - new Date(dob + "T00:00:00Z").getTime()) / (365.25 * 86400000);
    if (!(age >= 13)) return fail(res, 400, "TOO_YOUNG", "You must be at least 13 years old to join Connecto.");
    if (age > 120) return fail(res, 400, "BAD_INPUT", "Please check your date of birth.");
    const gender = ["male", "female"].includes(String(b.gender || "").toLowerCase()) ? String(b.gender).toLowerCase() : null;
    const types = ["creator", "verified_business", "musician", "explorer"];
    const acct = types.includes(String(b.accountType || "")) ? String(b.accountType) : "explorer";
    if (!(await hit("su:ip:" + ip(req), 20, 60 * MIN))) return fail(res, 429, "TOO_MANY", "Too many sign-ups from this connection. Please try again later.");
    const exists = await one("SELECT id FROM users WHERE lower(email)=$1 LIMIT 1", [email]);
    if (exists) return fail(res, 409, "EMAIL_ALREADY_EXISTS", "This email is already linked with an account. Log in, use Continue with Google, or tap Find my account.");
    const hash = await bcrypt.hash(pw, 12);
    const id = uuidv4();
    const base = (cleanUsername(first + "_" + last).slice(0, 30)) || "user";
    let username = base, n = 1;
    while (await one("SELECT id FROM users WHERE lower(username)=lower($1) LIMIT 1", [username])) username = base + "_" + (n++);
    await run("INSERT INTO users (id,first_name,surname,email,username,password_hash,account_status) VALUES ($1,$2,$3,$4,$5,$6,'active')", [id, first, last, email, username, hash]);
    await run("UPDATE users SET birth_date=$2, gender=$3, country=$4, state=$5, typed_location=$6, geo_country=$7, geo_region=$8, geo_city=$9, geo_lat=$10, geo_lng=$11, account_type=$12, signup_step=$13, signup_done=0 WHERE id=$1",
      [id, dob, gender, s(b.country, 100) || null, s(b.state, 100) || null, s(b.typedLocation, 160) || null,
        s(b.geoCountry, 100) || null, s(b.geoRegion, 100) || null, s(b.geoCity, 100) || null,
        Number.isFinite(Number(b.geoLat)) && b.geoLat !== "" && b.geoLat != null ? Number(b.geoLat) : null,
        Number.isFinite(Number(b.geoLng)) && b.geoLng !== "" && b.geoLng != null ? Number(b.geoLng) : null,
        acct, 1]);
    try { await run("INSERT INTO user_settings(user_id) VALUES($1) ON CONFLICT DO NOTHING", [id]); } catch (e) { /* optional */ }
    const session = await createSession(id, req, b);
    await trustDevice(id, b);
    res.status(201).json({ success: true, user: { id, first_name: first, surname: last, email, username }, ...session, nextStep: "recovery-setup" });
  } catch (e) { console.error("[RECOVERY] signup:", e.message); fail(res, 500, "SERVER", "We could not create your account. Please try again."); }
});

router.get("/me/signup/status", needAuth, async (req, res) => {
  try {
    const u = await one("SELECT signup_done, signup_step FROM users WHERE id=$1", [req.uid]);
    const m = await methodsFor(req.uid);
    res.json({ success: true, done: !u || u.signup_done == null || Number(u.signup_done) === 1, step: Number((u && u.signup_step) || 0), hasRecovery: anyMethod(m), methods: m });
  } catch (e) { fail(res, 500, "SERVER", "Something went wrong."); }
});
router.post("/me/signup/step", needAuth, async (req, res) => {
  try { await run("UPDATE users SET signup_step=$2 WHERE id=$1 AND COALESCE(signup_done,1)=0", [req.uid, Math.max(0, Math.min(20, Number(req.body && req.body.step) || 0))]); res.json({ success: true }); }
  catch (e) { fail(res, 500, "SERVER", "Something went wrong."); }
});
router.post("/me/signup/complete", needAuth, async (req, res) => {
  try {
    if (!(req.body && req.body.acceptTerms === true)) return fail(res, 400, "TERMS", "Please agree to the Terms and Privacy Policy to continue.");
    const m = await methodsFor(req.uid);
    if (!anyMethod(m)) return fail(res, 400, "NO_RECOVERY", "Set up at least one recovery method before you finish.");
    await run("UPDATE users SET signup_done=1, signup_step=0, terms_accepted_at=$2 WHERE id=$1", [req.uid, ts(Date.now())]);
    res.json({ success: true });
  } catch (e) { fail(res, 500, "SERVER", "Something went wrong."); }
});

/* ------------------------------ recovery setup (signed in) ------------------------------ */
router.get("/me/recovery", needAuth, async (req, res) => {
  try {
    const m = await methodsFor(req.uid);
    const r = await one("SELECT sq_question FROM user_recovery WHERE user_id=$1", [req.uid]);
    res.json({ success: true, methods: m, question: r && r.sq_question ? r.sq_question : null });
  } catch (e) { fail(res, 500, "SERVER", "Something went wrong."); }
});

async function saveCode(uid, code) {
  const lookup = codeLookup(code);
  const other = await one("SELECT user_id FROM user_recovery WHERE rc_lookup=$1", [lookup]);
  if (other && other.user_id !== uid) return false;
  await run("INSERT INTO user_recovery (user_id, rc_lookup, updated_at) VALUES ($1,$2,$3) ON CONFLICT(user_id) DO UPDATE SET rc_lookup=$2, updated_at=$3", [uid, lookup, Date.now()]);
  return true;
}
router.post("/me/recovery/generate", needAuth, async (req, res) => {
  try {
    for (let i = 0; i < 6; i++) {
      const code = genCode();
      if (await saveCode(req.uid, code)) return res.json({ success: true, code, note: "Save this code now. We cannot show it again." });
    }
    fail(res, 500, "SERVER", "Could not create a code. Please try again.");
  } catch (e) { fail(res, 500, "SERVER", "Something went wrong."); }
});
router.post("/me/recovery/code", needAuth, async (req, res) => {
  try {
    const raw = s(req.body && req.body.code, 60);
    const c = normCode(raw);
    if (c.length < 10 || c.length > 40) return fail(res, 400, "WEAK_CODE", "Your recovery code must have between 10 and 40 letters and numbers.");
    if (!/[A-Z]/.test(c) || !/[0-9]/.test(c)) return fail(res, 400, "WEAK_CODE", "Use both letters and numbers so your code is hard to guess.");
    if (!(await saveCode(req.uid, raw))) return fail(res, 409, "CODE_TAKEN", "This recovery code is already used by another account. Please choose a different one.");
    res.json({ success: true });
  } catch (e) { fail(res, 500, "SERVER", "Something went wrong."); }
});
router.post("/me/recovery/question", needAuth, async (req, res) => {
  try {
    const qn = s(req.body && req.body.question, 160), an = normAnswer(req.body && req.body.answer);
    if (qn.length < 6) return fail(res, 400, "BAD_INPUT", "Type a question only you can answer (at least 6 characters).");
    if (an.length < 2) return fail(res, 400, "BAD_INPUT", "Type the answer to your question.");
    const hash = await bcrypt.hash(an, 10);
    await run("INSERT INTO user_recovery (user_id, sq_question, sq_answer_hash, updated_at) VALUES ($1,$2,$3,$4) ON CONFLICT(user_id) DO UPDATE SET sq_question=$2, sq_answer_hash=$3, updated_at=$4", [req.uid, qn, hash, Date.now()]);
    res.json({ success: true });
  } catch (e) { fail(res, 500, "SERVER", "Something went wrong."); }
});

/* ------------------------------ countries / states ------------------------------ */
const FALLBACK = ["Afghanistan","Albania","Algeria","Angola","Argentina","Australia","Austria","Bangladesh","Belgium","Brazil","Cameroon","Canada","Chile","China","Colombia","Congo","Cote d'Ivoire","Denmark","Egypt","Ethiopia","Finland","France","Germany","Ghana","Greece","India","Indonesia","Ireland","Israel","Italy","Japan","Kenya","Malaysia","Mexico","Morocco","Netherlands","New Zealand","Nigeria","Norway","Pakistan","Peru","Philippines","Poland","Portugal","Rwanda","Saudi Arabia","Senegal","South Africa","South Korea","Spain","Sweden","Switzerland","Tanzania","Thailand","Turkey","Uganda","Ukraine","United Arab Emirates","United Kingdom","United States","Vietnam","Zambia","Zimbabwe"];
const cache = {};
async function getJson(url, opts, timeout) {
  if (typeof fetch !== "function") throw new Error("no fetch");
  const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), timeout || 8000);
  try { const r = await fetch(url, Object.assign({ signal: ctl.signal }, opts || {})); if (!r.ok) throw new Error("HTTP " + r.status); return await r.json(); } finally { clearTimeout(t); }
}
router.get("/meta/countries", async (req, res) => {
  try {
    if (cache.countries && Date.now() - cache.countries.at < 7 * 86400000) return res.json({ success: true, countries: cache.countries.v });
    let list = null;
    try {
      const j = await getJson("https://restcountries.com/v3.1/all?fields=name,cca2,idd");
      list = j.map((c) => ({ name: c.name && c.name.common, code: c.cca2, dial: c.idd && c.idd.root ? c.idd.root + ((c.idd.suffixes || [])[0] || "") : "" })).filter((c) => c.name).sort((a, b) => a.name.localeCompare(b.name));
    } catch (e) { /* use fallback */ }
    if (!list || list.length < 50) { list = FALLBACK.map((n) => ({ name: n, code: "", dial: "" })); res.set("X-Fallback", "1"); }
    else cache.countries = { at: Date.now(), v: list };
    res.json({ success: true, countries: list });
  } catch (e) { res.json({ success: true, countries: FALLBACK.map((n) => ({ name: n, code: "", dial: "" })) }); }
});
router.get("/meta/states", async (req, res) => {
  const country = s(req.query && req.query.country, 100);
  if (!country) return res.json({ success: true, states: [] });
  const k = country.toLowerCase();
  try {
    if (cache["st:" + k] && Date.now() - cache["st:" + k].at < 7 * 86400000) return res.json({ success: true, states: cache["st:" + k].v });
    let list = [];
    try {
      const j = await getJson("https://countriesnow.space/api/v0.1/countries/states", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ country }) });
      list = ((j && j.data && j.data.states) || []).map((x) => String(x.name || "").replace(/\s+(State|Province|Region)$/i, "")).filter(Boolean).sort();
      if (list.length) cache["st:" + k] = { at: Date.now(), v: list };
    } catch (e) { /* none */ }
    res.json({ success: true, states: list });
  } catch (e) { res.json({ success: true, states: [] }); }
});

/* ------------------------------ birthdays ------------------------------ */
async function notifyUser(userId, type, title, body, data, actorId) {
  if (!notifySvc) return false;
  try { await notifySvc.notify({ userId, actorId: actorId || null, type, title, body, targetType: "user", targetId: data && data.user_id ? String(data.user_id) : null, data: data || {} }); return true; } catch (e) { return false; }
}
function mmdd(d) { return String(d.getUTCMonth() + 1).padStart(2, "0") + "-" + String(d.getUTCDate()).padStart(2, "0"); }
async function runBirthdays() {
  const now = new Date(), year = now.getUTCFullYear();
  const people = await rows("SELECT id, first_name, surname FROM users WHERE birth_date IS NOT NULL AND substr(birth_date,6,5)=$1 LIMIT 500", [mmdd(now)]);
  let sent = 0;
  for (const p of people) {
    if (await one("SELECT 1 AS x FROM birthday_sent WHERE user_id=$1 AND year=$2", [p.id, year])) continue;
    await run("INSERT INTO birthday_sent (user_id, year) VALUES ($1,$2) ON CONFLICT DO NOTHING", [p.id, year]);
    const name = p.first_name || "friend";
    await notifyUser(p.id, "BIRTHDAY", "Happy birthday! 🎂", "Happy birthday, " + name + "! The whole Connecto family is celebrating you today. 🎉", { user_id: String(p.id), action: "self" });
    const fol = await rows("SELECT follower_id AS id FROM follows WHERE following_id=$1 LIMIT 200", [p.id]);
    const fing = await rows("SELECT following_id AS id FROM follows WHERE follower_id=$1 LIMIT 200", [p.id]);
    const seen = {};
    for (const f of fol.concat(fing)) {
      if (!f.id || f.id === p.id || seen[f.id]) continue; seen[f.id] = 1;
      await notifyUser(f.id, "BIRTHDAY", "It's " + name + "'s birthday 🎂", "Today is " + name + "'s birthday. Send a warm wish!", { user_id: String(p.id), name: name, action: "wish", button: "Wish " + name + " happy birthday" }, p.id);
    }
    sent++;
  }
  return sent;
}
router.post("/birthday/wish", needAuth, async (req, res) => {
  try {
    const target = s(req.body && (req.body.userId || req.body.user_id), 80);
    const t = await one("SELECT id, first_name, birth_date FROM users WHERE id=$1", [target]);
    const me = await one("SELECT first_name, surname FROM users WHERE id=$1", [req.uid]);
    if (!t || !me) return fail(res, 404, "NOT_FOUND", "We could not find that person.");
    if (!t.birth_date || String(t.birth_date).slice(5, 10) !== mmdd(new Date())) return fail(res, 400, "NOT_TODAY", "It is not their birthday today.");
    const year = new Date().getUTCFullYear();
    if (await one("SELECT 1 AS x FROM birthday_wishes WHERE wisher_id=$1 AND user_id=$2 AND year=$3", [req.uid, t.id, year])) return res.json({ success: true, already: true });
    await run("INSERT INTO birthday_wishes (wisher_id, user_id, year) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING", [req.uid, t.id, year]);
    const who = [me.first_name, me.surname].filter(Boolean).join(" ") || "Someone";
    await notifyUser(t.id, "BIRTHDAY_WISH", "🎉 A birthday wish for you", who + " wished you a happy birthday!", { user_id: String(req.uid), action: "profile" }, req.uid);
    res.json({ success: true });
  } catch (e) { fail(res, 500, "SERVER", "Something went wrong."); }
});
if (!process.env.CONNECTO_DISABLE_CRON) {
  const tick = () => ensureTables().then(runBirthdays).catch((e) => console.error("[BIRTHDAY]", e.message));
  const a = setTimeout(tick, 60 * 1000); const b = setInterval(tick, 60 * MIN);
  if (a.unref) a.unref(); if (b.unref) b.unref();
}

module.exports = { router, ensureTables, runBirthdays, _test: { normCode, normAnswer, codeLookup, genCode, maskEmail, methodsFor } };
