/* =====================================================================
 * Connecto - Phase 2 server upgrades
 * File: src/routes/phase2.js        (mount with app.use("/api/v1", router))
 *
 *  1. Notifications: 10 at a time ("See previous notifications"), 7-day
 *     wipe, actor photo/name, post title, show more / show less / turn off,
 *     delete, report, unread count (for the account switcher red dots).
 *  2. Profile visitors: 10 at a time, 7-day wipe.
 *  3. Multi-account push: one phone token can receive pushes for several
 *     accounts at the same time.
 *  4. Connecto System Notifications: "your post is live", engagement
 *     milestones, and the next-day 12:00 (Lagos) encouragement message.
 * ===================================================================== */

const express = require("express");
const { v4: uuidv4 } = require("uuid");
const { query, run } = require("../db");
const auth = require("../middleware/auth");
const { notify } = require("../services/notifications");

const router = express.Router();

const KEEP_DAYS = 7;
const SYSTEM_TITLE = "Connecto System Notification";

function stamp(ms) {
  return new Date(ms).toISOString().slice(0, 19).replace("T", " ");
}
function cutoffDays(days) {
  return stamp(Date.now() - days * 86400000);
}
function cutoffMinutes(min) {
  return stamp(Date.now() - min * 60000);
}
function clamp(n, lo, hi) {
  return Math.max(lo, Math.min(hi, n));
}

/* ------------------------------ tables ------------------------------ */

let tablesReady = null;
function ensureTables() {
  if (!tablesReady) {
    tablesReady = (async () => {
      await run(
        `CREATE TABLE IF NOT EXISTS notification_mutes (
           user_id TEXT NOT NULL, type TEXT NOT NULL,
           created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
           PRIMARY KEY (user_id, type))`
      );
      await run(
        `CREATE TABLE IF NOT EXISTS notification_weights (
           user_id TEXT NOT NULL, type TEXT NOT NULL,
           weight INTEGER NOT NULL DEFAULT 0,
           PRIMARY KEY (user_id, type))`
      );
      await run(
        `CREATE TABLE IF NOT EXISTS notification_reports (
           id TEXT PRIMARY KEY, user_id TEXT NOT NULL, notification_id TEXT NOT NULL,
           note TEXT, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`
      );
      await run(
        `CREATE TABLE IF NOT EXISTS account_push_tokens (
           token TEXT NOT NULL, user_id TEXT NOT NULL,
           active INTEGER NOT NULL DEFAULT 1,
           updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
           PRIMARY KEY (token, user_id))`
      );
      await run(
        `CREATE TABLE IF NOT EXISTS system_nudges (
           user_id TEXT NOT NULL, kind TEXT NOT NULL, ref TEXT NOT NULL,
           created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
           PRIMARY KEY (user_id, kind, ref))`
      );
      console.log("[PHASE2] tables ready");
    })().catch((e) => {
      tablesReady = null;
      throw e;
    });
  }
  return tablesReady;
}
ensureTables().catch((e) => console.error("[PHASE2] table init failed:", e.message));

/* ------------------------------ notifications ------------------------------ */

