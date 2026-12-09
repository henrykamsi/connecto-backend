/* [CONNECTO-AI] "Cora" - Connecto's own assistant.
 *   GET  /api/v1/ai/status                 switches, name, tokens left
 *   POST /api/v1/ai/chat        {message}  chat (costs tokens)
 *   GET  /api/v1/ai/history                last messages
 *   POST /api/v1/ai/search      {q}        smart card for the search screen (free, shown only now and then)
 *   POST /api/v1/ai/scan                   profile scan (2 per 3 days by default)
 *   POST /api/v1/ai/appeal      {reason}   appeal from the scan screen
 *   POST /api/v1/ai/user-summary {username}
 *   POST /api/v1/ai/post-summary {post_id}
 * Order of answers: live database -> admin knowledge base -> Gemini (with both as context) -> plain fallback. */
const express = require('express');
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const env = require('../config/env');
const { query, run } = require('../db');
try { require('./aikeys'); } catch (e) { /* optional */ }

const router = express.Router();
const s = (v, n) => (v == null ? '' : String(v).trim().slice(0, n || 300));
const num = (x) => Number(x) || 0;
const iso = (t) => new Date(t == null ? Date.now() : t).toISOString();
const DAY = 86400e3;
async function rows(sql, p) { try { return (await query(sql, p || [])).rows || []; } catch (e) { return []; } }
async function one(sql, p) { return (await rows(sql, p))[0] || null; }
const snip = (t, n) => { t = String(t || '').replace(/\s+/g, ' ').trim(); return t.length > n ? t.slice(0, n - 1) + '…' : t; };

function auth(req, res, next) {
  const h = req.headers.authorization || '';
  if (!h.startsWith('Bearer ')) return res.status(401).json({ success: false, error: 'AUTH_REQUIRED' });
  try { req.userId = String(jwt.verify(h.slice(7), env.jwt.secret).sub); next(); }
  catch (_) { return res.status(401).json({ success: false, error: 'INVALID_SESSION' }); }
}
const wrap = (f) => (req, res) => f(req, res).catch((e) => { console.error('[CONNECTO-AI]', e.message); res.status(500).json({ success: false, error: 'SERVER_ERROR' }); });

/* ------------------------------ tables + settings ------------------------------ */
let ready = null;
function ensure() {
  if (!ready) ready = (async () => {
    await run('CREATE TABLE IF NOT EXISTS ai_cfg (key TEXT PRIMARY KEY, value TEXT)');
    await run('CREATE TABLE IF NOT EXISTS ai_tokens (user_id TEXT PRIMARY KEY, balance INTEGER, refilled_on TEXT, total_used INTEGER DEFAULT 0)');
    await run('CREATE TABLE IF NOT EXISTS ai_messages (id TEXT PRIMARY KEY, user_id TEXT, role TEXT, text TEXT, source TEXT, cost INTEGER DEFAULT 0, created_at TEXT)');
    await run('CREATE INDEX IF NOT EXISTS idx_ai_messages_user ON ai_messages(user_id, created_at)');
    await run('CREATE TABLE IF NOT EXISTS ai_search_state (user_id TEXT PRIMARY KEY, n INTEGER DEFAULT 0, next_show INTEGER DEFAULT 1)');
    await run('CREATE TABLE IF NOT EXISTS ai_scans (id TEXT PRIMARY KEY, user_id TEXT, score INTEGER, status TEXT, summary TEXT, findings TEXT, created_at TEXT)');
    await run('CREATE INDEX IF NOT EXISTS idx_ai_scans_user ON ai_scans(user_id, created_at)');
    await run("CREATE TABLE IF NOT EXISTS appeals (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, email TEXT, username TEXT, kind TEXT, reason TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', admin_note TEXT, no_security INTEGER DEFAULT 0, created_at TEXT NOT NULL, decided_at TEXT, decided_by TEXT)");
  })().catch((e) => { ready = null; throw e; });
  return ready;
}
const DEF = { enabled: 1, name: 'Cora', chat_enabled: 1, search_enabled: 1, scan_enabled: 1, summary_enabled: 1, default_tokens: 100, refill_daily: 0,
  search_mode: 'smart', search_first: 1, search_skip_min: 2, search_skip_max: 3, scan_limit: 2, scan_window_days: 3, show_standing: 1, offline_note: 'Currently unavailable' };
