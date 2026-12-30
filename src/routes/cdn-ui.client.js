/* CDN page for the dashboard. window.__cdRender(root, ctx) */
(function () {
  var C = null, root = null, D = null, T = null, SC = null;
  function esc(s) { return C.esc(s == null ? '' : s); }
  function tag(c, t) { return '<span class="tag ' + c + '">' + t + '</span>'; }
  function paint() {
    var S = D.settings, U = D.usage;
    var on = S.cdn_on === '1';
    var state = !on ? tag('r', 'OFF - Backblaze serves everything') : (U.over ? tag('y', 'LIMIT REACHED - Backblaze is serving') : tag('g', 'ON - Gcore serves videos'));
    var pct = Math.min(100, Math.round(U.est_gb * 100 / Math.max(U.limit_gb, 1)));
    var h = '<div class="box" style="margin-bottom:12px"><b>CDN (Gcore in front of Backblaze)</b><div style="margin:6px 0">' + state + '</div>' +
      '<div class="sub">When it is ON and under the limit, video links use the CDN address and are cached near your users. If it is OFF, over the limit, or you press Save with a wrong address, the app keeps getting normal Backblaze links. Chat media and photos always use Backblaze.</div></div>';
    h += '<div class="box" style="margin-bottom:12px"><b>Settings</b>' +
      '<label style="display:block;margin:10px 0"><input type="checkbox" id="cd-cdn_on"' + (on ? ' checked' : '') + '> <b>Use the CDN for videos</b></label>' +
      '<div class="lab">CDN address</div><input id="cd-cdn_base" value="' + esc(S.cdn_base) + '" placeholder="https://connectocdn.gcorecdn.com">' +
      '<div class="lab">Monthly limit (GB). Backblaze takes over when the estimate reaches it.</div><input id="cd-cdn_limit_gb" value="' + esc(S.cdn_limit_gb) + '"><div class="sub">Gcore gives 1000 GB free each month. 900 keeps a safety margin.</div>' +
      '<div class="lab">Average video size (MB), used for the estimate</div><input id="cd-cdn_avg_mb" value="' + esc(S.cdn_avg_mb) + '">' +
      '<div class="acts" style="margin-top:10px"><button class="btn p" data-cd="save">Save</button> <button class="btn" data-cd="test">Test the CDN</button> <button class="btn" data-cd="scan">Check my videos</button></div></div>';
    if (SC) h += scanBox();
    if (T) h += '<div class="box" style="margin-bottom:12px"><b>Test result</b> ' + (T.ok ? tag('g', 'WORKS') : tag('r', 'PROBLEM')) + '<div style="margin:6px 0">' + esc(T.message || '') + '</div>' +
      (T.status ? '<div class="sub">Answer ' + T.status + ' in ' + T.ms + ' ms. ' + (T.cache ? 'Cache: ' + esc(T.cache) + '. ' : '') + 'Test again a second time: the second answer should be faster.</div>' : '') + '</div>';
    h += '<div class="box" style="margin-bottom:12px"><label style="display:block"><input type="checkbox" data-cd="auto"' + (D.auto_hide === false ? '' : ' checked') + '> <b>Automatically hide videos that are missing from Backblaze</b></label><div class="sub">About 15 minutes after someone posts a video, the server checks that the file is really in Backblaze. If it is not, that post is hidden (not deleted) so nobody sees a broken video. You can bring hidden posts back from Check my videos.</div></div>';
    h += '<div class="box"><b>This month (' + esc(U.month) + ')</b><div style="margin:6px 0">Links given to the app: <b>' + Number(U.links).toLocaleString() + '</b> | Estimated traffic: <b>' + U.est_gb + ' GB</b> of ' + U.limit_gb + ' GB</div>' +
      '<div style="height:8px;background:#E4E6EB;border-radius:4px;overflow:hidden"><div style="height:8px;width:' + pct + '%;background:' + (U.over ? '#DA3633' : '#1877F2') + '"></div></div>' +
      '<div class="sub" style="margin-top:6px">This is an estimate. Gcore\'s own dashboard (CDN, Reports) shows the exact traffic. Press the button if you want to start the count again.</div>' +
      '<div class="acts"><button class="btn s" data-cd="reset">Start the count again</button></div></div>';
    root.innerHTML = h;
  }
  function scanBox() {
    if (SC.busy) return '<div class="box" style="margin-bottom:12px"><b>Checking your newest videos...</b><div class="sub">This takes about 20 seconds.</div></div>';
    var s = SC.summary || {};
    var h = '<div class="box" style="margin-bottom:12px"><b>Video check</b> ' + (SC.ok ? '' : tag('r', 'PROBLEM')) + '<div style="margin:6px 0">Checked ' + (s.total || 0) + ' videos. Play through the CDN: <b>' + (s.cdn_ok || 0) + '</b>. Found in Backblaze: <b>' + (s.b2_ok || 0) + '</b>.</div>';
    (SC.messages || [SC.message || '']).forEach(function (m) { h += '<div style="margin:6px 0">' + esc(m) + '</div>'; });
    if (SC.bad && SC.bad.length) { h += '<div class="sub" style="margin-top:8px">Videos with a problem (CDN answer / Backblaze answer):</div>'; SC.bad.forEach(function (b) { h += '<div class="sub">' + esc(b.cdn) + ' / ' + esc(b.b2) + ' &nbsp; ' + esc(b.key) + '</div>'; }); }
    if (SC.note) h += '<div style="margin:8px 0"><b>' + esc(SC.note) + '</b></div>';
    if ((s.both_missing || 0) > 0) h += '<div class="acts"><button class="btn p" data-cd="hide">Hide the broken videos</button></div><div class="sub">Hiding does not delete anything. You can bring them back.</div>';
    if (SC.hidden) h += '<div class="acts"><button class="btn" data-cd="unhide">Bring back ' + SC.hidden + ' hidden video(s)</button></div>';
    return h + '</div>';
  }
  function val(k) { var e = document.getElementById('cd-' + k); return e.type === 'checkbox' ? (e.checked ? '1' : '0') : e.value; }
  function save() {
    var b = {}; ['cdn_on', 'cdn_base', 'cdn_limit_gb', 'cdn_avg_mb'].forEach(function (k) { b[k] = val(k); });
    C.hq('/cdn', 'POST', b).then(function (j) { D = j; C.toast('Saved.'); paint(); }).catch(C.fail);
  }
  function load() { C.hq('/cdn').then(function (j) { D = j; paint(); }).catch(C.fail); }
  window.__cdRender = function (r, ctx) {
    C = ctx; root = r; T = null;
    root.addEventListener('click', function (ev) {
      var t = ev.target; while (t && t !== root && !(t.getAttribute && t.getAttribute('data-cd'))) t = t.parentNode;
      if (!t || t === root) return;
      var a = t.getAttribute('data-cd');
      if (a === 'save') save();
      else if (a === 'test') { T = { ok: false, message: 'Testing...' }; paint(); C.hq('/cdn/test', 'POST', {}).then(function (j) { T = j; paint(); }).catch(C.fail); }
      else if (a === 'scan') { SC = { busy: true }; paint(); C.hq('/cdn/scan', 'POST', {}).then(function (j) { SC = j; paint(); }).catch(function (e) { SC = null; paint(); C.fail(e); }); }
      else if (a === 'hide') { SC = { busy: true }; paint(); C.hq('/cdn/hide', 'POST', {}).then(function (j) { return C.hq('/cdn/scan', 'POST', {}).then(function (k) { k.note = j.note ? j.note : 'Checked ' + j.checked + ' videos and hid ' + j.hidden + ' broken ones.'; SC = k; paint(); }); }).catch(function (e) { SC = null; paint(); C.fail(e); }); }
      else if (a === 'unhide') { C.hq('/cdn/unhide', 'POST', {}).then(function (j) { SC = null; C.toast('Brought back ' + j.restored + ' video(s).'); load(); }).catch(C.fail); }
      else if (a === 'auto') { C.hq('/cdn/auto', 'POST', { on: t.checked }).then(function (j) { D.auto_hide = j.auto_hide; C.toast(j.auto_hide ? 'Automatic hiding is ON.' : 'Automatic hiding is OFF.'); }).catch(C.fail); }
      else if (a === 'reset') C.hq('/cdn/reset', 'POST', {}).then(function () { C.toast('Count started again.'); load(); }).catch(C.fail);
    });
    root.innerHTML = '<div class="mut">Loading...</div>';
    load();
  };
})();
