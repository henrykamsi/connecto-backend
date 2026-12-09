/* [AGENT-API] Lets an AI agent (Jotform Agent, etc.) answer questions about Connecto safely.
 *  - public, non-sensitive facts need only the agent key
 *  - anything about ONE account needs the owner to prove themselves with a code sent to their email
 *  - deleting a post needs the verified session AND an explicit confirmation step
 * Auth for every call: header  x-agent-key: <key from the dashboard, tab "AI Agent">  */
const express = require('express');
const crypto = require('crypto');
const { query, run } = require('../db');

const router = express.Router();
const table = {};
/* Jotform may send form-style or plain-text bodies; read them here (this router is mounted before the app's form parser) */
router.use('/agent', express.urlencoded ? express.urlencoded({ extended: true, limit: '200kb' }) : (q, r, n) => n());
router.use('/agent', express.text ? express.text({ type: ['text/*', 'application/x-www-form-urlencoded-fallback'], limit: '200kb' }) : (q, r, n) => n());
router.use('/agent', (req, res, next) => { if (typeof req.body === 'string') { try { req.body = JSON.parse(req.body); } catch (e) { try { req.body = Object.fromEntries(new URLSearchParams(req.body)); } catch (e2) { req.body = {}; } } } next(); });
{ const g = router.get.bind(router), po = router.post.bind(router);
  router.get = (p, ...h) => { table['get ' + p] = h; return g(p, ...h); };
  router.post = (p, ...h) => { table['post ' + p] = h; return po(p, ...h); }; }
const s = (v, n) => (v == null ? '' : String(v).trim().slice(0, n || 300));
const H = (x) => crypto.createHash('sha256').update(String(x)).digest('hex');
async function rows(sql, p) { try { return (await query(sql, p || [])).rows || []; } catch (e) { return []; } }
async function one(sql, p) { return (await rows(sql, p))[0] || null; }
const num = (x) => Number(x) || 0;
const nowIso = () => new Date().toISOString();

let ready = null;
function ensure() {
  if (!ready) ready = (async () => {
    await run('CREATE TABLE IF NOT EXISTS agent_settings (key TEXT PRIMARY KEY, value TEXT)');
    await run(`CREATE TABLE IF NOT EXISTS agent_knowledge (id TEXT PRIMARY KEY, category TEXT, title TEXT, content TEXT,
      active INTEGER DEFAULT 1, updated_at TEXT DEFAULT CURRENT_TIMESTAMP)`);
    await run(`CREATE TABLE IF NOT EXISTS agent_codes (user_id TEXT PRIMARY KEY, code_hash TEXT, expires_at TEXT, tries INTEGER DEFAULT 0,
      last_sent_at TEXT, sends INTEGER DEFAULT 0, hour_start TEXT)`);
    await run('CREATE TABLE IF NOT EXISTS agent_sessions (token_hash TEXT PRIMARY KEY, user_id TEXT, expires_at TEXT)');
    await run('CREATE TABLE IF NOT EXISTS agent_pending (token_hash TEXT PRIMARY KEY, user_id TEXT, post_id TEXT, expires_at TEXT)');
  })().catch((e) => { ready = null; throw e; });
  return ready;
}
const getSet = async (k) => { const r = await one('SELECT value FROM agent_settings WHERE key=$1', [k]); return r ? r.value : null; };
const putSet = (k, v) => run('INSERT INTO agent_settings (key,value) VALUES ($1,$2) ON CONFLICT(key) DO UPDATE SET value=excluded.value', [k, v]);

/* ---- key check ---- */
async function agentAuth(req, res, next) {
  try {
    await ensure();
    const have = await getSet('key_hash');
    if (!have) return res.status(503).json({ success: false, error: 'AGENT_NOT_SET_UP', message: 'The AI agent key has not been created yet.' });
    let k = req.headers['x-agent-key'] || '';
    const a = req.headers.authorization || '';
    if (!k && a.startsWith('Bearer ')) k = a.slice(7);
    const ok = k && crypto.timingSafeEqual(Buffer.from(H(k)), Buffer.from(have));
    if (!ok) return res.status(401).json({ success: false, error: 'BAD_AGENT_KEY' });
    next();
  } catch (e) { res.status(401).json({ success: false, error: 'BAD_AGENT_KEY' }); }
}
const wrap = (f) => (req, res) => f(req, res).catch((e) => { console.error('[AGENT-API]', e.message); res.status(500).json({ success: false, error: 'SERVER_ERROR' }); });

