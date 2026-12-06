/* =====================================================================
 * Connecto — Two-Factor Authentication (TOTP, RFC 6238)
 * File: src/routes/twofa.js
 *
 * Works with Google Authenticator and any other TOTP app.
 * No extra npm packages: uses Node's built-in crypto only.
 *
 * Exports:
 *   router  -> mount with app.use("/api/v1", router)
 *   gate    -> mount BEFORE the login routes: app.use("/api/v1", gate)
 *
 * Endpoints
 *   GET  /api/v1/2fa/status              (auth)  -> { enabled }
 *   POST /api/v1/2fa/setup               (auth)  -> { secret, otpauthUri, ... }
 *   POST /api/v1/2fa/enable   {code}     (auth)  -> turns 2FA on
 *   POST /api/v1/2fa/disable  {code}     (auth)  -> turns 2FA off (code required)
 *   POST /api/v1/auth/2fa/verify {challengeId, code}  (public) -> finishes login
 *
 * Login interception (gate):
 *   If a login / google / reset response would hand out tokens to a user who
 *   has 2FA enabled, the tokens are withheld and the client gets HTTP 428
 *   { twofaRequired:true, challengeId }.  Tokens are released only by
 *   /auth/2fa/verify after a valid authenticator code.
 *
 * Rate limit: 2 wrong codes -> 60 second cooldown for that account.
 * While cooling down, the same account cannot log in (HTTP 429, retryAfter).
 * ===================================================================== */

const express = require("express");
const crypto = require("crypto");
const jwt = require("jsonwebtoken");
const { v4: uuidv4 } = require("uuid");

const env = require("../config/env");
const { query, run } = require("../db");
const auth = require("../middleware/auth");

const ISSUER = "Connecto";
const STEP_SECONDS = 30;
const DIGITS = 6;
const WINDOW = 1;                 // accept previous / current / next 30s code
const MAX_FAILS = 2;              // wrong codes allowed per window
const FAIL_WINDOW_MS = 60 * 1000; // "every minute"
const COOLDOWN_MS = 60 * 1000;    // lock length after MAX_FAILS
const CHALLENGE_TTL_MS = 5 * 60 * 1000;

/* ------------------------------ crypto helpers ------------------------------ */

const ENC_KEY = crypto
  .createHash("sha256")
  .update("connecto-2fa:" + (process.env.TWOFA_ENC_KEY || env.jwt.secret))
  .digest();

function encrypt(plain) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv("aes-256-gcm", ENC_KEY, iv);
  const enc = Buffer.concat([c.update(String(plain), "utf8"), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), enc]).toString("base64");
}

function decrypt(blob) {
  const raw = Buffer.from(String(blob), "base64");
  const iv = raw.subarray(0, 12);
  const tag = raw.subarray(12, 28);
  const data = raw.subarray(28);
  const d = crypto.createDecipheriv("aes-256-gcm", ENC_KEY, iv);
  d.setAuthTag(tag);
  return Buffer.concat([d.update(data), d.final()]).toString("utf8");
}

const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

