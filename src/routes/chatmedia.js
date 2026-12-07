/**
 * chatmedia.js -- photos, videos and voice notes inside chats (mounted by chat-live.js at /api/v1/chat/live/media)
 *
 *  GET  /info          limits + the "temporary" notice shown to users
 *  POST /upload-url    step 1: signed link straight to storage (checks type, size, length, membership)
 *  POST /send          step 2: after the upload, create the chat message (live + push, like a text message)
 *  GET  /file/:id      redirect to the real file (cleared files answer 410)
 *  POST /delete        sender removes one of their own messages for everybody (text or media)
 *  admin: GET /hq/chat-media, POST /hq/chat-media/wipe, POST /hq/chat-media/config
 * Plain text sending (chat-live /send) is not touched at all.
 */
const express = require('express');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const { v4: uuidv4 } = require('uuid');
const env = require('../config/env');
const { query, run } = require('../db');
const realtime = require('../websocket/realtime');

const router = express.Router();

const MB = 1024 * 1024;
const LIMITS = {
  image: { maxBytes: 12 * MB, maxMs: 0, types: ['image/jpeg', 'image/png', 'image/webp'], label: 'Photo', body: '📷 Photo' },
  video: { maxBytes: 100 * MB, maxMs: 5 * 60 * 1000, types: ['video/mp4', 'video/quicktime', 'video/webm'], label: 'Video', body: '🎬 Video' },
  voice: { maxBytes: 3 * MB, maxMs: 125 * 1000, types: ['audio/mp4', 'audio/aac', 'audio/mpeg', 'audio/ogg', 'audio/webm', 'audio/m4a', 'audio/x-m4a'], label: 'Voice', body: '🎤 Voice message' }
};
const EXT = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'video/mp4': 'mp4', 'video/quicktime': 'mov', 'video/webm': 'webm',
  'audio/mp4': 'm4a', 'audio/m4a': 'm4a', 'audio/x-m4a': 'm4a', 'audio/aac': 'aac', 'audio/mpeg': 'mp3', 'audio/ogg': 'ogg', 'audio/webm': 'webm' };
const CLEARED_TEXT = { voice: 'Voice record cleared', image: 'Photo removed (chat media is temporary)', video: 'Video removed (chat media is temporary)' };
const NOTICE = 'Photos, videos and voice notes in chats are temporary. They are deleted automatically after a while, so save anything important.';

const iso = () => new Date().toISOString();
const s = (v, n) => String(v == null ? '' : v).slice(0, n || 200);
function toIso(v) { if (!v) return null; const t = String(v); return /[zZ]$|[+-]\d\d:?\d\d$/.test(t) ? t : t.replace(' ', 'T') + 'Z'; }

let ready = null;
function ensureTables() {
  if (ready) return ready;
  ready = (async () => {
    await run(`CREATE TABLE IF NOT EXISTS chat_media (
      message_id TEXT PRIMARY KEY, conversation_id TEXT, user_id TEXT, kind TEXT, storage_key TEXT, size INTEGER,
      duration_ms INTEGER, created_at TEXT, cleared_at TEXT)`);
    await run('CREATE INDEX IF NOT EXISTS idx_chat_media_kind ON chat_media(kind, cleared_at)');
    await run('CREATE TABLE IF NOT EXISTS chat_media_cfg (k TEXT PRIMARY KEY, v TEXT)');
  })().catch((e) => { ready = null; console.error('[CHATMEDIA] tables:', e.message); throw e; });
  return ready;
}
ensureTables().catch(() => { });

async function cfgGet() {
  await ensureTables();
  const out = { image_days: 30, video_days: 14, voice_days: 0, enabled: 1 };
  try {
    const r = await query('SELECT k, v FROM chat_media_cfg');
    for (const x of r.rows) if (x.k in out) out[x.k] = Number(x.v) || 0;
  } catch (_) { }
  return out;
}

function authUser(req, res, next) {
  const h = req.headers.authorization || '';
  if (!h.startsWith('Bearer ')) return res.status(401).json({ success: false, error: 'AUTH_REQUIRED' });
  try { req.userId = String(jwt.verify(h.slice(7), env.jwt.secret).sub); next(); }
  catch (_) { return res.status(401).json({ success: false, error: 'INVALID_SESSION' }); }
}
async function isMember(convId, userId) {
  const r = await query('SELECT 1 FROM conversation_members WHERE conversation_id=$1 AND user_id=$2 LIMIT 1', [convId, userId]);
  return r.rows.length > 0;
}
async function otherMembers(convId, userId) {
  const r = await query('SELECT user_id FROM conversation_members WHERE conversation_id=$1 AND user_id != $2', [convId, userId]);
  return r.rows.map((x) => String(x.user_id));
}