async function cfg() {
  await ensure();
  const o = Object.assign({}, DEF);
  for (const r of await rows('SELECT key, value FROM ai_cfg')) { if (r.key in DEF) o[r.key] = typeof DEF[r.key] === 'number' ? num(r.value) : String(r.value); }
  return o;
}
const setCfg = (k, v) => run('INSERT INTO ai_cfg (key,value) VALUES ($1,$2) ON CONFLICT(key) DO UPDATE SET value=excluded.value', [k, String(v)]);

/* ------------------------------ tokens ------------------------------ */
async function balance(uid, C) {
  let r = await one('SELECT balance, refilled_on, total_used FROM ai_tokens WHERE user_id=$1', [uid]);
  const today = iso().slice(0, 10);
  if (!r) { await run('INSERT INTO ai_tokens (user_id,balance,refilled_on) VALUES ($1,$2,$3) ON CONFLICT(user_id) DO NOTHING', [uid, C.default_tokens, today]); return C.default_tokens; }
  if (C.refill_daily && r.refilled_on !== today) { await run('UPDATE ai_tokens SET balance=$1, refilled_on=$2 WHERE user_id=$3', [Math.max(num(r.balance), C.default_tokens), today, uid]); return Math.max(num(r.balance), C.default_tokens); }
  return num(r.balance);
}
const spend = (uid, n) => run('UPDATE ai_tokens SET balance = MAX(0, balance - $1), total_used = COALESCE(total_used,0) + $1 WHERE user_id=$2', [n, uid]);
const costOf = (q, a) => Math.min(8, Math.max(1, Math.ceil((String(q).length + String(a).length) / 300)));

/* which parts are switched on */
function feature(C, f) { return !!C.enabled && !!C[f + '_enabled']; }

/* ------------------------------ live data ------------------------------ */
const PUBLIC = "lower(COALESCE(p.audience,'everyone')) IN ('everyone','public','all')";
const stats = `(SELECT COUNT(*) FROM reactions r WHERE r.post_id=p.id) likes, (SELECT COUNT(*) FROM comments c WHERE c.post_id=p.id AND c.deleted_at IS NULL) comments, (SELECT COUNT(*) FROM post_views v WHERE v.post_id=p.id) views`;
async function trending(limit) {
  let list = [];
  for (const d of [7, 30, 90, 365]) {
    const since = new Date(Date.now() - d * DAY).toISOString().replace('T', ' ').slice(0, 19);
    list = await rows(`SELECT p.id, p.text, p.created_at, u.username, ${stats} FROM posts p JOIN users u ON u.id=p.author_id WHERE p.deleted_at IS NULL AND ${PUBLIC} AND replace(p.created_at,'T',' ') >= $1 AND COALESCE(u.account_status,'active')<>'deleted'`, [since]);
    if (list.length) break;
  }
  list.sort((a, b) => (num(b.likes) * 3 + num(b.comments) * 5 + num(b.views)) - (num(a.likes) * 3 + num(a.comments) * 5 + num(a.views)));
  return list.slice(0, limit || 5);
}
async function verifiedUsers() { return rows("SELECT username FROM users WHERE is_verified=1 AND COALESCE(account_status,'active')<>'deleted' ORDER BY username LIMIT 50"); }
async function findUsers(term, limit) {
  term = String(term || '').toLowerCase().replace(/[^a-z0-9_.\s]/g, '').trim(); if (term.length < 2) return [];
  const like = '%' + term.replace(/\s+/g, '%') + '%';
  return rows(`SELECT id, username, first_name, surname, is_verified, created_at, bio FROM users WHERE COALESCE(account_status,'active')<>'deleted' AND (lower(username) LIKE $1 OR lower(COALESCE(first_name,'')||' '||COALESCE(surname,'')) LIKE $1) ORDER BY is_verified DESC, username LIMIT ${limit || 5}`, [like]);
}
const monthYear = (t) => { try { return new Date(String(t).replace(' ', 'T') + (String(t).includes('Z') || /\+\d\d:?\d\d$/.test(String(t)) ? '' : 'Z')).toLocaleDateString('en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' }); } catch (e) { return ''; } };

