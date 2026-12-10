/* [AI-KEYS] Stores several Gemini API keys (encrypted), tests them, and rotates between them.
 * Other server code can call:  global.__aiGenerate(prompt, { system, maxTokens })  ->  { ok, text } | { ok:false, error } */
const crypto = require('crypto');
const { query, run } = require('../db');

const s = (v, n) => (v == null ? '' : String(v).trim().slice(0, n || 300));
const num = (x) => Number(x) || 0;
async function rows(sql, p) { try { return (await query(sql, p || [])).rows || []; } catch (e) { return []; } }
async function one(sql, p) { return (await rows(sql, p))[0] || null; }

function secret() {
  try { return require('../config/env').jwt.secret; } catch (e) { return process.env.JWT_SECRET || 'connecto-dev-secret'; }
}
const K = () => crypto.createHash('sha256').update('aikeys:' + secret()).digest();
function enc(t) { const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', K(), iv); const b = Buffer.concat([c.update(t, 'utf8'), c.final()]); return [iv.toString('base64'), c.getAuthTag().toString('base64'), b.toString('base64')].join('.'); }
function dec(x) { const [iv, tag, b] = String(x).split('.'); const d = crypto.createDecipheriv('aes-256-gcm', K(), Buffer.from(iv, 'base64')); d.setAuthTag(Buffer.from(tag, 'base64')); return Buffer.concat([d.update(Buffer.from(b, 'base64')), d.final()]).toString('utf8'); }

const DEFAULT_MODEL = 'gemini-2.5-flash';
let ready = null;
function ensure() {
  if (!ready) ready = (async () => {
    await run(`CREATE TABLE IF NOT EXISTS ai_keys (id TEXT PRIMARY KEY, label TEXT, provider TEXT DEFAULT 'gemini', key_enc TEXT, key_tail TEXT,
      active INTEGER DEFAULT 1, status TEXT DEFAULT 'untested', last_message TEXT, last_checked TEXT, cooldown_until TEXT, uses INTEGER DEFAULT 0,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP)`);
    await run('CREATE TABLE IF NOT EXISTS ai_settings (key TEXT PRIMARY KEY, value TEXT)');
  })().catch((e) => { ready = null; throw e; });
  return ready;
}
const getModel = async () => { const r = await one("SELECT value FROM ai_settings WHERE key='model'"); return (r && r.value) || DEFAULT_MODEL; };

/* one call to Gemini; returns a plain verdict */
async function callGemini(key, model, prompt, opts) {
  opts = opts || {};
  const url = 'https://generativelanguage.googleapis.com/v1beta/models/' + encodeURIComponent(model) + ':generateContent';
  const body = { contents: [{ role: 'user', parts: [{ text: prompt }] }], generationConfig: { maxOutputTokens: opts.maxTokens || 20, temperature: opts.temperature == null ? 0.3 : opts.temperature } };
  if (opts.system) body.systemInstruction = { parts: [{ text: opts.system }] };
  if (opts.search) body.tools = [{ google_search: {} }];
  let r, j = null, raw = '';
  try {
    r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', 'x-goog-api-key': key }, body: JSON.stringify(body), signal: AbortSignal.timeout(25000) });
    raw = await r.text(); try { j = JSON.parse(raw); } catch (e) { j = null; }
  } catch (e) { return { status: 'error', http: 0, message: 'Could not reach Google: ' + (e.message || e) }; }
  const em = (j && j.error && j.error.message) || raw.slice(0, 200);
  if (r.ok) {
    const text = (((j.candidates || [])[0] || {}).content || {}).parts;
    return { status: 'active', http: r.status, message: 'Key works.', text: Array.isArray(text) ? text.map((p) => p.text || '').join('') : '' };
  }
  const code = j && j.error && j.error.status;
  if (r.status === 429 || code === 'RESOURCE_EXHAUSTED') {
    const perDay = /per ?day|daily/i.test(em);
    return { status: 'limit', http: r.status, message: 'Limit reached' + (perDay ? ' for today (it resets daily)' : ' for now (try again in a minute)') + '. The key itself is valid.', perDay };
  }
  if (r.status === 400 && /API key not valid|API_KEY_INVALID/i.test(raw)) return { status: 'invalid', http: r.status, message: 'Not valid: Google does not accept this key.' };
  if (r.status === 401 || r.status === 403) return { status: 'invalid', http: r.status, message: 'Not valid or not allowed: ' + em.slice(0, 160) };
  if (r.status === 404) return { status: 'model', http: r.status, message: 'The model "' + model + '" was not found. Change the model name.' };
  return { status: 'error', http: r.status, message: em.slice(0, 200) || 'Unexpected answer.' };
}

async function listModels(key) {
  try {
    const r = await fetch('https://generativelanguage.googleapis.com/v1beta/models?pageSize=200', { headers: { 'x-goog-api-key': key }, signal: AbortSignal.timeout(20000) });
    const j = await r.json();
    if (!r.ok) return { ok: false, error: (j && j.error && j.error.message) || ('HTTP ' + r.status) };
    const out = (j.models || []).filter((m) => (m.supportedGenerationMethods || []).includes('generateContent'))
      .map((m) => ({ name: String(m.name || '').replace(/^models\//, ''), label: m.displayName || '' }))
      .filter((m) => m.name && !/embed|imagen|tts|audio|live|image|aqa|robotics|computer-use|veo/i.test(m.name));
    const rank = (n) => (/flash-lite/.test(n) ? 0 : /flash/.test(n) ? 1 : /pro/.test(n) ? 3 : 2) + (/preview|exp|thinking/.test(n) ? 10 : 0);
    out.sort((a, b) => rank(a.name) - rank(b.name) || a.name.localeCompare(b.name));
    return { ok: true, models: out };
  } catch (e) { return { ok: false, error: e.message || String(e) }; }
}
async function firstKey() {
  for (const k of await rows("SELECT key_enc FROM ai_keys WHERE active=1 AND status<>'invalid' ORDER BY created_at ASC")) { try { return dec(k.key_enc); } catch (e) { /* next */ } }
  return null;
}
async function autoModel(key) {
  const l = await listModels(key);
  if (!l.ok || !l.models.length) return null;
  const m = l.models[0].name;
  await run('INSERT INTO ai_settings (key,value) VALUES ($1,$2) ON CONFLICT(key) DO UPDATE SET value=excluded.value', ['model', m]);
  return m;
}

async function saveVerdict(id, v) {
  const nextMidnightPT = () => { const d = new Date(); d.setUTCHours(8, 0, 0, 0); if (d <= new Date()) d.setUTCDate(d.getUTCDate() + 1); return d.toISOString(); };
  let cd = null;
  if (v.status === 'limit') cd = v.perDay ? nextMidnightPT() : new Date(Date.now() + 90e3).toISOString();
  await run('UPDATE ai_keys SET status=$1,last_message=$2,last_checked=$3,cooldown_until=$4 WHERE id=$5', [v.status, s(v.message, 300), new Date().toISOString(), cd, id]);
}

async function generate(prompt, opts) {
  await ensure();
  const model = (opts && opts.model) || await getModel();
  const list = await rows("SELECT id, key_enc FROM ai_keys WHERE active=1 AND status<>'invalid' ORDER BY uses ASC, created_at ASC");
  const now = Date.now(); let lastErr = 'No AI key is set up.';
  for (const k of list) {
    const cd = await one('SELECT cooldown_until FROM ai_keys WHERE id=$1', [k.id]);
    if (cd && cd.cooldown_until && Date.parse(cd.cooldown_until) > now) { lastErr = 'All keys are at their limit right now.'; continue; }
    let key; try { key = dec(k.key_enc); } catch (e) { continue; }
    let v = await callGemini(key, model, prompt, Object.assign({ maxTokens: 800 }, opts || {}));
    if (v.status === 'model') { const m2 = await autoModel(key); if (m2) v = await callGemini(key, m2, prompt, Object.assign({ maxTokens: 800 }, opts || {})); }
    await run('UPDATE ai_keys SET uses=uses+1 WHERE id=$1', [k.id]);
    if (v.status === 'active') { if (v.text) await run("UPDATE ai_keys SET status='active', cooldown_until=NULL WHERE id=$1", [k.id]); return { ok: true, text: v.text, keyId: k.id }; }
    await saveVerdict(k.id, v); lastErr = v.message;       // try the next key
  }
  return { ok: false, error: lastErr };
}
global.__aiGenerate = generate;

function admin(r, d) {
  const { adminAuth, wrap: w, audit } = d;
  const uuid = () => crypto.randomUUID();
  const mask = (t) => (t ? '••••' + t : '');
  const pub = (k) => ({ id: k.id, label: k.label, tail: mask(k.key_tail), active: !!num(k.active), status: k.status, message: k.last_message, checked: k.last_checked, cooldown_until: k.cooldown_until, uses: num(k.uses), created_at: k.created_at });

  r.get('/hq/aikeys', adminAuth, w(async (req, res) => {
    await ensure();
    const list = await rows('SELECT * FROM ai_keys ORDER BY created_at ASC');
    res.json({ success: true, model: await getModel(), keys: list.map(pub) });
  }));
  r.post('/hq/aikeys', adminAuth, w(async (req, res) => {
    await ensure();
    const key = s(req.body && req.body.key, 300).replace(/\s+/g, ''), label = s(req.body && req.body.label, 60) || 'Key';
    if (key.length < 20) return res.status(400).json({ success: false, error: 'KEY_TOO_SHORT', message: 'That does not look like an API key.' });
    for (const k of await rows('SELECT key_enc FROM ai_keys')) { try { if (dec(k.key_enc) === key) return res.status(409).json({ success: false, error: 'DUPLICATE', message: 'That key is already added.' }); } catch (e) { /* skip */ } }
    const id = uuid();
    await run('INSERT INTO ai_keys (id,label,key_enc,key_tail) VALUES ($1,$2,$3,$4)', [id, label, enc(key), key.slice(-4)]);
    await audit(req, 'AI_KEY_ADDED', 'system', id, null, label);
    let model = await getModel(), v = await callGemini(key, model, 'Reply with the single word: ok'), note;
    if (v.status === 'model') { const m2 = await autoModel(key); if (m2) { note = 'The model "' + model + '" was not available, so the app switched to "' + m2 + '".'; model = m2; v = await callGemini(key, model, 'Reply with the single word: ok'); } }
    await saveVerdict(id, v);
    res.json({ success: true, id, test: { status: v.status, http_status: v.http, model, message: v.message, note } });
  }));
  r.post('/hq/aikeys/:id/test', adminAuth, w(async (req, res) => {
    await ensure();
    const k = await one('SELECT * FROM ai_keys WHERE id=$1', [req.params.id]);
    if (!k) return res.status(404).json({ success: false, error: 'NOT_FOUND' });
    let model = await getModel();
    let key; try { key = dec(k.key_enc); } catch (e) { return res.json({ success: true, test: { status: 'error', message: 'Could not read this key. Delete it and add it again.' } }); }
    let v = await callGemini(key, model, 'Reply with the single word: ok'), note;
    if (v.status === 'model') { const m2 = await autoModel(key); if (m2) { note = 'The model "' + model + '" was not available, so the app switched to "' + m2 + '".'; model = m2; v = await callGemini(key, model, 'Reply with the single word: ok'); } }
    await saveVerdict(k.id, v);
    let extra = { note };
    if (v.status === 'model') { const l = await listModels(key); if (l.ok) extra.models_you_can_use = l.models.slice(0, 8).map((m) => m.name); extra.tip = 'Tap Change model and pick one from the list.'; }
    res.json({ success: true, test: Object.assign({ key: k.label + ' ' + mask(k.key_tail), model, status: v.status, http_status: v.http, message: v.message, reply: v.text || undefined }, extra) });
  }));
  r.post('/hq/aikeys/test-all', adminAuth, w(async (req, res) => {
    await ensure();
    const model = await getModel(), out = [];
    for (const k of await rows('SELECT * FROM ai_keys ORDER BY created_at ASC')) {
      let key; try { key = dec(k.key_enc); } catch (e) { out.push({ key: k.label, status: 'error', message: 'unreadable' }); continue; }
      const v = await callGemini(key, model, 'Reply with the single word: ok');
      await saveVerdict(k.id, v); out.push({ key: k.label + ' ' + mask(k.key_tail), status: v.status, message: v.message });
    }
    res.json({ success: true, model, results: out });
  }));
  r.post('/hq/aikeys/:id/toggle', adminAuth, w(async (req, res) => {
    await run('UPDATE ai_keys SET active = CASE WHEN active=1 THEN 0 ELSE 1 END WHERE id=$1', [req.params.id]);
    res.json({ success: true });
  }));
  r.delete('/hq/aikeys/:id', adminAuth, w(async (req, res) => {
    await run('DELETE FROM ai_keys WHERE id=$1', [req.params.id]);
    await audit(req, 'AI_KEY_REMOVED', 'system', req.params.id, null, '');
    res.json({ success: true });
  }));
  r.get('/hq/aikeys/models', adminAuth, w(async (req, res) => {
    await ensure();
    const key = await firstKey();
    if (!key) return res.json({ success: true, models: [], current: await getModel(), message: 'Add a working key first.' });
    const l = await listModels(key);
    res.json({ success: true, current: await getModel(), models: l.ok ? l.models : [], message: l.ok ? undefined : l.error });
  }));
  r.post('/hq/aikeys/model', adminAuth, w(async (req, res) => {
    await ensure();
    const m = s(req.body && req.body.model, 80).replace(/[^a-zA-Z0-9._-]/g, '');
    if (!m) return res.status(400).json({ success: false, error: 'MODEL_REQUIRED' });
    await run('INSERT INTO ai_settings (key,value) VALUES ($1,$2) ON CONFLICT(key) DO UPDATE SET value=excluded.value', ['model', m]);
    res.json({ success: true, model: m });
  }));
}
module.exports = { admin, generate, listModels };