router.get("/notifications", auth, async (req, res) => {
  try {
    await ensureTables();
    const uid = req.user.id;
    const limit = clamp(parseInt(req.query.limit, 10) || 10, 1, 20);
    const before = req.query.before ? String(req.query.before) : null;
    const beforeId = req.query.beforeId ? String(req.query.beforeId) : "";

    // 7-day rule: anything older than 7 days is deleted
    await run("DELETE FROM notifications WHERE recipient_id=$1 AND created_at < $2", [
      uid,
      cutoffDays(KEEP_DAYS)
    ]);

    // types the user turned off / asked to see less of (never hides SYSTEM alerts)
    const hidden = new Set();
    try {
      const m = await query("SELECT type FROM notification_mutes WHERE user_id=$1", [uid]);
      m.rows.forEach((r) => hidden.add(String(r.type)));
      const w = await query("SELECT type FROM notification_weights WHERE user_id=$1 AND weight <= -3", [uid]);
      w.rows.forEach((r) => hidden.add(String(r.type)));
    } catch (e) {
      /* optional */
    }

    const params = [uid, cutoffDays(KEEP_DAYS)];
    let sql =
      "SELECT n.*, u.first_name AS actor_first_name, u.surname AS actor_surname, " +
      "u.username AS actor_username, u.profile_photo_media_id AS actor_photo " +
      "FROM notifications n LEFT JOIN users u ON u.id = n.actor_id " +
      "WHERE n.recipient_id=$1 AND n.created_at >= $2";
    for (const t of hidden) {
      if (t.startsWith("SYSTEM")) continue;
      params.push(t);
      sql += " AND n.type <> $" + params.length;
    }
    if (before) {
      params.push(before);
      const a = params.length;
      params.push(before);
      const b = params.length;
      params.push(beforeId);
      const c = params.length;
      sql += " AND (n.created_at < $" + a + " OR (n.created_at = $" + b + " AND n.id < $" + c + "))";
    }
    params.push(limit + 1);
    sql += " ORDER BY n.created_at DESC, n.id DESC LIMIT $" + params.length;

    const r = await query(sql, params);
    const hasMore = r.rows.length > limit;
    const page = r.rows.slice(0, limit);

    // post titles ("liked your video 'xyz'")
    const titles = {};
    const postIds = [
      ...new Set(
        page
          .filter((x) => String(x.target_type || "").toLowerCase() === "post" && x.target_id)
          .map((x) => String(x.target_id))
      )
    ];
    if (postIds.length) {
      try {
        const ph = postIds.map((_, i) => "$" + (i + 1)).join(",");
        const pr = await query(
          "SELECT p.id, p.text, (SELECT m.type FROM media m WHERE m.post_id=p.id AND m.deleted_at IS NULL " +
            "ORDER BY m.created_at ASC LIMIT 1) AS media_type FROM posts p WHERE p.id IN (" + ph + ")",
          postIds
        );
        for (const p of pr.rows) {
          const line = String(p.text || "").split("\n").map((s) => s.trim()).find((s) => s) || "";
          titles[p.id] = {
            title: line.length > 60 ? line.slice(0, 57) + "..." : line,
            media: p.media_type || null
          };
        }
      } catch (e) {
        /* titles are optional */
      }
    }

    const items = page.map((x) => {
      const t = titles[x.target_id] || {};
      const name = [x.actor_first_name, x.actor_surname].filter(Boolean).join(" ") || x.actor_username || null;
      return {
        id: x.id,
        type: x.type,
        title: x.title,
        body: x.body,
        actor_id: x.actor_id || null,
        actor_name: name,
        actor_username: x.actor_username || null,
        actor_photo: x.actor_photo || null,
        target_type: x.target_type || null,
        target_id: x.target_id || null,
        target_title: t.title || null,
        target_media_type: t.media || null,
        read_at: x.read_at || null,
        created_at: x.created_at,
        data: typeof x.data === "string" ? x.data : JSON.stringify(x.data || {}),
        is_system: String(x.type || "").startsWith("SYSTEM")
      };
    });

    const last = page[page.length - 1];
    res.json({
      success: true,
      notifications: items,
      hasMore,
      next_before: last ? last.created_at : null,
      next_before_id: last ? last.id : null,
      keep_days: KEEP_DAYS
    });
  } catch (e) {
    console.error("[PHASE2] notifications:", e.message);
    res.status(500).json({ success: false, error: "NOTIFICATIONS_FAILED" });
  }
});

router.get("/notifications/unread-count", auth, async (req, res) => {
  try {
    const r = await query(
      "SELECT COUNT(*) AS c FROM notifications WHERE recipient_id=$1 AND read_at IS NULL AND created_at >= $2",
      [req.user.id, cutoffDays(KEEP_DAYS)]
    );
    res.json({ success: true, count: Number((r.rows[0] && r.rows[0].c) || 0) });
  } catch (e) {
    res.status(500).json({ success: false, error: "COUNT_FAILED" });
  }
});

router.delete("/notifications/:id", auth, async (req, res) => {
  try {
    await run("DELETE FROM notifications WHERE id=$1 AND recipient_id=$2", [req.params.id, req.user.id]);
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ success: false, error: "DELETE_FAILED" });
  }
});