/* ---- session of a verified owner ---- */
async function sessionUser(req) {
  const t = s((req.body && req.body.session) || req.query.session, 200);
  if (!t) return null;
  const r = await one('SELECT user_id, expires_at FROM agent_sessions WHERE token_hash=$1', [H(t)]);
  if (!r || Date.parse(r.expires_at) < Date.now()) return null;
  return r.user_id;
}
const needSession = (res) => res.status(401).json({ success: false, error: 'VERIFY_FIRST', message: 'Ask the person for their username, call verify/start, then verify/confirm with the code from their email.' });

const snip = (t, n) => { t = String(t || '').replace(/\s+/g, ' ').trim(); return t.length > n ? t.slice(0, n - 1) + '…' : t; };
const POST_STATS = `(SELECT COUNT(*) FROM reactions r WHERE r.post_id=p.id) likes,
  (SELECT COUNT(*) FROM comments c WHERE c.post_id=p.id AND c.deleted_at IS NULL) comments,
  (SELECT COUNT(*) FROM post_views v WHERE v.post_id=p.id) views`;
const score = (p) => num(p.likes) * 3 + num(p.comments) * 5 + num(p.views);

/* ===================== public facts (key only) ===================== */
router.get('/agent/guide', agentAuth, wrap(async (req, res) => {
  const k = await rows("SELECT category, title FROM agent_knowledge WHERE active=1 ORDER BY category, title");
  res.json({ success: true, app: 'Connecto', tools: [
    'GET /agent/knowledge?q=  - what Connecto is, rules, policies, admin notes, verified users',
    'GET /agent/trending      - top public posts right now',
    'GET /agent/user?username=  - public profile',
    'GET /agent/post?post_id=   - public post + how it is doing',
    'POST /agent/verify/start {username}   - emails a 6-digit code to the account owner',
    'POST /agent/verify/confirm {username, code} - returns a session (30 min)',
    'GET /agent/my/account?session=   - account health: restrictions, warnings, violations',
    'GET /agent/my/posts?session=     - own recent posts',
    'GET /agent/my/performance?session= - best and weakest posts + tips',
    'POST /agent/my/delete-post {session, post_id|which:"latest"}  - step 1 returns confirm_token; step 2 repeat with confirm_token and confirm:"yes"'
  ], rules: ['Never reveal emails, phone numbers, passwords, device info or other people\'s private data.', 'Ask the person to confirm before deleting anything.'], knowledge_titles: k });
}));

router.get('/agent/knowledge', agentAuth, wrap(async (req, res) => {
  const q = s(req.query.q, 80).toLowerCase(), cat = s(req.query.category, 40).toLowerCase();
  let list = await rows('SELECT id, category, title, content, updated_at FROM agent_knowledge WHERE active=1 ORDER BY category, title');
  if (cat) list = list.filter((x) => String(x.category || '').toLowerCase() === cat);
  if (q) { const w = q.split(/\s+/).filter(Boolean); list = list.filter((x) => w.some((t) => (x.title + ' ' + x.content + ' ' + x.category).toLowerCase().includes(t))); }
  const out = { success: true, entries: list.slice(0, 25) };
  /* filled in by itself */
  const verified = await rows("SELECT username, verified_label FROM users WHERE is_verified=1 AND COALESCE(account_status,'active')<>'deleted' ORDER BY username LIMIT 200");
  out.verified_users = verified.map((u) => ({ username: u.username, label: u.verified_label || 'Verified Account' }));
  out.counts = {
    users: num((await one("SELECT COUNT(*) c FROM users WHERE COALESCE(account_status,'active')<>'deleted'") || {}).c),
    verified: verified.length,
    restricted_accounts: num((await one('SELECT COUNT(DISTINCT user_id) c FROM user_restrictions WHERE expires_at IS NULL OR expires_at > $1', [nowIso()]) || {}).c)
  };
  if ((await getSet('share_restricted')) === '1') out.restricted_users = (await rows("SELECT DISTINCT u.username FROM user_restrictions r JOIN users u ON u.id=r.user_id WHERE r.expires_at IS NULL OR r.expires_at > $1 LIMIT 100", [nowIso()])).map((x) => x.username);
  res.json(out);
}));

