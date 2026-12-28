/* Ad networks page for the dashboard. window.__anRender(root, ctx) */
(function () {
  var C = null, root = null, D = null;
  function esc(s) { return C.esc(s == null ? '' : s); }
  function tag(c, t) { return '<span class="tag ' + c + '">' + t + '</span>'; }
  var FMT = [['interstitial', 'Full-screen ads (interstitial)'], ['rewarded', 'Rewarded ads (Watch button)'], ['banner', 'Banner ads']];
  function pct(a, b) { return b > 0 ? (Math.round(a * 1000 / b) / 10) + '%' : '-'; }
  function num(n) { return Number(n || 0).toLocaleString(); }

  function statusHtml() {
    var E = D.effective, S = D.settings, h = '';
    h += 'Google AdMob: ' + (E.admobOn ? tag('g', 'ON') : tag('r', 'OFF')) + ' &nbsp; Unity Ads: ' + (E.unityReady ? tag('g', 'ON') : (S.unity_on === '1' ? tag('y', 'WAITING FOR GAME ID') : tag('r', 'OFF')));
    if (!E.admobOn && !E.unityReady) h += '<div class="sub" style="margin-top:6px;color:#b00020">Both networks are off. No ad shows anywhere.</div>';
    return h;
  }
  function statsTable(rows, title) {
    var h = '<div style="margin-top:10px"><b>' + title + '</b></div>';
    if (!rows.length) return h + '<div class="sub">No numbers yet. They appear after people use the new app version.</div>';
    h += '<div style="overflow-x:auto"><table style="width:100%;border-collapse:collapse;font-size:13px"><tr style="text-align:left"><th>Network</th><th>Type</th><th>Asked</th><th>Filled</th><th>Fill rate</th><th>Failed</th><th>Shown</th><th>Rewards</th></tr>';
    rows.forEach(function (r) {
      h += '<tr style="border-top:1px solid #eee"><td>' + (r.network === 'admob' ? 'AdMob' : 'Unity') + '</td><td>' + esc(r.format) + '</td><td>' + num(r.request) + '</td><td>' + num(r.filled) + '</td><td><b>' + pct(r.filled, r.request) + '</b></td><td>' + num(r.failed) + '</td><td>' + num(r.shown) + '</td><td>' + num(r.reward) + '</td></tr>';
    });
    return h + '</table></div>';
  }
  function paint() {
    var S = D.settings;
    function chk(k, label, hint) { return '<label style="display:block;margin:10px 0"><input type="checkbox" id="an-' + k + '"' + (S[k] === '1' ? ' checked' : '') + '> <b>' + label + '</b>' + (hint ? '<div class="sub">' + hint + '</div>' : '') + '</label>'; }
    function fld(k, label, hint, ph) { return '<div class="lab">' + label + '</div><input id="an-' + k + '" value="' + esc(S[k]) + '"' + (ph ? ' placeholder="' + esc(ph) + '"' : '') + '>' + (hint ? '<div class="sub">' + hint + '</div>' : ''); }
    var a = Number(S.admob_pct);
    var h = '<div class="box" style="margin-bottom:12px"><b>Ad networks</b><div style="margin:6px 0">' + statusHtml() + '</div>' +
      '<div class="sub">The app reads these settings every time it opens, so a change here works without a new app version. A network that is switched off never shows, even as a fallback.</div></div>';
    h += '<div class="box" style="margin-bottom:12px"><b>Switches</b>' +
      chk('admob_on', 'Google AdMob is ON', 'Off means AdMob never shows (including the native ads in the feed, which only AdMob can show).') +
      chk('unity_on', 'Unity Ads is ON', 'It starts working once the Unity Game ID below is filled in.') +
      chk('fallback', 'Fallback is ON', 'If the chosen network has no ad to show, try the other network that is ON. This lifts your fill rate.') + '</div>';
    h += '<div class="box" style="margin-bottom:12px"><b>How often each network shows</b>' +
      '<div class="sub">Only used while both networks are ON.</div>' +
      '<div class="lab">All ad types</div><input type="range" id="an-admob_pct" min="0" max="100" step="5" value="' + esc(S.admob_pct) + '" style="width:100%"><div id="an-lbl" style="font-weight:600"></div>' +
      '<div class="sub" style="margin-top:10px">Optional: a different AdMob share for one ad type. Leave empty to use the number above.</div>';
    FMT.forEach(function (f) { h += fld(f[0] + '_admob_pct', f[1] + ' - AdMob share (0 to 100)', '', 'same as above'); });
    h += '</div>';
    h += '<div class="box" style="margin-bottom:12px"><b>Unity Ads</b>' +
      fld('unity_game_id', 'Unity Game ID (Android)', 'From the Unity dashboard, Monetization, Placements. It is not a secret.', 'for example 1234567') +
      fld('unity_interstitial_id', 'Interstitial placement name') + fld('unity_rewarded_id', 'Rewarded placement name') + fld('unity_banner_id', 'Banner placement name') +
      chk('unity_test_mode', 'Unity test mode', 'Shows test ads only. Turn it OFF to earn real money.') + '</div>';
    h += '<div class="acts" style="margin-bottom:14px"><button class="btn p" data-an="save">Save</button> <button class="btn" data-an="reload">Refresh numbers</button></div>';
    h += '<div class="box"><b>Real numbers from the app</b><div class="sub">Fill rate = how many ad requests got an ad back. A low AdMob fill rate is why ads do not show.</div>' + statsTable(D.today, 'Today') + statsTable(D.week, 'Last 7 days') + '</div>';
    root.innerHTML = h;
    var r = document.getElementById('an-admob_pct');
    function lbl() { var v = Number(r.value); document.getElementById('an-lbl').innerHTML = 'AdMob ' + v + '% &nbsp;|&nbsp; Unity ' + (100 - v) + '%'; }
    r.oninput = lbl; lbl();
  }
  function val(k) { var e = document.getElementById('an-' + k); return e.type === 'checkbox' ? (e.checked ? '1' : '0') : e.value; }
  function save() {
    var b = {}; ['admob_on', 'unity_on', 'fallback', 'unity_test_mode', 'admob_pct', 'interstitial_admob_pct', 'rewarded_admob_pct', 'banner_admob_pct', 'unity_game_id', 'unity_interstitial_id', 'unity_rewarded_id', 'unity_banner_id'].forEach(function (k) { b[k] = val(k); });
    C.hq('/adnet', 'POST', b).then(function (j) { D = j; C.toast('Saved. The app follows it the next time it opens or refreshes.'); paint(); }).catch(C.fail);
  }
  function load() { C.hq('/adnet').then(function (j) { D = j; paint(); }).catch(C.fail); }
  window.__anRender = function (r, ctx) {
    C = ctx; root = r;
    root.addEventListener('click', function (ev) {
      var t = ev.target; while (t && t !== root && !(t.getAttribute && t.getAttribute('data-an'))) t = t.parentNode;
      if (!t || t === root) return;
      var a = t.getAttribute('data-an');
      if (a === 'save') save(); else if (a === 'reload') load();
    });
    root.innerHTML = '<div class="mut">Loading...</div>';
    load();
  };
})();
