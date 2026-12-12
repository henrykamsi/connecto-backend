/* [AI-PLUS] Friendly AI chat extras, pickers, contact cards, scheduled posts, Cora Drop, sound search.
 * Mounted BEFORE connectoai so it can answer first and otherwise hands over (next()).
 *   POST /ai/chat            (interceptor: greetings, pickers, message X, contact, scheduled, drops)
 *   POST /ai/confirm         (interceptor: remove_followers, unfollow_many, drop actions)
 *   POST /ai/pick            {kind, ids[]}  -> pending action to confirm
 *   POST /ai/contact/send    {to, title, message}
 *   GET  /scheduled-posts, DELETE /scheduled-posts/:id
 *   GET  /ai/drops, POST /ai/drops, DELETE /ai/drops/:slot, POST /ai/drops/publish
 *   GET  /sound-search?q=
 * Also: scheduler loop (hidden posts appear by themselves), follower notification for new posts. */
const express = require('express');
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const env = require('../config/env');
const { query, run } = require('../db');

const router = express.Router();
const s = (v, n) => (v == null ? '' : String(v).trim().slice(0, n || 300));
const iso = (t) => new Date(t == null ? Date.now() : t).toISOString();
const num = (x) => Number(x) || 0;
const HIDE = '9999-12-31 00:00:00';
async function rows(sql, p) { try { return (await query(sql, p || [])).rows || []; } catch (e) { return []; } }
async function one(sql, p) { return (await rows(sql, p))[0] || null; }
const snip = (t, n) => { t = String(t || '').replace(/\s+/g, ' ').trim(); return t.length > n ? t.slice(0, n - 1) + '…' : t; };

function auth(req, res, next) {
  const h = req.headers.authorization || '';
  if (!h.startsWith('Bearer ')) return res.status(401).json({ success: false, error: 'AUTH_REQUIRED' });
  try { req.userId = String(jwt.verify(h.slice(7), env.jwt.secret).sub); next(); }
  catch (_) { return res.status(401).json({ success: false, error: 'INVALID_SESSION' }); }
}
const wrap = (f) => (req, res, next) => f(req, res, next).catch((e) => { console.error('[AI-PLUS]', e.message); if (!res.headersSent) res.status(500).json({ success: false, error: 'SERVER_ERROR', message: e.message }); });

/* ---------------- tables ---------------- */
let ready = null;
function ensure() {
  if (!ready) ready = (async () => {
    await run('CREATE TABLE IF NOT EXISTS ai_cfg (key TEXT PRIMARY KEY, value TEXT)');
    await run('CREATE TABLE IF NOT EXISTS ai_actions (id TEXT PRIMARY KEY, user_id TEXT, type TEXT, params TEXT, created_at TEXT)');
    await run('CREATE TABLE IF NOT EXISTS ai_messages (id TEXT PRIMARY KEY, user_id TEXT, role TEXT, text TEXT, source TEXT, cost INTEGER DEFAULT 0, created_at TEXT)');
    await run('CREATE TABLE IF NOT EXISTS ai_cora_drops (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, slot TEXT NOT NULL, title TEXT, description TEXT, storage_key TEXT, media_type TEXT, status TEXT DEFAULT \'hidden\', post_id TEXT, story_id TEXT, created_at TEXT, UNIQUE(user_id, slot))');
    await run('CREATE TABLE IF NOT EXISTS ai_contact_sends (id TEXT PRIMARY KEY, user_id TEXT, email TEXT, to_email TEXT, title TEXT, message TEXT, emailed INTEGER DEFAULT 0, created_at TEXT)');
    try { await run("CREATE TRIGGER IF NOT EXISTS trg_sched_hide AFTER INSERT ON posts WHEN NEW.status='scheduled' BEGIN UPDATE posts SET deleted_at='" + HIDE + "' WHERE id=NEW.id; END"); }
    catch (e) { console.error('[AI-PLUS] trigger:', e.message); }
  })().catch((e) => { ready = null; throw e; });
  return ready;
}
ensure().catch(() => {});

async function cfgNum(k, d) { const r = await one('SELECT value FROM ai_cfg WHERE key=$1', [k]); return r ? num(r.value) : d; }
async function aiOn() { return (await cfgNum('enabled', 1)) && (await cfgNum('chat_enabled', 1)); }
async function perms(uid) {
  const r = (await one('SELECT p_account, p_suggest, p_posts, p_follow, p_full FROM ai_user WHERE user_id=$1', [uid])) || {};
  return { posts: !!(num(r.p_full) || num(r.p_posts)), follow: !!(num(r.p_full) || num(r.p_follow)) };
}
async function pend(uid, type, params) {
  const id = crypto.randomUUID();
  await run('INSERT INTO ai_actions (id,user_id,type,params,created_at) VALUES ($1,$2,$3,$4,$5)', [id, uid, type, JSON.stringify(params || {}), iso()]);
  return id;
}
async function signed(key) {
  if (!key) return null;
  if (String(key).indexOf('http') === 0) return key;
  try { return await require('../providers/b2').signedDownload(key, 3600); } catch (e) { return null; }
}
const noPermMsg = (what) => 'I would love to help with ' + what + '! I just need your OK first. Please switch that permission on in the AI settings (gear icon), then ask me again. 😊';
async function photoOf(mediaId) {
  if (!mediaId) return null;
  const m = await one('SELECT storage_key FROM media WHERE id=$1', [mediaId]);
  return m ? signed(m.storage_key) : null;
}
const person = async (u) => ({ id: u.id, username: u.username, name: s((u.first_name || '') + ' ' + (u.surname || ''), 60), photo_url: await photoOf(u.profile_photo_media_id) });

