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
  search_mode: 'smart', search_first: 1, search_skip_min: 2, search_skip_max: 3, scan_limit: 2, scan_window_days: 3, show_standing: 1, scan_use_ai: 0, summary_use_ai: 1, offline_note: 'Currently unavailable', cora_drop_enabled: 1, cora_drop_image_enabled: 1, cora_drop_video_enabled: 1 };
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
const R_NAMES = { no_post: 'posting', no_posting: 'posting', no_comment: 'commenting', no_comments: 'commenting', no_message: 'messaging', no_messages: 'messaging', no_dm: 'messaging', no_viral: 'going viral (reduced reach)', no_notify: 'sending notifications', no_story: 'posting stories', no_follow: 'following people', no_like: 'liking posts', no_live: 'going live', no_upload: 'uploading media' };
const andList = (a) => a.length < 2 ? a.join('') : a.slice(0, -1).join(', ') + ' and ' + a[a.length - 1];
const humanR = (k) => R_NAMES[String(k).toLowerCase()] || String(k).replace(/^no[_-]?/i, '').replace(/[_-]+/g, ' ').trim() || 'some features';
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
  if (restr) { score -= 20; findings.push({ type: 'restricted', severity: 'medium', text: 'Your account has been restricted from ' + (andList(rl.map(humanR)) || 'some features') + (restr.expires_at ? ' until ' + restr.expires_at.slice(0, 10) : '') }); }
  if (events.length) { score -= Math.min(25, events.length * 5); findings.push({ type: 'violation', severity: events.length >= 3 ? 'high' : 'medium', text: events.length + ' content warning' + (events.length > 1 ? 's' : '') + ' from our safety checks in the last 90 days' }); }
  if (labelled.length) { score -= Math.min(15, labelled.length * 5); findings.push({ type: 'label', severity: 'low', text: labelled.length === 1 ? '1 of your posts carries a warning label' : labelled.length + ' of your posts carry a warning label' }); }
  if (reports) { score -= Math.min(15, reports * 3); findings.push({ type: 'reports', severity: 'low', text: reports + ' report' + (reports > 1 ? 's were' : ' was') + ' made about your account' }); }
  score = Math.max(5, Math.min(100, score));
  let status = score >= 80 ? 'good' : score >= 50 ? 'attention' : 'risk';
  if ((block || susp) && status !== 'risk') status = 'risk'; else if (restr && status === 'good') status = 'attention';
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


/* ------------------------------ v2: user settings, permissions, commands ------------------------------ */
const IDLE_MS = 10 * 60e3;
let ready2 = null;
function ensure2() {
  if (!ready2) ready2 = (async () => {
    await ensure();
    await run('CREATE TABLE IF NOT EXISTS ai_user (user_id TEXT PRIMARY KEY, focus TEXT DEFAULT \'\', p_account INTEGER DEFAULT 0, p_suggest INTEGER DEFAULT 0, p_posts INTEGER DEFAULT 0, p_follow INTEGER DEFAULT 0, p_full INTEGER DEFAULT 0)');
    await run('CREATE TABLE IF NOT EXISTS ai_actions (id TEXT PRIMARY KEY, user_id TEXT, type TEXT, params TEXT, created_at TEXT)');
  })().catch((e) => { ready2 = null; throw e; });
  return ready2;
}
async function userSet(uid) {
  await ensure2();
  const r = (await one('SELECT focus, p_account, p_suggest, p_posts, p_follow, p_full FROM ai_user WHERE user_id=$1', [uid])) || {};
  const P = { account: !!num(r.p_account), suggest: !!num(r.p_suggest), posts: !!num(r.p_posts), follow: !!num(r.p_follow), full: !!num(r.p_full) };
  return { focus: FOCUS.includes(r.focus) ? r.focus : '', perms: P };
}
const FOCUS = ['external', 'inapp', 'account'];
const can = (P, k) => !!(P.full || P[k]);
async function purgeIdle(uid) {
  const r = await one('SELECT MAX(created_at) m FROM ai_messages WHERE user_id=$1', [uid]);
  if (r && r.m && Date.parse(r.m) < Date.now() - IDLE_MS) await run('DELETE FROM ai_messages WHERE user_id=$1', [uid]);
}
const sweep = setInterval(async () => {
  try {
    await ensure2();
    await run('DELETE FROM ai_messages WHERE user_id IN (SELECT user_id FROM ai_messages GROUP BY user_id HAVING MAX(created_at) < $1)', [iso(Date.now() - IDLE_MS)]);
    await run('DELETE FROM ai_actions WHERE created_at < $1', [iso(Date.now() - IDLE_MS)]);
  } catch (e) { /* next round */ }
}, 5 * 60e3);
if (sweep && sweep.unref) sweep.unref();