router.get('/agent/trending', agentAuth, wrap(async (req, res) => {
  const want = Math.min(365, Math.max(1, num(req.query.days) || 7)), limit = Math.min(10, Math.max(1, num(req.query.limit) || 5));
  let used = want, list = [];
  for (const d of [want, 30, 90, 365].filter((x, i, arr) => x >= want && arr.indexOf(x) === i)) {
    const since = new Date(Date.now() - d * 86400e3).toISOString().replace('T', ' ').slice(0, 19);
    list = await rows(`SELECT p.id, p.text, p.created_at, u.username, ${POST_STATS},
        (SELECT media_type FROM media m WHERE m.post_id=p.id AND m.deleted_at IS NULL LIMIT 1) media_type
      FROM posts p JOIN users u ON u.id=p.author_id
      WHERE p.deleted_at IS NULL AND lower(COALESCE(p.audience,'everyone')) IN ('everyone','public','all') AND replace(p.created_at,'T',' ') >= $1 AND COALESCE(u.account_status,'active')<>'deleted'`, [since]);
    used = d; if (list.length) break;
  }
  list.sort((a, b) => score(b) - score(a));
  res.json({ success: true, days_searched: used, note: list.length ? (used > want ? 'Nothing recent, so older popular posts are shown.' : undefined) : 'There are no public posts yet.',
    posts: list.slice(0, limit).map((p) => ({ post_id: p.id, by: p.username, kind: p.media_type || 'text', text: snip(p.text, 140), likes: num(p.likes), comments: num(p.comments), views: num(p.views), posted: p.created_at })) });
}));

router.get('/agent/user', agentAuth, wrap(async (req, res) => {
  const name = s(req.query.username, 40).replace(/^@/, '');
  const u = await one("SELECT id, username, first_name, surname, bio, is_verified, verified_label, created_at, account_status FROM users WHERE lower(username)=lower($1)", [name]);
  if (!u || String(u.account_status) === 'deleted') return res.status(404).json({ success: false, error: 'NOT_FOUND', message: 'No user with that username.' });
  const c = async (sql) => num((await one(sql, [u.id]) || {}).c);
  res.json({ success: true, user: { username: u.username, name: ((u.first_name || '') + ' ' + (u.surname || '')).trim(), bio: snip(u.bio, 200), verified: !!num(u.is_verified), verified_label: num(u.is_verified) ? (u.verified_label || 'Verified Account') : null, joined: u.created_at,
    followers: await c('SELECT COUNT(*) c FROM follows WHERE following_id=$1'), following: await c('SELECT COUNT(*) c FROM follows WHERE follower_id=$1'), posts: await c('SELECT COUNT(*) c FROM posts WHERE author_id=$1 AND deleted_at IS NULL') } });
}));

router.get('/agent/search', agentAuth, wrap(async (req, res) => {
  const q = s(req.query.q || req.query.username, 40).replace(/^@/, '').toLowerCase().replace(/[%_]/g, '');
  if (!q) return res.json({ success: true, users: [], message: 'Give the start of a username.' });
  const list = await rows("SELECT username, is_verified FROM users WHERE lower(username) LIKE $1 AND COALESCE(account_status,'active')<>'deleted' ORDER BY username LIMIT 10", [q + '%']);
  res.json({ success: true, query: q, users: list.map((u) => ({ username: u.username, verified: !!num(u.is_verified) })), message: list.length ? undefined : 'No usernames start with that.' });
}));

router.get('/agent/post', agentAuth, wrap(async (req, res) => {
  const p = await one(`SELECT p.id, p.text, p.created_at, p.audience, p.warning_label, u.username, ${POST_STATS},
      (SELECT media_type FROM media m WHERE m.post_id=p.id AND m.deleted_at IS NULL LIMIT 1) media_type
    FROM posts p JOIN users u ON u.id=p.author_id WHERE p.id=$1 AND p.deleted_at IS NULL`, [s(req.query.post_id, 80)]);
  if (!p || !['everyone', 'public', 'all'].includes(String(p.audience || 'everyone').toLowerCase())) return res.status(404).json({ success: false, error: 'NOT_FOUND', message: 'That post is not public or does not exist.' });
  res.json({ success: true, post: { post_id: p.id, by: p.username, kind: p.media_type || 'text', text: snip(p.text, 1200), posted: p.created_at, likes: num(p.likes), comments: num(p.comments), views: num(p.views), warning_label: p.warning_label || null } });
}));

