/* Profile glow shop page for the dashboard. window.__gsRender(root, ctx) */
(function () {
  var C = null, root = null, D = null, picked = null;
  function esc(s) { return C.esc(s == null ? '' : s); }
  function tag(c, t) { return '<span class="tag ' + c + '">' + t + '</span>'; }
  function naira(n) { return 'N' + Number(n || 0).toLocaleString(); }
  var PL = [['profile', 'Profile'], ['reels', 'Reels'], ['comments', 'Comments'], ['feed', 'Feed']];
  function fld(k, label, hint, type) { var S = D.settings; return '<div class="lab">' + label + '</div><input id="gs-' + k + '" ' + (type ? 'type="' + type + '" ' : '') + 'value="' + esc(S[k]) + '">' + (hint ? '<div class="sub">' + hint + '</div>' : ''); }
  function paint() {
    var S = D.settings;
    var h = '<div class="box" style="margin-bottom:12px"><b>Shop: Profile animated glow</b> ' + (S.gs_on === '1' ? tag('g', 'ON') : tag('r', 'OFF')) +
      '<div class="sub">People pay monthly for the glow on the places they choose. Money received: <b>' + naira(D.revenue_ngn) + '</b> from ' + D.orders_paid + ' payments.</div>' +
      '<label style="display:block;margin:10px 0"><input type="checkbox" id="gs-gs_on"' + (S.gs_on === '1' ? ' checked' : '') + '> <b>Glow shop is ON</b></label>' +
      '<label style="display:block;margin:10px 0"><input type="checkbox" id="gs-search_glow"' + (S.search_glow === '1' ? ' checked' : '') + '> <b>Show the glow in search results</b></label>' +
      fld('days_per_purchase', 'Days one purchase lasts (default 30)') + '</div>';
    h += '<div class="box" style="margin-bottom:12px"><b>Prices per month (naira)</b>' +
      fld('price_profile', 'Profile (when someone visits their profile)') + fld('price_reels', 'Reels') + fld('price_comments', 'Comments') + fld('price_feed', 'Feed') + fld('price_all', 'All four places together', 'The price when a person picks everything.') + '</div>';
    h += '<div class="box" style="margin-bottom:12px"><b>Discount</b><div class="sub">The app shows the old price crossed out and the new price.</div>' +
      fld('discount_pct', 'Discount percent (0 to 90, 0 means none)') + fld('discount_label', 'Label shown in the app (for example New Year sale)') + fld('discount_until', 'Ends on (optional, for example 2027-02-01)') + '</div>';
    h += '<div class="box" style="margin-bottom:12px"><b>Colours people can choose</b>' +
      '<div class="lab">Mode</div><select id="gs-colors_mode"><option value="picker"' + (S.colors_mode === 'picker' ? ' selected' : '') + '>Any colour (colour picker)</option><option value="list"' + (S.colors_mode === 'list' ? ' selected' : '') + '>Only the colours in my list</option></select>' +
      fld('colors_list', 'My list (hex codes separated by commas)', 'Example: #1DA1FF, #FFD700, #FF3B5C') +
      '<div style="margin-top:6px">' + String(S.colors_list || '').split(',').map(function (c) { c = c.trim(); return c ? '<span style="display:inline-block;width:22px;height:22px;border-radius:50%;background:' + esc(c) + ';margin-right:6px"></span>' : ''; }).join('') + '</div>' +
      '<div class="acts"><button class="btn p" data-gs="save">Save</button></div></div>';
    h += '<div class="box" style="margin-bottom:12px"><b>Give the glow for free</b><div class="sub">Search a person by username, email or name. The first five show. They get a notification with your reason.</div>' +
      '<div class="lab">Search</div><input id="gs-q" placeholder="Start typing" autocomplete="off"><div id="gs-res" style="margin:6px 0"></div>' +
      (picked ? '<div class="sub">Selected: <b>@' + esc(picked.username) + '</b> ' + esc(picked.email || '') + '</div>' : '<div class="sub">Nobody selected yet.</div>') +
      '<div class="lab">Places</div><div>' + PL.map(function (p) { return '<label style="margin-right:12px"><input type="checkbox" class="gs-gp" value="' + p[0] + '" checked> ' + p[1] + '</label>'; }).join('') + '</div>' +
      '<div class="lab">How long</div><select id="gs-dur"><option value="1h">1 hour</option><option value="1d">1 day</option><option value="2d">2 days</option><option value="1w" selected>1 week</option><option value="1m">1 month</option><option value="5m">5 months</option><option value="1y">1 year</option><option value="forever">Forever</option></select>' +
      '<div class="lab">Colour (optional, like #1DA1FF)</div><input id="gs-gcol" placeholder="#1DA1FF">' +
      '<div class="lab">Reason (they see it)</div><input id="gs-reason" placeholder="Why are you giving it?">' +
      '<div class="acts"><button class="btn p" data-gs="grant">Give glow</button></div></div>';
    function block(title, kind) {
      var list = D.users.filter(function (u) { return u.kind === kind || (kind === 'paid' && u.kind === 'mixed'); });
      var r = '<div class="box" style="margin-bottom:12px"><b>' + title + ' (' + list.length + ')</b>';
      if (!list.length) return r + '<div class="mut">Nobody.</div></div>';
      return r + list.map(function (u) {
        return '<div style="padding:8px 0;border-top:1px solid #eee"><span style="display:inline-block;width:14px;height:14px;border-radius:50%;background:' + esc(u.color || '#1DA1FF') + ';vertical-align:middle"></span> <b>@' + esc(u.username || '?') + '</b> <span class="sub">' + esc(u.email || '') + '</span>' +
          '<div class="sub">' + u.places.map(function (p) { return esc(p.place) + ': ' + (p.forever ? 'forever' : p.days_left + ' day(s) left') + ' (' + p.source + (p.reason ? ', ' + esc(p.reason) : '') + ')'; }).join(' | ') + '</div>' +
          (kind === 'free' ? '<div class="acts"><button class="btn d" data-gs="revoke" data-id="' + esc(u.user_id) + '">Remove free glow</button></div>' : '') + '</div>';
      }).join('') + '</div>';
    }
    h += block('Got it free', 'free') + block('Paid for it', 'paid');
    h += '<div class="box"><b>Problems reported (shake to report)</b>' + (D.reports.length ? D.reports.map(function (r) { return '<div style="padding:8px 0;border-top:1px solid #eee"><b>@' + esc(r.username || '?') + '</b> <span class="sub">' + esc(r.reason) + '</span><div>' + esc(r.message) + '</div><div class="acts"><button class="btn s" data-gs="done" data-id="' + esc(r.id) + '">Mark done</button></div></div>'; }).join('') : '<div class="mut">No reports.</div>') + '</div>';
    root.innerHTML = h;
  }
  function val(k) { var e = document.getElementById('gs-' + k); return e ? (e.type === 'checkbox' ? e.checked : e.value) : ''; }
  function load() { C.hq('/gs').then(function (j) { D = j; paint(); }).catch(C.fail); }
  var t = null;
  function onInput(e) {
    if (!e.target || e.target.id !== 'gs-q') return;
    clearTimeout(t); var q = e.target.value;
    t = setTimeout(function () {
      C.hq('/gs/find?q=' + encodeURIComponent(q)).then(function (j) {
        var el = document.getElementById('gs-res'); if (!el) return;
        el.innerHTML = (j.users || []).map(function (u) { return '<div><button class="btn s" data-gs="pick" data-id="' + esc(u.id) + '" data-u="' + esc(u.username) + '" data-e="' + esc(u.email || '') + '">@' + esc(u.username) + '</button> <span class="sub">' + esc(u.name) + ' ' + esc(u.email || '') + '</span></div>'; }).join('') || '<div class="mut">No match.</div>';
      }).catch(function () { });
    }, 300);
  }
  function onClick(e) {
    var b = e.target.closest ? e.target.closest('[data-gs]') : null; if (!b) return;
    var a = b.getAttribute('data-gs');
    if (a === 'save') {
      var body = {}; ['price_profile', 'price_reels', 'price_comments', 'price_feed', 'price_all', 'discount_pct', 'discount_label', 'discount_until', 'colors_mode', 'colors_list', 'days_per_purchase'].forEach(function (k) { body[k] = val(k); });
      body.gs_on = val('gs_on'); body.search_glow = val('search_glow');
      C.hq('/gs', 'POST', body).then(function () { C.toast('Saved. The app follows it straight away.'); load(); }).catch(C.fail);
    } else if (a === 'pick') {
      picked = { id: b.getAttribute('data-id'), username: b.getAttribute('data-u'), email: b.getAttribute('data-e') }; paint();
    } else if (a === 'grant') {
      if (!picked) return C.toast('Pick a person first.');
      var pl = Array.prototype.map.call(document.querySelectorAll('.gs-gp:checked'), function (x) { return x.value; });
      C.hq('/gs/grant', 'POST', { user_id: picked.id, places: pl, duration: val('dur'), color: val('gcol'), reason: val('reason') }).then(function () { C.toast('Glow given. They were notified.'); picked = null; load(); }).catch(C.fail);
    } else if (a === 'revoke') {
      var id = b.getAttribute('data-id');
      C.form('Remove free glow', 'They get a notification with your reason.', [{ name: 'reason', label: 'Reason', type: 'text' }], 'Remove', function (f) {
        C.hq('/gs/revoke', 'POST', { user_id: id, reason: f.reason }).then(function () { C.toast('Removed.'); C.closeSheet(); load(); }).catch(C.fail);
      }, true);
    } else if (a === 'done') {
      C.hq('/gs/report-done', 'POST', { id: b.getAttribute('data-id') }).then(load).catch(C.fail);
    }
  }
  window.__gsRender = function (r, ctx) {
    C = ctx; root = r;
    if (!root.__gs) { root.__gs = 1; root.addEventListener('click', onClick); root.addEventListener('input', onInput); }
    load();
  };
})();
