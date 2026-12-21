/**
 * updatehub.js  --  Update Hub: APK releases + feature locks for old app versions.
 *
 * App (public):
 *   GET  /api/v1/app/version            newest release + the locks (no login needed)
 *   POST /api/v1/app/hello {versionCode} same, and remembers which version this login session runs
 *   GET  /api/v1/app/update/download    redirects to the newest APK
 *   GET  /api/v1/app/hub-ui.js          the dashboard page script
 *
 * Dashboard (admin) is mounted from adminhub.js:  /api/v1/hq/update/...
 *
 * gate(): global middleware. If a feature is locked below version N and the caller runs an older
 * version, it answers 426 UPDATE_REQUIRED. The version comes from the X-App-Version header, or,
 * when the header is missing, from what the app told us with /app/hello for that login session.
 * A login session that never told us anything is an old app (version 0).
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
const express = require('express');
const jwt = require('jsonwebtoken');
const { v4: uuidv4 } = require('uuid');
const env = require('../config/env');
const { query, run } = require('../db');

const router = express.Router();

const DEFAULTS = {
  title: 'New version available',
  body: 'Please install the new version of this app to have a flawless experience.',
  button_text: 'Update',
  button_color: '#1877F2',
  button_style: 'bold'
};
const LOCK_MESSAGE = 'This part of the app does not work on your old version. Please update to continue.';

/* every part of the app that can be locked, and the server routes that belong to it */
const FEATURES = [
  { key: 'login', label: 'Login', re: /^\/auth\/(login|google|biometric)/ },
  { key: 'signup', label: 'Sign up', re: /^\/(auth\/(register|send-verification|verify-email)|signup)/ },
  { key: 'feed', label: 'Feed', re: /^\/(feed|smart-feed)(\/|$)/ },
  { key: 'reels', label: 'Reels', re: /^\/(reels|soundhub|sounds)(\/|$)/ },
  { key: 'posting', label: 'Posting', re: /^(\/posts$|\/media\/|\/scheduled)/ },
  { key: 'stories', label: 'Stories', re: /^\/stories(\/|$)/ },
  { key: 'liking', label: 'Liking', re: /^\/posts\/[^/]+\/reactions/ },
  { key: 'comments', label: 'Commenting', re: /^\/posts\/[^/]+\/comments/ },
  { key: 'sharing', label: 'Sharing', re: /^\/posts\/[^/]+\/(repost-to-profile|repost-to-reels)/ },
  { key: 'following', label: 'Following', re: /^\/social\// },
  { key: 'search', label: 'Searching', re: /^\/(search|mentions)(\/|$)/ },
  { key: 'messages', label: 'Messages', re: /^\/(chat|messages)(\/|$)/ },
  { key: 'calls', label: 'Voice and video calls', re: /^\/(calls|vc)(\/|$)/ },
  { key: 'notifications', label: 'Notifications', re: /^\/notifications(\/|$)/ },
  { key: 'profile', label: 'Profile', re: /^\/(profile|users\/|me(\/|$)|categories|interests)/ },
  { key: 'settings', label: 'Settings and account', re: /^\/(account|security|devices|moderation|auth\/(delete-account|forgot-password|reset-password))/ },
  { key: 'shop', label: 'Shop, stars and wallet', re: /^\/(shop|payments|wallet|stars|invite|ad-revenue|monetization|ads)(\/|$)/ },
  { key: 'ai', label: 'Cora AI', re: /^\/(ai|connecto-ai)(\/|$)/ },
  { key: 'all', label: 'Everything (the whole app)', re: /^\// }
];
const FEATURE_KEYS = FEATURES.map((f) => f.key);

/* never locked: the update calls themselves, health, and the admin dashboard */
const EXEMPT = /^\/(app\/|health|hq\/|admin|control)/;

/* ------------------------------ tables ------------------------------ */
let ready = null;
function ensure() {
  if (!ready) {
    ready = (async () => {
      await run("CREATE TABLE IF NOT EXISTS app_releases (id TEXT PRIMARY KEY, version_code INTEGER NOT NULL, version_name TEXT, title TEXT, body TEXT, button_text TEXT, button_color TEXT, button_style TEXT, apk_key TEXT, apk_size INTEGER, apk_sha256 TEXT, status TEXT DEFAULT 'live', created_at TEXT)");
      await run("CREATE TABLE IF NOT EXISTS app_locks (feature TEXT PRIMARY KEY, min_version INTEGER NOT NULL, message TEXT, created_at TEXT)");
      await run("CREATE TABLE IF NOT EXISTS app_hub_settings (k TEXT PRIMARY KEY, v TEXT)");
      await run("CREATE TABLE IF NOT EXISTS app_session_versions (session_id TEXT PRIMARY KEY, user_id TEXT, version_code INTEGER, updated_at TEXT)");
    })().catch((e) => { ready = null; throw e; });
  }
  return ready;
}

async function getCiKey() {
  await ensure();
  const r = await query("SELECT v FROM app_hub_settings WHERE k='ci_key' LIMIT 1");
  if (r.rows.length && r.rows[0].v) return String(r.rows[0].v);
  const k = crypto.randomBytes(24).toString('hex');
  await run("INSERT INTO app_hub_settings (k, v) VALUES ('ci_key', $1) ON CONFLICT(k) DO NOTHING", [k]);
  const r2 = await query("SELECT v FROM app_hub_settings WHERE k='ci_key' LIMIT 1");
  return String(r2.rows[0].v);
}

function s(v, n) { return String(v == null ? '' : v).trim().slice(0, n); }
function nowIso() { return new Date().toISOString(); }

/* ------------------------------ caches ------------------------------ */
let lockCache = { at: 0, list: [] };
let latestCache = { at: 0, row: null };
async function getLocks() {
  if (Date.now() - lockCache.at < 10000) return lockCache.list;
  await ensure();
  const r = await query('SELECT feature, min_version, message FROM app_locks');
  lockCache = { at: Date.now(), list: r.rows.map((x) => ({ feature: String(x.feature), min_version: Number(x.min_version), message: x.message || '' })) };
  return lockCache.list;
}
async function getLatest() {
  if (Date.now() - latestCache.at < 10000) return latestCache.row;
  await ensure();
  const r = await query("SELECT * FROM app_releases WHERE status='live' ORDER BY version_code DESC LIMIT 1");
  latestCache = { at: Date.now(), row: r.rows[0] || null };
  return latestCache.row;
}
function dropCaches() { lockCache.at = 0; latestCache.at = 0; }

function shapeRelease(r) {
  if (!r) return null;
  return {
    id: r.id,
    versionCode: Number(r.version_code),
    versionName: r.version_name || String(r.version_code),
    title: r.title || DEFAULTS.title,
    body: r.body || DEFAULTS.body,
    buttonText: r.button_text || DEFAULTS.button_text,
    buttonColor: r.button_color || DEFAULTS.button_color,
    buttonStyle: r.button_style || DEFAULTS.button_style,
    size: Number(r.apk_size || 0),
    sha256: r.apk_sha256 || '',
    createdAt: r.created_at || null
  };
}

async function publicPayload() {
  const latest = shapeRelease(await getLatest());
  const locks = (await getLocks()).map((l) => ({ feature: l.feature, minVersion: l.min_version, message: l.message || LOCK_MESSAGE }));
  return { success: true, latest, locks, downloadPath: '/api/v1/app/update/download', serverTime: nowIso() };
}

/* ------------------------------ session versions ------------------------------ */
const verCache = new Map();
async function sessionVersion(sid) {
  const hit = verCache.get(sid);
  if (hit && Date.now() - hit.at < 60000) return hit.v;
  await ensure();
  const r = await query('SELECT version_code FROM app_session_versions WHERE session_id=$1 LIMIT 1', [sid]);
  const v = r.rows.length ? Number(r.rows[0].version_code) : null;
  if (verCache.size > 5000) verCache.clear();
  verCache.set(sid, { v, at: Date.now() });
  return v;
}
async function sessionIsNew(sid) {
  try {
    const r = await query('SELECT created_at FROM sessions WHERE id=$1 LIMIT 1', [sid]);
    if (!r.rows.length) return false;
    const t = Date.parse(String(r.rows[0].created_at).replace(' ', 'T') + (/[zZ]|[+-]\d\d:?\d\d$/.test(String(r.rows[0].created_at)) ? '' : 'Z'));
    return isFinite(t) && Date.now() - t < 120000;
  } catch (_) { return false; }
}

function claimsOf(req) {
  const h = String(req.headers.authorization || '');
  if (!h.startsWith('Bearer ')) return null;
  try { return jwt.verify(h.slice(7), env.jwt.secret); } catch (_) { return null; }
}

/* ------------------------------ the gate ------------------------------ */
function matchLock(rel, locks) {
  const byKey = {};
  locks.forEach((l) => { byKey[l.feature] = l; });
  /* a specific feature first, then "everything" */
  for (const f of FEATURES) {
    if (f.key === 'all') continue;
    if (byKey[f.key] && f.re.test(rel)) return byKey[f.key];
  }
  return byKey.all || null;
}

async function gate(req, res, next) {
  try {
    const p = req.path || '';
    if (p.indexOf('/api/v1/') !== 0) return next();
    const rel = p.slice(7);
    if (EXEMPT.test(rel)) return next();
    const locks = await getLocks();
    if (!locks.length) return next();
    const hit = matchLock(rel, locks);
    if (!hit) return next();

    let v = parseInt(req.headers['x-app-version'], 10);
    if (!(v > 0)) {
      const c = claimsOf(req);
      if (!c) return next(); /* not signed in and no version sent: cannot tell, let it through */
      if (c.sessionId) {
        const sv = await sessionVersion(String(c.sessionId));
        if (sv == null) {
          if (await sessionIsNew(String(c.sessionId))) return next(); /* just signed in, the app has not said hello yet */
          v = 0;
        } else v = sv;
      } else v = 0;
    }
    if (v >= hit.min_version) return next();
    return res.status(426).json({
      success: false, error: 'UPDATE_REQUIRED', feature: hit.feature,
      minVersion: hit.min_version, yourVersion: v, message: hit.message || LOCK_MESSAGE
    });
  } catch (_) { return next(); }
}

/* ------------------------------ public routes ------------------------------ */
router.get('/app/version', async (req, res) => {
  try {
    const out = await publicPayload();
    out.yourVersion = parseInt(req.headers['x-app-version'], 10) || null;
    res.json(out);
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

router.post('/app/hello', async (req, res) => {
  try {
    const out = await publicPayload();
    const vc = parseInt(req.body && req.body.versionCode, 10) || parseInt(req.headers['x-app-version'], 10) || 0;
    const c = claimsOf(req);
    if (vc > 0 && c && c.sessionId) {
      await ensure();
      await run(
        'INSERT INTO app_session_versions (session_id, user_id, version_code, updated_at) VALUES ($1,$2,$3,$4) ON CONFLICT(session_id) DO UPDATE SET version_code=excluded.version_code, user_id=excluded.user_id, updated_at=excluded.updated_at',
        [String(c.sessionId), String(c.sub || ''), vc, nowIso()]
      );
      verCache.set(String(c.sessionId), { v: vc, at: Date.now() });
    }
    out.yourVersion = vc || null;
    res.json(out);
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

router.get('/app/update/download', async (req, res) => {
  try {
    const row = await getLatest();
    if (!row || !row.apk_key) return res.status(404).json({ success: false, error: 'NO_UPDATE' });
    const url = await require('../providers/b2').signedDownload(row.apk_key, 3600);
    res.redirect(302, url);
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});


/* GitHub build sends the finished APK here. Needs env UPDATEHUB_CI_KEY on the server. */
router.post('/app/ci-upload', express.raw({ type: '*/*', limit: '250mb' }), async (req, res) => {
  try {
    const want = String(process.env.UPDATEHUB_CI_KEY || (await getCiKey()));
    const got = String(req.headers['x-ci-key'] || '');
    const a = Buffer.from(want), b = Buffer.from(got);
    if (!want || a.length !== b.length || !crypto.timingSafeEqual(a, b)) return res.status(401).json({ success: false, error: 'Not allowed.' });
    const buf = Buffer.isBuffer(req.body) ? req.body : null;
    const up = await admin.upload(buf, String(req.query.name || 'connecto.apk'));
    if (up.error) return res.status(400).json({ success: false, error: up.error });
    await ensure();
    const vc = parseInt(req.query.versionCode, 10) || up.versionCode || 0;
    if (!(vc > 0)) return res.status(400).json({ success: false, error: 'No version number.' });
    const dup = (await query('SELECT id FROM app_releases WHERE version_code=$1 LIMIT 1', [vc])).rows[0];
    if (dup) return res.json({ success: true, note: 'already exists' });
    await run(
      "INSERT INTO app_releases (id, version_code, version_name, title, body, button_text, button_color, button_style, apk_key, apk_size, apk_sha256, status, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'draft',$12)",
      [uuidv4(), vc, s(req.query.versionName, 40) || up.versionName || String(vc), DEFAULTS.title, DEFAULTS.body, DEFAULTS.button_text, DEFAULTS.button_color, DEFAULTS.button_style, up.key, up.size, up.sha256, nowIso()]
    );
    dropCaches();
    res.json({ success: true, versionCode: vc, size: up.size });
  } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

router.get('/app/hub-ui.js', (req, res) => {
  try {
    const txt = fs.readFileSync(path.join(__dirname, 'updatehub-ui.client.js'), 'utf8');
    res.set('Content-Type', 'application/javascript; charset=utf-8');
    res.set('Cache-Control', 'no-cache');
    res.send(txt);
  } catch (e) { res.status(404).send('// not found'); }
});

/* ------------------------------ read the version out of an APK ------------------------------ */
function zipEntry(buf, wanted) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 70000); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) return null;
  const count = buf.readUInt16LE(eocd + 10);
  let off = buf.readUInt32LE(eocd + 16);
  for (let k = 0; k < count; k++) {
    if (buf.readUInt32LE(off) !== 0x02014b50) return null;
    const method = buf.readUInt16LE(off + 10);
    const csize = buf.readUInt32LE(off + 20);
    const nlen = buf.readUInt16LE(off + 28), elen = buf.readUInt16LE(off + 30), clen = buf.readUInt16LE(off + 32);
    const lho = buf.readUInt32LE(off + 42);
    const name = buf.toString('utf8', off + 46, off + 46 + nlen);
    if (name === wanted) {
      const ln = buf.readUInt16LE(lho + 26), le = buf.readUInt16LE(lho + 28);
      const data = buf.slice(lho + 30 + ln + le, lho + 30 + ln + le + csize);
      return method === 8 ? zlib.inflateRawSync(data) : data;
    }
    off += 46 + nlen + elen + clen;
  }
  return null;
}

function axmlManifest(b) {
  let off = b.readUInt16LE(2); /* skip the file header */
  let strings = [];
  while (off + 8 <= b.length) {
    const type = b.readUInt16LE(off), size = b.readUInt32LE(off + 4);
    if (size < 8) break;
    if (type === 0x0001) {
      const count = b.readUInt32LE(off + 8), flags = b.readUInt32LE(off + 16), start = b.readUInt32LE(off + 20);
      const utf8 = (flags & 0x100) !== 0;
      for (let i = 0; i < count; i++) {
        let p = off + start + b.readUInt32LE(off + 28 + 4 * i);
        if (utf8) {
          let l = b[p++]; if (l & 0x80) p++;       /* characters */
          let bl = b[p++]; if (bl & 0x80) { bl = ((bl & 0x7f) << 8) | b[p++]; }
          strings.push(b.toString('utf8', p, p + bl));
        } else {
          let l = b.readUInt16LE(p); p += 2; if (l & 0x8000) { l = ((l & 0x7fff) << 16) | b.readUInt16LE(p); p += 2; }
          strings.push(b.toString('utf16le', p, p + l * 2));
        }
      }
    } else if (type === 0x0102) {
      const name = strings[b.readUInt32LE(off + 20)];
      if (name === 'manifest') {
        const astart = b.readUInt16LE(off + 24), asize = b.readUInt16LE(off + 26) || 20, acount = b.readUInt16LE(off + 28);
        const out = {};
        for (let i = 0; i < acount; i++) {
          const a = off + 16 + astart + i * asize;
          const an = strings[b.readUInt32LE(a + 4)];
          const raw = b.readUInt32LE(a + 8);
          const dtype = b[a + 15];
          const data = b.readUInt32LE(a + 16);
          if (an === 'versionCode') out.versionCode = data >>> 0;
          if (an === 'versionName') out.versionName = raw !== 0xffffffff ? strings[raw] : (dtype === 3 ? strings[data] : String(data));
          if (an === 'package') out.packageName = raw !== 0xffffffff ? strings[raw] : '';
        }
        return out;
      }
    }
    off += size;
  }
  return {};
}

function readApkVersion(buf) {
  try {
    const m = zipEntry(buf, 'AndroidManifest.xml');
    if (!m) return {};
    return axmlManifest(m);
  } catch (_) { return {}; }
}

/* ------------------------------ admin side ------------------------------ */
const COLOR_NAMES = { blue: '#1877F2', green: '#31A24C', red: '#E41E3F', orange: '#F5A623', black: '#1A1A1A', purple: '#7B2FF7', pink: '#E4405F' };
function cleanColor(c) {
  const k = String(c || '').trim();
  if (COLOR_NAMES[k.toLowerCase()]) return COLOR_NAMES[k.toLowerCase()];
  return /^#[0-9a-f]{6}$/i.test(k) ? k.toUpperCase() : DEFAULTS.button_color;
}
function cleanStyle(x) { return ['bold', 'italic', 'bolditalic', 'normal'].indexOf(x) >= 0 ? x : DEFAULTS.button_style; }

async function isCfg(b2) { const c = b2.configured; return !!(typeof c === 'function' ? await c.call(b2) : c); }

const admin = {
  features() { return FEATURES.map((f) => ({ key: f.key, label: f.label })); },

  async summary() {
    await ensure();
    const rel = (await query('SELECT * FROM app_releases ORDER BY version_code DESC, created_at DESC LIMIT 30')).rows;
    const locks = (await query('SELECT feature, min_version, message, created_at FROM app_locks ORDER BY feature')).rows;
    const since = new Date(Date.now() - 7 * 86400000).toISOString();
    const vers = (await query('SELECT version_code, COUNT(*) AS n FROM app_session_versions WHERE updated_at >= $1 GROUP BY version_code ORDER BY version_code DESC LIMIT 12', [since])).rows;
    let b2ok = false;
    try { b2ok = await isCfg(require('../providers/b2')); } catch (_) { }
    const label = {}; FEATURES.forEach((f) => { label[f.key] = f.label; });
    return {
      latest: shapeRelease(await (async () => { dropCaches(); return getLatest(); })()),
      releases: rel.map((r) => Object.assign(shapeRelease(r), { status: r.status })),
      locks: locks.map((l) => ({ feature: l.feature, label: label[l.feature] || l.feature, minVersion: Number(l.min_version), message: l.message || '' })),
      features: admin.features(),
      versions: vers.map((v) => ({ versionCode: Number(v.version_code), sessions: Number(v.n) })),
      defaults: { title: DEFAULTS.title, body: DEFAULTS.body, lockMessage: LOCK_MESSAGE, buttonText: DEFAULTS.button_text, buttonColor: DEFAULTS.button_color },
      storage: b2ok,
      ciKey: await getCiKey()
    };
  },

  async upload(buf, name) {
    if (!buf || !buf.length) return { error: 'The file is empty.' };
    if (buf.length > 240 * 1024 * 1024) return { error: 'The file is too big (240 MB limit).' };
    if (buf.readUInt32LE(0) !== 0x04034b50) return { error: 'This is not an APK file.' };
    const b2 = require('../providers/b2');
    if (!(await isCfg(b2))) return { error: 'File storage (B2) is not set up on the server.' };
    const sha = crypto.createHash('sha256').update(buf).digest('hex');
    const info = readApkVersion(buf);
    const safe = s(name, 80).replace(/[^A-Za-z0-9._-]/g, '_') || 'connecto.apk';
    const key = 'app-updates/' + Date.now() + '-' + safe;
    await b2.upload(key, buf, 'application/vnd.android.package-archive');
    return { key, size: buf.length, sha256: sha, versionCode: info.versionCode || null, versionName: info.versionName || null, packageName: info.packageName || null };
  },

  async release(b, adminId) {
    await ensure();
    const vc = parseInt(b.versionCode, 10);
    if (!(vc > 0 && vc < 100000000)) return { error: 'Type the version number (a whole number, like 47).' };
    const key = b.testOnly ? '' : s(b.key, 300);
    if (!b.testOnly && key.indexOf('app-updates/') !== 0) return { error: 'Upload the APK file first (or use Publish test without a file).' };
    const dup = (await query('SELECT id FROM app_releases WHERE version_code=$1 LIMIT 1', [vc])).rows[0];
    if (dup) return { error: 'Version ' + vc + ' was already released. Use a higher version number.' };
    const id = uuidv4();
    await run(
      "INSERT INTO app_releases (id, version_code, version_name, title, body, button_text, button_color, button_style, apk_key, apk_size, apk_sha256, status, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'live',$12)",
      [id, vc, s(b.versionName, 40) || String(vc), s(b.title, 80) || DEFAULTS.title, s(b.body, 400) || DEFAULTS.body,
        s(b.buttonText, 24) || DEFAULTS.button_text, cleanColor(b.buttonColor), cleanStyle(b.buttonStyle),
        key, Number(b.size) || 0, s(b.sha256, 80), nowIso()]
    );
    dropCaches();
    return { id };
  },

  async publishDraft(id) {
    await ensure();
    const r = (await query('SELECT id FROM app_releases WHERE id=$1', [id])).rows[0];
    if (!r) return { error: 'Release not found.' };
    await run("UPDATE app_releases SET status='live' WHERE id=$1", [id]);
    dropCaches();
    return { ok: true };
  },

  async editText(id, b) {
    await ensure();
    const r = (await query('SELECT id FROM app_releases WHERE id=$1', [id])).rows[0];
    if (!r) return { error: 'Release not found.' };
    await run('UPDATE app_releases SET title=$1, body=$2, button_text=$3, button_color=$4, button_style=$5 WHERE id=$6',
      [s(b.title, 80) || DEFAULTS.title, s(b.body, 400) || DEFAULTS.body, s(b.buttonText, 24) || DEFAULTS.button_text, cleanColor(b.buttonColor), cleanStyle(b.buttonStyle), id]);
    dropCaches();
    return { ok: true };
  },

  async removeRelease(id) {
    await ensure();
    const r = (await query('SELECT apk_key FROM app_releases WHERE id=$1', [id])).rows[0];
    if (!r) return { error: 'Release not found.' };
    await run('DELETE FROM app_releases WHERE id=$1', [id]);
    try { if (r.apk_key) await require('../providers/b2').remove(r.apk_key); } catch (_) { }
    dropCaches();
    return { ok: true };
  },

  async lock(features, minVersion, message) {
    await ensure();
    const list = (Array.isArray(features) ? features : []).map(String).filter((k) => FEATURE_KEYS.indexOf(k) >= 0);
    if (!list.length) return { error: 'Pick at least one part of the app to lock.' };
    const mv = parseInt(minVersion, 10);
    if (!(mv > 0)) return { error: 'Type the version number. Older versions than this get locked.' };
    const latest = await (async () => { dropCaches(); return getLatest(); })();
    if (!latest) return { error: 'Upload and publish an APK first, so locked users have something to update to.' };
    if (mv > Number(latest.version_code)) return { error: 'The lock version (' + mv + ') is higher than your newest published APK (' + latest.version_code + '). Users could never update. Publish that APK first.' };
    const msg = s(message, 300) || LOCK_MESSAGE;
    for (const k of list) {
      await run('INSERT INTO app_locks (feature, min_version, message, created_at) VALUES ($1,$2,$3,$4) ON CONFLICT(feature) DO UPDATE SET min_version=excluded.min_version, message=excluded.message', [k, mv, msg, nowIso()]);
    }
    dropCaches();
    return { ok: true, count: list.length };
  },

  async unlock(features) {
    await ensure();
    const list = (Array.isArray(features) ? features : []).map(String).filter((k) => FEATURE_KEYS.indexOf(k) >= 0);
    for (const k of list) await run('DELETE FROM app_locks WHERE feature=$1', [k]);
    dropCaches();
    return { ok: true, count: list.length };
  },

  async unlockAll() {
    await ensure();
    await run('DELETE FROM app_locks');
    dropCaches();
    return { ok: true };
  },

  rawBody: express.raw({ type: '*/*', limit: '250mb' })
};

module.exports = { router, gate, admin, readApkVersion, FEATURES };
