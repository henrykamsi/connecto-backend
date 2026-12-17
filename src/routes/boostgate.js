/* [BOOST-GATE] A post boosted from the dashboard (post_admin_flags mode='boost') is pushed to EVERYONE
 * in reels and feed until its time is over. Blocks, hides, follows and stranger budgets do not stop it.
 * Level = stage saved by the dashboard: 3 Medium, 4 High, 5 Viral. */
const { query, run } = require('../db');

const LEVELS = {
  3: { share: 0.10, cooldownH: 12 },   // share of each batch that may be boosted posts
  4: { share: 0.20, cooldownH: 8 },
  5: { share: 0.35, cooldownH: 4 }
};
const REPEAT_CHANCE = 0.40;           // a boosted post someone already saw comes again only 40% of the time (after its cool-down)
const ts = (x) => { if (!x) return 0; let s = String(x); if (s.indexOf('T') < 0) s = s.replace(' ', 'T'); if (!/[zZ]|[+-]\d\d:?\d\d$/.test(s)) s += 'Z'; const t = new Date(s).getTime(); return Number.isFinite(t) ? t : 0; };
async function rows(sql, p) { try { return (await query(sql, p || [])).rows || []; } catch (e) { return []; } }

let ready = null;
function ensure() {
  if (!ready) ready = (async () => {
    await run('CREATE TABLE IF NOT EXISTS reel_seen (user_id TEXT NOT NULL, post_id TEXT NOT NULL, seen_at TEXT NOT NULL, PRIMARY KEY (user_id, post_id))');
    await run('CREATE INDEX IF NOT EXISTS idx_reel_seen_user ON reel_seen(user_id, seen_at)');
    await run('CREATE TABLE IF NOT EXISTS post_admin_flags (post_id TEXT PRIMARY KEY, mode TEXT, stage INTEGER, until TEXT, by_admin TEXT)');
  })().catch((e) => { ready = null; throw e; });
  return ready;
}

/* ids the viewer may be shown from the boost gate right now: [{ id, level }] (best first, at most max) */
async function eligible(uid, surface, limit, videoOnly) {
  try { await ensure(); } catch (e) { return { items: [], slots: 0 }; }
  const flags = (await rows("SELECT post_id, stage, until FROM post_admin_flags WHERE mode='boost'")).filter((f) => !f.until || ts(f.until) > Date.now());
  if (!flags.length) return { items: [], slots: 0 };
  const ids = flags.map((f) => f.post_id);
  const ph = ids.map((_, i) => '$' + (i + 2)).join(',');
  const live = new Set((await rows(
    "SELECT p.id FROM posts p JOIN users u ON u.id=p.author_id WHERE p.deleted_at IS NULL AND (p.status IS NULL OR p.status='published') AND u.account_status='active' " +
    "AND p.author_id<>$1 AND COALESCE(p.audience,'everyone') NOT IN ('only_me','private') AND p.id IN (" + ph + ")" +
    (videoOnly ? " AND EXISTS (SELECT 1 FROM media m WHERE m.post_id=p.id AND m.type='video' AND m.deleted_at IS NULL)" : ''), [uid, ...ids])).map((r) => r.id));
  const seenRows = surface === 'reels'
    ? await rows('SELECT post_id, seen_at AS at FROM reel_seen WHERE user_id=$1 AND post_id IN (' + ph + ')', [uid, ...ids])
    : await rows('SELECT post_id, served_at AS at FROM feed_served WHERE user_id=$1 AND post_id IN (' + ph + ')', [uid, ...ids]);
  const seen = {}; seenRows.forEach((r) => { seen[r.post_id] = ts(r.at); });
  const out = [];
  for (const f of flags) {
    if (!live.has(f.post_id)) continue;
    const level = Math.min(5, Math.max(3, Number(f.stage) || 4)); const L = LEVELS[level];
    const at = seen[f.post_id];
    if (at) {
      if (Date.now() - at < L.cooldownH * 3600000) continue;       // seen recently: rest
      if (Math.random() >= REPEAT_CHANCE) continue;                  // repeat only some of the time
    }
    out.push({ id: f.post_id, level, unseen: !at, at: at || 0 });
  }
  out.sort((a, b) => (b.unseen - a.unseen) || (b.level - a.level) || (a.at - b.at) || (Math.random() - 0.5));
  const maxShare = out.reduce((m, x) => Math.max(m, LEVELS[x.level].share), 0);
  const slots = out.length ? Math.max(1, Math.round(limit * maxShare)) : 0;
  return { items: out.slice(0, slots), slots };
}
module.exports = { eligible, ensure, ts, LEVELS, REPEAT_CHANCE };
