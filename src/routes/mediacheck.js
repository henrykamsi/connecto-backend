/**
 * mediacheck.js -- one public, read-only check that says why videos do not play  [MEDIACHECK]
 * GET /api/v1/app/media-check
 * It signs the newest videos exactly like the app feed does, asks Backblaze for the first bytes,
 * and reports the answer. It never returns any link, key or personal data.
 */
const express = require('express');
const { query } = require('../db');
const router = express.Router();

async function rows(sql, p) { try { return (await query(sql, p || [])).rows || []; } catch (_) { return null; } }

router.get('/app/media-check', async (req, res) => {
  const out = { success: true, server_time: new Date().toISOString(), uptime_seconds: Math.round(process.uptime()), memory_mb: Math.round(process.memoryUsage().rss / 1048576), node: process.version, videos: [], presence: {}, verdict: [] };
  try {
    let b2 = null;
    try { b2 = require('../providers/b2'); } catch (e) { out.verdict.push('Backblaze helper not found: ' + e.message); }
    let list = await rows("SELECT storage_key FROM media WHERE type LIKE 'video%' AND deleted_at IS NULL ORDER BY rowid DESC LIMIT 4");
    if (!list) list = await rows("SELECT storage_key FROM media WHERE type LIKE 'video%' AND deleted_at IS NULL LIMIT 4");
    list = list || [];
    if (!list.length) out.verdict.push('No video found in the media table.');
    for (const m of list) {
      const item = { signed: false, status: null, ok: false, content_type: null, error: null };
      try {
        let url = String(m.storage_key || '');
        if (url.indexOf('http') !== 0) { url = await b2.signedDownload(url, 300); item.signed = true; }
        const t0 = Date.now();
        const r = await fetch(url, { headers: { Range: 'bytes=0-1023' } });
        item.status = r.status; item.ok = r.status === 200 || r.status === 206; item.content_type = r.headers.get('content-type'); item.ms = Date.now() - t0;
        if (!item.ok) item.error = String(await r.text()).slice(0, 300);
      } catch (e) { item.error = String(e.message || e).slice(0, 200); }
      out.videos.push(item);
    }
    const bad = out.videos.filter((v) => !v.ok);
    if (out.videos.length && !bad.length) out.verdict.push('Backblaze is serving videos fine. The problem is inside the app (expired link or player).');
    for (const v of bad) {
      const e = (v.error || '').toLowerCase();
      if (v.status === 403 && /cap|bandwidth|download_cap/.test(e)) out.verdict.push('Backblaze DOWNLOAD CAP reached. Open Backblaze > Caps & Alerts and raise the daily download cap, or wait for the daily reset.');
      else if (v.status === 401 || v.status === 403) out.verdict.push('Backblaze refused the link (' + v.status + '). The B2 key may be wrong, expired or rotated.');
      else if (v.status === 404) out.verdict.push('A video file is missing in the bucket (404).');
      else if (v.status == null) out.verdict.push('Could not reach Backblaze from the server: ' + v.error);
      else out.verdict.push('Backblaze answered ' + v.status + ': ' + v.error);
    }
    out.verdict = Array.from(new Set(out.verdict));
    const s = await rows('SELECT last_seen_at FROM sessions WHERE revoked_at IS NULL ORDER BY last_seen_at DESC LIMIT 300');
    if (s) {
      const now = Date.now(); let m1 = 0, m30 = 0, newest = null;
      for (const r of s) { const t = new Date(String(r.last_seen_at).replace(' ', 'T') + (/[zZ]|[+-]\d\d:?\d\d$/.test(String(r.last_seen_at)) ? '' : 'Z')).getTime(); if (isNaN(t)) continue; if (newest == null || t > newest) newest = t; if (now - t < 60000) m1++; if (now - t < 1800000) m30++; }
      out.presence = { sessions_seen_last_minute: m1, sessions_seen_last_30_min: m30, newest_seen: newest ? new Date(newest).toISOString() : null };
    }
    if (out.uptime_seconds < 600) out.verdict.push('The server restarted only ' + Math.round(out.uptime_seconds / 60) + ' minutes ago. Restarts drop every live connection, so everyone shows offline for a while.');
  } catch (e) { out.success = false; out.error = String(e.message || e); }
  res.json(out);
});

module.exports = { router };
