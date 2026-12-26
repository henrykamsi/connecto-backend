/* Payouts page for the dashboard. window.__poRender(root, ctx) */
(function () {
  var C = null, D = null, root = null;
  function esc(s) { return C.esc(s == null ? '' : s); }
  function naira(n) { return '\u20A6' + Number(n || 0).toLocaleString('en-NG'); }
  function when(s) { if (!s) return ''; var d = new Date(String(s).indexOf('T') > 0 || String(s).indexOf('Z') > 0 ? s : String(s).replace(' ', 'T') + 'Z'); return isNaN(d) ? esc(s) : d.toLocaleString(); }
  function tag(st) { return st === 'approved' ? '<span class="tag g">APPROVED</span>' : st === 'declined' ? '<span class="tag r">DECLINED</span>' : '<span class="tag y">PENDING</span>'; }
  function sw(k, label, hint) { return '<label style="display:block;margin:10px 0"><input type="checkbox" id="po-' + k + '"' + (D.settings[k] === '1' ? ' checked' : '') + '> <b>' + label + '</b>' + (hint ? '<div class="sub">' + hint + '</div>' : '') + '</label>'; }
  function fld(k, label, hint) { return '<div class="lab">' + label + '</div><input id="po-' + k + '" value="' + esc(D.settings[k]) + '">' + (hint ? '<div class="sub">' + hint + '</div>' : ''); }

  function wdCard(w) {
    return '<div class="box" style="margin-bottom:10px">' +
      '<div><b>' + esc(w.user_name || w.username) + '</b> <span class="sub">@' + esc(w.username) + '</span> ' + tag(w.status) + '</div>' +
      '<div class="sub">Pay to: <b>' + esc(w.account_name) + '</b> | ' + esc(w.bank_name) + ' | <b>' + esc(w.account_number) + '</b></div>' +
      '<div class="sub">Email: ' + esc(w.email) + ' | Reference: ' + esc(w.reference) + ' | ' + when(w.created_at) + '</div>' +
      '<div style="margin:6px 0">Requested ' + naira(w.amount_ngn) + ' | App fee ' + naira(w.fee_ngn) + ' | <b>Pay the user ' + naira(w.net_ngn) + '</b></div>' +
      (w.status === 'pending' ? '<div class="acts"><button class="btn p" data-po="approve" data-id="' + esc(w.id) + '">Approve (I paid)</button><button class="btn d" data-po="decline" data-id="' + esc(w.id) + '">Decline</button></div>' : '<div class="sub">Handled ' + when(w.processed_at) + '</div>') +
      '</div>';
  }
  function paint() {
    var pend = D.withdrawals.filter(function (w) { return w.status === 'pending'; });
    var done = D.withdrawals.filter(function (w) { return w.status !== 'pending'; });
    var h = '<div class="box" style="margin-bottom:14px"><b>Withdrawals waiting for you</b> <span class="tag y">' + pend.length + '</span>' +
      '<div class="sub">Pay the person yourself from your bank app, then tap Approve. The user then gets a success receipt. Decline gives the money back but keeps the fee.</div></div>';
    h += pend.length ? pend.map(wdCard).join('') : '<div class="mut" style="margin-bottom:14px">Nothing waiting.</div>';

    h += '<div class="box" style="margin:14px 0"><b>Payout rules</b>' +
      sw('payout_on', 'Withdrawals and payout settings are ON', 'Off: users cannot save a payout account or withdraw.') +
      fld('withdraw_fee_pct', 'App processing fee (percent)', 'Taken from the amount the user withdraws. For example 5 means a N10,000 withdrawal pays the user N9,500. Shown to the user before they confirm.') +
      fld('payout_max_default', 'Payout accounts each user may save', 'Normally 1. To give one person more, use the box below.') +
      '<div class="lab">Banks users can choose (one per line: Bank name|code)</div><textarea id="po-payout_banks" rows="9" style="width:100%">' + esc(D.settings.payout_banks) + '</textarea>' +
      '<div class="sub">The smallest withdrawal is set in Money as the withdrawal threshold (now ' + naira(D.threshold_ngn) + ').</div>' +
      '<div class="acts"><button class="btn p" data-po="save">Save</button></div></div>';

    h += '<div class="box" style="margin-bottom:14px"><b>Let one user save more accounts</b>' +
      '<div class="sub">Type the username and how many accounts they may save.</div>' +
      '<div class="acts"><button class="btn" data-po="limit">Set for a user</button></div>';
    if (D.limits.length) h += '<div style="margin-top:8px">' + D.limits.map(function (l) { return '<div class="sub">@' + esc(l.username) + ': up to <b>' + esc(l.max_accounts) + '</b> <button class="btn s" data-po="unlimit" data-id="' + esc(l.user_id) + '">Reset to normal</button></div>'; }).join('') + '</div>';
    h += '</div>';

    h += '<div class="box" style="margin-bottom:14px"><b>Saved payout accounts</b><div class="sub">Remove one so the user can save a new account.</div>' +
      (D.accounts.length ? D.accounts.map(function (a) { return '<div style="padding:8px 0;border-top:1px solid #eee"><b>' + esc(a.account_name) + '</b> <span class="sub">@' + esc(a.username) + '</span><div class="sub">' + esc(a.bank_name) + ' | ' + esc(a.account_number) + ' | ' + esc(a.email) + '</div><button class="btn s d" data-po="remove" data-id="' + esc(a.id) + '">Remove</button></div>'; }).join('') : '<div class="mut">None yet.</div>') + '</div>';

    h += '<div class="box"><b>Handled withdrawals</b>' + (done.length ? done.slice(0, 40).map(function (w) { return '<div style="padding:8px 0;border-top:1px solid #eee">' + tag(w.status) + ' <b>@' + esc(w.username) + '</b> ' + naira(w.amount_ngn) + ' (fee ' + naira(w.fee_ngn) + ', user ' + naira(w.net_ngn) + ') <span class="sub">' + esc(w.bank_name) + ' ' + esc(w.account_number) + ' | ' + when(w.processed_at || w.created_at) + '</span></div>'; }).join('') : '<div class="mut">None yet.</div>') + '</div>';
    root.innerHTML = h;
  }
  function load() { root.innerHTML = '<div class="mut">Loading...</div>'; C.hq('/payouts').then(function (j) { D = j; paint(); }).catch(C.fail); }
  function v(k) { var e = document.getElementById('po-' + k); return e ? (e.type === 'checkbox' ? e.checked : e.value) : ''; }
  function save() {
    C.hq('/payouts/save', 'POST', { payout_on: v('payout_on'), withdraw_fee_pct: v('withdraw_fee_pct'), payout_max_default: v('payout_max_default'), payout_banks: v('payout_banks') })
      .then(function () { C.toast('Saved.'); load(); }).catch(C.fail);
  }
  function decide(id, action) {
    var w = D.withdrawals.filter(function (x) { return x.id === id; })[0]; if (!w) return;
    if (action === 'approve') C.confirmBox('Approve this withdrawal?', 'Only approve after you have paid <b>' + esc(naira(w.net_ngn)) + '</b> to <b>' + esc(w.account_name) + '</b> (' + esc(w.bank_name) + ' ' + esc(w.account_number) + '). The user will get a success receipt.', 'Approve', function () { C.hq('/payouts/decide', 'POST', { id: id, action: 'approve' }).then(function () { C.toast('Approved.'); C.closeSheet(); load(); }).catch(C.fail); });
    else C.confirmBox('Decline this withdrawal?', 'The user gets ' + esc(naira(w.net_ngn)) + ' back in their wallet. The fee of ' + esc(naira(w.fee_ngn)) + ' is not refunded.', 'Decline', function () { C.hq('/payouts/decide', 'POST', { id: id, action: 'decline' }).then(function () { C.toast('Declined and refunded.'); C.closeSheet(); load(); }).catch(C.fail); }, true);
  }
  window.__poRender = function (r, ctx) {
    root = r; C = ctx;
    if (!r.__poBound) {
      r.__poBound = true;
      r.addEventListener('click', function (e) {
        var t = e.target.closest('[data-po]'); if (!t) return;
        var a = t.getAttribute('data-po'), id = t.getAttribute('data-id');
        if (a === 'save') save();
        else if (a === 'approve' || a === 'decline') decide(id, a);
        else if (a === 'remove') C.confirmBox('Remove this payout account?', 'The user can then save a new one.', 'Remove', function () { C.hq('/payouts/account/remove', 'POST', { id: id }).then(function () { C.toast('Removed.'); C.closeSheet(); load(); }).catch(C.fail); }, true);
        else if (a === 'unlimit') C.hq('/payouts/limit', 'POST', { clear: true, user_id: id }).then(function () { C.toast('Back to normal.'); load(); }).catch(C.fail);
        else if (a === 'limit') C.form('More payout accounts', 'Type the username and the number of accounts allowed.', [{ name: 'username', label: 'Username', type: 'text' }, { name: 'max', label: 'Accounts allowed', type: 'number', value: '3' }], 'Save', function (f) { C.hq('/payouts/limit', 'POST', { username: f.username, max: f.max }).then(function () { C.toast('Saved.'); C.closeSheet(); load(); }).catch(C.fail); });
      });
    }
    load();
  };
})();
