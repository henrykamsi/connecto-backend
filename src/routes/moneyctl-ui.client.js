/* Money control page for the dashboard. window.__mcRender(root, ctx) */
(function () {
  var C = null, root = null, tab = 'wallets';
  var W = { q: '', filter: 'all', users: null, open: {}, detail: {} };
  var A = null;
  var B = { range: '24h', date: '', q: '', posts: null };
  function esc(s) { return C.esc(s == null ? '' : s); }
  function naira(n) { return '\u20A6' + Number(n || 0).toLocaleString('en-NG'); }
  function when(s) { if (!s) return ''; var d = new Date(String(s).indexOf('T') > 0 || String(s).indexOf('Z') > 0 ? s : String(s).replace(' ', 'T') + 'Z'); return isNaN(d) ? esc(s) : d.toLocaleString(); }
  function left(ms) { var m = Math.max(0, Math.round((ms - Date.now()) / 60000)); if (m < 60) return m + ' min'; var h = Math.floor(m / 60); if (h < 48) return h + ' h ' + (m % 60) + ' min'; return Math.floor(h / 24) + ' days'; }
  function tag(c, t) { return '<span class="tag ' + c + '">' + t + '</span>'; }
  var UNITS = [['minutes', 'Minutes'], ['hours', 'Hours'], ['days', 'Days'], ['weeks', 'Weeks'], ['forever', 'Forever']];

  function shell() {
    var t = function (k, l) { return '<button class="btn' + (tab === k ? ' p' : '') + '" data-mc="tab" data-k="' + k + '">' + l + '</button> '; };
    root.innerHTML = '<div class="acts" style="margin-bottom:12px">' + t('wallets', 'Wallets') + t('ads', 'Ad revenue') + t('bonus', 'Content bonus') + '</div><div id="mc-body"></div>';
    if (tab === 'wallets') loadUsers(); else if (tab === 'ads') loadAds(); else paintBonus();
  }
  function body() { return document.getElementById('mc-body'); }

  /* ------------------------------ wallets ------------------------------ */
  function loadUsers() {
    var b = body(); if (!W.users) b.innerHTML = '<div class="mut">Loading...</div>';
    C.hq('/mc/users?q=' + encodeURIComponent(W.q) + '&filter=' + encodeURIComponent(W.filter)).then(function (j) { W.users = j.users; paintUsers(); }).catch(C.fail);
  }
  function userCard(u) {
    var st = '';
    if (u.frozen) st += tag('r', 'WITHDRAW FROZEN ' + (u.frozen_forever ? 'FOREVER' : 'for ' + left(u.frozen_until_ms))) + ' ';
    if (u.not_payable_ngn > 0) st += tag('y', naira(u.not_payable_ngn) + ' NOT PAYABLE') + ' ';
    if (u.adrev_blocked) st += tag('r', 'AD REVENUE OFF') + ' ';
    var id = esc(u.id);
    var h = '<div class="box" style="margin-bottom:10px"><div><b>' + esc(u.name) + '</b> <span class="sub">@' + esc(u.username) + ' | ' + esc(u.email) + '</span></div>' +
      '<div style="margin:6px 0">Available <b>' + naira(u.available_ngn) + '</b> | Payable <b>' + naira(u.payable_ngn) + '</b> | Not payable <b>' + naira(u.not_payable_ngn) + '</b> | Pending <b>' + naira(u.pending_ngn) + '</b></div>' +
      (st ? '<div style="margin-bottom:6px">' + st + '</div>' : '') +
      '<div class="acts"><button class="btn p" data-mc="add" data-id="' + id + '">Add money</button><button class="btn d" data-mc="remove" data-id="' + id + '">Remove money</button>' +
      (u.frozen ? '<button class="btn" data-mc="unfreeze" data-id="' + id + '">Unfreeze withdrawals</button>' : '<button class="btn" data-mc="freeze" data-id="' + id + '">Freeze withdrawals</button>') +
      '<button class="btn" data-mc="hold" data-id="' + id + '">Not payable</button>' +
      '<button class="btn s" data-mc="detail" data-id="' + id + '">' + (W.open[u.id] ? 'Hide details' : 'Details') + '</button></div>';
    if (W.open[u.id] && W.detail[u.id]) h += detailHtml(W.detail[u.id]);
    return h + '</div>';
  }
  function detailHtml(d) {
    var h = '<div style="margin-top:8px;border-top:1px solid #eee;padding-top:8px"><b>Not payable amounts</b>';
    h += d.holds.length ? d.holds.map(function (x) { return '<div class="sub">' + naira(x.amount_ngn) + ' ' + (Number(x.forever) === 1 ? 'until you release it' : 'payable in ' + left(Number(x.release_ms))) + (x.note ? ' | ' + esc(x.note) : '') + ' <button class="btn s" data-mc="release" data-id="' + esc(x.id) + '">Make payable now</button></div>'; }).join('') : '<div class="sub">None.</div>';
    h += '<div style="margin-top:8px"><b>Recent wallet history</b></div>';
    h += d.transactions.length ? d.transactions.map(function (t) { return '<div class="sub">' + when(t.created_at) + ' | ' + (t.amount_ngn >= 0 ? '+' : '') + naira(t.amount_ngn).replace('\u20A6-', '-\u20A6') + ' | ' + esc(t.description || t.type) + '</div>'; }).join('') : '<div class="sub">None.</div>';
    return h + '</div>';
  }
  function paintUsers() {
    var h = '<div class="box" style="margin-bottom:12px"><div class="lab">Search by name, username or email</div><input id="mc-q" value="' + esc(W.q) + '" placeholder="Type to search, or leave empty to see the list">' +
      '<div class="lab">Show</div><select id="mc-f">' + [['all', 'Everyone'], ['money', 'People who have money'], ['creators', 'Creators']].map(function (o) { return '<option value="' + o[0] + '"' + (W.filter === o[0] ? ' selected' : '') + '>' + o[1] + '</option>'; }).join('') + '</select>' +
      '<div class="acts"><button class="btn p" data-mc="search">Search</button></div></div>';
    h += W.users.length ? W.users.map(userCard).join('') : '<div class="mut">No one found.</div>';
    body().innerHTML = h;
  }
  function refreshOne(id) { W.users = null; loadUsers(); if (W.open[id]) loadDetail(id); }
  function loadDetail(id) { C.hq('/mc/user/' + encodeURIComponent(id)).then(function (j) { W.detail[id] = j; paintUsers(); }).catch(C.fail); }
  function userById(id) { return (W.users || []).filter(function (u) { return u.id === id; })[0]; }

  function money(mode, id) {
    var u = userById(id); var add = mode === 'add';
    C.form((add ? 'Add money to ' : 'Remove money from ') + u.name, 'Available now: <b>' + naira(u.available_ngn) + '</b>. They get a notification with your title, the reason and the amount.',
      [{ name: 'amount', label: 'Amount in naira', type: 'number' }, { name: 'title', label: 'Title', type: 'text', value: add ? 'Money added to your wallet' : 'Wallet adjustment' }, { name: 'reason', label: 'Reason', type: 'textarea', ph: 'Why are you doing this?' }],
      add ? 'Add' : 'Remove', function (f) {
        C.hq('/mc/adjust', 'POST', { user: id, mode: mode, amount: f.amount, title: f.title, reason: f.reason }).then(function () { C.toast(add ? 'Money added.' : 'Money removed.'); C.closeSheet(); refreshOne(id); }).catch(C.fail);
      }, !add);
  }
  function freeze(id) {
    var u = userById(id);
    C.form('Freeze withdrawals for ' + u.name, 'While frozen they see <b>Currently unavailable</b> when they tap Withdraw. Their balance and earnings keep working.',
      [{ name: 'value', label: 'How long (a number)', type: 'number', value: '1' }, { name: 'unit', label: 'Unit', type: 'select', options: UNITS, value: 'days' }, { name: 'reason', label: 'Note for yourself (optional)', type: 'text' }],
      'Freeze', function (f) { C.hq('/mc/freeze', 'POST', { user: id, value: f.value, unit: f.unit, reason: f.reason }).then(function () { C.toast('Frozen.'); C.closeSheet(); refreshOne(id); }).catch(C.fail); }, true);
  }
  function hold(id) {
    var u = userById(id);
    C.form('Make part of ' + u.name + "'s money not payable", 'They still see their available balance, but this part cannot be withdrawn until the time you choose. Payable now: <b>' + naira(u.payable_ngn) + '</b>.',
      [{ name: 'amount', label: 'Amount not payable (naira)', type: 'number' }, { name: 'value', label: 'Becomes payable after (a number)', type: 'number', value: '24' }, { name: 'unit', label: 'Unit', type: 'select', options: UNITS, value: 'hours' }, { name: 'note', label: 'Note for yourself (optional)', type: 'text' }],
      'Save', function (f) { C.hq('/mc/hold', 'POST', { user: id, amount: f.amount, value: f.value, unit: f.unit, note: f.note }).then(function () { C.toast('Saved.'); C.closeSheet(); refreshOne(id); }).catch(C.fail); });
  }

  /* ------------------------------ ad revenue ------------------------------ */
  function loadAds() {
    var b = body(); b.innerHTML = '<div class="mut">Loading...</div>';
    Promise.all([C.hq('/money'), C.hq('/mc/adlog')]).then(function (r) { A = { m: r[0], log: r[1] }; paintAds(); }).catch(C.fail);
  }
  function paintAds() {
    var S = A.m.settings, L = A.log;
    function fld(k, label, hint) { return '<div class="lab">' + label + '</div><input id="ad-' + k + '" value="' + esc(S[k]) + '">' + (hint ? '<div class="sub">' + hint + '</div>' : ''); }
    var h = '<div class="box" style="margin-bottom:12px"><b>Ad revenue</b> ' + (S.adrev_on === '1' ? tag('g', 'ON') : tag('r', 'OFF')) +
      '<div class="sub">The app asks the server before showing the Watch button, so a switch here works straight away, without a new app version.</div>' +
      '<label style="display:block;margin:10px 0"><input type="checkbox" id="ad-adrev_on"' + (S.adrev_on === '1' ? ' checked' : '') + '> <b>Ad revenue is ON for everyone</b></label>' +
      fld('adrev_pay_ngn', 'Pay the creator for each counted view (naira)', 'This is the amount that lands in the creator wallet after a person watches an ad on their profile.') +
      fld('adrev_user_pct', 'Share of views that are counted (percent)', '90 means 9 of every 10 views pay the creator.') +
      fld('adrev_hold_days', 'Days the money stays pending before it becomes available', '0 means the creator can see it as available straight away.') +
      fld('adrev_view_gap_sec', 'Seconds a viewer must wait before the next ad') +
      fld('adrev_daily_cap', 'Most ads one viewer can watch for one creator in a day') +
      '<label style="display:block;margin:10px 0"><input type="checkbox" id="ad-adrev_auto_clear"' + (S.adrev_auto_clear === '1' ? ' checked' : '') + '> <b>Clear old ad analytics automatically</b></label>' +
      fld('adrev_keep_days', 'Days to keep ad analytics', 'Ad views older than this are deleted by themselves (7 = a week). The creator numbers in the app only look back this far. Wallet money is never touched.') +
      fld('unavailable_message', 'Message shown when it is off') +
      '<div class="acts"><button class="btn p" data-mc="adsave">Save</button> <button class="btn d" data-mc="adclear">Clear now</button></div></div>';
    h += '<div class="box" style="margin-bottom:12px"><b>Switch one creator</b><div class="sub">Turn ad revenue off or on for one person only.</div>' +
      '<div class="acts"><button class="btn d" data-mc="creatoroff">Turn off for a creator</button></div>' +
      (L.blocked.length ? L.blocked.map(function (x) { return '<div class="sub">@' + esc(x.username) + ' is OFF' + (x.reason ? ' (' + esc(x.reason) + ')' : '') + ' <button class="btn s" data-mc="creatoron" data-u="' + esc(x.username) + '">Turn back on</button></div>'; }).join('') : '<div class="sub">No creator is switched off.</div>') + '</div>';
    h += '<div class="box" style="margin-bottom:12px"><b>Every try, and what happened</b><div class="sub">If a view does not pay, the reason is here.</div>' +
      ((L.attempts && L.attempts.length) ? L.attempts.map(function (x) { return '<div style="padding:6px 0;border-top:1px solid #eee"><span class="sub">' + when(x.created_at) + '</span> | @' + esc(x.visitor || '?') + ' for ' + esc(x.creator_ref || '?') + ' | ' + (x.code === 'PAID' ? tag('g', 'PAID ' + esc(x.detail || '')) : tag('y', esc(x.code))) + (x.code === 'PAID' ? '' : ' <span class="sub">' + esc(x.detail || '') + '</span>') + '</div>'; }).join('') : '<div class="mut">No tries yet.</div>') + '</div>';
    h += '<div class="box"><b>Recent ad views</b><div class="sub">Today: ' + L.today_views + ' counted views, ' + naira(L.today_paid_ngn) + ' paid to creators.</div>' +
      (L.views.length ? L.views.map(function (x) { return '<div style="padding:6px 0;border-top:1px solid #eee"><span class="sub">' + when(x.created_at) + '</span> | @' + esc(x.visitor) + ' watched for @' + esc(x.creator) + ' | ' + (Number(x.counted) ? tag('g', 'PAID ' + naira(x.amount_ngn)) : tag('y', 'NOT COUNTED')) + '</div>'; }).join('') : '<div class="mut">No views yet.</div>') + '</div>';
    body().innerHTML = h;
  }
  function adv(k) { var e = document.getElementById('ad-' + k); return e ? (e.type === 'checkbox' ? (e.checked ? '1' : '0') : e.value) : ''; }
  function adSave() {
    var b = {}; ['adrev_on', 'adrev_pay_ngn', 'adrev_user_pct', 'adrev_hold_days', 'adrev_view_gap_sec', 'adrev_daily_cap', 'adrev_auto_clear', 'adrev_keep_days', 'unavailable_message'].forEach(function (k) { b[k] = adv(k); });
    C.hq('/money/settings', 'POST', b).then(function () { C.toast('Saved. The app follows it straight away.'); loadAds(); }).catch(C.fail);
  }

  /* ------------------------------ content bonus ------------------------------ */
  function paintBonus() {
    var h = '<div class="box" style="margin-bottom:12px"><b>Content bonus</b><div class="sub">Pick a post or reel and pay the creator extra. They get a notification and see it in the app.</div>' +
      '<div class="lab">Show posts from</div><select id="bn-range">' + [['24h', 'The last 24 hours'], ['today', 'Today'], ['7d', 'The last 7 days'], ['date', 'A day I choose']].map(function (o) { return '<option value="' + o[0] + '"' + (B.range === o[0] ? ' selected' : '') + '>' + o[1] + '</option>'; }).join('') + '</select>' +
      '<div class="lab">Day (only if you chose a day)</div><input id="bn-date" type="date" value="' + esc(B.date) + '">' +
      '<div class="lab">Creator name, username or email (optional)</div><input id="bn-q" value="' + esc(B.q) + '">' +
      '<div class="acts"><button class="btn p" data-mc="bnload">Show posts</button></div></div>';
    if (B.posts) h += B.posts.length ? B.posts.map(function (p) {
      return '<div class="box" style="margin-bottom:10px"><div><b>' + esc(p.creator) + '</b> <span class="sub">@' + esc(p.username) + ' | ' + tag('', p.kind) + ' | ' + when(p.created_at) + '</span></div>' +
        '<div style="margin:4px 0">' + esc(p.snippet || '(no text)') + '</div>' +
        '<div class="sub">Views ' + p.views + ' | Likes ' + p.likes + ' | Comments ' + p.comments + ' | Shares ' + p.shares + (p.bonus_ngn ? ' | Bonus paid ' + naira(p.bonus_ngn) : '') + '</div>' +
        '<div class="acts"><button class="btn p" data-mc="bonus" data-id="' + esc(p.id) + '">Add bonus</button></div></div>';
    }).join('') : '<div class="mut">No posts in that time.</div>';
    body().innerHTML = h;
  }
  function bnLoad() {
    B.range = document.getElementById('bn-range').value; B.date = document.getElementById('bn-date').value; B.q = document.getElementById('bn-q').value;
    if (B.range === 'date' && !B.date) { C.toast('Choose the day first.'); return; }
    C.hq('/mc/posts?range=' + encodeURIComponent(B.range) + '&date=' + encodeURIComponent(B.date) + '&q=' + encodeURIComponent(B.q)).then(function (j) { B.posts = j.posts; paintBonus(); }).catch(C.fail);
  }
  function bonus(id) {
    var p = (B.posts || []).filter(function (x) { return x.id === id; })[0];
    C.form('Bonus for ' + p.creator, 'The amount goes straight into their available balance and shows in their bonus list in the app.', [{ name: 'amount', label: 'Bonus in naira', type: 'number', value: '100' }, { name: 'note', label: 'Message to the creator (optional)', type: 'text' }], 'Add bonus',
      function (f) { C.hq('/mc/bonus', 'POST', { post_id: id, amount: f.amount, note: f.note }).then(function () { C.toast('Bonus added.'); C.closeSheet(); bnLoad(); }).catch(C.fail); });
  }

  /* ------------------------------ clicks ------------------------------ */
  window.__mcRender = function (r, ctx) {
    root = r; C = ctx;
    if (!r.__mcBound) {
      r.__mcBound = true;
      r.addEventListener('click', function (e) {
        var t = e.target.closest('[data-mc]'); if (!t) return;
        var a = t.getAttribute('data-mc'), id = t.getAttribute('data-id');
        if (a === 'tab') { tab = t.getAttribute('data-k'); shell(); }
        else if (a === 'search') { W.q = document.getElementById('mc-q').value; W.filter = document.getElementById('mc-f').value; W.users = null; loadUsers(); }
        else if (a === 'add' || a === 'remove') money(a, id);
        else if (a === 'freeze') freeze(id);
        else if (a === 'unfreeze') C.confirmBox('Unfreeze withdrawals?', 'They can withdraw again straight away.', 'Unfreeze', function () { C.hq('/mc/unfreeze', 'POST', { user: id }).then(function () { C.toast('Unfrozen.'); C.closeSheet(); refreshOne(id); }).catch(C.fail); });
        else if (a === 'hold') hold(id);
        else if (a === 'detail') { W.open[id] = !W.open[id]; if (W.open[id]) loadDetail(id); else paintUsers(); }
        else if (a === 'release') C.hq('/mc/hold/release', 'POST', { id: id }).then(function () { C.toast('Now payable.'); W.users = null; loadUsers(); Object.keys(W.open).forEach(function (k) { if (W.open[k]) loadDetail(k); }); }).catch(C.fail);
        else if (a === 'adsave') adSave();
        else if (a === 'adclear') C.confirmBox('Clear ad analytics now?', 'This deletes the ad view history and the ad money history list for every creator. Wallet balances stay exactly as they are.', 'Clear now', function () { C.hq('/mc/adclear', 'POST', {}).then(function () { C.toast('Cleared.'); C.closeSheet(); loadAds(); }).catch(C.fail); });
        else if (a === 'creatoroff') C.form('Turn off ad revenue for one creator', 'Type their username. Nobody can earn from ads on their profile until you turn it back on.', [{ name: 'username', label: 'Username', type: 'text' }, { name: 'reason', label: 'Note (optional)', type: 'text' }], 'Turn off', function (f) { C.hq('/money/block', 'POST', { username: f.username, feature: 'adrev', on: true, reason: f.reason }).then(function () { C.toast('Off for that creator.'); C.closeSheet(); loadAds(); }).catch(C.fail); }, true);
        else if (a === 'creatoron') C.hq('/money/block', 'POST', { username: t.getAttribute('data-u'), feature: 'adrev', on: false }).then(function () { C.toast('Back on.'); loadAds(); }).catch(C.fail);
        else if (a === 'bnload') bnLoad();
        else if (a === 'bonus') bonus(id);
      });
    }
    shell();
  };
})();