/* ---- storage helpers (same bucket and credentials the photos/videos already use) ---- */
function s3() {
  const { S3Client } = require('@aws-sdk/client-s3');
  return require('../providers/b2').getB2Creds().then((c) => {
    if (!c.endpoint || !c.keyId || !c.applicationKey) throw new Error('STORAGE_NOT_CONFIGURED');
    return { c, client: new S3Client({ endpoint: c.endpoint, region: c.region, credentials: { accessKeyId: c.keyId, secretAccessKey: c.applicationKey }, forcePathStyle: true }) };
  });
}
async function presignPut(key, contentType) {
  const { PutObjectCommand } = require('@aws-sdk/client-s3');
  const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');
  const { c, client } = await s3();
  return getSignedUrl(client, new PutObjectCommand({ Bucket: c.bucket, Key: key, ContentType: contentType }), { expiresIn: 900 });
}
async function headSize(key) {
  const { HeadObjectCommand } = require('@aws-sdk/client-s3');
  const { c, client } = await s3();
  const r = await client.send(new HeadObjectCommand({ Bucket: c.bucket, Key: key }));
  return Number(r.ContentLength || 0);
}
async function removeObject(key) {
  try { await require('../providers/b2').remove(key); return true; } catch (_) { return false; }
}

const H = { presignPut, headSize, removeObject };

/* ---- small in-memory rate limit: 40 uploads per 10 minutes per person ---- */
const hits = new Map();
function limited(uid) {
  const now = Date.now();
  const list = (hits.get(uid) || []).filter((t) => now - t < 600000);
  if (list.length >= 40) { hits.set(uid, list); return true; }
  list.push(now); hits.set(uid, list); return false;
}

router.get('/info', authUser, async (req, res) => {
  const cfg = await cfgGet();
  res.json({ success: true, enabled: !!cfg.enabled, notice: NOTICE,
    limits: { image_mb: 12, video_mb: 100, video_seconds: 300, voice_seconds: 120 }, auto_delete_days: { image: cfg.image_days, video: cfg.video_days, voice: cfg.voice_days } });
});

router.post('/upload-url', authUser, async (req, res) => {
  try {
    await ensureTables();
    const cfg = await cfgGet();
    if (!cfg.enabled) return res.status(403).json({ success: false, error: 'CHAT_MEDIA_OFF', message: 'Sending files in chat is switched off for now.' });
    const kind = s(req.body.kind, 10);
    const L = LIMITS[kind];
    if (!L) return res.status(400).json({ success: false, error: 'BAD_KIND' });
    const convId = s(req.body.conversationId, 80);
    if (!convId || !(await isMember(convId, req.userId))) return res.status(403).json({ success: false, error: 'NOT_A_MEMBER' });
    let type = s(req.body.contentType, 60).toLowerCase();
    if (!L.types.includes(type)) return res.status(422).json({ success: false, error: 'UNSUPPORTED_TYPE', message: 'This file type is not allowed.' });
    const size = Number(req.body.size) || 0;
    if (size <= 0 || size > L.maxBytes) return res.status(413).json({ success: false, error: 'TOO_LARGE', message: 'File is too large (max ' + Math.round(L.maxBytes / MB) + ' MB).' });
    const dur = Number(req.body.durationMs) || 0;
    if (L.maxMs && dur > L.maxMs) return res.status(413).json({ success: false, error: 'TOO_LONG', message: kind === 'video' ? 'Videos can be 5 minutes at most.' : 'Voice notes can be 2 minutes at most.' });
    if (limited(req.userId)) return res.status(429).json({ success: false, error: 'SLOW_DOWN', message: 'You are sending too many files. Try again in a few minutes.' });
    const key = 'chat/' + convId + '/' + req.userId + '/' + crypto.randomUUID() + '.' + (EXT[type] || 'bin');
    const uploadUrl = await H.presignPut(key, type);
    res.json({ success: true, key, uploadUrl, contentType: type });
  } catch (e) { res.status(500).json({ success: false, error: e.message === 'STORAGE_NOT_CONFIGURED' ? 'STORAGE_NOT_CONFIGURED' : 'SERVER_ERROR' }); }
});

async function loadOut(id) {
  const r = await query(`SELECT m.id, m.conversation_id, m.body, m.message_type, m.sender_id, m.sent_at, m.delivered_at, m.read_at, m.seen_at,
      m.edited_at, m.deleted_at, m.media_url, u.username, u.first_name, u.surname
      FROM messages m LEFT JOIN users u ON u.id = m.sender_id WHERE m.id=$1 LIMIT 1`, [id]);
  const m = r.rows[0];
  if (!m) return null;
  return { id: m.id, conversation_id: m.conversation_id, body: m.body, message_type: m.message_type, sender_id: m.sender_id,
    sent_at: toIso(m.sent_at), delivered_at: toIso(m.delivered_at), read_at: toIso(m.read_at), seen_at: toIso(m.seen_at),
    edited_at: toIso(m.edited_at), deleted_at: toIso(m.deleted_at), media_url: m.media_url, username: m.username, first_name: m.first_name, surname: m.surname };
}