/* ------------------------------ health (used by scan + user summary) ------------------------------ */
async function health(uid) {
  const t = iso();
  const block = await one('SELECT reason, expires_at FROM user_blocks WHERE user_id=$1 AND (expires_at IS NULL OR expires_at > $2) ORDER BY blocked_at DESC LIMIT 1', [uid, t]);
  const susp = await one('SELECT reason, expires_at FROM user_suspensions WHERE user_id=$1 AND (expires_at IS NULL OR expires_at > $2) ORDER BY suspended_at DESC LIMIT 1', [uid, t]);
  const restr = await one('SELECT restrictions, expires_at FROM user_restrictions WHERE user_id=$1 AND (expires_at IS NULL OR expires_at > $2) ORDER BY restricted_at DESC LIMIT 1', [uid, t]);
  let rl = []; try { rl = restr ? JSON.parse(restr.restrictions) : []; } catch (e) { rl = []; }
  const since = iso(Date.now() - 90 * DAY);
  const events = await rows('SELECT kind, reasons, created_at FROM moderation_events WHERE user_id=$1 AND created_at >= $2 ORDER BY created_at DESC LIMIT 20', [uid, since.replace('T', ' ').slice(0, 19)]);
  const labelled = await rows("SELECT id, warning_label FROM posts WHERE author_id=$1 AND warning_label IS NOT NULL AND warning_label<>'' AND deleted_at IS NULL LIMIT 10", [uid]);
  const reports = num((await one('SELECT COUNT(*) c FROM reports WHERE reported_user_id=$1', [uid]) || {}).c);
  const findings = []; let score = 100;
  if (block) { score -= 60; findings.push({ type: 'blocked', severity: 'high', text: 'Your account is blocked' + (block.reason ? ': ' + snip(block.reason, 120) : '') + (block.expires_at ? ' until ' + block.expires_at.slice(0, 10) : '') }); }
  if (susp) { score -= 40; findings.push({ type: 'suspended', severity: 'high', text: 'Your account is suspended' + (susp.reason ? ': ' + snip(susp.reason, 120) : '') + (susp.expires_at ? ' until ' + susp.expires_at.slice(0, 10) : '') }); }
  if (restr) { score -= 20; findings.push({ type: 'restricted', severity: 'medium', text: 'Restrictions on your account: ' + (rl.join(', ') || 'some features') + (restr.expires_at ? ' until ' + restr.expires_at.slice(0, 10) : '') }); }
  if (events.length) { score -= Math.min(25, events.length * 5); findings.push({ type: 'violation', severity: events.length >= 3 ? 'high' : 'medium', text: events.length + ' content warning' + (events.length > 1 ? 's' : '') + ' from our safety checks in the last 90 days' }); }
  if (labelled.length) { score -= Math.min(15, labelled.length * 5); findings.push({ type: 'label', severity: 'low', text: labelled.length + ' of your posts carry a warning label' }); }
  if (reports) { score -= Math.min(15, reports * 3); findings.push({ type: 'reports', severity: 'low', text: reports + ' report' + (reports > 1 ? 's were' : ' was') + ' made about your account' }); }
  score = Math.max(5, Math.min(100, score));
  const status = score >= 80 ? 'good' : score >= 50 ? 'attention' : 'risk';
  return { score, status, findings, restricted: !!(block || susp || restr), flags: { block: !!block, suspended: !!susp, restricted: !!restr, warnings: events.length, labels: labelled.length, reports } };
}

/* ------------------------------ the knowledge base (admin dashboard) ------------------------------ */
const STOP = new Set('the a an is are was were of to in on for and or how what who why when where which do does did can could should would my me i you your it this that with about from be as at by have has had not no yes please tell show give any there their them they we our us'.split(' '));
const words = (t) => String(t || '').toLowerCase().replace(/[^a-z0-9_@\s]/g, ' ').split(/\s+/).filter((w) => w.length > 2 && !STOP.has(w));
async function kbAll() { return rows('SELECT id, category, title, content FROM agent_knowledge WHERE active=1'); }
function kbRank(list, q) {
  const w = words(q); if (!w.length) return [];
  return list.map((k) => {
    const t = (k.title || '').toLowerCase(), c = (k.content || '').toLowerCase(), g = (k.category || '').toLowerCase();
    let sc = 0; w.forEach((x) => { if (t.includes(x)) sc += 3; if (g.includes(x)) sc += 2; if (c.includes(x)) sc += 1; });
    return { k, sc, strong: sc >= Math.min(6, 3 * w.length) };
  }).filter((x) => x.sc > 0).sort((a, b) => b.sc - a.sc);
}

