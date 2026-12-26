/* Recharge page for the dashboard. window.__rcRender(root, ctx) */
(function () {
  var C = null, root = null;
  var S = { view: 'list', camps: null, form: null, cid: null, group: 'all', q: '', people: null, hits: [] };
  function esc(s) { return C.esc(s == null ? '' : s); }
  function naira(n) { return '\u20A6' + Number(n || 0).toLocaleString('en-NG'); }
  function at(ms) { return ms ? new Date(Number(ms)).toLocaleString() : '-'; }
  function tag(c, t) { return '<span class="tag ' + c + '">' + esc(t) + '</span>'; }
  var GROUPS = [['all', 'Everyone'], ['paid', 'Paid'], ['locked', 'Locked'], ['restricted', 'Restriction mode'], ['never', 'Never opened the app'], ['left', 'Opened payment and left'], ['unlocked', 'Unlocked']];

  function paint(h) { root.innerHTML = h; }

  /* ---------------- list ---------------- */
  function loadList() {
    paint('<div class="mut">Loading...</div>');
    C.hq('/rc/overview').then(function (j) { S.camps = j.campaigns; S.view = 'list'; drawList(); }).catch(C.fail);
  }
  function chip(c, group, label, n) { return '<button class="btn s" data-rc="people" data-id="' + esc(c.id) + '" data-g="' + group + '">' + label + ' <b>' + n + '</b></button> '; }
  function drawList() {
    var h = '<div class="acts" style="margin-bottom:12px"><button class="btn p" data-rc="new">Start a recharge</button></div>';
    h += '<div class="sub" style="margin-bottom:12px">A recharge asks people to pay to keep using the app. Those who skip stay in Restriction Mode (only the feed opens). Once someone pays, Squad confirms it and they are unlocked for good.</div>';
    if (!S.camps.length) h += '<div class="mut">No recharge yet.</div>';
    S.camps.forEach(function (c) {
      var k = c.counts;
      h += '<div class="box" style="margin-bottom:12px"><div><b>' + esc(c.title) + '</b> ' + (c.active ? tag('g', 'ACTIVE') : tag('', 'ENDED')) + ' <span class="sub">' + naira(c.amount_ngn) + ' | ' + (c.scope === 'all' ? 'All users' : 'Chosen users') + ' | ' + (c.allow_skip ? 'Skip allowed' : 'No skip') + '</span></div>' +
        '<div class="sub">Started ' + at(c.created_ms) + (c.expires_ms ? ' | ' + (c.active ? 'unlocks by itself at ' : 'ended ') + at(c.active ? c.expires_ms : (c.ended_ms || c.expires_ms)) : ' | no end time, they must pay') + '</div>' +
        '<div style="margin:8px 0">Collected <b>' + naira(c.collected_ngn) + '</b> from <b>' + k.paid + '</b> of <b>' + k.total + '</b> people</div><div>' +
        chip(c, 'paid', 'Paid', k.paid) + chip(c, 'locked', 'Locked', k.locked) + chip(c, 'restricted', 'Restriction mode', k.restricted) + chip(c, 'never', 'Never opened', k.never_opened) + chip(c, 'left', 'Opened payment and left', k.left) + chip(c, 'unlocked', 'Unlocked', k.unlocked) + '</div>' +
        '<div class="acts" style="margin-top:8px"><button class="btn" data-rc="people" data-id="' + esc(c.id) + '" data-g="all">See people</button>' + (c.active ? '<button class="btn d" data-rc="end" data-id="' + esc(c.id) + '">End and unlock everyone</button>' : '') + '</div></div>';
    });
    paint(h);
  }

  /* ---------------- start a recharge ---------------- */
  function newForm() { S.form = { scope: 'users', users: [], amount: '', title: 'Recharge', value: '', unit: 'hours', skip: true, notify: true }; S.hits = []; drawForm(); }
  function drawForm() {
    var f = S.form;
    var h = '<div class="acts" style="margin-bottom:10px"><button class="btn" data-rc="back">Back</button></div><div class="box"><b>Start a recharge</b>' +
      '<div class="lab">Who must pay</div><select id="rc-scope"><option value="users"' + (f.scope === 'users' ? ' selected' : '') + '>Chosen users</option><option value="all"' + (f.scope === 'all' ? ' selected' : '') + '>All users</option></select>';
    if (f.scope === 'users') {
      h += '<div class="lab">Find a user by name, username or email</div><input id="rc-find" placeholder="Type to search" autocomplete="off">';
      h += '<div id="rc-hits">' + S.hits.map(function (u) { return '<div class="sub" style="padding:6px 0;border-top:1px solid #eee"><b>' + esc(u.name) + '</b> @' + esc(u.username) + ' | ' + esc(u.email) + ' <button class="btn s" data-rc="addu" data-u="' + esc(u.username || u.email) + '">Add</button></div>'; }).join('') + '</div>';
      h += '<div style="margin-top:8px">' + (f.users.length ? f.users.map(function (u) { return '<span class="tag">' + esc(u) + ' <a href="#" data-rc="remu" data-u="' + esc(u) + '">x</a></span> '; }).join('') : '<span class="sub">No one added yet.</span>') + '</div>';
    } else h += '<div class="sub" style="margin-top:6px">This locks the app for every user, including people who join later. Try it on one user first.</div>';
    h += '<div class="lab">Amount to pay (naira)</div><input id="rc-amount" type="number" value="' + esc(f.amount) + '">' +
      '<div class="lab">Title (they see it in notifications)</div><input id="rc-title" value="' + esc(f.title) + '">' +
      '<div class="lab">Unlock by itself after (optional, leave empty so they must pay)</div><input id="rc-value" type="number" value="' + esc(f.value) + '" placeholder="Example: 3">' +
      '<select id="rc-unit">' + [['minutes', 'Minutes'], ['hours', 'Hours'], ['days', 'Days'], ['weeks', 'Weeks']].map(function (o) { return '<option value="' + o[0] + '"' + (f.unit === o[0] ? ' selected' : '') + '>' + o[1] + '</option>'; }).join('') + '</select>' +
      '<label style="display:block;margin:10px 0"><input type="checkbox" id="rc-skip"' + (f.skip ? ' checked' : '') + '> Let them skip into Restriction Mode</label>' +
      '<label style="display:block;margin:10px 0"><input type="checkbox" id="rc-notify"' + (f.notify ? ' checked' : '') + '> Send a notification now</label>' +
      '<div class="acts"><button class="btn p" data-rc="start">Lock and ask for payment</button></div></div>';
    paint(h);
    var inp = document.getElementById('rc-find');
    if (inp) inp.addEventListener('input', function () {
      var q = inp.value; if (q.length < 2) { S.hits = []; document.getElementById('rc-hits').innerHTML = ''; return; }
      clearTimeout(S.t); S.t = setTimeout(function () { C.hq('/rc/find?q=' + encodeURIComponent(q)).then(function (j) { S.hits = j.users; var hh = document.getElementById('rc-hits'); if (hh) hh.innerHTML = S.hits.map(function (u) { return '<div class="sub" style="padding:6px 0;border-top:1px solid #eee"><b>' + esc(u.name) + '</b> @' + esc(u.username) + ' | ' + esc(u.email) + ' <button class="btn s" data-rc="addu" data-u="' + esc(u.username || u.email) + '">Add</button></div>'; }).join(''); }).catch(C.fail); }, 250);
    });
  }
  function readForm() {
    var f = S.form, g = function (i) { var e = document.getElementById(i); return e ? e.value : ''; };
    f.scope = g('rc-scope') || f.scope; f.amount = g('rc-amount'); f.title = g('rc-title'); f.value = g('rc-value'); f.unit = g('rc-unit') || f.unit;
    f.skip = !!(document.getElementById('rc-skip') || {}).checked; f.notify = !!(document.getElementById('rc-notify') || {}).checked;
  }
  function start() {
    readForm(); var f = S.form;
    var send = function () {
      C.hq('/rc/create', 'POST', { scope: f.scope, users: f.users.join(' '), amount: f.amount, title: f.title, value: f.value, unit: f.unit, allow_skip: f.skip, notify: f.notify, confirm_all: f.scope === 'all' })
        .then(function (j) { C.toast('Started for ' + j.targeted + ' people.'); C.closeSheet(); loadList(); }).catch(C.fail);
    };
    if (f.scope === 'all') C.confirmBox('Lock the app for everyone?', 'Every user will see "PAY TO CONTINUE USING THE APP." for ' + naira(f.amount) + '. You can end it at any time.', 'Lock for everyone', send, true);
    else send();
  }

  /* ---------------- people ---------------- */
  function loadPeople() {
    C.hq('/rc/people?id=' + encodeURIComponent(S.cid) + '&group=' + encodeURIComponent(S.group) + '&q=' + encodeURIComponent(S.q)).then(function (j) { S.people = j.people; S.view = 'people'; drawPeople(); }).catch(C.fail);
  }
  function drawPeople() {
    var c = (S.camps || []).filter(function (x) { return x.id === S.cid; })[0];
    var h = '<div class="acts" style="margin-bottom:10px"><button class="btn" data-rc="back">Back</button></div><div class="box" style="margin-bottom:12px"><b>' + esc(c ? c.title : 'Recharge') + '</b>' +
      '<div style="margin:8px 0">' + GROUPS.map(function (g) { return '<button class="btn' + (S.group === g[0] ? ' p' : ' s') + '" data-rc="grp" data-g="' + g[0] + '">' + g[1] + '</button> '; }).join('') + '</div>' +
      '<input id="rc-q" placeholder="Search by name, username or email" value="' + esc(S.q) + '"><div class="acts"><button class="btn" data-rc="psearch">Search</button></div></div>';
    h += S.people.length ? S.people.map(function (p) {
      var st = p.status === 'paid' ? tag('g', 'PAID') : p.status === 'locked' ? tag('r', 'LOCKED') : p.status === 'restricted' ? tag('y', 'RESTRICTION MODE') : tag('', p.status === 'expired' ? 'UNLOCKED BY TIME' : 'UNLOCKED');
      var open = p.status === 'locked' || p.status === 'restricted';
      return '<div class="box" style="margin-bottom:8px"><div><b>' + esc(p.name) + '</b> <span class="sub">@' + esc(p.username) + ' | ' + esc(p.email) + '</span></div><div style="margin:4px 0">' + st +
        (open && p.pay_tapped_ms ? ' ' + tag('y', 'OPENED PAYMENT, NOT PAID') : '') + (open && !p.last_seen_ms ? ' ' + tag('', 'NEVER OPENED THE APP') : '') + '</div>' +
        '<div class="sub">Last in the app: ' + at(p.last_seen_ms) + (p.skipped_ms ? ' | skipped: ' + at(p.skipped_ms) : '') + (p.pay_tapped_ms ? ' | tapped pay: ' + at(p.pay_tapped_ms) : '') + (p.left_ms ? ' | came back unpaid: ' + at(p.left_ms) : '') + (p.paid_ms ? ' | paid: ' + at(p.paid_ms) : '') + '</div>' +
        (open ? '<div class="acts"><button class="btn s" data-rc="unlock" data-u="' + esc(p.username || p.email) + '">Unlock this person</button></div>' : '') + '</div>';
    }).join('') : '<div class="mut">No one here.</div>';
    paint(h);
  }

  window.__rcRender = function (r, ctx) {
    root = r; C = ctx;
    if (!r.__rcBound) {
      r.__rcBound = true;
      r.addEventListener('click', function (e) {
        var t = e.target.closest('[data-rc]'); if (!t) return;
        var a = t.getAttribute('data-rc'), id = t.getAttribute('data-id'), u = t.getAttribute('data-u');
        if (a === 'new') { e.preventDefault(); newForm(); }
        else if (a === 'back') loadList();
        else if (a === 'addu') { readForm(); if (S.form.users.indexOf(u) < 0) S.form.users.push(u); S.hits = []; drawForm(); }
        else if (a === 'remu') { e.preventDefault(); readForm(); S.form.users = S.form.users.filter(function (x) { return x !== u; }); drawForm(); }
        else if (a === 'start') start();
        else if (a === 'people') { S.cid = id; S.group = t.getAttribute('data-g') || 'all'; S.q = ''; loadPeople(); }
        else if (a === 'grp') { S.group = t.getAttribute('data-g'); loadPeople(); }
        else if (a === 'psearch') { S.q = document.getElementById('rc-q').value; loadPeople(); }
        else if (a === 'end') C.confirmBox('End this recharge?', 'Everyone who has not paid is unlocked at once and gets a notification.', 'End and unlock', function () { C.hq('/rc/end', 'POST', { id: id }).then(function (j) { C.toast('Ended. ' + j.unlocked + ' people unlocked.'); C.closeSheet(); loadList(); }).catch(C.fail); }, true);
        else if (a === 'unlock') C.confirmBox('Unlock this person?', 'They can use the app freely and get a notification.', 'Unlock', function () { C.hq('/rc/unlock', 'POST', { id: S.cid, user: u }).then(function () { C.toast('Unlocked.'); C.closeSheet(); loadPeople(); }).catch(C.fail); });
      });
    }
    loadList();
  };
})();