/* ---------------- notifications for posts ---------------- */
async function notifyPost(postId, authorId) {
  try {
    const { notify } = require('../services/notifications');
    const a = await one('SELECT first_name, username FROM users WHERE id=$1', [authorId]);
    if (!a) return;
    const ids = new Set();
    for (const r of await rows('SELECT follower_id id FROM follows WHERE following_id=$1 LIMIT 800', [authorId])) ids.add(String(r.id));
    for (const r of await rows('SELECT CASE WHEN user_a_id=$1 THEN user_b_id ELSE user_a_id END id FROM friendships WHERE user_a_id=$1 OR user_b_id=$1 LIMIT 800', [authorId])) ids.add(String(r.id));
    ids.delete(String(authorId));
    const name = a.first_name || a.username || 'Someone';
    for (const uid of ids) {
      try { await notify({ userId: uid, actorId: authorId, type: 'POST_PUBLISHED', title: name + ' dropped a post', body: 'Tap to watch it now', targetType: 'post', targetId: postId }); } catch (e) { /* next */ }
    }
  } catch (e) { console.error('[AI-PLUS] notifyPost', e.message); }
}
/* every normal new post tells followers + friends */
router.post('/posts', (req, res, next) => {
  const orig = res.json.bind(res);
  res.json = function (body) {
    try {
      const p = body && body.success && body.post;
      if (p && p.id && !req.body.scheduledTime && !p.deleted_at) setImmediate(() => notifyPost(p.id, String(p.author_id)));
    } catch (e) { /* ignore */ }
    return orig(body);
  };
  next();
});

/* ---------------- scheduler: hidden posts appear by themselves ---------------- */
let busy = false;
async function tick() {
  if (busy) return; busy = true;
  try {
    await ensure();
    const due = await rows("SELECT id, author_id FROM posts WHERE status='scheduled' AND (deleted_at IS NULL OR deleted_at='" + HIDE + "') AND scheduled_at IS NOT NULL AND datetime(scheduled_at) <= datetime('now') LIMIT 20");
    for (const p of due) {
      await run("UPDATE posts SET status='published', deleted_at=NULL, created_at=CURRENT_TIMESTAMP WHERE id=$1 AND status='scheduled'", [p.id]);
      console.log('[SCHEDULER] published', p.id);
      await notifyPost(p.id, String(p.author_id));
      try { await require('../services/notifications').notify({ userId: String(p.author_id), actorId: null, type: 'POST_PUBLISHED', title: 'Your scheduled post is live', body: 'It is now visible to everyone', targetType: 'post', targetId: p.id }); } catch (e) { /* ok */ }
    }
  } catch (e) { console.error('[SCHEDULER]', e.message); } finally { busy = false; }
}
const timer = setInterval(tick, 20000); if (timer.unref) timer.unref();
setTimeout(tick, 5000);

async function scheduledList(uid) {
  const list = await rows("SELECT id, text, scheduled_at FROM posts WHERE author_id=$1 AND status='scheduled' AND (deleted_at IS NULL OR deleted_at='" + HIDE + "') ORDER BY scheduled_at ASC LIMIT 50", [uid]);
  const out = [];
  for (const p of list) {
    const m = await one('SELECT storage_key, type FROM media WHERE post_id=$1 AND deleted_at IS NULL ORDER BY created_at ASC LIMIT 1', [p.id]);
    const mins = Math.max(0, Math.ceil((Date.parse(p.scheduled_at) - Date.now()) / 60000));
    out.push({ id: p.id, text: s(p.text, 300), scheduled_at: p.scheduled_at, minutes_left: mins, media_type: m ? m.type : null, media_url: m ? await signed(m.storage_key) : null });
  }
  return out;
}
const human = (m) => m < 60 ? m + ' minute' + (m === 1 ? '' : 's') : m < 1440 ? Math.floor(m / 60) + ' hour' + (m >= 120 ? 's' : '') + (m % 60 ? ' ' + (m % 60) + ' min' : '') : Math.floor(m / 1440) + ' day' + (m >= 2880 ? 's' : '') + ' ' + Math.floor((m % 1440) / 60) + ' hr';
router.get('/scheduled-posts', auth, wrap(async (req, res) => { await ensure(); res.json({ success: true, posts: await scheduledList(req.userId) }); }));
router.delete('/scheduled-posts/:id', auth, wrap(async (req, res) => {
  await run("UPDATE posts SET status='deleted', deleted_at=CURRENT_TIMESTAMP WHERE id=$1 AND author_id=$2 AND status='scheduled'", [req.params.id, req.userId]);
  res.json({ success: true });
}));

/* ---------------- people helpers ---------------- */
async function connections(uid) {
  return rows(`SELECT DISTINCT u.id, u.username, u.first_name, u.surname, u.profile_photo_media_id FROM users u WHERE COALESCE(u.account_status,'active')<>'deleted' AND u.deleted_at IS NULL AND u.id <> $1 AND (
      u.id IN (SELECT following_id FROM follows WHERE follower_id=$1) OR u.id IN (SELECT follower_id FROM follows WHERE following_id=$1)
      OR u.id IN (SELECT CASE WHEN user_a_id=$1 THEN user_b_id ELSE user_a_id END FROM friendships WHERE user_a_id=$1 OR user_b_id=$1))`, [uid]);
}
async function findNamed(uid, name) {
  const n = String(name || '').replace(/^@/, '').trim().toLowerCase(); if (!n) return [];
  let r = await rows("SELECT id, username, first_name, surname, profile_photo_media_id FROM users WHERE lower(username)=$1 AND deleted_at IS NULL AND id<>$2 LIMIT 1", [n, uid]);
  if (r.length) return r;
  if (n.includes('@')) return rows("SELECT id, username, first_name, surname, profile_photo_media_id FROM users WHERE lower(email)=$1 AND deleted_at IS NULL AND id<>$2 LIMIT 1", [n, uid]);
  const mine = (await connections(uid)).filter((u) => String(u.first_name || '').toLowerCase() === n || String(u.username || '').toLowerCase().startsWith(n));
  if (mine.length) return mine.slice(0, 6);
  return rows("SELECT id, username, first_name, surname, profile_photo_media_id FROM users WHERE lower(first_name)=$1 AND deleted_at IS NULL AND id<>$2 LIMIT 6", [n, uid]);
}
async function following(uid) { return rows('SELECT u.id, u.username, u.first_name, u.surname, u.profile_photo_media_id FROM follows f JOIN users u ON u.id=f.following_id WHERE f.follower_id=$1 AND u.deleted_at IS NULL ORDER BY f.rowid DESC LIMIT 200', [uid]); }
async function followers(uid) { return rows('SELECT u.id, u.username, u.first_name, u.surname, u.profile_photo_media_id FROM follows f JOIN users u ON u.id=f.follower_id WHERE f.following_id=$1 AND u.deleted_at IS NULL ORDER BY f.rowid DESC LIMIT 200', [uid]); }
async function peoplePicker(list) { const out = []; for (const u of list) out.push(await person(u)); return out; }