/* ===================== owner verification ===================== */
const mask = (e) => { e = String(e || ''); const [a, b] = e.split('@'); return (a ? a[0] + '***' : '***') + '@' + (b || ''); };
router.post('/agent/verify/start', agentAuth, wrap(async (req, res) => {
  const name = s(req.body.username, 40).replace(/^@/, '');
  const u = await one("SELECT id, email, first_name, account_status FROM users WHERE lower(username)=lower($1)", [name]);
  /* same answer whether or not the user exists, so names cannot be probed */
  const generic = { success: true, message: 'If that account exists, a 6-digit code was sent to its email. Ask the person to read it to you.' };
  if (!u || String(u.account_status) === 'deleted' || !u.email) return res.json(generic);
  const row = await one('SELECT * FROM agent_codes WHERE user_id=$1', [u.id]);
  const now = Date.now();
  let sends = 0, hs = new Date(now).toISOString();
  if (row) {
    if (now - Date.parse(row.last_sent_at || 0) < 60e3) return res.status(429).json({ success: false, error: 'WAIT', message: 'Wait a minute before asking for another code.' });
    if (now - Date.parse(row.hour_start || 0) < 3600e3) { sends = num(row.sends); hs = row.hour_start; }
    if (sends >= 3) return res.status(429).json({ success: false, error: 'TOO_MANY', message: 'Too many codes. Try again in an hour.' });
  }
  const code = String(crypto.randomInt(100000, 1000000));
  await run(`INSERT INTO agent_codes (user_id, code_hash, expires_at, tries, last_sent_at, sends, hour_start) VALUES ($1,$2,$3,0,$4,$5,$6)
    ON CONFLICT(user_id) DO UPDATE SET code_hash=$2, expires_at=$3, tries=0, last_sent_at=$4, sends=$5, hour_start=$6`,
    [u.id, H(code + u.id), new Date(now + 10 * 60e3).toISOString(), new Date(now).toISOString(), sends + 1, hs]);
  const html = `<div style="font-family:Arial,sans-serif;max-width:480px;margin:auto"><h2 style="color:#1877F2">CONNECTO</h2><p>Hi ${String(u.first_name || '').replace(/[<>&]/g, '')},</p><p>Someone is asking Connecto's assistant for help with your account. If it is you, give the assistant this code:</p><div style="font-size:36px;letter-spacing:10px;font-weight:bold;color:#1877F2;background:#e7f0fe;border-radius:12px;padding:18px;text-align:center">${code}</div><p>It works for 10 minutes. If this was not you, ignore this email: nothing will happen.</p></div>`;
  const send = global.__sendBrevoEmail;
  if (send) { try { await send(u.email, 'Your Connecto assistant code: ' + code, html); } catch (e) { console.error('[AGENT-API] mail:', e.message); } }
  res.json(Object.assign({}, generic, { sent_to: mask(u.email) }));
}));

router.post('/agent/verify/confirm', agentAuth, wrap(async (req, res) => {
  const name = s(req.body.username, 40).replace(/^@/, ''), code = s(req.body.code, 10);
  const u = await one("SELECT id FROM users WHERE lower(username)=lower($1)", [name]);
  const bad = () => res.status(403).json({ success: false, error: 'WRONG_CODE', message: 'That code is not correct or has expired.' });
  if (!u) return bad();
  const row = await one('SELECT * FROM agent_codes WHERE user_id=$1', [u.id]);
  if (!row || Date.parse(row.expires_at) < Date.now() || num(row.tries) >= 5) return bad();
  if (!/^\d{6}$/.test(code) || H(code + u.id) !== row.code_hash) { await run('UPDATE agent_codes SET tries=tries+1 WHERE user_id=$1', [u.id]); return bad(); }
  await run('DELETE FROM agent_codes WHERE user_id=$1', [u.id]);   // single use
  const token = crypto.randomBytes(24).toString('hex');
  await run('INSERT INTO agent_sessions (token_hash,user_id,expires_at) VALUES ($1,$2,$3)', [H(token), u.id, new Date(Date.now() + 30 * 60e3).toISOString()]);
  res.json({ success: true, session: token, valid_minutes: 30 });
}));

