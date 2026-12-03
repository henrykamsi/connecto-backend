/* =====================================================================
 * Connecto - New-device approval ("It was me" / "It wasn't me")
 * File: src/routes/devicetrust.js
 *
 *   app.use("/api/v1", gate)      mount AFTER the 2FA gate (so it is outermost)
 *   app.use("/api/v1", router)
 *
 * Decision logic when a login would hand out tokens:
 *   1. Device already trusted and used in the last 5 days -> normal login.
 *   2. Account has no trusted device yet (first login / sign-up) -> this
 *      device becomes trusted, normal login.
 *   3. No OTHER trusted device was active in the last 5 days (nobody can
 *      approve) -> normal login (2FA still applies if enabled).
 *   4. This device was declined in the last 24h -> blocked (sticky decline).
 *   5. Otherwise tokens are held; a "Connecto System Notification" with
 *      "It was me" / "It wasn't me" is sent to the account's other devices.
 *      The new device polls until approved or declined.
 * After approval the held login passes through the 2FA gate on the poll
 * route, so 2FA is still asked when enabled.
 * ===================================================================== */

const express = require("express");
const crypto = require("crypto");
const jwt = require("jsonwebtoken");
const { v4: uuidv4 } = require("uuid");
const { query, run } = require("../db");
const auth = require("../middleware/auth");
const { notify } = require("../services/notifications");

const TRUST_DAYS = 5;
const DECLINE_HOURS = 24;
const REQUEST_TTL_MS = 10 * 60 * 1000;
const SYSTEM_TITLE = "Connecto System Notification";

/* ---------- small crypto helpers (same key as 2FA when present) ---------- */
function key() {
  const raw = process.env.TWOFA_ENCRYPTION_KEY || process.env.CONTROL_ENCRYPTION_KEY || process.env.JWT_SECRET || "connecto-dev-key";
  return crypto.createHash("sha256").update(String(raw)).digest();
}
function encrypt(text) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv("aes-256-gcm", key(), iv);
  const enc = Buffer.concat([c.update(text, "utf8"), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), enc]).toString("base64");
}
function decrypt(b64) {
  const raw = Buffer.from(b64, "base64");
  const d = crypto.createDecipheriv("aes-256-gcm", key(), raw.subarray(0, 12));
  d.setAuthTag(raw.subarray(12, 28));
  return Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString("utf8");
}
const sha = (s) => crypto.createHash("sha256").update(String(s)).digest("hex");

/* ------------------------------ tables ------------------------------ */
let ready = null;
function ensureTables() {
  if (!ready) {
    ready = (async () => {
      await run(
        `CREATE TABLE IF NOT EXISTS trusted_devices (
           user_id TEXT NOT NULL, device_id TEXT NOT NULL, label TEXT,
           ip TEXT, location TEXT, first_seen INTEGER NOT NULL, last_seen INTEGER NOT NULL,
           PRIMARY KEY (user_id, device_id))`
      );
      await run(
        `CREATE TABLE IF NOT EXISTS device_requests (
           id TEXT PRIMARY KEY, user_id TEXT NOT NULL, device_id TEXT NOT NULL,
           label TEXT, ip TEXT, location TEXT, status TEXT NOT NULL DEFAULT 'pending',
           payload_enc TEXT, poll_hash TEXT NOT NULL, created_at INTEGER NOT NULL,
           expires_at INTEGER NOT NULL, decided_at INTEGER)`
      );
      await run(
        `CREATE TABLE IF NOT EXISTS device_declines (
           user_id TEXT NOT NULL, device_id TEXT NOT NULL, until_ms INTEGER NOT NULL,
           PRIMARY KEY (user_id, device_id))`
      );
      console.log("[DEVICE] tables ready");
    })().catch((e) => {
      ready = null;
      throw e;
    });
  }
  return ready;
}
ensureTables().catch((e) => console.error("[DEVICE] table init failed:", e.message));

