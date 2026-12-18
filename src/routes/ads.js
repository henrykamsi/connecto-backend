/* =====================================================================
 * [ADS] Connecto ads: Feed Ad, Action Ad (reels), Video Ad (mid-roll), Banner Ad
 * File: src/routes/ads.js   mount: app.use("/api/v1", require("./src/routes/ads").router)
 * An ad is always an ordinary post that the advertiser already published.
 * Tracks impressions, clicks, closes, country (IP + profile), verified / monetized viewers.
 * ===================================================================== */
const express = require("express");
const jwt = require("jsonwebtoken");
const { v4: uuidv4 } = require("uuid");
const env = require("../config/env");
const { query, run } = require("../db");
let b2 = null; try { b2 = require("../providers/b2"); } catch (e) { /* media signing optional */ }

const router = express.Router();
const ts = (ms) => new Date(ms).toISOString().slice(0, 19).replace("T", " ");
const s = (v, n) => (v == null ? "" : String(v).trim().slice(0, n || 200));
const num = (v, d) => { const n = Number(v); return Number.isFinite(n) ? n : (d || 0); };
const clamp = (v, a, b, d) => { const n = Math.round(num(v, d)); return Math.min(b, Math.max(a, n)); };
async function rows(sql, p) { try { return (await query(sql, p || [])).rows || []; } catch (e) { console.error("[ADS] sql:", e.message); return []; } }
async function one(sql, p) { return (await rows(sql, p))[0] || null; }
function softUser(req) {
  try { const h = req.headers.authorization || ""; if (!h.startsWith("Bearer ")) return null; return jwt.verify(h.slice(7), env.jwt.secret).sub || null; } catch (e) { return null; }
}

const KINDS = ["feed", "action", "video", "banner"];
const KIND_NAME = { feed: "Feed Ad", action: "Action Ad", video: "Video Ad", banner: "Banner Ad" };
const SURFACE_KINDS = { feed: ["feed", "banner"], reels: ["action", "banner"] };
const CTA_LABELS = ["Sign up", "Learn more", "Listen now", "Chat on WhatsApp", "Install now", "Shop now", "Contact us", "Watch more", "Download", "Book now"];
const TIERS = ["viral", "monetized", "verified", "followers", "normal"];
const BUCKETS = ["30 seconds or less", "up to 1 minute", "up to 3 minutes", "longer than 3 minutes"];

const DEFAULTS = {
  enabled: true,
  feed_every: 6, feed_first_after: 3,
  reel_every: 5, reel_first_after: 3,
  banner_on: true, banner_every: 8,
  video_on: true,
  video_audience: "eligible",          // eligible | everyone | followers | monetized | verified
  min_followers: 1000,
  min_video_s: 15,
  viewer_cap_per_hour: 6,
  impression_gap_min: 10,
  allow_own: false,
  rules: { viral: [1, 2, 3, 4], monetized: [1, 1, 2, 3], verified: [1, 1, 2, 2], followers: [1, 1, 1, 2], normal: [1, 1, 1, 1] },
  sheet_title: "Sponsored ad",
  sheet_body: "This is a sponsored ad. Someone paid to show it so more people can find their post, product or music. Ads help creators earn and keep Connecto free.",
  sheet_button: "Promote your own ad"
};
const AUDIENCES = ["eligible", "everyone", "followers", "monetized", "verified"];