/* ===================== the owner's own account ===================== */
router.get('/agent/my/account', agentAuth, wrap(async (req, res) => {
  const uid = await sessionUser(req); if (!uid) return needSession(res);
  const t = nowIso();
  const u = await one('SELECT username, first_name, is_verified, verified_label, account_status, created_at FROM users WHERE id=$1', [uid]);
  const block = await one('SELECT reason, expires_at FROM user_blocks WHERE user_id=$1 AND (expires_at IS NULL OR expires_at > $2) ORDER BY blocked_at DESC LIMIT 1', [uid, t]);
  const susp = await one('SELECT reason, expires_at FROM user_suspensions WHERE user_id=$1 AND (expires_at IS NULL OR expires_at > $2) ORDER BY suspended_at DESC LIMIT 1', [uid, t]);
  const restr = await one('SELECT restrictions, expires_at FROM user_restrictions WHERE user_id=$1 AND (expires_at IS NULL OR expires_at > $2) ORDER BY restricted_at DESC LIMIT 1', [uid, t]);
  let rl = []; try { rl = restr ? JSON.parse(restr.restrictions) : []; } catch (e) { rl = []; }
  const c = async (sql) => num((await one(sql, [uid]) || {}).c);
  const events = await rows('SELECT kind, reasons, created_at FROM moderation_events WHERE user_id=$1 ORDER BY created_at DESC LIMIT 10', [uid]);
  const labelled = await rows("SELECT id, text, warning_label FROM posts WHERE author_id=$1 AND warning_label IS NOT NULL AND warning_label<>'' AND deleted_at IS NULL LIMIT 10", [uid]);
  const good = [], bad = [];
  (num(u.is_verified) ? good : []).push('Your account is verified.');
  if (!block && !susp && !restr) good.push('No restrictions, suspensions or blocks.');
  if (block) bad.push('Your account is blocked' + (block.reason ? ': ' + block.reason : '') + (block.expires_at ? ' until ' + block.expires_at : ''));
  if (susp) bad.push('Your account is suspended' + (susp.reason ? ': ' + susp.reason : '') + (susp.expires_at ? ' until ' + susp.expires_at : ''));
  if (restr) bad.push('Restricted: ' + rl.join(', ') + (restr.expires_at ? ' until ' + restr.expires_at : ' (no end date)'));
  if (events.length) bad.push(events.length + ' recent content warning(s) from our safety checks.');
  if (labelled.length) bad.push(labelled.length + ' of your posts carry a warning label.');
  const reports = await c('SELECT COUNT(*) c FROM reports WHERE reported_user_id=$1');
  if (reports) bad.push(reports + ' report(s) were made about your account.');
  res.json({ success: true, account: { username: u.username, status: u.account_status, verified: !!num(u.is_verified), joined: u.created_at,
    posts: await c('SELECT COUNT(*) c FROM posts WHERE author_id=$1 AND deleted_at IS NULL'), followers: await c('SELECT COUNT(*) c FROM follows WHERE following_id=$1'), following: await c('SELECT COUNT(*) c FROM follows WHERE follower_id=$1'),
    likes_received: await c('SELECT COUNT(*) c FROM reactions r JOIN posts p ON p.id=r.post_id WHERE p.author_id=$1 AND p.deleted_at IS NULL') },
    restrictions: { blocked: block ? { reason: block.reason, until: block.expires_at } : null, suspended: susp ? { reason: susp.reason, until: susp.expires_at } : null, restricted: restr ? { what: rl, until: restr.expires_at } : null },
    warnings: events.map((e) => ({ type: e.kind, reasons: e.reasons, date: e.created_at })),
    labelled_posts: labelled.map((p) => ({ post_id: p.id, text: snip(p.text, 80), label: p.warning_label })),
    whats_good: good, whats_not_good: bad });
}));

