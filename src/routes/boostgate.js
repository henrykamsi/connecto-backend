/* [BOOST-GATE] A post boosted from the dashboard (post_admin_flags mode='boost') is pushed to EVERYONE
 * in reels and feed until its time is over. Blocks, hides, follows and stranger budgets do not stop it.
 * Level = stage saved by the dashboard: 3 Medium, 4 High, 5 Viral (viral goes to the very top).
 * Also holds the Feed and Reels settings: how long a watched post is hidden, and the "never empty" plan B. */
const { query, run } = require('../db');

const LEVELS = {
  3: { share: 0.15, cooldownMin: 480, repeat: 0.40 },   // share = part of each batch that may be boosted posts
  4: { share: 0.30, cooldownMin: 240, repeat: 0.50 },
  5: { share: 0.50, cooldownMin: 60,  repeat: 0.70 }
};
const HIDE_OPTIONS = [[1, '1 minute'], [5, '5 minutes'], [10, '10 minutes'], [20, '20 minutes'], [50, '50 minutes'], [60, '1 hour'], [120, '2 hours'], [180, '3 hours'], [240, '4 hours'], [360, '6 hours'], [540, '9 hours'], [720, '12 hours (steady, normal)']];
const ts = (x) => { if (!x) return 0; let s = String(x); if (s.indexOf('T') < 0) s = s.replace(' ', 'T'); if (!/[zZ]|[+-]\d\d:?\d\d$/.test(s)) s += 'Z'; const t = new Date(s).getTime(); return Number.isFinite(t) ? t : 0; };
async function rows(sql, p) { try { return (await query(sql, p || [])).rows || []; } catch (e) { return []; } }

let ready = null;
function ensure() {
  if (!ready) ready = (async () => {
    await run('CREATE TABLE IF NOT EXISTS reel_seen (user_id TEXT NOT NULL, post_id TEXT NOT NULL, seen_at TEXT NOT NULL, PRIMARY KEY (user_id, post_id))');
    await run('CREATE INDEX IF NOT EXISTS idx_reel_seen_user ON reel_seen(user_id, seen_at)');
    await run('CREATE TABLE IF NOT EXISTS post_admin_flags (post_id TEXT PRIMARY KEY, mode TEXT, stage INTEGER, until TEXT, by_admin TEXT)');
    await run('CREATE TABLE IF NOT EXISTS feed_cfg (k TEXT PRIMARY KEY, v TEXT)');
  })().catch((e) => { ready = null; throw e; });
  return ready;
}

/* settings: hideMin = how long a watched post stays hidden; neverEmpty = plan B (rotate watched posts when nothing new is left) */
let cfgCache = null, cfgAt = 0;
async function getCfg(fresh) {
  if (!fresh && cfgCache && Date.now() - cfgAt < 15000) return cfgCache;
  const c = { hideMin: 720, neverEmpty: false };
  try {
    await ensure();
    for (const r of await rows('SELECT k, v FROM feed_cfg')) {
      if (r.k === 'hide_minutes') { const n = parseInt(r.v, 10); if (Number.isFinite(n) && n >= 1 && n <= 2880) c.hideMin = n; }
      if (r.k === 'never_empty') c.neverEmpty = String(r.v) === '1';
    }
  } catch (e) { /* defaults */ }
  cfgCache = c; cfgAt = Date.now(); return c;
}
async function setCfg(k, v) {
  await ensure();
  await run('INSERT INTO feed_cfg (k, v) VALUES ($1,$2) ON CONFLICT(k) DO UPDATE SET v=excluded.v', [k, String(v)]);
  cfgCache = null;
}

/* what the viewer may be shown from the boost gate right now: items [{ id, level }] (best first) */
async function eligible(uid, surface, limit, videoOnly) {
  const out0 = { items: [], slots: 0, debug: '' };
  try { await ensure(); } catch (e) { return out0; }
  const cfg = await getCfg();
  const flags = (await rows("SELECT post_id, stage, until FROM post_admin_flags WHERE mode='boost'")).filter((f) => !f.until || ts(f.until) > Date.now());
  if (!flags.length) return out0;
  const ids = flags.map((f) => f.post_id);
  const ph = ids.map((_, i) => '$' + (i + 2)).join(',');
  const base = "SELECT p.id, p.author_id FROM posts p JOIN users u ON u.id=p.author_id WHERE p.deleted_at IS NULL AND (p.status IS NULL OR p.status='published') AND u.account_status='active' " +
    "AND COALESCE(p.audience,'everyone') NOT IN ('only_me','private') AND p.id IN (" + ph + ")";
  const all = await rows(base, [uid, ...ids]);
  const vids = videoOnly ? new Set((await rows("SELECT DISTINCT post_id AS id FROM media WHERE type='video' AND deleted_at IS NULL AND post_id IN (" + ph + ")", [uid, ...ids])).map((r) => r.id)) : null;
  const live = new Set(); let own = 0, noVideo = 0;
  for (const r of all) { if (String(r.author_id) === String(uid)) { own++; continue; } if (vids && !vids.has(r.id)) { noVideo++; continue; } live.add(r.id); }
  const seenRows = surface === 'reels'
    ? await rows('SELECT post_id, seen_at AS at FROM reel_seen WHERE user_id=$1 AND post_id IN (' + ph + ')', [uid, ...ids])
    : await rows('SELECT post_id, served_at AS at FROM feed_served WHERE user_id=$1 AND post_id IN (' + ph + ')', [uid, ...ids]);
  const seen = {}; seenRows.forEach((r) => { seen[r.post_id] = ts(r.at); });
  const out = []; let resting = 0;
  for (const f of flags) {
    if (!live.has(f.post_id)) continue;
    const level = Math.min(5, Math.max(3, Number(f.stage) || 4)); const L = LEVELS[level];
    const at = seen[f.post_id];
    if (at) {
      const restMin = Math.min(L.cooldownMin, cfg.hideMin);
      if (Date.now() - at < restMin * 60000) { resting++; continue; }   // seen recently: rest
      if (Math.random() >= L.repeat) { resting++; continue; }            // repeat only some of the time
    }
    out.push({ id: f.post_id, level, unseen: !at, at: at || 0 });
  }
  out.sort((a, b) => (b.level - a.level) || (b.unseen - a.unseen) || (a.at - b.at) || (Math.random() - 0.5));
  const maxShare = out.reduce((m, x) => Math.max(m, LEVELS[x.level].share), 0);
  const nViral = out.filter((x) => x.level === 5).length;
  const slots = out.length ? Math.max(1, nViral, Math.round(limit * maxShare)) : 0;
  return { items: out.slice(0, slots), slots, debug: 'boosts=' + flags.length + ' own=' + own + ' notVideo=' + noVideo + ' resting=' + resting + ' shown=' + Math.min(out.length, slots) };
}

/* order: viral (level 5) posts are the very first ones, High and Medium are spread between the normal posts */
function place(normal, boosted) {
  const top = boosted.filter((b) => b._level >= 5), mid = boosted.filter((b) => b._level < 5).sort((a, b) => b._level - a._level);
  const rest = normal.slice();
  mid.forEach((b, i) => { const pos = Math.min(rest.length, Math.floor(((i + 0.5) * (rest.length + mid.length)) / mid.length)); rest.splice(pos, 0, b); });
  return top.concat(rest);
}
module.exports = { eligible, ensure, ts, place, getCfg, setCfg, LEVELS, HIDE_OPTIONS };