// action: "more" | "less" | "mute"
router.post("/notifications/:id/feedback", auth, async (req, res) => {
  try {
    await ensureTables();
    const action = String((req.body && req.body.action) || "");
    const r = await query("SELECT type FROM notifications WHERE id=$1 AND recipient_id=$2 LIMIT 1", [
      req.params.id,
      req.user.id
    ]);
    if (!r.rows.length) return res.status(404).json({ success: false, error: "NOT_FOUND" });
    const type = String(r.rows[0].type);
    if (type.startsWith("SYSTEM")) {
      return res.status(400).json({ success: false, error: "SYSTEM_ALERTS_CANNOT_BE_TURNED_OFF" });
    }
    if (action === "mute") {
      await run("INSERT INTO notification_mutes (user_id,type) VALUES ($1,$2) ON CONFLICT(user_id,type) DO NOTHING", [
        req.user.id,
        type
      ]);
    } else if (action === "more" || action === "less") {
      const delta = action === "more" ? 1 : -1;
      const cur = await query("SELECT weight FROM notification_weights WHERE user_id=$1 AND type=$2", [req.user.id, type]);
      const next = clamp((cur.rows.length ? Number(cur.rows[0].weight) : 0) + delta, -3, 3);
      await run(
        `INSERT INTO notification_weights (user_id,type,weight) VALUES ($1,$2,$3)
         ON CONFLICT(user_id,type) DO UPDATE SET weight=$3`,
        [req.user.id, type, next]
      );
      if (action === "more") {
        await run("DELETE FROM notification_mutes WHERE user_id=$1 AND type=$2", [req.user.id, type]);
      }
    } else {
      return res.status(400).json({ success: false, error: "BAD_ACTION" });
    }
    res.json({ success: true, type, action });
  } catch (e) {
    console.error("[PHASE2] feedback:", e.message);
    res.status(500).json({ success: false, error: "FEEDBACK_FAILED" });
  }
});

router.post("/notifications/:id/report", auth, async (req, res) => {
  try {
    await ensureTables();
    await run("INSERT INTO notification_reports (id,user_id,notification_id,note) VALUES ($1,$2,$3,$4)", [
      uuidv4(),
      req.user.id,
      req.params.id,
      String((req.body && req.body.note) || "").slice(0, 500)
    ]);
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ success: false, error: "REPORT_FAILED" });
  }
});

/* ------------------------------ profile visitors ------------------------------ */

router.get("/analytics/visitors", auth, async (req, res) => {
  try {
    const uid = req.user.id;
    const paid = await query(
      "SELECT 1 FROM shop_purchases WHERE user_id=$1 AND item_id='analytics' AND (expires_at IS NULL OR expires_at > CURRENT_TIMESTAMP) LIMIT 1",
      [uid]
    );
    const isPaid = paid.rows.length > 0;
    const adUnlocked = await query(
      "SELECT 1 FROM shop_purchases WHERE user_id=$1 AND item_id='analytics_ad' AND expires_at > CURRENT_TIMESTAMP LIMIT 1",
      [uid]
    );
    if (!isPaid && !adUnlocked.rows.length) {
      return res.json({ success: true, isPaid: false, visitors: [], hasMore: false, nextOffset: 0 });
    }

    // 7-day rule: older visits are wiped
    const cut = cutoffDays(KEEP_DAYS);
    await run("DELETE FROM profile_views WHERE user_id=$1 AND created_at < $2", [uid, cut]);

    const cap = isPaid ? 100 : 30;
    const pageSize = clamp(parseInt(req.query.limit, 10) || 10, 1, 10);
    const offset = Math.max(0, parseInt(req.query.offset, 10) || 0);
    if (offset >= cap) {
      return res.json({ success: true, isPaid, visitors: [], hasMore: false, nextOffset: offset });
    }
    const take = Math.min(pageSize, cap - offset);

    const r = await query(
      "SELECT pv.created_at AS time, u.first_name, u.surname, u.username, u.profile_photo_media_id, u.country, u.gender " +
        "FROM profile_views pv JOIN users u ON u.id = pv.viewer_id " +
        "WHERE pv.user_id=$1 AND pv.created_at >= $2 ORDER BY pv.created_at DESC LIMIT $3 OFFSET $4",
      [uid, cut, take + 1, offset]
    );
    const more = r.rows.length > take && offset + take < cap;
    const rows = r.rows.slice(0, take).map((v) => {
      if (isPaid) return v;
      return {
        first_name: v.first_name,
        surname: v.surname,
        username: v.username,
        profile_photo_media_id: v.profile_photo_media_id,
        time: v.time
      };
    });
    res.json({ success: true, isPaid, visitors: rows, hasMore: more, nextOffset: offset + rows.length, keep_days: KEEP_DAYS });
  } catch (e) {
    console.error("[PHASE2] visitors:", e.message);
    res.status(500).json({ success: false, error: "VISITORS_FAILED" });
  }
});