/* ---------------- contact emails from the knowledge base ---------------- */
async function contactEmails() {
  const kb = await rows('SELECT title, content FROM agent_knowledge WHERE active=1');
  const seen = new Set(), out = [];
  for (const k of kb) for (const m of String((k.title || '') + ' ' + (k.content || '')).match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g) || []) {
    const e = m.toLowerCase(); if (!seen.has(e)) { seen.add(e); out.push(e); }
  }
  return out.slice(0, 4);
}

/* ---------------- chat interceptor ---------------- */
const GREET = /^(?:hi+|hello+|hey+|hola|yo|good\s*(?:morning|afternoon|evening|day|night)|how are you|how are u|how'?s it going|what'?s up|sup|how do you do|are you there|thanks?|thank you)\b[\s\S]{0,40}$/i;
const looksCmd = /\b(delete|remove|unfollow|follower|following|message|schedule|contact|drop|log ?out|sign ?out)\b/i;
router.post('/ai/chat', auth, wrap(async (req, res, next) => {
  await ensure();
  const msg = s(req.body && req.body.message, 600); if (!msg) return next();
  if (!(await aiOn())) return next();
  const uid = req.userId, t = msg.toLowerCase().replace(/\s+/g, ' ').trim();
  const P = await perms(uid);
  const name = (await one('SELECT value FROM ai_cfg WHERE key=$1', ['name']) || {}).value || 'Cora';
  const save = async (a) => {
    await run('INSERT INTO ai_messages (id,user_id,role,text,created_at) VALUES ($1,$2,$3,$4,$5)', [crypto.randomUUID(), uid, 'user', msg, iso()]);
    await run('INSERT INTO ai_messages (id,user_id,role,text,source,cost,created_at) VALUES ($1,$2,$3,$4,$5,0,$6)', [crypto.randomUUID(), uid, 'ai', a.text, a.source || 'action', iso(Date.now() + 1)]);
    const b = await one('SELECT balance FROM ai_tokens WHERE user_id=$1', [uid]);
    res.json({ success: true, reply: a.text, source: a.source || 'action', cost: 0, buttons: a.buttons || [], action: a.action || null, picker: a.picker || null, cards: a.cards || null, focus: '', tokens: { remaining: b ? num(b.balance) : 0, total: await cfgNum('default_tokens', 100) } });
  };
  const first = !(await one("SELECT 1 x FROM ai_messages WHERE user_id=$1 AND created_at > $2 LIMIT 1", [uid, iso(Date.now() - 30 * 60e3)]));

  /* greetings and small talk */
  if (GREET.test(t) && !looksCmd.test(t)) {
    let text;
    if (/thank/.test(t)) text = "You're very welcome! 😊 I'm always happy to help. Anything else?";
    else if (/how are (you|u)|how do you do|how'?s it going/.test(t)) text = 'Hello, good day to you! 😊 I\'m doing great, thank you for asking. How are you? Tell me what you need and I\'ll gladly help.';
    else text = 'Hello, good day to you! 😊 I\'m ' + name + '. How can I help you today?';
    return save({ source: 'chat', text });
  }

  /* Cora Drop */
  const dm = t.match(/\b(?:cora|coral|corral|korra|kora|cara|koral)\s*[- ]?drops?\s*([a-e])\s*-?\s*1?\b/i) || t.match(/\bdrop\s*([a-e])1?\b/i);
  if (/\b(?:cora|coral|corral|korra|kora|koral)\s*drops?\b/i.test(t) || (dm && /\bdrop\b/.test(t))) {
    const slot = dm ? dm[1].toUpperCase() : null;
    const on = await cfgNum('cora_drop_enabled', 1);
    if (!on) return save({ source: 'action', text: 'Cora Drop is switched off right now. Please check again later. 😊' });
    const all = await rows('SELECT slot, title, media_type, status FROM ai_cora_drops WHERE user_id=$1 ORDER BY slot', [uid]);
    if (!slot) {
      if (!all.length) return save({ source: 'action', text: 'You have no Cora Drops yet. Open AI settings > Cora Drop, add a photo or video with a title and tap Drop.' });
      return save({ source: 'action', text: 'Your Cora Drops: ' + all.map((d) => d.slot + ' - ' + (d.title || 'untitled') + ' (' + (d.status === 'hidden' ? 'waiting' : 'live') + ')').join(', ') + '. Say for example "upload my Cora Drop ' + all[0].slot + ' now".' });
    }
    const d = all.find((x) => x.slot === slot);
    if (!d) return save({ source: 'action', text: 'I could not find Cora Drop ' + slot + '. Add it first in AI settings > Cora Drop.' });
    let mode = 'post';
    if (/\bdelete|remove|cancel\b/.test(t)) mode = 'delete';
    else if (/\bboth\b|\bstory and\b|\band story\b|post and story/.test(t)) mode = 'both';
    else if (/\bstory\b/.test(t)) mode = 'story';
    if (mode !== 'delete' && d.status !== 'hidden') return save({ source: 'action', text: 'Cora Drop ' + slot + ' is already live.' });
    const label = { post: 'Upload as a post', story: 'Post as a story only', both: 'Post as a post and a story', delete: 'Delete' }[mode];
    const id = await pend(uid, 'drop_' + mode, { slot });
    return save({ source: 'action', text: label + ' for Cora Drop ' + slot + ' ("' + (d.title || 'untitled') + '")?', action: { id, type: 'drop_' + mode, title: label + '?', message: 'Cora Drop ' + slot + ': ' + (d.title || 'untitled'), confirm_label: mode === 'delete' ? 'Delete' : 'Do it', needs_password: false, danger: mode === 'delete' } });
  }

  /* scheduled posts */
  if (/\b(schedul\w*)\b/.test(t) && /\b(list|show|my|see|view|when|how (long|many|much)|minutes|time left|left)\b/.test(t)) {
    const list = await scheduledList(uid);
    if (!list.length) return save({ source: 'live', text: 'You have no scheduled posts right now.' });
    const first1 = list[0];
    return save({ source: 'live', text: 'You have ' + list.length + ' scheduled post' + (list.length === 1 ? '' : 's') + '. The next one goes live in ' + human(first1.minutes_left) + '.', picker: { kind: 'scheduled', title: 'Scheduled posts', items: list, multi: false, confirm_label: 'Cancel post' } });
  }

  /* contact us */
  if (/\b(contact|email|e-mail|gmail|reach|support)\b/.test(t) && /\b(contact|your|you|us|admin|support|team|connecto|gmail)\b/.test(t) && !/\bmessage\b/.test(t)) {
    const emails = await contactEmails();
    if (emails.length) return save({ source: 'knowledge', text: 'Here is how to reach the Connecto team. Pick an address and write to us right here, or open Gmail.', cards: { kind: 'contact', emails } });
  }

  /* delete posts: open the picker */
  if (/\b(delete|remove)\b/.test(t) && /\bposts?\b/.test(t) && !/\b(all|everything|violation|violating)\b/.test(t) && !/\b(schedul)/.test(t)) {
    if (!P.posts) return save({ source: 'permission', text: noPermMsg('your posts') });
    const list = await rows(`SELECT p.id, p.text, p.created_at, (SELECT COUNT(*) FROM reactions r WHERE r.post_id=p.id) likes,
        (SELECT m.storage_key FROM media m WHERE m.post_id=p.id AND m.deleted_at IS NULL ORDER BY m.created_at ASC LIMIT 1) mk,
        (SELECT m.type FROM media m WHERE m.post_id=p.id AND m.deleted_at IS NULL ORDER BY m.created_at ASC LIMIT 1) mt
        FROM posts p WHERE p.author_id=$1 AND p.deleted_at IS NULL AND (p.status IS NULL OR p.status='published') ORDER BY p.created_at DESC LIMIT 60`, [uid]);
    if (!list.length) return save({ source: 'live', text: 'You have no posts to delete.' });
    const items = []; for (const p of list) items.push({ id: p.id, text: snip(p.text, 140), created_at: p.created_at, likes: num(p.likes), media_type: p.mt || null, media_url: await signed(p.mk) });
    return save({ source: 'action', text: 'Here are your posts. Tap the ones you want to delete (they get numbered), then tap Delete.', picker: { kind: 'posts', title: 'Your posts', items, multi: true, confirm_label: 'Delete' } });
  }

  /* unfollow */
  if (/\bunfollow\b/.test(t)) {
    if (!P.follow) return save({ source: 'permission', text: noPermMsg('following and unfollowing people') });
    const nm = (msg.match(/\bunfollow\s+(?:the\s+(?:user|person)\s+)?(@?[A-Za-z0-9_.@-]+)/i) || [])[1];
    const skip = new Set(['him', 'her', 'them', 'someone', 'somebody', 'people', 'a', 'this', 'user', 'person', 'please', 'for', 'some', 'my', 'users', 'anyone']);
    const list = await following(uid);
    if (nm && !skip.has(nm.toLowerCase())) {
      const n = nm.replace(/^@/, '').toLowerCase();
      const hit = list.filter((u) => String(u.username).toLowerCase() === n || String(u.first_name || '').toLowerCase() === n);
      if (hit.length === 1) {
        const id = await pend(uid, 'unfollow_many', { ids: [hit[0].id], names: [hit[0].username] });
        return save({ source: 'action', text: 'Unfollow @' + hit[0].username + '?', action: { id, type: 'unfollow_many', title: 'Unfollow?', message: 'You will stop following @' + hit[0].username + '.', confirm_label: 'Unfollow', needs_password: false, danger: false } });
      }
      if (hit.length > 1) return save({ source: 'action', text: 'I found more than one match. Tap the person you want to unfollow.', picker: { kind: 'unfollow', title: 'Who do you want to unfollow?', items: await peoplePicker(hit), multi: true, confirm_label: 'Unfollow' } });
      if (!list.length) return save({ source: 'live', text: 'You are not following anyone yet.' });
      return save({ source: 'action', text: 'I could not find @' + n + ' in the people you follow. Here is your list. Tap who you want to unfollow.', picker: { kind: 'unfollow', title: 'People you follow', items: await peoplePicker(list), multi: true, confirm_label: 'Unfollow' } });
    }
    if (!list.length) return save({ source: 'live', text: 'You are not following anyone yet.' });
    return save({ source: 'action', text: 'Here are the people you follow. Tap who you want to unfollow.', picker: { kind: 'unfollow', title: 'People you follow', items: await peoplePicker(list), multi: true, confirm_label: 'Unfollow' } });
  }

  /* followers: list or remove */
  if (/\bfollowers?\b/.test(t) && /\b(list|show|see|who|my|remove|delete|kick|block out|get rid)\b/.test(t) && !/\b(how many|count|number of|increase|gain|get more)\b/.test(t)) {
    if (!P.follow) return save({ source: 'permission', text: noPermMsg('your followers') });
    const direct = (msg.match(/\b(?:remove|delete|kick)\s+(?:my\s+)?(?:follower\s+)?(@?[A-Za-z0-9_.+-]+(?:@[A-Za-z0-9.-]+\.[A-Za-z]{2,})?)\s*(?:from my followers|as (?:a )?follower)?\s*$/i) || [])[1];
    const list = await followers(uid);
    if (direct && !/^(my|a|the|follower|followers|some|one|him|her|them)$/i.test(direct)) {
      const n = direct.replace(/^@(?=[^@]*$)/, '').toLowerCase();
      const hit = list.filter((u) => String(u.username).toLowerCase() === n || String(u.first_name || '').toLowerCase() === n);
      let byMail = [];
      if (n.includes('@')) { const u = await one('SELECT id FROM users WHERE lower(email)=$1', [n]); if (u) byMail = list.filter((x) => String(x.id) === String(u.id)); }
      const found = hit.length ? hit : byMail;
      if (found.length === 1) {
        const id = await pend(uid, 'remove_followers', { ids: [found[0].id], names: [found[0].username] });
        return save({ source: 'action', text: 'Remove @' + found[0].username + ' from your followers?', action: { id, type: 'remove_followers', title: 'Remove follower?', message: '@' + found[0].username + ' will no longer follow you.', confirm_label: 'Remove', needs_password: false, danger: true } });
      }
      if (found.length > 1) return save({ source: 'action', text: 'More than one person matches. Tap the one you mean.', picker: { kind: 'followers', title: 'Your followers', items: await peoplePicker(found), multi: true, confirm_label: 'Remove' } });
      return save({ source: 'action', text: 'I could not find "' + direct + '" among your followers. Pick from the list.', picker: { kind: 'followers', title: 'Your followers', items: await peoplePicker(list), multi: true, confirm_label: 'Remove' } });
    }
    if (!list.length) return save({ source: 'live', text: 'You have no followers yet.' });
    return save({ source: 'action', text: 'You have ' + list.length + ' follower' + (list.length === 1 ? '' : 's') + '. Tap anyone to select them, then tap Remove if you want to remove them.', picker: { kind: 'followers', title: 'Your followers', items: await peoplePicker(list), multi: true, confirm_label: 'Remove' } });
  }

  /* message someone */
  const mm = msg.match(/\b(?:message|dm|text|whatsapp|send (?:a |him |her |them )?(?:message|text|dm)(?: to)?|tell|write to|chat with)\s+@?([A-Za-z0-9_.]{2,30})\b([\s\S]*)$/i);
  if (mm && !/^(me|him|her|them|my|us|everyone|the|a|to|that|about)$/i.test(mm[1])) {
    if (!P.follow) return save({ source: 'permission', text: noPermMsg('sending messages for you') });
    let body = mm[2].replace(/^[\s,.:;-]*(?:for me|please|pls)?[\s,.:;-]*/i, '').replace(/^(?:and\s+)?(?:please\s+)?(?:tell|say|saying|says|to say|write|that)\s*(?:him|her|them)?\s*(?:that)?\s*[:,-]?\s*/i, '').replace(/^that\s+/i, '').replace(/^[\s:,-]+/, '');
    body = s(body, 500);
    const who = await findNamed(uid, mm[1]);
    const given = /^@/.test((msg.match(/@[A-Za-z0-9_.]+/) || [''])[0]);
    if (!who.length) return save({ source: 'action', text: 'I could not find anyone called "' + mm[1] + '". Please type their username (with or without @).' });
    if (who.length > 1 && !given) {
      const items = await peoplePicker(who);
      items.forEach((i) => { i.send = 'message @' + i.username + ' ' + body; });
      return save({ source: 'action', text: 'I found ' + who.length + ' people called ' + mm[1] + '. Please type their username (with or without @), or tap one.', picker: { kind: 'people', title: 'Which ' + mm[1] + '?', items, multi: false, confirm_label: 'Choose' } });
    }
    const w = who[0];
    if (!body) return save({ source: 'action', text: 'What should I tell @' + w.username + '? For example: message ' + w.username + ' I am not okay today.' });
    let conv = await one('SELECT a.conversation_id id FROM conversation_members a JOIN conversation_members b ON a.conversation_id=b.conversation_id WHERE a.user_id=$1 AND b.user_id=$2 AND (SELECT COUNT(*) FROM conversation_members x WHERE x.conversation_id=a.conversation_id)=2 LIMIT 1', [uid, w.id]);
    if (!conv) {
      const cid = crypto.randomUUID();
      try {
        await run("INSERT INTO conversations (id, type, created_by) VALUES ($1,'direct',$2)", [cid, uid]);
        await run('INSERT INTO conversation_members (id, conversation_id, user_id) VALUES ($1,$2,$3),($4,$2,$5)', [crypto.randomUUID(), cid, uid, crypto.randomUUID(), w.id]);
        conv = { id: cid };
      } catch (e) { return save({ source: 'action', text: 'I could not open a chat with @' + w.username + ' just now. Please try again.' }); }
    }
    const id = await pend(uid, 'send_message', { conv: conv.id, to: w.id, username: w.username, body });
    return save({ source: 'action', text: 'Send this message to @' + w.username + '?', action: { id, type: 'send_message', title: 'Send message?', message: 'To @' + w.username + ':\n"' + body + '"', confirm_label: 'Send', needs_password: false, danger: false } });
  }

  /* everything else: first message gets a friendly hello and no-permission texts get softer */
  const orig = res.json.bind(res);
  res.json = function (b) {
    try {
      if (b && b.success && typeof b.reply === 'string') {
        if (b.source === 'permission') b.reply = 'I would love to help with that! 😊 ' + b.reply.replace(/^I don't have permission to ([^.]*)\.?\s*/i, 'It just needs a quick OK from you first. ');
        if (first && !/^hello/i.test(b.reply)) b.reply = 'Hello, good day to you! 😊\n' + b.reply;
      }
    } catch (e) { /* ignore */ }
    return orig(b);
  };
  next();
}));

/* ---------------- pick -> pending action ---------------- */
router.post('/ai/pick', auth, wrap(async (req, res) => {
  await ensure();
  const uid = req.userId, b = req.body || {}, kind = s(b.kind, 20);
  const ids = (Array.isArray(b.ids) ? b.ids : []).map((x) => s(x, 80)).filter(Boolean).slice(0, 100);
  if (!ids.length) return res.json({ success: false, message: 'Please select at least one.' });
  const P = await perms(uid);
  if (kind === 'posts') {
    if (!P.posts) return res.json({ success: false, message: noPermMsg('your posts') });
    const id = await pend(uid, 'delete_posts', { ids });
    return res.json({ success: true, action: { id, type: 'delete_posts', title: 'Delete ' + ids.length + ' post' + (ids.length === 1 ? '' : 's') + '?', message: 'This cannot be undone.', confirm_label: 'Delete', needs_password: false, danger: true } });
  }
  if (kind === 'scheduled') {
    const id = await pend(uid, 'cancel_scheduled', { ids });
    return res.json({ success: true, action: { id, type: 'cancel_scheduled', title: 'Cancel scheduled post?', message: 'It will not be posted.', confirm_label: 'Cancel post', needs_password: false, danger: true } });
  }
  if (kind === 'followers' || kind === 'unfollow') {
    if (!P.follow) return res.json({ success: false, message: noPermMsg('followers and following') });
    const type = kind === 'followers' ? 'remove_followers' : 'unfollow_many';
    const names = []; for (const i of ids) { const u = await one('SELECT username FROM users WHERE id=$1', [i]); if (u) names.push(u.username); }
    const id = await pend(uid, type, { ids, names });
    const t = kind === 'followers' ? 'Remove ' + ids.length + ' follower' + (ids.length === 1 ? '' : 's') + '?' : 'Unfollow ' + ids.length + ' ' + (ids.length === 1 ? 'person' : 'people') + '?';
    return res.json({ success: true, action: { id, type, title: t, message: names.map((n) => '@' + n).join(', '), confirm_label: kind === 'followers' ? 'Remove' : 'Unfollow', needs_password: false, danger: kind === 'followers' } });
  }
  res.json({ success: false, message: 'Unknown selection.' });
}));

/* ---------------- confirm interceptor ---------------- */
router.post('/ai/confirm', auth, wrap(async (req, res, next) => {
  await ensure();
  const uid = req.userId, b = req.body || {};
  const act = await one('SELECT id, type, params, created_at FROM ai_actions WHERE id=$1 AND user_id=$2', [s(b.action_id, 80), uid]);
  if (!act || !/^(remove_followers|unfollow_many|cancel_scheduled|drop_(post|story|both|delete))$/.test(act.type)) return next();
  const done = async (text) => { await run('INSERT INTO ai_messages (id,user_id,role,text,source,cost,created_at) VALUES ($1,$2,$3,$4,$5,0,$6)', [crypto.randomUUID(), uid, 'ai', text, 'action', iso()]); res.json({ success: true, message: text }); };
  await run('DELETE FROM ai_actions WHERE id=$1', [act.id]);
  if (b.decision === 'no' || b.confirm === false) return done('Okay, cancelled.');
  if (Date.parse(act.created_at) < Date.now() - 30 * 60e3) return res.json({ success: false, error: 'EXPIRED', message: 'That request has expired. Please ask me again.' });
  let p = {}; try { p = JSON.parse(act.params || '{}'); } catch (e) { p = {}; }
  const P = await perms(uid);
  if (act.type === 'remove_followers') {
    if (!P.follow) return res.json({ success: false, error: 'NO_PERMISSION', message: noPermMsg('followers') });
    for (const i of (p.ids || [])) await run('DELETE FROM follows WHERE follower_id=$1 AND following_id=$2', [i, uid]);
    return done('Done. I removed ' + (p.ids || []).length + ' follower' + ((p.ids || []).length === 1 ? '' : 's') + '.');
  }
  if (act.type === 'unfollow_many') {
    if (!P.follow) return res.json({ success: false, error: 'NO_PERMISSION', message: noPermMsg('following') });
    for (const i of (p.ids || [])) await run('DELETE FROM follows WHERE follower_id=$1 AND following_id=$2', [uid, i]);
    return done('Done. You unfollowed ' + (p.names || []).map((n) => '@' + n).join(', ') + '.');
  }
  if (act.type === 'cancel_scheduled') {
    for (const i of (p.ids || [])) await run("UPDATE posts SET status='deleted', deleted_at=CURRENT_TIMESTAMP WHERE id=$1 AND author_id=$2 AND status='scheduled'", [i, uid]);
    return done('Done. The scheduled post was cancelled.');
  }
  const mode = act.type.slice(5);
  const r = await publishDrop(uid, p.slot, mode);
  return r.ok ? done(r.text) : res.json({ success: false, message: r.text });
}));

/* ---------------- Cora Drop ---------------- */
const SLOTS = ['A', 'B', 'C', 'D', 'E'];
async function dropSwitches() {
  return { enabled: !!(await cfgNum('cora_drop_enabled', 1)), image: !!(await cfgNum('cora_drop_image_enabled', 1)), video: !!(await cfgNum('cora_drop_video_enabled', 1)) };
}
async function publishDrop(uid, slot, mode) {
  const sw = await dropSwitches();
  if (!sw.enabled) return { ok: false, text: 'Cora Drop is switched off right now.' };
  const d = await one('SELECT * FROM ai_cora_drops WHERE user_id=$1 AND slot=$2', [uid, slot]);
  if (!d) return { ok: false, text: 'I could not find Cora Drop ' + slot + '.' };
  if (mode === 'delete') { await run('DELETE FROM ai_cora_drops WHERE id=$1', [d.id]); return { ok: true, text: 'Cora Drop ' + slot + ' was deleted.' }; }
  if (d.status !== 'hidden') return { ok: false, text: 'Cora Drop ' + slot + ' is already live.' };
  if (d.media_type === 'video' ? !sw.video : !sw.image) return { ok: false, text: (d.media_type === 'video' ? 'Video' : 'Image') + ' drops are switched off right now.' };
  let postId = null, storyId = null;
  const text = [d.title, d.description].filter(Boolean).join('\n');
  if (mode === 'post' || mode === 'both') {
    postId = crypto.randomUUID();
    await run("INSERT INTO posts(id,author_id,text,audience,comments_enabled,share_enabled,privacy,status) VALUES($1,$2,$3,'public',1,1,'public','published')", [postId, uid, text || null]);
    await run("INSERT INTO media (id, owner_id, post_id, type, mime_type, storage_key, processing_status, visibility) VALUES ($1,$2,$3,$4,$5,$6,'ready','public')",
      [crypto.randomUUID(), uid, postId, d.media_type, d.media_type === 'video' ? 'video/mp4' : 'image/jpeg', d.storage_key]);
    setImmediate(() => notifyPost(postId, uid));
  }
  if (mode === 'story' || mode === 'both') {
    storyId = crypto.randomUUID();
    try { require('./stories'); } catch (e) { /* tables made lazily there */ }
    await run("INSERT INTO stories (id, user_id, media_url, media_type, storage_key, caption, expires_at) VALUES ($1,$2,$3,$4,$3,$5, datetime('now','+24 hours'))", [storyId, uid, d.storage_key, d.media_type, s(d.title, 300) || null]);
  }
  await run("UPDATE ai_cora_drops SET status='live', post_id=$1, story_id=$2 WHERE id=$3", [postId, storyId, d.id]);
  return { ok: true, text: 'Cora Drop ' + slot + ' is live ' + (mode === 'both' ? 'as a post and a story' : mode === 'story' ? 'as a story' : 'as a post') + '! 🎉' };
}
router.get('/ai/drops', auth, wrap(async (req, res) => {
  await ensure();
  const sw = await dropSwitches();
  const list = await rows('SELECT slot, title, description, storage_key, media_type, status, post_id, story_id, created_at FROM ai_cora_drops WHERE user_id=$1 ORDER BY slot', [req.userId]);
  const drops = []; for (const d of list) drops.push({ slot: d.slot, title: d.title, description: d.description, media_type: d.media_type, status: d.status, post_id: d.post_id, story_id: d.story_id, media_url: await signed(d.storage_key) });
  res.json({ success: true, enabled: sw.enabled, image_enabled: sw.image, video_enabled: sw.video, slots: SLOTS, drops });
}));
/* body: {slot, title, description, storage_key, media_type}  (file already uploaded with the normal /media/upload-url link) */
router.post('/ai/drops', auth, wrap(async (req, res) => {
  await ensure();
  const sw = await dropSwitches(); const b = req.body || {};
  if (!sw.enabled) return res.json({ success: false, error: 'OFF', message: 'Cora Drop is switched off right now.' });
  const slot = s(b.slot, 2).toUpperCase(); if (!SLOTS.includes(slot)) return res.json({ success: false, message: 'Choose a slot from A to E.' });
  const type = String(b.media_type || '').toLowerCase().startsWith('video') ? 'video' : 'image';
  if (type === 'video' ? !sw.video : !sw.image) return res.json({ success: false, error: 'OFF', message: (type === 'video' ? 'Video' : 'Image') + ' drops are switched off right now.' });
  let key = s(b.storage_key || b.key, 400), mtype = type;
  if (b.media_id) {
    const mid = s(b.media_id, 80);
    const m = await one('SELECT owner_id, type, storage_key FROM media WHERE id=$1', [mid]);
    if (!m || String(m.owner_id) !== req.userId) return res.json({ success: false, message: 'Upload the file first.' });
    key = m.storage_key; mtype = String(m.type || '').toLowerCase().startsWith('video') ? 'video' : 'image';
    if (mtype === 'video' ? !sw.video : !sw.image) return res.json({ success: false, error: 'OFF', message: (mtype === 'video' ? 'Video' : 'Image') + ' drops are switched off right now.' });
    await run("UPDATE media SET processing_status='held' WHERE id=$1", [mid]);
  }
  if (!key || !key.startsWith('users/' + req.userId + '/')) return res.json({ success: false, message: 'Upload the file first.' });
  const title = s(b.title, 100), description = s(b.description, 1000);
  if (!title) return res.json({ success: false, message: 'Please add a title.' });
  const ex = await one('SELECT status FROM ai_cora_drops WHERE user_id=$1 AND slot=$2', [req.userId, slot]);
  if (ex && ex.status !== 'hidden') return res.json({ success: false, message: 'Slot ' + slot + ' is already live. Delete it first.' });
  await run("INSERT INTO ai_cora_drops (id,user_id,slot,title,description,storage_key,media_type,status,created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,'hidden',$8) ON CONFLICT(user_id,slot) DO UPDATE SET title=excluded.title, description=excluded.description, storage_key=excluded.storage_key, media_type=excluded.media_type, status='hidden', post_id=NULL, story_id=NULL, created_at=excluded.created_at",
    [crypto.randomUUID(), req.userId, slot, title, description, key, mtype, iso()]);
  res.json({ success: true, message: 'Cora Drop ' + slot + ' is saved and hidden. Tell me "upload my Cora Drop ' + slot + ' now" when you are ready.' });
}));
router.post('/ai/drops/delete', auth, wrap(async (req, res) => { const r = await publishDrop(req.userId, s(req.body && req.body.slot, 2).toUpperCase(), 'delete'); res.json({ success: r.ok, message: r.text }); }));
router.delete('/ai/drops/:slot', auth, wrap(async (req, res) => { const r = await publishDrop(req.userId, s(req.params.slot, 2).toUpperCase(), 'delete'); res.json({ success: r.ok, message: r.text }); }));
router.post('/ai/drops/publish', auth, wrap(async (req, res) => {
  const mode = ['post', 'story', 'both'].includes(req.body && req.body.mode) ? req.body.mode : 'post';
  const r = await publishDrop(req.userId, s(req.body && req.body.slot, 2).toUpperCase(), mode); res.json({ success: r.ok, message: r.text });
}));

/* ---------------- contact from inside the app ---------------- */
const lim = new Map();
router.post('/ai/contact/send', auth, wrap(async (req, res) => {
  await ensure();
  const b = req.body || {}, to = s(b.to, 160).toLowerCase(), title = s(b.title, 100), message = s(b.message, 2000);
  const allowed = await contactEmails();
  if (!allowed.includes(to)) return res.json({ success: false, message: 'Please choose one of the Connecto addresses.' });
  if (title.length < 3) return res.json({ success: false, message: 'Please add a short title.' });
  if (message.length < 10) return res.json({ success: false, message: 'Please write a little more.' });
  const arr = (lim.get(req.userId) || []).filter((x) => Date.now() - x < 3600e3);
  if (arr.length >= 5) return res.json({ success: false, message: 'You have sent several messages already. Please wait a little.' });
  arr.push(Date.now()); lim.set(req.userId, arr);
  const u = await one('SELECT email, username FROM users WHERE id=$1', [req.userId]);
  let emailed = 0;
  if (typeof global.__sendBrevoEmail === 'function') {
    const esc = (x) => String(x).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
    try {
      const r = await global.__sendBrevoEmail(to, '[Connecto app] ' + title, '<div style="font-family:Arial,sans-serif;font-size:15px"><p><b>Message from @' + esc(u ? u.username : '?') + '</b> (' + esc(u ? u.email : '') + ')</p><p><b>' + esc(title) + '</b></p><p style="white-space:pre-wrap">' + esc(message) + '</p><p style="color:#666;font-size:12px">Reply to ' + esc(u ? u.email : '') + '</p></div>');
      emailed = r && r.ok !== false ? 1 : 0;
    } catch (e) { emailed = 0; }
  }
  await run('INSERT INTO ai_contact_sends (id,user_id,email,to_email,title,message,emailed,created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)', [crypto.randomUUID(), req.userId, u ? u.email : '', to, title, message, emailed, iso()]);
  try { await run('INSERT INTO contact_msgs (id,user_id,email,title,message,ip,created_at) VALUES ($1,$2,$3,$4,$5,$6,$7)', [crypto.randomUUID(), req.userId, u ? u.email : '', title, message, 'app', iso()]); } catch (e) { /* dashboard table optional */ }
  res.json({ success: true, emailed: !!emailed, message: 'Message sent. We will reply to ' + (u ? u.email : 'your email') + '.' });
}));

/* ---------------- sound search: by username or by video title ---------------- */
router.get('/sound-search', auth, wrap(async (req, res) => {
  const q = s(req.query.q, 60).replace(/^@/, '').toLowerCase(); if (q.length < 2) return res.json({ success: true, sounds: [] });
  const like = '%' + q.replace(/[%_]/g, '') + '%';
  const out = [], seen = new Set();
  const add = (o) => { if (!seen.has(o.id)) { seen.add(o.id); out.push(o); } };
  /* videos of matching users + videos whose text matches */
  const vids = await rows(`SELECT p.id, p.text, u.username, u.first_name, u.profile_photo_media_id FROM posts p JOIN users u ON u.id=p.author_id
      WHERE p.deleted_at IS NULL AND (p.status IS NULL OR p.status='published') AND COALESCE(p.audience,'public') IN ('public','everyone')
        AND EXISTS (SELECT 1 FROM media m WHERE m.post_id=p.id AND m.type='video' AND m.deleted_at IS NULL)
        AND (lower(u.username) LIKE $1 OR lower(u.first_name) LIKE $1 OR lower(COALESCE(p.text,'')) LIKE $1)
      ORDER BY p.created_at DESC LIMIT 25`, [like]);
  for (const v of vids) add({ id: 'orig_' + v.id, title: snip(v.text, 50) || 'Original sound', artist: v.username, is_original: true, source_post_id: v.id, cover_url: await photoOf(v.profile_photo_media_id), audio_path: '/api/v1/soundhub/audio/orig_' + v.id });
  const lib = await rows('SELECT * FROM sounds ORDER BY rowid DESC LIMIT 400');
  for (const x of lib) {
    const ttl = String(x.title || x.name || ''), art = String(x.artist_name || '');
    if (ttl.toLowerCase().includes(q) || art.toLowerCase().includes(q)) add({ id: String(x.id), title: ttl || 'Untitled', artist: art || 'Library', is_original: false, cover_url: null, audio_path: '/api/v1/soundhub/audio/' + x.id });
    if (out.length >= 40) break;
  }
  res.json({ success: true, sounds: out.slice(0, 40) });
}));

module.exports = { router, tick };