const BTN_SETTINGS = { label: 'Open AI settings', action: 'settings', value: '' };
const noPerm = (what) => ({ source: 'permission', text: "I don't have permission to " + what + ' yet. You can switch it on in the AI settings, then ask me again.', buttons: [BTN_SETTINGS] });
const notFound = (name, where) => ({ source: 'action', text: "I couldn't find " + name + (where ? ' ' + where : '') + '.', buttons: [{ label: 'Search ' + name, action: 'search', value: String(name).replace(/^@/, '') }] });
const fmtDate = (t) => { try { return new Date(String(t).replace(' ', 'T') + (String(t).length <= 19 && !/Z|\+/.test(String(t)) ? 'Z' : '')).toDateString().slice(4); } catch (e) { return ''; } };
const NOT_NAME = new Set(['me', 'my', 'us', 'you', 'a', 'an', 'the', 'about', 'all', 'everyone', 'him', 'her', 'them', 'this', 'that', 'it']);

async function pendAction(uid, type, params) {
  const id = crypto.randomUUID();
  await run('INSERT INTO ai_actions (id,user_id,type,params,created_at) VALUES ($1,$2,$3,$4,$5)', [id, uid, type, JSON.stringify(params || {}), iso()]);
  return id;
}
async function myPosts(uid, order, limit) {
  return rows(`SELECT p.id, p.text, p.created_at, p.warning_label, ${stats} FROM posts p WHERE p.author_id=$1 AND p.deleted_at IS NULL ORDER BY p.created_at ${order === 'asc' ? 'ASC' : 'DESC'} LIMIT ${Math.max(1, Math.min(200, limit | 0))}`, [uid]);
}
async function findPerson(name) {
  const n = String(name || '').replace(/^@/, '').trim();
  if (!n) return [];
  let r = await rows("SELECT id, username, first_name FROM users WHERE lower(username)=lower($1) AND COALESCE(account_status,'active')<>'deleted' LIMIT 3", [n]);
  if (!r.length) r = await rows("SELECT id, username, first_name FROM users WHERE lower(first_name)=lower($1) AND COALESCE(account_status,'active')<>'deleted' LIMIT 3", [n]);
  return r;
}
const POS = /\b(love|great|amazing|awesome|nice|good|best|cool|fire|beautiful|wow|congrat|thanks|thank|perfect|happy|brilliant|well done|proud|lit|dope)\b/i;
const NEG = /\b(bad|hate|worst|ugly|boring|fake|trash|stupid|terrible|awful|disgusting|scam|cringe|annoying|rubbish|useless|sad|angry|disappointed)\b/i;

function healthText(h, C) {
  const label = h.status === 'good' ? 'in good health' : h.status === 'attention' ? 'in need of attention' : 'at risk';
  const f = h.findings.map((x) => x.text.replace(/\.$/, '') + '.').join(' ');
  if (h.status === 'good') return 'Good news: your account is ' + label + ' (' + h.score + '%). ' + (f || 'We found no violations, restrictions or warnings.') + ' Keep posting respectfully and it will stay that way.';
  if (h.status === 'attention') return 'Your account is ' + label + ' (' + h.score + '%). ' + f + ' Avoid content that breaks the community guidelines and your score will recover over time.' + (h.restricted ? ' If you think a restriction is a mistake, tap Appeal.' : '');
  return 'Your account is ' + label + ' (' + h.score + '%). ' + f + ' Please review the community guidelines. If you believe this is a mistake, tap Appeal and our team will look at it.';
}

