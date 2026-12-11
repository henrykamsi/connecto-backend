/* [SIGNUP-CFG] Admin switch for the sign-up email code + sign-up profile step.
 *   GET  /auth/signup/config            public  -> {email_verify:true|false}
 *   POST /auth/signup                   (gate) when the switch is ON the request must carry a valid verifyCode
 *   GET  /me/category                   my category (used for the themed feed)
 *   POST /me/signup/profile {category, bio}   saves the category (and optional bio) picked during sign-up
 *   GET/POST /hq/signup-config          admin   -> read / change the switch */
const express = require('express');
const jwt = require('jsonwebtoken');
const env = require('../config/env');
const { query, run } = require('../db');

const router = express.Router();
const s = (v, n) => (v == null ? '' : String(v).trim().slice(0, n || 300));
let ready = null;
function ensure() {
  if (!ready) ready = run('CREATE TABLE IF NOT EXISTS signup_settings (k TEXT PRIMARY KEY, v TEXT)').catch((e) => { ready = null; throw e; });
  return ready;
}
async function emailVerifyOn() {
  try { await ensure(); const r = await query('SELECT v FROM signup_settings WHERE k=$1', ['email_verify']); return !!(r.rows[0] && String(r.rows[0].v) === '1'); }
  catch (e) { return false; }
}
function auth(req, res, next) {
  const h = req.headers.authorization || '';
  if (!h.startsWith('Bearer ')) return res.status(401).json({ success: false, error: 'AUTH_REQUIRED' });
  try { req.userId = String(jwt.verify(h.slice(7), env.jwt.secret).sub); next(); }
  catch (_) { return res.status(401).json({ success: false, error: 'INVALID_SESSION' }); }
}

router.get('/auth/signup/config', async (req, res) => {
  res.json({ success: true, email_verify: await emailVerifyOn() });
});

/* runs BEFORE the normal /auth/signup handler */
router.post('/auth/signup', async (req, res, next) => {
  try {
    if (!(await emailVerifyOn())) return next();
    const sv = require('./signupverify');
    const b = req.body || {};
    const email = s(b.email, 254).toLowerCase();
    const r = await sv.checkCode(email, b.verifyCode, true);
    if (!r.ok) return res.status(400).json({ success: false, error: r.error, message: sv.MSG[r.error] || 'Please check your email code.' });
    const origJson = res.json.bind(res);
    res.json = async (payload) => {
      try {
        if (payload && payload.success && payload.user && payload.user.id) {
          await run('UPDATE users SET email_verified=1, verification_pending=0 WHERE id=$1', [payload.user.id]);
          await run('DELETE FROM signup_codes WHERE email=$1', [email]);
        } else await run('UPDATE signup_codes SET used_at=NULL WHERE email=$1', [email]);
      } catch (e) { console.error('[SIGNUP-CFG] finish:', e.message); }
      return origJson(payload);
    };
    next();
  } catch (e) { console.error('[SIGNUP-CFG] gate:', e.message); res.status(500).json({ success: false, error: 'SERVER', message: 'Something went wrong. Please try again.' }); }
});

router.get('/me/category', auth, async (req, res) => {
  try {
    const r = await query('SELECT category FROM users WHERE id=$1', [req.userId]);
    res.json({ success: true, category: (r.rows[0] && r.rows[0].category) || '' });
  } catch (e) { res.json({ success: true, category: '' }); }
});

router.post('/me/signup/profile', auth, async (req, res) => {
  try {
    const b = req.body || {};
    const category = s(b.category, 40), bio = s(b.bio, 300);
    if (!category) return res.status(400).json({ success: false, error: 'CATEGORY_REQUIRED', message: 'Please choose a category.' });
    await run('UPDATE users SET category=$2, bio=$3 WHERE id=$1', [req.userId, category, bio || null]);
    res.json({ success: true });
  } catch (e) { console.error('[SIGNUP-CFG] profile:', e.message); res.status(500).json({ success: false, error: 'SERVER', message: 'Something went wrong. Please try again.' }); }
});

function admin(r, d) {
  const { adminAuth, wrap, audit } = d;
  r.get('/hq/signup-config', adminAuth, wrap(async (req, res) => { res.json({ success: true, email_verify: await emailVerifyOn() }); }));
  r.post('/hq/signup-config', adminAuth, wrap(async (req, res) => {
    await ensure();
    const v = ((req.body || {}).email_verify === true || (req.body || {}).email_verify === 1 || (req.body || {}).email_verify === '1') ? '1' : '0';
    await run('INSERT INTO signup_settings (k, v) VALUES ($1,$2) ON CONFLICT(k) DO UPDATE SET v=$2', ['email_verify', v]);
    try { await audit(req, 'SIGNUP_EMAIL_CODE', 'system', 'signup', null, v === '1' ? 'on' : 'off'); } catch (e) { /* optional */ }
    res.json({ success: true, email_verify: v === '1' });
  }));
}

module.exports = { router, admin, emailVerifyOn };
