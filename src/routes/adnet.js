/**
 * adnet.js  --  Connecto ad networks (Google AdMob + Unity Ads)  [ADNET]
 *
 *  - switch AdMob and Unity on or off from the dashboard (off means it never shows)
 *  - choose how often each one shows (70/30, 50/50, anything), for all ad types or one ad type
 *  - fallback: when the chosen network has no ad, the app tries the other one
 *  - the app reads one public config (no secrets in it) and reports shows and fills,
 *    so the dashboard shows the real fill rate of each network
 */
const express = require('express');
const jwt = require('jsonwebtoken');
const env = require('../config/env');
const { query, run } = require('../db');

const router = express.Router();
const FORMATS = ['interstitial', 'rewarded', 'banner'];
const EVENTS = ['request', 'filled', 'failed', 'shown', 'reward'];
const NETS = ['admob', 'unity'];

const DEFAULTS = {
  admob_on: '1', unity_on: '1', admob_pct: '70', fallback: '1',
  interstitial_admob_pct: '', rewarded_admob_pct: '', banner_admob_pct: '',
  unity_game_id: '', unity_test_mode: '0',
  unity_banner_id: 'Banner_Android', unity_interstitial_id: 'Interstitial_Android', unity_rewarded_id: 'Rewarded_Android'
};

let ready = null;
function ensure() {
  if (!ready) {
    ready = (async () => {
      await run('CREATE TABLE IF NOT EXISTS ad_net_settings (k TEXT PRIMARY KEY, v TEXT)');
      await run('CREATE TABLE IF NOT EXISTS ad_net_stats (day TEXT NOT NULL, network TEXT NOT NULL, format TEXT NOT NULL, event TEXT NOT NULL, n INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (day, network, format, event))');
    })().catch((e) => { ready = null; throw e; });
  }
  return ready;
}
let cache = { at: 0, v: null };
async function settings() {
  if (cache.v && Date.now() - cache.at < 5000) return cache.v;
  await ensure();
  const r = await query('SELECT k, v FROM ad_net_settings');
  const out = Object.assign({}, DEFAULTS);
  (r.rows || []).forEach((x) => { if (x.k in DEFAULTS) out[x.k] = String(x.v == null ? '' : x.v); });
  cache = { at: Date.now(), v: out };
  return out;
}
const clamp = (n, a, b) => Math.min(b, Math.max(a, n));

/* what the app actually does, worked out once on the server so the app stays simple */
function effective(S) {
  const admobOn = S.admob_on === '1';
  const unityReady = S.unity_on === '1' && /^[A-Za-z0-9]{4,20}$/.test(S.unity_game_id || '');
  const split = {};
  FORMATS.forEach((f) => {
    let a;
    if (admobOn && unityReady) {
      const raw = S[f + '_admob_pct'];
      const v = raw !== '' && isFinite(Number(raw)) ? Number(raw) : Number(S.admob_pct);
      a = clamp(Math.round(isFinite(v) ? v : 70), 0, 100);
    } else if (admobOn) a = 100;
    else if (unityReady) a = 0;
    else a = -1;
    split[f] = a < 0 ? { admob: 0, unity: 0 } : { admob: a, unity: 100 - a };
  });
  return { admobOn, unityReady, split };
}

async function publicConfig() {
  const S = await settings();
  const E = effective(S);
  return {
    success: true,
    admob_on: E.admobOn,
    unity_on: E.unityReady,
    unity: { game_id: S.unity_game_id, test_mode: S.unity_test_mode === '1', banner: S.unity_banner_id, interstitial: S.unity_interstitial_id, rewarded: S.unity_rewarded_id },
    split: E.split,
    fallback: S.fallback === '1',
    native_admob: E.admobOn
  };
}

function wrap(fn) { return (req, res, next) => Promise.resolve(fn(req, res, next)).catch((e) => { console.error('[ADNET]', req.path, e && e.message); if (!res.headersSent) res.status(500).json({ success: false, error: 'SERVER_ERROR' }); }); }

/* ---------------------------- app routes ---------------------------- */
router.get('/app/ad-networks', wrap(async (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json(await publicConfig());
}));