router.get('/agent/my/posts', agentAuth, wrap(async (req, res) => {
  const uid = await sessionUser(req); if (!uid) return needSession(res);
  const limit = Math.min(20, Math.max(1, num(req.query.limit) || 10));
  const list = await rows(`SELECT p.id, p.text, p.created_at, p.audience, p.warning_label, ${POST_STATS}, (SELECT media_type FROM media m WHERE m.post_id=p.id AND m.deleted_at IS NULL LIMIT 1) media_type
    FROM posts p WHERE p.author_id=$1 AND p.deleted_at IS NULL ORDER BY p.created_at DESC LIMIT ${limit}`, [uid]);
  res.json({ success: true, posts: list.map((p) => ({ post_id: p.id, kind: p.media_type || 'text', text: snip(p.text, 120), posted: p.created_at, audience: p.audience, likes: num(p.likes), comments: num(p.comments), views: num(p.views), warning_label: p.warning_label || null })) });
}));

router.get('/agent/my/performance', agentAuth, wrap(async (req, res) => {
  const uid = await sessionUser(req); if (!uid) return needSession(res);
  const since = new Date(Date.now() - 30 * 86400e3).toISOString();
  const list = await rows(`SELECT p.id, p.text, p.created_at, ${POST_STATS}, (SELECT media_type FROM media m WHERE m.post_id=p.id AND m.deleted_at IS NULL LIMIT 1) media_type FROM posts p WHERE p.author_id=$1 AND p.deleted_at IS NULL AND p.created_at >= $2`, [uid, since]);
  list.sort((a, b) => score(b) - score(a));
  const fmt = (p) => ({ post_id: p.id, kind: p.media_type || 'text', text: snip(p.text, 100), likes: num(p.likes), comments: num(p.comments), views: num(p.views), posted: p.created_at });
  const tot = list.reduce((a, p) => ({ likes: a.likes + num(p.likes), comments: a.comments + num(p.comments), views: a.views + num(p.views) }), { likes: 0, comments: 0, views: 0 });
  const byKind = {}; list.forEach((p) => { const k = p.media_type || 'text'; (byKind[k] = byKind[k] || []).push(score(p)); });
  const kinds = Object.keys(byKind).map((k) => ({ kind: k, posts: byKind[k].length, avg_score: Math.round(byKind[k].reduce((a, b) => a + b, 0) / byKind[k].length) })).sort((a, b) => b.avg_score - a.avg_score);
  const tips = [];
  if (!list.length) tips.push('No posts in the last 30 days. Posting regularly helps people find you.');
  else { if (kinds[0]) tips.push('Your ' + kinds[0].kind + ' posts do best. Make more of them.'); if (tot.views && tot.comments / tot.views < 0.01) tips.push('Few people comment. End posts with a question to start conversations.'); }
  res.json({ success: true, last_30_days: { posts: list.length, ...tot }, best_posts: list.slice(0, 3).map(fmt), weakest_posts: list.slice(-3).reverse().map(fmt), by_type: kinds, tips });
}));

/* delete a post: step 1 asks, step 2 (with the token the first step gave) does it */
router.post('/agent/my/delete-post', agentAuth, wrap(async (req, res) => {
  const uid = await sessionUser(req); if (!uid) return needSession(res);
  const tok = s(req.body.confirm_token, 100);
  if (tok) {
    const pend = await one('SELECT post_id, user_id, expires_at FROM agent_pending WHERE token_hash=$1', [H(tok)]);
    if (!pend || pend.user_id !== uid || Date.parse(pend.expires_at) < Date.now()) return res.status(400).json({ success: false, error: 'CONFIRMATION_EXPIRED', message: 'That confirmation expired. Start again.' });
    if (String(req.body.confirm || '').toLowerCase() !== 'yes') return res.status(400).json({ success: false, error: 'NOT_CONFIRMED', message: 'The person must say yes.' });
    await run('DELETE FROM agent_pending WHERE token_hash=$1', [H(tok)]);
    const r = await run('UPDATE posts SET deleted_at=CURRENT_TIMESTAMP WHERE id=$1 AND author_id=$2 AND deleted_at IS NULL', [pend.post_id, uid]);
    return res.json({ success: true, deleted: !(r && r.rowsAffected === 0), message: 'The post was deleted.' });
  }
  let p;
  if (s(req.body.post_id, 80)) p = await one('SELECT id, text, created_at FROM posts WHERE id=$1 AND author_id=$2 AND deleted_at IS NULL', [s(req.body.post_id, 80), uid]);
  else p = await one('SELECT id, text, created_at FROM posts WHERE author_id=$1 AND deleted_at IS NULL ORDER BY created_at DESC LIMIT 1', [uid]);
  if (!p) return res.status(404).json({ success: false, error: 'NOT_FOUND', message: 'No matching post of yours was found.' });
  const t = crypto.randomBytes(16).toString('hex');
  await run('INSERT INTO agent_pending (token_hash,user_id,post_id,expires_at) VALUES ($1,$2,$3,$4)', [H(t), uid, p.id, new Date(Date.now() + 5 * 60e3).toISOString()]);
  res.json({ success: true, needs_confirmation: true, confirm_token: t, post: { post_id: p.id, text: snip(p.text, 120), posted: p.created_at }, message: 'Show this post to the person and ask: "Delete this post? Yes or no." Only if they say yes, call this again with confirm_token and confirm:"yes".' });
}));


