/* [SIGNUP-VERIFY] An account is only created after the person proves they own the email.
 *   POST /auth/signup/start     {name, surname, email, password, mobile?}  -> sends a 6-digit code (valid 10 min)
 *   POST /auth/signup/check     {email, code}  -> {valid:true|false}  (does NOT use the code up)
 *   POST /auth/signup/complete  {name, surname, email, password, mobile?, code} -> creates the account, USES the code
 *   POST /auth/signup/resend    {email}
 *   GET  /auth/signup/open      ?e=&c=   page behind the "Open Connecto" button in the email
 * Nothing is saved in the users table until /complete succeeds. */
const express = require('express');
const crypto = require('crypto');
const { query, run } = require('../db');
const env = require('../config/env');

const router = express.Router();
const TTL_MIN = 10, MAX_TRIES = 6, RESEND_GAP_S = 45, MAX_SENDS_PER_HOUR = 5;

let ready = null;
function ensure() {
  if (!ready) ready = (async () => {
    await run(`CREATE TABLE IF NOT EXISTS signup_codes (
      email TEXT PRIMARY KEY, code_hash TEXT NOT NULL, expires_at TEXT NOT NULL,
      tries INTEGER DEFAULT 0, used_at TEXT, last_sent_at TEXT, sends_hour INTEGER DEFAULT 0, hour_start TEXT,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP)`);
  })().catch((e) => { ready = null; throw e; });
  return ready;
}
const norm = (e) => String(e || '').trim().toLowerCase();
const okEmail = (e) => /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(e) && e.length <= 254;
const hash = (email, code) => crypto.createHash('sha256').update(email + ':' + code + ':' + (env.jwt && env.jwt.secret || 'x')).digest('hex');
const newCode = () => String(crypto.randomInt(100000, 1000000));
const esc = (s) => String(s || '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

function emailHtml(code, first, link) {
  const blue = '#1877F2', dark = '#1A1A1A', gray = '#65676B';
  return `<!DOCTYPE html><html><head><meta charset="UTF-8"><title>Your Connecto code</title></head>
<body style="margin:0;padding:0;background:#f0f2f5;font-family:Arial,Helvetica,sans-serif;">
<table width="100%" cellpadding="0" cellspacing="0" style="background:#f0f2f5;padding:24px 0;"><tr><td align="center">
<table width="520" cellpadding="0" cellspacing="0" style="max-width:520px;width:100%;background:#fff;border-radius:14px;overflow:hidden;">
<tr><td align="center" style="background:${blue};padding:26px 20px;color:#fff;font-size:24px;font-weight:bold;letter-spacing:3px;">CONNECTO</td></tr>
<tr><td style="padding:30px 36px 8px 36px;color:${dark};font-size:15px;line-height:1.6;">
<p style="margin:0 0 8px 0;">Hi ${esc(first) || 'there'},</p>
<p style="margin:0;">Enter this code in the app to finish creating your account.</p></td></tr>
<tr><td align="center" style="padding:18px 36px;"><div style="background:#e7f0fe;border-radius:12px;padding:22px 10px;color:${blue};font-size:40px;font-weight:bold;letter-spacing:12px;font-family:Consolas,monospace;">${code}</div>
<p style="margin:12px 0 0 0;color:${gray};font-size:13px;">Tap and hold the code to copy it. Connecto fills it in for you when you go back to the app.</p></td></tr>
<tr><td align="center" style="padding:4px 36px 18px 36px;"><a href="${link}" style="display:inline-block;background:${blue};color:#fff;text-decoration:none;font-weight:bold;font-size:15px;padding:13px 26px;border-radius:10px;">Open Connecto and verify</a></td></tr>
<tr><td align="center" style="padding:0 36px 22px 36px;color:${dark};font-size:14px;">This code works for <b>${TTL_MIN} minutes</b> and can be used once.</td></tr>
<tr><td style="padding:0 36px 28px 36px;color:${gray};font-size:13px;line-height:1.6;">If you did not try to create a Connecto account, ignore this email. No account will be created.</td></tr>
<tr><td align="center" style="background:#f0f2f5;padding:16px;color:${gray};font-size:12px;">Connecto &middot; Henry Global Tech</td></tr>
</table></td></tr></table></body></html>`;
}

async function sendCode(email, first, req) {
  await ensure();
  const row = (await query('SELECT * FROM signup_codes WHERE email=$1', [email])).rows[0];
  const now = Date.now();
  let sends = 0, hourStart = new Date(now).toISOString();
  if (row) {
    const last = row.last_sent_at ? Date.parse(row.last_sent_at) : 0;
    if (now - last < RESEND_GAP_S * 1000) return { ok: false, status: 429, error: 'WAIT', wait: Math.ceil((RESEND_GAP_S * 1000 - (now - last)) / 1000) };
    const hs = row.hour_start ? Date.parse(row.hour_start) : 0;
    if (now - hs < 3600e3) { sends = Number(row.sends_hour || 0); hourStart = row.hour_start; }
    if (sends >= MAX_SENDS_PER_HOUR) return { ok: false, status: 429, error: 'TOO_MANY_CODES' };
  }
  const code = newCode();
  const exp = new Date(now + TTL_MIN * 60e3).toISOString();
  await run(`INSERT INTO signup_codes (email, code_hash, expires_at, tries, used_at, last_sent_at, sends_hour, hour_start)
             VALUES ($1,$2,$3,0,NULL,$4,$5,$6)
             ON CONFLICT(email) DO UPDATE SET code_hash=$2, expires_at=$3, tries=0, used_at=NULL, last_sent_at=$4, sends_hour=$5, hour_start=$6`,
    [email, hash(email, code), exp, new Date(now).toISOString(), sends + 1, hourStart]);
  const base = (process.env.PUBLIC_URL || (req && (req.protocol + '://' + req.get('host'))) || '').replace(/\/$/, '');
  const link = base + '/api/v1/auth/signup/open?e=' + encodeURIComponent(email) + '&c=' + code;
  const send = global.__sendBrevoEmail;
  if (!send) return { ok: false, status: 503, error: 'EMAIL_NOT_READY' };
  const r = await send(email, 'Your Connecto code: ' + code, emailHtml(code, first, link));
  if (!r || !r.sent) {
    await run('DELETE FROM signup_codes WHERE email=$1', [email]);
    console.error('[SIGNUP-VERIFY] email failed:', r && r.reason, r && r.details);
    return { ok: false, status: 502, error: 'EMAIL_SEND_FAILED' };
  }
  return { ok: true };
}

async function checkCode(email, code, consume) {
  await ensure();
  const row = (await query('SELECT * FROM signup_codes WHERE email=$1', [email])).rows[0];
  if (!row) return { ok: false, error: 'NO_CODE' };
  if (row.used_at) return { ok: false, error: 'CODE_USED' };
  if (Date.parse(row.expires_at) < Date.now()) return { ok: false, error: 'CODE_EXPIRED' };
  if (Number(row.tries) >= MAX_TRIES) return { ok: false, error: 'TOO_MANY_TRIES' };
  const good = /^\d{6}$/.test(String(code || '')) && row.code_hash === hash(email, String(code));
  if (!good) { await run('UPDATE signup_codes SET tries=tries+1 WHERE email=$1', [email]); return { ok: false, error: 'WRONG_CODE' }; }
  if (consume) {
    const u = await run("UPDATE signup_codes SET used_at=$2 WHERE email=$1 AND used_at IS NULL", [email, new Date().toISOString()]);
    if (u && u.rowsAffected === 0) return { ok: false, error: 'CODE_USED' };
  }
  return { ok: true };
}

const MSG = {
  NO_CODE: 'No code was sent to this email. Go back and try again.',
  CODE_USED: 'This code was already used. Request a new one.',
  CODE_EXPIRED: 'This code expired. Request a new one.',
  TOO_MANY_TRIES: 'Too many wrong tries. Request a new code.',
  WRONG_CODE: 'That code is not correct.',
  WAIT: 'Please wait a moment before asking for another code.',
  TOO_MANY_CODES: 'Too many codes requested. Try again in an hour.',
  EMAIL_SEND_FAILED: 'We could not send the email. Check the address and try again.',
  EMAIL_NOT_READY: 'Email is not ready yet. Try again shortly.'
};
const fail = (res, status, error, extra) => res.status(status).json(Object.assign({ success: false, error, message: MSG[error] || error }, extra || {}));

router.post('/auth/signup/start', async (req, res) => {
  try {
    const b = req.body || {};
    const email = norm(b.email), name = String(b.name || '').trim(), surname = String(b.surname || '').trim(), pw = String(b.password || '');
    if (!okEmail(email)) return fail(res, 400, 'INVALID_EMAIL');
    if (!name || !surname) return fail(res, 400, 'NAME_REQUIRED');
    if (pw.length < 8) return fail(res, 400, 'PASSWORD_TOO_SHORT');
    const exists = await query('SELECT id FROM users WHERE lower(email)=lower($1) LIMIT 1', [email]);
    if (exists.rows.length) return res.status(409).json({ success: false, error: 'EMAIL_ALREADY_EXISTS', message: 'An account with this email already exists. Please log in instead.' });
    const r = await sendCode(email, name, req);
    if (!r.ok) return fail(res, r.status, r.error, r.wait ? { wait: r.wait } : {});
    res.json({ success: true, expires_in: TTL_MIN * 60, resend_in: RESEND_GAP_S });
  } catch (e) { console.error('[SIGNUP-VERIFY] start:', e.message); fail(res, 500, 'SERVER_ERROR'); }
});

router.post('/auth/signup/resend', async (req, res) => {
  try {
    const email = norm((req.body || {}).email);
    if (!okEmail(email)) return fail(res, 400, 'INVALID_EMAIL');
    const exists = await query('SELECT id FROM users WHERE lower(email)=lower($1) LIMIT 1', [email]);
    if (exists.rows.length) return res.status(409).json({ success: false, error: 'EMAIL_ALREADY_EXISTS', message: 'An account with this email already exists.' });
    const r = await sendCode(email, String((req.body || {}).name || ''), req);
    if (!r.ok) return fail(res, r.status, r.error, r.wait ? { wait: r.wait } : {});
    res.json({ success: true, expires_in: TTL_MIN * 60, resend_in: RESEND_GAP_S });
  } catch (e) { console.error('[SIGNUP-VERIFY] resend:', e.message); fail(res, 500, 'SERVER_ERROR'); }
});

router.post('/auth/signup/check', async (req, res) => {
  try {
    const email = norm((req.body || {}).email);
    const r = await checkCode(email, (req.body || {}).code, false);
    if (!r.ok) return res.json({ success: true, valid: false, error: r.error, message: MSG[r.error] || r.error });
    res.json({ success: true, valid: true });
  } catch (e) { console.error('[SIGNUP-VERIFY] check:', e.message); fail(res, 500, 'SERVER_ERROR'); }
});

router.post('/auth/signup/complete', async (req, res, next) => {
  try {
    const b = req.body || {};
    const email = norm(b.email);
    const r = await checkCode(email, b.code, true);
    if (!r.ok) return fail(res, 400, r.error);
    // hand over to the normal register handler, which is locked for everyone else
    const body = { name: b.name, surname: b.surname, email, password: b.password, mobile: b.mobile || '', deviceId: b.deviceId, deviceName: b.deviceName };
    req.body = body; req.url = '/auth/register'; req.method = 'POST'; req.__signupVerified = true;
    const origJson = res.json.bind(res);
    res.json = async (payload) => {
      try {
        if (payload && payload.success && payload.user && payload.user.id) {
          await run('UPDATE users SET email_verified=1, verification_pending=0, updated_at=CURRENT_TIMESTAMP WHERE id=$1', [payload.user.id]);
          await run('DELETE FROM signup_codes WHERE email=$1', [email]);
        } else {
          // account was not created (for example the email exists): give the code back so nothing is lost
          await run('UPDATE signup_codes SET used_at=NULL WHERE email=$1', [email]);
        }
      } catch (e) { console.error('[SIGNUP-VERIFY] finish:', e.message); }
      return origJson(payload);
    };
    require('./complete-v1')(req, res, next);
  } catch (e) { console.error('[SIGNUP-VERIFY] complete:', e.message); fail(res, 500, 'SERVER_ERROR'); }
});

// the button in the email: opens the app with the code already filled in
router.get('/auth/signup/open', (req, res) => {
  const e = String(req.query.e || ''), c = String(req.query.c || '').replace(/\D/g, '').slice(0, 6);
  const app = 'connecto://verify?e=' + encodeURIComponent(e) + '&c=' + c;
  const intent = 'intent://verify?e=' + encodeURIComponent(e) + '&c=' + c + '#Intent;scheme=connecto;package=com.hgt.social;end';
  res.set('Content-Type', 'text/html; charset=utf-8').send(`<!DOCTYPE html><html><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Connecto</title>
<style>body{font-family:Arial,sans-serif;background:#f0f2f5;margin:0;display:flex;align-items:center;justify-content:center;min-height:100vh;text-align:center}.c{background:#fff;border-radius:14px;padding:28px;max-width:360px;margin:16px}h1{color:#1877F2;font-size:22px;letter-spacing:2px}a.b{display:block;background:#1877F2;color:#fff;text-decoration:none;font-weight:bold;padding:14px;border-radius:10px;margin:18px 0 8px}.code{font-family:monospace;font-size:34px;letter-spacing:8px;color:#1877F2;font-weight:bold}p{color:#65676B;font-size:14px}</style></head>
<body><div class="c"><h1>CONNECTO</h1><p>Opening the app…</p><div class="code">${esc(c)}</div>
<a class="b" href="${esc(intent)}">Open Connecto</a><p>If the app does not open, copy this code and paste it into the verify screen.</p></div>
<script>setTimeout(function(){location.href=${JSON.stringify(intent)};},300);</script></body></html>`);
});

module.exports = { router, checkCode, MSG };
