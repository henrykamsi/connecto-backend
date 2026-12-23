/* Money dashboard page. window.__mnRender(root, ctx) */
(function () {
  var C = null, D = null, root = null, W = null;
  function esc(s) { return C.esc(s); }
  function n(v) { return Number(v || 0).toLocaleString(); }
  function fld(k, label, hint) {
    return '<div class="lab">' + label + '</div><input id="mn-' + k + '" value="' + esc(D.settings[k]) + '">' + (hint ? '<div class="sub">' + hint + '</div>' : '');
  }
  function load() {
    root.innerHTML = '<div class="mut">Loading...</div>';
    Promise.all([C.hq('/money'), C.hq('/money/withdrawals')]).then(function (r) { D = r[0]; W = r[1].items || []; paint(); }).catch(C.fail);
  }
  function paint() {
    var T = D.totals, S = D.settings, h = '';
    h += '<div class="box" style="margin-bottom:14px"><b>Overview</b><div class="sub" style="margin-top:6px">' +
      'Wallets: <b>' + n(T.wallets) + '</b><br>Creators can withdraw now: <b>N' + n(T.available_ngn) + '</b><br>Still pending (waiting days): <b>N' + n(T.pending_ngn) + '</b><br>' +
      'Withdrawals waiting for you: <b>' + n(T.withdrawals_pending) + '</b> (N' + n(T.withdrawals_pending_ngn) + ')<br>' +
      'Stars paid: <b>' + n(T.stars_paid) + '</b>, total N' + n(T.stars_gross_ngn) + ', your share N' + n(T.stars_platform_ngn) + '<br>' +
      'Ad views: <b>' + n(T.adrev_views_all) + '</b>, counted for creators <b>' + n(T.adrev_views_counted) + '</b>, paid out N' + n(T.adrev_paid_ngn) + '</div></div>';

    h += '<div class="box" style="margin-bottom:14px"><b>Switches</b>';
    h += '<label style="display:block;margin:8px 0"><input type="checkbox" id="mn-adrev_on"' + (S.adrev_on === '1' ? ' checked' : '') + '> Ad Revenue is ON for everyone</label>';
    h += '<label style="display:block;margin:8px 0"><input type="checkbox" id="mn-stars_on"' + (S.stars_on === '1' ? ' checked' : '') + '> Stars is ON for everyone</label>';
    h += fld('unavailable_message', 'Message shown when a feature is off', 'Shown in the app as "Currently not available".') + '</div>';

    h += '<div class="box" style="margin-bottom:14px"><b>Ad Revenue settings</b>';
    h += fld('adrev_pay_ngn', 'Naira paid to the creator for each counted ad view', 'Whole naira only.');
    h += fld('adrev_user_pct', 'Percent of views counted for creators (0-100)', 'The rest stays with Connecto. 90 means 9 of every 10 views pay the creator.');
    h += fld('adrev_hold_days', 'Days money stays pending before it can be withdrawn', '0 means it can be withdrawn at once.');
    h += fld('adrev_view_gap_sec', 'Seconds a person must wait between two ads', 'Use 15 to match the Watch Ad countdown.');
    h += fld('adrev_daily_cap', 'Most ad views one person can give one creator per day') + '</div>';

    h += '<div class="box" style="margin-bottom:14px"><b>Stars settings</b>';
    h += fld('stars_packages', 'Stars amounts in naira, separated by commas', 'Example: 500,850,1500,2400');
    h += fld('stars_fee_pct', 'Percent Connecto keeps (0-100)');
    h += fld('stars_hold_days', 'Days a Stars payment stays pending', '0 means available at once.') + '</div>';

    h += '<div class="box" style="margin-bottom:14px"><b>Withdrawals</b>';
    h += fld('withdraw_threshold', 'Smallest amount a creator can withdraw (naira)') +
      '<div class="acts" style="margin-top:12px"><button class="btn p" data-mn="save">Save all settings</button></div></div>';

    h += '<div class="box" style="margin-bottom:14px"><b>Withdrawal requests</b><div class="sub">Pay automatically through Squad, or pay from your own bank and tap "I have paid".</div>';
    if (!W.length) h += '<div class="mut" style="margin-top:8px">No requests yet.</div>';
    W.forEach(function (w) {
      var col = w.status === 'approved' ? '#31A24C' : w.status === 'declined' ? '#E41E3F' : '#F5A623';
      h += '<div style="border-top:1px solid #8883;margin-top:10px;padding-top:10px"><b>N' + n(w.amount_ngn) + '</b> <span style="color:' + col + ';font-weight:700">' + esc(w.status) + '</span><div class="sub">@' + esc(w.username || '') + ' - ' + esc(w.account_name || '') + '<br>Bank code ' + esc(w.bank_code) + ', account ' + esc(w.account_number) + '<br>' + esc(w.created_at) + '</div>';
      if (w.status === 'pending') h += '<div class="acts" style="margin-top:8px"><button class="btn p" data-mn="auto" data-id="' + esc(w.id) + '">Pay with Squad</button><button class="btn" data-mn="manual" data-id="' + esc(w.id) + '">I have paid</button><button class="btn d" data-mn="decline" data-id="' + esc(w.id) + '">Decline</button></div>';
      h += '</div>';
    });
    h += '</div>';

    h += '<div class="box" style="margin-bottom:14px"><b>Switch off one creator</b><div class="sub">Their Stars or Ad Revenue shows "Currently not available".</div>';
    h += '<div class="lab">Username</div><input id="mn-bu"><div class="lab">Which one</div><select id="mn-bf"><option value="adrev">Ad Revenue</option><option value="stars">Stars</option></select>';
    h += '<div class="acts" style="margin-top:10px"><button class="btn d" data-mn="block">Switch off</button><button class="btn" data-mn="unblock">Switch back on</button></div>';
    (D.blocks || []).forEach(function (b) { h += '<div class="sub" style="margin-top:6px">@' + esc(b.username || b.user_id) + ' - ' + (b.feature === 'stars' ? 'Stars' : 'Ad Revenue') + ' is off</div>'; });
    h += '</div>';

    h += '<div class="box" style="margin-bottom:14px"><b>Squad (GTCO) keys</b><div class="sub" id="mn-sq">Loading...</div>';
    h += '<div class="lab">Secret key</div><input id="mn-sk" type="password" autocomplete="off" placeholder="Paste the secret key"><div class="lab">Public key</div><input id="mn-pk" autocomplete="off" placeholder="Paste the public key"><div class="lab">Merchant ID (needed to pay withdrawals, shown in your Squad dashboard)</div><input id="mn-mid" autocomplete="off" placeholder="Example: SBN1EBZEQ8">';
    h += '<div class="acts" style="margin-top:10px"><button class="btn p" data-mn="sqsave">Save keys</button><button class="btn" data-mn="sqtest">Test connection</button></div><div id="mn-sqres" class="sub" style="margin-top:8px"></div></div>';
    h += '<div class="box" style="margin-bottom:14px"><b>Account lookup</b><div class="sub">Choose a bank and type an account number. Squad shows the account holder name.</div><div class="lab">Bank</div><select id="mn-lb"><option value="">Loading banks...</option></select><div class="lab">Account number</div><input id="mn-la" inputmode="numeric" maxlength="10"><div class="acts" style="margin-top:10px"><button class="btn p" data-mn="lookup">Look up</button></div><div id="mn-lres" style="margin-top:10px;font-weight:700"></div></div>';
    root.innerHTML = h;
    loadSquad();
  }

  function loadSquad() {
    C.hq('/money/squad').then(function (j) {
      var e = document.getElementById('mn-sq'); if (!e) return;
      e.innerHTML = (j.has_secret ? 'Secret key saved: <b>' + esc(j.secret_preview) + '</b>' : '<span class="bad">No secret key saved yet.</span>') + '<br>' + (j.has_public ? 'Public key saved: <b>' + esc(j.public_preview) + '</b>' : 'No public key saved.') + '<br>' + (j.has_merchant ? 'Merchant ID saved: <b>' + esc(j.merchant_preview) + '</b>' : 'No Merchant ID saved.') + '<br>Mode: <b>' + (j.live ? 'LIVE' : 'SANDBOX') + '</b><br>Webhook address to give Squad:<br><b style="word-break:break-all">' + esc(j.webhook_url) + '</b>' + (j.encryption_ready ? '' : '<br><span class="bad">CONTROL_ENCRYPTION_KEY is missing on Render.</span>');
    }).catch(function () { });
    C.hq('/money/banks').then(function (j) {
      var s = document.getElementById('mn-lb'); if (!s) return;
      s.innerHTML = '<option value="">Select bank</option>' + (j.banks || []).map(function (b) { return '<option value="' + esc(b.code) + '">' + esc(b.name) + '</option>'; }).join('');
    }).catch(function () { var s = document.getElementById('mn-lb'); if (s) s.innerHTML = '<option value="">Banks not available - save and test your keys first</option>'; });
  }
  function val(id) { var e = document.getElementById(id); return e ? e.value : ''; }
  function chk(id) { var e = document.getElementById(id); return e && e.checked ? '1' : '0'; }
  function act(id, a, title, text, danger) {
    C.confirmBox(title, text, 'Yes', function () {
      C.hq('/money/withdrawals/' + id + '/' + a, 'POST', {}).then(function () { C.toast('Done'); load(); }).catch(function (e) { C.fail(e); load(); });
    }, !!danger);
  }
  function onClick(e) {
    var b = e.target.closest ? e.target.closest('[data-mn]') : null; if (!b) return;
    var a = b.getAttribute('data-mn'), id = b.getAttribute('data-id');
    if (a === 'save') {
      var body = { adrev_on: chk('mn-adrev_on'), stars_on: chk('mn-stars_on') };
      ['unavailable_message', 'adrev_pay_ngn', 'adrev_user_pct', 'adrev_hold_days', 'adrev_view_gap_sec', 'adrev_daily_cap', 'stars_packages', 'stars_fee_pct', 'stars_hold_days', 'withdraw_threshold'].forEach(function (k) { body[k] = val('mn-' + k); });
      C.hq('/money/settings', 'POST', body).then(function () { C.toast('Saved'); load(); }).catch(C.fail);
    } else if (a === 'auto') act(id, 'auto', 'Pay with Squad?', 'Squad sends the money to the creator bank account now.');
    else if (a === 'manual') act(id, 'manual', 'Mark as paid?', 'Only do this after you really sent the money yourself.');
    else if (a === 'decline') act(id, 'decline', 'Decline this request?', 'The money goes back to the creator wallet.', true);
    else if (a === 'sqsave') {
      C.hq('/money/squad', 'POST', { secretKey: val('mn-sk'), publicKey: val('mn-pk'), merchantId: val('mn-mid') }).then(function () { C.toast('Keys saved'); document.getElementById('mn-sk').value = ''; loadSquad(); }).catch(C.fail);
    } else if (a === 'sqtest') {
      var r1 = document.getElementById('mn-sqres'); r1.textContent = 'Testing...';
      C.hq('/money/squad/test', 'POST', {}).then(function (j) { r1.innerHTML = (j.ok ? '<span style="color:#31A24C">' : '<span class="bad">') + esc(j.message) + '</span>'; loadSquad(); }).catch(C.fail);
    } else if (a === 'lookup') {
      var r2 = document.getElementById('mn-lres'); r2.textContent = 'Looking up...';
      C.hq('/money/lookup', 'POST', { bank_code: val('mn-lb'), account_number: val('mn-la') }).then(function (j) { r2.innerHTML = '<span style="color:#31A24C">' + esc(j.account_name || 'No name returned') + '</span>'; }).catch(function (e) { r2.innerHTML = '<span class="bad">' + esc(e.message || 'Failed') + '</span>'; });
    }
    else if (a === 'block' || a === 'unblock') {
      C.hq('/money/block', 'POST', { username: val('mn-bu'), feature: val('mn-bf'), on: a === 'block' }).then(function () { C.toast('Saved'); load(); }).catch(C.fail);
    }
  }
  window.__mnRender = function (r, ctx) {
    C = ctx; root = r;
    if (root.__mnBound !== true) { root.__mnBound = true; root.addEventListener('click', onClick); }
    load();
  };
})();
