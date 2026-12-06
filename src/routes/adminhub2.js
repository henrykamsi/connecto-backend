/* Connecto Admin HQ v2 extras. Loaded by adminhub.js:  require("./adminhub2")(router, helpers) */
const crypto = require("crypto");
const jwt = require("jsonwebtoken");
const http = require("http");
const { v4: uuidv4 } = require("uuid");
const env = require("../config/env");
const { query, run } = require("../db");

module.exports = function (router, H) {
  const { adminAuth, audit, wrap, rows, one, s, num, iso, nowIso, expiryFor, forget, userLabel, getMeta, setMeta, cache, flags, userState, canon, KEYS, PANEL_SLUG } = H;
  const sec = H.sec;
  let notifySvc = null; try { notifySvc = require("../services/notifications"); } catch (e) { /* optional */ }
  let insights = null; try { insights = require("./insights"); } catch (e) { /* optional */ }
  const DAY = 86400000;
  const ts = (ms) => new Date(ms).toISOString().slice(0, 19).replace("T", " ");

  /* ---- every switch the app has (seeded once, never overwrites a value you already set) ---- */
  const SWITCH_DEFS = [
    ["maintenance_mode", "false", "Maintenance mode: everyone sees the updating screen", "core"],
    ["login_enabled", "true", "Allow logging in", "core"],
    ["signup_enabled", "true", "Allow new sign-ups", "core"],
    ["read_only_mode", "false", "Read-only: people can browse but cannot post, comment, react or send", "core"],
    ["feed_enabled", "true", "Home feed loads", "content"],
    ["reels_enabled", "true", "Reels load", "content"],
    ["search_enabled", "true", "Search works", "content"],
    ["posting_enabled", "true", "People can create posts", "content"],
    ["stories_enabled", "true", "People can create stories", "content"],
    ["comments_enabled", "true", "People can comment", "content"],
    ["reactions_enabled", "true", "People can react / like", "content"],
    ["follows_enabled", "true", "People can follow each other", "content"],
    ["chat_enabled", "true", "Chat messages can be sent", "chat"],
    ["calls_enabled", "true", "Voice and video calls", "chat"],
    ["image_upload_enabled", "true", "Image uploads", "media"],
    ["video_upload_enabled", "true", "Video uploads", "media"],
    ["email_sending_enabled", "true", "The server may send emails", "general"]
  ];
  let seeded = false;
  async function seedFlags() {
    if (seeded) return;
    try {
      for (const [k, v, d, c] of SWITCH_DEFS) {
        await run("INSERT OR IGNORE INTO feature_flags (key, value, description, category) VALUES ($1,$2,$3,$4)", [k, v, d, c]);
      }
      seeded = true;
    } catch (e) { /* control tables not ready yet; try next request */ }
  }
  router.use("/hq", (req, res, next) => { seedFlags().finally(next); });

  const PRESETS = {
    normal: { maintenance_mode: "false", login_enabled: "true", signup_enabled: "true", read_only_mode: "false", feed_enabled: "true", reels_enabled: "true", search_enabled: "true", posting_enabled: "true", stories_enabled: "true", comments_enabled: "true", reactions_enabled: "true", follows_enabled: "true", chat_enabled: "true", calls_enabled: "true", image_upload_enabled: "true", video_upload_enabled: "true" },
    readonly: { read_only_mode: "true", posting_enabled: "false", comments_enabled: "false", chat_enabled: "false", signup_enabled: "false" },
    lockdown: { signup_enabled: "false", posting_enabled: "false", stories_enabled: "false", comments_enabled: "false", reactions_enabled: "false", follows_enabled: "false", chat_enabled: "false", calls_enabled: "false", image_upload_enabled: "false", video_upload_enabled: "false", read_only_mode: "true" }
  };
  router.post("/hq/preset/:name", adminAuth, wrap(async (req, res) => {
    const p = PRESETS[req.params.name];
    if (!p) return res.status(404).json({ success: false, error: "UNKNOWN_PRESET" });
    await seedFlags();
    for (const [k, v] of Object.entries(p)) await run("UPDATE feature_flags SET value=$1, updated_by=$2, updated_at=CURRENT_TIMESTAMP WHERE key=$3", [v, req.admin.id, k]);
    cache.flags.at = 0;
    await audit(req, "PRESET_" + req.params.name.toUpperCase(), "switch", "preset", p);
    res.json({ success: true, applied: Object.keys(p).length });
  }));

  /* ---- banner (shown on top of the app) ---- */
  router.get("/hq/banner", adminAuth, wrap(async (req, res) => {
    res.json({ success: true, text: (await getMeta("banner_text")) || "", until: (await getMeta("banner_until")) || "" });
  }));
  router.post("/hq/banner", adminAuth, wrap(async (req, res) => {
    const text = s(req.body.text, 200);
    await setMeta("banner_text", text);
    await setMeta("banner_until", text && req.body.duration ? (expiryFor(req.body.duration) || "") : "");
    await audit(req, "BANNER_SET", "switch", "banner", { text });
    res.json({ success: true });
  }));
  async function banner() {
    const t = (await getMeta("banner_text")) || "";
    const until = (await getMeta("banner_until")) || "";
    if (!t) return "";
    if (until && until < nowIso()) return "";
    return t;
  }

  /* ---- public status (the app polls this) ---- */
  router.get("/system/status", async (req, res) => {
    try {
      const f = await flags();
      res.json({
        success: true,
        maintenance: f.maintenance_mode === "true",
        message: (await getMeta("maintenance_message")) || "",
        minAppVersion: num(await getMeta("min_app_version")),
        banner: await banner(),
        signupEnabled: f.signup_enabled !== "false", loginEnabled: f.login_enabled !== "false",
        chatEnabled: f.chat_enabled !== "false", callsEnabled: f.calls_enabled !== "false", feedEnabled: f.feed_enabled !== "false",
        readOnly: f.read_only_mode === "true",
        switches: f
      });
    } catch (e) { res.json({ success: true, maintenance: false }); }
  });

  /* ---- signed-in status: blocked / suspended / hold / restrictions in one call ---- */
  router.get("/account/status", async (req, res) => {
    try {
      const h = req.headers.authorization || "";
      if (!h.startsWith("Bearer ")) return res.status(401).json({ success: false, error: "AUTH_REQUIRED" });
      let p; try { p = jwt.verify(h.slice(7), env.jwt.secret); } catch (e) { return res.status(401).json({ success: false, error: "INVALID_SESSION", forcedLogout: true }); }
      const uid = String(p.sub);
      const st = await userState(uid);
      const f = await flags();
      const ceo = (raw => raw.split(",").map((x) => x.trim()).includes(uid))((await getMeta("ceo_user_ids")) || "");
      let needsSecurity = false;
      try { needsSecurity = !(await require("./batch2").hasSecurity(uid)); } catch (e) { /* ignore */ }
      res.json({
        success: true, status: "ok", isCeo: ceo, needsSecurity,
        hold: st.hold ? { reason: st.hold.reason } : null,
        restrictions: Array.from(st.restr.entries()).map(([key, expires_at]) => ({ key, expires_at })),
        banner: await banner(), readOnly: f.read_only_mode === "true",
        minAppVersion: num(await getMeta("min_app_version")),
        switches: f
      });
    } catch (e) { res.status(500).json({ success: false, error: e.message }); }
  });

  /* ---- send something to every user (maintenance start / end etc.) ---- */
  async function broadcastAll(type, title, body) {
    if (!notifySvc) return 0;
    const ids = await rows("SELECT id FROM users WHERE account_status='active' AND deleted_at IS NULL LIMIT 20000");
    let i = 0, done = 0;
    const worker = async () => { while (i < ids.length) { const r = ids[i++]; try { await notifySvc.notify({ userId: r.id, type, title, body }); done++; } catch (e) { /* skip */ } } };
    await Promise.all(Array.from({ length: 8 }, worker));
    return done;
  }
  global.__hqBroadcast = (type, title, body) => { broadcastAll(type, title, body).catch(() => {}); };

  /* ---- per-user control ---- */
  router.get("/hq/users/:id/extra", adminAuth, wrap(async (req, res) => {
    const id = req.params.id, t = nowIso();
    const restr = [];
    for (const r of await rows("SELECT restrictions, expires_at, duration, restricted_at FROM user_restrictions WHERE user_id=$1 AND (expires_at IS NULL OR expires_at > $2) ORDER BY restricted_at DESC", [id, t])) {
      try { JSON.parse(r.restrictions).forEach((k) => restr.push({ key: canon(k), expires_at: r.expires_at, duration: r.duration })); } catch (e) { /* ignore */ }
    }
    const u = await one("SELECT country, state, city, location FROM users WHERE id=$1", [id]) || {};
    const ceo = ((await getMeta("ceo_user_ids")) || "").split(",").map((x) => x.trim()).includes(id);
    res.json({
      success: true, restrictions: restr, isCeo: ceo,
      hold: await one("SELECT reason, created_at, verified_at FROM account_holds WHERE user_id=$1", [id]),
      strikes: await rows("SELECT policy, note, post_id, created_at FROM user_strikes WHERE user_id=$1 ORDER BY created_at DESC LIMIT 20", [id]),
      geo: { typed: { country: u.country || null, state: u.state || null, city: u.city || null, text: u.location || null }, ip: await rows("SELECT ip, country, region, city, at FROM user_geo WHERE user_id=$1 ORDER BY at DESC LIMIT 5", [id]) },
      bannedDevices: await rows("SELECT device_id, reason, created_at FROM banned_devices WHERE user_id=$1", [id]),
      suspicious: await rows("SELECT id, kind, severity, status, answer, created_at FROM suspicious_events WHERE user_id=$1 ORDER BY created_at DESC LIMIT 10", [id])
    });
  }));
  router.post("/hq/users/:id/restrict-items", adminAuth, wrap(async (req, res) => {
    const id = req.params.id;
    const items = Array.isArray(req.body.items) ? req.body.items : [];
    let n = 0;
    for (const it of items) {
      const key = canon(it && it.key);
      if (!KEYS.includes(key)) continue;
      const duration = s(it.duration, 14) || "24hours";
      await run("INSERT INTO user_restrictions (id,user_id,restrictions,duration,restricted_by,expires_at) VALUES ($1,$2,$3,$4,$5,$6)", [uuidv4(), id, JSON.stringify([key]), duration, req.admin.id, expiryFor(duration)]);
      n++;
    }
    if (!n) return res.status(400).json({ success: false, error: "PICK_AT_LEAST_ONE" });
    await audit(req, "USER_RESTRICTED", "user", id, { items }, await userLabel(id));
    forget(id);
    if (sec) sec.systemNotice(id, "SYSTEM_STATUS", "Some features on your account were limited for a while. Open Connecto for details.", { refresh: "1" });
    res.json({ success: true, added: n });
  }));
  router.post("/hq/users/:id/restrict-lift", adminAuth, wrap(async (req, res) => {
    const id = req.params.id, key = canon(req.body.key);
    for (const r of await rows("SELECT id, restrictions FROM user_restrictions WHERE user_id=$1", [id])) {
      let l = []; try { l = JSON.parse(r.restrictions).map(canon); } catch (e) { /* ignore */ }
      if (l.includes(key)) {
        const rest = l.filter((k) => k !== key);
        if (rest.length) await run("UPDATE user_restrictions SET restrictions=$1 WHERE id=$2", [JSON.stringify(rest), r.id]);
        else await run("DELETE FROM user_restrictions WHERE id=$1", [r.id]);
      }
    }
    await audit(req, "USER_RESTRICTION_LIFTED", "user", id, { key }, await userLabel(id));
    forget(id); res.json({ success: true });
  }));
  router.post("/hq/users/:id/hold", adminAuth, wrap(async (req, res) => {
    const id = req.params.id, reason = s(req.body.reason, 200) || "Security check required";
    await sec.createHold(id, reason, req.admin.id);
    if (req.body.forceLogout) await run("INSERT INTO user_force_logout (user_id, after_ms) VALUES ($1,$2) ON CONFLICT(user_id) DO UPDATE SET after_ms=excluded.after_ms", [id, Date.now()]);
    forget(id);
    await sec.systemNotice(id, "SYSTEM_STATUS", "For your safety, Connecto needs you to verify it's you.", { refresh: "1" });
    await audit(req, "SECURITY_HOLD_ON", "user", id, { reason }, await userLabel(id));
    res.json({ success: true });
  }));
  router.post("/hq/users/:id/hold-lift", adminAuth, wrap(async (req, res) => {
    await sec.liftHold(req.params.id); forget(req.params.id);
    await audit(req, "SECURITY_HOLD_OFF", "user", req.params.id, null, await userLabel(req.params.id));
    res.json({ success: true });
  }));
  async function warn(req, id, text, policy, postId) {
    const strikes = await sec.addStrike(id, postId, policy || "policy", text, req.admin.id);
    await sec.systemNotice(id, "SYSTEM_WARNING", text || "Your content broke Connecto's rules. Repeated violations lead to a suspension.", { policy: policy || "", post_id: postId || "" });
    let auto = null;
    if (strikes >= 5) { await run("INSERT INTO user_suspensions (id,user_id,duration,reason,suspended_by,expires_at) VALUES ($1,$2,$3,$4,$5,$6)", [uuidv4(), id, "30days", "Repeated policy violations", req.admin.id, expiryFor("30days")]); auto = "suspended 30 days"; }
    else if (strikes >= 3) { await run("INSERT INTO user_suspensions (id,user_id,duration,reason,suspended_by,expires_at) VALUES ($1,$2,$3,$4,$5,$6)", [uuidv4(), id, "7days", "Repeated policy violations", req.admin.id, expiryFor("7days")]); auto = "suspended 7 days"; }
    forget(id);
    await audit(req, "WARNING_SENT", "user", id, { policy, strikes, auto }, await userLabel(id));
    return { strikes, auto };
  }
  router.post("/hq/users/:id/warn", adminAuth, wrap(async (req, res) => {
    const r = await warn(req, req.params.id, s(req.body.text, 400), s(req.body.policy, 60), null);
    res.json({ success: true, ...r });
  }));
  router.post("/hq/users/:id/ceo", adminAuth, wrap(async (req, res) => {
    const id = req.params.id;
    const set = new Set(((await getMeta("ceo_user_ids")) || "").split(",").map((x) => x.trim()).filter(Boolean));
    if (req.body.on) set.add(id); else set.delete(id);
    await setMeta("ceo_user_ids", Array.from(set).join(","));
    cache.ceo.at = 0;
    await audit(req, req.body.on ? "CEO_BYPASS_ON" : "CEO_BYPASS_OFF", "user", id, null, await userLabel(id));
    res.json({ success: true, ceo: set.has(id) });
  }));
  router.post("/hq/users/:id/ban-device", adminAuth, wrap(async (req, res) => {
    const id = req.params.id; let n = 0;
    for (const d of await rows("SELECT device_id FROM trusted_devices WHERE user_id=$1", [id])) {
      if (!d.device_id) continue;
      await run("INSERT OR REPLACE INTO banned_devices (device_id,user_id,reason) VALUES ($1,$2,$3)", [d.device_id, id, s(req.body.reason, 200) || "banned by admin"]); n++;
    }
    cache.devices.clear();
    await audit(req, "DEVICES_BANNED", "user", id, { n }, await userLabel(id));
    res.json({ success: true, banned: n });
  }));
  router.post("/hq/devices/unban", adminAuth, wrap(async (req, res) => {
    await run("DELETE FROM banned_devices WHERE user_id=$1 OR device_id=$1", [s(req.body.id, 80)]); cache.devices.clear();
    res.json({ success: true });
  }));

  /* ---- suspicious queue ---- */
  router.get("/hq/suspicious", adminAuth, wrap(async (req, res) => {
    const st = s(req.query.status, 12) || "open";
    const where = st === "all" ? "1=1" : st === "open" ? "e.status IN ('open','asked')" : "e.status = '" + st.replace(/[^a-z_]/g, "") + "'";
    const items = await rows(`SELECT e.id, e.user_id, e.kind, e.severity, e.details, e.status, e.answer, e.created_at, u.username, u.email
      FROM suspicious_events e LEFT JOIN users u ON u.id=e.user_id WHERE ${where} ORDER BY e.created_at DESC LIMIT 100`);
    res.json({ success: true, items });
  }));
  router.post("/hq/suspicious/:id/action", adminAuth, wrap(async (req, res) => {
    const ev = await one("SELECT * FROM suspicious_events WHERE id=$1", [req.params.id]);
    if (!ev) return res.status(404).json({ success: false, error: "NOT_FOUND" });
    const a = s(req.body.action, 20), uid = ev.user_id;
    let note = "";
    if (a === "ask") { await sec.askUser(ev.id); note = "Asked the user \"Was this you?\""; }
    else if (a === "email") {
      await sec.createHold(uid, "Verify your email", req.admin.id); forget(uid);
      await sec.systemNotice(uid, "SYSTEM_STATUS", "Please verify it's you to keep using Connecto.", { refresh: "1" });
      note = "Locked the app until they verify with a code";
    }
    else if (a === "reset") {
      await sec.createHold(uid, "Reset your password", req.admin.id);
      await run("INSERT INTO user_force_logout (user_id, after_ms) VALUES ($1,$2) ON CONFLICT(user_id) DO UPDATE SET after_ms=excluded.after_ms", [uid, Date.now()]);
      forget(uid); note = "Signed out everywhere; they must reset their password";
    }
    else if (a === "suspend") { await run("INSERT INTO user_suspensions (id,user_id,duration,reason,suspended_by,expires_at) VALUES ($1,$2,$3,$4,$5,$6)", [uuidv4(), uid, "7days", "Suspicious activity", req.admin.id, expiryFor("7days")]); forget(uid); note = "Suspended 7 days"; }
    else if (a === "ban") { await run("INSERT INTO user_blocks (id,user_id,duration,reason,blocked_by,expires_at) VALUES ($1,$2,$3,$4,$5,$6)", [uuidv4(), uid, "forever", "Suspicious activity", req.admin.id, null]); forget(uid); note = "Banned"; }
    else if (a === "warn") { const r = await warn(req, uid, "We noticed unusual activity on your account. Please follow Connecto's rules.", "suspicious", null); note = "Warning sent (strike " + r.strikes + ")"; }
    else if (a !== "dismiss") return res.status(400).json({ success: false, error: "BAD_ACTION" });
    if (a !== "ask") await run("UPDATE suspicious_events SET status=$2, resolved_by=$3, resolved_at=CURRENT_TIMESTAMP WHERE id=$1", [ev.id, a === "dismiss" ? "dismissed" : "actioned", req.admin.email]);
    await audit(req, "SUSPICIOUS_" + a.toUpperCase(), "user", uid, { kind: ev.kind }, await userLabel(uid));
    res.json({ success: true, note });
  }));
  router.post("/hq/suspicious/scan", adminAuth, wrap(async (req, res) => { await sec.runDetectors(); res.json({ success: true }); }));

  /* ---- post media viewer + violation ---- */
  function selfGet(path) {
    return new Promise((resolve) => {
      const r = http.get({ host: "127.0.0.1", port: process.env.PORT || 3000, path, timeout: 6000 }, (resp) => {
        let b = ""; resp.on("data", (c) => { b += c; }); resp.on("end", () => { try { resolve(JSON.parse(b)); } catch (e) { resolve(null); } });
      });
      r.on("error", () => resolve(null)); r.on("timeout", () => { r.destroy(); resolve(null); });
    });
  }
  router.get("/hq/posts/:id/media", adminAuth, wrap(async (req, res) => {
    const p = await one("SELECT p.id, p.text, p.author_id, p.created_at, p.warning_label, u.username FROM posts p JOIN users u ON u.id=p.author_id WHERE p.id=$1", [req.params.id]);
    if (!p) return res.status(404).json({ success: false, error: "NOT_FOUND" });
    const items = [];
    for (const m of await rows("SELECT id, type, storage_key FROM media WHERE post_id=$1 AND deleted_at IS NULL LIMIT 10", [req.params.id])) {
      let url = String(m.storage_key || "").indexOf("http") === 0 ? m.storage_key : null;
      if (!url) { const j = await selfGet("/api/v1/media/" + encodeURIComponent(m.id)); url = j && j.view_url ? j.view_url : null; }
      items.push({ id: m.id, type: m.type, url });
    }
    res.json({ success: true, post: p, media: items });
  }));
  router.post("/hq/posts/:id/violation", adminAuth, wrap(async (req, res) => {
    const p = await one("SELECT author_id FROM posts WHERE id=$1", [req.params.id]);
    if (!p) return res.status(404).json({ success: false, error: "NOT_FOUND" });
    const policy = s(req.body.policy, 60) || "policy violation";
    if (req.body.label) await run("UPDATE posts SET warning_label=$1 WHERE id=$2", [s(req.body.label, 60), req.params.id]);
    if (req.body.remove) await run("UPDATE posts SET deleted_at=CURRENT_TIMESTAMP WHERE id=$1", [req.params.id]);
    const r = await warn(req, p.author_id, s(req.body.text, 400) || ("Your post broke Connecto's rules (" + policy + ")." + (req.body.remove ? " It was removed." : "")), policy, req.params.id);
    res.json({ success: true, ...r });
  }));

  /* ---- comments ---- */
  router.get("/hq/comments", adminAuth, wrap(async (req, res) => {
    const q = s(req.query.q, 60).toLowerCase(), page = Math.max(0, num(req.query.page)), size = 30;
    const params = [], where = ["c.deleted_at IS NULL"];
    if (q) { params.push("%" + q + "%"); where.push(`(lower(c.content) LIKE $1 OR lower(u.username) LIKE $1)`); }
    let list = await rows(`SELECT c.id, c.post_id, c.content text, c.created_at, c.author_id, u.username FROM comments c JOIN users u ON u.id=c.author_id WHERE ${where.join(" AND ")} ORDER BY c.created_at DESC LIMIT ${size} OFFSET ${page * size}`, params);
    if (!list.length && !q) list = await rows(`SELECT c.id, c.post_id, c.text text, c.created_at, c.author_id, u.username FROM comments c JOIN users u ON u.id=c.author_id WHERE c.deleted_at IS NULL ORDER BY c.created_at DESC LIMIT ${size} OFFSET ${page * size}`);
    res.json({ success: true, page, size, items: list });
  }));
  router.post("/hq/comments/:id/delete", adminAuth, wrap(async (req, res) => {
    await run("UPDATE comments SET deleted_at=CURRENT_TIMESTAMP WHERE id=$1", [req.params.id]);
    await audit(req, "COMMENT_DELETED", "comment", req.params.id);
    res.json({ success: true });
  }));

  /* ---- banned words ---- */
  router.get("/hq/banned-words", adminAuth, wrap(async (req, res) => {
    res.json({ success: true, words: (await rows("SELECT word FROM banned_words ORDER BY word")).map((r) => r.word) });
  }));
  router.post("/hq/banned-words", adminAuth, wrap(async (req, res) => {
    const list = String(req.body.words || req.body.word || "").split(/[\n,]+/).map((x) => s(x, 60).toLowerCase()).filter(Boolean);
    for (const w of list) { try { await run("INSERT OR IGNORE INTO banned_words (word) VALUES ($1)", [w]); } catch (e) { /* ignore */ } }
    sec.resetWords(); await audit(req, "BANNED_WORDS_ADDED", "moderation", "words", { count: list.length });
    res.json({ success: true, added: list.length });
  }));
  router.post("/hq/banned-words/remove", adminAuth, wrap(async (req, res) => {
    await run("DELETE FROM banned_words WHERE word=$1", [s(req.body.word, 60).toLowerCase()]); sec.resetWords();
    res.json({ success: true });
  }));
  router.post("/hq/banned-words/test", adminAuth, wrap(async (req, res) => {
    const re = await sec.matcher(); const t = String(req.body.text || "");
    res.json({ success: true, blocked: sec.hasBanned(t, re), masked: sec.maskText(t, re) });
  }));

  /* ---- credentials helper: what is set in the environment ---- */
  const ENV_GROUPS = {
    email: { provider: "brevo", map: { apiKey: "BREVO_API_KEY", senderEmail: "BREVO_SENDER_EMAIL", senderName: "BREVO_SENDER_NAME" } },
    storage: { provider: "b2", map: { keyId: "B2_KEY_ID", applicationKey: "B2_APPLICATION_KEY", bucket: "B2_BUCKET", endpoint: "B2_ENDPOINT", region: "B2_REGION" } },
    push: { provider: "fcm", map: { projectId: "FCM_PROJECT_ID", clientEmail: "FCM_CLIENT_EMAIL", privateKey: "FCM_PRIVATE_KEY" } },
    database: { provider: "turso", map: { url: "TURSO_DATABASE_URL", authToken: "TURSO_AUTH_TOKEN" } }
  };
  const OTHER_ENV = ["OPENAI_API_KEY", "SQUAD_SECRET_KEY", "SQUAD_PUBLIC_KEY", "AGORA_APP_ID", "AGORA_APP_CERTIFICATE", "JWT_SECRET", "CONTROL_ENCRYPTION_KEY"];
  const mask = (v) => { v = String(v || ""); return v.length <= 8 ? "••••" : v.slice(0, 3) + "••••" + v.slice(-3); };
  router.get("/hq/env-status", adminAuth, wrap(async (req, res) => {
    const groups = Object.entries(ENV_GROUPS).map(([category, g]) => ({
      category, provider: g.provider,
      vars: Object.entries(g.map).map(([field, name]) => ({ field, name, set: !!process.env[name], preview: process.env[name] ? mask(process.env[name]) : "" }))
    }));
    res.json({ success: true, groups, other: OTHER_ENV.map((n) => ({ name: n, set: !!process.env[n], preview: process.env[n] ? mask(process.env[n]) : "" })) });
  }));
  router.post("/hq/env-import", adminAuth, wrap(async (req, res) => {
    const g = ENV_GROUPS[s(req.body.category, 20)];
    if (!g) return res.status(400).json({ success: false, error: "BAD_CATEGORY" });
    const creds = {};
    Object.entries(g.map).forEach(([field, name]) => { if (process.env[name]) creds[field] = process.env[name]; });
    await audit(req, "ENV_CREDENTIAL_READ", "credentials", s(req.body.category, 20));
    res.json({ success: true, provider: g.provider, credentials: creds });
  }));


  router.post("/hq/users/:id/strikes-clear", adminAuth, wrap(async (req, res) => {
    await run("DELETE FROM user_strikes WHERE user_id=$1", [req.params.id]);
    await audit(req, "STRIKES_CLEARED", "user", req.params.id, null, await userLabel(req.params.id));
    res.json({ success: true });
  }));
  router.get("/hq/banned-devices", adminAuth, wrap(async (req, res) => {
    res.json({ success: true, items: await rows("SELECT d.device_id, d.user_id, d.reason, d.created_at, u.username FROM banned_devices d LEFT JOIN users u ON u.id=d.user_id ORDER BY d.created_at DESC LIMIT 200") });
  }));

  /* ---- SYSTEM CHECK: proves that blocks, restrictions and forced logout really work on THIS server ---- */
  function selfCall(path, token) {
    return new Promise((resolve) => {
      const r = http.get({ host: "127.0.0.1", port: process.env.PORT || 3000, path, timeout: 8000, headers: Object.assign({ accept: "application/json" }, token ? { authorization: "Bearer " + token } : {}) }, (resp) => {
        let b = ""; resp.on("data", (c) => { b += c; });
        resp.on("end", () => { let j = null; try { j = JSON.parse(b); } catch (e) { /* not json */ } resolve({ status: resp.statusCode, json: j, raw: b.slice(0, 120) }); });
      });
      r.on("error", (e) => resolve({ status: 0, error: e.message })); r.on("timeout", () => { r.destroy(); resolve({ status: 0, error: "timeout" }); });
    });
  }
  router.get("/hq/diagnose", adminAuth, wrap(async (req, res) => {
    const out = [];
    const add = (name, ok, detail) => out.push({ name, ok: !!ok, detail: detail || "" });
    for (const t of ["user_blocks", "user_suspensions", "user_restrictions", "feature_flags", "user_force_logout", "admin_meta", "account_holds", "banned_devices", "banned_words", "suspicious_events"]) {
      try { const r = await query("SELECT COUNT(*) c FROM " + t); add("Table " + t, true, (r.rows[0] ? r.rows[0].c : 0) + " rows"); }
      catch (e) { add("Table " + t, false, e.message); }
    }
    const cols = async (t) => { try { return (await query("PRAGMA table_info(" + t + ")")).rows.map((r) => r.name); } catch (e) { return []; } };
    const need = { user_blocks: ["user_id", "blocked_at", "expires_at", "reason"], user_suspensions: ["user_id", "suspended_at", "expires_at", "reason"], user_restrictions: ["user_id", "restrictions", "expires_at"] };
    for (const [t, c] of Object.entries(need)) { const have = await cols(t); const miss = c.filter((x) => !have.includes(x)); add("Columns of " + t, have.length && !miss.length, miss.length ? "missing: " + miss.join(", ") : have.length ? "ok" : "could not read"); }
    const f = await flags(); add("Switches loaded", Object.keys(f).length > 0, Object.keys(f).length + " switches");
    const secret = env.jwt && env.jwt.secret; add("JWT secret available", !!secret, "");
    const fake = "diag-" + crypto.randomBytes(4).toString("hex");
    if (secret) {
      const mk = (iat) => jwt.sign({ sub: fake, iat: iat || Math.floor(Date.now() / 1000) }, secret);
      const clean = async () => {
        await run("DELETE FROM user_blocks WHERE user_id=$1", [fake]).catch(() => {}); await run("DELETE FROM user_suspensions WHERE user_id=$1", [fake]).catch(() => {});
        await run("DELETE FROM user_restrictions WHERE user_id=$1", [fake]).catch(() => {}); await run("DELETE FROM user_force_logout WHERE user_id=$1", [fake]).catch(() => {}); forget(fake);
      };
      try {
        await clean();
        const tok = mk();
        let r = await selfCall("/api/v1/feed", tok);
        const GE = ["ACCOUNT_BLOCKED", "ACCOUNT_SUSPENDED", "RESTRICTED", "INVALID_SESSION", "SECURITY_HOLD", "MAINTENANCE"];
        add("Normal user is let through", !(r.json && GE.includes(r.json.error)), "feed answered " + r.status + (r.json && r.json.error ? " (" + r.json.error + ")" : ""));
        await run("INSERT INTO user_blocks (id,user_id,duration,reason,blocked_by,expires_at) VALUES ($1,$2,'forever','diagnostic',NULL,NULL)", [uuidv4(), fake]); forget(fake);
        r = await selfCall("/api/v1/feed", tok);
        add("BLOCK is enforced", r.json && r.json.error === "ACCOUNT_BLOCKED", "feed answered " + r.status + " " + ((r.json && r.json.error) || r.raw || r.error || ""));
        await clean();
        await run("INSERT INTO user_suspensions (id,user_id,duration,reason,suspended_by,expires_at) VALUES ($1,$2,'7days','diagnostic',NULL,$3)", [uuidv4(), fake, expiryFor("7days")]); forget(fake);
        r = await selfCall("/api/v1/feed", tok);
        add("SUSPEND is enforced", r.json && r.json.error === "ACCOUNT_SUSPENDED", "feed answered " + r.status + " " + ((r.json && r.json.error) || r.raw || r.error || ""));
        await clean();
        await run("INSERT INTO user_restrictions (id,user_id,restrictions,duration,restricted_by,expires_at) VALUES ($1,$2,$3,'24hours',NULL,$4)", [uuidv4(), fake, JSON.stringify(["feed"]), expiryFor("24hours")]); forget(fake);
        r = await selfCall("/api/v1/feed", tok);
        add("RESTRICTION is enforced", r.json && r.json.error === "RESTRICTED", "feed answered " + r.status + " " + ((r.json && r.json.error) || r.raw || r.error || ""));
        await clean();
        await run("INSERT INTO user_force_logout (user_id, after_ms) VALUES ($1,$2)", [fake, Date.now() + 60000]); forget(fake);
        r = await selfCall("/api/v1/feed", tok);
        add("FORCED LOGOUT is enforced", r.json && r.json.error === "INVALID_SESSION", "feed answered " + r.status + " " + ((r.json && r.json.error) || r.raw || r.error || ""));
        await clean();
        r = await selfCall("/api/v1/feed", tok);
        add("UNDO works (everything lifted)", !(r.json && GE.includes(r.json.error)), "feed answered " + r.status);
      } catch (e) { add("Self-test", false, e.message); }
      await (async () => { try { await run("DELETE FROM user_blocks WHERE user_id=$1", [fake]); await run("DELETE FROM user_suspensions WHERE user_id=$1", [fake]); await run("DELETE FROM user_restrictions WHERE user_id=$1", [fake]); await run("DELETE FROM user_force_logout WHERE user_id=$1", [fake]); } catch (e) { /* ignore */ } forget(fake); })();
    }
    res.json({ success: true, results: out, guardErrors: global.__hqGuardErrors || [], port: process.env.PORT || 3000, ok: out.every((x) => x.ok) });
  }));

  /* ---- live activity + geo comparison ---- */
  router.get("/hq/live", adminAuth, wrap(async (req, res) => {
    res.json({ success: true, items: await rows("SELECT e.name, e.screen, e.path, e.ok, e.created_at, u.username FROM app_events e LEFT JOIN users u ON u.id=e.user_id WHERE e.name NOT IN ('screen_view','app_foreground') ORDER BY e.created_at DESC LIMIT 40") });
  }));
  router.get("/hq/geo", adminAuth, wrap(async (req, res) => {
    const latest = await rows(`SELECT g.user_id, g.ip, g.country ip_country, g.region ip_region, g.city ip_city, g.at, u.username, u.country typed_country, u.state typed_state, u.city typed_city
      FROM user_geo g JOIN users u ON u.id=g.user_id WHERE g.at = (SELECT MAX(at) FROM user_geo x WHERE x.user_id=g.user_id) ORDER BY g.at DESC LIMIT 200`);
    const byIp = {}; latest.forEach((r) => { const k = r.ip_country || "Unknown"; byIp[k] = (byIp[k] || 0) + 1; });
    const typed = await rows("SELECT COALESCE(NULLIF(country,''),'Unknown') k, COUNT(*) c FROM users WHERE deleted_at IS NULL GROUP BY k ORDER BY c DESC LIMIT 15");
    const mismatch = latest.filter((r) => r.typed_country && r.ip_country && String(r.typed_country).toLowerCase() !== String(r.ip_country).toLowerCase());
    res.json({
      success: true,
      note: "IP location comes from the network address the app connects from. Typed location is what the person wrote on their profile.",
      byIpCountry: Object.entries(byIp).map(([k, c]) => ({ k, c })).sort((a, b) => b.c - a.c).slice(0, 15),
      byTypedCountry: typed, mismatches: mismatch.slice(0, 50), tracked: latest.length
    });
  }));
};
