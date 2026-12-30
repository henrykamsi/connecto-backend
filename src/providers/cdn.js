/**
 * cdn.js -- Gcore CDN in front of Backblaze, with a monthly limit and a fallback  [CDN]
 *  - when the CDN is ON and under the monthly limit, video links point to the CDN (permanent, cached near the user)
 *  - when it is OFF, over the limit, or the key is private (chat), the normal Backblaze link is used
 *  - the usage is an ESTIMATE: links given out x the average video size you set. Gcore's own dashboard is the exact number.
 */
const { query, run } = require('../db');

const DEFAULTS = { cdn_on: '0', cdn_base: '', cdn_limit_gb: '900', cdn_avg_mb: '8' };
const VIDEO = /\.(mp4|m4v|mov|webm|3gp|mkv)(\?.*)?$/i;

let ready = null;
function ensure() {
  if (!ready) {
    ready = (async () => {
      await run('CREATE TABLE IF NOT EXISTS cdn_settings (k TEXT PRIMARY KEY, v TEXT)');
      await run('CREATE TABLE IF NOT EXISTS cdn_usage (month TEXT PRIMARY KEY, links INTEGER NOT NULL DEFAULT 0)');
    })().catch((e) => { ready = null; throw e; });
  }
  return ready;
}
let cache = { at: 0, v: null };
async function settings() {
  if (cache.v && Date.now() - cache.at < 5000) return cache.v;
  await ensure();
  const r = await query('SELECT k, v FROM cdn_settings');
  const out = Object.assign({}, DEFAULTS);
  (r.rows || []).forEach((x) => { if (x.k in DEFAULTS) out[x.k] = String(x.v == null ? '' : x.v); });
  cache = { at: Date.now(), v: out };
  return out;
}
const month = () => new Date().toISOString().slice(0, 7);

/* links given out this month: kept in memory, saved every 30 seconds */
let mem = { month: '', links: 0, saved: 0, loaded: false };
async function load() {
  const m = month();
  if (mem.loaded && mem.month === m) return;
  await ensure();
  const r = await query('SELECT links FROM cdn_usage WHERE month=$1 LIMIT 1', [m]);
  const n = r.rows && r.rows[0] ? Number(r.rows[0].links || 0) : 0;
  mem = { month: m, links: n, saved: n, loaded: true };
}
async function flush() {
  try {
    if (!mem.loaded || mem.links === mem.saved) return;
    const n = mem.links;
    await run('INSERT INTO cdn_usage (month, links) VALUES ($1,$2) ON CONFLICT(month) DO UPDATE SET links=excluded.links', [mem.month, n]);
    mem.saved = n;
  } catch (e) { /* try again next time */ }
}
const timer = setInterval(flush, 30000); if (timer.unref) timer.unref();

const estGb = (links, avgMb) => (links * avgMb) / 1000;
const num = (v, d) => { const n = Number(v); return isFinite(n) && n > 0 ? n : d; };

/* the link for one file, or null when the normal Backblaze link must be used */
async function urlFor(key) {
  const k = String(key || '');
  if (!k || k.indexOf('http') === 0 || k.indexOf('chat/') === 0 || !VIDEO.test(k)) return null;
  const S = await settings();
  if (S.cdn_on !== '1' || !/^https:\/\/[^/\s]+$/.test(S.cdn_base)) return null;
  await load();
  if (mem.month !== month()) { mem.loaded = false; await load(); }
  if (estGb(mem.links, num(S.cdn_avg_mb, 8)) >= num(S.cdn_limit_gb, 900)) return null;
  mem.links += 1;
  return S.cdn_base + '/' + k.split('/').map(encodeURIComponent).join('/');
}