/* ------------------------------ multi-account push ------------------------------ */
// The original handlers still run afterwards (next()). These only add a
// (token, account) pair so one phone can get pushes for every saved account.

router.post("/devices", auth, async (req, res, next) => {
  try {
    await ensureTables();
    const t = String((req.body && req.body.fcmToken) || "").trim();
    if (t) {
      await run(
        `INSERT INTO account_push_tokens (token,user_id,active,updated_at) VALUES ($1,$2,1,CURRENT_TIMESTAMP)
         ON CONFLICT(token,user_id) DO UPDATE SET active=1, updated_at=CURRENT_TIMESTAMP`,
        [t, req.user.id]
      );
    }
  } catch (e) {
    console.error("[PHASE2] devices pair:", e.message);
  }
  next();
});

router.delete("/devices/:token", auth, async (req, res, next) => {
  try {
    await ensureTables();
    await run("UPDATE account_push_tokens SET active=0, updated_at=CURRENT_TIMESTAMP WHERE token=$1 AND user_id=$2", [
      req.params.token,
      req.user.id
    ]);
  } catch (e) {
    console.error("[PHASE2] devices unpair:", e.message);
  }
  next();
});

/* ------------------------------ system notifications ------------------------------ */

async function firstTime(userId, kind, ref) {
  const r = await query("SELECT 1 FROM system_nudges WHERE user_id=$1 AND kind=$2 AND ref=$3 LIMIT 1", [userId, kind, ref]);
  if (r.rows.length) return false;
  await run("INSERT INTO system_nudges (user_id,kind,ref) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING", [userId, kind, ref]);
  return true;
}

async function tickPostPublished() {
  const since = cutoffMinutes(20);
  let rows;
  try {
    rows = (
      await query(
        "SELECT p.id, p.author_id FROM posts p WHERE p.created_at >= $1 AND p.author_id IS NOT NULL " +
          "AND COALESCE(p.status,'published') = 'published' AND p.original_post_id IS NULL ORDER BY p.created_at DESC LIMIT 50",
        [since]
      )
    ).rows;
  } catch (e) {
    rows = (
      await query(
        "SELECT p.id, p.author_id FROM posts p WHERE p.created_at >= $1 AND p.author_id IS NOT NULL ORDER BY p.created_at DESC LIMIT 50",
        [since]
      )
    ).rows;
  }
  for (const p of rows) {
    if (!(await firstTime(p.author_id, "post_published", p.id))) continue;
    await notify({
      userId: p.author_id,
      type: "SYSTEM_POST_PUBLISHED",
      title: SYSTEM_TITLE,
      body: "Your post has been posted. Tap to view it.",
      targetType: "post",
      targetId: p.id
    });
  }
}

const MILESTONES = [
  { key: "likes", label: "reactions", steps: [10, 50, 100, 500, 1000, 5000],
    sql: "SELECT p.id AS post_id, p.author_id, COUNT(r.id) AS c FROM posts p JOIN reactions r ON r.post_id=p.id " +
         "WHERE p.created_at >= $1 GROUP BY p.id, p.author_id HAVING COUNT(r.id) >= $2" },
  { key: "comments", label: "comments", steps: [5, 20, 50, 100, 500],
    sql: "SELECT p.id AS post_id, p.author_id, COUNT(c.id) AS c FROM posts p JOIN comments c ON c.post_id=p.id " +
         "WHERE p.created_at >= $1 AND c.deleted_at IS NULL GROUP BY p.id, p.author_id HAVING COUNT(c.id) >= $2" },
  { key: "views", label: "views", steps: [100, 500, 1000, 5000, 10000],
    sql: "SELECT p.id AS post_id, p.author_id, COALESCE(p.view_count,0) AS c FROM posts p " +
         "WHERE p.created_at >= $1 AND COALESCE(p.view_count,0) >= $2" }
];