/* the app sends counts in batches: { events: [ { network, format, event, n } ] } */
router.post('/app/ad-networks/events', wrap(async (req, res) => {
  try {
    const h = String(req.headers.authorization || '');
    if (!h.startsWith('Bearer ')) return res.status(401).json({ success: false, error: 'AUTH_REQUIRED' });
    jwt.verify(h.slice(7), env.jwt.secret);
  } catch (e) { return res.status(401).json({ success: false, error: 'INVALID_SESSION' }); }
  await ensure();
  const list = Array.isArray(req.body && req.body.events) ? req.body.events.slice(0, 40) : [];
  const day = new Date().toISOString().slice(0, 10);
  let saved = 0;
  for (const e of list) {
    const net = String(e && e.network || ''), fmt = String(e && e.format || ''), ev = String(e && e.event || '');
    const n = clamp(Math.floor(Number(e && e.n) || 1), 1, 200);
    if (NETS.indexOf(net) < 0 || FORMATS.concat(['native']).indexOf(fmt) < 0 || EVENTS.indexOf(ev) < 0) continue;
    await run('INSERT INTO ad_net_stats (day, network, format, event, n) VALUES ($1,$2,$3,$4,$5) ON CONFLICT(day, network, format, event) DO UPDATE SET n = n + excluded.n', [day, net, fmt, ev, n]);
    saved++;
  }
  res.json({ success: true, saved });
}));

/* ---------------------------- dashboard ---------------------------- */
async function statsSince(day) {
  const r = await query('SELECT network, format, event, SUM(n) AS n FROM ad_net_stats WHERE day >= $1 GROUP BY network, format, event', [day]);
  const map = {};
  (r.rows || []).forEach((x) => {
    const k = x.network + '|' + x.format;
    map[k] = map[k] || { network: x.network, format: x.format, request: 0, filled: 0, failed: 0, shown: 0, reward: 0 };
    map[k][x.event] = Number(x.n || 0);
  });
  return Object.keys(map).sort().map((k) => map[k]);
}

const BOOL = ['admob_on', 'unity_on', 'fallback', 'unity_test_mode'];
const PCT = ['admob_pct'];
const PCT_OPT = ['interstitial_admob_pct', 'rewarded_admob_pct', 'banner_admob_pct'];
const IDS = ['unity_banner_id', 'unity_interstitial_id', 'unity_rewarded_id'];

const admin = {
  async get() {
    const S = await settings();
    const today = new Date().toISOString().slice(0, 10);
    const week = new Date(Date.now() - 6 * 86400000).toISOString().slice(0, 10);
    return { settings: S, effective: effective(S), today: await statsSince(today), week: await statsSince(week) };
  },
  async save(b) {
    await ensure();
    const out = {};
    for (const k of Object.keys(DEFAULTS)) {
      if (b[k] === undefined) continue;
      let v = b[k];
      if (BOOL.indexOf(k) >= 0) { v = (v === true || v === '1' || v === 1 || v === 'true') ? '1' : '0'; }
      else if (PCT.indexOf(k) >= 0) { const n = Math.round(Number(v)); if (!isFinite(n) || n < 0 || n > 100) return { error: 'The percentage must be a number from 0 to 100.' }; v = String(n); }
      else if (PCT_OPT.indexOf(k) >= 0) { v = String(v == null ? '' : v).trim(); if (v !== '') { const n = Math.round(Number(v)); if (!isFinite(n) || n < 0 || n > 100) return { error: 'Each percentage must be empty or a number from 0 to 100.' }; v = String(n); } }
      else if (k === 'unity_game_id') { v = String(v == null ? '' : v).trim(); if (!/^[A-Za-z0-9]{0,20}$/.test(v)) return { error: 'The Unity Game ID uses letters and numbers only.' }; }
      else if (IDS.indexOf(k) >= 0) { v = String(v == null ? '' : v).trim(); if (!/^[A-Za-z0-9_.\-]{1,80}$/.test(v)) return { error: 'Unity placement names use letters, numbers, dots, dashes and underscores only.' }; }
      out[k] = v;
    }
    for (const k of Object.keys(out)) await run('INSERT INTO ad_net_settings (k, v) VALUES ($1,$2) ON CONFLICT(k) DO UPDATE SET v=excluded.v', [k, out[k]]);
    cache = { at: 0, v: null };
    return { changed: out };
  }
};

router.get('/app/adnet-ui.js', (req, res) => {
  try {
    res.set('Content-Type', 'application/javascript; charset=utf-8');
    res.set('Cache-Control', 'no-store');
    res.send(require('fs').readFileSync(require('path').join(__dirname, 'adnet-ui.client.js'), 'utf8'));
  } catch (e) { res.status(404).send('// not found'); }
});

module.exports = { router, admin, settings, effective, publicConfig };