let ready = null;
function ensure() {
  if (ready) return ready;
  ready = (async () => {
    await run("CREATE TABLE IF NOT EXISTS ads (id TEXT PRIMARY KEY, post_id TEXT NOT NULL, advertiser_id TEXT, kind TEXT NOT NULL, cta_label TEXT, cta_url TEXT, status TEXT NOT NULL DEFAULT 'active', countries TEXT DEFAULT '', impressions INTEGER DEFAULT 0, clicks INTEGER DEFAULT 0, created_by TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP)");
    await run("CREATE TABLE IF NOT EXISTS ad_events (id TEXT PRIMARY KEY, ad_id TEXT NOT NULL, user_id TEXT, event TEXT NOT NULL, surface TEXT, country TEXT, ip_country TEXT, profile_country TEXT, viewer_verified INTEGER DEFAULT 0, viewer_monetized INTEGER DEFAULT 0, owner_id TEXT, owner_monetized INTEGER DEFAULT 0, created_at TEXT DEFAULT CURRENT_TIMESTAMP)");
    await run("CREATE INDEX IF NOT EXISTS idx_ad_events_ad ON ad_events(ad_id, event)");
    await run("CREATE INDEX IF NOT EXISTS idx_ad_events_user ON ad_events(user_id, event, created_at)");
    await run("CREATE TABLE IF NOT EXISTS ad_seen (user_id TEXT NOT NULL, ad_id TEXT NOT NULL, last_at TEXT, n INTEGER DEFAULT 0, PRIMARY KEY (user_id, ad_id))");
    await run("CREATE TABLE IF NOT EXISTS ad_cfg (k TEXT PRIMARY KEY, v TEXT)");
  })().catch((e) => { ready = null; console.error("[ADS] setup:", e.message); throw e; });
  return ready;
}

/* ------------------------------ settings ------------------------------ */
function cleanCfg(c) {
  const o = JSON.parse(JSON.stringify(DEFAULTS));
  o.enabled = c.enabled !== false; o.banner_on = c.banner_on !== false; o.video_on = c.video_on !== false; o.allow_own = !!c.allow_own;
  o.feed_every = clamp(c.feed_every, 2, 50, DEFAULTS.feed_every); o.feed_first_after = clamp(c.feed_first_after, 1, 50, DEFAULTS.feed_first_after);
  o.reel_every = clamp(c.reel_every, 2, 50, DEFAULTS.reel_every); o.reel_first_after = clamp(c.reel_first_after, 1, 50, DEFAULTS.reel_first_after);
  o.banner_every = clamp(c.banner_every, 2, 100, DEFAULTS.banner_every);
  o.video_audience = AUDIENCES.indexOf(c.video_audience) >= 0 ? c.video_audience : DEFAULTS.video_audience;
  o.min_followers = clamp(c.min_followers, 0, 100000000, DEFAULTS.min_followers);
  o.min_video_s = clamp(c.min_video_s, 5, 600, DEFAULTS.min_video_s);
  o.viewer_cap_per_hour = clamp(c.viewer_cap_per_hour, 0, 100, DEFAULTS.viewer_cap_per_hour);
  o.impression_gap_min = clamp(c.impression_gap_min, 0, 1440, DEFAULTS.impression_gap_min);
  TIERS.forEach((t) => { const a = (c.rules && c.rules[t]) || DEFAULTS.rules[t]; o.rules[t] = [0, 1, 2, 3].map((i) => clamp(a[i], 0, 6, DEFAULTS.rules[t][i])); });
  o.sheet_title = s(c.sheet_title, 60) || DEFAULTS.sheet_title;
  o.sheet_body = s(c.sheet_body, 400) || DEFAULTS.sheet_body;
  o.sheet_button = s(c.sheet_button, 40) || DEFAULTS.sheet_button;
  return o;
}
let _cfg = null, _cfgAt = 0;
async function getCfg(force) {
  if (!force && _cfg && Date.now() - _cfgAt < 20000) return _cfg;
  await ensure();
  const r = await one("SELECT v FROM ad_cfg WHERE k='cfg'");
  let saved = {}; try { saved = JSON.parse((r && r.v) || "{}"); } catch (e) { saved = {}; }
  _cfg = cleanCfg(Object.assign({}, DEFAULTS, saved, { rules: Object.assign({}, DEFAULTS.rules, saved.rules || {}) }));
  _cfgAt = Date.now(); return _cfg;
}
async function saveCfg(patch) {
  const cur = await getCfg(true);
  const next = cleanCfg(Object.assign({}, cur, patch || {}, { rules: Object.assign({}, cur.rules, (patch && patch.rules) || {}) }));
  await run("INSERT INTO ad_cfg (k,v) VALUES ('cfg',$1) ON CONFLICT(k) DO UPDATE SET v=excluded.v", [JSON.stringify(next)]);
  return getCfg(true);
}