async function tickMilestones() {
  const since = cutoffDays(7);
  for (const m of MILESTONES) {
    let rows = [];
    try {
      rows = (await query(m.sql, [since, m.steps[0]])).rows;
    } catch (e) {
      continue; // table or column not present: skip this metric
    }
    for (const row of rows) {
      const count = Number(row.c);
      const hit = m.steps.filter((s) => count >= s);
      if (!hit.length) continue;
      const top = hit[hit.length - 1];
      const ref = row.post_id + ":" + m.key + ":" + top;
      if (!(await firstTime(row.author_id, "milestone", ref))) continue;
      // record the lower steps too so they never fire later
      for (const s of hit.slice(0, -1)) {
        await run("INSERT INTO system_nudges (user_id,kind,ref) VALUES ($1,'milestone',$2) ON CONFLICT DO NOTHING", [
          row.author_id,
          row.post_id + ":" + m.key + ":" + s
        ]);
      }
      await notify({
        userId: row.author_id,
        type: "SYSTEM_POST_MILESTONE",
        title: SYSTEM_TITLE,
        body: "Your post is getting great engagement: it has reached " + top + " " + m.label + ". Keep posting!",
        targetType: "post",
        targetId: row.post_id
      });
    }
  }
}

// "Next day around 12:00": Lagos time is UTC+1 (no daylight saving)
async function tickWelcome() {
  const lagosNow = new Date(Date.now() + 3600000);
  if (lagosNow.getUTCHours() < 12) return;
  const lagosMidnightUtcMs = Date.UTC(lagosNow.getUTCFullYear(), lagosNow.getUTCMonth(), lagosNow.getUTCDate()) - 3600000;
  const r = await query(
    "SELECT id, first_name, username FROM users WHERE created_at < $1 AND created_at >= $2 " +
      "AND COALESCE(account_status,'active')='active' ORDER BY created_at DESC LIMIT 100",
    [stamp(lagosMidnightUtcMs), stamp(Date.now() - 72 * 3600000)]
  );
  for (const u of r.rows) {
    if (!(await firstTime(u.id, "welcome", "day1"))) continue;
    const name = u.first_name || u.username || "there";
    await notify({
      userId: u.id,
      type: "SYSTEM_WELCOME",
      title: SYSTEM_TITLE,
      body:
        "Hi " + name + ", welcome to Connecto! Get started today: post a photo, a short video or a thought, " +
        "and add a profile photo so friends can find you."
    });
  }
}

let ticking = false;
async function systemTick() {
  if (ticking) return;
  ticking = true;
  try {
    await ensureTables();
    await tickPostPublished().catch((e) => console.error("[PHASE2] post tick:", e.message));
    await tickMilestones().catch((e) => console.error("[PHASE2] milestone tick:", e.message));
    await tickWelcome().catch((e) => console.error("[PHASE2] welcome tick:", e.message));
  } finally {
    ticking = false;
  }
}

async function purgeOld() {
  try {
    await ensureTables();
    const cut = cutoffDays(KEEP_DAYS);
    await run("DELETE FROM profile_views WHERE created_at < $1", [cut]);
    await run("DELETE FROM notifications WHERE created_at < $1", [cut]);
    await run("DELETE FROM system_nudges WHERE created_at < $1", [cutoffDays(30)]);
  } catch (e) {
    console.error("[PHASE2] purge:", e.message);
  }
}

if (!process.env.CONNECTO_DISABLE_CRON) {
  const t1 = setTimeout(systemTick, 45000);
  const t2 = setInterval(systemTick, 2 * 60 * 1000);
  const t3 = setTimeout(purgeOld, 60000);
  const t4 = setInterval(purgeOld, 6 * 3600 * 1000);
  [t1, t2, t3, t4].forEach((t) => t && t.unref && t.unref());
}

module.exports = { router, _test: { cutoffDays, stamp, systemTick, purgeOld } };