/* ------------------------------ helpers ------------------------------ */
function clientIp(req) {
  const xf = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim();
  return (xf || req.socket.remoteAddress || "").replace(/^::ffff:/, "");
}

async function locate(ip) {
  if (!ip || /^(127\.|10\.|192\.168\.|::1|172\.(1[6-9]|2\d|3[01])\.)/.test(ip)) return "Unknown location";
  try {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), 2000);
    const r = await fetch("http://ip-api.com/json/" + encodeURIComponent(ip) + "?fields=status,country,regionName,city", {
      signal: ctl.signal
    });
    clearTimeout(t);
    const j = await r.json();
    if (j && j.status === "success") return [j.city, j.regionName, j.country].filter(Boolean).join(", ") || "Unknown location";
  } catch (e) {
    /* fall through */
  }
  return "Unknown location";
}

function deviceInfo(req) {
  const b = req.body || {};
  const ip = clientIp(req);
  const ua = String(req.headers["user-agent"] || "");
  let id = String(b.deviceId || req.headers["x-device-id"] || "").trim().slice(0, 120);
  if (!id) id = "anon:" + sha(ip + "|" + ua).slice(0, 24); // old builds that send no deviceId
  const label = String(b.deviceName || b.deviceModel || "").trim().slice(0, 80) || (/android/i.test(ua) ? "Android phone" : "Unknown device");
  return { id, label, ip };
}

async function touchTrusted(userId, d, location) {
  const now = Date.now();
  await run(
    `INSERT INTO trusted_devices (user_id,device_id,label,ip,location,first_seen,last_seen)
     VALUES ($1,$2,$3,$4,$5,$6,$6)
     ON CONFLICT(user_id,device_id) DO UPDATE SET last_seen=$6, label=$3, ip=$4, location=COALESCE($5,location)`,
    [userId, d.id, d.label, d.ip, location || null, now]
  );
}

