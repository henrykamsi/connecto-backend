/** reportsfix.js -- POST /api/v1/reports that works with the real (Turso) table, whatever its column names are */
const express = require('express');
const { v4: uuidv4 } = require('uuid');
const jwt = require('jsonwebtoken');
const { query, run } = require('../db');
const env = require('../config/env');

const router = express.Router();
let colsCache = null;

async function columns() {
  if (colsCache) return colsCache;
  try {
    let r = await query('PRAGMA table_info(reports)');
    if (!r.rows.length) {
      await run(`CREATE TABLE IF NOT EXISTS reports (
        id TEXT PRIMARY KEY, reporter_id TEXT NOT NULL, reported_user_id TEXT, reported_post_id TEXT,
        reported_comment_id TEXT, reported_message_id TEXT, category TEXT NOT NULL, description TEXT,
        status TEXT NOT NULL DEFAULT 'open', created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, reviewed_at TEXT)`, []);
      r = await query('PRAGMA table_info(reports)');
    }
    colsCache = new Set(r.rows.map((x) => String(x.name)));
  } catch (e) { colsCache = new Set(); }
  return colsCache;
}

router.post('/reports', async (req, res) => {
  const h = req.headers.authorization || '';
  let uid;
  try { uid = String(jwt.verify(h.slice(7), env.jwt.secret).sub); }
  catch (_) { return res.status(401).json({ success: false, error: 'INVALID_SESSION' }); }
  try {
    const b = req.body || {};
    const category = String(b.category || '').slice(0, 60);
    if (!category) return res.status(400).json({ success: false, error: 'CATEGORY_REQUIRED' });
    const cols = await columns();
    const data = {
      id: uuidv4(), reporter_id: uid, reported_user_id: b.reportedUserId || null,
      category, description: b.description ? String(b.description).slice(0, 1000) : null
    };
    const postCol = cols.has('reported_post_id') ? 'reported_post_id' : (cols.has('post_id') ? 'post_id' : null);
    const msgCol = cols.has('reported_message_id') ? 'reported_message_id' : (cols.has('message_id') ? 'message_id' : null);
    if (postCol) data[postCol] = b.postId || null;
    if (msgCol) data[msgCol] = b.messageId || null;
    const keys = Object.keys(data).filter((k) => cols.size === 0 || cols.has(k));
    await run('INSERT INTO reports (' + keys.join(',') + ') VALUES (' + keys.map((_, i) => '$' + (i + 1)).join(',') + ')', keys.map((k) => data[k]));
    res.status(201).json({ success: true, report: { id: data.id } });
  } catch (e) {
    console.error('[REPORTS-FIX]', e.message);
    res.status(500).json({ success: false, error: 'SERVER_ERROR' });
  }
});

module.exports = { router };
