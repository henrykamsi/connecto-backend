/* Fingerprint login page for the dashboard. window.__qkRender(root, ctx) */
(function () {
  var C = null, root = null, D = null;
  function esc(s) { return C.esc(s == null ? '' : s); }
  function tag(c, t) { return '<span class="tag ' + c + '">' + t + '</span>'; }
  function when(s) { if (!s) return '-'; var d = new Date(s); return isNaN(d) ? esc(s) : d.toLocaleString(); }
  function paint() {
    var S = D.settings;
    var h = '<div class="box" style="margin-bottom:12px"><b>Fingerprint login</b> ' + (S.on ? tag('g', 'ON') : tag('r', 'OFF')) +
      '<div class="sub">After one email and password login, a person can log in with their fingerprint (or phone PIN or pattern). It goes straight into the app without the 2FA code. After the days below they must type their email and password once again. If they change their password, it stops working too.</div>' +
      '<label style="display:block;margin:10px 0"><input type="checkbox" id="qk-on"' + (S.on ? ' checked' : '') + '> <b>Fingerprint login is ON for everyone</b></label>' +
      '<div class="lab">Days before email and password is needed again (1 to 90)</div><input id="qk-days" type="number" value="' + esc(S.days) + '">' +
      '<div class="acts"><button class="btn p" data-qk="save">Save</button></div></div>';
    h += '<div class="box" style="margin-bottom:12px"><b>Numbers</b><div class="sub">People with fingerprint login switched on: <b>' + D.enrolled + '</b> | Fingerprint logins in the last 24 hours: <b>' + D.used_today + '</b></div>' +
      '<div class="acts"><button class="btn d" data-qk="force">Make everyone log in again</button></div></div>';
    h += '<div class="box" style="margin-bottom:12px"><b>Switch off for one person</b><div class="sub">They must log in with email and password. Fingerprint stays off for them until you switch it back on.</div>' +
      '<div class="acts"><button class="btn d" data-qk="off">Switch off for a person</button></div>' +
      (D.disabled.length ? D.disabled.map(function (x) { return '<div class="sub" style="padding:6px 0;border-top:1px solid #eee">@' + esc(x.username || x.user_id) + ' ' + esc(x.email || '') + ' is OFF <button class="btn s" data-qk="on" data-id="' + esc(x.user_id) + '">Switch on</button></div>'; }).join('') : '<div class="sub">Nobody is switched off.</div>') + '</div>';
    h += '<div class="box"><b>Recent setups</b>' + (D.recent.length ? D.recent.map(function (x) { return '<div style="padding:6px 0;border-top:1px solid #eee">@' + esc(x.username || '?') + ' <span class="sub">' + esc(x.label || '') + ' | set up ' + when(x.created_at) + ' | needs password again ' + when(x.expires_at) + ' | last used ' + when(x.last_used_at) + '</span></div>'; }).join('') : '<div class="mut">Nobody yet.</div>') + '</div>';
    root.innerHTML = h;
  }
  function load() { C.hq('/ql').then(function (j) { D = j; paint(); }).catch(C.fail); }
  function onClick(e) {
    var b = e.target.closest ? e.target.closest('[data-qk]') : null; if (!b) return;
    var a = b.getAttribute('data-qk');
    if (a === 'save') {
      C.hq('/ql', 'POST', { on: document.getElementById('qk-on').checked, days: document.getElementById('qk-days').value }).then(function () { C.toast('Saved.'); load(); }).catch(C.fail);
    } else if (a === 'force') {
      C.confirmBox('Make everyone log in again?', 'Everyone must type their email and password once before fingerprint login works again.', 'Yes, do it', function () {
        C.hq('/ql/force', 'POST', {}).then(function () { C.toast('Done.'); C.closeSheet(); load(); }).catch(C.fail);
      }, true);
    } else if (a === 'off') {
      C.form('Switch off fingerprint login for one person', 'Type their email or username.', [{ name: 'user', label: 'Email or username', type: 'text' }], 'Switch off', function (f) {
        C.hq('/ql/disable', 'POST', { user: f.user }).then(function () { C.toast('Switched off for that person.'); C.closeSheet(); load(); }).catch(C.fail);
      }, true);
    } else if (a === 'on') {
      C.hq('/ql/enable', 'POST', { user_id: b.getAttribute('data-id') }).then(function () { C.toast('Switched on. They log in with email and password once first.'); load(); }).catch(C.fail);
    }
  }
  window.__qkRender = function (r, ctx) {
    C = ctx; root = r;
    if (!root.__qk) { root.__qk = 1; root.addEventListener('click', onClick); }
    load();
  };
})();
