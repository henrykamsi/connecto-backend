const crypto = require('crypto');
const env = require('../config/env');
const { initializeApp, cert, getApps } = require('firebase-admin/app');
const { getMessaging } = require('firebase-admin/messaging');

let ready = false;

async function getFcmCreds() {
  try {
    const { query } = require('../db');
    const r = await query(
      "SELECT * FROM provider_credentials WHERE category='push' AND provider='fcm' AND is_active=1 ORDER BY is_primary DESC, priority ASC LIMIT 1"
    );
    if (r.rows.length) {
      const row = r.rows[0];
      const KEY = process.env.CONTROL_ENCRYPTION_KEY;
      if (KEY) {
        const raw = Buffer.from(row.credentials_enc, "base64");
        const iv = raw.subarray(0, 12);
        const tag = raw.subarray(12, 28);
        const data = raw.subarray(28);
        const decipher = crypto.createDecipheriv(
          "aes-256-gcm",
          Buffer.from(KEY, "hex"),
          iv
        );
        decipher.setAuthTag(tag);
        const decrypted = Buffer.concat([
          decipher.update(data),
          decipher.final()
        ]);
        const cred = JSON.parse(decrypted.toString("utf8"));
        return {
          projectId: cred.projectId || "",
          clientEmail: cred.clientEmail || "",
          privateKey: String(cred.privateKey || "").replace(/\\n/g, "\n")
        };
      }
    }
  } catch (e) {
    console.error("[FCM] panel read failed:", e.message);
  }
  return {
    projectId: env.fcm.projectId,
    clientEmail: env.fcm.clientEmail,
    privateKey: String(env.fcm.privateKey || "").replace(/\\n/g, "\n")
  };
}

async function initFCM() {
  if (ready) return true;

  const creds = await getFcmCreds();

  if (!creds.projectId || !creds.clientEmail || !creds.privateKey) {
    return false;
  }

  if (getApps().length === 0) {
    initializeApp({
      credential: cert({
        projectId: creds.projectId,
        clientEmail: creds.clientEmail,
        privateKey: creds.privateKey
      })
    });
  }

  ready = true;
  return true;
}

/* [PUSHMUTE] a person can mute another person's message notifications for a while */
let muteReady = null;
function ensureMutes() {
  if (!muteReady) {
    const { run } = require('../db');
    muteReady = run('CREATE TABLE IF NOT EXISTS push_mutes (user_id TEXT, sender_id TEXT, until_ms INTEGER, PRIMARY KEY (user_id, sender_id))').catch(() => { muteReady = null; });
  }
  return muteReady;
}
async function isMuted(userId, senderId) {
  if (!senderId) return false;
  try {
    await ensureMutes();
    const { query } = require('../db');
    const r = await query('SELECT until_ms FROM push_mutes WHERE user_id=$1 AND sender_id=$2 LIMIT 1', [String(userId), String(senderId)]);
    return r.rows.length > 0 && Number(r.rows[0].until_ms) > Date.now();
  } catch (_) { return false; }
}

async function sendToUser(userId, notification, data = {}) {
  try {
    const ok = await initFCM();
    if (!ok) {
      return { sent: false, reason: "FCM not configured" };
    }

    const { query } = require('../db');

    const result = await query(
      "SELECT token FROM device_tokens WHERE user_id=$1 AND active=1 UNION SELECT token FROM account_push_tokens WHERE user_id=$1 AND active=1",
      [userId]
    );

    if (!result.rows.length) {
      return { sent: false, reason: "No active device tokens" };
    }

    if (String(data.type) === 'MESSAGE' && await isMuted(userId, data.senderId || data.actor_id)) return { sent: false, reason: 'muted' };
    const tokens = result.rows.map(x => x.token);

    const strData = Object.fromEntries(Object.entries(data).map(([k, v]) => [k, String(v)]));
    // security alerts are sent as data-only so the app can show "It was me / It wasn't me" buttons even when closed
    const dataOnly = true; /* data-only: the app shows it with Connecto's own channel + sound */
    const msg = dataOnly
      ? { tokens, android: { priority: 'high', ttl: 2419200000 }, data: { ...strData, title: String((notification && notification.title) || ''), body: String((notification && notification.body) || '') } }
      : { tokens, notification, data: strData, android: { priority: 'high', notification: { sound: 'default' } } };
    const response = await getMessaging().sendEachForMulticast(msg);
    try { console.log('[FCM] user', userId, 'sent', response.successCount, 'failed', response.failureCount, (response.responses || []).filter((x) => !x.success).map((x) => x.error && x.error.code).join(',')); } catch (e) { /* log only */ }

    return {
      sent: true,
      successCount: response.successCount,
      failureCount: response.failureCount
    };
  } catch (e) {
    console.error("[FCM sendToUser]", e.message);
    return { sent: false, reason: e.message };
  }
}

module.exports = { initFCM, sendToUser, getFcmCreds };