/* ===== ONE door for the AI: /agent/do  { action: "...", ...details } ===== */
const ACTIONS = {
  guide: ['get', '/agent/guide'], knowledge: ['get', '/agent/knowledge'], trending: ['get', '/agent/trending'],
  user: ['get', '/agent/user'], search_users: ['get', '/agent/search'], post: ['get', '/agent/post'],
  verify_start: ['post', '/agent/verify/start'], verify_confirm: ['post', '/agent/verify/confirm'],
  my_account: ['get', '/agent/my/account'], my_posts: ['get', '/agent/my/posts'], my_performance: ['get', '/agent/my/performance'],
  delete_post: ['post', '/agent/my/delete-post']
};
const doIt = [agentAuth, wrap(async (req, res) => {
  const a = Object.assign({}, req.query || {}, (req.body && typeof req.body === 'object') ? req.body : {});
  let name = String(a.action || '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');
  if (!ACTIONS[name]) {
    /* be forgiving: the AI may write a sentence, or leave action empty */
    const hit = Object.keys(ACTIONS).find((k) => name.indexOf(k) !== -1);
    const words = [['trend', 'trending'], ['popular', 'trending'], ['delete', 'delete_post'], ['remove', 'delete_post'], ['performance', 'my_performance'], ['engagement', 'my_performance'], ['account', 'my_account'], ['verify', 'verify_start'], ['code', 'verify_confirm'], ['knowledge', 'knowledge'], ['info', 'knowledge'], ['search', 'search_users'], ['starts', 'search_users'], ['profile', 'user'], ['post', 'post']];
    const w = words.find((x) => name.indexOf(x[0]) !== -1);
    if (hit) name = hit; else if (w) name = w[1];
    else if (!name) {
      if (a.confirm_token) name = 'delete_post';
      else if (a.session) name = 'my_account';
      else if (a.username && a.code) name = 'verify_confirm';
      else if (a.post_id) name = 'post';
      else if (a.q) name = 'knowledge';
      else if (a.username) name = 'user';
      else name = 'trending';
    }
  }
  const t = ACTIONS[name];
  if (!t) return res.json({ success: false, error: 'UNKNOWN_ACTION', message: 'Use one of: ' + Object.keys(ACTIONS).join(', '), received_keys: Object.keys(a), received_action: String(a.action == null ? '' : a.action).slice(0, 60), content_type: String(req.headers['content-type'] || ''), method: req.method });
  delete a.action;
  req.query = a; req.body = a;
  const chain = (table[t[0] + ' ' + t[1]] || []).slice(1);
  const soft = { status() { return soft; }, json: (b) => res.json(b), set: (...x) => res.set(...x) };
  for (const f of chain) { await f(req, soft); }
})];
router.get('/agent/do', ...doIt);
router.post('/agent/do', ...doIt);