/* ------------------------------ login gate ------------------------------ */
function gate(req, res, next) {
  // Emergency switch: set DEVICE_APPROVAL=off in Render to turn new-device approval off completely.
  if (String(process.env.DEVICE_APPROVAL || "on").toLowerCase() === "off") return next();
  if (req.method !== "POST") return next();
  if (!req.path.startsWith("/auth/")) return next();
  if (req.path.startsWith("/auth/2fa/") || req.path.startsWith("/auth/device-approval/")) return next();
  if (req.path === "/auth/refresh" || req.path === "/auth/logout") return next();

  const orig = res.json.bind(res);
  res.json = function (body) {
    try {
      if (!body || typeof body !== "object" || typeof body.accessToken !== "string" || res.statusCode >= 400) {
        return orig(body);
      }
      let userId = null;
      try {
        const dec = jwt.decode(body.accessToken);
        userId = dec && dec.sub;
      } catch (e) {}
      if (!userId) return orig(body);

      (async () => {
        await ensureTables();
        const d = deviceInfo(req);
        const now = Date.now();
        const trustCut = now - TRUST_DAYS * 86400000;

        // Old app versions send no device id. They cannot be verified, so for now they log in normally
        // (set DEVICE_REQUIRE_ID=on later, once everybody has updated the app).
        if (d.id.startsWith("anon:") && String(process.env.DEVICE_REQUIRE_ID || "off").toLowerCase() !== "on") {
          return orig(body);
        }

        const mine = await query("SELECT last_seen FROM trusted_devices WHERE user_id=$1 AND device_id=$2", [userId, d.id]);
        if (mine.rows.length && Number(mine.rows[0].last_seen) >= trustCut) {
          await touchTrusted(userId, d, null);
          return orig(body);
        }

        const others = await query(
          "SELECT COUNT(*) AS c FROM trusted_devices WHERE user_id=$1 AND device_id<>$2 AND last_seen>=$3 AND device_id NOT LIKE 'anon:%'",
          [userId, d.id, trustCut]
        );
        const approvers = Number((others.rows[0] && others.rows[0].c) || 0);
        if (approvers === 0) {
          // first device, or nobody left who could approve: normal login
          const loc = await locate(d.ip);
          await touchTrusted(userId, d, loc);
          return orig(body);
        }

        const dec = await query("SELECT until_ms FROM device_declines WHERE user_id=$1 AND device_id=$2", [userId, d.id]);
        if (dec.rows.length && Number(dec.rows[0].until_ms) > now) {
          res.status(403);
          return orig({
            success: false,
            deviceDeclined: true,
            error: "DEVICE_DECLINED",
            message: "The owner of this account declined this login. Try again later."
          });
        }

        // hold the login
        await run("UPDATE device_requests SET status='expired', payload_enc=NULL WHERE user_id=$1 AND device_id=$2 AND status='pending'", [
          userId,
          d.id
        ]);
        const location = await locate(d.ip);
        const requestId = uuidv4();
        const pollToken = crypto.randomBytes(24).toString("hex");
        await run(
          `INSERT INTO device_requests (id,user_id,device_id,label,ip,location,status,payload_enc,poll_hash,created_at,expires_at)
           VALUES ($1,$2,$3,$4,$5,$6,'pending',$7,$8,$9,$10)`,
          [requestId, userId, d.id, d.label, d.ip, location, encrypt(JSON.stringify(body)), sha(pollToken), now, now + REQUEST_TTL_MS]
        );
        await notify({
          userId,
          type: "SYSTEM_DEVICE_LOGIN",
          title: SYSTEM_TITLE,
          body: "Someone is trying to log in to your account from " + d.label + " near " + location + ". Was this you?",
          targetType: "device_request",
          targetId: requestId,
          data: { requestId, device: d.label, location, ip: d.ip, actions: "was_me,wasnt_me" }
        });
        res.status(409);
        return orig({
          success: false,
          deviceApprovalRequired: true,
          requestId,
          pollToken,
          expiresIn: Math.floor(REQUEST_TTL_MS / 1000),
          message: "Request sent. Approve this login from a device you already use."
        });
      })().catch((e) => {
        console.error("[DEVICE] gate error:", e.message);
        res.status(503);
        orig({ success: false, error: "DEVICE_CHECK_FAILED", message: "Please try again." });
      });
      return res;
    } catch (e) {
      console.error("[DEVICE] gate crash:", e.message);
      res.status(503);
      return orig({ success: false, error: "DEVICE_CHECK_FAILED" });
    }
  };
  next();
}

/* ------------------------------ routes ------------------------------ */
const router = express.Router();

// public: the new device polls here. On approval it returns the held login,
// which passes through the 2FA gate (this path is under /auth/).
router.post("/auth/device-approval/poll", async (req, res) => {
  try {
    await ensureTables();
    const { requestId, pollToken } = req.body || {};
    if (!requestId || !pollToken) return res.status(400).json({ success: false, error: "BAD_REQUEST" });
    const r = await query("SELECT * FROM device_requests WHERE id=$1 LIMIT 1", [String(requestId)]);
    const row = r.rows[0];
    if (!row || row.poll_hash !== sha(pollToken)) return res.status(404).json({ success: false, error: "NOT_FOUND" });

    if (row.status === "pending" && Number(row.expires_at) < Date.now()) {
      await run("UPDATE device_requests SET status='expired', payload_enc=NULL WHERE id=$1", [row.id]);
      return res.json({ success: false, status: "expired", message: "The request expired. Log in again." });
    }
    if (row.status === "pending") return res.json({ success: true, status: "pending" });
    if (row.status === "declined") {
      return res.status(403).json({ success: false, status: "declined", deviceDeclined: true, message: "Login declined by the account owner." });
    }
    if (row.status === "approved" && row.payload_enc) {
      const payload = JSON.parse(decrypt(row.payload_enc));
      await run("UPDATE device_requests SET status='released', payload_enc=NULL WHERE id=$1", [row.id]);
      await touchTrusted(row.user_id, { id: row.device_id, label: row.label, ip: row.ip }, row.location);
      return res.json(payload);
    }
    return res.json({ success: false, status: row.status });
  } catch (e) {
    console.error("[DEVICE] poll:", e.message);
    res.status(500).json({ success: false, error: "POLL_FAILED" });
  }
});

