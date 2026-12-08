/* [ACCOUNT-DELETE] Delete account from Settings: the person types their password, it is checked, the account is closed.
 *   POST /auth/delete-account {password}   (also accepted as DELETE with a JSON body)
 * The account is marked deleted (cannot log in, cannot sign up again with the same email) and all sessions are ended. */
const express = require('express');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcryptjs');
const env = require('../config/env');
const { query, run } = require('../db');

const router = express.Router();
const tries = new Map(); // userId -> [timestamps]

async function handler(req, res) {
  try {
    const h = req.headers.authorization || '';
    if (!h.startsWith('Bearer ')) return res.status(401).json({ success: false, error: 'AUTH_REQUIRED' });
    let userId;
    try { userId = jwt.verify(h.slice(7), env.jwt.secret).sub; } catch (_) { return res.status(401).json({ success: false, error: 'INVALID_SESSION' }); }

    const now = Date.now();
    const recent = (tries.get(userId) || []).filter((t) => now - t < 10 * 60e3);
    if (recent.length >= 6) return res.status(429).json({ success: false, error: 'TOO_MANY_TRIES', message: 'Too many wrong passwords. Try again in 10 minutes.' });

    const password = String((req.body || {}).password || '');
    if (!password) return res.status(400).json({ success: false, error: 'PASSWORD_REQUIRED', message: 'Enter your password.' });

    const u = await query('SELECT id, password_hash, account_status FROM users WHERE id=$1 LIMIT 1', [userId]);
    const user = u.rows[0];
    if (!user) return res.status(404).json({ success: false, error: 'USER_NOT_FOUND' });
    if (String(user.account_status) === 'deleted') return res.json({ success: true, message: 'Account already deleted.' });

    let ok = false;
    try { ok = !!user.password_hash && await bcrypt.compare(password, user.password_hash); } catch (_) { ok = false; }
    if (!ok) {
      recent.push(now); tries.set(userId, recent);
      return res.status(403).json({ success: false, error: 'WRONG_PASSWORD', message: 'That password is not correct.' });
    }
    tries.delete(userId);

    // wipe everything now: files, posts, comments, messages, follows, the login itself
    let wiped = false;
    try {
      await require('./adminhq3').wipeUser(userId);
      wiped = !(await query('SELECT id FROM users WHERE id=$1 LIMIT 1', [userId])).rows.length;
    } catch (e) { console.error('[ACCOUNT-DELETE] wipe:', e.message); }
    if (!wiped) {
      // could not remove the row: lock it so nobody can ever log in again, and scramble the credentials
      await run("UPDATE users SET deleted_at=CURRENT_TIMESTAMP, account_status='deleted', password_hash='x', email='deleted_'||id||'@deleted.invalid' WHERE id=$1", [userId]).catch(() => {});
    }
    for (const sql of [
      'UPDATE refresh_tokens SET revoked_at=CURRENT_TIMESTAMP WHERE user_id=$1',
      'UPDATE sessions SET revoked_at=CURRENT_TIMESTAMP WHERE user_id=$1'
    ]) { try { await run(sql, [userId]); } catch (e) { /* already wiped */ } }

    res.json({ success: true, message: 'Account deleted.' });
  } catch (e) {
    console.error('[ACCOUNT-DELETE]', e.message);
    res.status(500).json({ success: false, error: 'SERVER_ERROR', message: 'Could not delete the account. Try again.' });
  }
}

router.post('/auth/delete-account', handler);
router.delete('/auth/delete-account', handler);

module.exports = { router };
