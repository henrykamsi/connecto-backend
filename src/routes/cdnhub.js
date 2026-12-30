/* cdnhub.js -- serves the CDN dashboard page  [CDN] */
const express = require('express');
const router = express.Router();
try { require('../providers/cdn'); } catch (_) { } /* [HIDE-START] starts the automatic check */
router.get('/app/cdn-ui.js', (req, res) => {
  try {
    res.set('Content-Type', 'application/javascript; charset=utf-8');
    res.set('Cache-Control', 'no-store');
    res.send(require('fs').readFileSync(require('path').join(__dirname, 'cdn-ui.client.js'), 'utf8'));
  } catch (e) { res.status(404).send('// not found'); }
});
module.exports = { router };