/* [SCAN] checks the newest videos through the CDN and straight from Backblaze */
async function b2Status(creds, key) {
  try {
    const crypto = require('crypto');
    const ep = String(creds.endpoint || '').replace(/^https?:\/\//, '').replace(/\/+$/, '');
    let region = String(creds.region || '');
    if (!region) { const m = ep.match(/s3\.([^.]+)\.backblazeb2\.com/); region = m ? m[1] : 'auto'; }
    const enc = (s) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
    const hm = (k, d) => crypto.createHmac('sha256', k).update(d).digest();
    const sha = (d) => crypto.createHash('sha256').update(d).digest('hex');
    const amz = new Date().toISOString().replace(/[:-]|\.\d{3}/g, '');
    const date = amz.slice(0, 8);
    const empty = sha('');
    const hd = { host: ep, range: 'bytes=0-0', 'x-amz-content-sha256': empty, 'x-amz-date': amz };
    const names = Object.keys(hd).sort();
    const path = '/' + creds.bucket + '/' + key;
    const canonPath = path.split('/').map(enc).join('/');
    const creq = ['GET', canonPath, '', names.map((n) => n + ':' + hd[n] + '\n').join(''), names.join(';'), empty].join('\n');
    const scope = date + '/' + region + '/s3/aws4_request';
    const sts = ['AWS4-HMAC-SHA256', amz, scope, sha(creq)].join('\n');
    const kk = hm(hm(hm(hm('AWS4' + creds.applicationKey, date), region), 's3'), 'aws4_request');
    const sig = crypto.createHmac('sha256', kk).update(sts).digest('hex');
    const headers = { Range: hd.range, 'x-amz-content-sha256': empty, 'x-amz-date': amz, Authorization: 'AWS4-HMAC-SHA256 Credential=' + creds.keyId + '/' + scope + ', SignedHeaders=' + names.join(';') + ', Signature=' + sig };
    const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), 15000);
    try { const r = await fetch('https://' + ep + canonPath, { headers, signal: ctl.signal }); await r.arrayBuffer(); return r.status; } finally { clearTimeout(t); }
  } catch (e) { return 'ERR'; }
}
async function cdnStatus(base, key) {
  try {
    const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), 15000);
    try { const r = await fetch(base + '/' + key.split('/').map(encodeURIComponent).join('/'), { headers: { Range: 'bytes=0-0' }, signal: ctl.signal }); await r.arrayBuffer(); return r.status; } finally { clearTimeout(t); }
  } catch (e) { return 'ERR'; }
}