router.post('/send', authUser, async (req, res) => {
  try {
    await ensureTables();
    const me = req.userId;
    const kind = s(req.body.kind, 10);
    const L = LIMITS[kind];
    if (!L) return res.status(400).json({ success: false, error: 'BAD_KIND' });
    const convId = s(req.body.conversationId, 80);
    if (!convId || !(await isMember(convId, me))) return res.status(403).json({ success: false, error: 'NOT_A_MEMBER' });
    const key = s(req.body.key, 300);
    if (!key.startsWith('chat/' + convId + '/' + me + '/')) return res.status(400).json({ success: false, error: 'BAD_KEY' });
    let size = 0;
    try { size = await H.headSize(key); } catch (_) { return res.status(409).json({ success: false, error: 'UPLOAD_NOT_FOUND', message: 'The file did not reach storage. Try again.' }); }
    if (size <= 0 || size > L.maxBytes) { await H.removeObject(key); return res.status(413).json({ success: false, error: 'TOO_LARGE' }); }
    let dur = Math.max(0, Math.min(Number(req.body.durationMs) || 0, L.maxMs || 0));
    const caption = s(req.body.caption, 500).trim();
    const id = uuidv4();
    const base = (process.env.PUBLIC_BASE_URL || (req.protocol + '://' + req.get('host'))).replace(/\/+$/, '');
    const url = base + '/api/v1/chat/live/media/file/' + id + (dur ? '?d=' + dur : '');
    const body = caption || L.body;
    const nowIso = iso();
    await run('INSERT INTO messages (id, conversation_id, sender_id, body, message_type, media_url, sent_at) VALUES ($1,$2,$3,$4,$5,$6,$7)', [id, convId, me, body, kind, url, nowIso]);
    await run('INSERT INTO chat_media (message_id, conversation_id, user_id, kind, storage_key, size, duration_ms, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)', [id, convId, me, kind, key, size, dur, nowIso]);
    try { await run('UPDATE conversations SET updated_at=$1 WHERE id=$2', [nowIso, convId]); } catch (_) { }

    const recipients = await otherMembers(convId, me);
    if (recipients.some((r) => realtime.isOnline(r))) {
      await run('UPDATE messages SET delivered_at=COALESCE(delivered_at,CURRENT_TIMESTAMP), received_at=COALESCE(received_at,CURRENT_TIMESTAMP) WHERE id=$1', [id]);
    }
    const message = await loadOut(id);
    message.duration_ms = dur;
    const name = [message.first_name, message.surname].filter(Boolean).join(' ') || message.username || 'New message';
    for (const r of recipients) {
      const online = realtime.isOnline(r);
      if (online) realtime.sendToUser(r, { type: 'MESSAGE', conversationId: convId, message });
      if (!(online && realtime.activeConversation(r) === convId)) {
        try { require('../services/fcm').sendToUser(r, { title: name, body: L.body }, { type: 'MESSAGE', target_type: 'conversation', target_id: convId, conversationId: convId, senderId: me }).catch(() => { }); } catch (_) { }
      }
    }
    res.status(201).json({ success: true, message });
  } catch (e) { console.error('[CHATMEDIA send]', e.message); res.status(500).json({ success: false, error: 'SERVER_ERROR' }); }
});

router.get('/file/:id', async (req, res) => {
  try {
    await ensureTables();
    const r = await query('SELECT storage_key, cleared_at FROM chat_media WHERE message_id=$1 LIMIT 1', [s(req.params.id, 80)]);
    if (!r.rows.length) return res.status(404).json({ success: false, error: 'NOT_FOUND' });
    if (r.rows[0].cleared_at) return res.status(410).json({ success: false, error: 'CLEARED' });
    const url = await require('../providers/b2').signedDownload(r.rows[0].storage_key, 3600);
    res.set('Cache-Control', 'private, max-age=300');
    res.redirect(302, url);
  } catch (e) { res.status(500).json({ success: false, error: 'SERVER_ERROR' }); }
});