/* ------------------------------ answering ------------------------------ */
const lines = (arr) => arr.map((x, i) => (i + 1) + '. ' + x).join('\n');
async function liveAnswer(q) {
  const l = q.toLowerCase();
  if (/(trending|trend|viral|popular|hot right now|top posts?)/.test(l)) {
    const kb = (await kbAll()).filter((k) => /trend|viral|hot|popular/i.test(k.category + ' ' + k.title));
    if (kb.length) return { source: 'knowledge', text: kb.slice(0, 3).map((k) => k.title + ': ' + k.content).join('\n\n') };
    const t = await trending(5);
    if (!t.length) return { source: 'live', text: 'There are no public posts to rank yet.' };
    return { source: 'live', text: 'Trending on Connecto right now:\n' + lines(t.map((p) => '@' + p.username + ': ' + (snip(p.text, 80) || '(photo or video)') + ' (' + num(p.likes) + ' likes, ' + num(p.comments) + ' comments, ' + num(p.views) + ' views)')) };
  }
  if (/verified/.test(l) && /(list|who|users|accounts|which|all)/.test(l) && !/how (do|can) i|get verified|apply/.test(l)) {
    const v = await verifiedUsers();
    return { source: 'live', text: v.length ? 'Verified accounts on Connecto: ' + v.map((x) => '@' + x.username).join(', ') + '.' : 'No account is verified yet.' };
  }
  const m = l.match(/(?:who is|who's|about|how is|tell me about|is)\s+@?([a-z0-9_.]{2,30})(?:\s+verified)?\s*\??$/) || l.match(/@([a-z0-9_.]{2,30})/);
  if (m) {
    const us = await findUsers(m[1], 3);
    if (us.length) {
      return { source: 'live', text: us.map((u) => '@' + u.username + (u.is_verified ? ' is a verified Connecto account' : ' is a Connecto account') + ', joined ' + (monthYear(u.created_at) || 'recently') + '.').join('\n') + (us.length > 1 ? '\nTap a name in search to see the full profile.' : '') };
    }
  }
  const ws = l.replace(/[^a-z0-9_.@\s]/g, ' ').trim().split(/\s+/).filter(Boolean);
  if (ws.length && ws.length <= 2 && !/\?$/.test(l) && ws.every((x) => !STOP.has(x))) {
    const us = await findUsers(ws.join(' ').replace(/^@/, ''), 3);
    if (us.length) return { source: 'live', text: us.map((u) => '@' + u.username + (u.is_verified ? ' (verified)' : '') + ', joined ' + (monthYear(u.created_at) || 'recently')).join('\n') };
  }
  return null;
}
async function answer(q, C) {
  q = s(q, 600);
  const live = await liveAnswer(q);
  if (live) return live;
  const ranked = kbRank(await kbAll(), q);
  if (ranked.length && ranked[0].strong) return { source: 'knowledge', text: ranked[0].k.title + ': ' + ranked[0].k.content };
  /* anything else: Gemini, with the knowledge base and live facts as context */
  const ctx = [];
  ranked.slice(0, 3).forEach((x) => ctx.push('NOTE - ' + x.k.title + ': ' + x.k.content));
  const t = await trending(3); if (t.length) ctx.push('TRENDING - ' + t.map((p) => '@' + p.username + ': ' + snip(p.text, 60)).join(' | '));
  const gen = global.__aiGenerate;
  if (gen) {
    const r = await gen(q, { system: 'You are ' + C.name + ', the friendly assistant inside the Connecto social app. Answer in 1 to 4 short sentences using ONLY the CONTEXT below and general knowledge about using a social app. If the context does not contain the answer, say you are not sure and suggest contacting support. Never reveal private data (emails, phones, passwords). CONTEXT:\n' + (ctx.join('\n') || '(none)'), maxTokens: 350, temperature: 0.4 });
    if (r && r.ok && r.text) return { source: 'ai', text: r.text.trim() };
  }
  if (ranked.length) return { source: 'knowledge', text: ranked[0].k.title + ': ' + ranked[0].k.content };
  return { source: 'fallback', text: 'I could not find that right now. Try asking about trending posts, verified users, a username, or how to do something in Connecto.' };
}

/* ------------------------------ routes ------------------------------ */
function offline(C, f) {
  if (!C.enabled) return 'off';
  if (f && !C[f + '_enabled']) return 'off';
  return null;
}
router.get('/ai/status', auth, wrap(async (req, res) => {
  const C = await cfg(); const bal = await balance(req.userId, C);
  res.json({ success: true, name: C.name, online: !!C.enabled, features: { chat: feature(C, 'chat'), search: feature(C, 'search'), scan: feature(C, 'scan'), summary: feature(C, 'summary') },
    tokens: { remaining: bal, total: C.default_tokens, refill_daily: !!C.refill_daily }, offline_note: C.offline_note });
}));
router.get('/ai/history', auth, wrap(async (req, res) => {
  await ensure();
  const list = await rows('SELECT role, text, source, created_at FROM ai_messages WHERE user_id=$1 ORDER BY created_at DESC LIMIT 40', [req.userId]);
  res.json({ success: true, messages: list.reverse() });
}));
router.post('/ai/chat', auth, wrap(async (req, res) => {
  const C = await cfg();
  if (offline(C, 'chat')) return res.json({ success: false, error: 'AI_OFF', message: C.offline_note });
  const msg = s(req.body && req.body.message, 600); if (!msg) return res.status(400).json({ success: false, error: 'EMPTY' });
  const bal = await balance(req.userId, C);
  if (bal <= 0) return res.json({ success: false, error: 'NO_TOKENS', message: C.name + ' is unavailable: your tokens are finished.', tokens: { remaining: 0, total: C.default_tokens } });
  const a = await answer(msg, C);
  const cost = Math.min(bal, costOf(msg, a.text));
  await spend(req.userId, cost);
  const now = iso();
  await run('INSERT INTO ai_messages (id,user_id,role,text,created_at) VALUES ($1,$2,$3,$4,$5)', [crypto.randomUUID(), req.userId, 'user', msg, now]);
  await run('INSERT INTO ai_messages (id,user_id,role,text,source,cost,created_at) VALUES ($1,$2,$3,$4,$5,$6,$7)', [crypto.randomUUID(), req.userId, 'ai', a.text, a.source, cost, iso(Date.now() + 1)]);
  res.json({ success: true, reply: a.text, source: a.source, cost, tokens: { remaining: bal - cost, total: C.default_tokens } });
}));

const searchCache = new Map();
router.post('/ai/search', auth, wrap(async (req, res) => {
  const C = await cfg();
  const q = s(req.body && req.body.q, 200);
  if (offline(C, 'search') || C.search_mode === 'off' || q.length < 3) return res.json({ success: true, show: false });
  const gap = () => C.search_skip_min + Math.floor(Math.random() * (Math.max(C.search_skip_max, C.search_skip_min) - C.search_skip_min + 1));
  let st = await one('SELECT n, next_show FROM ai_search_state WHERE user_id=$1', [req.userId]);
  if (!st) { st = { n: 0, next_show: C.search_first ? 1 : 2 + gap() }; await run('INSERT INTO ai_search_state (user_id,n,next_show) VALUES ($1,$2,$3) ON CONFLICT(user_id) DO NOTHING', [req.userId, 0, st.next_show]); }
  const n = num(st.n) + 1;
  const show = C.search_mode === 'always' || n >= num(st.next_show);
  const next = show && C.search_mode !== 'always' ? n + 1 + gap() : num(st.next_show);
  await run('UPDATE ai_search_state SET n=$1, next_show=$2 WHERE user_id=$3', [n, next, req.userId]);
  if (!show) return res.json({ success: true, show: false });
  const key = q.toLowerCase();
  let a = searchCache.get(key);
  if (!a || Date.now() - a.at > 5 * 60e3) { a = Object.assign({ at: Date.now() }, await answer(q, C)); searchCache.set(key, a); if (searchCache.size > 300) searchCache.clear(); }
  res.json({ success: true, show: true, name: C.name, answer: a.text, source: a.source });
}));

router.post('/ai/scan', auth, wrap(async (req, res) => {
  const C = await cfg();
  if (offline(C, 'scan')) return res.json({ success: false, error: 'AI_OFF', message: C.offline_note });
  const uid = req.userId;
  const since = iso(Date.now() - C.scan_window_days * DAY);
  const recent = await rows('SELECT id, score, status, summary, findings, created_at FROM ai_scans WHERE user_id=$1 ORDER BY created_at DESC LIMIT 5', [uid]);
  const inWindow = recent.filter((r) => r.created_at >= since);
  const fmt = (r) => r && ({ score: num(r.score), status: r.status, summary: r.summary, findings: (() => { try { return JSON.parse(r.findings); } catch (e) { return []; } })(), at: r.created_at });
  if (inWindow.length >= C.scan_limit) {
    const oldest = inWindow[inWindow.length - 1];
    return res.json({ success: true, limited: true, old: true, message: 'You can scan ' + C.scan_limit + ' times every ' + C.scan_window_days + ' days. Showing your last scan.', next_at: iso(Date.parse(oldest.created_at) + C.scan_window_days * DAY), result: fmt(recent[0]), can_appeal: (await health(uid)).restricted });
  }
  const h = await health(uid);
  const steps = ['Scanning…', 'Analyzing profile…', 'Checking violations…', 'Checking account health…', 'Checking restrictions…', 'Almost ready…', 'Rounding up…', 'Processing the information…', 'Done.'];
  const label = h.status === 'good' ? 'in good health' : h.status === 'attention' ? 'in need of attention' : 'at risk';
  let summary = 'Your account is ' + label + ' (' + h.score + '%). ' + (h.findings.length ? h.findings.map((f) => f.text + '.').join(' ') : 'No violations, restrictions or warnings were found. Keep it up.') + (h.restricted ? ' You can appeal below so the restriction can be reviewed.' : '');
  const gen = global.__aiGenerate;
  if (gen) {
    const r = await gen('Facts about the user\'s Connecto account:\n- Health score ' + h.score + '/100 (' + label + ')\n' + (h.findings.map((f) => '- ' + f.text).join('\n') || '- No violations, restrictions or warnings') + '\n\nWrite a short, kind summary (2 to 4 sentences) addressed to the user. Say clearly if there is a policy violation or restriction and that they can appeal. If all is fine, say the account is in good health. Do not invent facts.', { system: 'You are ' + C.name + ', Connecto\'s assistant.', maxTokens: 220, temperature: 0.3 });
    if (r && r.ok && r.text) summary = r.text.trim();
  }
  const id = crypto.randomUUID(), at = iso();
  await run('INSERT INTO ai_scans (id,user_id,score,status,summary,findings,created_at) VALUES ($1,$2,$3,$4,$5,$6,$7)', [id, uid, h.score, h.status, summary, JSON.stringify(h.findings), at]);
  const scansLeft = Math.max(0, C.scan_limit - inWindow.length - 1);
  res.json({ success: true, limited: false, steps, result: { score: h.score, status: h.status, summary, findings: h.findings, at }, previous: fmt(recent[0]) || null, can_appeal: h.restricted, scans_left: scansLeft });
}));

router.post('/ai/appeal', auth, wrap(async (req, res) => {
  await ensure();
  const reason = s(req.body && req.body.reason, 2000).replace(/\s+/g, ' ');
  if (reason.length < 20) return res.status(400).json({ success: false, error: 'REASON_TOO_SHORT', message: 'Please explain in at least 20 characters.' });
  if (reason.length > 600) return res.status(400).json({ success: false, error: 'REASON_TOO_LONG', message: 'Please keep it under 600 characters.' });
  const h = await health(req.userId);
  if (!h.restricted) return res.status(400).json({ success: false, error: 'NOT_RESTRICTED', message: 'Your account has no restriction to appeal.' });
  const last = await one("SELECT created_at FROM appeals WHERE user_id=$1 ORDER BY created_at DESC LIMIT 1", [req.userId]);
  if (last && Date.parse(last.created_at) > Date.now() - DAY) return res.status(429).json({ success: false, error: 'APPEAL_LIMIT', message: 'You can send one appeal per day.', nextAt: iso(Date.parse(last.created_at) + DAY) });
  const u = await one('SELECT email, username FROM users WHERE id=$1', [req.userId]);
  const kind = h.flags.block ? 'blocked' : h.flags.suspended ? 'suspended' : 'restricted';
  await run("UPDATE appeals SET status='superseded' WHERE user_id=$1 AND status='pending'", [req.userId]);
  await run("INSERT INTO appeals (id,user_id,email,username,kind,reason,status,no_security,created_at) VALUES ($1,$2,$3,$4,$5,$6,'pending',0,$7)", [crypto.randomUUID(), req.userId, u && u.email, u && u.username, kind, reason, iso()]);
  res.json({ success: true, message: 'Your appeal was sent to the team. We will review it.' });
}));

router.post('/ai/user-summary', auth, wrap(async (req, res) => {
  const C = await cfg();
  if (offline(C, 'summary')) return res.json({ success: false, error: 'AI_OFF', message: C.offline_note });
  const name = s(req.body && (req.body.username || req.body.user), 40).replace(/^@/, '');
  const u = await one("SELECT id, username, first_name, is_verified, created_at, bio, account_status FROM users WHERE lower(username)=lower($1)", [name]) || (req.body && req.body.user_id ? await one('SELECT id, username, first_name, is_verified, created_at, bio, account_status FROM users WHERE id=$1', [s(req.body.user_id, 80)]) : null);
  if (!u || String(u.account_status) === 'deleted') return res.json({ success: false, error: 'NOT_FOUND', message: 'No such user.' });
  const posts = await rows(`SELECT p.text, p.category FROM posts p WHERE p.author_id=$1 AND p.deleted_at IS NULL AND ${PUBLIC} ORDER BY p.created_at DESC LIMIT 12`, [u.id]);
  const total = num((await one('SELECT COUNT(*) c FROM posts WHERE author_id=$1 AND deleted_at IS NULL', [u.id]) || {}).c);
  const followers = num((await one('SELECT COUNT(*) c FROM follows WHERE following_id=$1', [u.id]) || {}).c);
  let standing = null;
  if (C.show_standing) { const h = await health(u.id); standing = h.status === 'good' ? 'in good standing, with no policy violations on record' : h.status === 'attention' ? 'needing some attention, with a policy or safety record' : 'at risk, with restrictions or policy violations on record'; }
  const facts = ['@' + u.username + (u.is_verified ? ' is a verified Connecto account.' : ' is a Connecto account.'), 'Joined ' + (monthYear(u.created_at) || 'recently') + '.', total + ' posts and ' + followers + ' followers.'];
  if (standing) facts.push('The account is ' + standing + '.');
  let summary = facts.join(' ');
  const cats = [...new Set(posts.map((p) => p.category).filter(Boolean))].slice(0, 4);
  const gen = global.__aiGenerate;
  if (gen) {
    const r = await gen('Facts:\n' + facts.map((f) => '- ' + f).join('\n') + '\n- Bio: ' + snip(u.bio, 120) + '\n- Categories: ' + (cats.join(', ') || 'unknown') + '\n- Recent public posts: ' + posts.map((p) => snip(p.text, 80)).filter(Boolean).join(' | ') + '\n\nWrite a clear 3 to 5 sentence summary of this person for another user. Include the facts, and say what kinds of content and interests they post about. Do not invent facts or reveal private information.', { system: 'You are ' + C.name + ', Connecto\'s assistant.', maxTokens: 260, temperature: 0.4 });
    if (r && r.ok && r.text) summary = r.text.trim();
  }
  res.json({ success: true, summary, facts: { username: u.username, verified: !!num(u.is_verified), joined: monthYear(u.created_at), posts: total, followers, interests: cats, standing: standing ? (standing.indexOf('good') >= 0 ? 'good' : standing.indexOf('attention') >= 0 ? 'attention' : 'risk') : undefined } });
}));

router.post('/ai/post-summary', auth, wrap(async (req, res) => {
  const C = await cfg();
  if (offline(C, 'summary')) return res.json({ success: false, error: 'AI_OFF', message: C.offline_note });
  const id = s(req.body && req.body.post_id, 80);
  const p = await one(`SELECT p.id, p.text, p.created_at, p.author_id, u.username, ${stats} FROM posts p JOIN users u ON u.id=p.author_id WHERE p.id=$1 AND p.deleted_at IS NULL AND ${PUBLIC}`, [id]);
  if (!p) return res.json({ success: false, error: 'NOT_FOUND', message: 'That post is not available.' });
  const cached = await one("SELECT value FROM ai_cfg WHERE key=$1", ['ps:' + p.id]);
  if (cached) return res.json({ success: true, summary: cached.value, cached: true });
  let summary = p.text ? 'Post by @' + p.username + ': ' + snip(p.text, 200) : 'This post by @' + p.username + ' has no text. It is a photo or video.';
  const gen = global.__aiGenerate;
  if (gen && p.text && p.text.length > 60) {
    const r = await gen('Summarize this social media post in one or two plain sentences:\n\n' + snip(p.text, 3000), { system: 'You summarize posts neutrally. No opinions.', maxTokens: 140, temperature: 0.2 });
    if (r && r.ok && r.text) summary = r.text.trim();
  }
  await run('INSERT INTO ai_cfg (key,value) VALUES ($1,$2) ON CONFLICT(key) DO NOTHING', ['ps:' + p.id, summary]);
  res.json({ success: true, summary });
}));

/* ------------------------------ admin ------------------------------ */
function admin(r, d) {
  const { adminAuth, wrap: w, audit } = d;
  r.get('/hq/ai', adminAuth, w(async (req, res) => {
    const C = await cfg(), today = iso().slice(0, 10);
    const c = async (sql, p) => num((await one(sql, p || []) || {}).c);
    res.json({ success: true, config: C, stats: {
      chatsToday: await c("SELECT COUNT(*) c FROM ai_messages WHERE role='user' AND created_at >= $1", [today]),
      chatsTotal: await c("SELECT COUNT(*) c FROM ai_messages WHERE role='user'"),
      scansToday: await c('SELECT COUNT(*) c FROM ai_scans WHERE created_at >= $1', [today]),
      users: await c('SELECT COUNT(*) c FROM ai_tokens'), tokensUsed: await c('SELECT COALESCE(SUM(total_used),0) c FROM ai_tokens'),
      keysActive: await c("SELECT COUNT(*) c FROM ai_keys WHERE active=1 AND status='active'"), keysTotal: await c('SELECT COUNT(*) c FROM ai_keys'),
      notes: await c('SELECT COUNT(*) c FROM agent_knowledge WHERE active=1') } });
  }));
  r.post('/hq/ai/settings', adminAuth, w(async (req, res) => {
    await ensure(); const b = req.body || {}, done = {};
    const BOOL = ['enabled', 'chat_enabled', 'search_enabled', 'scan_enabled', 'summary_enabled', 'refill_daily', 'search_first', 'show_standing'];
    const RANGE = { default_tokens: [0, 100000], search_skip_min: [0, 60], search_skip_max: [0, 60], scan_limit: [0, 50], scan_window_days: [1, 60] };
    for (const k of Object.keys(DEF)) {
      if (b[k] === undefined) continue;
      let v = b[k];
      if (BOOL.includes(k)) v = (v === true || v === 1 || v === '1' || v === 'true') ? 1 : 0;
      else if (RANGE[k]) { v = Math.round(Number(v)); if (!Number.isFinite(v)) continue; v = Math.min(RANGE[k][1], Math.max(RANGE[k][0], v)); }
      else if (k === 'search_mode') { v = s(v, 10); if (!['smart', 'always', 'off'].includes(v)) continue; }
      else { v = s(v, k === 'name' ? 24 : 80); if (!v) continue; }
      await setCfg(k, v); done[k] = v;
    }
    await audit(req, 'AI_SETTINGS', 'system', 'ai', null, Object.keys(done).join(','));
    res.json({ success: true, saved: done, config: await cfg() });
  }));
  r.post('/hq/ai/tokens', adminAuth, w(async (req, res) => {
    await ensure(); const b = req.body || {}, amount = Math.round(Number(b.amount)); const C = await cfg();
    if (!Number.isFinite(amount) || amount < 0 || amount > 100000) return res.status(400).json({ success: false, error: 'BAD_AMOUNT' });
    const mode = b.mode === 'add' ? 'add' : 'set';
    if (b.all) {
      if (mode === 'set') await run('UPDATE ai_tokens SET balance=$1', [amount]); else await run('UPDATE ai_tokens SET balance=balance+$1', [amount]);
      await audit(req, 'AI_TOKENS_ALL', 'system', 'ai', null, mode + ' ' + amount);
      return res.json({ success: true, message: 'Done for everyone who has used the AI. New users start with ' + C.default_tokens + '.' });
    }
    const u = await one("SELECT id, username FROM users WHERE lower(username)=lower($1)", [s(b.user, 40).replace(/^@/, '')]);
    if (!u) return res.status(404).json({ success: false, error: 'NOT_FOUND', message: 'No such username.' });
    const cur = await balance(u.id, C);
    await run('UPDATE ai_tokens SET balance=$1 WHERE user_id=$2', [mode === 'add' ? cur + amount : amount, u.id]);
    await audit(req, 'AI_TOKENS_USER', 'user', u.id, null, mode + ' ' + amount);
    res.json({ success: true, message: '@' + u.username + ' now has ' + (mode === 'add' ? cur + amount : amount) + ' tokens.' });
  }));
}
module.exports = { router, admin };
