(function () {
  'use strict';
  var HQ = '/api/v1/hq', CTRL = '/control-api';
  var TOK = ''; try { TOK = sessionStorage.getItem('ctok') || ''; } catch (e) {}
  var app = document.getElementById('app'), modal = document.getElementById('modal'), sheet = document.getElementById('sheet'), toastEl = document.getElementById('toast');
  var S = { tab: 'overview', users: { q: '', filter: 'all', page: 0 }, posts: { q: '', filter: 'recent', page: 0 }, reports: { status: 'pending' }, admin: null };
  var formCb = null;

  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
  function n(v) { v = Number(v) || 0; if (v >= 1e6) return (v / 1e6).toFixed(1).replace(/\.0$/, '') + 'M'; if (v >= 1e4) return (v / 1e3).toFixed(1).replace(/\.0$/, '') + 'K'; return String(v); }
  function when(t) { if (!t) return 'never'; var d = new Date(/Z|\+/.test(String(t)) ? t : String(t).replace(' ', 'T') + 'Z'); if (isNaN(d)) return String(t); var s = (Date.now() - d.getTime()) / 1000; if (s < 60) return 'just now'; if (s < 3600) return Math.floor(s / 60) + 'm ago'; if (s < 86400) return Math.floor(s / 3600) + 'h ago'; if (s < 2592000) return Math.floor(s / 86400) + 'd ago'; return d.toLocaleDateString(); }
  function toast(m) { toastEl.textContent = m; toastEl.style.display = 'block'; clearTimeout(toast.t); toast.t = setTimeout(function () { toastEl.style.display = 'none'; }, 2600); }
  function nm(u) { var x = ((u.first_name || '') + ' ' + (u.surname || '')).trim(); return x || u.username || u.email || String(u.id || '').slice(0, 8); }

  function call(base, path, method, body) {
    var o = { method: method || 'GET', headers: { Authorization: 'Bearer ' + TOK } };
    if (body !== undefined) { o.headers['Content-Type'] = 'application/json'; o.body = JSON.stringify(body); }
    return fetch(base + path, o).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (j) {
        if (r.status === 401) { TOK = ''; try { sessionStorage.removeItem('ctok'); } catch (e) {} showLogin('Session ended. Sign in again.'); throw new Error('login'); }
        if (!r.ok || j.success === false) throw new Error(j.error || j.message || ('Error ' + r.status));
        return j;
      });
    });
  }
  function hq(p, m, b) { return call(HQ, p, m, b); }
  function ctl(p, m, b) { return call(CTRL, p, m, b); }
  function fail(e) { if (e && e.message !== 'login') toast(e.message || 'Something went wrong'); }

  /* ---------------- modal ---------------- */
  function openSheet(html) { sheet.innerHTML = html; modal.classList.add('on'); }
  function closeSheet() { modal.classList.remove('on'); sheet.innerHTML = ''; formCb = null; }
  function form(title, intro, fields, submitLabel, cb, danger) {
    var h = '<h3>' + esc(title) + '</h3>' + (intro ? '<div class="sub">' + intro + '</div>' : '');
    fields.forEach(function (f) {
      h += '<div class="lab">' + esc(f.label) + '</div>';
      if (f.type === 'select') h += '<select name="' + f.name + '">' + f.options.map(function (o) { return '<option value="' + esc(o[0]) + '"' + (o[0] === f.value ? ' selected' : '') + '>' + esc(o[1]) + '</option>'; }).join('') + '</select>';
      else if (f.type === 'checks') h += '<div class="chk">' + f.options.map(function (o) { return '<label><input type="checkbox" name="' + f.name + '" value="' + esc(o[0]) + '">' + esc(o[1]) + '</label>'; }).join('') + '</div>';
      else if (f.type === 'textarea') h += '<textarea name="' + f.name + '" rows="4" placeholder="' + esc(f.ph || '') + '">' + esc(f.value || '') + '</textarea>';
      else h += '<input name="' + f.name + '" type="' + (f.type || 'text') + '" placeholder="' + esc(f.ph || '') + '" value="' + esc(f.value || '') + '">';
    });
    h += '<div class="acts"><button class="btn ' + (danger ? 'd' : 'p') + '" data-act="submit">' + esc(submitLabel || 'Save') + '</button><button class="btn" data-act="close">Cancel</button></div>';
    openSheet(h);
    formCb = function () {
      var v = {};
      fields.forEach(function (f) {
        if (f.type === 'checks') v[f.name] = Array.prototype.map.call(sheet.querySelectorAll('input[name="' + f.name + '"]:checked'), function (x) { return x.value; });
        else v[f.name] = sheet.querySelector('[name="' + f.name + '"]').value;
      });
      cb(v);
    };
  }
  function confirmBox(title, text, label, cb, danger) { form(title, text, [], label, function () { cb(); }, danger); }

  /* ---------------- login ---------------- */
  function showLogin(msg) {
    app.innerHTML = '<div class="login"><div class="box"><h3 style="font-size:18px">Connecto HQ</h3><div class="mut">Administrators only.</div>' +
      '<input id="em" type="email" placeholder="Admin email" autocomplete="username"><input id="pw" type="password" placeholder="Password" autocomplete="current-password">' +
      '<button class="btn p" style="width:100%;margin-top:8px" data-act="login">Sign in</button><div class="bad" id="le" style="margin-top:8px">' + esc(msg || '') + '</div></div></div>';
  }
  function doLogin() {
    var email = document.getElementById('em').value.trim(), password = document.getElementById('pw').value;
    fetch(CTRL + '/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: email, password: password }) })
      .then(function (r) { return r.json(); })
      .then(function (j) {
        if (j && j.token) { TOK = j.token; try { sessionStorage.setItem('ctok', TOK); } catch (e) {} boot(); }
        else document.getElementById('le').textContent = (j && (j.error || j.message)) ? String(j.error || j.message).replace(/_/g, ' ').toLowerCase() : 'Wrong email or password';
      }).catch(function () { document.getElementById('le').textContent = 'Could not reach the server'; });
  }

  /* ---------------- shell ---------------- */
  var TABS = [['overview', 'Overview'], ['health', 'System check'], ['users', 'Users'], ['posts', 'Posts'], ['suspicious', 'Suspicious'], ['reports', 'Reports'], ['comments', 'Comments'], ['messages', 'Messages'], ['safety', 'Safety'], ['geo', 'Locations'], ['credentials', 'Credentials'], ['switches', 'Switches'], ['live', 'Live'], ['orgs', 'Organizations'], ['audit', 'Audit']];
  function shell() {
    app.innerHTML = '<header><div class="top"><div class="brand">Connecto <i>HQ</i></div><div><span class="mut" style="font-size:12px">' + esc(S.admin ? S.admin.email : '') + '</span> <button class="btn s" data-act="logout">Sign out</button></div></div><div class="nav">' +
      TABS.map(function (t) { return '<button data-act="tab" data-tab="' + t[0] + '" class="' + (S.tab === t[0] ? 'on' : '') + '">' + t[1] + '</button>'; }).join('') + '</div></header><main id="view"><div class="mut">Loading...</div></main>';
    render();
  }
  function view(h) { var v = document.getElementById('view'); if (v) v.innerHTML = h; }
  function render() {
    var t = S.tab;
    document.querySelectorAll('.nav button').forEach(function (b) { b.classList.toggle('on', b.getAttribute('data-tab') === t); });
    view('<div class="mut">Loading...</div>');
    ({ overview: vOverview, users: vUsers, posts: vPosts, reports: vReports, messages: vMessages, safety: vSafety, orgs: vOrgs, switches: vSwitches, audit: vAudit, health: vHealth, suspicious: vSuspicious, comments: vComments, geo: vGeo, credentials: vCreds, live: vLive })[t]();
  }

  /* ---------------- overview ---------------- */
  function K(l, v, s) { return '<div class="k"><span>' + esc(l) + '</span><b>' + esc(v) + '</b>' + (s ? '<span>' + esc(s) + '</span>' : '') + '</div>'; }
  function T(title, cols, rows) {
    var h = '<div class="box"><h3>' + esc(title) + '</h3><table><tr>' + cols.map(function (c) { return '<th class="' + (c[2] || '') + '">' + esc(c[0]) + '</th>'; }).join('') + '</tr>';
    if (!rows || !rows.length) h += '<tr><td colspan="' + cols.length + '" class="mut">no data yet</td></tr>';
    (rows || []).forEach(function (r) { h += '<tr>' + cols.map(function (c) { var v = typeof c[1] === 'function' ? c[1](r) : r[c[1]]; return '<td class="' + (c[2] || '') + '">' + (c[3] ? v : esc(v)) + '</td>'; }).join('') + '</tr>'; });
    return h + '</table></div>';
  }
  function pair(o) { return Object.keys(o || {}).map(function (k) { return [k, o[k]]; }); }
  function vOverview() {
    call('/api/v1/admin/analytics', '/summary').then(function (j) {
      var d = j.data, u = d.users, a = d.active, p = d.presence, po = d.posts, c = d.chat, f = d.funnel, h = '';
      h += '<h2>Right now</h2><div class="grid">' + K('Online now', n(p.onlineCount)) + K('Offline', n(p.offlineCount)) + K('Chatting now', n(p.chattingNow)) + K('Online, not chatting', n(p.notChattingNow)) + K('Logged-in accounts', n(u.loggedInAccounts)) + K('Logged-out accounts', n(u.loggedOutAccounts)) + '</div>';
      h += '<h2>Active users</h2><div class="grid">' + K('DAU (24h)', n(a.dau)) + K('WAU (7d)', n(a.wau)) + K('MAU (30d)', n(a.mau)) + K('Stickiness', a.stickiness + '%', 'DAU / MAU') + K('Day-1 retention', d.retention.day1.percent + '%') + K('Day-7 retention', d.retention.day7.percent + '%') + K('Day-30 retention', d.retention.day30.percent + '%') + '</div>';
      h += '<div class="two" style="margin-top:12px">' + T('Online now', [['Who', function (r) { return '<span class="dot"></span>' + esc(r.name) + (r.chatting ? ' <span class="tag b">chatting</span>' : ''); }, '', 1], ['Where', function (r) { return [r.state, r.country].filter(Boolean).join(', '); }], ['Screen', 'screen']], p.online) +
        T('Active users per day', [['Day', 'd'], ['Users', 'users', 'n'], ['Events', 'events', 'n']], d.activeTrend) + T('Recently offline', [['Who', 'name'], ['Where', function (r) { return [r.state, r.country].filter(Boolean).join(', '); }], ['Last seen', function (r) { return when(r.lastPing); }]], p.recentlyOffline) + T('Online by country', [['Country', 'country'], ['Online', 'count', 'n']], p.onlineByCountry) + '</div>';
      h += '<h2>Accounts</h2><div class="grid">' + K('Total accounts', n(u.total)) + K('New today', n(u.newToday)) + K('New 7 days', n(u.new7d)) + K('New 30 days', n(u.new30d)) + K('Email verified', u.emailVerified == null ? '?' : n(u.emailVerified)) + K('2FA enabled', n(u.twofaOn)) + K('2FA not enabled', n(u.twofaOff)) + '</div>';
      h += '<h2>Sign-up, login, security (30 days)</h2><div class="grid">' + pair(f.last30d).map(function (x) { return K(x[0].replace(/_/g, ' '), n(x[1]), '24h: ' + n(f.last24h[x[0]])); }).join('') + '</div>';
      h += '<div class="two" style="margin-top:12px">' + T('2FA actions', [['Action', 'name'], ['OK', 'ok', 'n'], ['Failed', 'failed', 'n']], d.security.twofaEvents30d) + T('Device approval', [['Action', 'name'], ['Count', 'c', 'n']], d.security.deviceEvents30d) + T('Emails by subject', [['Subject', 'subject'], ['Result', 'name'], ['Count', 'c', 'n']], d.emails.bySubject30d) + T('Email failures', [['Reason', 'reason'], ['Count', 'c', 'n']], d.emails.failureReasons30d) + '</div>';
      h += '<h2>Posts</h2><div class="grid">' + K('Posts today', n(po.today)) + K('Posts 7 days', n(po.last7d)) + K('Posts 30 days', n(po.last30d)) + K('Viral posts', n(po.viral)) + '</div>';
      var pc = [['Post', function (r) { return esc(r.title || '(media post)') + ' <span class="mut">@' + esc(r.username) + '</span>'; }, '', 1], ['Likes', 'likes', 'n'], ['Comments', 'comments', 'n'], ['Views', 'views', 'n']];
      h += '<div class="two" style="margin-top:12px">' + T('Highest engagement (30d)', pc, po.top) + T('Lowest engagement (older than 24h)', pc, po.lowest) + T('Posts per day', [['Day', 'd'], ['Posts', 'c', 'n']], po.perDay) + '</div>';
      h += '<h2>Chat and profiles</h2><div class="grid">' + K('Messages today', n(c.messagesToday)) + K('Messages 7d', n(c.messages7d)) + K('Messages 30d', n(c.messages30d)) + K('People chatting today', n(c.chattersToday)) + K('Active chats today', n(c.activeConversationsToday)) + K('Profile views today', n(d.profileViews.today)) + K('Profile views 30d', n(d.profileViews.last30d)) + '</div>';
      h += '<h2>Where users are</h2><div class="two">' + T('Accounts by country', [['Country', 'k'], ['Accounts', 'c', 'n']], d.geo.usersByCountry) + T('Active in 30 days by country', [['Country', 'k'], ['Users', 'c', 'n']], d.geo.activeByCountry30d) + T('Accounts by state', [['State', function (r) { return r.k + ', ' + r.country; }], ['Accounts', 'c', 'n']], d.geo.usersByState) + T('Active in 30 days by state', [['State', function (r) { return r.k + ', ' + r.country; }], ['Users', 'c', 'n']], d.geo.activeByState30d) + '</div>';
      h += '<h2>Traffic and clicks (30 days)</h2><div class="two">' + T('Where opens come from', [['Source', 'k'], ['Opens', 'c', 'n'], ['Users', 'users', 'n']], d.events.traffic30d) + T('Top screens', [['Screen', 'k'], ['Views', 'c', 'n'], ['Users', 'users', 'n']], d.events.topScreens30d) + T('Top buttons', [['Button', 'button'], ['Screen', 'screen'], ['Clicks', 'c', 'n']], d.events.topButtons30d) + T('Devices', [['Model', 'k'], ['Users', 'c', 'n']], d.events.deviceModels30d) + T('All app events', [['Event', 'name'], ['Count', 'c', 'n'], ['Users', 'users', 'n']], d.events.top30d) + T('API actions', [['Endpoint', 'path'], ['Count', 'c', 'n'], ['Failed', 'failed', 'n']], d.events.topApi30d) + '</div>';
      h += '<div class="mut" style="margin-top:16px;font-size:12px">Updated ' + new Date(d.generatedAt).toLocaleTimeString() + '. <button class="btn s" data-act="refresh">Refresh</button></div>';
      view(h);
    }).catch(function (e) { view('<div class="bad">Could not load: ' + esc(e.message) + '</div>'); fail(e); });
  }

  /* ---------------- users ---------------- */
  var FILTERS_U = [['all', 'All'], ['online', 'Online'], ['new', 'New (7d)'], ['blocked', 'Blocked'], ['suspended', 'Suspended'], ['restricted', 'Restricted'], ['verified', 'Verified'], ['unverified', 'Not verified'], ['twofa', '2FA on'], ['no2fa', '2FA off'], ['deleted', 'Deleted']];
  function vUsers() {
    var st = S.users;
    hq('/users?q=' + encodeURIComponent(st.q) + '&filter=' + st.filter + '&page=' + st.page).then(function (j) {
      var h = '<div class="bar"><input id="uq" placeholder="Search name, username or email" value="' + esc(st.q) + '"><button class="btn p" data-act="usearch">Search</button></div>';
      h += '<div class="chips">' + FILTERS_U.map(function (f) { return '<button data-act="ufilter" data-f="' + f[0] + '" class="' + (st.filter === f[0] ? 'on' : '') + '">' + f[1] + '</button>'; }).join('') + '</div>';
      h += '<div class="mut" style="margin-bottom:8px">' + n(j.total) + ' account(s)</div>';
      if (!j.users.length) h += '<div class="row mut">No users match.</div>';
      j.users.forEach(function (u) {
        h += '<div class="row"><div class="rowtop"><div><div class="name">' + (u.online ? '<span class="dot"></span>' : '') + esc(nm(u)) + (u.is_verified ? ' <span class="tag b">verified</span>' : '') + '</div><div class="sub">@' + esc(u.username) + ' · ' + esc(u.email) + '</div>' +
          '<div class="sub">' + esc([u.state, u.country].filter(Boolean).join(', ') || 'Unknown location') + ' · joined ' + when(u.created_at) + ' · ' + n(u.posts) + ' posts · seen ' + when(u.last_seen) + '</div>' +
          (u.blocked ? '<span class="tag r">blocked</span>' : '') + (u.suspended ? '<span class="tag y">suspended</span>' : '') + (u.restricted ? '<span class="tag y">restricted</span>' : '') + (u.twofa ? '<span class="tag g">2FA</span>' : '<span class="tag">no 2FA</span>') + (u.account_status === 'deleted' ? '<span class="tag r">deleted</span>' : '') +
          '</div><button class="btn p s" data-act="user" data-id="' + esc(u.id) + '">Manage</button></div></div>';
      });
      h += pager(st.page, j.size, j.total, 'upage');
      view(h);
    }).catch(function (e) { view('<div class="bad">' + esc(e.message) + '</div>'); fail(e); });
  }
  function pager(page, size, total, act) {
    return '<div class="pager"><button class="btn s" data-act="' + act + '" data-d="-1" ' + (page <= 0 ? 'disabled' : '') + '>Previous</button><span class="mut">Page ' + (page + 1) + ' of ' + Math.max(1, Math.ceil(total / size)) + '</span><button class="btn s" data-act="' + act + '" data-d="1" ' + ((page + 1) * size >= total ? 'disabled' : '') + '>Next</button></div>';
  }
  var RKEYS = [['login', 'Log in'], ['post', 'Post'], ['comment', 'Comment'], ['react', 'React / like'], ['message', 'Send messages'], ['follow', 'Follow'], ['call', 'Calls'], ['upload', 'Upload media'], ['feed', 'Feed will not load'], ['reels', 'Reels will not load'], ['search', 'Search'], ['profile_hidden', 'Profile hidden from others'], ['search_hidden', 'Hidden from search'], ['no_viral', 'Posts never go viral'], ['no_notify', 'Others not notified of their actions']];
  var RDUR = [['', 'Off'], ['1hour', '1 hour'], ['24hours', '24 hours'], ['72hours', '72 hours'], ['144hours', '144 hours'], ['7days', '7 days'], ['30days', '30 days'], ['forever', 'Forever']];
  var DUR = [['1hour', '1 hour'], ['24hours', '24 hours'], ['7days', '7 days'], ['30days', '30 days'], ['90days', '90 days'], ['365days', '1 year'], ['forever', 'Forever']];
  function openUser(id) {
    Promise.all([hq('/users/' + id), hq('/users/' + id + '/extra').catch(function () { return {}; })]).then(function (rs) {
      var j = rs[0], X = rs[1] || {};
      var u = j.user, st = j.stats, h = '<h3>' + esc(nm(u)) + (u.is_verified ? ' ✓' : '') + '</h3><div class="sub">@' + esc(u.username) + ' · ' + esc(u.email) + '<br>' + esc([u.state, u.country].filter(Boolean).join(', ') || 'Unknown location') + ' · joined ' + when(u.created_at) + '</div>';
      h += '<div class="grid" style="margin-top:10px">' + K('Posts', n(st.posts)) + K('Followers', n(st.followers)) + K('Following', n(st.following)) + K('Messages sent', n(st.messages)) + K('Comments', n(st.comments)) + K('Reports against', n(st.reportsAgainst)) + '</div>';
      var tags = '';
      if (j.block) tags += '<span class="tag r">blocked ' + (j.block.expires_at ? 'until ' + new Date(j.block.expires_at).toLocaleString() : 'forever') + (j.block.reason ? ' · ' + esc(j.block.reason) : '') + '</span>';
      if (j.suspension) tags += '<span class="tag y">suspended ' + (j.suspension.expires_at ? 'until ' + new Date(j.suspension.expires_at).toLocaleString() : 'forever') + '</span>';
      if (j.restriction) tags += '<span class="tag y">restricted: ' + esc([].concat(j.restriction.restrictions || []).join(', ')) + '</span>';
      tags += j.twofa ? '<span class="tag g">2FA on</span>' : '<span class="tag">2FA off</span>';
      if (u.account_status === 'deleted') tags += '<span class="tag r">account deleted</span>';
      (X.restrictions || []).forEach(function (r) { tags += '<span class="tag y">' + esc(r.key.replace(/_/g, ' ')) + ' ' + (r.expires_at ? 'until ' + new Date(r.expires_at).toLocaleString() : 'forever') + ' <a href="#" data-act="u-rlift" data-key="' + esc(r.key) + '" data-id="' + esc(u.id) + '">x</a></span>'; });
      if (X.hold) tags += '<span class="tag r">app locked: ' + esc(X.hold.reason || 'verification') + '</span>';
      if (X.isCeo) tags += '<span class="tag g">CEO bypass</span>';
      if ((X.strikes || []).length) tags += '<span class="tag y">' + X.strikes.length + ' strike(s)</span>';
      h += '<div style="margin-top:8px">' + tags + '</div>';
      var undo = '';
      if (j.block) undo += '<div class="undo"><div><b>Blocked</b><div class="sub">' + (j.block.expires_at ? 'until ' + new Date(j.block.expires_at).toLocaleString() : 'permanently') + (j.block.reason ? ' · ' + esc(j.block.reason) : '') + '</div></div><button class="btn p s" data-act="u-unblock" data-id="' + esc(u.id) + '">Unblock</button></div>';
      if (j.suspension) undo += '<div class="undo"><div><b>Suspended</b><div class="sub">' + (j.suspension.expires_at ? 'until ' + new Date(j.suspension.expires_at).toLocaleString() : 'no end date') + (j.suspension.reason ? ' · ' + esc(j.suspension.reason) : '') + '</div></div><button class="btn p s" data-act="u-unsuspend" data-id="' + esc(u.id) + '">Unsuspend</button></div>';
      if ((X.restrictions || []).length) undo += '<div class="undo"><div><b>Restricted</b><div class="sub">' + X.restrictions.map(function (r) { return esc(r.key.replace(/_/g, ' ')); }).join(', ') + '</div></div><button class="btn p s" data-act="u-unrestrict" data-id="' + esc(u.id) + '">Remove all restrictions</button></div>';
      if (X.hold) undo += '<div class="undo"><div><b>App locked</b><div class="sub">' + esc(X.hold.reason || 'verification required') + '</div></div><button class="btn p s" data-act="u-holdlift" data-id="' + esc(u.id) + '">Unlock app</button></div>';
      if ((X.bannedDevices || []).length) undo += '<div class="undo"><div><b>' + X.bannedDevices.length + ' device(s) banned</b><div class="sub">These phones cannot use Connecto at all.</div></div><button class="btn p s" data-act="u-unbandev" data-id="' + esc(u.id) + '">Unban devices</button></div>';
      if (undo) h += '<h2>Undo</h2>' + undo;
      if (X.geo) { var ipg = (X.geo.ip || [])[0], ty = X.geo.typed || {}; h += '<div class="sub" style="margin-top:8px"><b>IP location</b> (from the network): ' + esc(ipg ? [ipg.city, ipg.region, ipg.country].filter(Boolean).join(', ') + ' · ' + ipg.ip : 'not captured yet') + '<br><b>Profile location</b> (typed by the user): ' + esc([ty.city, ty.state, ty.country].filter(Boolean).join(', ') || ty.text || 'not given') + '</div>'; }
      var a = 'data-id="' + esc(u.id) + '"';
      h += '<div class="acts">' +
        '<button class="btn d s" data-act="u-block" ' + a + '>Block</button><button class="btn d s" data-act="u-suspend" ' + a + '>Suspend</button><button class="btn s" data-act="u-restrict" ' + a + '>Restrict...</button>' +
        '<button class="btn s" data-act="u-warn" ' + a + '>Policy violation / warn</button><button class="btn s" data-act="u-hold" ' + a + '>Lock app until verified</button>' + (X.hold ? '<button class="btn p s" data-act="u-holdlift" ' + a + '>Unlock app</button>' : '') + '<button class="btn s" data-act="u-ceo" data-on="' + (X.isCeo ? 0 : 1) + '" ' + a + '>' + (X.isCeo ? 'Remove CEO bypass' : 'Make CEO (bypass)') + '</button><button class="btn d s" data-act="u-bandev" ' + a + '>Ban their devices</button>' +
        (X.strikes && X.strikes.length ? '<button class="btn s" data-act="u-strikes0" ' + a + '>Clear strikes</button>' : '') +
        '<button class="btn s" data-act="u-logout" ' + a + '>Log out user</button><button class="btn s" data-act="u-logout2" ' + a + '>Log out + forget devices</button>' +
        '<button class="btn s" data-act="u-verify" data-on="' + (u.is_verified ? 0 : 1) + '" ' + a + '>' + (u.is_verified ? 'Remove verified' : 'Verify') + '</button>' +
        '<button class="btn s" data-act="u-2fa" ' + a + '>Reset 2FA</button><button class="btn s" data-act="u-reset" ' + a + '>Send password reset email</button><button class="btn s" data-act="u-email" ' + a + '>Change email</button>' +
        '<button class="btn s" data-act="u-notify" ' + a + '>Send system message</button>' +
        (u.account_status === 'deleted' ? '<button class="btn p s" data-act="u-restore" ' + a + '>Restore account</button>' : '<button class="btn d s" data-act="u-delete" ' + a + '>Delete account</button>') + '</div>';
      h += '<h2>Devices</h2>' + (j.sessions.length ? j.sessions.map(function (s) { return '<div class="sub">' + esc([s.device_type, s.device_model, s.os_version].filter(Boolean).join(' · ') || 'device') + ' · seen ' + when(s.last_seen_at) + (s.revoked_at ? ' · signed out' : '') + '</div>'; }).join('') : '<div class="sub">No sessions.</div>');
      h += '<h2>Recent activity</h2>' + (j.events.length ? j.events.map(function (e) { return '<div class="sub">' + esc(e.name) + (e.screen ? ' · ' + esc(e.screen) : '') + (e.path ? ' · ' + esc(e.path) : '') + ' · ' + when(e.created_at) + '</div>'; }).join('') : '<div class="sub">Nothing recorded yet.</div>');
      h += '<div class="acts"><button class="btn" data-act="close">Close</button></div>';
      openSheet(h);
    }).catch(fail);
  }
  function userAct(act, id, el) {
    var done = function (msg) { return function () { toast(msg); closeSheet(); render(); }; };
    if (act === 'u-block') form('Block this user', 'They are signed out and cannot use the app.', [{ name: 'duration', label: 'For how long', type: 'select', options: DUR, value: 'forever' }, { name: 'reason', label: 'Reason (the user can see it)', type: 'textarea' }], 'Block', function (v) { hq('/users/' + id + '/block', 'POST', v).then(done('User blocked')).catch(fail); }, true);
    else if (act === 'u-suspend') form('Suspend this user', 'Temporary. They are signed out until it ends.', [{ name: 'duration', label: 'For how long', type: 'select', options: DUR.slice(0, 6), value: '7days' }, { name: 'reason', label: 'Reason', type: 'textarea' }], 'Suspend', function (v) { hq('/users/' + id + '/suspend', 'POST', v).then(done('User suspended')).catch(fail); }, true);
    else if (act === 'u-restrict') form('Restrict this user', 'Pick what to switch off and for how long. Each one has its own timer. They can still use everything else.', RKEYS.map(function (k) { return { name: k[0], label: k[1], type: 'select', options: RDUR, value: '' }; }), 'Apply', function (v) { var items = []; RKEYS.forEach(function (k) { if (v[k[0]]) items.push({ key: k[0], duration: v[k[0]] }); }); if (!items.length) return toast('Pick at least one'); hq('/users/' + id + '/restrict-items', 'POST', { items: items }).then(done('Restrictions applied')).catch(fail); });
    else if (act === 'u-rlift') hq('/users/' + id + '/restrict-lift', 'POST', { key: el.getAttribute('data-key') }).then(done('Lifted')).catch(fail);
    else if (act === 'u-warn') form('Policy violation', 'Sends a warning notification and adds a strike. 3 strikes in 30 days = 7 day suspension, 5 = 30 days.', [{ name: 'policy', label: 'Policy', type: 'select', options: [['hate speech', 'Hate speech'], ['harassment', 'Harassment'], ['inappropriate content', 'Inappropriate content'], ['spam', 'Spam'], ['impersonation', 'Impersonation'], ['other', 'Other']], value: 'inappropriate content' }, { name: 'text', label: 'Message the user sees', type: 'textarea', ph: 'Your content broke Connecto rules...' }], 'Send warning', function (v) { hq('/users/' + id + '/warn', 'POST', v).then(function (r) { toast('Warning sent. Strikes: ' + r.strikes + (r.auto ? ' (' + r.auto + ')' : '')); closeSheet(); render(); }).catch(fail); });
    else if (act === 'u-hold') form('Lock this account until verified', 'Their app shows a locked screen. They must enter a code (email or in-app notification), then set a new password. Nothing else works until then.', [{ name: 'reason', label: 'Reason shown on their screen', value: 'We detected unusual activity on your account.' }, { name: 'out', label: 'Also sign them out of every device first?', type: 'select', options: [['', 'No, keep them signed in'], ['1', 'Yes, sign out everywhere']], value: '' }], 'Lock account', function (v) { hq('/users/' + id + '/hold', 'POST', { reason: v.reason, forceLogout: !!v.out }).then(done('Account locked')).catch(fail); }, true);
    else if (act === 'u-holdlift') hq('/users/' + id + '/hold-lift', 'POST', {}).then(done('Unlocked')).catch(fail);
    else if (act === 'u-ceo') hq('/users/' + id + '/ceo', 'POST', { on: el.getAttribute('data-on') === '1' }).then(done('Saved')).catch(fail);
    else if (act === 'u-bandev') confirmBox('Ban all devices of this user?', 'Those phones can no longer use Connecto at all, even with another account.', 'Ban devices', function () { hq('/users/' + id + '/ban-device', 'POST', {}).then(function (r) { toast('Banned ' + r.banned + ' device(s)'); closeSheet(); }).catch(fail); }, true);
    else if (act === 'u-unblock') hq('/users/' + id + '/lift', 'POST', { kind: 'block' }).then(done('Unblocked. They can log in again')).catch(fail);
    else if (act === 'u-unsuspend') hq('/users/' + id + '/lift', 'POST', { kind: 'suspend' }).then(done('Suspension removed')).catch(fail);
    else if (act === 'u-unrestrict') hq('/users/' + id + '/lift', 'POST', { kind: 'restrict' }).then(done('Restrictions removed')).catch(fail);
    else if (act === 'u-unbandev') hq('/devices/unban', 'POST', { id: id }).then(done('Devices unbanned')).catch(fail);
    else if (act === 'u-strikes0') hq('/users/' + id + '/strikes-clear', 'POST', {}).then(done('Strikes cleared')).catch(fail);
    else if (act === 'health-run') vHealth();
    else if (act === 'u-lift') confirmBox('Lift block, suspension and restrictions?', 'The user can use the app again.', 'Lift all', function () { hq('/users/' + id + '/lift', 'POST', { kind: 'all' }).then(done('Lifted')).catch(fail); });
    else if (act === 'u-logout') confirmBox('Log this user out?', 'All their devices are signed out right away.', 'Log out', function () { hq('/users/' + id + '/force-logout', 'POST', {}).then(done('User logged out')).catch(fail); });
    else if (act === 'u-logout2') confirmBox('Log out and forget devices?', 'They are signed out everywhere and every trusted device is removed, so they must approve new logins again.', 'Do it', function () { hq('/users/' + id + '/force-logout', 'POST', { forgetDevices: true }).then(done('Done')).catch(fail); }, true);
    else if (act === 'u-verify') { var on = el.getAttribute('data-on') === '1'; hq('/users/' + id + '/verify', 'POST', { on: on }).then(done(on ? 'Verified' : 'Verification removed')).catch(fail); }
    else if (act === 'u-2fa') confirmBox('Reset two-factor authentication?', 'Their authenticator is removed so they can log in with just a password. Use this only after you are sure it is the real owner.', 'Reset 2FA', function () { hq('/users/' + id + '/reset-2fa', 'POST', {}).then(done('2FA reset')).catch(fail); }, true);
    else if (act === 'u-reset') confirmBox('Force a password reset?', 'Their app locks. They must enter a code (resend available) and choose a new password before anything works. Use this when you fear the account was taken over.', 'Lock and require reset', function () { hq('/users/' + id + '/hold', 'POST', { reason: 'Reset your password to protect your account.' }).then(done('App locked, reset required')).catch(fail); }, true);
    else if (act === 'u-email') form('Change email', 'Replaces the email on the account. Be sure the person asked for this.', [{ name: 'email', label: 'New email', type: 'email' }], 'Change', function (v) { hq('/users/' + id + '/change-email', 'POST', v).then(done('Email changed')).catch(fail); }, true);
    else if (act === 'u-notify') form('System message to this user', 'Shows in their notifications as Connecto System Notification and sends a push.', [{ name: 'title', label: 'Title', value: 'Connecto System Notification' }, { name: 'body', label: 'Message', type: 'textarea' }], 'Send', function (v) { hq('/users/' + id + '/notify', 'POST', v).then(done('Sent')).catch(fail); });
    else if (act === 'u-delete') confirmBox('Delete this account?', 'The account is closed and the user is logged out. You can restore it later.', 'Delete', function () { hq('/users/' + id + '/account', 'POST', { action: 'delete' }).then(done('Account deleted')).catch(fail); }, true);
    else if (act === 'u-restore') confirmBox('Restore this account?', '', 'Restore', function () { hq('/users/' + id + '/account', 'POST', { action: 'restore' }).then(done('Account restored')).catch(fail); });
  }

  /* ---------------- posts ---------------- */
  var FILTERS_P = [['recent', 'Recent'], ['top', 'Top engagement'], ['low', 'Lowest engagement'], ['viral', 'Viral'], ['boosted', 'Boosted by me'], ['reported', 'Reported'], ['deleted', 'Deleted']];
  function postCard(p) {
    var tags = '';
    if (p.admin_mode === 'boost') tags += '<span class="tag g">boosted by admin</span>';
    if (p.admin_mode === 'limit') tags += '<span class="tag y">limited by admin</span>';
    if (p.state) tags += '<span class="tag ' + (p.state === 'viral' ? 'g' : p.state === 'limited' ? 'y' : '') + '">' + esc(p.state) + (p.stage != null ? ' · stage ' + p.stage : '') + '</span>';
    if (p.reports > 0) tags += '<span class="tag r">' + p.reports + ' report(s)</span>';
    if (p.warning_label) tags += '<span class="tag y">label: ' + esc(p.warning_label) + '</span>';
    if (p.media_type) tags += '<span class="tag">' + esc(p.media_type) + '</span>';
    var a = 'data-id="' + esc(p.id) + '"';
    return '<div class="row"><div class="name">' + esc(p.text || '(media post, no caption)') + '</div><div class="sub">@' + esc(p.username) + ' · ' + when(p.created_at) + ' · ' + n(p.likes) + ' likes · ' + n(p.comments) + ' comments · ' + n(p.views) + ' views</div><div>' + tags + '</div><div class="acts">' +
      (p.deleted_at ? '<button class="btn p s" data-act="p-restore" ' + a + '>Restore</button>' :
        '<button class="btn p s" data-act="p-boost" ' + a + '>Boost</button><button class="btn s" data-act="p-limit" ' + a + '>Limit reach</button>' + (p.admin_mode ? '<button class="btn s" data-act="p-clear" ' + a + '>Clear flag</button>' : '') + '<button class="btn s" data-act="p-label" ' + a + '>Label</button><button class="btn d s" data-act="p-delete" ' + a + '>Delete</button>') +
      '<button class="btn s" data-act="p-view" ' + a + '>View media</button><button class="btn s" data-act="p-violation" ' + a + '>Policy violation</button><button class="btn s" data-act="user" data-id="' + esc(p.author_id) + '">Author</button></div></div>';
  }
  function vPosts() {
    var st = S.posts;
    hq('/posts?filter=' + st.filter + '&q=' + encodeURIComponent(st.q) + '&page=' + st.page).then(function (j) {
      var h = '<div class="bar"><input id="pq" placeholder="Search caption or @username" value="' + esc(st.q) + '"><button class="btn p" data-act="psearch">Search</button></div>';
      h += '<div class="chips">' + FILTERS_P.map(function (f) { return '<button data-act="pfilter" data-f="' + f[0] + '" class="' + (st.filter === f[0] ? 'on' : '') + '">' + f[1] + '</button>'; }).join('') + '</div>';
      if (!j.posts.length) h += '<div class="row mut">No posts here.</div>';
      h += j.posts.map(postCard).join('');
      h += '<div class="pager"><button class="btn s" data-act="ppage" data-d="-1" ' + (st.page <= 0 ? 'disabled' : '') + '>Previous</button><span class="mut">Page ' + (st.page + 1) + '</span><button class="btn s" data-act="ppage" data-d="1" ' + (j.posts.length < j.size ? 'disabled' : '') + '>Next</button></div>';
      view(h);
    }).catch(function (e) { view('<div class="bad">' + esc(e.message) + '</div>'); fail(e); });
  }
  function postAct(act, id) {
    var done = function (m) { return function () { toast(m); closeSheet(); render(); }; };
    if (act === 'p-boost') form('Boost this post', 'Pushes it to people who do not follow the author. Works for posts less than 8 days old.', [{ name: 'hours', label: 'How long (hours)', type: 'number', value: '72' }, { name: 'stage', label: 'How big', type: 'select', options: [['3', 'Medium push'], ['4', 'Viral'], ['5', 'Maximum']], value: '4' }], 'Boost', function (v) { hq('/posts/' + id + '/boost', 'POST', { hours: Number(v.hours), stage: Number(v.stage) }).then(done('Boosted')).catch(fail); });
    else if (act === 'p-limit') confirmBox('Limit this post?', 'It stays up for followers but is never pushed to strangers.', 'Limit', function () { hq('/posts/' + id + '/limit', 'POST', {}).then(done('Limited')).catch(fail); });
    else if (act === 'p-clear') hq('/posts/' + id + '/clear-flag', 'POST', {}).then(done('Flag cleared')).catch(fail);
    else if (act === 'p-label') form('Warning label', 'Leave empty to remove the label. A labelled post is not boosted.', [{ name: 'text', label: 'Label text', ph: 'e.g. Sensitive content' }], 'Save', function (v) { hq('/posts/' + id + '/label', 'POST', v).then(done('Saved')).catch(fail); });
    else if (act === 'p-delete') form('Delete this post?', 'It disappears for everyone. You can restore it from the Deleted filter.', [{ name: 'reason', label: 'Reason (kept in the audit log)' }], 'Delete', function (v) { hq('/posts/' + id + '/delete', 'POST', v).then(done('Post deleted')).catch(fail); }, true);
    else if (act === 'p-view') hq('/posts/' + id + '/media').then(function (j) {
      var h = '<h3>@' + esc(j.post.username) + '</h3><div class="sub">' + esc(j.post.text || '(no caption)') + '</div>';
      if (!j.media.length) h += '<div class="sub" style="margin-top:10px">No media on this post.</div>';
      j.media.forEach(function (m) { h += '<div style="margin-top:10px">' + (!m.url ? '<div class="bad">Could not load this file</div>' : String(m.type).indexOf('video') === 0 ? '<video controls playsinline preload="metadata" style="width:100%;border-radius:12px;max-height:60vh" src="' + esc(m.url) + '"></video>' : '<img style="width:100%;border-radius:12px" src="' + esc(m.url) + '">') + '</div>'; });
      h += '<div class="acts"><button class="btn d s" data-act="p-delete" data-id="' + esc(id) + '">Delete</button><button class="btn s" data-act="p-label" data-id="' + esc(id) + '">Add label</button><button class="btn s" data-act="p-violation" data-id="' + esc(id) + '">Policy violation</button><button class="btn" data-act="close">Close</button></div>';
      openSheet(h);
    }).catch(fail);
    else if (act === 'p-violation') form('Policy violation', 'Warns the author, adds a strike and can label or remove the post.', [{ name: 'policy', label: 'Policy', type: 'select', options: [['inappropriate content', 'Inappropriate content'], ['hate speech', 'Hate speech'], ['harassment', 'Harassment'], ['nudity', 'Nudity'], ['violence', 'Violence'], ['spam', 'Spam'], ['other', 'Other']], value: 'inappropriate content' }, { name: 'label', label: 'Badge on the post (optional)', ph: 'e.g. Inappropriate content' }, { name: 'remove', label: 'Remove the post?', type: 'select', options: [['', 'No, keep it'], ['1', 'Yes, remove it']], value: '' }, { name: 'text', label: 'Message to the author (optional)', type: 'textarea' }], 'Send violation', function (v) { hq('/posts/' + id + '/violation', 'POST', { policy: v.policy, label: v.label, remove: !!v.remove, text: v.text }).then(function (r) { toast('Sent. Strikes: ' + r.strikes + (r.auto ? ' (' + r.auto + ')' : '')); closeSheet(); render(); }).catch(fail); });
    else if (act === 'p-restore') hq('/posts/' + id + '/restore', 'POST', {}).then(done('Restored')).catch(fail);
  }

  /* ---------------- reports ---------------- */
  function vReports() {
    var st = S.reports;
    hq('/reports?status=' + st.status).then(function (j) {
      var h = '<div class="chips">' + [['pending', 'Waiting'], ['resolved', 'Resolved'], ['dismissed', 'Dismissed'], ['all', 'All']].map(function (f) { return '<button data-act="rfilter" data-f="' + f[0] + '" class="' + (st.status === f[0] ? 'on' : '') + '">' + f[1] + '</button>'; }).join('') + '</div>';
      if (!j.reports.length) h += '<div class="row mut">Nothing here. No reports in this list.</div>';
      j.reports.forEach(function (r) {
        h += '<div class="row"><div class="rowtop"><div><div class="name">' + esc(r.category || 'Report') + ' <span class="tag ' + (r.status === 'pending' || !r.status ? 'y' : '') + '">' + esc(r.status || 'pending') + '</span></div>' +
          '<div class="sub">' + (r.reporter_username ? '@' + esc(r.reporter_username) : 'someone') + ' reported ' + (r.reported_username ? '@' + esc(r.reported_username) : 'content') + ' · ' + when(r.created_at) + '</div>' +
          (r.description ? '<div style="margin-top:6px">' + esc(r.description) + '</div>' : '') + (r.post_text ? '<div class="sub" style="margin-top:6px">Post: ' + esc(r.post_text) + '</div>' : '') + '</div></div><div class="acts">' +
          (r.post_id ? '<button class="btn d s" data-act="p-delete" data-id="' + esc(r.post_id) + '">Delete post</button>' : '') +
          (r.reported_user_id ? '<button class="btn s" data-act="user" data-id="' + esc(r.reported_user_id) + '">Manage user</button>' : '') +
          '<button class="btn p s" data-act="r-resolve" data-s="resolved" data-id="' + esc(r.id) + '">Mark resolved</button><button class="btn s" data-act="r-resolve" data-s="dismissed" data-id="' + esc(r.id) + '">Dismiss</button></div></div>';
      });
      view(h);
    }).catch(function (e) { view('<div class="bad">' + esc(e.message) + '</div>'); fail(e); });
  }

  /* ---------------- messages ---------------- */
  function vMessages() {
    hq('/broadcasts').then(function (j) {
      var h = '<div class="box"><h3>Send a system message</h3><div class="sub">Appears in notifications as Connecto System Notification and sends a push.</div>' +
        '<div class="lab">Title</div><input id="bt" value="Connecto System Notification"><div class="lab">Message</div><textarea id="bb" rows="4" placeholder="Write your message"></textarea>' +
        '<div class="lab">Send to</div><select id="ba"><option value="all">Everyone</option><option value="online">People online now</option><option value="verified">Verified accounts</option><option value="no2fa">Accounts without 2FA</option><option value="country">One country...</option></select>' +
        '<input id="bc" placeholder="Country name (only if you chose One country)" style="display:none"><div class="acts"><button class="btn p" data-act="broadcast">Send</button></div></div>';
      h += '<h2>History</h2>' + (j.items.length ? j.items.map(function (m) { return '<div class="row"><div class="name">' + esc(m.title) + '</div><div>' + esc(m.body) + '</div><div class="sub">' + esc(m.audience) + ' · ' + n(m.targeted) + ' people · delivered ' + n(m.delivered) + ' · ' + when(m.created_at) + '</div></div>'; }).join('') : '<div class="row mut">Nothing sent yet.</div>');
      view(h);
    }).catch(function (e) { view('<div class="bad">' + esc(e.message) + '</div>'); fail(e); });
  }

  /* ---------------- safety ---------------- */
  function vSafety() {
    Promise.all([hq('/banned-words').catch(function () { return { words: [] }; }), hq('/moderation'), hq('/banned-devices').catch(function () { return { items: [] }; })]).then(function (r) {
      var words = r[0].words || [], m = r[1], bd = (r[2] && r[2].items) || [];
      var h = '<h2>Banned devices</h2><div class="box" style="margin-bottom:14px">' + (bd.length ? bd.map(function (d) { return '<div class="undo"><div><b>' + esc(d.username ? '@' + d.username : 'device') + '</b><div class="sub">' + esc(String(d.device_id).slice(0, 18)) + '... · ' + esc(d.reason || '') + ' · ' + when(d.created_at) + '</div></div><button class="btn p s" data-act="u-unbandev" data-id="' + esc(d.user_id || d.device_id) + '">Unban</button></div>'; }).join('') : '<div class="sub">No banned devices.</div>') + '</div><div class="box"><h3>Banned words (hate speech, abuse)</h3><div class="sub">These are refused when posting or commenting, and hidden (shown as *****) everywhere old text appears: feed, search, comments, profiles. Cheating works too: f*** matches the full word, and 1d10t, i.d.i.o.t are caught. Add several with commas.</div><div class="bar" style="margin-top:8px"><input id="bw" placeholder="Add words or phrases, separated by commas"><button class="btn p" data-act="addword">Add</button></div>' +
        (words.length ? words.map(function (w) { return '<span class="tag r">' + esc(w) + ' <a href="#" data-act="delword2" data-w="' + esc(w) + '" style="color:#d9626f;text-decoration:none">x</a></span>'; }).join('') : '<div class="sub">No banned words yet.</div>') +
        '<div class="lab">Try it</div><div class="bar"><input id="wt" placeholder="Type a sentence to test the filter"><button class="btn" data-act="wordtest">Test</button></div><div id="wr" class="sub"></div></div>';
      h += '<h2>Posts with warning labels</h2>' + (m.labelled.length ? m.labelled.map(function (p) { return '<div class="row"><div class="name">' + esc(p.text || '(media post)') + '</div><div class="sub">@' + esc(p.username) + ' · <span class="warn">' + esc(p.warning_label) + '</span></div><div class="acts"><button class="btn s" data-act="p-label" data-id="' + esc(p.id) + '">Change label</button></div></div>'; }).join('') : '<div class="row mut">None.</div>');
      h += '<h2>Automatic moderation events</h2>' + (m.events.length ? m.events.map(function (e) { return '<div class="row"><div class="sub">' + esc(JSON.stringify(e).slice(0, 300)) + '</div></div>'; }).join('') : '<div class="row mut">No events recorded.</div>');
      view(h);
    }).catch(function (e) { view('<div class="bad">' + esc(e.message) + '</div>'); fail(e); });
  }

  /* ---------------- organizations ---------------- */
  function vOrgs() {
    ctl('/organizations').then(function (j) {
      var h = '<div class="acts" style="margin:0 0 12px"><button class="btn p" data-act="org-new">New organization</button></div>';
      var list = j.organizations || [];
      if (!list.length) h += '<div class="row mut">No organizations yet.</div>';
      list.forEach(function (o) {
        h += '<div class="row"><div class="name">' + esc(o.name) + ' <span class="tag b">' + esc(o.label || 'organization') + '</span></div><div class="sub">@' + esc(o.slug) + (o.category ? ' · ' + esc(o.category) : '') + ' · posts/day ' + esc(o.daily_post_limit) + ' · base followers ' + esc(o.base_follower_count) + '</div>' + (o.description ? '<div style="margin-top:4px">' + esc(o.description) + '</div>' : '') +
          '<div class="acts"><button class="btn s" data-act="org-invite" data-id="' + esc(o.id) + '">Invite member</button><button class="btn d s" data-act="org-del" data-id="' + esc(o.id) + '" data-name="' + esc(o.name) + '">Delete</button></div></div>';
      });
      view(h);
    }).catch(function (e) { view('<div class="bad">' + esc(e.message) + '</div>'); fail(e); });
  }

  /* ---------------- switches ---------------- */
  function tog(on, key, label, hint) { return '<div class="sw"><div>' + esc(label) + '<small>' + esc(hint || '') + '</small></div><button class="tog ' + (on ? 'on' : '') + '" data-act="flag" data-key="' + esc(key) + '" data-val="' + (on ? 'false' : 'true') + '"></button></div>'; }
  function vSwitches() {
    hq('/switches').then(function (j) {
      var f = {}; j.flags.forEach(function (x) { f[x.key] = String(x.value).toLowerCase() === 'true'; });
      var maint = !!f.maintenance_mode;
      var h = '<div class="box" style="border-color:' + (maint ? '#7a2a35' : 'var(--line)') + '"><h3>Maintenance mode ' + (maint ? '<span class="tag r">ON - app is closed to users</span>' : '<span class="tag g">off</span>') + '</h3><div class="sub">When ON, every app request gets a maintenance message. You stay in this panel.</div>' +
        '<div class="lab">Message shown to users</div><textarea id="mm" rows="2">' + esc(j.maintenanceMessage || 'Connecto is being upgraded. Please check back soon.') + '</textarea><div class="acts"><button class="btn ' + (maint ? 'p' : 'd') + '" data-act="maint" data-on="' + (maint ? 0 : 1) + '">' + (maint ? 'Turn maintenance OFF' : 'Turn maintenance ON') + '</button></div></div>';
      h += '<h2>Quick modes</h2><div class="box"><div class="acts" style="margin:0"><button class="btn p" data-act="preset" data-n="normal">Normal</button><button class="btn" data-act="preset" data-n="readonly">Read-only</button><button class="btn d" data-act="preset" data-n="lockdown">Lockdown</button></div><div class="sub" style="margin-top:8px">Read-only: people browse but cannot post, comment or chat. Lockdown: everything that creates content is off.</div></div>';
      h += '<h2>Banner for every user</h2><div class="box"><input id="bn" placeholder="Short notice shown on top of the app (empty = none)"><div class="acts"><button class="btn p" data-act="banner">Show banner</button><button class="btn" data-act="banner-off">Remove banner</button></div></div>';
      h += '<h2>App switches</h2><div class="box">';
      var known = { login_enabled: ['Logging in', 'Off = nobody can log in'], read_only_mode: ['Read-only mode', 'On = browse only, no posting, comments or messages'], reels_enabled: ['Reels', 'Off = reels do not load'], search_enabled: ['Search', 'Off = search does not work'], posting_enabled: ['Posting', 'Off = nobody can create posts'], stories_enabled: ['Stories', 'Off = no new stories'], comments_enabled: ['Comments', 'Off = nobody can comment'], reactions_enabled: ['Reactions', 'Off = nobody can like or react'], follows_enabled: ['Following', 'Off = nobody can follow'], image_upload_enabled: ['Image uploads', ''], video_upload_enabled: ['Video uploads', ''], signup_enabled: ['New sign-ups', 'Off = nobody can create an account'], chat_enabled: ['Chat', 'Off = messages cannot be sent'], calls_enabled: ['Calls', 'Off = calls blocked'], feed_enabled: ['Feed', 'Off = feed does not load'], email_sending_enabled: ['Sending emails', 'Off = the server sends no email at all (codes, resets, alerts)'] };
      var used = {};
      Object.keys(known).forEach(function (k) { if (f[k] !== undefined) { used[k] = 1; h += tog(f[k], k, known[k][0], known[k][1]); } });
      j.flags.forEach(function (x) { if (!used[x.key] && x.key !== 'maintenance_mode') h += tog(f[x.key], x.key, x.key.replace(/_/g, ' '), x.description || ''); });
      h += '</div><h2>Force update</h2><div class="box"><div class="sub">Lowest app version code allowed. 0 = off. (The app needs the update screen to use this.)</div><div class="bar" style="margin-top:8px"><input id="mv" type="number" value="' + esc(j.minAppVersion) + '"><button class="btn p" data-act="minver">Save</button></div></div>';
      h += '<h2>Danger zone</h2><div class="box" style="border-color:#7a2a35"><h3>Log out everyone</h3><div class="sub">Every account on every device is signed out right now and must log in again.' + (j.globalLogoutAt ? ' Last done ' + when(new Date(j.globalLogoutAt).toISOString()) + '.' : '') + '</div><div class="acts"><button class="btn d" data-act="globallogout">Log out everyone</button></div></div>';
      view(h);
    }).catch(function (e) { view('<div class="bad">' + esc(e.message) + '</div>'); fail(e); });
  }

  /* ---------------- system check ---------------- */
  function vHealth() {
    view('<div class="mut">Running a live test on your server. This takes a few seconds...</div>');
    hq('/diagnose').then(function (j) {
      var bad = j.results.filter(function (r) { return !r.ok; });
      var h = '<div class="banner ' + (bad.length ? 'bad' : 'good') + '"><b>' + (bad.length ? bad.length + ' problem(s) found' : 'Everything works') + '</b><div class="sub">' + (bad.length ? 'The lines in red below are what is broken. Send them to your developer.' : 'Blocks, suspensions, restrictions, forced logout and undo were tested live on this server.') + '</div></div>';
      h += '<div class="acts" style="margin:0 0 12px"><button class="btn p" data-act="health-run">Run again</button></div><div class="box">' +
        j.results.map(function (r) { return '<div class="chk2"><span class="' + (r.ok ? 'ok' : 'bad') + '">' + (r.ok ? '●' : '●') + '</span><div><b>' + esc(r.name) + '</b><div class="sub">' + esc(r.detail) + '</div></div></div>'; }).join('') + '</div>';
      if (j.guardErrors && j.guardErrors.length) h += '<h2>Errors inside the enforcement layer</h2><div class="box">' + j.guardErrors.map(function (e) { return '<div class="sub"><span class="bad">' + esc(e.error) + '</span> · ' + esc(e.path) + ' · ' + esc(e.at) + '</div>'; }).join('') + '</div>';
      view(h);
    }).catch(function (e) { view('<div class="bad">' + esc(e.message) + '</div>'); fail(e); });
  }
  /* ---------------- suspicious ---------------- */
  function vSuspicious() {
    hq('/suspicious?status=open').then(function (j) {
      var LABEL = { mass_posting: 'Posting very fast', mass_commenting: 'Commenting very fast', mass_following: 'Following very fast', policy_violations: 'Hate-speech filter hit repeatedly', many_reports: 'Many reports', failed_2fa: 'Failed 2FA codes', unknown_device_declined: 'Owner said "it was not me" to a new device', new_country: 'Signed in from a new country', owner_denied_activity: 'Owner denied activity' };
      var h = '<div class="acts" style="margin:0 0 12px"><button class="btn p" data-act="sus-scan">Scan now</button><span class="mut" style="align-self:center">The system scans every 5 minutes.</span></div>';
      if (!j.items.length) h += '<div class="row mut">Nothing suspicious right now.</div>';
      h += j.items.map(function (e) {
        var d = {}; try { d = JSON.parse(e.details || '{}'); } catch (x) {}
        var b = 'data-id="' + esc(e.id) + '"';
        return '<div class="row"><div class="rowtop"><div><div class="name">' + esc(LABEL[e.kind] || e.kind) + ' <span class="tag ' + (e.severity === 'high' ? 'r' : 'y') + '">' + esc(e.severity) + '</span>' + (e.status === 'asked' ? '<span class="tag b">asked the user</span>' : '') + '</div><div class="sub">@' + esc(e.username || e.user_id) + ' · ' + when(e.created_at) + '</div><div class="sub">' + esc(Object.keys(d).map(function (k) { return k + ': ' + d[k]; }).join(' · ')) + '</div></div></div>' +
          '<div class="acts"><button class="btn s" data-act="sus-act" data-a="ask" ' + b + '>Ask user: was this you?</button><button class="btn s" data-act="sus-act" data-a="email" ' + b + '>Verify by code</button><button class="btn s" data-act="sus-act" data-a="reset" ' + b + '>Force password reset</button><button class="btn s" data-act="sus-act" data-a="warn" ' + b + '>Warn</button><button class="btn d s" data-act="sus-act" data-a="suspend" ' + b + '>Suspend</button><button class="btn d s" data-act="sus-act" data-a="ban" ' + b + '>Ban</button><button class="btn s" data-act="sus-act" data-a="dismiss" ' + b + '>Dismiss</button><button class="btn s" data-act="user" data-id="' + esc(e.user_id) + '">Open user</button></div></div>';
      }).join('');
      view(h);
    }).catch(function (e) { view('<div class="bad">' + esc(e.message) + '</div>'); fail(e); });
  }
  /* ---------------- comments ---------------- */
  function vComments() {
    var q = S.cq || '';
    hq('/comments?q=' + encodeURIComponent(q)).then(function (j) {
      var h = '<div class="bar"><input id="cq" placeholder="Search comment text or @username" value="' + esc(q) + '"><button class="btn p" data-act="csearch">Search</button></div>';
      if (!j.items.length) h += '<div class="row mut">No comments.</div>';
      h += j.items.map(function (c) { return '<div class="row"><div class="name">' + esc(c.text) + '</div><div class="sub">@' + esc(c.username) + ' · ' + when(c.created_at) + '</div><div class="acts"><button class="btn d s" data-act="c-del" data-id="' + esc(c.id) + '">Delete comment</button><button class="btn s" data-act="user" data-id="' + esc(c.author_id) + '">Author</button></div></div>'; }).join('');
      view(h);
    }).catch(function (e) { view('<div class="bad">' + esc(e.message) + '</div>'); fail(e); });
  }
  /* ---------------- locations ---------------- */
  function vGeo() {
    hq('/geo').then(function (j) {
      var h = '<div class="sub" style="margin-bottom:10px">' + esc(j.note) + ' Tracked so far: ' + n(j.tracked) + ' people.</div><div class="two">' +
        T('IP location (from the network)', [['Country', 'k'], ['People', 'c', 'n']], j.byIpCountry) + T('Typed location (on profile)', [['Country', 'k'], ['People', 'c', 'n']], j.byTypedCountry) + '</div>' +
        '<h2>Typed location does not match IP location</h2>' + T('', [['User', 'username'], ['Typed', function (r) { return esc([r.typed_city, r.typed_state, r.typed_country].filter(Boolean).join(', ')); }, '', 1], ['IP', function (r) { return esc([r.ip_city, r.ip_region, r.ip_country].filter(Boolean).join(', ')); }, '', 1], ['Seen', function (r) { return when(r.at); }]], j.mismatches);
      view(h);
    }).catch(function (e) { view('<div class="bad">' + esc(e.message) + '</div>'); fail(e); });
  }
  /* ---------------- live ---------------- */
  function vLive() {
    hq('/live').then(function (j) {
      view('<div class="mut" style="margin-bottom:8px">Latest actions across the app. <button class="btn s" data-act="refresh">Refresh</button></div>' + j.items.map(function (e) { return '<div class="row" style="padding:8px 12px"><span class="name">' + esc(String(e.name).replace(/_/g, ' ')) + '</span> <span class="sub">@' + esc(e.username || 'guest') + (e.screen ? ' · ' + esc(e.screen) : '') + ' · ' + when(e.created_at) + (e.ok === 0 ? ' · <span class="bad">failed</span>' : '') + '</span></div>'; }).join(''));
    }).catch(function (e) { view('<div class="bad">' + esc(e.message) + '</div>'); fail(e); });
  }
  /* ---------------- credentials ---------------- */
  var CFIELDS = { email: ['apiKey', 'senderEmail', 'senderName'], storage: ['keyId', 'applicationKey', 'bucket', 'endpoint', 'region'], push: ['projectId', 'clientEmail', 'privateKey'], database: ['url', 'authToken'] };
  var CPROV = { email: ['brevo', 'smtp', 'mailgun', 'postmark', 'sendgrid'], storage: ['b2', 's3', 'r2', 'wasabi', 'imgbb', 'local'], push: ['fcm'], database: ['turso', 'postgres', 'mysql', 'sqlite'] };
  function vCreds() {
    Promise.all([ctl('/credentials'), hq('/env-status')]).then(function (rs) {
      var list = rs[0].credentials || [], env = rs[1], h = '<div class="sub" style="margin-bottom:10px">Providers you can switch between. The main one is used first; if it fails, the next active one takes over. Secrets are stored encrypted and never shown again.</div>';
      ['email', 'storage', 'push', 'database'].forEach(function (c) {
        var g = env.groups.filter(function (x) { return x.category === c; })[0];
        h += '<h2>' + c + '</h2><div class="box"><div class="sub">In the server environment (Render): ' + (g ? g.vars.map(function (v) { return '<span class="tag ' + (v.set ? 'g' : '') + '">' + esc(v.name) + (v.set ? ' ' + esc(v.preview) : ' not set') + '</span>'; }).join('') : '') + '</div><div class="acts"><button class="btn p s" data-act="cred-env" data-c="' + c + '">Add from environment</button><button class="btn s" data-act="cred-new" data-c="' + c + '">Add manually</button></div></div>';
        var items = list.filter(function (x) { return x.category === c; });
        h += items.map(function (x) {
          var b = 'data-id="' + esc(x.id) + '"';
          return '<div class="row"><div class="rowtop"><div><div class="name">' + esc(x.label) + ' <span class="tag b">' + esc(x.provider) + '</span>' + (x.is_primary ? '<span class="tag g">main</span>' : '') + (x.is_active ? '' : '<span class="tag r">off</span>') + (x.last_test_ok == null ? '' : x.last_test_ok ? '<span class="tag g">test ok</span>' : '<span class="tag r">test failed</span>') + '</div><div class="sub">priority ' + esc(x.priority) + ' · used ' + n(x.used_total) + ' times' + (x.last_error ? ' · ' + esc(x.last_error) : '') + (x.last_test_message ? ' · ' + esc(x.last_test_message) : '') + '</div></div></div><div class="acts"><button class="btn s" data-act="cred-test" ' + b + '>Test</button>' + (x.is_primary ? '' : '<button class="btn s" data-act="cred-primary" ' + b + '>Make main</button>') + (x.is_active ? '<button class="btn s" data-act="cred-off" ' + b + '>Switch off</button>' : '<button class="btn s" data-act="cred-on" ' + b + '>Switch on</button>') + '<button class="btn d s" data-act="cred-del" ' + b + '>Delete</button></div></div>';
        }).join('');
      });
      h += '<h2>Other keys in the environment</h2><div class="box">' + env.other.map(function (v) { return '<span class="tag ' + (v.set ? 'g' : '') + '">' + esc(v.name) + (v.set ? ' ' + esc(v.preview) : ' not set') + '</span>'; }).join('') + '</div>';
      view(h);
    }).catch(function (e) { view('<div class="bad">' + esc(e.message) + '</div>'); fail(e); });
  }
  function credForm(cat, pre) {
    var f = [{ name: 'provider', label: 'Provider', type: 'select', options: CPROV[cat].map(function (p) { return [p, p]; }), value: pre.provider || CPROV[cat][0] }, { name: 'label', label: 'Name (so you recognise it)', value: pre.label || '' }];
    CFIELDS[cat].forEach(function (k) { f.push({ name: 'f_' + k, label: k, value: (pre.credentials || {})[k] || '' }); });
    f.push({ name: 'priority', label: 'Priority (1 = first)', type: 'number', value: '100' });
    f.push({ name: 'primary', label: 'Make it the main one?', type: 'select', options: [['', 'No'], ['1', 'Yes']], value: '' });
    form('Add ' + cat + ' credential', 'Test it after saving. Switch providers any time with Make main.', f, 'Save', function (v) {
      var cr = {}; CFIELDS[cat].forEach(function (k) { if (v['f_' + k]) cr[k] = v['f_' + k]; });
      ctl('/credentials', 'POST', { category: cat, provider: v.provider, label: v.label || (v.provider + ' ' + cat), credentials: cr, priority: Number(v.priority) || 100, is_primary: !!v.primary }).then(function () { toast('Saved'); closeSheet(); render(); }).catch(fail);
    });
  }
  function credEnv(cat) { hq('/env-import', 'POST', { category: cat }).then(function (r) { if (!Object.keys(r.credentials).length) return toast('Nothing set in the environment for ' + cat); credForm(cat, { provider: r.provider, label: r.provider + ' (from environment)', credentials: r.credentials }); }).catch(fail); }

  /* ---------------- audit ---------------- */
  function vAudit() {
    hq('/audit').then(function (j) {
      view('<div class="mut" style="margin-bottom:8px">Everything done from this panel and the control panel.</div>' + (j.items.length ? j.items.map(function (a) {
        return '<div class="row"><div class="name">' + esc(String(a.action).replace(/_/g, ' ').toLowerCase()) + '</div><div class="sub">' + esc(a.admin_email || '') + ' · ' + when(a.created_at) + (a.target_label || a.target_id ? ' · ' + esc(a.target_label || a.target_id) : '') + '</div>' + (a.new_value ? '<div class="sub">' + esc(String(a.new_value).slice(0, 160)) + '</div>' : '') + '</div>';
      }).join('') : '<div class="row mut">Nothing yet.</div>'));
    }).catch(function (e) { view('<div class="bad">' + esc(e.message) + '</div>'); fail(e); });
  }

  /* ---------------- clicks ---------------- */
  document.addEventListener('click', function (ev) {
    var el = ev.target.closest('[data-act]'); if (!el) { if (ev.target === modal) closeSheet(); return; }
    var act = el.getAttribute('data-act'), id = el.getAttribute('data-id');
    if (el.tagName === 'A') ev.preventDefault();
    if (act === 'login') return doLogin();
    if (act === 'logout') { try { sessionStorage.removeItem('ctok'); } catch (e) {} TOK = ''; return showLogin(); }
    if (act === 'close') return closeSheet();
    if (act === 'submit') { if (formCb) formCb(); return; }
    if (act === 'tab') { S.tab = el.getAttribute('data-tab'); return render(); }
    if (act === 'refresh') return render();
    if (act === 'user') return openUser(id);
    if (act.indexOf('u-') === 0) return userAct(act, id, el);
    if (act.indexOf('p-') === 0) return postAct(act, id);
    if (act === 'usearch') { S.users.q = document.getElementById('uq').value; S.users.page = 0; return render(); }
    if (act === 'ufilter') { S.users.filter = el.getAttribute('data-f'); S.users.page = 0; return render(); }
    if (act === 'upage') { S.users.page = Math.max(0, S.users.page + Number(el.getAttribute('data-d'))); return render(); }
    if (act === 'psearch') { S.posts.q = document.getElementById('pq').value; S.posts.page = 0; return render(); }
    if (act === 'pfilter') { S.posts.filter = el.getAttribute('data-f'); S.posts.page = 0; return render(); }
    if (act === 'ppage') { S.posts.page = Math.max(0, S.posts.page + Number(el.getAttribute('data-d'))); return render(); }
    if (act === 'rfilter') { S.reports.status = el.getAttribute('data-f'); return render(); }
    if (act === 'r-resolve') return hq('/reports/' + id + '/resolve', 'POST', { status: el.getAttribute('data-s') }).then(function () { toast('Done'); render(); }).catch(fail);
    if (act === 'broadcast') {
      var aud = document.getElementById('ba').value; if (aud === 'country') aud = 'country:' + document.getElementById('bc').value.trim();
      var body = document.getElementById('bb').value.trim(); if (!body) return toast('Write a message first');
      return confirmBox('Send this message?', 'It goes to: ' + esc(aud) + '. This cannot be undone.', 'Send now', function () { hq('/broadcast', 'POST', { title: document.getElementById('bt').value, body: body, audience: aud }).then(function (j) { toast('Sending to ' + j.targeted + ' people'); closeSheet(); render(); }).catch(fail); });
    }
    if (act === 'delword') return ctl('/banned-words/' + id, 'DELETE').then(function () { toast('Removed'); render(); }).catch(fail);
    if (act === 'org-new') return form('New organization', '', [{ name: 'name', label: 'Name' }, { name: 'category', label: 'Category' }, { name: 'description', label: 'Description', type: 'textarea' }], 'Create', function (v) { ctl('/organizations', 'POST', v).then(function () { toast('Created'); closeSheet(); render(); }).catch(fail); });
    if (act === 'org-invite') return form('Invite a member', '', [{ name: 'username', label: 'Username' }, { name: 'role', label: 'Role', type: 'select', options: [['contributor', 'Contributor'], ['editor', 'Editor'], ['admin', 'Admin']], value: 'contributor' }], 'Invite', function (v) { ctl('/organizations/' + id + '/invite', 'POST', v).then(function () { toast('Invited'); closeSheet(); }).catch(fail); });
    if (act === 'org-del') return confirmBox('Delete ' + el.getAttribute('data-name') + '?', 'This removes the organization.', 'Delete', function () { ctl('/organizations/' + id, 'DELETE').then(function () { toast('Deleted'); closeSheet(); render(); }).catch(fail); }, true);
    if (act === 'preset') return confirmBox('Apply ' + el.getAttribute('data-n') + ' mode?', 'This changes many switches at once.', 'Apply', function () { hq('/preset/' + el.getAttribute('data-n'), 'POST', {}).then(function () { toast('Applied'); closeSheet(); render(); }).catch(fail); });
    if (act === 'banner') return hq('/banner', 'POST', { text: document.getElementById('bn').value, duration: '24hours' }).then(function () { toast('Banner is live for 24 hours'); }).catch(fail);
    if (act === 'banner-off') return hq('/banner', 'POST', { text: '' }).then(function () { toast('Banner removed'); }).catch(fail);
    if (act === 'sus-act') return hq('/suspicious/' + id + '/action', 'POST', { action: el.getAttribute('data-a') }).then(function (r) { toast(r.note || 'Done'); render(); }).catch(fail);
    if (act === 'sus-scan') return hq('/suspicious/scan', 'POST', {}).then(function () { toast('Scan finished'); render(); }).catch(fail);
    if (act === 'c-del') return hq('/comments/' + id + '/delete', 'POST', {}).then(function () { toast('Comment deleted'); render(); }).catch(fail);
    if (act === 'csearch') { S.cq = document.getElementById('cq').value; return render(); }
    if (act === 'cred-env') return credEnv(el.getAttribute('data-c'));
    if (act === 'cred-test') return ctl('/credentials/' + id + '/test', 'POST', {}).then(function (r) { toast((r.ok || (r.result && r.result.ok)) ? 'Works' : 'Failed: ' + ((r.result && r.result.message) || r.message || '')); render(); }).catch(fail);
    if (act === 'cred-primary') return ctl('/credentials/' + id + '/set-primary', 'POST', {}).then(function () { toast('Now the main one'); render(); }).catch(fail);
    if (act === 'cred-off') return ctl('/credentials/' + id + '/deactivate', 'POST', {}).then(function () { toast('Switched off'); render(); }).catch(fail);
    if (act === 'cred-on') return ctl('/credentials/' + id + '/activate', 'POST', {}).then(function () { toast('Switched on'); render(); }).catch(fail);
    if (act === 'cred-del') return confirmBox('Delete this credential?', '', 'Delete', function () { ctl('/credentials/' + id, 'DELETE').then(function () { toast('Deleted'); closeSheet(); render(); }).catch(fail); }, true);
    if (act === 'cred-new') return credForm(el.getAttribute('data-c'), {});
    if (act === 'addword') { var w2 = document.getElementById('bw').value.trim(); if (!w2) return; return hq('/banned-words', 'POST', { words: w2 }).then(function () { toast('Added'); render(); }).catch(fail); }
    if (act === 'wordtest') return hq('/banned-words/test', 'POST', { text: document.getElementById('wt').value }).then(function (r) { document.getElementById('wr').innerHTML = r.blocked ? '<span class="bad">Blocked.</span> Others would see: ' + esc(r.masked) : '<span class="ok">Allowed.</span>'; }).catch(fail);
    if (act === 'delword2') return hq('/banned-words/remove', 'POST', { word: el.getAttribute('data-w') }).then(function () { toast('Removed'); render(); }).catch(fail);
    if (act === 'flag') return hq('/switches/' + el.getAttribute('data-key'), 'POST', { value: el.getAttribute('data-val') }).then(function () { toast('Saved'); render(); }).catch(fail);
    if (act === 'maint') { var on = el.getAttribute('data-on') === '1'; return confirmBox(on ? 'Turn maintenance ON?' : 'Turn maintenance OFF?', on ? 'Every user is locked out of the app until you turn it off.' : 'The app opens for everyone again.', on ? 'Turn ON' : 'Turn OFF', function () { hq('/maintenance', 'POST', { on: on, message: document.getElementById('mm') ? document.getElementById('mm').value : undefined }).then(function () { toast(on ? 'Maintenance ON' : 'Maintenance OFF'); closeSheet(); render(); }).catch(fail); }, on); }
    if (act === 'minver') return hq('/min-version', 'POST', { version: Number(document.getElementById('mv').value) }).then(function () { toast('Saved'); }).catch(fail);
    if (act === 'globallogout') return form('Log out everyone', 'Type LOGOUT EVERYONE to confirm.', [{ name: 'confirm', label: 'Confirmation' }], 'Log everyone out', function (v) { hq('/global-logout', 'POST', { confirm: v.confirm }).then(function () { toast('Everyone logged out'); closeSheet(); render(); }).catch(fail); }, true);
  });
  document.addEventListener('change', function (ev) {
    if (ev.target.id === 'ba') { var c = document.getElementById('bc'); if (c) c.style.display = ev.target.value === 'country' ? 'block' : 'none'; }
  });
  document.addEventListener('keydown', function (ev) {
    if (ev.key !== 'Enter') return;
    if (ev.target.id === 'uq') document.querySelector('[data-act="usearch"]').click();
    if (ev.target.id === 'pq') document.querySelector('[data-act="psearch"]').click();
    if (ev.target.id === 'pw') doLogin();
  });

  function boot() {
    if (!TOK) return showLogin();
    hq('/me').then(function (j) { S.admin = j.admin; shell(); }).catch(function (e) { if (e.message !== 'login') showLogin('Could not reach the server'); });
  }
  boot();
})();