function base32Encode(buf) {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += B32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

function base32Decode(str) {
  const clean = String(str).replace(/[\s=-]/g, "").toUpperCase();
  let bits = 0;
  let value = 0;
  const bytes = [];
  for (const ch of clean) {
    const idx = B32.indexOf(ch);
    if (idx < 0) throw new Error("bad base32");
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}

function hotp(keyBuf, counter) {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const h = crypto.createHmac("sha1", keyBuf).update(msg).digest();
  const off = h[h.length - 1] & 15;
  const bin =
    ((h[off] & 0x7f) << 24) |
    (h[off + 1] << 16) |
    (h[off + 2] << 8) |
    h[off + 3];
  return String(bin % 10 ** DIGITS).padStart(DIGITS, "0");
}

function totpAt(secretB32, timeMs) {
  return hotp(base32Decode(secretB32), Math.floor(timeMs / 1000 / STEP_SECONDS));
}

/**
 * Returns the matched time-step (number) or null.
 * lastStep blocks replay of an already-used code.
 */
function checkTotp(secretB32, code, lastStep, nowMs) {
  const clean = String(code || "").replace(/\s+/g, "");
  if (!/^\d{6}$/.test(clean)) return null;
  const key = base32Decode(secretB32);
  const nowStep = Math.floor((nowMs || Date.now()) / 1000 / STEP_SECONDS);
  const given = Buffer.from(clean);
  for (let d = -WINDOW; d <= WINDOW; d++) {
    const step = nowStep + d;
    if (step <= (lastStep || 0)) continue;
    const expected = Buffer.from(hotp(key, step));
    if (crypto.timingSafeEqual(given, expected)) return step;
  }
  return null;
}

function groupKey(b32) {
  return b32.match(/.{1,4}/g).join(" ");
}

/* ------------------------------ database ------------------------------ */

let tablesReady = null;
function ensureTables() {
  if (!tablesReady) {
    tablesReady = (async () => {
      await run(
        `CREATE TABLE IF NOT EXISTS user_2fa (
           user_id TEXT PRIMARY KEY,
           secret_enc TEXT NOT NULL,
           enabled INTEGER NOT NULL DEFAULT 0,
           last_step INTEGER NOT NULL DEFAULT 0,
           created_at INTEGER,
           enabled_at INTEGER
         )`
      );
      await run(
        `CREATE TABLE IF NOT EXISTS twofa_limits (
           user_id TEXT PRIMARY KEY,
           fails INTEGER NOT NULL DEFAULT 0,
           window_start INTEGER NOT NULL DEFAULT 0,
           locked_until INTEGER NOT NULL DEFAULT 0
         )`
      );
      await run(
        `CREATE TABLE IF NOT EXISTS twofa_challenges (
           id TEXT PRIMARY KEY,
           user_id TEXT NOT NULL,
           payload_enc TEXT NOT NULL,
           expires_at INTEGER NOT NULL
         )`
      );
      console.log("[2FA] tables ready");
    })().catch((e) => {
      tablesReady = null; // retry on next request
      throw e;
    });
  }
  return tablesReady;
}
ensureTables().catch((e) => console.error("[2FA] table init failed:", e.message));

async function getRow(userId) {
  const r = await query(
    "SELECT user_id, secret_enc, enabled, last_step FROM user_2fa WHERE user_id=$1 LIMIT 1",
    [userId]
  );
  return r.rows[0] || null;
}

async function logEvent(userId, type, req) {
  try {
    await query(
      "INSERT INTO security_events (user_id,event_type,ip_address,metadata) VALUES ($1,$2,$3,$4)",
      [userId, type, req && req.ip ? req.ip : null, "{}"]
    );
  } catch (e) {
    /* audit log is best-effort */
  }
}

/* ------------------------------ rate limiting ------------------------------ */

// one verification at a time per account (stops parallel guessing)
const userChains = new Map();
function withUserLock(userId, fn) {
  const prev = userChains.get(userId) || Promise.resolve();
  const next = prev.then(fn, fn);
  const tail = next.catch(() => {});
  userChains.set(userId, tail);
  tail.then(() => {
    if (userChains.get(userId) === tail) userChains.delete(userId);
  });
  return next;
}

async function getLock(userId) {
  const r = await query(
    "SELECT fails, window_start, locked_until FROM twofa_limits WHERE user_id=$1 LIMIT 1",
    [userId]
  );
  const row = r.rows[0];
  const now = Date.now();
  if (row && Number(row.locked_until) > now) {
    return { locked: true, retryAfter: Math.ceil((Number(row.locked_until) - now) / 1000) };
  }
  return { locked: false, retryAfter: 0 };
}

/** Records one wrong code. Returns { locked, retryAfter, attemptsLeft }. */
async function recordFail(userId) {
  const now = Date.now();
  const r = await query(
    "SELECT fails, window_start FROM twofa_limits WHERE user_id=$1 LIMIT 1",
    [userId]
  );
  let fails = 0;
  let windowStart = now;
  if (r.rows[0] && now - Number(r.rows[0].window_start) <= FAIL_WINDOW_MS) {
    fails = Number(r.rows[0].fails);
    windowStart = Number(r.rows[0].window_start);
  }
  fails += 1;
  if (fails >= MAX_FAILS) {
    await run(
      `INSERT INTO twofa_limits (user_id,fails,window_start,locked_until)
       VALUES ($1,0,0,$2)
       ON CONFLICT(user_id) DO UPDATE SET fails=0, window_start=0, locked_until=$2`,
      [userId, now + COOLDOWN_MS]
    );
    return { locked: true, retryAfter: Math.ceil(COOLDOWN_MS / 1000), attemptsLeft: 0 };
  }
  await run(
    `INSERT INTO twofa_limits (user_id,fails,window_start,locked_until)
     VALUES ($1,$2,$3,0)
     ON CONFLICT(user_id) DO UPDATE SET fails=$2, window_start=$3, locked_until=0`,
    [userId, fails, windowStart]
  );
  return { locked: false, retryAfter: 0, attemptsLeft: MAX_FAILS - fails };
}

async function clearFails(userId) {
  await run("DELETE FROM twofa_limits WHERE user_id=$1", [userId]);
}

function sendCooldown(res, retryAfter) {
  res.set("Retry-After", String(retryAfter));
  return res.status(429).json({
    success: false,
    error: "TWOFA_COOLDOWN",
    twofaLocked: true,
    retryAfter,
    message: "Too many wrong codes. Try again in " + retryAfter + " seconds."
  });
}

/**
 * Shared "check a code for this user" used by enable, disable and login.
 * Returns { ok:true, step } or { ok:false, response:{status, body} }.
 */
async function verifyForUser(userId, secretB32, code, lastStep) {
  const lock = await getLock(userId);
  if (lock.locked) {
    return { ok: false, status: 429, body: cooldownBody(lock.retryAfter) };
  }
  const step = checkTotp(secretB32, code, lastStep);
  if (step) {
    await clearFails(userId);
    return { ok: true, step };
  }
  const f = await recordFail(userId);
  if (f.locked) {
    return { ok: false, status: 429, body: cooldownBody(f.retryAfter), challengeDead: true };
  }
  return {
    ok: false,
    status: 401,
    body: {
      success: false,
      error: "INVALID_CODE",
      attemptsLeft: f.attemptsLeft,
      message: "That code is not correct."
    }
  };
}

function cooldownBody(retryAfter) {
  return {
    success: false,
    error: "TWOFA_COOLDOWN",
    twofaLocked: true,
    retryAfter,
    message: "Too many wrong codes. Try again in " + retryAfter + " seconds."
  };
}

/* ------------------------------ login gate ------------------------------ */

function gate(req, res, next) {
  // mounted at /api/v1, so req.path is relative to it
  if (req.method !== "POST") return next();
  if (!req.path.startsWith("/auth/")) return next();
  if (req.path.startsWith("/auth/2fa/")) return next();
  if (req.path === "/auth/refresh" || req.path === "/auth/logout") return next();

  const orig = res.json.bind(res);
  res.json = function (body) {
    try {
      if (
        req._twofaPass ||
        !body ||
        typeof body !== "object" ||
        typeof body.accessToken !== "string" ||
        res.statusCode >= 400
      ) {
        return orig(body);
      }

      let userId = null;
      try {
        const decoded = jwt.decode(body.accessToken);
        userId = decoded && decoded.sub;
      } catch (e) {}
      if (!userId) return orig(body);

      (async () => {
        await ensureTables();
        const row = await getRow(userId);
        if (!row || Number(row.enabled) !== 1) return orig(body); // no 2FA -> normal login

        const lock = await getLock(userId);
        if (lock.locked) {
          res.set("Retry-After", String(lock.retryAfter));
          res.status(429);
          return orig(cooldownBody(lock.retryAfter));
        }

        const challengeId = uuidv4();
        await run("DELETE FROM twofa_challenges WHERE user_id=$1 OR expires_at<$2", [userId, Date.now()]);
        await run(
          "INSERT INTO twofa_challenges (id,user_id,payload_enc,expires_at) VALUES ($1,$2,$3,$4)",
          [challengeId, userId, encrypt(JSON.stringify(body)), Date.now() + CHALLENGE_TTL_MS]
        );
        res.status(428);
        return orig({
          success: false,
          twofaRequired: true,
          challengeId,
          expiresIn: Math.floor(CHALLENGE_TTL_MS / 1000),
          message: "Enter the 6-digit code from your authenticator app."
        });
      })().catch((e) => {
        // fail CLOSED: never hand out tokens if the 2FA check itself failed
        console.error("[2FA] gate error:", e.message);
        res.status(503);
        orig({ success: false, error: "TWOFA_CHECK_FAILED", message: "Please try again." });
      });
      return res;
    } catch (e) {
      console.error("[2FA] gate crash:", e.message);
      res.status(503);
      return orig({ success: false, error: "TWOFA_CHECK_FAILED" });
    }
  };
  next();
}

/* ------------------------------ routes ------------------------------ */

const router = express.Router();

router.get("/2fa/status", auth, async (req, res) => {
  try {
    await ensureTables();
    const row = await getRow(req.user.id);
    res.json({ success: true, enabled: !!(row && Number(row.enabled) === 1) });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

router.post("/2fa/setup", auth, async (req, res) => {
  try {
    await ensureTables();
    const existing = await getRow(req.user.id);
    if (existing && Number(existing.enabled) === 1) {
      return res.status(409).json({ success: false, error: "ALREADY_ENABLED" });
    }
    /* Re-use the secret the user already put in their authenticator app, so turning 2FA off and on
       again does NOT add another entry. A new secret is only made on purpose (fresh=true) or the first time. */
    let secret, reused = false;
    if (existing && existing.secret_enc && !(req.body && req.body.fresh)) {
      try { secret = decrypt(existing.secret_enc); reused = true; } catch (e) { secret = null; }
    }
    if (!secret) {
      secret = base32Encode(crypto.randomBytes(20)); // 160-bit
      await run(
        `INSERT INTO user_2fa (user_id,secret_enc,enabled,last_step,created_at)
         VALUES ($1,$2,0,0,$3)
         ON CONFLICT(user_id) DO UPDATE SET secret_enc=$2, enabled=0, last_step=0, created_at=$3`,
        [req.user.id, encrypt(secret), Date.now()]
      );
    }
    const account = req.user.email || req.user.username || req.user.id;
    const uri =
      "otpauth://totp/" +
      encodeURIComponent(ISSUER + ":" + account) +
      "?secret=" + secret +
      "&issuer=" + encodeURIComponent(ISSUER) +
      "&algorithm=SHA1&digits=" + DIGITS + "&period=" + STEP_SECONDS;
    res.json({
      success: true,
      secret,
      secretFormatted: groupKey(secret),
      otpauthUri: uri,
      reused,
      issuer: ISSUER,
      account,
      digits: DIGITS,
      period: STEP_SECONDS,
      type: "Time based"
    });
  } catch (e) {
    console.error("[2FA] setup:", e.message);
    res.status(500).json({ success: false, error: "SETUP_FAILED" });
  }
});

router.post("/2fa/enable", auth, async (req, res) => {
  try {
    await ensureTables();
    const userId = req.user.id;
    const out = await withUserLock(userId, async () => {
      const row = await getRow(userId);
      if (!row) return { status: 400, body: { success: false, error: "RUN_SETUP_FIRST" } };
      if (Number(row.enabled) === 1) return { status: 409, body: { success: false, error: "ALREADY_ENABLED" } };
      const v = await verifyForUser(userId, decrypt(row.secret_enc), req.body && req.body.code, 0);
      if (!v.ok) return { status: v.status, body: v.body };
      await run("UPDATE user_2fa SET enabled=1, last_step=$2, enabled_at=$3 WHERE user_id=$1", [
        userId, v.step, Date.now()
      ]);
      await logEvent(userId, "TWOFA_ENABLED", req);
      return { status: 200, body: { success: true, enabled: true } };
    });
    if (out.body.retryAfter) res.set("Retry-After", String(out.body.retryAfter));
    res.status(out.status).json(out.body);
  } catch (e) {
    console.error("[2FA] enable:", e.message);
    res.status(500).json({ success: false, error: "ENABLE_FAILED" });
  }
});

router.post("/2fa/disable", auth, async (req, res) => {
  try {
    await ensureTables();
    const userId = req.user.id;
    const out = await withUserLock(userId, async () => {
      const row = await getRow(userId);
      if (!row || Number(row.enabled) !== 1) {
        return { status: 400, body: { success: false, error: "NOT_ENABLED" } };
      }
      /* proof = the person already passed one of their security steps (authenticator, recovery code or question) */
      let proofOk = false;
      try { proofOk = !!(req.body && req.body.proof && require("./batch2").consumeProof(userId, req.body.proof)); } catch (e) { proofOk = false; }
      if (!proofOk) {
        const v = await verifyForUser(userId, decrypt(row.secret_enc), req.body && req.body.code, Number(row.last_step));
        if (!v.ok) return { status: v.status, body: v.body };
      }
      /* keep the secret: turning it back on later reuses the same authenticator entry */
      await run("UPDATE user_2fa SET enabled=0 WHERE user_id=$1", [userId]);
      await run("UPDATE users SET two_factor_enabled=0 WHERE id=$1", [userId]).catch(() => {});
      await run("DELETE FROM twofa_challenges WHERE user_id=$1", [userId]);
      await logEvent(userId, "TWOFA_DISABLED", req);
      return { status: 200, body: { success: true, enabled: false } };
    });
    if (out.body.retryAfter) res.set("Retry-After", String(out.body.retryAfter));
    res.status(out.status).json(out.body);
  } catch (e) {
    console.error("[2FA] disable:", e.message);
    res.status(500).json({ success: false, error: "DISABLE_FAILED" });
  }
});

router.post("/auth/2fa/verify", async (req, res) => {
  try {
    await ensureTables();
    const challengeId = String((req.body && req.body.challengeId) || "");
    const code = req.body && req.body.code;
    if (!challengeId) return res.status(400).json({ success: false, error: "CHALLENGE_REQUIRED" });

    const c = await query(
      "SELECT id, user_id, payload_enc, expires_at FROM twofa_challenges WHERE id=$1 LIMIT 1",
      [challengeId]
    );
    const ch = c.rows[0];
    if (!ch || Number(ch.expires_at) < Date.now()) {
      if (ch) await run("DELETE FROM twofa_challenges WHERE id=$1", [challengeId]);
      return res.status(401).json({
        success: false,
        error: "CHALLENGE_EXPIRED",
        message: "Login expired. Please log in again."
      });
    }
    const userId = ch.user_id;

    const out = await withUserLock(userId, async () => {
      const row = await getRow(userId);
      if (!row || Number(row.enabled) !== 1) {
        // 2FA was turned off meanwhile: release the login
        await run("DELETE FROM twofa_challenges WHERE id=$1", [challengeId]);
        return { status: 200, body: JSON.parse(decrypt(ch.payload_enc)), pass: true };
      }
      const v = await verifyForUser(userId, decrypt(row.secret_enc), code, Number(row.last_step));
      if (!v.ok) {
        if (v.challengeDead) await run("DELETE FROM twofa_challenges WHERE id=$1", [challengeId]);
        return { status: v.status, body: v.body };
      }
      await run("UPDATE user_2fa SET last_step=$2 WHERE user_id=$1", [userId, v.step]);
      await run("DELETE FROM twofa_challenges WHERE id=$1", [challengeId]);
      await logEvent(userId, "TWOFA_LOGIN_OK", req);
      return { status: 200, body: JSON.parse(decrypt(ch.payload_enc)), pass: true };
    });

    if (out.body && out.body.retryAfter) res.set("Retry-After", String(out.body.retryAfter));
    if (out.pass) req._twofaPass = true;
    res.status(out.status).json(out.body);
  } catch (e) {
    console.error("[2FA] verify:", e.message);
    res.status(500).json({ success: false, error: "VERIFY_FAILED" });
  }
});

module.exports = { router, gate, _test: { getRow, verifyForUser, withUserLock, totpAt, checkTotp, base32Encode, base32Decode, encrypt, decrypt } };