// signed-in device: decide on a request (the two buttons in the notification)
router.post("/device-approval/:id/decision", auth, async (req, res) => {
  try {
    await ensureTables();
    const approve = !!(req.body && (req.body.approve === true || req.body.approve === "true"));
    const r = await query("SELECT * FROM device_requests WHERE id=$1 AND user_id=$2 LIMIT 1", [req.params.id, req.user.id]);
    const row = r.rows[0];
    if (!row) return res.status(404).json({ success: false, error: "NOT_FOUND" });
    if (row.status !== "pending") return res.json({ success: true, status: row.status });
    if (Number(row.expires_at) < Date.now()) {
      await run("UPDATE device_requests SET status='expired', payload_enc=NULL WHERE id=$1", [row.id]);
      return res.json({ success: true, status: "expired" });
    }
    const now = Date.now();
    if (approve) {
      await run("UPDATE device_requests SET status='approved', decided_at=$2 WHERE id=$1", [row.id, now]);
      await run("DELETE FROM device_declines WHERE user_id=$1 AND device_id=$2", [row.user_id, row.device_id]);
    } else {
      await run("UPDATE device_requests SET status='declined', payload_enc=NULL, decided_at=$2 WHERE id=$1", [row.id, now]);
      await run(
        `INSERT INTO device_declines (user_id,device_id,until_ms) VALUES ($1,$2,$3)
         ON CONFLICT(user_id,device_id) DO UPDATE SET until_ms=$3`,
        [row.user_id, row.device_id, now + DECLINE_HOURS * 3600000]
      );
    }
    // the answer is final: the notification loses its buttons
    try {
      await run("UPDATE notifications SET read_at=COALESCE(read_at,CURRENT_TIMESTAMP) WHERE recipient_id=$1 AND target_type='device_request' AND target_id=$2", [
        row.user_id,
        row.id
      ]);
    } catch (e) {
      /* cosmetic only */
    }
    res.json({ success: true, status: approve ? "approved" : "declined" });
  } catch (e) {
    console.error("[DEVICE] decision:", e.message);
    res.status(500).json({ success: false, error: "DECISION_FAILED" });
  }
});

router.get("/device-approval/:id", auth, async (req, res) => {
  try {
    await ensureTables();
    const r = await query(
      "SELECT id,status,label,ip,location,created_at,expires_at FROM device_requests WHERE id=$1 AND user_id=$2 LIMIT 1",
      [req.params.id, req.user.id]
    );
    if (!r.rows.length) return res.status(404).json({ success: false, error: "NOT_FOUND" });
    const row = r.rows[0];
    if (row.status === "pending" && Number(row.expires_at) < Date.now()) row.status = "expired";
    res.json({ success: true, request: row });
  } catch (e) {
    res.status(500).json({ success: false, error: "LOOKUP_FAILED" });
  }
});

// call on app start so an actively used phone stays trusted (5-day rule)
router.post("/device-approval/heartbeat", auth, async (req, res) => {
  try {
    await ensureTables();
    const d = deviceInfo(req);
    const known = await query("SELECT 1 FROM trusted_devices WHERE user_id=$1 AND device_id=$2", [req.user.id, d.id]);
    if (known.rows.length) await touchTrusted(req.user.id, d, null);
    res.json({ success: true, trusted: known.rows.length > 0 });
  } catch (e) {
    res.status(500).json({ success: false });
  }
});

module.exports = { router, gate, _test: { encrypt, decrypt, deviceInfo } };