/* [HIDE] hides posts whose video file is missing from Backblaze (never deletes; can be undone) */
let hideReady = null;
function ensureHide() {
  if (!hideReady) hideReady = run('CREATE TABLE IF NOT EXISTS cdn_hidden (post_id TEXT PRIMARY KEY, media_id TEXT, storage_key TEXT, hidden_at TEXT DEFAULT CURRENT_TIMESTAMP)').catch((e) => { hideReady = null; throw e; });
  return hideReady;
}
async function autoOn() {
  try { await ensure(); const r = await query("SELECT v FROM cdn_settings WHERE k='auto_hide' LIMIT 1"); return !(r.rows && r.rows[0] && String(r.rows[0].v) === '0'); } catch (_) { return true; }
}
async function hiddenCount() {
  try { await ensureHide(); const r = await query('SELECT COUNT(*) AS c FROM cdn_hidden'); return Number(r.rows[0].c || 0); } catch (_) { return 0; }
}
const seenOk = new Set();
async function hideMissing(opts) {
  opts = opts || {};
  let creds = null;
  try { creds = await require('./b2').getB2Creds(); } catch (_) { creds = null; }
  if (!(creds && creds.endpoint && creds.bucket && creds.keyId && creds.applicationKey)) return { checked: 0, hidden: 0, note: 'Could not read your Backblaze key.' };
  await ensureHide();
  const where = opts.recent ? " AND m.created_at < datetime('now','-15 minutes') AND m.created_at > datetime('now','-2 days')" : " AND (m.created_at IS NULL OR m.created_at < datetime('now','-5 minutes'))";
  const rows = (await query("SELECT m.id AS media_id, m.post_id AS post_id, m.storage_key AS storage_key FROM media m JOIN posts p ON p.id = m.post_id WHERE m.type LIKE 'video%' AND m.deleted_at IS NULL AND p.deleted_at IS NULL" + where + ' ORDER BY m.rowid DESC LIMIT ' + (opts.limit || 200))).rows;
  const list = rows.filter((r) => r.storage_key && !/^https?:\/\//i.test(r.storage_key) && String(r.storage_key).indexOf('chat/') !== 0 && !(opts.recent && seenOk.has(String(r.storage_key))));
  let i = 0, hidden = 0;
  async function worker() {
    while (i < list.length) {
      const r = list[i++];
      const s = await b2Status(creds, String(r.storage_key));
      if (s === 404) {
        await run('UPDATE posts SET deleted_at=CURRENT_TIMESTAMP WHERE id=$1 AND deleted_at IS NULL', [r.post_id]);
        await run('INSERT INTO cdn_hidden (post_id, media_id, storage_key) VALUES ($1,$2,$3) ON CONFLICT(post_id) DO NOTHING', [r.post_id, r.media_id, r.storage_key]);
        hidden++;
      } else if (s === 200 || s === 206) seenOk.add(String(r.storage_key));
    }
  }
  await Promise.all([worker(), worker(), worker(), worker()]);
  return { checked: list.length, hidden };
}
const hideTimer = setInterval(async () => { try { if (await autoOn()) await hideMissing({ recent: true, limit: 50 }); } catch (_) { } }, 600000);
if (hideTimer.unref) hideTimer.unref();

const admin = {
  async get() {
    const S = await settings();
    await load();
    const used = estGb(mem.links, num(S.cdn_avg_mb, 8));
    return { auto_hide: await autoOn(), settings: S, usage: { month: mem.month, links: mem.links, est_gb: Math.round(used * 10) / 10, limit_gb: num(S.cdn_limit_gb, 900), over: used >= num(S.cdn_limit_gb, 900) } };
  },
  async save(b) {
    await ensure();
    const out = {};
    for (const k of Object.keys(DEFAULTS)) {
      if (b[k] === undefined) continue;
      let v = b[k];
      if (k === 'cdn_on') v = (v === true || v === '1' || v === 1 || v === 'true') ? '1' : '0';
      else if (k === 'cdn_base') { v = String(v == null ? '' : v).trim().replace(/\/+$/, ''); if (v !== '' && !/^https:\/\/[A-Za-z0-9.-]+$/.test(v)) return { error: 'The CDN address must look like https://connectocdn.gcorecdn.com' }; }
      else { const n = Number(v); if (!isFinite(n) || n <= 0 || n > 1000000) return { error: 'Type a number bigger than 0.' }; v = String(n); }
      out[k] = v;
    }
    for (const k of Object.keys(out)) await run('INSERT INTO cdn_settings (k, v) VALUES ($1,$2) ON CONFLICT(k) DO UPDATE SET v=excluded.v', [k, out[k]]);
    cache = { at: 0, v: null };
    return { changed: out };
  },
  async resetUsage() { await load(); mem.links = 0; await flush(); await run('INSERT INTO cdn_usage (month, links) VALUES ($1,0) ON CONFLICT(month) DO UPDATE SET links=0', [mem.month]); mem.saved = 0; return {}; },
  /* [HIDE] manual hide, undo, and the automatic switch */
  async hide() { const r = await hideMissing({ limit: 200 }); return { ok: true, checked: r.checked, hidden: r.hidden, note: r.note || '', hidden_total: await hiddenCount() }; },
  async unhide() {
    await ensureHide();
    const rows = (await query('SELECT post_id FROM cdn_hidden')).rows;
    for (const r of rows) await run('UPDATE posts SET deleted_at=NULL WHERE id=$1', [r.post_id]);
    await run('DELETE FROM cdn_hidden');
    return { ok: true, restored: rows.length };
  },
  async setAuto(on) { await ensure(); await run('INSERT INTO cdn_settings (k, v) VALUES ($1,$2) ON CONFLICT(k) DO UPDATE SET v=excluded.v', ['auto_hide', on ? '1' : '0']); return { auto_hide: !!on }; },
  /* [SCAN] looks at the newest videos: does the CDN have them, and does Backblaze have them? */
  async scan() {
    const S = await settings();
    const base = /^https:\/\/[^/\s]+$/.test(S.cdn_base) ? S.cdn_base : '';
    let rows = [];
    try { rows = (await query("SELECT storage_key FROM media WHERE type LIKE 'video%' AND deleted_at IS NULL ORDER BY rowid DESC LIMIT 40")).rows; } catch (e) { return { ok: false, message: 'Could not read the list of videos.' }; }
    let creds = null;
    try { creds = await require('./b2').getB2Creds(); } catch (_) { creds = null; }
    const haveB2 = !!(creds && creds.endpoint && creds.bucket && creds.keyId && creds.applicationKey);
    const list = rows.map((r) => String(r.storage_key || '')).filter((k) => k && !/^https?:\/\//i.test(k) && k.indexOf('chat/') !== 0);
    const out = []; let i = 0;
    async function worker() { while (i < list.length) { const k = list[i++]; const c = base ? await cdnStatus(base, k) : '-'; const b = haveB2 ? await b2Status(creds, k) : '-'; out.push({ k, c, b }); } }
    await Promise.all([worker(), worker(), worker(), worker()]);
    const good = (s) => s === 200 || s === 206;
    const n = (f) => out.filter(f).length;
    const s = { total: out.length, cdn_ok: n((o) => good(o.c)), b2_ok: n((o) => good(o.b)), both_missing: n((o) => o.c === 404 && o.b === 404), cdn_only_missing: n((o) => o.c === 404 && good(o.b)), b2_blocked: n((o) => o.b === 403), cdn_other: n((o) => o.c !== '-' && !good(o.c) && o.c !== 404) };
    const msg = [];
    if (!haveB2) msg.push('Could not read your Backblaze key from the Credentials tab, so only the CDN was checked.');
    if (s.cdn_only_missing) msg.push(s.cdn_only_missing + ' video(s) exist in Backblaze but the CDN says 404. Gcore may have saved an old 404: in Gcore do Purge, Purge all, wait 5 minutes and check again.');
    if (s.both_missing) msg.push(s.both_missing + ' video(s) are not in your Backblaze bucket at all (deleted or never finished uploading). No CDN can play them.');
    if (s.b2_blocked) msg.push(s.b2_blocked + ' video(s) were refused by Backblaze (403). Check the daily caps in Backblaze Caps and Alerts.');
    if (s.cdn_other) msg.push(s.cdn_other + ' video(s) got another CDN error. Press Test the CDN.');
    if (!msg.length) msg.push('All checked videos are fine.');
    const bad = out.filter((o) => !(good(o.c) && (good(o.b) || o.b === '-'))).slice(0, 15).map((o) => ({ key: o.k.length > 46 ? '...' + o.k.slice(-43) : o.k, cdn: o.c, b2: o.b }));
    return { ok: true, summary: s, messages: msg, bad, hidden: await hiddenCount() };
  },
  /* asks the CDN for the first bytes of the newest video, so you can see if it works */
  async test() {
    const S = await settings();
    if (!/^https:\/\/[^/\s]+$/.test(S.cdn_base)) return { ok: false, message: 'Type the CDN address first and press Save.' };
    let r = null;
    try { r = await query("SELECT storage_key FROM media WHERE type LIKE 'video%' AND deleted_at IS NULL ORDER BY rowid DESC LIMIT 1"); } catch (e) { r = null; }
    const key = r && r.rows && r.rows[0] ? String(r.rows[0].storage_key || '') : '';
    if (!key) return { ok: false, message: 'No video found to test with.' };
    const url = S.cdn_base + '/' + key.split('/').map(encodeURIComponent).join('/');
    const out = { ok: false, url_checked: S.cdn_base + '/(newest video)' };
    try {
      const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), 15000);
      const t0 = Date.now();
      const res = await fetch(url, { headers: { Range: 'bytes=0-1023' }, signal: ctl.signal }); clearTimeout(t);
      const buf = await res.arrayBuffer();
      out.status = res.status; out.ms = Date.now() - t0; out.bytes = buf.byteLength;
      out.cache = res.headers.get('cache') || res.headers.get('x-cache') || '';
      out.ok = res.status === 200 || res.status === 206;
      out.message = out.ok ? 'The CDN serves your video.' : (res.status === 403 ? 'The CDN answered 403. Gcore cannot read the bucket: check the key and bucket name in Gcore.' : res.status === 404 ? 'The CDN answered 404. The file path does not match the bucket. Tell me and I will fix the path.' : 'The CDN answered ' + res.status + '. If you just created it, wait 15 minutes and test again.');
    } catch (e) { out.message = 'Could not reach the CDN: ' + (e && e.message) + '. If you just created it, wait 15 minutes.'; }
    return out;
  }
};
module.exports = { urlFor, admin, settings };