/* returns null when the message is not a command */
async function command(uid, q, set, C) {
  const t = q.toLowerCase().replace(/\s+/g, ' ').trim();
  if (/^(how|what|where|why|when|which|who|is |are |does |do |did |will |would |should |explain|tell me how)/.test(t) && !/^(how many|what are people|what is my|what's my|how is my|how was my|how are my|how did my|what did|is my (latest|last|recent|newest))/.test(t)) return null;
  const P = set.perms;

  if (/\b(log ?me ?out|log ?out|sign ?me ?out|sign ?out)\b/.test(t)) {
    if (!can(P, 'suggest')) return noPerm('log you out');
    const id = await pendAction(uid, 'logout', {});
    return { source: 'action', text: 'Do you want to log out of this device?', action: { id, type: 'logout', title: 'Log out', message: 'You will be signed out of this device.', confirm_label: 'Log out', needs_password: false, danger: false } };
  }
  if (/\b(delete|close|remove|deactivate)\b.*\b(my )?account\b/.test(t)) {
    if (!can(P, 'suggest')) return noPerm('delete your account');
    const id = await pendAction(uid, 'delete_account', {});
    return { source: 'action', text: 'Do you want to delete your account? This cannot be undone.', action: { id, type: 'delete_account', title: 'Delete account?', message: 'Your posts, messages and profile will be permanently removed.', confirm_label: 'Yes, delete', needs_password: true, danger: true } };
  }
  if (/\b(delete|remove)\b.*\bposts?\b/.test(t)) {
    if (!can(P, 'posts')) return noPerm('delete your posts');
    let list = [], what = '';
    if (/(violat|flagged|warning|labell?ed|breaks? the rules|bad|against)/.test(t)) { list = (await myPosts(uid, 'desc', 200)).filter((p) => p.warning_label); what = 'post' + 's with a violation label'; }
    else if (/\b(first|oldest|earliest)\b/.test(t)) { list = await myPosts(uid, 'asc', 1); what = 'your first post'; }
    else if (/\b(recent|latest|last|newest)\b/.test(t)) { list = await myPosts(uid, 'desc', 1); what = 'your most recent post'; }
    else if (/\ball\b/.test(t)) { list = await myPosts(uid, 'desc', 200); what = 'all your posts'; }
    else return { source: 'action', text: 'Which post? You can say "delete my first post", "delete my recent post", "delete the posts with violations" or "delete all my posts".' };
    if (!list.length) return { source: 'action', text: what.indexOf('violation') >= 0 ? 'You have no posts with a violation label.' : 'You have no posts to delete.' };
    const id = await pendAction(uid, 'delete_posts', { ids: list.map((p) => p.id) });
    const first = snip(list[0].text || 'a photo or video post', 80);
    return { source: 'action', text: 'I found ' + list.length + ' post' + (list.length > 1 ? 's' : '') + ' to delete (' + what + '). Shall I go ahead?', action: { id, type: 'delete_posts', title: 'Delete ' + list.length + ' post' + (list.length > 1 ? 's' : '') + '?', message: (list.length === 1 ? '"' + first + '"' : 'Starting with "' + first + '"') + '\nThis cannot be undone.', confirm_label: 'Yes, delete', needs_password: false, danger: true } };
  }
  if (/\b(how many|number of|count|total)\b.*\b(likes?|legs?|reactions?|comments?|views?|posts?|followers?|following)\b/.test(t)) {
    if (/\b(followers?|following)\b/.test(t) && !/\b(likes?|legs?|comments?|views?)\b/.test(t)) {
      if (!can(P, 'follow')) return noPerm('look at your followers');
      const f = num((await one('SELECT COUNT(*) c FROM follows WHERE following_id=$1', [uid]) || {}).c), g = num((await one('SELECT COUNT(*) c FROM follows WHERE follower_id=$1', [uid]) || {}).c);
      return { source: 'live', text: 'You have ' + f + ' follower' + (f === 1 ? '' : 's') + ' and you follow ' + g + ' ' + (g === 1 ? 'person' : 'people') + '.' };
    }
    if (!can(P, 'posts')) return noPerm('look at your posts');
    const all = await myPosts(uid, 'desc', 200);
    if (!all.length) return { source: 'live', text: "You haven't posted anything yet." };
    const sum = (k) => all.reduce((a, p) => a + num(p[k]), 0), last = all[0];
    if (/\b(last|latest|recent|newest)\b/.test(t)) return { source: 'live', text: 'Your latest post has ' + num(last.likes) + ' like' + (num(last.likes) === 1 ? '' : 's') + ', ' + num(last.comments) + ' comment' + (num(last.comments) === 1 ? '' : 's') + ' and ' + num(last.views) + ' view' + (num(last.views) === 1 ? '' : 's') + '.' };
    return { source: 'live', text: 'Across your ' + all.length + ' post' + (all.length === 1 ? '' : 's') + ': ' + sum('likes') + ' likes, ' + sum('comments') + ' comments and ' + sum('views') + ' views. Your latest post has ' + num(last.likes) + ' like' + (num(last.likes) === 1 ? '' : 's') + ' and ' + num(last.comments) + ' comment' + (num(last.comments) === 1 ? '' : 's') + '.' };
  }
  if (/\b(comments?|people (are )?saying|reactions?|feedback)\b.*\b(post|video|reel)\b|\b(sentiment)\b|what are people saying/.test(t)) {
    if (!can(P, 'posts')) return noPerm('read what people say on your posts');
    const last = (await myPosts(uid, 'desc', 1))[0];
    if (!last) return { source: 'live', text: "You haven't posted anything yet." };
    const cm = await rows('SELECT body FROM comments WHERE post_id=$1 AND deleted_at IS NULL ORDER BY id DESC LIMIT 60', [last.id]);
    if (!cm.length) return { source: 'live', text: 'Your latest post has no comments yet.' };
    let pos = 0, neg = 0; cm.forEach((c) => { const b = String(c.body || ''); if (NEG.test(b)) neg++; else if (POS.test(b)) pos++; });
    const neu = cm.length - pos - neg, mood = pos > neg * 2 ? 'mostly positive' : neg > pos ? 'leaning negative' : 'mixed';
    return { source: 'live', text: 'Your latest post has ' + cm.length + ' comment' + (cm.length === 1 ? '' : 's') + ': ' + pos + ' positive, ' + neg + ' negative and ' + neu + ' neutral. The mood is ' + mood + '.' + (neg ? ' Replying kindly to the negative ones often helps.' : ' People like it, so more posts like this should do well.') };
  }
  if (/\b(better|compare|compared|versus|vs)\b.*\b(post|week|last)\b|\bhow (is|was|did) my (last|latest|recent) post\b/.test(t)) {
    if (!can(P, 'posts')) return noPerm('compare your posts');
    const all = await myPosts(uid, 'desc', 30);
    if (all.length < 2) return { source: 'live', text: 'I need at least two posts to compare. Post a bit more and ask me again.' };
    const eng = (p) => num(p.likes) + num(p.comments) * 2;
    const wk = iso(Date.now() - 7 * DAY), older = all.slice(1).filter((p) => p.created_at < wk);
    const base = older.length ? older : all.slice(1), avg = base.reduce((a, p) => a + eng(p), 0) / base.length, now = eng(all[0]);
    const verdict = now > avg * 1.2 ? 'better than' : now < avg * 0.8 ? 'weaker than' : 'about the same as';
    return { source: 'live', text: 'Your latest post got ' + num(all[0].likes) + ' like' + (num(all[0].likes) === 1 ? '' : 's') + ' and ' + num(all[0].comments) + ' comments. That is ' + verdict + ' your earlier posts (they averaged ' + Math.round(avg) + ' engagement points).' };
  }
  let m = t.match(/^(?:please\s+)?(?:send\s+(?:a\s+)?(?:message|text|dm)\s+to|message|dm|text|tell)\s+@?([a-z0-9_.]+)\s*(?:that|saying|says|say|to say|:|-)?\s*(.*)$/i);
  if (m && !NOT_NAME.has(m[1])) {
    if (!can(P, 'follow')) return noPerm('message people for you');
    const who = await findPerson(m[1]);
    if (who.length !== 1) return notFound('@' + m[1].replace(/^@/, ''));
    const body = s(q.replace(/^.*?\b(?:that|saying|says|say|to say)\b\s*[:\-]?\s*/i, '').replace(new RegExp('^(?:please\\s+)?(?:send\\s+(?:a\\s+)?(?:message|text|dm)\\s+to|message|dm|text|tell)\\s+@?' + m[1] + '\\s*[:\\-]?\\s*', 'i'), ''), 500);
    if (!body || body.toLowerCase() === t) return { source: 'action', text: 'What should I say to @' + who[0].username + '? Try: message ' + who[0].username + ' hello, are you free today?' };
    const conv = await one('SELECT a.conversation_id id FROM conversation_members a JOIN conversation_members b ON a.conversation_id=b.conversation_id WHERE a.user_id=$1 AND b.user_id=$2 AND (SELECT COUNT(*) FROM conversation_members x WHERE x.conversation_id=a.conversation_id)=2 LIMIT 1', [uid, who[0].id]);
    if (!conv) return { source: 'action', text: "You don't have a chat with @" + who[0].username + ' yet. Open a chat with them first, then I can message them for you.', buttons: [{ label: 'Search @' + who[0].username, action: 'search', value: who[0].username }] };
    const id = await pendAction(uid, 'send_message', { conv: conv.id, to: who[0].id, username: who[0].username, body });
    return { source: 'action', text: 'Send this message to @' + who[0].username + '?', action: { id, type: 'send_message', title: 'Send message?', message: 'To @' + who[0].username + ':\n"' + body + '"', confirm_label: 'Send', needs_password: false, danger: false } };
  }
  m = t.match(/\bunfollow\s+@?([a-z0-9_.]+)/i);
  if (m && !NOT_NAME.has(m[1])) {
    if (!can(P, 'follow')) return noPerm('unfollow people for you');
    const who = await findPerson(m[1]);
    let hit = null;
    for (const w of who) { if (await one('SELECT 1 x FROM follows WHERE follower_id=$1 AND following_id=$2', [uid, w.id])) { hit = w; break; } }
    if (!hit) return notFound('@' + m[1], 'in the people you follow');
    const id = await pendAction(uid, 'unfollow', { target: hit.id, username: hit.username });
    return { source: 'action', text: 'Unfollow @' + hit.username + '?', action: { id, type: 'unfollow', title: 'Unfollow @' + hit.username + '?', message: 'You will stop seeing their posts.', confirm_label: 'Unfollow', needs_password: false, danger: false } };
  }
  if (/\b(follower|followers|followed|follows)\b/.test(t) && /(@[a-z0-9_.]+|\bfollower\s+[a-z0-9_.]+|\bwhen did\s+[a-z0-9_.]+|\babout\s+[a-z0-9_.]+|\bhistory\b)/.test(t)) {
    const mm = t.match(/@([a-z0-9_.]+)/) || t.match(/follower\s+([a-z0-9_.]+)/) || t.match(/when did\s+([a-z0-9_.]+)/) || t.match(/about\s+([a-z0-9_.]+)/);
    if (mm && !NOT_NAME.has(mm[1])) {
      if (!can(P, 'follow')) return noPerm('look at your followers');
      const who = await findPerson(mm[1]);
      let hit = null, since = '';
      for (const w of who) {
        const f = await one('SELECT created_at FROM follows WHERE follower_id=$1 AND following_id=$2', [w.id, uid]) || (await one('SELECT 1 x FROM follows WHERE follower_id=$1 AND following_id=$2', [w.id, uid]));
        if (f) { hit = w; since = f.created_at ? fmtDate(f.created_at) : ''; break; }
      }
      if (!hit) return notFound('@' + mm[1], 'among your followers');
      const lp = await one(`SELECT p.text, p.created_at FROM posts p WHERE p.author_id=$1 AND p.deleted_at IS NULL AND ${PUBLIC} ORDER BY p.created_at DESC LIMIT 1`, [hit.id]);
      const back = await one('SELECT 1 x FROM follows WHERE follower_id=$1 AND following_id=$2', [uid, hit.id]);
      return { source: 'live', text: '@' + hit.username + ' follows you' + (since ? ' since ' + since : '') + (back ? ' and you follow them back' : ", but you don't follow them back") + '. ' + (lp ? 'Their latest post: "' + snip(lp.text || 'a photo or video', 100) + '".' : 'They have no public posts yet.') };
    }
  }
  if (/\b(suggest|suggestion|advice|improve|tips?|grow)\b.*\b(account|profile|posts?|followers?)\b/.test(t)) {
    if (!can(P, 'suggest')) return noPerm('give you account suggestions');
    const h = await health(uid), all = await myPosts(uid, 'desc', 30), tips = [];
    if (h.restricted) tips.push('Review the restriction on your account and appeal if you think it is a mistake.');
    if (h.flags.warnings || h.flags.labels) tips.push('Avoid content that triggers safety warnings, it lowers your reach.');
    if (all.length < 5) tips.push('Post more often. Accounts with 5 or more posts get noticed more.');
    const u = await one('SELECT bio, profile_photo_media_id FROM users WHERE id=$1', [uid]);
    if (u && !String(u.bio || '').trim()) tips.push('Add a short bio so people know who you are.');
    if (all.length) { const best = all.slice().sort((a, b) => num(b.likes) - num(a.likes))[0]; if (num(best.likes) > 0) tips.push('Your best post ("' + snip(best.text || 'a photo', 40) + '") got ' + num(best.likes) + ' likes. Make more like it.'); }
    if (!tips.length) tips.push('Your account looks healthy. Keep posting regularly and replying to comments.');
    return { source: 'live', text: 'Here is what I suggest:\n' + tips.map((x, i) => (i + 1) + '. ' + x).join('\n') };
  }
  if (/\b(my account|restrict|suspend|violation|standing|account health|am i (ok|safe|banned|restricted|suspended)|my score)\b/.test(t) && !/\b(delete|close)\b/.test(t)) {
    if (!can(P, 'account')) return noPerm('look at your account health');
    return { source: 'live', text: healthText(await health(uid), C) };
  }
  return null;
}

/* greetings and small talk are free of Gemini (saves quota) */
function smallTalk(q, C) {
  const t = q.toLowerCase().replace(/[!.?,]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!t || t.split(' ').length > 7) return null;
  const g = t.match(/\b(good (morning|afternoon|evening|night)|hello|hi|hey|hola|howdy|yo|sup)\b/);
  const how = /\bhow (are|r) (you|u)\b|\bhow('s| is) it going\b|\bhow you doing\b|\bwhat'?s up\b/.test(t);
  const lead = g ? (g[2] ? 'Good ' + g[2] : g[1].charAt(0).toUpperCase() + g[1].slice(1)) + '! ' : '';
  if (/\b(thank|thanks|thx|cheers)\b/.test(t)) return "You're welcome! Anything else I can help with?";
  if (/\b(bye|goodbye|see you|later)\b/.test(t)) return 'Goodbye! Come back any time.';
  if (/\bwho are you\b|\byour name\b|\bwhat are you\b/.test(t)) return "I'm " + C.name + ", Connecto's assistant. I can answer questions, check your account health and help manage your posts and followers.";
  if (/\bwhat can you do\b|\bhelp me\b|^help$|\bwhat do you do\b/.test(t)) return 'I can: answer questions about Connecto and the wider world, check your account health, count your likes and comments, delete posts, message or unfollow people, and more. Some actions need permission in the AI settings (the gear icon).';
  if (how) return lead + "I'm doing great, thanks for asking! How are you? What can I help you with today?";
  if (g) return lead + "I'm " + C.name + '. How can I help you today?';
  return null;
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
const APP_WORDS = /\b(connecto|app|post|posts|follow|followers|following|account|profile|trending|viral|verified|verification|creator|reel|reels|story|stories|message|messages|chat|settings|token|tokens|username|password|notification|notifications|block|blocked|suspend|suspended|restrict|restricted|appeal|challenge|challenges|monetization|stars|wallet|artist|music|sound|comment|comments|like|likes|share|bookmark|interests?)\b/i;
const EXT_LIKE = /^(what is|what's|what are|what was|who is|who was|who's|who are|define|definition of|meaning of|explain|how (do|does|to|can|many|much)|why (is|are|does|do|did)|when (was|did|is)|where (is|are|was)|tell me about|translate|capital of|history of|difference between|synonym|antonym|calculate|convert)\b/i;
const WANTS_EXT = /\b(externally|search (the )?(web|internet|online|google)|google (it|this)|look (it )?up online|on the internet)\b/i;

async function externalAnswer(q, C, history) {
  const gen = global.__aiGenerate;
  if (!gen) return null;
  const prompt = (history ? 'Earlier in this chat:\n' + history + '\n\n' : '') + 'Question: ' + q;
  const system = 'You are ' + C.name + ', the friendly assistant inside the Connecto social app. Answer the question accurately in 2 to 5 short sentences. Use up-to-date web information where useful. No markdown headings.';
  let r = await gen(prompt, { system, maxTokens: 700, temperature: 0.4, search: true });
  if (!(r && r.ok && r.text)) r = await gen(prompt, { system, maxTokens: 700, temperature: 0.4 });
  return r && r.ok && r.text ? r.text.trim() : null;
}
async function chatHistoryText(uid) {
  const l = (await rows('SELECT role, text FROM ai_messages WHERE user_id=$1 ORDER BY created_at DESC LIMIT 6', [uid])).reverse();
  return l.map((m) => (m.role === 'user' ? 'User: ' : C_NAME + ': ') + snip(m.text, 200)).join('\n');
}
let C_NAME = 'Cora';
async function saveTurn(uid, msg, a, cost) {
  await run('INSERT INTO ai_messages (id,user_id,role,text,created_at) VALUES ($1,$2,$3,$4,$5)', [crypto.randomUUID(), uid, 'user', msg, iso()]);
  await run('INSERT INTO ai_messages (id,user_id,role,text,source,cost,created_at) VALUES ($1,$2,$3,$4,$5,$6,$7)', [crypto.randomUUID(), uid, 'ai', a.text, a.source, cost, iso(Date.now() + 1)]);
}

router.get('/ai/history', auth, wrap(async (req, res) => {
  await ensure2(); await purgeIdle(req.userId);
  const list = await rows('SELECT id, role, text, source, created_at FROM ai_messages WHERE user_id=$1 ORDER BY created_at DESC LIMIT 60', [req.userId]);
  res.json({ success: true, messages: list.reverse(), idle_minutes: IDLE_MS / 60e3 });
}));
router.post('/ai/history/clear', auth, wrap(async (req, res) => { await ensure2(); await run('DELETE FROM ai_messages WHERE user_id=$1', [req.userId]); res.json({ success: true }); }));
router.delete('/ai/history', auth, wrap(async (req, res) => { await ensure2(); await run('DELETE FROM ai_messages WHERE user_id=$1', [req.userId]); res.json({ success: true }); }));
router.post('/ai/history/delete', auth, wrap(async (req, res) => { await ensure2(); await run('DELETE FROM ai_messages WHERE user_id=$1 AND id=$2', [req.userId, s(req.body && req.body.id, 80)]); res.json({ success: true }); }));

router.get('/ai/settings', auth, wrap(async (req, res) => {
  const C = await cfg(); const st = await userSet(req.userId);
  res.json({ success: true, name: C.name, focus: st.focus, perms: st.perms });
}));
router.post('/ai/settings', auth, wrap(async (req, res) => {
  await ensure2(); const b = req.body || {}, cur = await userSet(req.userId);
  const focus = b.focus === undefined ? cur.focus : (FOCUS.includes(b.focus) ? b.focus : '');
  const p = Object.assign({}, cur.perms);
  const pb = b.perms || {};
  for (const k of ['account', 'suggest', 'posts', 'follow', 'full']) if (pb[k] !== undefined) p[k] = pb[k] === true || pb[k] === 1 || pb[k] === 'true';
  if (p.full && (pb.full === true || pb.full === 1)) { p.account = p.suggest = p.posts = p.follow = true; }
  const v = (x) => (x ? 1 : 0);
  await run('INSERT INTO ai_user (user_id,focus,p_account,p_suggest,p_posts,p_follow,p_full) VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT(user_id) DO UPDATE SET focus=excluded.focus, p_account=excluded.p_account, p_suggest=excluded.p_suggest, p_posts=excluded.p_posts, p_follow=excluded.p_follow, p_full=excluded.p_full',
    [req.userId, focus, v(p.account), v(p.suggest), v(p.posts), v(p.follow), v(p.full)]);
  res.json({ success: true, focus, perms: p });
}));

router.post('/ai/chat', auth, wrap(async (req, res) => {
  const C = await cfg(); C_NAME = C.name;
  if (offline(C, 'chat')) return res.json({ success: false, error: 'AI_OFF', message: C.offline_note });
  const msg = s(req.body && req.body.message, 600); if (!msg) return res.status(400).json({ success: false, error: 'EMPTY' });
  const uid = req.userId;
  await ensure2(); await purgeIdle(uid);
  const bal = await balance(uid, C);
  if (bal <= 0) return res.json({ success: false, error: 'NO_TOKENS', message: C.name + ' is unavailable: your tokens are finished.', tokens: { remaining: 0, total: C.default_tokens } });
  const set = await userSet(uid);
  let a = null, cost = 0;
  const cmd = await command(uid, msg, set, C);
  if (cmd) { a = cmd; cost = cmd.source === 'permission' ? 0 : 1; }
  if (!a) { const talk = smallTalk(msg, C); if (talk) { a = { source: 'chat', text: talk }; cost = 1; } }
  if (!a) {
    const wants = WANTS_EXT.test(msg);
    const isApp = APP_WORDS.test(msg) && !wants;
    const extLike = wants || (!isApp && EXT_LIKE.test(msg));
    if (extLike && set.focus !== 'external') {
      const live = isApp ? await liveAnswer(msg) : null;
      a = live || { source: 'permission', text: "I don't have permission to search externally. Switch on \"Search externally\" in the AI settings (gear icon), then ask me again.", buttons: [BTN_SETTINGS] };
      cost = live ? costOf(msg, a.text) : 0;
    } else if (extLike) {
      const live = isApp ? await liveAnswer(msg) : null;
      if (live) a = live;
      else {
        const t = await externalAnswer(msg, C, await chatHistoryText(uid));
        a = t ? { source: 'web', text: t } : { source: 'fallback', text: "I couldn't reach the web just now. Please try again in a moment." };
      }
      cost = costOf(msg, a.text);
    } else {
      a = await answer(msg, C); cost = costOf(msg, a.text);
      if (set.focus === 'account' && !can(set.perms, 'account') && /\b(account|restrict|violation)\b/i.test(msg)) { a = noPerm('look at your account health'); cost = 0; }
    }
  }
  cost = Math.min(bal, cost);
  if (cost) await spend(uid, cost);
  await saveTurn(uid, msg, a, cost);
  res.json({ success: true, reply: a.text, source: a.source, cost, buttons: a.buttons || [], action: a.action || null, focus: set.focus, tokens: { remaining: bal - cost, total: C.default_tokens } });
}));

const pwTries = new Map();
router.post('/ai/confirm', auth, wrap(async (req, res) => {
  const C = await cfg(); const uid = req.userId; await ensure2();
  const b = req.body || {};
  const act = await one('SELECT id, type, params, created_at FROM ai_actions WHERE id=$1 AND user_id=$2', [s(b.action_id, 80), uid]);
  if (!act || Date.parse(act.created_at) < Date.now() - IDLE_MS) return res.json({ success: false, error: 'EXPIRED', message: 'That request has expired. Please ask me again.' });
  const done = async (text, extra) => { await run('INSERT INTO ai_messages (id,user_id,role,text,source,cost,created_at) VALUES ($1,$2,$3,$4,$5,0,$6)', [crypto.randomUUID(), uid, 'ai', text, 'action', iso()]); return res.json(Object.assign({ success: true, message: text }, extra || {})); };
  if (b.decision === 'no' || b.confirm === false) { await run('DELETE FROM ai_actions WHERE id=$1', [act.id]); return done('Okay, cancelled.'); }
  let p = {}; try { p = JSON.parse(act.params || '{}'); } catch (e) { p = {}; }
  const set = await userSet(uid), P = set.perms;
  const need = { logout: 'suggest', delete_account: 'suggest', delete_posts: 'posts', send_message: 'follow', unfollow: 'follow' }[act.type];
  if (!need || !can(P, need)) { await run('DELETE FROM ai_actions WHERE id=$1', [act.id]); return res.json({ success: false, error: 'NO_PERMISSION', message: "I don't have permission for that. Enable it in the AI settings." }); }
  if (act.type === 'logout') { await run('DELETE FROM ai_actions WHERE id=$1', [act.id]); return done('Logging you out…', { client: 'logout' }); }
  if (act.type === 'delete_account') {
    const now = Date.now(), recent = (pwTries.get(uid) || []).filter((t) => now - t < 10 * 60e3);
    if (recent.length >= 6) return res.json({ success: false, error: 'TOO_MANY_TRIES', message: 'Too many wrong passwords. Try again in 10 minutes.' });
    const pw = String(b.password || '');
    if (!pw) return res.json({ success: false, error: 'PASSWORD_REQUIRED', message: 'Enter your password to confirm.' });
    const u = await one('SELECT password_hash FROM users WHERE id=$1', [uid]);
    let ok = false; try { ok = !!(u && u.password_hash) && await require('bcryptjs').compare(pw, u.password_hash); } catch (e) { ok = false; }
    if (!ok) { recent.push(now); pwTries.set(uid, recent); return res.json({ success: false, error: 'WRONG_PASSWORD', message: 'That password is not correct.' }); }
    pwTries.delete(uid);
    let wiped = false;
    try { await require('./adminhq3').wipeUser(uid); wiped = !(await one('SELECT id FROM users WHERE id=$1', [uid])); } catch (e) { console.error('[CONNECTO-AI] wipe', e.message); }
    if (!wiped) await run("UPDATE users SET deleted_at=CURRENT_TIMESTAMP, account_status='deleted', password_hash='x', email='deleted_'||id||'@deleted.invalid' WHERE id=$1", [uid]).catch(() => {});
    for (const sql of ['UPDATE refresh_tokens SET revoked_at=CURRENT_TIMESTAMP WHERE user_id=$1', 'UPDATE sessions SET revoked_at=CURRENT_TIMESTAMP WHERE user_id=$1']) { try { await run(sql, [uid]); } catch (e) { /* gone */ } }
    return res.json({ success: true, message: 'Your account has been deleted.', client: 'logout' });
  }
  await run('DELETE FROM ai_actions WHERE id=$1', [act.id]);
  if (act.type === 'delete_posts') {
    const ids = (p.ids || []).slice(0, 200);
    for (const id of ids) await run('UPDATE posts SET deleted_at=CURRENT_TIMESTAMP WHERE id=$1 AND author_id=$2', [id, uid]);
    return done('Done. I deleted ' + ids.length + ' post' + (ids.length === 1 ? '' : 's') + '.');
  }
  if (act.type === 'unfollow') {
    await run('DELETE FROM follows WHERE follower_id=$1 AND following_id=$2', [uid, p.target]);
    return done('Done. You no longer follow @' + p.username + '.');
  }
  if (act.type === 'send_message') {
    const mem = await one('SELECT 1 x FROM conversation_members WHERE conversation_id=$1 AND user_id=$2', [p.conv, uid]);
    if (!mem) return res.json({ success: false, error: 'NOT_A_MEMBER', message: 'That chat is no longer available.' });
    const mid = crypto.randomUUID(), now = iso();
    await run('INSERT INTO messages (id, conversation_id, sender_id, body, message_type, media_url, sent_at) VALUES ($1,$2,$3,$4,$5,$6,$7)', [mid, p.conv, uid, p.body, 'text', null, now]);
    try { await run('UPDATE conversations SET updated_at=$1 WHERE id=$2', [now, p.conv]); } catch (e) { /* optional */ }
    try {
      const rt = require('../websocket/realtime');
      if (rt.isOnline(String(p.to))) rt.sendToUser(String(p.to), { type: 'MESSAGE', conversationId: p.conv, message: { id: mid, conversationId: p.conv, senderId: uid, body: p.body, messageType: 'text', sentAt: now } });
      else require('../services/fcm').sendToUser(String(p.to), { title: 'New message', body: snip(p.body, 140) }, { type: 'MESSAGE', target_type: 'conversation', target_id: p.conv, conversationId: p.conv, senderId: uid }).catch(() => {});
    } catch (e) { /* delivery is best effort */ }
    return done('Sent your message to @' + p.username + '.');
  }
  res.json({ success: false, error: 'UNKNOWN_ACTION' });
}));


/* search screen home: top people + most viewed + recent posts (always filled when there is anything public) */
router.get('/ai/discover', auth, wrap(async (req, res) => {
  await ensure();
  const fol = '(SELECT COUNT(*) FROM follows f WHERE f.following_id=u.id)';
  const ucols = `u.id, u.username, u.first_name, u.surname, u.profile_photo_media_id, u.is_verified, COALESCE(u.display_followers, ${fol}) AS followers`;
  let celebs = await rows(`SELECT ${ucols} FROM users u WHERE u.is_verified=1 AND COALESCE(u.account_status,'active')='active' ORDER BY followers DESC, u.created_at ASC LIMIT 10`);
  if (celebs.length < 6) {
    const have = new Set(celebs.map((c) => c.id));
    const more = await rows(`SELECT ${ucols} FROM users u WHERE COALESCE(u.account_status,'active')='active' ORDER BY followers DESC, u.created_at ASC LIMIT 12`);
    for (const m of more) { if (!have.has(m.id) && celebs.length < 10) celebs.push(m); }
  }
  const pcols = `p.id, p.author_id, p.text, p.created_at, COALESCE(p.view_count,0) AS view_count, u.username, u.first_name, u.surname, u.is_verified AS author_verified,
    (SELECT m.storage_key FROM media m WHERE m.post_id=p.id AND m.deleted_at IS NULL LIMIT 1) AS media_url,
    (SELECT m.type FROM media m WHERE m.post_id=p.id AND m.deleted_at IS NULL LIMIT 1) AS media_type, ${stats}`;
  const base = `FROM posts p JOIN users u ON u.id=p.author_id WHERE p.deleted_at IS NULL AND ${PUBLIC} AND COALESCE(u.account_status,'active')='active'`;
  let viewed = [];
  for (const days of [7, 30, 365, 100000]) {
    viewed = await rows(`SELECT ${pcols} ${base} AND p.created_at >= $1 ORDER BY (COALESCE(p.view_count,0) + (SELECT COUNT(*) FROM post_views v WHERE v.post_id=p.id)) DESC, p.created_at DESC LIMIT 10`, [iso(Date.now() - days * DAY).slice(0, 19).replace('T', ' ')]);
    if (viewed.length >= 3) break;
  }
  const recent = await rows(`SELECT ${pcols} ${base} ORDER BY p.created_at DESC LIMIT 10`);
  res.json({ success: true, celebs, viewed, recent });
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
  let summary = healthText(h, C);
  const gen = C.scan_use_ai ? global.__aiGenerate : null;
  if (gen) {
    const r = await gen('Facts about the user\'s Connecto account:\n- Health score ' + h.score + '/100\n' + (h.findings.map((f) => '- ' + f.text).join('\n') || '- No violations, restrictions or warnings') + '\n\nWrite a short, kind summary (2 to 4 sentences) addressed to the user. Say clearly if there is a policy violation or restriction and that they can appeal. Do not invent facts.', { system: 'You are ' + C.name + ', Connecto\'s assistant.', maxTokens: 220, temperature: 0.3 });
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
  const gen = C.summary_use_ai ? global.__aiGenerate : null;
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
  const gen = C.summary_use_ai ? global.__aiGenerate : null;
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
    const BOOL = ['enabled', 'chat_enabled', 'search_enabled', 'scan_enabled', 'summary_enabled', 'refill_daily', 'search_first', 'show_standing', 'scan_use_ai', 'summary_use_ai', 'cora_drop_enabled', 'cora_drop_image_enabled', 'cora_drop_video_enabled'];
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