/* ===================== admin side ===================== */
function admin(r, d) {
  const { adminAuth, wrap: w, audit } = d;
  const uuid = () => crypto.randomUUID();
  r.get('/hq/agent', adminAuth, w(async (req, res) => {
    await ensure();
    const knowledge = await rows('SELECT id, category, title, content, active, updated_at FROM agent_knowledge ORDER BY category, title');
    const verified = await rows("SELECT id, username, email, verified_label FROM users WHERE is_verified=1 ORDER BY username LIMIT 500");
    const t = nowIso();
    const restricted = await rows(`SELECT u.id, u.username, r.restrictions, r.expires_at FROM user_restrictions r JOIN users u ON u.id=r.user_id WHERE r.expires_at IS NULL OR r.expires_at > $1 ORDER BY r.restricted_at DESC LIMIT 300`, [t]);
    const blocked = await rows(`SELECT u.id, u.username, b.reason, b.expires_at FROM user_blocks b JOIN users u ON u.id=b.user_id WHERE b.expires_at IS NULL OR b.expires_at > $1 LIMIT 300`, [t]);
    const suspended = await rows(`SELECT u.id, u.username, b.reason, b.expires_at FROM user_suspensions b JOIN users u ON u.id=b.user_id WHERE b.expires_at IS NULL OR b.expires_at > $1 LIMIT 300`, [t]);
    res.json({ success: true, hasKey: !!(await getSet('key_hash')), keyMade: await getSet('key_made_at'), shareRestricted: (await getSet('share_restricted')) === '1', knowledge, verified, restricted, blocked, suspended });
  }));
  r.post('/hq/agent/key', adminAuth, w(async (req, res) => {
    await ensure();
    const key = 'cag_' + crypto.randomBytes(24).toString('hex');
    await putSet('key_hash', H(key)); await putSet('key_made_at', nowIso());
    await audit(req, 'AGENT_KEY_MADE', 'system', 'agent', null, 'AI agent');
    res.json({ success: true, key });
  }));
  r.post('/hq/agent/settings', adminAuth, w(async (req, res) => {
    await ensure();
    if (req.body && req.body.shareRestricted != null) await putSet('share_restricted', req.body.shareRestricted ? '1' : '0');
    res.json({ success: true });
  }));
  r.post('/hq/agent/knowledge', adminAuth, w(async (req, res) => {
    await ensure();
    const b = req.body || {}, title = s(b.title, 120), content = s(b.content, 4000);
    if (!title || !content) return res.status(400).json({ success: false, error: 'TITLE_AND_TEXT_REQUIRED' });
    if (b.id) await run('UPDATE agent_knowledge SET category=$1,title=$2,content=$3,active=$4,updated_at=CURRENT_TIMESTAMP WHERE id=$5', [s(b.category, 40) || 'general', title, content, b.active === false ? 0 : 1, s(b.id, 80)]);
    else await run('INSERT INTO agent_knowledge (id,category,title,content) VALUES ($1,$2,$3,$4)', [uuid(), s(b.category, 40) || 'general', title, content]);
    res.json({ success: true });
  }));
  r.delete('/hq/agent/knowledge/:id', adminAuth, w(async (req, res) => {
    await run('DELETE FROM agent_knowledge WHERE id=$1', [req.params.id]);
    res.json({ success: true });
  }));
}

/* a few starter notes, added once, so the agent knows the basics straight away */
(async () => {
  try {
    await new Promise((r) => setTimeout(r, 9000));
    await ensure();
    if (num((await one('SELECT COUNT(*) c FROM agent_knowledge') || {}).c) > 0) return;
    const seed = [
      ['about', 'What is Connecto', 'Connecto is a social app by Henry Global Tech. People post photos, videos and text, watch Reels, follow and become friends, chat, and post Stories that last 24 hours.'],
      ['account', 'How to delete your account', 'Settings > Delete Account. Enter your password and tick the box. Everything is wiped at once and cannot be undone.'],
      ['account', 'Verified badge', 'Verified accounts have a badge. Apply from Settings > Verification. The team reviews each request.'],
      ['safety', 'Restrictions and warnings', 'Accounts that break the rules can get warnings, restrictions, suspensions or blocks. Owners can see the reason in the app and can ask the assistant after proving it is them by email code.']
    ];
    for (const [c, t, x] of seed) await run('INSERT INTO agent_knowledge (id,category,title,content) VALUES ($1,$2,$3,$4)', [crypto.randomUUID(), c, t, x]);
  } catch (e) { /* optional */ }
})();

module.exports = { router, admin };