/* ------------------------------ viewer / owner facts ------------------------------ */
async function isMonetized(uid) {
  const u = await one("SELECT monetization_enabled FROM users WHERE id=$1", [uid]);
  if (u && Number(u.monetization_enabled) === 1) return true;
  return !!(await one("SELECT id FROM creator_applications WHERE user_id=$1 AND status='approved' LIMIT 1", [uid]));
}
async function viewerFacts(uid) {
  const u = await one("SELECT is_verified, country, geo_country FROM users WHERE id=$1", [uid]) || {};
  return { verified: Number(u.is_verified) === 1, monetized: await isMonetized(uid), profileCountry: s(u.geo_country || u.country, 80) };
}
const ipCache = new Map();
function clientIp(req) { return String(req.headers["x-forwarded-for"] || req.ip || "").split(",")[0].trim(); }
async function ipCountry(req) {
  const hdr = s(req.headers["cf-ipcountry"], 4);
  const ip = clientIp(req);
  if (!ip || /^(10\.|127\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|::1|fc|fd)/i.test(ip)) return hdr && hdr !== "XX" ? hdr : "";
  const hit = ipCache.get(ip); if (hit && Date.now() - hit.at < 6 * 3600000) return hit.c;
  let c = "";
  try {
    if (typeof fetch === "function") {
      const r = await fetch("https://ipwho.is/" + encodeURIComponent(ip) + "?fields=success,country", { signal: AbortSignal.timeout(1500) });
      const j = await r.json(); if (j && j.success && j.country) c = String(j.country);
    }
  } catch (e) { /* ignore: fall back to profile country */ }
  if (!c && hdr && hdr !== "XX") c = hdr;
  if (ipCache.size > 5000) ipCache.clear();
  ipCache.set(ip, { c, at: Date.now() }); return c;
}
const ckey = (x) => String(x || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

async function ownerTier(postId, cfg) {
  const p = await one("SELECT p.id, p.author_id, u.is_verified FROM posts p JOIN users u ON u.id=p.author_id WHERE p.id=$1 AND p.deleted_at IS NULL", [postId]);
  if (!p) return null;
  const fl = await one("SELECT stage, until FROM post_admin_flags WHERE post_id=$1 AND mode='boost'", [postId]);
  const viral = !!(fl && Number(fl.stage) >= 5 && (!fl.until || Date.parse(String(fl.until).replace(" ", "T") + (/[zZ+]/.test(String(fl.until)) ? "" : "Z")) > Date.now()));
  const monetized = await isMonetized(p.author_id);
  const verified = Number(p.is_verified) === 1;
  const fc = num((await one("SELECT COUNT(*) AS n FROM follows WHERE following_id=$1", [p.author_id]) || {}).n);
  const tier = viral ? "viral" : monetized ? "monetized" : verified ? "verified" : fc >= cfg.min_followers ? "followers" : "normal";
  return { postId: p.id, authorId: p.author_id, viral, monetized, verified, followers: fc, tier };
}
function tierAllowed(t, cfg) {
  if (t.viral) return true;                         // admin viral boost always carries ads
  switch (cfg.video_audience) {
    case "everyone": return true;
    case "followers": return t.followers >= cfg.min_followers;
    case "monetized": return t.monetized;
    case "verified": return t.verified;
    default: return t.monetized || t.verified;       // eligible = boosted viral, monetized, or verified
  }
}
const bucketOf = (ms) => { const sec = ms / 1000; return sec <= 30 ? 0 : sec <= 60 ? 1 : sec <= 180 ? 2 : 3; };

/* ------------------------------ ad shape + picking ------------------------------ */
async function shapeAd(a) {
  const r = await one(
    "SELECT p.id AS post_id, p.text, p.author_id, COALESCE(p.view_count,0) AS views, u.id AS uid, u.username, u.first_name, u.surname, u.is_verified, u.profile_photo_media_id, " +
    "(SELECT COUNT(*) FROM reactions x WHERE x.post_id=p.id) AS likes, (SELECT COUNT(*) FROM comments c WHERE c.post_id=p.id AND c.deleted_at IS NULL) AS comments, " +
    "(SELECT m.storage_key FROM media m WHERE m.post_id=p.id AND m.deleted_at IS NULL ORDER BY m.created_at ASC LIMIT 1) AS media_key, " +
    "(SELECT m.type FROM media m WHERE m.post_id=p.id AND m.deleted_at IS NULL ORDER BY m.created_at ASC LIMIT 1) AS media_type " +
    "FROM posts p JOIN users u ON u.id=COALESCE($2, p.author_id) WHERE p.id=$1", [a.post_id, a.advertiser_id || null]);
  if (!r) return null;
  let url = null;
  if (r.media_key) { try { url = String(r.media_key).indexOf("http") === 0 ? r.media_key : (b2 ? await b2.signedDownload(r.media_key, 3600) : null); } catch (e) { url = null; } }
  return {
    adId: a.id, kind: a.kind, kindName: KIND_NAME[a.kind], postId: r.post_id, sponsored: true, label: "Ad",
    ctaLabel: a.cta_label || "Learn more", ctaUrl: a.cta_url || "",
    advertiser: { id: r.uid, username: r.username, name: [r.first_name, r.surname].filter(Boolean).join(" ") || r.username, verified: Number(r.is_verified) === 1, photoMediaId: r.profile_photo_media_id || null },
    text: r.text || "", media: url ? { type: String(r.media_type || "").toLowerCase().indexOf("video") >= 0 ? "video" : "image", url } : null,
    counts: { likes: num(r.likes), comments: num(r.comments), views: num(r.views) }
  };
}
async function pickAds(uid, kinds, n, country, exclude, cfg) {
  await ensure();
  const marks = kinds.map((_, i) => "$" + (i + 2)).join(",");
  let list = await rows("SELECT a.* FROM ads a JOIN posts p ON p.id=a.post_id WHERE a.status='active' AND p.deleted_at IS NULL AND a.kind IN (" + marks + ")", [uid || ""].concat(kinds));
  list = list.filter((a) => (cfg.allow_own || !uid || String(a.advertiser_id || "") !== String(uid)) && exclude.indexOf(a.id) < 0);
  if (country) list = list.filter((a) => { const c = String(a.countries || "").split(",").map(ckey).filter(Boolean); return !c.length || c.indexOf(ckey(country)) >= 0; });
  else list = list.filter((a) => !String(a.countries || "").trim());
  const seen = {}; if (uid) (await rows("SELECT ad_id, last_at FROM ad_seen WHERE user_id=$1", [uid])).forEach((x) => { seen[x.ad_id] = String(x.last_at || ""); });
  list.sort((a, b) => { const sa = seen[a.id] || "", sb = seen[b.id] || ""; return sa === sb ? Math.random() - 0.5 : (sa < sb ? -1 : 1); });
  const out = [];
  for (const a of list) { if (out.length >= n) break; const sh = await shapeAd(a); if (sh) out.push(sh); }
  return out;
}
const bestCountry = (profile, ip) => profile || ip || "";

/* ------------------------------ app API ------------------------------ */
router.get("/ads/config", async (req, res) => {
  try {
    const c = await getCfg();
    res.json({ success: true, enabled: c.enabled, feedEvery: c.feed_every, feedFirstAfter: c.feed_first_after, reelEvery: c.reel_every, reelFirstAfter: c.reel_first_after,
      bannerOn: c.banner_on, bannerEvery: c.banner_every, videoOn: c.video_on, countdownSec: 5, afterText: "Reel continues after the ad",
      sheet: { title: c.sheet_title, body: c.sheet_body, button: c.sheet_button } });
  } catch (e) { res.json({ success: true, enabled: false }); }
});

/* GET /ads/next?surface=feed|reels&count=2&exclude=id1,id2  ->  { ads: [...] } (Feed/Banner for feed, Action/Banner for reels) */
router.get("/ads/next", async (req, res) => {
  try {
    const uid = softUser(req); if (!uid) return res.status(401).json({ success: false, error: "AUTH_REQUIRED" });
    const c = await getCfg(); if (!c.enabled) return res.json({ success: true, ads: [] });
    const surface = req.query.surface === "reels" ? "reels" : "feed";
    let kinds = SURFACE_KINDS[surface].slice(); if (!c.banner_on) kinds = kinds.filter((k) => k !== "banner");
    const want = String(req.query.kind || ""); if (want && kinds.indexOf(want) >= 0) kinds = [want];
    const f = await viewerFacts(uid);
    const ex = String(req.query.exclude || "").split(",").map((x) => x.trim()).filter(Boolean).slice(0, 50);
    const ads = await pickAds(uid, kinds, clamp(req.query.count, 1, 5, 1), bestCountry(f.profileCountry, ""), ex, c);
    res.json({ success: true, ads });
  } catch (e) { console.error("[ADS] next:", e.message); res.json({ success: true, ads: [] }); }
});

/* GET /ads/video-plan?postId=..&durationMs=..  ->  where Video Ads break into this reel */
router.get("/ads/video-plan", async (req, res) => {
  const none = (reason, extra) => res.json(Object.assign({ success: true, eligible: false, reason, breaks: [] }, extra || {}));
  try {
    const uid = softUser(req); if (!uid) return res.status(401).json({ success: false, error: "AUTH_REQUIRED" });
    const c = await getCfg(); if (!c.enabled || !c.video_on) return none("off");
    const dur = num(req.query.durationMs, 0); if (dur < c.min_video_s * 1000) return none("too_short");
    const t = await ownerTier(s(req.query.postId, 80), c); if (!t) return none("no_post");
    if (String(t.authorId) === String(uid) && !c.allow_own) return none("own_video");
    if (!tierAllowed(t, c)) return none("not_eligible", { tier: t.tier });
    let count = c.rules[t.tier][bucketOf(dur)]; if (!count) return none("rule_zero", { tier: t.tier });
    if (c.viewer_cap_per_hour > 0) {
      const used = num((await one("SELECT COUNT(*) AS n FROM ad_events e JOIN ads a ON a.id=e.ad_id WHERE e.user_id=$1 AND e.event='impression' AND a.kind='video' AND e.created_at>=$2", [uid, ts(Date.now() - 3600000)]) || {}).n);
      count = Math.min(count, Math.max(0, c.viewer_cap_per_hour - used)); if (!count) return none("viewer_limit", { tier: t.tier });
    }
    const f = await viewerFacts(uid);
    const ads = await pickAds(uid, ["video"], count, bestCountry(f.profileCountry, ""), [], c);
    if (!ads.length) return none("no_ads", { tier: t.tier });
    const brk = []; const gap = 10000, minStart = 8000, tail = 6000;
    for (let i = 1; i <= count && brk.length < ads.length; i++) {
      const at = Math.round(dur * i / (count + 1));
      if (at < minStart || at > dur - tail) continue;
      if (brk.length && at - brk[brk.length - 1].atMs < gap) continue;
      brk.push({ atMs: at, ad: ads[brk.length] });
    }
    res.json({ success: true, eligible: brk.length > 0, tier: t.tier, countdownSec: 5, afterText: "Reel continues after the ad", breaks: brk });
  } catch (e) { console.error("[ADS] plan:", e.message); none("error"); }
});

/* POST /ads/event { adId, event: impression|click|close|complete|skip, surface: feed|reels|reel_video, reelPostId? } */
router.post("/ads/event", async (req, res) => {
  try {
    const uid = softUser(req); if (!uid) return res.status(401).json({ success: false, error: "AUTH_REQUIRED" });
    await ensure(); const c = await getCfg();
    const b = req.body || {};
    const ev = ["impression", "click", "close", "complete", "skip"].indexOf(b.event) >= 0 ? b.event : null;
    if (!ev) return res.status(400).json({ success: false, error: "BAD_EVENT" });
    const a = await one("SELECT * FROM ads WHERE id=$1", [s(b.adId, 80)]);
    if (!a) return res.status(404).json({ success: false, error: "NO_AD" });
    const out = { success: true, counted: false, ctaUrl: ev === "click" ? (a.cta_url || "") : undefined };
    if (!c.allow_own && String(a.advertiser_id || "") === String(uid)) return res.json(out);
    if (ev === "impression" && c.impression_gap_min > 0) {
      const dup = await one("SELECT id FROM ad_events WHERE ad_id=$1 AND user_id=$2 AND event='impression' AND created_at>=$3 LIMIT 1", [a.id, uid, ts(Date.now() - c.impression_gap_min * 60000)]);
      if (dup) return res.json(out);
    }
    const f = await viewerFacts(uid); const ipc = await ipCountry(req);
    let ownerId = null, ownerMon = 0;
    const rp = s(b.reelPostId, 80);
    if (rp) { const p = await one("SELECT author_id FROM posts WHERE id=$1", [rp]); if (p) { ownerId = p.author_id; ownerMon = (await isMonetized(p.author_id)) ? 1 : 0; } }
    const surface = ["feed", "reels", "reel_video"].indexOf(b.surface) >= 0 ? b.surface : "feed";
    await run("INSERT INTO ad_events (id, ad_id, user_id, event, surface, country, ip_country, profile_country, viewer_verified, viewer_monetized, owner_id, owner_monetized, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)",
      [uuidv4(), a.id, uid, ev, surface, ipc || f.profileCountry || "Unknown", ipc, f.profileCountry, f.verified ? 1 : 0, f.monetized ? 1 : 0, ownerId, ownerMon, ts(Date.now())]);
    if (ev === "impression") {
      await run("UPDATE ads SET impressions = COALESCE(impressions,0) + 1 WHERE id=$1", [a.id]);
      await run("INSERT INTO ad_seen (user_id, ad_id, last_at, n) VALUES ($1,$2,$3,1) ON CONFLICT(user_id, ad_id) DO UPDATE SET last_at=excluded.last_at, n=n+1", [uid, a.id, ts(Date.now())]);
    }
    if (ev === "click") await run("UPDATE ads SET clicks = COALESCE(clicks,0) + 1 WHERE id=$1", [a.id]);
    out.counted = true; res.json(out);
  } catch (e) { console.error("[ADS] event:", e.message); res.json({ success: true, counted: false }); }
});

/* ------------------------------ dashboard side ------------------------------ */
const admin = {
  async summary() {
    await ensure(); const cfg = await getCfg(true);
    const list = await rows("SELECT a.*, p.text AS ptext, u.username, (SELECT COUNT(*) FROM ad_events e WHERE e.ad_id=a.id AND e.event='close') AS closes FROM ads a LEFT JOIN posts p ON p.id=a.post_id LEFT JOIN users u ON u.id=COALESCE(a.advertiser_id,p.author_id) ORDER BY a.created_at DESC LIMIT 100");
    const items = list.map((a) => ({ id: a.id, kind: a.kind, kindName: KIND_NAME[a.kind], status: a.status, postId: a.post_id, username: a.username || "", text: s(a.ptext, 80), ctaLabel: a.cta_label, ctaUrl: a.cta_url, countries: a.countries || "",
      impressions: num(a.impressions), clicks: num(a.clicks), closes: num(a.closes), ctr: num(a.impressions) ? Math.round(1000 * num(a.clicks) / num(a.impressions)) / 10 : 0 }));
    const tot = { ads: items.length, active: items.filter((x) => x.status === "active").length, impressions: items.reduce((x, y) => x + y.impressions, 0), clicks: items.reduce((x, y) => x + y.clicks, 0) };
    return { cfg, items, totals: tot, labels: CTA_LABELS, tiers: TIERS, buckets: BUCKETS, audiences: AUDIENCES };
  },
  async stats(id) {
    await ensure();
    const a = await one("SELECT * FROM ads WHERE id=$1", [id]); if (!a) return null;
    const byCountry = await rows("SELECT country, SUM(CASE WHEN event='impression' THEN 1 ELSE 0 END) AS imp, SUM(CASE WHEN event='click' THEN 1 ELSE 0 END) AS clk FROM ad_events WHERE ad_id=$1 GROUP BY country ORDER BY imp DESC LIMIT 15", [id]);
    const who = await one("SELECT SUM(CASE WHEN event='impression' AND viewer_verified=1 THEN 1 ELSE 0 END) AS verified, SUM(CASE WHEN event='impression' AND viewer_monetized=1 THEN 1 ELSE 0 END) AS monetized, SUM(CASE WHEN event='impression' AND owner_monetized=1 THEN 1 ELSE 0 END) AS payable, SUM(CASE WHEN event='impression' THEN 1 ELSE 0 END) AS total, COUNT(DISTINCT CASE WHEN event='impression' THEN user_id END) AS people FROM ad_events WHERE ad_id=$1", [id]) || {};
    const surf = await rows("SELECT surface, COUNT(*) AS n FROM ad_events WHERE ad_id=$1 AND event='impression' GROUP BY surface", [id]);
    return { ad: a, byCountry, who, surf };
  },
  async create(body, adminId) {
    await ensure();
    const kind = KINDS.indexOf(body.kind) >= 0 ? body.kind : null; if (!kind) return { error: "Choose an ad type." };
    const ref = s(body.post, 120).replace(/^@/, ""); if (!ref) return { error: "Type a post ID or a username." };
    let p = await one("SELECT id, author_id FROM posts WHERE id=$1 AND deleted_at IS NULL", [ref]);
    const needVideo = kind === "action" || kind === "video";
    const vid = " AND EXISTS (SELECT 1 FROM media m WHERE m.post_id=p.id AND m.deleted_at IS NULL AND lower(m.type) LIKE '%video%')";
    if (!p) p = await one("SELECT p.id, p.author_id FROM posts p JOIN users u ON u.id=p.author_id WHERE lower(u.username)=lower($1) AND p.deleted_at IS NULL" + (needVideo ? vid : "") + " ORDER BY p.created_at DESC LIMIT 1", [ref]);
    if (!p) return { error: needVideo ? "No video post found for that. An " + KIND_NAME[kind] + " needs a video post." : "No post found for that ID or username." };
    if (needVideo && !(await one("SELECT m.id FROM media m WHERE m.post_id=$1 AND m.deleted_at IS NULL AND lower(m.type) LIKE '%video%' LIMIT 1", [p.id]))) return { error: "That post is not a video. " + KIND_NAME[kind] + " needs a video post." };
    const label = CTA_LABELS.indexOf(body.ctaLabel) >= 0 ? body.ctaLabel : "Learn more";
    const url = s(body.ctaUrl, 500); if (!/^https:\/\/[^\s]+\.[^\s]+$/i.test(url)) return { error: "The link must start with https://" };
    const countries = s(body.countries, 300).split(",").map((x) => x.trim()).filter(Boolean).join(",");
    const id = uuidv4();
    await run("INSERT INTO ads (id, post_id, advertiser_id, kind, cta_label, cta_url, status, countries, created_by, created_at) VALUES ($1,$2,$3,$4,$5,$6,'active',$7,$8,$9)", [id, p.id, p.author_id, kind, label, url, countries, adminId || null, ts(Date.now())]);
    return { id };
  },
  async setStatus(id, st) {
    await ensure(); if (["active", "paused", "ended"].indexOf(st) < 0) return false;
    await run("UPDATE ads SET status=$2 WHERE id=$1", [id, st]); return true;
  }
};

module.exports = { router, admin, getCfg, saveCfg, ensure, _t: { cleanCfg, bucketOf, tierAllowed, DEFAULTS } };