router.post('/delete', authUser, async (req, res) => {
  try {
    await ensureTables();
    const id = s(req.body.messageId, 80);
    const m = await query('SELECT id, conversation_id, sender_id, deleted_at FROM messages WHERE id=$1 LIMIT 1', [id]);
    if (!m.rows.length) return res.status(404).json({ success: false, error: 'NOT_FOUND' });
    const row = m.rows[0];
    if (String(row.sender_id) !== req.userId) return res.status(403).json({ success: false, error: 'NOT_YOURS' });
    await run('UPDATE messages SET deleted_at=COALESCE(deleted_at,$1), media_url=NULL WHERE id=$2', [iso(), id]);
    const cm = await query('SELECT storage_key, cleared_at FROM chat_media WHERE message_id=$1', [id]);
    if (cm.rows.length && !cm.rows[0].cleared_at) {
      await H.removeObject(cm.rows[0].storage_key);
      await run('UPDATE chat_media SET cleared_at=$1 WHERE message_id=$2', [iso(), id]);
    }
    const message = await loadOut(id);
    for (const r of await otherMembers(String(row.conversation_id), req.userId)) {
      if (realtime.isOnline(r)) realtime.sendToUser(r, { type: 'EDITED', conversationId: String(row.conversation_id), message });
    }
    res.json({ success: true, message });
  } catch (e) { res.status(500).json({ success: false, error: 'SERVER_ERROR' }); }
});

/* ---- clearing: used by the dashboard buttons and by the automatic clean-up ---- */
async function clearKind(kind, olderThanIso) {
  await ensureTables();
  let done = 0;
  for (let round = 0; round < 200; round++) {
    const r = olderThanIso
      ? await query('SELECT message_id, storage_key FROM chat_media WHERE kind=$1 AND cleared_at IS NULL AND created_at < $2 LIMIT 100', [kind, olderThanIso])
      : await query('SELECT message_id, storage_key FROM chat_media WHERE kind=$1 AND cleared_at IS NULL LIMIT 100', [kind]);
    if (!r.rows.length) break;
    for (const x of r.rows) {
      await H.removeObject(x.storage_key);
      await run('UPDATE chat_media SET cleared_at=$1 WHERE message_id=$2', [iso(), x.message_id]);
      await run('UPDATE messages SET message_type=$1, media_url=NULL, body=$2 WHERE id=$3', [kind + '_cleared', CLEARED_TEXT[kind], x.message_id]);
      done++;
    }
  }
  return done;
}

async function sweep() {
  try {
    const cfg = await cfgGet();
    for (const k of ['image', 'video', 'voice']) {
      const days = cfg[k + '_days'];
      if (days > 0) await clearKind(k, new Date(Date.now() - days * 86400000).toISOString());
    }
  } catch (e) { console.error('[CHATMEDIA sweep]', e.message); }
}
setTimeout(sweep, 60 * 1000).unref();
setInterval(sweep, 30 * 60 * 1000).unref();

function admin(r, { adminAuth, wrap, audit }) {
  r.get('/hq/chat-media', adminAuth, wrap(async (req, res) => {
    await ensureTables();
    const out = {};
    for (const k of ['voice', 'image', 'video']) {
      const a = await query('SELECT COUNT(*) AS n, COALESCE(SUM(size),0) AS b FROM chat_media WHERE kind=$1 AND cleared_at IS NULL', [k]);
      const b = await query('SELECT COUNT(*) AS n FROM chat_media WHERE kind=$1 AND cleared_at IS NOT NULL', [k]);
      out[k] = { files: Number(a.rows[0].n || 0), bytes: Number(a.rows[0].b || 0), cleared: Number(b.rows[0].n || 0) };
    }
    res.json({ success: true, stats: out, config: await cfgGet(), notice: NOTICE });
  }));
  r.post('/hq/chat-media/wipe', adminAuth, wrap(async (req, res) => {
    const kind = s(req.body.kind, 10);
    if (!CLEARED_TEXT[kind]) return res.status(400).json({ success: false, error: 'BAD_KIND' });
    const n = await clearKind(kind, null);
    await audit(req, 'CHAT_MEDIA_WIPED', 'chat_media', kind, { kind, files: n }, kind);
    res.json({ success: true, cleared: n });
  }));
  r.post('/hq/chat-media/config', adminAuth, wrap(async (req, res) => {
    await ensureTables();
    const set = async (k, v) => run('INSERT INTO chat_media_cfg (k, v) VALUES ($1,$2) ON CONFLICT(k) DO UPDATE SET v=excluded.v', [k, String(v)]);
    for (const k of ['image_days', 'video_days', 'voice_days']) {
      if (req.body[k] !== undefined) await set(k, Math.max(0, Math.min(365, parseInt(req.body[k], 10) || 0)));
    }
    if (req.body.enabled !== undefined) await set('enabled', req.body.enabled ? 1 : 0);
    await audit(req, 'CHAT_MEDIA_CONFIG', 'chat_media', 'config', req.body, 'config');
    res.json({ success: true, config: await cfgGet() });
  }));
}

module.exports = { router, admin, clearKind, LIMITS, _H: H };
