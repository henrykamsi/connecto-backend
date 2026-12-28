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

const admin = {
  async get() {
    const S = await settings();
    await load();
    const used = estGb(mem.links, num(S.cdn_avg_mb, 8));
    return { settings: S, usage: { month: mem.month, links: mem.links, est_gb: Math.round(used * 10) / 10, limit_gb: num(S.cdn_limit_gb, 900), over: used >= num(S.cdn_limit_gb, 900) } };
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
