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
      else if (f.type === 'userpick') h += '<input name="' + f.name + '" data-pick="1" autocomplete="off" placeholder="Start typing..." value="' + esc(f.value || '') + '"><div id="pickres" class="box" style="display:none;margin-top:4px;padding:4px;max-height:220px"></div>';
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
  var TABS = [
    ['#', 'Command center'], ['overview', 'Overview'], ['health', 'System check'],
    ['#', 'Creator program'], ['cr_overview', 'Creator overview'], ['cr_apps', 'Applications'], ['cr_tasks', 'Tasks'], ['cr_people', 'Task performance'], ['cr_board', 'Leaderboard'], ['cr_misses', 'Skipped challenges'], ['cr_content', 'Challenge screen text'], ['cr_countries', 'Eligible countries'], ['cr_settings', 'Rules & BX'],
    ['#', 'People & content'], ['users', 'Users'], ['appeals', 'Appeal requests'], ['contact', 'Contact messages'], ['chatmedia', 'Chat media'], ['videocall', 'Video call'], ['feedset', 'Feed & Reels'], ['ads', 'Ads'], ['updatehub', 'Update Hub'], ['money', 'Money'], ['hashtags', 'Hashtags'], ['lookup', 'Look Up'], ['payouts', 'Payouts'], ['adnet', 'Ad networks'], ['glowshop', 'Shop: Profile glow'], ['quicklogin', 'Fingerprint login'], ['cdn', 'CDN'], ['fakelikes', 'Fake engagement'], ['recharge', 'Recharge'], ['moneyctl', 'Money control'], ['website', 'Website'], ['stories', 'Stories'], ['social', 'Social'], ['agent', 'AI Agent'], ['aikeys', 'AI Keys'], ['aictl', 'AI Control'], ['usernames', 'Usernames'], ['deleted', 'Deleted accounts'], ['signups', 'Sign-up codes'], ['posts', 'Posts'], ['comments', 'Comments'], ['reports', 'Reports'], ['suspicious', 'Suspicious'],
    ['#', 'Communicate'], ['messages', 'Messages'],
    ['#', 'Control'], ['switches', 'Switches & versions'], ['safety', 'Safety'], ['geo', 'Locations'], ['live', 'Live'],
    ['#', 'Admin'], ['credentials', 'Credentials'], ['orgs', 'Organizations'], ['audit', 'Audit']
  ];
  var TITLES = { overview: ['Overview', 'Users, growth, content and traffic at a glance'], health: ['System check', 'Live test that blocks, switches and logout are enforced'],
    cr_overview: ['Creator overview', 'How the creator program is doing'], cr_apps: ['Creator applications', 'Who applied, what they meet, what they still need'], cr_tasks: ['Creator tasks', 'Daily and weekly challenges - create, edit and drop them'],
    cr_people: ['Task performance', 'Who completes their tasks and who does not'], cr_board: ['Leaderboard', 'BX ranking of creators'], cr_content: ['Challenge screen text', 'Header, title, description, read-more and buttons that creators see'], cr_misses: ['Skipped challenges', 'Approve (excuse) or decline missed tasks'], cr_countries: ['Eligible countries', 'Where people can apply to become a creator'], cr_settings: ['Rules & BX', 'Targets, thresholds and rewards'],
    appeals: ['Appeal requests', 'People who are blocked or suspended asking to be let back in'], contact: ['Contact messages', 'Messages people sent from inside the app'], feedset: ['Feed & Reels', 'How long watched posts stay hidden, and the never-empty plan B'], hashtags: ['Hashtags', 'Create hashtags, set who may use them and how much they boost'], lookup: ['Look Up', 'Posts and comments where someone asked you to take a look'], payouts: ['Payouts', 'Withdrawals to approve, the fee, the banks and who may save payout accounts'], quicklogin: ['Fingerprint login', 'Switch fingerprint login on or off, set how often people must type their password, and switch it off for one person'], glowshop: ['Shop: Profile animated glow', 'Prices, colours, discounts, free glow for people, and who has it'], adnet: ['Ad networks', 'Switch Google AdMob and Unity Ads on or off and choose how often each one shows'], cdn: ['CDN', 'Serve videos through Gcore, set the monthly limit, and fall back to Backblaze'], fakelikes: ['Fake engagement', 'Add likes to a post. They show in the app like real ones'], recharge: ['Recharge', 'Ask users to pay to keep using the app, and see who paid, who is locked and who left'], moneyctl: ['Money control', 'Add or remove money, freeze withdrawals, not payable money, ad revenue and content bonuses'], website: ['Website', 'Switch the website on or off, set the download link, contact and Security Hub rules'], money: ['Money', 'Ad revenue, Stars, wallets and withdrawals'], updatehub: ['Update Hub', 'Publish a new app version and lock parts of the app for old versions'], ads: ['Ads', 'Feed, reel, video and banner ads: create, how often they show, and the numbers'], videocall: ['Video call', 'Who can call, for how long, how often, and the Agora key'], chatmedia: ['Chat media', 'Voice notes, photos and videos sent inside chats'], stories: ['Stories', 'Live 24-hour stories - remove anything that breaks the rules'], social: ['Social', 'Friends, follows, views and who is online'], aictl: ['AI Control', 'Switch the assistant and each feature on or off, set tokens and how often it appears'], aikeys: ['AI Keys', 'Add Gemini keys, test them, and let the app switch between them when one runs out'], agent: ['AI Agent', 'The knowledge your AI assistant uses, and its connection key'], usernames: ['Usernames', 'Every username is unique - find and fix clashes'], deleted: ['Deleted accounts', 'Accounts that closed themselves or were deleted - wipe them for good'], signups: ['Sign-up codes', 'Email codes people are using to create accounts'],
    users: ['Users', 'Find and manage any account'], posts: ['Posts', 'Review, boost or limit posts'], comments: ['Comments', 'Search and remove comments'], reports: ['Reports', 'What people reported'], suspicious: ['Suspicious activity', 'Accounts that look hacked or abusive'],
    messages: ['Messages', 'Broadcast to everyone or a group'], switches: ['Switches & versions', 'Turn parts of the app on or off, banner, maintenance and forced updates'], safety: ['Safety', 'Blocked words and filters'], geo: ['Locations', 'Where users are'], live: ['Live activity', 'What is happening right now'],
    credentials: ['Credentials', 'Service keys'], orgs: ['Organizations', 'Brand and group accounts'], audit: ['Audit log', 'Everything admins did'] };
  function shell() {
    app.innerHTML = '<header><div class="top"><div class="brand">Connecto <i>HQ</i></div><div><span class="mut" style="font-size:12px">' + esc(S.admin ? S.admin.email : '') + '</span> <button class="btn s" data-act="logout">Sign out</button></div></div><div class="nav">' +
      TABS.map(function (t) { return t[0] === '#' ? '<div class="grp">' + t[1] + '</div>' : '<button data-act="tab" data-tab="' + t[0] + '" class="' + (S.tab === t[0] ? 'on' : '') + '">' + t[1] + '</button>'; }).join('') + '</div></header><main id="view"><div class="mut">Loading...</div></main>';
    render();
  }
  function view(h) { var v = document.getElementById('view'); if (v) { var t = TITLES[S.tab]; v.innerHTML = (t ? '<div class="pagehead"><div><h1>' + esc(t[0]) + '</h1><div class="sub">' + esc(t[1]) + '</div></div><button class="btn s" data-act="refresh">Refresh</button></div>' : '') + h; } }
  function render() {
    var t = S.tab;
    document.querySelectorAll('.nav button').forEach(function (b) { b.classList.toggle('on', b.getAttribute('data-tab') === t); });
    view('<div class="mut">Loading...</div>');
    var V = { overview: vOverview, users: vUsers, appeals: vAppeals, contact: vContact, chatmedia: vChatMedia, videocall: vVideoCall, feedset: vFeedSet, ads: vAds, updatehub: vUpdateHub, money: vMoney, hashtags: vHashtags, lookup: vLookup, payouts: vPayouts, adnet: vAdNet, glowshop: vGlowShop, quicklogin: vQuickLogin, cdn: vCdn, fakelikes: vFakeLikes, recharge: vRecharge, moneyctl: vMoneyCtl, website: vWebsite, stories: vStories, social: vSocial, agent: vAgent, aikeys: vAiKeys, aictl: vAiCtl, usernames: vUsernames, deleted: vDeleted, signups: vSignups, posts: vPosts, reports: vReports, messages: vMessages, safety: vSafety, orgs: vOrgs, switches: vSwitches, audit: vAudit, health: vHealth, suspicious: vSuspicious, comments: vComments, geo: vGeo, credentials: vCreds, live: vLive,
      cr_overview: vCrOverview, cr_apps: vCrApps, cr_tasks: vCrTasks, cr_people: vCrPeople, cr_board: vCrBoard, cr_misses: vCrMisses, cr_content: vCrContent, cr_countries: vCrCountries, cr_settings: vCrSettings };
    (V[t] || vOverview)();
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
  /* ---- tiny chart helpers (inline SVG, no library) ---- */
  function nums(rows, k) { return (rows || []).map(function (r) { return Number(r[k]) || 0; }); }
  function spark(vals, color) {
    if (!vals || vals.length < 2) return '';
    var w = 90, h = 34, mx = Math.max.apply(null, vals), mn = Math.min.apply(null, vals), r = (mx - mn) || 1;
    var pts = vals.map(function (v, i) { return (i * (w / (vals.length - 1))).toFixed(1) + ',' + (h - 3 - ((v - mn) / r) * (h - 8)).toFixed(1); }).join(' ');
    return '<svg width="' + w + '" height="' + h + '" viewBox="0 0 ' + w + ' ' + h + '"><polyline fill="none" stroke="' + (color || 'var(--acc)') + '" stroke-width="2" stroke-linejoin="round" points="' + pts + '"/></svg>';
  }
  function chartBox(title, sub, inner) { return '<div class="chart"><h3>' + esc(title) + '</h3><div class="sub">' + esc(sub || '') + '</div>' + inner + '</div>'; }
  function barChart(rows, xk, yk, color) {
    rows = rows || []; if (!rows.length) return '<div class="mut">no data yet</div>';
    var W = 520, H = 150, pad = 18, vals = nums(rows, yk), mx = Math.max.apply(null, vals.concat([1])), bw = (W - 10) / rows.length;
    var h = '<svg viewBox="0 0 ' + W + ' ' + H + '" preserveAspectRatio="none">';
    rows.forEach(function (r, i) {
      var bh = (vals[i] / mx) * (H - pad - 8), x = 5 + i * bw;
      h += '<rect x="' + (x + 1).toFixed(1) + '" y="' + (H - pad - bh).toFixed(1) + '" width="' + Math.max(2, bw - 3).toFixed(1) + '" height="' + bh.toFixed(1) + '" rx="2" fill="' + (color || 'var(--acc)') + '"><title>' + esc(r[xk]) + ': ' + vals[i] + '</title></rect>';
      if (rows.length <= 16 || i % Math.ceil(rows.length / 8) === 0) h += '<text x="' + (x + bw / 2).toFixed(1) + '" y="' + (H - 4) + '" text-anchor="middle">' + esc(String(r[xk]).slice(-5)) + '</text>';
    });
    return h + '</svg>';
  }
  function lineChart(rows, xk, yk, color) {
    rows = rows || []; if (rows.length < 2) return '<div class="mut">not enough days yet</div>';
    var W = 520, H = 150, pad = 18, vals = nums(rows, yk), mx = Math.max.apply(null, vals.concat([1])), step = (W - 20) / (rows.length - 1), c = color || 'var(--acc)';
    var pts = vals.map(function (v, i) { return [10 + i * step, H - pad - (v / mx) * (H - pad - 12)]; });
    var path = pts.map(function (p, i) { return (i ? 'L' : 'M') + p[0].toFixed(1) + ' ' + p[1].toFixed(1); }).join(' ');
    var h = '<svg viewBox="0 0 ' + W + ' ' + H + '" preserveAspectRatio="none"><path d="' + path + ' L' + pts[pts.length - 1][0].toFixed(1) + ' ' + (H - pad) + ' L10 ' + (H - pad) + ' Z" fill="' + c + '" opacity=".12"/><path d="' + path + '" fill="none" stroke="' + c + '" stroke-width="2.4" stroke-linejoin="round"/>';
    pts.forEach(function (p, i) { h += '<circle cx="' + p[0].toFixed(1) + '" cy="' + p[1].toFixed(1) + '" r="3" fill="' + c + '"><title>' + esc(rows[i][xk]) + ': ' + vals[i] + '</title></circle>'; });
    [0, Math.floor(rows.length / 2), rows.length - 1].forEach(function (i) { h += '<text x="' + pts[i][0].toFixed(1) + '" y="' + (H - 4) + '" text-anchor="middle">' + esc(String(rows[i][xk]).slice(-5)) + '</text>'; });
    return h + '</svg>';
  }
  function hbars(rows, lk, vk) {
    rows = (rows || []).slice(0, 8); if (!rows.length) return '<div class="mut">no data yet</div>';
    var mx = Math.max.apply(null, nums(rows, vk).concat([1]));
    return rows.map(function (r) { var v = Number(r[vk]) || 0; return '<div style="margin:7px 0"><div style="display:flex;justify-content:space-between;font-size:12px"><span>' + esc(typeof lk === 'function' ? lk(r) : r[lk]) + '</span><b>' + n(v) + '</b></div><div class="pb"><i style="width:' + Math.max(2, v / mx * 100) + '%"></i></div></div>'; }).join('');
  }
  function HK(l, v, sub, sp, tone) { return '<div class="k"><span>' + esc(l) + '</span><b>' + esc(v) + '</b>' + (sub ? '<i class="' + (tone || '') + '">' + esc(sub) + '</i>' : '') + (sp || '') + '</div>'; }
  var OV = [['cc', 'Command center'], ['growth', 'Users & growth'], ['content', 'Content & chat'], ['geo', 'Geography'], ['traffic', 'Traffic & clicks'], ['security', 'Security & email']];
  function vOverview() {
    var sub = S.ov || 'cc';
    Promise.all([call('/api/v1/admin/analytics', '/summary'), hq('/creator/overview').catch(function () { return null; }), fetch('/api/v1/system/status').then(function (r) { return r.json(); }).catch(function () { return {}; })]).then(function (R) {
      var d = R[0].data, cr = R[1], st = R[2] || {}, u = d.users, a = d.active, p = d.presence, po = d.posts, c = d.chat, f = d.funnel, h = '';
      h += '<div class="subtabs">' + OV.map(function (o) { return '<button data-act="ovtab" data-t="' + o[0] + '" class="' + (sub === o[0] ? 'on' : '') + '">' + o[1] + '</button>'; }).join('') + '</div>';
      if (sub === 'cc') {
        var off = Object.keys(st.switches || {}).filter(function (k) { return k !== 'maintenance_mode' && /_enabled$/.test(k) ? st.switches[k] === 'false' : (k === 'read_only_mode' && st.switches[k] === 'true'); });
        h += '<div class="banner ' + (st.maintenance ? 'bad' : off.length ? '' : 'good') + '"><b>App status: ' + (st.maintenance ? 'IN MAINTENANCE' : off.length ? 'Running with ' + off.length + ' switch(es) off' : 'Everything is on') + '</b><div class="sub">' + (st.maintenance ? 'Users are locked out. Go to Switches & versions to reopen.' : off.length ? 'Off: ' + esc(off.map(function (x) { return x.replace(/_/g, ' '); }).join(', ')) : 'No switches are off.') + (st.banner ? ' Banner showing: "' + esc(st.banner) + '"' : '') + '</div></div>';
        h += '<div class="hero">' + HK('Online now', n(p.onlineCount), n(p.chattingNow) + ' chatting', spark(nums(d.activeTrend, 'users'))) + HK('Daily active (24h)', n(a.dau), 'Stickiness ' + a.stickiness + '%', spark(nums(d.activeTrend, 'users'), 'var(--ok)')) + HK('Monthly active', n(a.mau), n(a.wau) + ' weekly') + HK('New accounts today', n(u.newToday), n(u.new7d) + ' this week', spark(nums(po.perDay, 'c'), 'var(--warn)')) + HK('Total accounts', n(u.total), n(u.twofaOn) + ' use 2FA') + HK('Posts today', n(po.today), n(po.viral) + ' viral', spark(nums(po.perDay, 'c'))) + HK('Messages today', n(c.messagesToday), n(c.chattersToday) + ' people chatting') + '</div>';
        if (cr) h += '<h2>Creator program</h2><div class="hero">' + HK('Creators', n(cr.creators)) + HK('Waiting for review', n(cr.pending + cr.qualified), n(cr.qualified) + ' fully qualified', '', cr.qualified ? 'up' : '') + HK('Approved', n(cr.approved)) + HK('Tasks done / missed', n(cr.challengesDone) + ' / ' + n(cr.challengesMissed)) + HK('BX issued', n(cr.bxIssued)) + '</div>';
        h += '<div class="charts">' + chartBox('Active users per day', 'People who opened the app', lineChart(d.activeTrend, 'd', 'users')) + chartBox('Posts per day', 'New posts', barChart(po.perDay, 'd', 'c', 'var(--ok)')) +
          chartBox('Retention', 'Share of new users who come back', barChart([{ d: 'Day 1', v: d.retention.day1.percent }, { d: 'Day 7', v: d.retention.day7.percent }, { d: 'Day 30', v: d.retention.day30.percent }], 'd', 'v', 'var(--warn)')) + chartBox('Top countries', 'Accounts by country', hbars(d.geo.usersByCountry, 'k', 'c')) + '</div>';
        h += '<div class="two">' + T('Online now', [['Who', function (r) { return '<span class="dot"></span>' + esc(r.name) + (r.chatting ? ' <span class="tag b">chatting</span>' : ''); }, '', 1], ['Where', function (r) { return [r.state, r.country].filter(Boolean).join(', '); }], ['Screen', 'screen']], p.online) + T('Highest engagement (30d)', [['Post', function (r) { return esc(r.title || '(media post)') + ' <span class="mut">@' + esc(r.username) + '</span>'; }, '', 1], ['Likes', 'likes', 'n'], ['Views', 'views', 'n']], po.top) + '</div>';
      } else if (sub === 'growth') {
        h += '<div class="hero">' + HK('Total accounts', n(u.total)) + HK('New today', n(u.newToday)) + HK('New 7 days', n(u.new7d)) + HK('New 30 days', n(u.new30d)) + HK('Logged in', n(u.loggedInAccounts)) + HK('Logged out', n(u.loggedOutAccounts)) + '</div>';
        h += '<div class="hero">' + HK('DAU', n(a.dau)) + HK('WAU', n(a.wau)) + HK('MAU', n(a.mau)) + HK('Stickiness', a.stickiness + '%', 'DAU / MAU') + HK('Day-1 retention', d.retention.day1.percent + '%') + HK('Day-7 retention', d.retention.day7.percent + '%') + HK('Day-30 retention', d.retention.day30.percent + '%') + '</div>';
        h += '<div class="charts">' + chartBox('Active users per day', '', lineChart(d.activeTrend, 'd', 'users')) + chartBox('Events per day', 'Taps and screens', barChart(d.activeTrend, 'd', 'events', 'var(--warn)')) + '</div>';
        h += '<h2>Accounts quality</h2><div class="hero">' + HK('Email verified', u.emailVerified == null ? '?' : n(u.emailVerified)) + HK('2FA on', n(u.twofaOn)) + HK('2FA off', n(u.twofaOff)) + '</div>';
        h += '<div class="two">' + T('Recently offline', [['Who', 'name'], ['Where', function (r) { return [r.state, r.country].filter(Boolean).join(', '); }], ['Last seen', function (r) { return when(r.lastPing); }]], p.recentlyOffline) + T('Online by country', [['Country', 'country'], ['Online', 'count', 'n']], p.onlineByCountry) + '</div>';
      } else if (sub === 'content') {
        var pc = [['Post', function (r) { return esc(r.title || '(media post)') + ' <span class="mut">@' + esc(r.username) + '</span>'; }, '', 1], ['Likes', 'likes', 'n'], ['Comments', 'comments', 'n'], ['Views', 'views', 'n']];
        h += '<div class="hero">' + HK('Posts today', n(po.today)) + HK('Posts 7 days', n(po.last7d)) + HK('Posts 30 days', n(po.last30d)) + HK('Viral posts', n(po.viral)) + HK('Messages today', n(c.messagesToday)) + HK('Messages 7d', n(c.messages7d)) + HK('Messages 30d', n(c.messages30d)) + HK('Chatters today', n(c.chattersToday)) + HK('Active chats', n(c.activeConversationsToday)) + HK('Profile views today', n(d.profileViews.today)) + HK('Profile views 30d', n(d.profileViews.last30d)) + '</div>';
        h += '<div class="charts">' + chartBox('Posts per day', '', barChart(po.perDay, 'd', 'c', 'var(--ok)')) + '</div><div class="two">' + T('Highest engagement (30d)', pc, po.top) + T('Lowest engagement (older than 24h)', pc, po.lowest) + '</div>';
      } else if (sub === 'geo') {
        h += '<div class="charts">' + chartBox('Accounts by country', '', hbars(d.geo.usersByCountry, 'k', 'c')) + chartBox('Active in 30 days by country', '', hbars(d.geo.activeByCountry30d, 'k', 'c')) + '</div><div class="two">' + T('Accounts by state', [['State', function (r) { return r.k + ', ' + r.country; }], ['Accounts', 'c', 'n']], d.geo.usersByState) + T('Active in 30 days by state', [['State', function (r) { return r.k + ', ' + r.country; }], ['Users', 'c', 'n']], d.geo.activeByState30d) + '</div>';
      } else if (sub === 'traffic') {
        h += '<div class="charts">' + chartBox('Where opens come from', 'Last 30 days', hbars(d.events.traffic30d, 'k', 'c')) + chartBox('Top screens', 'Last 30 days', hbars(d.events.topScreens30d, 'k', 'c')) + chartBox('Devices', 'Phone models', hbars(d.events.deviceModels30d, 'k', 'c')) + '</div><div class="two">' +
          T('Top buttons', [['Button', 'button'], ['Screen', 'screen'], ['Clicks', 'c', 'n']], d.events.topButtons30d) + T('All app events', [['Event', 'name'], ['Count', 'c', 'n'], ['Users', 'users', 'n']], d.events.top30d) + T('API actions', [['Endpoint', 'path'], ['Count', 'c', 'n'], ['Failed', 'failed', 'n']], d.events.topApi30d) + '</div>';
      } else {
        h += '<h2>Sign-up, login and security (30 days)</h2><div class="grid">' + pair(f.last30d).map(function (x) { return K(x[0].replace(/_/g, ' '), n(x[1]), '24h: ' + n(f.last24h[x[0]])); }).join('') + '</div>';
        h += '<div class="two" style="margin-top:12px">' + T('2FA actions', [['Action', 'name'], ['OK', 'ok', 'n'], ['Failed', 'failed', 'n']], d.security.twofaEvents30d) + T('Device approval', [['Action', 'name'], ['Count', 'c', 'n']], d.security.deviceEvents30d) + T('Emails by subject', [['Subject', 'subject'], ['Result', 'name'], ['Count', 'c', 'n']], d.emails.bySubject30d) + T('Email failures', [['Reason', 'reason'], ['Count', 'c', 'n']], d.emails.failureReasons30d) + '</div>';
      }
      h += '<div class="mut" style="margin-top:16px;font-size:12px">Updated ' + new Date(d.generatedAt).toLocaleTimeString() + '.</div>';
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
        '<button class="btn s" data-act="u-warn" ' + a + '>Policy violation / warn</button><button class="btn s" data-act="u-hold" ' + a + '>Lock app until verified</button>' + (X.hold ? '<button class="btn p s" data-act="u-holdlift" ' + a + '>Unlock app</button>' : '') + '<button class="btn s" data-act="u-ceo" data-on="' + (X.isCeo ? 0 : 1) + '" ' + a + '>' + (X.isCeo ? 'Remove CEO (locks apply again)' : 'Make CEO (skips all locks)') + '</button><button class="btn d s" data-act="u-bandev" ' + a + '>Ban their devices</button>' +
        (X.strikes && X.strikes.length ? '<button class="btn s" data-act="u-strikes0" ' + a + '>Clear strikes</button>' : '') +
        '<button class="btn s" data-act="u-logout" ' + a + '>Log out user</button><button class="btn s" data-act="u-logout2" ' + a + '>Log out + forget devices</button>' +
        '<button class="btn s" data-act="u-verify" data-on="' + (u.is_verified ? 0 : 1) + '" ' + a + '>' + (u.is_verified ? 'Remove verified' : 'Verify') + '</button>' +
        '<button class="btn s" data-act="u-2fa" ' + a + '>Reset 2FA</button><button class="btn s" data-act="u-reset" ' + a + '>Send password reset email</button><button class="btn s" data-act="u-email" ' + a + '>Change email</button>' +
        '<button class="btn s" data-act="u-notify" ' + a + '>Send system message</button>' +
        '<button class="btn s" data-act="u-setpw" ' + a + '>Change password</button><button class="btn s" data-act="u-pwinfo" ' + a + '>Password look-up</button><button class="btn s" data-act="u-username" data-un="' + esc(u.username || '') + '" ' + a + '>Change username</button><button class="btn p s" data-act="u-name" data-fn="' + esc(u.first_name || '') + '" data-sn="' + esc(u.surname || '') + '" data-un="' + esc(u.username || '') + '" ' + a + '>Change name</button>' +
        (u.account_status !== 'deleted' ? '<button class="btn d s" data-act="u-purge" ' + a + '>Delete permanently</button>' : '') +
        (u.account_status === 'deleted' ? '<button class="btn p s" data-act="u-restore" ' + a + '>Restore account</button><button class="btn d s" data-act="u-purge" ' + a + '>Delete permanently</button>' : '<button class="btn d s" data-act="u-delete" ' + a + '>Delete account</button>') + '</div>';
      h += '<h2>Devices</h2>' + (j.sessions.length ? j.sessions.map(function (s) { return '<div class="sub">' + esc([s.device_type, s.device_model, s.os_version].filter(Boolean).join(' · ') || 'device') + ' · seen ' + when(s.last_seen_at) + (s.revoked_at ? ' · signed out' : '') + '</div>'; }).join('') : '<div class="sub">No sessions.</div>');
      h += '<h2>Recent activity</h2>' + (j.events.length ? j.events.map(function (e) { return '<div class="row" style="padding:8px 10px"><div class="name" style="font-size:14px">' + esc(niceAct(e)) + '</div><div class="sub">' + when(e.created_at) + '</div></div>'; }).join('') : '<div class="sub">Nothing recorded yet.</div>');
      h += '<div class="acts"><button class="btn" data-act="close">Close</button></div>';
      openSheet(h);
    }).catch(fail);
  }
  function userAct(act, id, el) {
    var done = function (msg) { return function () { toast(msg); closeSheet(); render(); }; };
    if (act === 'u-block') form('Block this user', 'They are signed out and cannot use the app.', [{ name: 'duration', label: 'For how long', type: 'select', options: DUR, value: 'forever' }, { name: 'reason', label: 'Reason (the user can see it)', type: 'textarea' }], 'Block', function (v) { hq('/users/' + id + '/block', 'POST', v).then(done('User blocked')).catch(fail); }, true);
    else if (act === 'u-suspend') form('Suspend this user', 'Temporary. They are signed out until it ends.', [{ name: 'duration', label: 'For how long', type: 'select', options: DUR.slice(0, 6), value: '7days' }, { name: 'reason', label: 'Reason', type: 'textarea' }], 'Suspend', function (v) { hq('/users/' + id + '/suspend', 'POST', v).then(done('User suspended')).catch(fail); }, true);
    else if (act === 'u-restrict') form('Restrict this user', 'Pick what to switch off and for how long. Each one has its own timer. They can still use everything else.', RKEYS.map(function (k) { return { name: k[0], label: k[1], type: 'select', options: RDUR, value: '' }; }), 'Apply', function (v) { var items = []; RKEYS.forEach(function (k) { if (v[k[0]]) items.push({ key: k[0], duration: v[k[0]] }); }); if (!items.length) return toast('Pick at least one'); hq('/users/' + id + '/restrict-items', 'POST', { items: items }).then(done('Restrictions applied')).catch(fail); });
    else if (act === 'u-setpw') form('Change password', 'Type the new password. The old one stops working right now and the person is signed out everywhere. Or let Connecto make a strong temporary one.', [{ name: 'password', label: 'New password (8 or more characters)', ph: 'new password' }], 'Set this password', function (v) { var p = String(v.password || ''); if (p.length < 8) { toast('Use at least 8 characters'); return; } hq('/users/' + id + '/set-password', 'POST', { password: p }).then(function () { toast('Password changed. Tell the person the new password.'); closeSheet(); }).catch(fail); }, true);
    else if (act === 'u-pwinfo') hq('/users/' + id + '/password-info').then(function (r) {
      openSheet('<h3>Password look-up</h3><div class="sub">' + (r.hasPassword ? 'This account has a password.' : 'This account has no password (it may use Google sign-in).') + ' It is stored as <b>' + esc(r.scheme) + '</b> and last changed ' + when(r.lastUpdated) + '.</div>' +
        '<div class="sub" style="margin-top:8px">Nobody can read a password back, not even Connecto, because only a scrambled form is saved. That is what keeps your users safe if the database ever leaks. To get someone back in, make a new one:</div>' +
        '<div class="acts"><button class="btn p" data-act="u-temppw" data-id="' + esc(id) + '">Make a temporary password</button><button class="btn" data-act="u-setpw" data-id="' + esc(id) + '">Choose a password</button><button class="btn" data-act="close">Close</button></div>');
    }).catch(fail);
    else if (act === 'u-temppw') hq('/users/' + id + '/temp-password', 'POST', {}).then(function (r) { openSheet('<h3>Temporary password</h3><div class="sub">Shown once. Send it to the person; the old password no longer works and they are signed out everywhere.</div><div class="box" style="margin:10px 0;font-size:22px;font-family:monospace;letter-spacing:2px;text-align:center;user-select:all">' + esc(r.password) + '</div><div class="acts"><button class="btn" data-act="close">Done</button></div>'); }).catch(fail);
    else if (act === 'u-username') form('Change username', 'It must be unique. Taken names are refused with suggestions.', [{ name: 'username', label: 'New username', value: el.getAttribute('data-un') || '' }], 'Save', function (v) { hq('/users/' + id + '/username', 'POST', { username: v.username }).then(done('Username saved')).catch(fail); });
    else if (act === 'u-name') {
      form('Change name', 'Change the first name, last name and username. The username must be unique: it tells you right away if someone already has it. The app shows the new name straight away.', [{ name: 'first_name', label: 'First name', value: el.getAttribute('data-fn') || '' }, { name: 'surname', label: 'Last name', value: el.getAttribute('data-sn') || '' }, { name: 'username', label: 'Username (no spaces)', value: el.getAttribute('data-un') || '' }], 'Save name', function (v) { hq('/users/' + id + '/name', 'POST', v).then(function (r) { if (r.changed === false) { toast('Nothing to change'); closeSheet(); return; } done('Name saved')(r); }).catch(fail); });
      var inp = sheet.querySelector('input[name=username]');
      if (inp) {
        inp.insertAdjacentHTML('afterend', '<div class="sub" id="unchk" style="margin-top:4px"></div>');
        var tm = null, box = sheet.querySelector('#unchk');
        inp.addEventListener('input', function () {
          clearTimeout(tm); var val = inp.value.trim(); if (!val) { box.innerHTML = ''; return; }
          box.innerHTML = 'Checking...';
          tm = setTimeout(function () {
            hq('/users/' + id + '/name-check?u=' + encodeURIComponent(val)).then(function (r) {
              box.innerHTML = '<span class="tag ' + (r.state === 'free' ? 'g' : (r.state === 'same' ? '' : 'r')) + '">' + (r.state === 'free' ? 'Available' : (r.state === 'same' ? 'Current' : (r.state === 'taken' ? 'Already exists' : 'Not allowed'))) + '</span> ' + esc(r.message);
            }).catch(function () { box.innerHTML = ''; });
          }, 400);
        });
      }
    }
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
    else if (act === 'u-purge') form('Delete permanently', 'This removes the user, their posts, comments, reactions and all their data from the database. It cannot be undone. Their email can then be used to sign up again. Type <b>DELETE</b> in capital letters to continue.', [{ name: 'confirm', label: 'Type DELETE', ph: 'DELETE' }], 'Delete forever', function (v) { if (String(v.confirm || '').replace(/\s+/g, '').toUpperCase() !== 'DELETE') { toast('Type the word DELETE to continue'); return; } hq('/users/' + id + '/purge', 'POST', { confirm: 'DELETE' }).then(function (r) { toast('Deleted forever (' + r.removedRows + ' records)'); closeSheet(); S.tab = 'users'; render(); }).catch(fail); }, true);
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
    if (act === 'p-boost') form('Boost this post', 'Shows this post to everyone in Reels and Feed until the time ends, even people who blocked or hid the author. People who already saw it get it again only now and then. Works on old posts too.', [{ name: 'hours', label: 'How long (hours)', type: 'number', value: '72' }, { name: 'stage', label: 'How big', type: 'select', options: [['3', 'Medium (about 1 in 10 posts)'], ['4', 'High (about 2 in 10 posts)'], ['5', 'Viral (about 1 in 3, everyone sees it)']], value: '4' }], 'Boost', function (v) { hq('/posts/' + id + '/boost', 'POST', { hours: Number(v.hours), stage: Number(v.stage) }).then(done('Boosted')).catch(fail); });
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
        h += '<div class="row"><div class="rowtop"><div><div class="name">' + esc(r.category || 'Report') + ' <span class="tag ' + (r.status === 'pending' || r.status === 'open' || !r.status ? 'y' : '') + '">' + esc(r.status || 'pending') + '</span></div>' +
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

  /* ---------------- social ---------------- */
  function vSocial() {
    hq('/social').then(function (j) {
      var st = j.stats;
      var h = '<div class="row"><div class="name">Right now</div><div class="sub">' + st.online_now + ' people online · ' + st.views_today + ' views counted in the last 24 hours · ' + st.views_total + ' views counted in total</div></div>' +
        '<div class="row"><div class="name">Connections</div><div class="sub">' + st.follows + ' follows · ' + st.friendships + ' friendships · ' + st.pending + ' friend requests waiting</div><div class="sub">Last 7 days: ' + st.requests7 + ' requests sent, ' + st.accepted7 + ' accepted</div></div>';
      h += '<h2>Most followed</h2>' + (j.top || []).map(function (u) { return '<div class="row"><div class="name">@' + esc(u.username || '') + '</div><div class="sub">' + u.followers + ' followers</div></div>'; }).join('');
      h += '<h2>Latest friend requests</h2>' + ((j.recent || []).length ? j.recent.map(function (r) { return '<div class="row"><div class="name">@' + esc(r.from_user || '') + ' → @' + esc(r.to_user || '') + ' <span class="tag ' + (r.status === 'accepted' ? 'g' : (r.status === 'pending' ? 'y' : '')) + '">' + esc(r.status) + '</span></div><div class="sub">' + when(r.created_at) + '</div></div>'; }).join('') : '<div class="row mut">None yet.</div>');
      view(h);
    }).catch(function (e) { view('<div class="bad">' + esc(e.message) + '</div>'); fail(e); });
  }

  /* ---------------- stories ---------------- */
  function vStories() {
    hq('/stories').then(function (j) {
      var h = '<div class="row"><div class="name">Live now</div><div class="sub">' + j.live_now + ' stories from ' + j.posters_now + ' people · ' + j.views_total + ' views in total. Stories vanish by themselves after 24 hours.</div></div>';
      h += (j.stories || []).length ? j.stories.map(function (s) {
        return '<div class="row"><div class="name">@' + esc(s.username || '') + ' <span class="tag">' + esc(s.media_type || 'image') + '</span></div><div class="sub">' + esc(s.caption || '(no title)') + ' · ' + s.views + ' views · ' + s.likes + ' reactions · ' + s.comments + ' comments · posted ' + when(s.created_at) + '</div>' +
          '<div class="acts"><button class="btn d s" data-act="st-del" data-id="' + esc(s.id) + '">Remove story</button></div></div>';
      }).join('') : '<div class="row mut">No live stories.</div>';
      view(h);
    }).catch(function (e) { view('<div class="bad">' + esc(e.message) + '</div>'); fail(e); });
  }

  /* ---------------- usernames / deleted / sign-up codes ---------------- */
  function vUsernames() {
    hq('/usernames/duplicates').then(function (j) {
      var h = '<div class="row"><div class="name">' + (j.groups.length ? j.groups.length + ' username(s) are used by more than one account' : 'No clashes. Every username is unique.') + '</div><div class="sub">' + (j.locked ? 'The database now refuses any new duplicate.' : 'The lock is not on yet. Press Fix to rename clashes and turn it on.') + '</div><div class="acts"><button class="btn p s" data-act="un-fix">Fix clashes and lock usernames</button></div></div>';
      h += j.groups.map(function (g) { return '<div class="row"><div class="name">@' + esc(g.name) + ' <span class="tag y">' + g.count + ' accounts</span></div><div class="sub">' + g.users.map(function (u) { return esc(u.email) + ' (' + when(u.created_at) + ')'; }).join('<br>') + '</div></div>'; }).join('');
      view(h);
    }).catch(function (e) { view('<div class="bad">' + esc(e.message) + '</div>'); fail(e); });
  }
  function vDeleted() {
    hq('/deleted-accounts').then(function (j) {
      view((j.items || []).length ? j.items.map(function (u) { return '<div class="row"><div class="name">' + esc(u.first_name || '') + ' ' + esc(u.surname || '') + ' <span class="tag">@' + esc(u.username || '') + '</span></div><div class="sub">' + esc(u.email || '') + ' · closed ' + when(u.deleted_at) + '</div><div class="acts"><button class="btn p s" data-act="u-restore" data-id="' + esc(u.id) + '">Restore</button><button class="btn d s" data-act="u-purge" data-id="' + esc(u.id) + '">Wipe for good</button></div></div>'; }).join('') : '<div class="row mut">No deleted accounts. When someone deletes their account from the app it is wiped immediately.</div>');
    }).catch(function (e) { view('<div class="bad">' + esc(e.message) + '</div>'); fail(e); });
  }
  function suRow(c) {
    c = c || {};
    return '<div class="row"><div class="rowtop" style="align-items:center;gap:12px"><div style="flex:1"><div class="name">Email code when people sign up <span class="tag ' + (c.email_verify ? 'g' : '') + '">' + (c.email_verify ? 'ON' : 'OFF') + '</span></div><div class="sub">On: new people must type the 6-digit code we email them (valid 10 minutes). Off: they sign up without a code.</div></div>' + sw(!!c.email_verify, 'su-tog', 'email_verify') + '</div></div>';
  }
  function vSignups() {
    Promise.all([hq('/signup-codes'), hq('/signup-config')]).then(function (rs) {
      var j = rs[0]; window.__suC = rs[1];
      var h = suRow(window.__suC) + '<div class="row"><div class="name">' + j.waiting + ' waiting for a code to be typed</div><div class="sub">Codes last 10 minutes and work once. No account exists until the code is right.</div><div class="acts"><button class="btn s" data-act="sc-clear">Clear used and expired</button></div></div>';
      h += (j.items || []).length ? j.items.map(function (x) { return '<div class="row"><div class="name">' + esc(x.email) + ' <span class="tag ' + (x.state === 'waiting' ? 'g' : x.state === 'used' ? '' : 'y') + '">' + x.state + '</span></div><div class="sub">sent ' + when(x.last_sent_at) + ' · ' + (x.tries || 0) + ' wrong tries</div></div>'; }).join('') : '<div class="row mut">No sign-ups in progress.</div>';
      view(h);
    }).catch(function (e) { view('<div class="bad">' + esc(e.message) + '</div>'); fail(e); });
  }

  /* ---------------- AI agent ---------------- */
  window.__agK = {};
  function vAgent() {
    hq('/agent').then(function (j) {
      window.__agK = {}; j.knowledge.forEach(function (k) { window.__agK[k.id] = k; });
      var base = location.origin + '/api/v1/agent';
      var h = '<div class="row"><div class="name">Connection ' + (j.hasKey ? '<span class="tag g">key made ' + when(j.keyMade) + '</span>' : '<span class="tag y">no key yet</span>') + '</div><div class="sub">Your AI assistant calls <b>' + esc(base) + '</b> and sends the key in a header called <b>x-agent-key</b>. Making a new key stops the old one working.</div><div class="acts"><button class="btn p s" data-act="ag-key">' + (j.hasKey ? 'Make a new key' : 'Make the key') + '</button><button class="btn s" data-act="ag-share">' + (j.shareRestricted ? 'Restricted list: SHARED with AI (tap to hide)' : 'Restricted list: hidden from AI (tap to share)') + '</button></div></div>';
      h += '<div class="row"><div class="name">Knowledge notes (' + j.knowledge.length + ')</div><div class="sub">Type anything the AI should know: rules, news, how-tos, answers to common questions.</div><div class="acts"><button class="btn p s" data-act="ag-add">Add a note</button></div></div>';
      h += j.knowledge.map(function (k) { return '<div class="row"><div class="name">' + esc(k.title) + ' <span class="tag">' + esc(k.category) + '</span>' + (k.active ? '' : ' <span class="tag y">off</span>') + '</div><div class="sub">' + esc(String(k.content).slice(0, 160)) + '</div><div class="acts"><button class="btn s" data-act="ag-edit" data-id="' + esc(k.id) + '">Edit</button><button class="btn d s" data-act="ag-del" data-id="' + esc(k.id) + '">Delete</button></div></div>'; }).join('');
      function names(list, f) { return list.length ? list.map(f).join('') : '<div class="sub">Nobody.</div>'; }
      h += '<div class="row"><div class="name">Verified users (' + j.verified.length + ') <span class="tag g">fills itself</span></div>' + names(j.verified, function (u) { return '<div class="sub">@' + esc(u.username) + ' - ' + esc(u.verified_label || 'Verified Account') + '</div>'; }) + '</div>';
      h += '<div class="row"><div class="name">Restricted (' + j.restricted.length + ') <span class="tag g">fills itself</span></div>' + names(j.restricted, function (u) { return '<div class="sub">@' + esc(u.username) + ' - ' + esc(String(u.restrictions || '').replace(/[\[\]"]/g, '')) + '</div>'; }) + '</div>';
      h += '<div class="row"><div class="name">Suspended (' + j.suspended.length + ') and blocked (' + j.blocked.length + ') <span class="tag g">fills itself</span></div>' + names(j.suspended.concat(j.blocked), function (u) { return '<div class="sub">@' + esc(u.username) + ' - ' + esc(u.reason || '') + '</div>'; }) + '</div>';
      view(h);
    }).catch(function (e) { view('<div class="bad">' + esc(e.message) + '</div>'); fail(e); });
  }
  function agForm(k) {
    k = k || {};
    form(k.id ? 'Edit note' : 'Add a note', 'The AI reads this when people ask.', [{ name: 'category', label: 'Group (about, rules, news, account...)', value: k.category || 'general' }, { name: 'title', label: 'Title', value: k.title || '' }, { name: 'content', type: 'textarea', label: 'What the AI should know', value: k.content || '' }], 'Save', function (v) {
      hq('/agent/knowledge', 'POST', { id: k.id, category: v.category, title: v.title, content: v.content }).then(function () { toast('Saved'); closeSheet(); render(); }).catch(fail);
    });
  }

  /* ---------------- AI keys ---------------- */
  window.__aiK = {};
  function aiTag(k) {
    if (!k.active) return '<span class="tag">off</span>';
    var m = { active: ['g', 'active'], limit: ['y', 'limit reached'], invalid: ['r', 'not valid'], model: ['y', 'model not found'], error: ['y', 'error'], untested: ['', 'not tested'] }[k.status] || ['', k.status];
    return '<span class="tag ' + m[0] + '">' + m[1] + '</span>';
  }
  function vAiKeys() {
    hq('/aikeys').then(function (j) {
      window.__aiK = {}; j.keys.forEach(function (k) { window.__aiK[k.id] = k; });
      var h = '<div class="row"><div class="name">AI keys (' + j.keys.length + ')</div><div class="sub">Model: <b>' + esc(j.model) + '</b>. The app uses the keys in turn and skips any that hit their limit, then comes back to them. Keys are stored scrambled and never shown again.</div><div class="acts"><button class="btn p s" data-act="ai-add">Add a key</button><button class="btn s" data-act="ai-testall">Test all</button><button class="btn s" data-act="ai-model">Change model</button></div></div>';
      h += j.keys.length ? j.keys.map(function (k) {
        return '<div class="row"><div class="name">' + esc(k.label) + ' <span class="tag">' + esc(k.tail) + '</span> ' + aiTag(k) + '</div><div class="sub">' + esc(k.message || 'Not tested yet') + (k.checked ? ' · checked ' + when(k.checked) : '') + ' · used ' + k.uses + ' times</div>' +
          '<div class="acts"><button class="btn p s" data-act="ai-test" data-id="' + esc(k.id) + '">Test API</button><button class="btn s" data-act="ai-toggle" data-id="' + esc(k.id) + '">' + (k.active ? 'Turn off' : 'Turn on') + '</button><button class="btn d s" data-act="ai-del" data-id="' + esc(k.id) + '">Delete</button></div></div>';
      }).join('') : '<div class="row mut">No keys yet. Tap Add a key and paste the key from Google AI Studio.</div>';
      view(h);
    }).catch(function (e) { view('<div class="bad">' + esc(e.message) + '</div>'); fail(e); });
  }
  function aiShow(title, obj) {
    openSheet('<h3>' + esc(title) + '</h3><pre style="white-space:pre-wrap;word-break:break-word;background:#0b1220;color:#d6e2ff;padding:12px;border-radius:10px;font-size:12px;max-height:50vh;overflow:auto">' + esc(JSON.stringify(obj, null, 2)) + '</pre><div class="acts"><button class="btn" data-act="close">Close</button></div>');
  }

  /* [AI2] readable activity */
  function niceAct(e) {
    var p = String(e.path || '').split('?')[0], n = String(e.name || ''), sc = String(e.screen || '');
    var R = [[/\/auth\/login|\/auth\/signin/, 'Signed in'], [/\/auth\/signup|\/auth\/register/, 'Created an account'], [/\/auth\/delete/, 'Deleted the account'], [/\/stories/, 'Used Stories'], [/\/reels|\/reel/, 'Watched Reels'], [/\/posts\/[^/]+\/(react|like)|\/reactions/, 'Reacted to a post'], [/\/comments/, 'Commented on a post'], [/\/posts/, 'Looked at or created a post'], [/\/feed|\/home/, 'Opened the home feed'], [/\/follow/, 'Followed or unfollowed someone'], [/\/friends?/, 'Opened Friends'], [/\/messages|\/chat/, 'Used chat'], [/\/notifications/, 'Checked notifications'], [/\/search/, 'Searched'], [/\/sound|\/music/, 'Browsed sounds'], [/\/creator/, 'Opened the Creator program'], [/\/profile|\/users/, 'Viewed a profile'], [/\/settings|\/account/, 'Opened account settings'], [/\/report/, 'Reported something'], [/\/upload|\/media/, 'Uploaded media']];
    var what = '';
    for (var i = 0; i < R.length; i++) { if (R[i][0].test(p)) { what = R[i][1]; break; } }
    if (!what && sc) what = 'Opened the ' + sc.replace(/[_-]+/g, ' ') + ' screen';
    if (!what) what = n.replace(/[_-]+/g, ' ') || 'Used the app';
    return what.charAt(0).toUpperCase() + what.slice(1);
  }
  /* ---------------- AI control ---------------- */
  window.__aiC = {};
  function sw(on, act, k) {
    return '<button data-act="' + act + '" data-k="' + k + '" style="border:0;cursor:pointer;width:52px;height:30px;border-radius:15px;position:relative;background:' + (on ? '#22a559' : '#7b8494') + ';flex:none" aria-label="switch"><span style="position:absolute;top:3px;' + (on ? 'right:3px' : 'left:3px') + ';width:24px;height:24px;border-radius:50%;background:#fff"></span></button>';
  }
  function swRow(c, k, title, sub) {
    return '<div class="row"><div class="rowtop" style="align-items:center;gap:12px"><div style="flex:1"><div class="name">' + esc(title) + ' <span class="tag ' + (c[k] ? 'g' : '') + '">' + (c[k] ? 'ON' : 'OFF') + '</span></div><div class="sub">' + esc(sub) + '</div></div>' + sw(!!c[k], 'aic-tog', k) + '</div></div>';
  }
  function vAiCtl() {
    hq('/ai').then(function (j) {
      var c = j.config, st = j.stats; window.__aiC = c;
      var h = '<div class="row"><div class="name">' + esc(c.name) + ' is ' + (c.enabled ? '<span class="tag g">online</span>' : '<span class="tag y">offline</span>') + '</div><div class="sub">' + n(st.chatsToday) + ' chats today · ' + n(st.chatsTotal) + ' in total · ' + n(st.scansToday) + ' profile scans today · ' + n(st.tokensUsed) + ' tokens used · ' + st.keysActive + ' of ' + st.keysTotal + ' AI keys working · ' + st.notes + ' knowledge notes</div>' +
        '<div class="acts"><button class="btn s" data-act="tab" data-tab="aikeys">AI keys</button><button class="btn s" data-act="tab" data-tab="agent">Knowledge notes</button></div></div>';
      h += '<h2>Switches</h2>' + swRow(c, 'enabled', 'AI assistant (everything)', 'Off: every AI feature shows the faded logo and "' + c.offline_note + '".') +
        swRow(c, 'chat_enabled', 'Chat with ' + c.name, 'The chat screen in Settings.') +
        swRow(c, 'search_enabled', 'AI card in search', 'The answer box that appears above search results now and then.') +
        swRow(c, 'scan_enabled', 'Profile scanner', 'Settings > Account > Scan my profile.') +
        swRow(c, 'summary_enabled', 'AI summaries', 'Summarize this user and summarize this post buttons.') +
        swRow(c, 'show_standing', 'Show account standing in user summaries', 'Says if a user is in good standing. Never shows the details of violations.') +
        '<h2>Cora Drop</h2>' + swRow(c, 'cora_drop_enabled', 'Cora Drop (whole feature)', 'Off: nobody can add or publish Cora Drops.') +
        swRow(c, 'cora_drop_image_enabled', 'Image drops', 'Users can drop photos.') +
        swRow(c, 'cora_drop_video_enabled', 'Video drops', 'Users can drop videos.');
      h += '<h2>How it behaves</h2><div class="row"><div class="sub">Name: <b>' + esc(c.name) + '</b> · Free tokens per user: <b>' + n(c.default_tokens) + '</b> · Daily refill: <b>' + (c.refill_daily ? 'on' : 'off') + '</b><br>Search card: <b>' + esc(c.search_mode) + '</b> · first search shows it: <b>' + (c.search_first ? 'yes' : 'no') + '</b> · then skips <b>' + c.search_skip_min + ' to ' + c.search_skip_max + '</b> searches<br>Profile scan: <b>' + c.scan_limit + '</b> every <b>' + c.scan_window_days + '</b> days</div>' +
        '<div class="acts"><button class="btn p s" data-act="aic-edit">Change these</button>' + sw(!!c.refill_daily, 'aic-tog', 'refill_daily') + '<span class="sub" style="align-self:center">daily token refill</span></div></div>';
      h += '<h2>Tokens</h2><div class="row"><div class="sub">Each question costs 1 token or more: short questions cost 1, long or complicated ones cost up to 8. When a user reaches 0 they see the faded logo and "unavailable".</div><div class="acts"><button class="btn p s" data-act="aic-give">Give tokens to one user</button><button class="btn s" data-act="aic-giveall">Give tokens to everyone</button></div></div>';
      view(h);
    }).catch(function (e) { view('<div class="bad">' + esc(e.message) + '</div>'); fail(e); });
  }

  /* ---------------- chat media ---------------- */
  function vVideoCall() {
    hq('/video-call').then(function (j) {
      var c = j.config, cr = j.credentials, st = j.stats;
      var unit = { hour: 'hour(s)', day: 'day(s)', month: 'month(s)', year: 'year(s)' }[c.period_unit] || c.period_unit;
      var h = '<div class="row"><div class="name">Agora connection ' + (cr.hasCertificate ? '<span class="tag g">Certificate saved</span>' : '<span class="tag y">Certificate missing</span>') + '</div><div class="sub">App ID: <b>' + esc(cr.appId || 'not set') + '</b> · Certificate: ' + (cr.hasCertificate ? 'saved (ends with ' + esc(cr.certTail) + ', from ' + esc(cr.source) + ')' : 'not saved') + '. The certificate stays on the server and is never sent to the app.</div>' +
        '<div class="acts"><button class="btn p s" data-act="vc-cert">Set App ID and Certificate</button><button class="btn s" data-act="vc-test">Test</button></div></div>';
      h += '<div class="row"><div class="name">Calls run on ' + (cr.provider === 'livekit' ? '<span class="tag g">LiveKit</span>' : '<span class="tag y">Agora</span>') + '</div><div class="sub">LiveKit: ' + (cr.lkUrl ? esc(cr.lkUrl) + ' · key ' + esc(cr.lkKey) + (cr.lkHasSecret ? ' · secret saved' : ' · secret missing') : 'not set up yet') + '. Add and manage LiveKit accounts in the list below.</div><div class="acts"><button class="btn s" data-act="vc-prov">' + (cr.provider === 'livekit' ? 'Switch to Agora' : 'Switch to LiveKit') + '</button></div></div>';
      var T0 = j.lkTotals || { limit: 0, used: 0, left: 0, count: 0, active: 0 }, AC = j.accounts || [];
      h += '<h2>LiveKit accounts</h2><div class="row"><div class="name">Minutes left this month: <b>' + T0.left + '</b> of ' + T0.limit + ' <span class="tag ' + (T0.active ? 'g' : 'r') + '">' + T0.active + ' of ' + T0.count + ' accounts ready</span></div>' +
        '<div class="sub">Each call uses one account. ' + (j.lkStrategy === 'fill' ? 'Fill mode: one account is used until it is out of minutes, then the next one.' : 'Rotate mode: accounts take turns, one call each.') + ' An account that is paused or out of minutes is skipped automatically. Minutes count for each person in the call (a 2-person call uses 2 minutes every minute). They start again on the 1st of every month. The count is an estimate: change it with Edit if LiveKit shows something different.</div>' +
        '<div class="acts"><button class="btn p s" data-act="vc-lk">Add LiveKit account</button><button class="btn s" data-act="vc-strat">' + (j.lkStrategy === 'fill' ? 'Switch to rotate' : 'Switch to fill one by one') + '</button><button class="btn s" data-act="vc-test">Test all</button></div></div>';
      AC.forEach(function (a) {
        var pc = Math.min(100, Math.round(a.used * 100 / Math.max(1, a.limit))), col = pc >= 100 ? 'var(--bad)' : (pc >= 80 ? 'var(--warn)' : 'var(--ok)');
        h += '<div class="row"><div class="name">' + esc(a.label) + ' <span class="tag ' + (a.status === 'active' ? 'g' : (a.status === 'out' ? 'r' : 'y')) + '">' + (a.status === 'active' ? 'Active' : (a.status === 'out' ? 'Out of minutes' : 'Paused')) + '</span>' +
          (a.lastOk === true ? '<span class="tag g">Test passed</span>' : (a.lastOk === false ? '<span class="tag r">Test failed</span>' : '')) + '</div>' +
          '<div class="sub">' + esc(a.url) + ' · key ' + esc(a.key) + ' · <b>' + a.used + '</b> of ' + a.limit + ' minutes used · <b>' + a.left + '</b> left</div>' +
          '<div style="height:6px;background:var(--btn);border-radius:4px;margin-top:6px"><div style="height:6px;border-radius:4px;width:' + pc + '%;background:' + col + '"></div></div>' +
          (a.lastOk === false && a.lastError ? '<div class="sub bad">' + esc(a.lastError) + '</div>' : '') +
          '<div class="acts"><button class="btn s" data-act="vc-a-test" data-id="' + esc(a.id) + '">Test</button><button class="btn s" data-act="vc-a-tog" data-id="' + esc(a.id) + '">' + (a.enabled ? 'Pause' : 'Resume') + '</button><button class="btn p s" data-act="vc-a-edit" data-id="' + esc(a.id) + '">Edit</button><button class="btn d s" data-act="vc-a-del" data-id="' + esc(a.id) + '">Remove</button></div></div>';
      });
      if (!AC.length) h += '<div class="row mut">No LiveKit account yet. Tap Add LiveKit account.</div>';
      h += '<div class="row"><div class="name">Right now</div><div class="sub">Calls answered today: <b>' + st.callsToday + '</b> · this month: <b>' + st.callsMonth + '</b> · minutes this month: <b>' + st.minutesMonth + '</b> · ringing or live now: <b>' + st.activeNow + '</b></div>' +
        '<div class="acts"><button class="btn d s" data-act="vc-endall">End all calls now</button></div></div>';
      h += '<div class="row"><div class="name">Video calling is ' + (c.enabled ? '<span class="tag g">ON</span>' : '<span class="tag y">OFF</span>') + '</div><div class="sub">When it is off nobody can start a call.</div><div class="acts"><button class="btn s" data-act="vc-toggle">' + (c.enabled ? 'Switch OFF' : 'Switch ON') + '</button></div></div>';
      h += '<div class="row"><div class="name">Who can make a call</div><div class="sub">At least <b>' + c.min_followers + '</b> followers · one call lasts up to <b>' + c.max_call_minutes + ' minutes</b> · rings for <b>' + c.ring_seconds + ' seconds</b> · up to <b>' + c.max_participants + ' people</b> in one call.</div>' +
        '<div class="acts"><button class="btn p s" data-act="vc-who">Change</button></div></div>';
      h += '<div class="row"><div class="name">How much each person can call, and when it renews</div><div class="sub">Every <b>' + c.period_count + ' ' + unit + '</b> each person gets <b>' + (c.period_max_calls || 'unlimited') + '</b> call(s) and <b>' + (c.period_max_minutes ? c.period_max_minutes + ' minutes' : 'unlimited minutes') + '</b>. When it runs out they wait. It renews by itself at the next window (next renewal: <b>' + esc(new Date(j.renewsAt).toUTCString()) + '</b>), counted from <b>' + esc(c.anchor) + '</b>.</div>' +
        '<div class="acts"><button class="btn p s" data-act="vc-limits">Change</button></div></div>';
      h += '<div class="row"><div class="name">One person only</div><div class="sub">Give one account its own limits, or block it from calling. Overrides the numbers above.</div><div class="acts"><button class="btn p s" data-act="vc-user">Find a person</button></div></div>';
      h += T('Latest calls', [['Who started it', 'caller'], ['Type', 'call_type'], ['Result', function (x) { return x.status + (x.end_reason ? ' (' + x.end_reason + ')' : ''); }], ['Minutes', function (x) { return String(Math.round((x.seconds || 0) / 6) / 10); }], ['When', function (x) { return String(x.created_at || '').replace('T', ' ').slice(0, 16); }]], j.recent);
      view(h);
    }).catch(function (e) { view('<div class="bad">' + esc(e.message) + '</div>'); fail(e); });
  }
  /* [WEBHUB] dashboard page */
  function vWebsite() {
    view('<div id="wb-root"><div class="mut">Loading...</div></div>');
    var r = document.getElementById('wb-root');
    function go() { window.__wbRender(r, { hq: hq, toast: toast, esc: esc, closeSheet: closeSheet, form: form, confirmBox: confirmBox, fail: fail }); }
    if (window.__wbRender) return go();
    var sc = document.createElement('script'); sc.src = '/api/v1/app/web-ui.js?' + Date.now(); sc.onload = go; sc.onerror = function () { r.innerHTML = 'Could not load this page.'; };
    document.head.appendChild(sc);
  }
  /* [MONEYCTL] dashboard page */
  function vMoneyCtl() {
    view('<div id="mc-root"><div class="mut">Loading...</div></div>');
    var r = document.getElementById('mc-root');
    function go() { window.__mcRender(r, { hq: hq, toast: toast, esc: esc, closeSheet: closeSheet, form: form, confirmBox: confirmBox, fail: fail }); }
    if (window.__mcRender) return go();
    var sc = document.createElement('script'); sc.src = '/api/v1/app/moneyctl-ui.js?' + Date.now(); sc.onload = go; sc.onerror = function () { r.innerHTML = 'Could not load this page.'; };
    document.head.appendChild(sc);
  }
  /* [RECHARGE] dashboard page */
  function vRecharge() {
    view('<div id="rc-root"><div class="mut">Loading...</div></div>');
    var r = document.getElementById('rc-root');
    function go() { window.__rcRender(r, { hq: hq, toast: toast, esc: esc, closeSheet: closeSheet, form: form, confirmBox: confirmBox, fail: fail }); }
    if (window.__rcRender) return go();
    var sc = document.createElement('script'); sc.src = '/api/v1/app/recharge-ui.js?' + Date.now(); sc.onload = go; sc.onerror = function () { r.innerHTML = 'Could not load this page.'; };
    document.head.appendChild(sc);
  }
  /* [SOCIAL3] dashboard page */
  function vFakeLikes() {
    view('<div id="fl-root"><div class="mut">Loading...</div></div>');
    var r = document.getElementById('fl-root');
    function go() { window.__flRender(r, { hq: hq, toast: toast, esc: esc, closeSheet: closeSheet, form: form, confirmBox: confirmBox, fail: fail }); }
    if (window.__flRender) return go();
    var sc = document.createElement('script'); sc.src = '/api/v1/app/fakelikes-ui.js?' + Date.now(); sc.onload = go; sc.onerror = function () { r.innerHTML = 'Could not load this page.'; };
    document.head.appendChild(sc);
  }
  /* [CDN] dashboard page */
  function vCdn() {
    view('<div id="cd-root"><div class="mut">Loading...</div></div>');
    var r = document.getElementById('cd-root');
    function go() { window.__cdRender(r, { hq: hq, toast: toast, esc: esc, fail: fail }); }
    if (window.__cdRender) return go();
    var sc = document.createElement('script'); sc.src = '/api/v1/app/cdn-ui.js?' + Date.now(); sc.onload = go; sc.onerror = function () { r.innerHTML = 'Could not load this page.'; };
    document.head.appendChild(sc);
  }
  /* [QUICKLOGIN] dashboard page */
  function vQuickLogin() {
    view('<div id="qk-root"><div class="mut">Loading...</div></div>');
    var r = document.getElementById('qk-root');
    function go() { window.__qkRender(r, { hq: hq, toast: toast, esc: esc, closeSheet: closeSheet, form: form, confirmBox: confirmBox, fail: fail }); }
    if (window.__qkRender) return go();
    var sc = document.createElement('script'); sc.src = '/api/v1/app/quicklogin-ui.js?' + Date.now(); sc.onload = go; sc.onerror = function () { r.innerHTML = 'Could not load this page.'; };
    document.head.appendChild(sc);
  }
  /* [GLOWSHOP] dashboard page */
  function vGlowShop() {
    view('<div id="gs-root"><div class="mut">Loading...</div></div>');
    var r = document.getElementById('gs-root');
    function go() { window.__gsRender(r, { hq: hq, toast: toast, esc: esc, closeSheet: closeSheet, form: form, confirmBox: confirmBox, fail: fail }); }
    if (window.__gsRender) return go();
    var sc = document.createElement('script'); sc.src = '/api/v1/app/glowshop-ui.js?' + Date.now(); sc.onload = go; sc.onerror = function () { r.innerHTML = 'Could not load this page.'; };
    document.head.appendChild(sc);
  }
  /* [ADNET] dashboard page */
  function vAdNet() {
    view('<div id="an-root"><div class="mut">Loading...</div></div>');
    var r = document.getElementById('an-root');
    function go() { window.__anRender(r, { hq: hq, toast: toast, esc: esc, fail: fail }); }
    if (window.__anRender) return go();
    var sc = document.createElement('script'); sc.src = '/api/v1/app/adnet-ui.js?' + Date.now(); sc.onload = go; sc.onerror = function () { r.innerHTML = 'Could not load this page.'; };
    document.head.appendChild(sc);
  }
  /* [PAYOUTS] dashboard page */
  function vPayouts() {
    view('<div id="po-root"><div class="mut">Loading...</div></div>');
    var r = document.getElementById('po-root');
    function go() { window.__poRender(r, { hq: hq, toast: toast, esc: esc, closeSheet: closeSheet, form: form, confirmBox: confirmBox, fail: fail }); }
    if (window.__poRender) return go();
    var sc = document.createElement('script'); sc.src = '/api/v1/app/payouts-ui.js?' + Date.now(); sc.onload = go; sc.onerror = function () { r.innerHTML = 'Could not load this page.'; };
    document.head.appendChild(sc);
  }
  /* [SOCIALRULES] dashboard pages */
  function soPage(which) {
    view('<div id="so-root"><div class="mut">Loading...</div></div>');
    var r = document.getElementById('so-root');
    function go() { window.__soRender(r, { hq: hq, toast: toast, esc: esc, closeSheet: closeSheet, form: form, confirmBox: confirmBox, fail: fail }, which); }
    if (window.__soRender) return go();
    var sc = document.createElement('script'); sc.src = '/api/v1/app/social-ui.js?' + Date.now(); sc.onload = go; sc.onerror = function () { r.innerHTML = 'Could not load this page.'; };
    document.head.appendChild(sc);
  }
  function vHashtags() { soPage("hashtags"); }
  function vLookup() { soPage("lookup"); }
  /* [MONEYCORE] dashboard page */
  function vMoney() {
    view('<div id="mn-root"><div class="mut">Loading...</div></div>');
    var r = document.getElementById('mn-root');
    function go() { window.__mnRender(r, { hq: hq, toast: toast, esc: esc, closeSheet: closeSheet, form: form, confirmBox: confirmBox, fail: fail }); }
    if (window.__mnRender) return go();
    var sc = document.createElement('script'); sc.src = '/api/v1/app/money-ui.js?' + Date.now(); sc.onload = go; sc.onerror = function () { r.innerHTML = 'Could not load this page.'; };
    document.head.appendChild(sc);
  }
  /* [UPDATEHUB] dashboard page */
  function vUpdateHub() {
    view('<div id="uh-root"><div class="mut">Loading...</div></div>');
    var r = document.getElementById('uh-root');
    function go() { window.__uhRender(r, { hq: hq, toast: toast, esc: esc, closeSheet: closeSheet, form: form, confirmBox: confirmBox, fail: fail, token: function () { return TOK; }, base: HQ }); }
    if (window.__uhRender) return go();
    var sc = document.createElement('script'); sc.src = '/api/v1/app/hub-ui.js?' + Date.now(); sc.onload = go; sc.onerror = function () { r.innerHTML = 'Could not load this page.'; };
    document.head.appendChild(sc);
  }
  /* [ADS] dashboard page */
  function vAds() {
    hq('/ads').then(function (j) {
      window.__ads = j;
      var c = j.cfg, t = j.totals;
      var aud = { eligible: 'Reels that are boosted to viral, or from monetized or verified creators (recommended)', everyone: 'Every reel, even from people with zero followers', followers: 'Reels from people with at least ' + n(c.min_followers) + ' followers (and viral boosts)', monetized: 'Only reels from creators with content monetization ON (and viral boosts)', verified: 'Only reels from verified users (and viral boosts)' };
      var names = { viral: 'Admin viral boost', monetized: 'Content monetization ON', verified: 'Verified users', followers: 'Followers at or above the limit', normal: 'Everybody else' };
      var h = '<div class="row"><div class="name">Ads ' + (c.enabled ? '<span class="tag g">ON</span>' : '<span class="tag y">OFF</span>') + '</div><div class="sub">' + n(t.active) + ' running of ' + n(t.ads) + ' ads - ' + n(t.impressions) + ' impressions - ' + n(t.clicks) + ' clicks. An ad is always a post that was already published. Feed Ad shows in the feed, Action Ad in reels (video with a button), Video Ad plays inside a reel after a 5 second countdown, Banner Ad is a small banner with an X.</div><div class="acts"><button class="btn p s" data-act="ad-new">Create ad from a post</button><button class="btn s" data-act="ad-onoff">' + (c.enabled ? 'Switch all ads OFF' : 'Switch all ads ON') + '</button></div></div>';
      h += '<div class="row"><div class="name">How often ads show</div><div class="sub">Feed Ad: first after ' + c.feed_first_after + ' posts, then every ' + c.feed_every + '. Action Ad in reels: first after ' + c.reel_first_after + ' reels, then every ' + c.reel_every + '. Banner Ad: ' + (c.banner_on ? 'every ' + c.banner_every + ' posts' : 'OFF') + '. The same person is not shown the same ad again for ' + c.impression_gap_min + ' minutes. Advertisers ' + (c.allow_own ? 'CAN' : 'cannot') + ' see their own ads.</div><div class="acts"><button class="btn p s" data-act="ad-freq">Change</button></div></div>';
      var rl = j.tiers.map(function (k) { return esc(names[k]) + ': <b>' + c.rules[k].join(' / ') + '</b>'; }).join('<br>');
      h += '<div class="row"><div class="name">Video Ad rules ' + (c.video_on ? '<span class="tag g">ON</span>' : '<span class="tag y">OFF</span>') + '</div><div class="sub">Shown inside: ' + esc(aud[c.video_audience]) + '. Videos shorter than ' + c.min_video_s + ' seconds never get one. One person sees at most ' + (c.viewer_cap_per_hour || 'unlimited') + ' Video Ads per hour. The first ad starts in the middle of the video (a 30 second video at 15 seconds, a 1 minute video at 30 seconds).<br><br>How many ads per video: ' + j.buckets.map(esc).join(' / ') + '<br>' + rl + '</div><div class="acts"><button class="btn p s" data-act="ad-video">Change rules</button><button class="btn s" data-act="ad-videoonoff">' + (c.video_on ? 'Switch Video Ads OFF' : 'Switch Video Ads ON') + '</button></div></div>';
      h += '<div class="row"><div class="name">"Ad" label sheet</div><div class="sub">When someone taps the Ad label they see: <b>' + esc(c.sheet_title) + '</b> - ' + esc(c.sheet_body) + ' (button: ' + esc(c.sheet_button) + ')</div><div class="acts"><button class="btn p s" data-act="ad-sheet">Change text</button></div></div>';
      h += '<h2>Ads</h2>';
      if (!j.items.length) h += '<div class="row mut">No ads yet. Tap "Create ad from a post".</div>';
      j.items.forEach(function (a) {
        h += '<div class="row"><div class="name">' + esc(a.kindName) + ' <span class="tag ' + (a.status === 'active' ? 'g' : 'y') + '">' + esc(a.status) + '</span> @' + esc(a.username) + '</div><div class="sub">' + esc(a.text || '(no text)') + '<br>Button: ' + esc(a.ctaLabel || '') + ' - ' + n(a.impressions) + ' impressions - ' + n(a.clicks) + ' clicks (' + a.ctr + '%) - ' + n(a.closes) + ' closed' + (a.countries ? ' - only in: ' + esc(a.countries) : '') + '</div><div class="acts"><button class="btn s" data-act="ad-stats" data-id="' + esc(a.id) + '">Statistics</button>' +
          (a.status === 'active' ? '<button class="btn s" data-act="ad-pause" data-id="' + esc(a.id) + '">Pause</button>' : (a.status === 'paused' ? '<button class="btn p s" data-act="ad-resume" data-id="' + esc(a.id) + '">Resume</button>' : '')) +
          (a.status !== 'ended' ? '<button class="btn d s" data-act="ad-end" data-id="' + esc(a.id) + '">End</button>' : '') + '</div></div>';
      });
      view(h);
    }).catch(function (e) { view('<div class="bad">' + esc(e.message) + '</div>'); fail(e); });
  }
  function vFeedSet() {
    hq('/feed-settings').then(function (j) {
      var lab = ''; j.options.forEach(function (o) { if (o[0] === j.hide_minutes) lab = o[1]; }); if (!lab) lab = j.hide_minutes + ' minutes';
      var h = '<div class="row"><div class="name">Watched posts stay hidden for <b>' + esc(lab) + '</b></div><div class="sub">After someone sees a post or reel it is hidden from them for this long, then it comes back little by little (the one seen longest ago first). Pick a shorter time when the app has few posts. Normal is 12 hours. This also sets how soon a boosted post can come back.</div><div class="acts"><button class="btn p s" data-act="fs-time">Change time</button></div></div>';
      h += '<div class="row"><div class="name">Plan B: never empty ' + (j.never_empty ? '<span class="tag g">ON</span>' : '<span class="tag y">OFF</span>') + '</div><div class="sub">When ON and there is nothing new left, Feed and Reels show posts the person already watched, taking turns (the oldest watched first), and now and then their own. When OFF, a watched post only comes back after the hide time above. Switch it ON while you have few users, and OFF when many people post.</div><div class="acts"><button class="btn s" data-act="fs-ne">' + (j.never_empty ? 'Switch OFF (back to normal)' : 'Switch ON') + '</button></div></div>';
      h += '<div class="row"><div class="name">Boosted posts (Posts page, Boost button)</div><div class="sub"><b>Viral</b>: goes to the very top of Feed and Reels for everyone, about half of each batch, can come back after 1 hour. <b>High</b>: about 3 in 10, spread after the viral ones. <b>Medium</b>: about 1 in 6. Boosts reach everyone, including people who blocked or hid the author, in both Feed and Reels. Reels can only show videos.</div></div>';
      view(h);
    }).catch(function (e) { view('<div class="bad">' + esc(e.message) + '</div>'); fail(e); });
  }
  function vChatMedia() {
    hq('/chat-media').then(function (j) {
      function mb(b) { return (b / 1048576).toFixed(1) + ' MB'; }
      var st = j.stats, c = j.config;
      var h = '<div class="row"><div class="name">Users are told: </div><div class="sub">' + esc(j.notice) + '</div></div>';
      [['voice', 'Voice notes'], ['image', 'Chat photos'], ['video', 'Chat videos']].forEach(function (k) {
        var x = st[k[0]];
        h += '<div class="row"><div class="name">' + k[1] + '</div><div class="sub">' + x.files + ' stored (' + mb(x.bytes) + ') · ' + x.cleared + ' already cleared · auto-delete after ' + (c[k[0] + '_days'] ? c[k[0] + '_days'] + ' days' : 'never') + '</div>' +
          '<div class="acts"><button class="btn d s" data-act="cm-wipe" data-id="' + k[0] + '">Delete all ' + k[1].toLowerCase() + '</button></div></div>';
      });
      h += '<div class="row"><div class="name">Automatic clean-up and switch</div><div class="sub">Sending files in chat is ' + (c.enabled ? 'ON' : 'OFF') + '.</div>' +
        '<div class="acts"><button class="btn p s" data-act="cm-config">Set auto-delete days</button><button class="btn s" data-act="cm-toggle">' + (c.enabled ? 'Switch file sending OFF' : 'Switch file sending ON') + '</button></div></div>';
      var sw = function (k, label) { return '<button class="btn s" data-act="cm-sw" data-id="' + k + '">' + label + ': ' + (c[k] ? 'ON (tap to switch off)' : 'OFF (tap to switch on)') + '</button>'; };
      h += '<h2>Voice recorder</h2><div class="row"><div class="name">Voice record number limit</div><div class="sub">A voice note can be played <b>' + (c.voice_play_limit ? c.voice_play_limit + ' time(s)' : 'unlimited times') + '</b> by the person who receives it. After that it disappears automatically. Longest recording: <b>' + c.voice_max_seconds + ' seconds</b>.</div>' +
        '<div class="acts"><button class="btn p s" data-act="cm-voice-limit">Set play limit and length</button>' + sw('voice_enabled', 'Voice messages') + '</div></div>';
      h += '<h2>Photos, videos and daily limits</h2><div class="row"><div class="name">Switches</div><div class="sub">Control what people can send in chats.</div><div class="acts">' + sw('image_enabled', 'Photos') + sw('video_enabled', 'Videos') + '</div></div>';
      h += '<div class="row"><div class="name">Daily limits per person</div><div class="sub">Photos/day: <b>' + (c.image_daily_max || 'no limit') + '</b> · Videos/day: <b>' + (c.video_daily_max || 'no limit') + '</b> · Voice notes/day: <b>' + (c.voice_daily_max || 'no limit') + '</b> · Total size/day: <b>' + (c.daily_mb ? c.daily_mb + ' MB' : 'no limit') + '</b>. Use 0 for no limit.</div>' +
        '<div class="acts"><button class="btn p s" data-act="cm-daily">Set daily limits</button></div></div>';
      var so = j.storage || {};
      h += '<h2>Voice recorder storage setup</h2><div class="row"><div class="name">Backblaze B2 storage for chat files ' + (so.active ? '<span class="tag g">ON</span>' : '<span class="tag y">not used</span>') + '</div><div class="sub">Everything sent in chats (voice, photos, videos) goes here when this is ON. When it is OFF the normal storage is used. ' + (so.endpoint ? 'Endpoint: ' + esc(so.endpoint) + ' · Bucket: ' + esc(so.bucket) + ' · Key ID: ' + esc(so.keyId) + ' · Application key: ' + (so.hasKey ? 'saved' : 'not set') : 'Nothing saved yet.') + '</div>' +
        '<div class="acts"><button class="btn p s" data-act="cm-storage">Set up storage</button><button class="btn s" data-act="cm-storage-test">Test connection</button></div></div>';
      view(h);
    }).catch(function (e) { view('<div class="bad">' + esc(e.message) + '</div>'); fail(e); });
  }
  window.__cmCfg = null;

  /* ---------------- appeals + contact ---------------- */
  function vAppeals() {
    var st = S.apStatus || 'pending';
    hq('/appeals?status=' + st).then(function (j) {
      var h = '<div class="chips">' + [['pending', 'Waiting (' + (j.pending || 0) + ')'], ['approved', 'Approved'], ['declined', 'Declined'], ['all', 'All']].map(function (f) { return '<button data-act="apfilter" data-f="' + f[0] + '" class="' + (st === f[0] ? 'on' : '') + '">' + f[1] + '</button>'; }).join('') + '</div>';
      if (!j.items.length) h += '<div class="row mut">No appeals here.</div>';
      j.items.forEach(function (a) {
        var cur = a.current ? (a.current.kind === 'blocked' ? 'Blocked' : 'Suspended') + (a.current.reason ? ' - ' + esc(a.current.reason) : '') : (a.account_status === 'deleted' ? 'Account deleted' : 'No restriction now');
        h += '<div class="row"><div class="name">@' + esc(a.username || '') + ' <span class="tag ' + (a.status === 'pending' ? 'y' : (a.status === 'approved' ? 'g' : '')) + '">' + esc(a.status) + '</span>' + (a.no_security ? ' <span class="tag y">no security step</span>' : '') + '</div>' +
          '<div class="sub">' + esc(a.email || '') + ' · ' + esc(a.kind) + ' · ' + when(a.created_at) + '</div><div class="sub">Now: ' + cur + '</div>' +
          '<div style="margin-top:8px;white-space:pre-wrap">' + esc(a.reason) + '</div>' + (a.admin_note ? '<div class="sub" style="margin-top:6px">Your note: ' + esc(a.admin_note) + '</div>' : '');
        if (a.status === 'pending') h += '<div class="acts"><button class="btn p s" data-act="ap-approve" data-id="' + esc(a.id) + '">Approve (let them back in)</button><button class="btn d s" data-act="ap-decline" data-id="' + esc(a.id) + '">Decline (keep restriction)</button><button class="btn s" data-act="user" data-id="' + esc(a.user_id) + '">Manage user</button></div>';
        h += '</div>';
      });
      view(h);
    }).catch(function (e) { view('<div class="bad">' + esc(e.message) + '</div>'); fail(e); });
  }
  function vContact() {
    hq('/contact-messages').then(function (j) {
      var h = j.inboxSet ? '' : '<div class="row" style="border-color:#f0b429"><b>Email delivery is not set up.</b> Messages are saved here. To also get them in your inbox, add an environment variable <b>CONTACT_INBOX</b> on Render with your email address.</div>';
      if (!j.items.length) h += '<div class="row mut">No messages yet.</div>';
      j.items.forEach(function (m) {
        h += '<div class="row"><div class="name">' + esc(m.title) + (m.read_at ? '' : ' <span class="tag y">new</span>') + (m.emailed ? ' <span class="tag g">emailed</span>' : '') + '</div><div class="sub">' + esc(m.email) + ' · ' + when(m.created_at) + '</div><div style="margin-top:8px;white-space:pre-wrap">' + esc(m.message) + '</div>' +
          '<div class="acts"><a class="btn s" href="mailto:' + esc(m.email) + '?subject=' + encodeURIComponent('Re: ' + m.title) + '">Reply</a>' + (m.read_at ? '' : '<button class="btn s" data-act="ct-read" data-id="' + esc(m.id) + '">Mark as read</button>') + (m.user_id ? '<button class="btn s" data-act="user" data-id="' + esc(m.user_id) + '">Manage user</button>' : '') + '</div></div>';
      });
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
    Promise.all([hq('/switches'), hq('/banner').catch(function () { return { text: '' }; }), fetch('/api/v1/system/status').then(function (r) { return r.json(); }).catch(function () { return {}; })]).then(function (R) {
      var j = R[0], bn = R[1], pub = R[2] || {};
      var f = {}; j.flags.forEach(function (x) { f[x.key] = String(x.value).toLowerCase() === 'true'; });
      var maint = !!f.maintenance_mode;
      var h = '<div class="box" style="border-color:' + (maint ? '#7a2a35' : 'var(--line)') + '"><h3>Maintenance mode ' + (maint ? '<span class="tag r">ON - app is closed to users</span>' : '<span class="tag g">off</span>') + '</h3><div class="sub">When ON, every app request gets a maintenance message. You stay in this panel.</div>' +
        '<div class="lab">Message shown to users</div><textarea id="mm" rows="2">' + esc(j.maintenanceMessage || 'Connecto is being upgraded. Please check back soon.') + '</textarea><div class="acts"><button class="btn ' + (maint ? 'p' : 'd') + '" data-act="maint" data-on="' + (maint ? 0 : 1) + '">' + (maint ? 'Turn maintenance OFF' : 'Turn maintenance ON') + '</button></div></div>';
      h += '<div class="banner good" style="margin-top:12px"><b>What the app is being told right now</b><div class="sub">Read straight from the live server (the same thing phones read): maintenance ' + (pub.maintenance ? '<b class="bad">ON</b>' : 'off') + ' · read-only ' + (pub.readOnly ? '<b class="bad">ON</b>' : 'off') + ' · logins ' + (pub.loginEnabled === false ? '<b class="bad">OFF</b>' : 'on') + ' · sign-ups ' + (pub.signupEnabled === false ? '<b class="bad">OFF</b>' : 'on') + ' · minimum app version ' + (pub.minAppVersion || 'none') + ' · banner ' + (pub.banner ? '"' + esc(pub.banner) + '"' : 'none') + '. The app checks every ~15 seconds, switches reach the server in ~10 seconds.</div></div>';
      h += '<h2>Quick modes</h2><div class="box"><div class="acts" style="margin:0"><button class="btn p" data-act="preset" data-n="normal">Normal</button><button class="btn" data-act="preset" data-n="readonly">Read-only</button><button class="btn d" data-act="preset" data-n="lockdown">Lockdown</button></div><div class="sub" style="margin-top:8px">Read-only: people browse but cannot post, comment or chat. Lockdown: everything that creates content is off.</div></div>';
      h += '<h2>Banner for every user</h2><div class="box"><div class="sub" style="margin-bottom:6px">' + (bn.text ? 'Live now: <b>' + esc(bn.text) + '</b>' + (bn.until ? ' (until ' + esc(String(bn.until).replace('T', ' ').slice(0, 16)) + ')' : '') : 'No banner is live.') + '</div><input id="bn" placeholder="Short notice shown on top of the app (empty = none)" value="' + esc(bn.text || '') + '"><select id="bd"><option value="1hour">Show for 1 hour</option><option value="24hours" selected>Show for 24 hours</option><option value="7days">Show for 7 days</option></select><div class="acts"><button class="btn p" data-act="banner">Show banner</button><button class="btn" data-act="banner-off">Remove banner</button></div></div>';
      h += '<h2>App switches</h2><div class="box">';
      var known = { login_enabled: ['Logging in', 'Off = nobody can log in'], read_only_mode: ['Read-only mode', 'On = browse only, no posting, comments or messages'], reels_enabled: ['Reels', 'Off = reels do not load'], search_enabled: ['Search', 'Off = search does not work'], posting_enabled: ['Posting', 'Off = nobody can create posts'], stories_enabled: ['Stories', 'Off = no new stories'], comments_enabled: ['Comments', 'Off = nobody can comment'], reactions_enabled: ['Reactions', 'Off = nobody can like or react'], follows_enabled: ['Following', 'Off = nobody can follow'], image_upload_enabled: ['Image uploads', ''], video_upload_enabled: ['Video uploads', ''], signup_enabled: ['New sign-ups', 'Off = nobody can create an account'], chat_enabled: ['Chat', 'Off = messages cannot be sent'], calls_enabled: ['Calls', 'Off = calls blocked'], feed_enabled: ['Feed', 'Off = feed does not load'], email_sending_enabled: ['Sending emails', 'Off = the server sends no email at all (codes, resets, alerts)'] };
      var used = {};
      Object.keys(known).forEach(function (k) { if (f[k] !== undefined) { used[k] = 1; h += tog(f[k], k, known[k][0], known[k][1]); } });
      j.flags.forEach(function (x) { if (!used[x.key] && x.key !== 'maintenance_mode') h += tog(f[x.key], x.key, x.key.replace(/_/g, ' '), x.description || ''); });
      h += '</div><h2>Force update (app version)</h2><div class="box"><div class="sub">Anyone running an app older than this <b>version code</b> sees a full-screen "Please update" page and cannot use the app until they update. 0 = off. The version code is <code>versionCode</code> in your app\'s build.gradle (Android). Current minimum: <b>' + esc(j.minAppVersion || 0) + '</b>.</div><div class="bar" style="margin-top:8px"><input id="mv" type="number" value="' + esc(j.minAppVersion) + '"><button class="btn p" data-act="minver">Save</button><button class="btn" data-act="minver0">Turn off</button></div><div class="sub">Needs the app build that contains the update screen (the new SystemGate file). Older builds ignore it.</div></div>';
      h += '<h2>What is "CEO bypass"?</h2><div class="box"><div class="sub">A user marked <b>CEO bypass</b> (Users &rarr; Manage &rarr; Make CEO) is exempt from every lock in this panel: maintenance, read-only, switches that are off, sign-in pause, blocks, suspensions, restrictions, security holds and the word filter. It lets <b>you</b> keep using the real app, to test it, while everyone else is locked out. Only give it to your own owner/admin accounts - never to normal users. Remove it from the same place.</div></div>';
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
  var CLABEL = { keyId: 'Key ID', applicationKey: 'Application key', bucket: 'Bucket name', endpoint: 'Endpoint (example: https://s3.us-east-005.backblazeb2.com)', region: 'Region (example: us-east-005)' };
  function vCreds() {
    Promise.all([ctl('/credentials'), hq('/env-status')]).then(function (rs) {
      var list = rs[0].credentials || [], env = rs[1], h = '<div class="sub" style="margin-bottom:10px">Providers you can switch between. The main one is used first; if it fails, the next active one takes over. Secrets are stored encrypted. Storage keys can be viewed and copied with Show keys. The main storage key is the bucket the app reads and writes, so do not switch it unless your old files are in that bucket too.</div>';
      ['email', 'storage', 'push', 'database'].forEach(function (c) {
        var g = env.groups.filter(function (x) { return x.category === c; })[0];
        h += '<h2>' + c + '</h2><div class="box"><div class="sub">In the server environment (Render): ' + (g ? g.vars.map(function (v) { return '<span class="tag ' + (v.set ? 'g' : '') + '">' + esc(v.name) + (v.set ? ' ' + esc(v.preview) : ' not set') + '</span>'; }).join('') : '') + '</div><div class="acts"><button class="btn p s" data-act="cred-env" data-c="' + c + '">Add from environment</button><button class="btn s" data-act="cred-new" data-c="' + c + '">' + (c === 'storage' ? 'Add another storage key' : 'Add manually') + '</button></div></div>';
        var items = list.filter(function (x) { return x.category === c; });
        h += items.map(function (x) {
          var b = 'data-id="' + esc(x.id) + '"';
          return '<div class="row"><div class="rowtop"><div><div class="name">' + esc(x.label) + ' <span class="tag b">' + esc(x.provider) + '</span>' + (x.is_primary ? '<span class="tag g">main</span>' : '') + (x.is_active ? '' : '<span class="tag r">off</span>') + (x.last_test_ok == null ? '' : x.last_test_ok ? '<span class="tag g">test ok</span>' : '<span class="tag r">test failed</span>') + '</div><div class="sub">priority ' + esc(x.priority) + ' · used ' + n(x.used_total) + ' times' + (x.last_error ? ' · ' + esc(x.last_error) : '') + (x.last_test_message ? ' · ' + esc(x.last_test_message) : '') + '</div></div></div><div class="acts"><button class="btn s" data-act="cred-test" ' + b + '>Test</button>' + (c === 'storage' ? '<button class="btn s" data-act="cred-show" ' + b + '>Show keys</button>' : '') + (x.is_primary ? '' : '<button class="btn s" data-act="cred-primary" ' + b + '>Make main</button>') + (x.is_active ? '<button class="btn s" data-act="cred-off" ' + b + '>Switch off</button>' : '<button class="btn s" data-act="cred-on" ' + b + '>Switch on</button>') + '<button class="btn d s" data-act="cred-del" ' + b + '>Delete</button></div></div>';
        }).join('');
      });
      h += '<h2>Other keys in the environment</h2><div class="box">' + env.other.map(function (v) { return '<span class="tag ' + (v.set ? 'g' : '') + '">' + esc(v.name) + (v.set ? ' ' + esc(v.preview) : ' not set') + '</span>'; }).join('') + '</div>';
      view(h);
    }).catch(function (e) { view('<div class="bad">' + esc(e.message) + '</div>'); fail(e); });
  }
  function credForm(cat, pre) {
    var f = [{ name: 'provider', label: 'Provider', type: 'select', options: CPROV[cat].map(function (p) { return [p, p]; }), value: pre.provider || CPROV[cat][0] }, { name: 'label', label: 'Name (so you recognise it)', value: pre.label || '' }];
    CFIELDS[cat].forEach(function (k) { f.push({ name: 'f_' + k, label: (CLABEL[k] || k), value: (pre.credentials || {})[k] || '' }); });
    f.push({ name: 'priority', label: 'Priority (1 = first)', type: 'number', value: '100' });
    f.push({ name: 'primary', label: 'Make it the main one?', type: 'select', options: [['', 'No'], ['1', 'Yes']], value: '' });
    form('Add ' + cat + ' credential', 'Test it after saving. Switch providers any time with Make main.', f, 'Save', function (v) {
      var cr = {}; CFIELDS[cat].forEach(function (k) { if (v['f_' + k]) cr[k] = v['f_' + k]; });
      ctl('/credentials', 'POST', { category: cat, provider: v.provider, label: v.label || (v.provider + ' ' + cat), credentials: cr, priority: Number(v.priority) || 100, is_primary: !!v.primary }).then(function () { toast('Saved'); closeSheet(); render(); }).catch(fail);
    });
  }
  /* [KEYSHOW] view and copy saved keys */
  function copyText(v) {
    function fb() { var t = document.createElement('textarea'); t.value = v; t.style.position = 'fixed'; t.style.opacity = '0'; document.body.appendChild(t); t.select(); try { document.execCommand('copy'); toast('Copied'); } catch (e) { toast('Could not copy'); } document.body.removeChild(t); }
    if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(v).then(function () { toast('Copied'); }, fb); else fb();
  }
  function credShow(id) {
    ctl('/credentials/' + id).then(function (r) {
      var c = r.credential || {}, cr = c.credentials || {};
      var keys = ['endpoint', 'region', 'bucket', 'keyId', 'applicationKey'].filter(function (k) { return cr[k] != null && cr[k] !== ''; });
      Object.keys(cr).forEach(function (k) { if (keys.indexOf(k) < 0 && k !== 'error') keys.push(k); });
      var h = '<h3>' + esc(c.label || 'Keys') + '</h3><div class="sub">For Gcore: Hostname = endpoint, Access Key ID = keyId, Secret access key = applicationKey, then the region and the bucket. Secret values stay hidden until you press Show.</div>';
      if (cr.error) h += '<div class="bad">' + esc(cr.error) + '. These keys cannot be read; save them again.</div>';
      keys.forEach(function (k, i) {
        var secret = /key|secret|token|private/i.test(k) && k !== 'keyId';
        h += '<div class="lab">' + esc(CLABEL[k] || k) + '</div><div style="display:flex;gap:6px;align-items:center"><input readonly id="kv' + i + '" type="' + (secret ? 'password' : 'text') + '" value="' + esc(cr[k]) + '" style="flex:1;min-width:0">' + (secret ? '<button class="btn s" data-act="kv-toggle" data-i="' + i + '">Show</button>' : '') + '<button class="btn s" data-act="kv-copy" data-i="' + i + '">Copy</button></div>';
      });
      h += '<div class="acts"><button class="btn p" data-act="close">Close</button></div>';
      openSheet(h);
    }).catch(fail);
  }
  function kvToggle(el) { var i = document.getElementById('kv' + el.getAttribute('data-i')); if (!i) return; var hid = i.type === 'password'; i.type = hid ? 'text' : 'password'; el.textContent = hid ? 'Hide' : 'Show'; }
  function kvCopy(el) { var i = document.getElementById('kv' + el.getAttribute('data-i')); if (i) copyText(i.value); }
  function credEnv(cat) { hq('/env-import', 'POST', { category: cat }).then(function (r) { if (!Object.keys(r.credentials).length) return toast('Nothing set in the environment for ' + cat); credForm(cat, { provider: r.provider, label: r.provider + ' (from environment)', credentials: r.credentials }); }).catch(fail); }

  /* ---------------- audit ---------------- */
  function vAudit() {
    hq('/audit').then(function (j) {
      view('<div class="mut" style="margin-bottom:8px">Everything done from this panel and the control panel.</div>' + (j.items.length ? j.items.map(function (a) {
        return '<div class="row"><div class="name">' + esc(String(a.action).replace(/_/g, ' ').toLowerCase()) + '</div><div class="sub">' + esc(a.admin_email || '') + ' · ' + when(a.created_at) + (a.target_label || a.target_id ? ' · ' + esc(a.target_label || a.target_id) : '') + '</div>' + (a.new_value ? '<div class="sub">' + esc(String(a.new_value).slice(0, 160)) + '</div>' : '') + '</div>';
      }).join('') : '<div class="row mut">Nothing yet.</div>'));
    }).catch(function (e) { view('<div class="bad">' + esc(e.message) + '</div>'); fail(e); });
  }

  /* ================= CREATOR PROGRAM ================= */
  var METRICS = [['post_original', 'Post an original post'], ['follow_users', 'Follow people'], ['watch_post', 'Watch posts'], ['like_post', 'Like posts'], ['comment', 'Comment on posts'], ['send_message', 'Send a message'], ['open_app', 'Open the app'], ['set_photo', 'Set a profile photo'], ['set_bio', 'Write a bio'], ['set_interests', 'Pick interests'], ['watch_top', 'Watch a top creator'], ['spend_time', 'Spend minutes in the app']];
  var ROUTES = [['home', 'Home feed'], ['reels', 'Reels'], ['compose', 'Create post'], ['friends', 'Friends / follow'], ['chats', 'Messages'], ['profile', 'My profile'], ['notifications', 'Notifications'], ['search', 'Search'], ['challenges', 'Challenges screen'], ['profile_photo', 'Profile photo'], ['profile_bio', 'Edit bio'], ['interests', 'Choose interests'], ['creator_apply', 'Creator application']];
  var CR_STATUS = [['pending', 'In progress'], ['qualified', 'Ready for review'], ['approved', 'Approved'], ['rejected', 'Rejected'], ['cancelled', 'Cancelled'], ['revoked', 'Monetization removed'], ['', 'All']];
  var WHAT_TO_DO = {
    bx: function (x) { return 'Needs ' + n(Math.max(0, x.need - x.value)) + ' more BX. Finish daily and weekly tasks.'; },
    originals: function (x) { return 'Needs ' + Math.max(0, x.need - x.value) + ' more original post(s). Copied videos do not count.'; },
    age: function (x) { return 'Account is too new. Wait ' + Math.max(0, x.need - x.value) + ' more day(s).'; },
    hours: function (x) { return 'Needs ' + Math.max(0, Math.round((x.need - x.value) * 10) / 10) + ' more hours in the app.'; },
    failed: function (x) { return 'Skipped too many daily tasks (' + x.value + '). Will be cancelled at ' + x.need + '.'; },
    posts: function (x) { return 'Must post ' + Math.max(0, x.need - x.value) + ' more original post(s).'; },
    country: function () { return 'Country is not on the eligible list. Add it in Eligible countries.'; },
    following: function (x) { return 'Must follow ' + Math.max(0, x.need - x.value) + ' more people.'; },
    engage: function () { return 'Has not liked or commented yet (optional).'; }
  };
  function critRow(x, prog) {
    var what = !x.met && (WHAT_TO_DO[x.key] ? WHAT_TO_DO[x.key](x) : (x.hint || ''));
    var pct = x.inverse ? (x.met ? 100 : 0) : Math.min(100, Math.round(((Number(x.value) || 0) / (x.need || 1)) * 100));
    return '<div class="crit ' + (x.met ? '' : 'fade') + '"><span class="ic ' + (x.met ? 'ok' : 'mut') + '">' + (x.met ? '✔' : '○') + '</span><div style="flex:1"><div>' + esc(x.label) + (x.optional ? ' <span class="tag">optional</span>' : '') + '</div>' +
      (prog && !x.inverse ? '<div class="pb ' + (x.met ? 'met' : '') + '"><i style="width:' + pct + '%"></i></div><div class="sub">' + esc(typeof x.value === 'number' ? n(x.value) : x.value) + ' / ' + esc(n(x.need)) + '</div>' : (x.value != null && !x.inverse ? '<div class="sub">' + esc(x.value) + '</div>' : '')) +
      (what ? '<div class="why">' + esc(what) + '</div>' : '') + '</div></div>';
  }
  function vCrOverview() {
    Promise.all([hq('/creator/overview'), hq('/creator/applications?status=qualified'), hq('/creator/leaderboard')]).then(function (R) {
      var o = R[0], q = R[1].applications, lb = R[2].leaderboard;
      var tot = o.challengesDone + o.challengesMissed, rate = tot ? Math.round(o.challengesDone / tot * 100) : 0;
      var h = '<div class="hero">' + HK('Creators', n(o.creators)) + HK('In progress', n(o.pending)) + HK('Ready for review', n(o.qualified), 'met every rule', '', o.qualified ? 'up' : '') + HK('Approved', n(o.approved)) + HK('Rejected / cancelled', n(o.cancelled)) + HK('Task completion', rate + '%', n(o.challengesDone) + ' done, ' + n(o.challengesMissed) + ' missed') + HK('BX issued', n(o.bxIssued)) + '</div>';
      h += '<div class="acts" style="margin-bottom:14px"><button class="btn p" data-act="cr-newtask">+ Create a task</button><button class="btn" data-act="cr-give">Give a task to one person</button><button class="btn" data-act="tab" data-tab="cr_apps">Review applications</button><button class="btn" data-act="tab" data-tab="cr_settings">Edit rules</button></div>';
      h += '<div class="two">' + T('Ready for your review', [['Creator', function (r) { return esc(r.name || r.username) + ' <span class="mut">@' + esc(r.username) + '</span>'; }, '', 1], ['Country', 'country'], ['', function (r) { return '<button class="btn p s" data-act="cr-app" data-id="' + esc(r.id) + '" data-d="approve">Approve</button> <button class="btn d s" data-act="cr-app" data-id="' + esc(r.id) + '" data-d="reject">Reject</button>'; }, '', 1]], q) +
        T('Top creators this week', [['#', function (r) { return lb.indexOf(r) + 1; }], ['Creator', function (r) { return '@' + r.username; }], ['BX', 'bx', 'n']], lb.slice(0, 8)) + '</div>';
      view(h);
    }).catch(function (e) { view('<div class="bad">' + esc(e.message) + '</div>'); fail(e); });
  }
  function vCrApps() {
    var st = S.crStatus == null ? 'pending' : S.crStatus;
    hq('/creator/applications?status=' + st).then(function (j) {
      var h = '<div class="chips">' + CR_STATUS.map(function (c) { return '<button data-act="cr-status" data-s="' + c[0] + '" class="' + (st === c[0] ? 'on' : '') + '">' + c[1] + '</button>'; }).join('') + '</div>';
      if (!j.applications.length) h += '<div class="row mut">No applications here.</div>';
      j.applications.forEach(function (a) {
        var left = Math.ceil((a.windowEnd - Date.now()) / 86400000);
        h += '<div class="row"><div class="rowtop"><div><div class="name">' + esc(a.name || a.username) + ' <span class="tag b">' + esc(a.status) + '</span>' + (a.extended ? '<span class="tag y">last-chance week</span>' : '') + '</div><div class="sub">@' + esc(a.username) + ' · ' + esc(a.email) + ' · ' + esc(a.country || 'no country') + ' · applied ' + when(new Date(a.appliedAt).toISOString()) + (a.status === 'pending' ? ' · ' + (left > 0 ? left + ' day(s) left' : 'window ended') : '') + '</div>' +
          '<div class="sub">' + Object.keys(a.links || {}).map(function (k) { return esc(k) + ': <span>' + esc(a.links[k]) + '</span>'; }).join(' · ') + '</div></div>' +
          '<div class="acts" style="margin:0">' + (a.status === 'pending' || a.status === 'qualified' ? '<button class="btn p s" data-act="cr-app" data-id="' + esc(a.id) + '" data-d="approve">Approve</button><button class="btn d s" data-act="cr-app" data-id="' + esc(a.id) + '" data-d="reject">Reject</button>' : '') + '<button class="btn s" data-act="user" data-id="' + esc(a.userId) + '">Open user</button></div></div>';
        h += '<div class="two" style="margin-top:12px"><div><div class="lab" style="margin:0 0 4px">Entry rules when they applied</div>' + (a.entryCriteria && a.entryCriteria.length ? a.entryCriteria.map(function (x) { return critRow(x, false); }).join('') : '<div class="sub">not saved</div>') + '</div>' +
          '<div><div class="lab" style="margin:0 0 4px">Monetization progress (' + (a.programAllMet ? 'all met' : 'faded = not met yet') + ')</div>' + a.program.map(function (x) { return critRow(x, true); }).join('') + '</div></div>';
        if (a.cancelReason) h += '<div class="sub bad" style="margin-top:8px">Cancelled: ' + esc(a.cancelReason) + '</div>';
        if (a.reviewerNote) h += '<div class="sub" style="margin-top:8px">Reviewer note: ' + esc(a.reviewerNote) + '</div>';
        h += '</div>';
      });
      view(h);
    }).catch(function (e) { view('<div class="bad">' + esc(e.message) + '</div>'); fail(e); });
  }
  function vCrTasks() {
    hq('/creator/templates').then(function (j) {
      S.tpl = {}; j.templates.forEach(function (t) { S.tpl[t.id] = t; });
      var h = '<div class="acts" style="margin:0 0 12px"><button class="btn p" data-act="cr-newtask">+ Create a task</button><button class="btn" data-act="cr-give">Give a task to one person</button></div><div class="sub" style="margin-bottom:10px">The system builds every creator\'s list every day from these tasks. <b>Chance %</b> is how likely a task is to be picked: 100 = every creator, every day; 50 = about half as often as a 100; 0 = never picked automatically. <b>Hide</b> removes it from every creator\'s screen right now. <b>Delete</b> removes it for good. <b>Edit</b> changes what creators already see. "Drop now" pushes a task to every creator immediately with a notification. Use {topic} or {creator} in a title to fill it in automatically.</div>';
      ['daily', 'weekly'].forEach(function (k) {
        var list = j.templates.filter(function (t) { return t.kind === k; });
        h += '<h2>' + (k === 'daily' ? 'Daily tasks' : 'Weekly tasks') + ' (' + list.length + ')</h2>';
        list.forEach(function (t) {
          h += '<div class="row" style="' + (Number(t.active) ? '' : 'opacity:.55') + '"><div class="rowtop"><div><div class="name">' + esc(t.title) + (Number(t.active) ? '' : ' <span class="tag r">off</span>') + '</div><div class="sub">' + esc(t.description || '') + '</div><div class="sub">' +
            '<span class="tag b">' + esc(t.metric) + ' × ' + n(t.target) + '</span><span class="tag g">+' + n(t.reward) + ' BX</span><span class="tag y">' + n(t.weight) + '% chance</span><span class="tag">opens: ' + esc(t.route) + '</span><span class="tag">' + (t.source === 'admin' ? 'made by you' : 'system') + '</span></div></div>' +
            '<div class="acts" style="margin:0"><button class="btn p s" data-act="cr-drop" data-id="' + esc(t.id) + '">Drop now</button><button class="btn s" data-act="cr-edit" data-id="' + esc(t.id) + '">Edit</button>' + '<button class="btn s" data-act="cr-dup" data-id="' + esc(t.id) + '">Duplicate</button>' + (Number(t.active) ? '<button class="btn s" data-act="cr-tdel" data-id="' + esc(t.id) + '">Hide</button>' : '<button class="btn s" data-act="cr-ton" data-id="' + esc(t.id) + '">Show</button>') + '<button class="btn d s" data-act="cr-trm" data-id="' + esc(t.id) + '" data-name="' + esc(t.title) + '">Delete</button></div></div></div>';
        });
      });
      view(h);
    }).catch(function (e) { view('<div class="bad">' + esc(e.message) + '</div>'); fail(e); });
  }
  function taskForm(t) {
    t = t || {};
    form(t.id ? 'Edit task' : 'Create a task', 'It is added to the pool the system picks from. Use "Drop now" afterwards to send it to everyone straight away.', [
      { name: 'kind', label: 'Type', type: 'select', options: [['daily', 'Daily (ends next day at noon)'], ['weekly', 'Weekly']], value: t.kind || 'daily' },
      { name: 'title', label: 'Title', value: t.title || '', ph: 'e.g. Post something original today' },
      { name: 'description', label: 'Short description', type: 'textarea', value: t.description || '' },
      { name: 'metric', label: 'What the user must do', type: 'select', options: METRICS, value: t.metric || 'post_original' },
      { name: 'target', label: 'How many times', type: 'number', value: t.target || 1 },
      { name: 'reward', label: 'BX reward', type: 'number', value: t.reward == null ? 100 : t.reward },
      { name: 'route', label: 'Where the "Go" button opens', type: 'select', options: ROUTES, value: t.route || 'home' },
      { name: 'weight', label: 'Chance % that it is picked each day (0-100)', type: 'number', value: t.weight == null ? 20 : t.weight }
    ], t.id ? 'Save' : 'Create task', function (v) {
      hq('/creator/templates', 'POST', { id: t.id, kind: v.kind, title: v.title, description: v.description, metric: v.metric, target: Number(v.target), reward: Number(v.reward), route: v.route, weight: Number(v.weight), once: t.once, active: t.id ? Number(t.active) !== 0 : true }).then(function () { toast('Saved'); closeSheet(); render(); }).catch(fail);
    });
  }
  function giveForm(pre) {
    form('Give a task to one person', 'This creates a one-off task only for that person, and sends them a notification.', [
      { name: 'user', label: 'Search a creator (type a name or username, then pick)', type: 'userpick', value: pre || '' },
      { name: 'kind', label: 'Type', type: 'select', options: [['daily', 'Daily'], ['weekly', 'Weekly']], value: 'daily' },
      { name: 'title', label: 'Title' }, { name: 'description', label: 'Description', type: 'textarea' },
      { name: 'metric', label: 'What they must do', type: 'select', options: METRICS, value: 'post_original' },
      { name: 'target', label: 'How many times', type: 'number', value: 1 }, { name: 'reward', label: 'BX reward', type: 'number', value: 150 },
      { name: 'route', label: 'Where the "Go" button opens', type: 'select', options: ROUTES, value: 'home' },
      { name: 'hours', label: 'Time allowed (hours)', type: 'number', value: 24 }
    ], 'Send task', function (v) { hq('/creator/give', 'POST', { user: v.user, kind: v.kind, title: v.title, description: v.description, metric: v.metric, target: Number(v.target), reward: Number(v.reward), route: v.route, hours: Number(v.hours) }).then(function (r) { toast('Sent to @' + r.username); closeSheet(); }).catch(fail); });
  }
  function vCrPeople() {
    hq('/creator/performance').then(function (j) {
      var q = (S.crq || '').toLowerCase(), list = j.people.filter(function (p) { return !q || (p.username + ' ' + p.name).toLowerCase().indexOf(q) >= 0; });
      var h = '<div class="bar"><input id="crq" placeholder="Search a creator" value="' + esc(S.crq || '') + '"><button class="btn p" data-act="cr-search">Search</button></div><div class="mut" style="margin-bottom:8px">' + list.length + ' creator(s) with tasks. Best performers first.</div>';
      h += '<div class="box"><table><tr><th>Creator</th><th class="n">Done</th><th class="n">Missed</th><th class="n">Excused</th><th class="n">Open</th><th>Completion</th><th class="n">BX</th><th>Last done</th><th></th></tr>';
      if (!list.length) h += '<tr><td colspan="9" class="mut">no data yet</td></tr>';
      list.forEach(function (p) {
        h += '<tr><td><b>' + esc(p.name || p.username) + '</b><div class="sub">@' + esc(p.username) + '</div></td><td class="n ok">' + p.done + '</td><td class="n ' + (p.missed ? 'bad' : '') + '">' + p.missed + '</td><td class="n">' + p.excused + '</td><td class="n">' + p.open + '</td><td style="min-width:110px">' + (p.rate == null ? '<span class="mut">-</span>' : '<div class="pb ' + (p.rate >= 70 ? 'met' : '') + '"><i style="width:' + p.rate + '%"></i></div><span class="sub">' + p.rate + '%</span>') + '</td><td class="n">' + n(p.bxLifetime) + '</td><td>' + (p.lastDone ? when(new Date(p.lastDone).toISOString()) : 'never') + '</td>' +
          '<td><div class="acts" style="margin:0"><button class="btn s" data-act="cr-user-misses" data-id="' + esc(p.userId) + '">Skipped</button><button class="btn s" data-act="cr-give" data-u="' + esc(p.username) + '">Task</button><button class="btn s" data-act="cr-bx" data-id="' + esc(p.userId) + '" data-u="' + esc(p.username) + '">BX</button></div></td></tr>';
      });
      view(h + '</table></div>');
    }).catch(function (e) { view('<div class="bad">' + esc(e.message) + '</div>'); fail(e); });
  }
  function vCrBoard() {
    var sc = S.crScope || 'week';
    hq('/creator/leaderboard?scope=' + (sc === 'all' ? 'all' : 'week')).then(function (j) {
      var h = '<div class="chips"><button data-act="cr-scope" data-s="week" class="' + (sc === 'week' ? 'on' : '') + '">This week</button><button data-act="cr-scope" data-s="all" class="' + (sc === 'all' ? 'on' : '') + '">All time</button></div>';
      h += '<div class="box"><div class="name">Change BX</div><div class="sub">Take BX from, or give BX to, one person or everybody at once. Nobody can go below 0. You always see a preview before anything changes.</div><div class="acts"><button class="btn p s" data-act="cr-bxfind">Change one person\'s BX</button><button class="btn d s" data-act="cr-bxall">Reduce or increase everyone\'s BX</button></div></div>';
      var med = ['🥇', '🥈', '🥉'];
      h += '<div class="box"><table><tr><th>Rank</th><th>Creator</th><th>BX</th><th></th></tr>';
      var mx = Math.max.apply(null, j.leaderboard.map(function (r) { return Number(r.bx) || 0; }).concat([1]));
      if (!j.leaderboard.length) h += '<tr><td colspan="4" class="mut">no BX earned yet</td></tr>';
      j.leaderboard.forEach(function (r, i) { h += '<tr><td>' + (med[i] || (i + 1)) + '</td><td><b>' + esc(r.first_name || r.username) + '</b> <span class="sub">@' + esc(r.username) + '</span></td><td style="min-width:200px"><div class="pb"><i style="width:' + (Number(r.bx) / mx * 100) + '%"></i></div><b>' + n(r.bx) + '</b></td><td><button class="btn s" data-act="cr-bx" data-id="' + esc(r.user_id) + '" data-u="' + esc(r.username) + '">Adjust BX</button></td></tr>'; });
      view(h + '</table></div>');
    }).catch(function (e) { view('<div class="bad">' + esc(e.message) + '</div>'); fail(e); });
  }
  function vCrMisses() {
    var uid = S.crUser || '';
    hq('/creator/misses' + (uid ? '?userId=' + encodeURIComponent(uid) : '')).then(function (j) {
      var f = S.crMf || 'open';
      var list = j.misses.filter(function (m) { return f === 'all' || (f === 'open' ? !m.admin_decision : m.admin_decision === f); });
      var h = '<div class="chips">' + [['open', 'Waiting for you'], ['excused', 'Approved (excused)'], ['declined', 'Declined'], ['all', 'All']].map(function (c) { return '<button data-act="cr-mf" data-f="' + c[0] + '" class="' + (f === c[0] ? 'on' : '') + '">' + c[1] + '</button>'; }).join('') + (uid ? '<button data-act="cr-user-misses" data-id="">Showing one user - show everyone</button>' : '') + '</div>';
      h += '<div class="sub" style="margin-bottom:10px"><b>Approve</b> = excuse it: it will NOT count against the person\'s 5-skipped limit. <b>Decline</b> = it stays counted.</div>';
      if (!list.length) h += '<div class="row mut">Nothing here.</div>';
      list.forEach(function (m) {
        h += '<div class="row"><div class="rowtop"><div><div class="name">' + esc(m.title) + '</div><div class="sub">@' + esc(m.username) + ' · ' + esc(m.kind) + ' · did ' + m.progress + ' of ' + m.target + ' · deadline ' + new Date(Number(m.deadline)).toLocaleString() + '</div>' +
          (m.admin_decision ? '<span class="tag ' + (m.admin_decision === 'excused' ? 'g' : 'r') + '">' + esc(m.admin_decision) + '</span>' : '<span class="tag y">waiting</span>') + (m.admin_note ? '<span class="sub"> ' + esc(m.admin_note) + '</span>' : '') + '</div>' +
          '<div class="acts" style="margin:0"><button class="btn p s" data-act="cr-miss" data-id="' + esc(m.id) + '" data-d="approve">Approve</button><button class="btn d s" data-act="cr-miss" data-id="' + esc(m.id) + '" data-d="decline">Decline</button></div></div></div>';
      });
      view(h);
    }).catch(function (e) { view('<div class="bad">' + esc(e.message) + '</div>'); fail(e); });
  }
  /* [AI2] countries */
  var WORLD = ["Afghanistan","Albania","Algeria","Andorra","Angola","Antigua and Barbuda","Argentina","Armenia","Australia","Austria","Azerbaijan","Bahamas","Bahrain","Bangladesh","Barbados","Belarus","Belgium","Belize","Benin","Bhutan","Bolivia","Bosnia and Herzegovina","Botswana","Brazil","Brunei","Bulgaria","Burkina Faso","Burundi","Cambodia","Cameroon","Canada","Cape Verde","Central African Republic","Chad","Chile","China","Colombia","Comoros","DR Congo","Republic of the Congo","Costa Rica","Ivory Coast","Croatia","Cuba","Cyprus","Czechia","Denmark","Djibouti","Dominica","Dominican Republic","Ecuador","Egypt","El Salvador","Equatorial Guinea","Eritrea","Estonia","Eswatini","Ethiopia","Fiji","Finland","France","Gabon","Gambia","Georgia","Germany","Ghana","Greece","Grenada","Guatemala","Guinea","Guinea-Bissau","Guyana","Haiti","Honduras","Hungary","Iceland","India","Indonesia","Iran","Iraq","Ireland","Israel","Italy","Jamaica","Japan","Jordan","Kazakhstan","Kenya","Kiribati","Kosovo","Kuwait","Kyrgyzstan","Laos","Latvia","Lebanon","Lesotho","Liberia","Libya","Liechtenstein","Lithuania","Luxembourg","Madagascar","Malawi","Malaysia","Maldives","Mali","Malta","Marshall Islands","Mauritania","Mauritius","Mexico","Micronesia","Moldova","Monaco","Mongolia","Montenegro","Morocco","Mozambique","Myanmar","Namibia","Nauru","Nepal","Netherlands","New Zealand","Nicaragua","Niger","Nigeria","North Korea","North Macedonia","Norway","Oman","Pakistan","Palau","Palestine","Panama","Papua New Guinea","Paraguay","Peru","Philippines","Poland","Portugal","Qatar","Romania","Russia","Rwanda","Saint Kitts and Nevis","Saint Lucia","Saint Vincent and the Grenadines","Samoa","San Marino","Sao Tome and Principe","Saudi Arabia","Senegal","Serbia","Seychelles","Sierra Leone","Singapore","Slovakia","Slovenia","Solomon Islands","Somalia","South Africa","South Korea","South Sudan","Spain","Sri Lanka","Sudan","Suriname","Sweden","Switzerland","Syria","Taiwan","Tajikistan","Tanzania","Thailand","Timor-Leste","Togo","Tonga","Trinidad and Tobago","Tunisia","Turkey","Turkmenistan","Tuvalu","Uganda","Ukraine","United Arab Emirates","United Kingdom","United States","Uruguay","Uzbekistan","Vanuatu","Vatican City","Venezuela","Vietnam","Yemen","Zambia","Zimbabwe"];
  function vCrCountries() {
    hq('/creator/countries').then(function (j) {
      S.crc = {}; (j.eligible || []).forEach(function (c) { S.crc[c] = 1; });
      var all = (j.all && j.all.length > 100) ? j.all.slice() : WORLD.slice();
      (j.eligible || []).forEach(function (c) { if (all.indexOf(c) < 0) all.push(c); });
      S.crAll = all.sort();
      view('<div class="box"><div class="sub">Pick a country from the list and tap <b>Add</b>. Only people living in the countries shown under <b>Eligible countries</b> can apply to become a creator or use monetization. Remove a country with its <b>x</b>. Changes are saved straight away.</div>' +
        '<div class="lab">Add a country</div><div class="bar"><select id="ccsel" style="flex:1"></select><button class="btn p" data-act="cr-cadd1">Add</button></div>' +
        '<div class="acts"><button class="btn s" data-act="cr-call">Add every country</button><button class="btn d s" data-act="cr-cnone">Remove all</button></div></div>' +
        '<div class="box" style="margin-top:12px"><div class="name" id="ccn"></div><div id="ccchips" style="display:flex;flex-wrap:wrap;gap:8px;margin-top:10px"></div></div>');
      drawCountries();
    }).catch(function (e) { view('<div class="bad">' + esc(e.message) + '</div>'); fail(e); });
  }
  function drawCountries() {
    var sel = document.getElementById('ccsel'), ch = document.getElementById('ccchips'); if (!sel || !ch) return;
    sel.innerHTML = '<option value="">Choose a country (' + S.crAll.filter(function (c) { return !S.crc[c]; }).length + ' available)...</option>' + S.crAll.filter(function (c) { return !S.crc[c]; }).map(function (c) { return '<option value="' + esc(c) + '">' + esc(c) + '</option>'; }).join('');
    var on = Object.keys(S.crc).filter(function (k) { return S.crc[k]; }).sort();
    ch.innerHTML = on.length ? on.map(function (c) { return '<span class="tag g" style="font-size:13px;padding:6px 10px">' + esc(c) + ' <a href="#" data-act="cr-crem" data-c="' + esc(c) + '" style="margin-left:6px;text-decoration:none;color:inherit;font-weight:700">x</a></span>'; }).join('') : '<span class="mut">No country is eligible yet. Nobody can apply.</span>';
    var el = document.getElementById('ccn'); if (el) el.textContent = 'Eligible countries (' + on.length + ')';
  }
  function saveCountries(msg) {
    return hq('/creator/countries', 'POST', { countries: Object.keys(S.crc).filter(function (k) { return S.crc[k]; }) }).then(function (r) { toast(msg || (r.eligible.length + ' countries saved')); }).catch(fail);
  }
  var CFG_LABELS = [
    ['Monetization targets', [['bx_target', 'BX to earn'], ['window_days', 'Days to do it'], ['extra_days', 'Last-chance extra days'], ['min_originals', 'Original posts needed'], ['min_account_days', 'Account age (days)'], ['min_online_hours', 'Hours in the app'], ['max_failed_daily', 'Skipped daily tasks that cancel']]],
    ['To apply (entry rules)', [['apply_min_account_days', 'Account age (days)'], ['apply_min_posts', 'Original posts'], ['apply_min_following', 'People followed']]],
    ['Daily and weekly tasks', [['daily_count', 'Daily tasks per day'], ['weekly_count', 'Weekly tasks per week'], ['deadline_hour', 'Deadline hour (0-23, local)'], ['tz_offset_min', 'Time zone offset (minutes from UTC)']]],
    ['Bonuses', [['perfect_day_bonus', 'Perfect day bonus (BX)'], ['first_finish_bonus', 'First finisher bonus (BX)']]]
  ];
  function vCrContent() {
    hq('/creator/content').then(function (j) {
      S.crContent = j.content; S.crDefaults = j.defaults; S.crBtns = (j.content.buttons || []).map(function (b) { return Object.assign({}, b); });
      view('<div class="two"><div class="box" id="cform"></div><div><div class="lab" style="margin:0 0 6px">Live preview (what creators see at the top)</div><div id="cprev"></div></div></div>');
      drawContent();
    }).catch(function (e) { view('<div class="bad">' + esc(e.message) + '</div>'); fail(e); });
  }
  function colorIn(id, v) { return '<input type="color" id="' + id + '" value="' + esc(v) + '" style="width:64px;height:40px;padding:2px">'; }
  function drawContent() {
    var c = S.crContent, f = document.getElementById('cform'); if (!f) return;
    var h = '<h3>Header</h3><div class="lab">Header text</div><input id="c_ht" value="' + esc(c.header.text) + '"><div class="lab">Header colour</div>' + colorIn('c_hbg', c.header.bg) + '<div class="lab">Header text colour</div>' + colorIn('c_hfg', c.header.fg) +
      '<h3 style="margin-top:16px">Title and description</h3><div class="lab">Title</div><input id="c_t" value="' + esc(c.title) + '"><div class="lab">Description</div><textarea id="c_d" rows="3">' + esc(c.description) + '</textarea>' +
      '<h3 style="margin-top:16px">Read more (opens when tapped)</h3><div class="lab">Button name</div><input id="c_rl" value="' + esc(c.readMore.label) + '"><div class="lab">Hidden text shown when opened</div><textarea id="c_rt" rows="5">' + esc(c.readMore.text) + '</textarea>' +
      '<h3 style="margin-top:16px">Buttons (up to 6)</h3><div class="sub">Link = a web address (https://...) or an app screen: app:reels, app:home, app:compose, app:challenges, app:creator_apply, app:how</div>';
    S.crBtns.forEach(function (b, i) {
      h += '<div class="row" style="margin-top:8px"><div class="lab" style="margin:0">Button name</div><input data-b="label" data-i="' + i + '" value="' + esc(b.label) + '"><div class="lab">Link</div><input data-b="url" data-i="' + i + '" value="' + esc(b.url) + '" placeholder="https://... or app:reels"><div class="lab">Colour</div><input type="color" data-b="bg" data-i="' + i + '" value="' + esc(b.bg) + '" style="width:64px;height:40px;padding:2px"><div class="lab">Text colour</div><input type="color" data-b="fg" data-i="' + i + '" value="' + esc(b.fg) + '" style="width:64px;height:40px;padding:2px"><div class="acts"><button class="btn d s" data-act="cr-cdel" data-i="' + i + '">Remove button</button></div></div>';
    });
    h += '<div class="acts"><button class="btn" data-act="cr-cadd">+ Add button</button></div><div class="acts" style="margin-top:14px"><button class="btn p" data-act="cr-csave2">Save</button><button class="btn" data-act="cr-creset">Reset to default</button></div>';
    f.innerHTML = h; drawPreview();
  }
  function collectContent() {
    var g = function (id) { var e = document.getElementById(id); return e ? e.value : ''; }, c = S.crContent;
    if (!document.getElementById('c_ht')) return;
    c.header = { text: g('c_ht'), bg: g('c_hbg') || '#1877F2', fg: g('c_hfg') || '#FFFFFF' };
    c.title = g('c_t'); c.description = g('c_d'); c.readMore = { label: g('c_rl'), text: g('c_rt') };
    document.querySelectorAll('[data-b]').forEach(function (e) { S.crBtns[Number(e.getAttribute('data-i'))][e.getAttribute('data-b')] = e.value; });
    c.buttons = S.crBtns.filter(function (b) { return b.label && b.url; });
  }
  function drawPreview() {
    var c = S.crContent, p = document.getElementById('cprev'); if (!p) return;
    p.innerHTML = '<div style="border:1px solid var(--line);border-radius:16px;overflow:hidden;max-width:380px;background:var(--card)"><div style="background:' + esc(c.header.bg) + ';color:' + esc(c.header.fg) + ';padding:22px 18px;font-weight:800;font-size:20px">' + esc(c.header.text) + '</div><div style="padding:16px"><div style="font-weight:700;font-size:17px">' + esc(c.title) + '</div><div class="sub" style="margin:6px 0 10px;font-size:13px">' + esc(c.description) + '</div><div style="color:var(--acc);font-weight:600;font-size:13px">' + esc(c.readMore.label) + ' &#9662;</div><div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:12px">' + (S.crBtns || []).filter(function (b) { return b.label; }).map(function (b) { return '<span style="background:' + esc(b.bg) + ';color:' + esc(b.fg) + ';padding:8px 14px;border-radius:99px;font-weight:600;font-size:13px">' + esc(b.label) + '</span>'; }).join('') + '</div></div></div>';
  }
  document.addEventListener('input', function (ev) { if (ev.target.closest && ev.target.closest('#cform')) { collectContent(); drawPreview(); } });
  function vCrSettings() {
    hq('/creator/config').then(function (j) {
      var h = '<div class="sub" style="margin-bottom:10px">Changes apply to everyone straight away. People who already applied keep the window they started with.</div><div class="two">';
      CFG_LABELS.forEach(function (g) {
        h += '<div class="box"><h3>' + g[0] + '</h3>' + g[1].map(function (f) { return '<div class="lab">' + f[1] + ' <span class="mut">(default ' + esc(j.defaults[f[0]]) + ')</span></div><input data-cfg="' + f[0] + '" type="number" value="' + esc(j.config[f[0]]) + '">'; }).join('') + '</div>';
      });
      view(h + '</div><div class="acts"><button class="btn p" data-act="cr-cfgsave">Save rules</button></div>');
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
    if (act === 'vc-toggle') { return hq('/video-call').then(function (j) { return hq('/video-call/config', 'POST', { enabled: j.config.enabled ? 0 : 1 }); }).then(function () { toast('Saved'); render(); }).catch(fail); }
    if (act === 'vc-cert') { return hq('/video-call').then(function (j) { return form('Agora App ID and Certificate', 'Copy both from console.agora.io (Project details). Leave the Certificate empty to keep the one already saved.', [{ name: 'app_id', label: 'App ID', value: j.credentials.appId || '' }, { name: 'certificate', label: 'App Certificate', type: 'password', value: '' }], 'Save', function (v) { hq('/video-call/certificate', 'POST', v).then(function () { toast('Saved. Press Test.'); render(); }).catch(fail); }); }).catch(fail); }
    if (act === 'vc-lk') { return form('Add a LiveKit account', 'Make a free account at cloud.livekit.io with another email, then copy the three values from Settings, Keys. The monthly limit is 5000 for the free plan.', [{ name: 'label', label: 'Name (for example: Account 2)', value: '' }, { name: 'lk_url', label: 'WebSocket URL (wss://...)', value: '' }, { name: 'lk_key', label: 'API key', value: '' }, { name: 'lk_secret', label: 'API secret', type: 'password', value: '' }, { name: 'limit', label: 'Minutes per month', value: '5000' }], 'Add', function (v) { hq('/video-call/lk', 'POST', v).then(function () { toast('Added. Press Test on it.'); render(); }).catch(fail); }); }
    if (act === 'vc-strat') { return hq('/video-call/lk-strategy', 'POST', { strategy: el.textContent.indexOf('fill') >= 0 ? 'fill' : 'round' }).then(function () { toast('Saved'); render(); }).catch(fail); }
    if (act === 'vc-a-test') { toast('Testing...'); return hq('/video-call/lk/' + id + '/test', 'POST', {}).then(function (r) { return form('Account test', r.ok ? '<span class="tag g">Correct</span> ' + esc(r.message) : '<div class="bad">' + esc(r.message) + '</div>', [], 'OK', function () { closeSheet && closeSheet(); }); }).catch(fail); }
    if (act === 'vc-a-tog') { return hq('/video-call/lk/' + id + '/toggle', 'POST', {}).then(function () { toast('Saved'); render(); }).catch(fail); }
    if (act === 'vc-a-del') { return confirmBox('Remove this account?', 'It is deleted from the list. Calls will use the other accounts.', 'Remove', function () { hq('/video-call/lk/' + id + '/delete', 'POST', {}).then(function () { toast('Removed'); render(); }).catch(fail); }, true); }
    if (act === 'vc-a-edit') { return hq('/video-call').then(function (j) { var a = (j.accounts || []).filter(function (x) { return x.id === id; })[0]; if (!a) return; return form('Edit ' + a.label, 'Change the name, the monthly limit, or the minutes counted as used. Leave the secret empty to keep the saved one.', [{ name: 'label', label: 'Name', value: a.label }, { name: 'limit', label: 'Minutes per month', value: String(a.limit) }, { name: 'used', label: 'Minutes used this month', value: String(a.used) }, { name: 'lk_secret', label: 'New API secret (optional)', type: 'password', value: '' }], 'Save', function (v) { hq('/video-call/lk/' + id + '/edit', 'POST', v).then(function () { toast('Saved'); render(); }).catch(fail); }); }).catch(fail); }
    if (act === 'vc-prov') { return hq('/video-call').then(function (j) { var to = j.credentials.provider === 'livekit' ? 'agora' : 'livekit'; return confirmBox('Switch to ' + (to === 'livekit' ? 'LiveKit' : 'Agora') + '?', 'New calls will use ' + (to === 'livekit' ? 'LiveKit' : 'Agora') + '. Calls already running are not affected.', 'Switch', function () { hq('/video-call/provider', 'POST', { provider: to }).then(function () { toast('Saved'); render(); }).catch(fail); }, false); }).catch(fail); }
    if (act === 'vc-test') { toast('Testing...'); return hq('/video-call/test', 'POST', {}).then(function (r) { return form('Video call test', r.ok ? '<span class="tag g">Correct</span> ' + esc(r.message) : '<div class="bad">' + esc(r.message) + '</div>', [], 'OK', function () { closeSheet && closeSheet(); }); }).catch(fail); }
    if (act === 'vc-who') { return hq('/video-call').then(function (j) { var c = j.config; return form('Who can make a call', 'Followers needed before a person can start a call, how long one call can last, and how long it rings.', [{ name: 'min_followers', label: 'Followers needed (0 = everyone)', value: String(c.min_followers) }, { name: 'max_call_minutes', label: 'Minutes per call (1 to 240)', value: String(c.max_call_minutes) }, { name: 'ring_seconds', label: 'Ring time (seconds)', value: String(c.ring_seconds) }, { name: 'max_participants', label: 'People in one call (2 to 12)', value: String(c.max_participants) }], 'Save', function (v) { hq('/video-call/config', 'POST', v).then(function () { toast('Saved'); render(); }).catch(fail); }); }).catch(fail); }
    if (act === 'vc-limits') { return hq('/video-call').then(function (j) { var c = j.config; return form('Calls per person and renewal', 'Use 0 for no limit. The count starts again by itself when the next window begins (windows are counted from the start date).', [{ name: 'period_max_calls', label: 'Calls allowed in one window (0 = unlimited)', value: String(c.period_max_calls) }, { name: 'period_max_minutes', label: 'Minutes allowed in one window (0 = unlimited)', value: String(c.period_max_minutes) }, { name: 'period_count', label: 'Window length (number)', value: String(c.period_count) }, { name: 'period_unit', label: 'Window unit', type: 'select', value: c.period_unit, options: [['hour', 'Hours'], ['day', 'Days'], ['month', 'Months'], ['year', 'Years']] }, { name: 'anchor', label: 'Count windows from this date', type: 'date', value: c.anchor }], 'Save', function (v) { hq('/video-call/config', 'POST', v).then(function () { toast('Saved'); render(); }).catch(fail); }); }).catch(fail); }
    if (act === 'vc-user') { return form('Find a person', 'Type their username.', [{ name: 'q', label: 'Username', value: '' }], 'Find', function (v) { hq('/video-call/user?q=' + encodeURIComponent(v.q)).then(function (r) { var o = r.override; form('Calls for @' + r.user.username, esc(r.user.name) + ' has ' + r.followers + ' followers and used ' + r.usage.usedCalls + ' call(s) and ' + r.usage.usedMinutes + ' minute(s) in this window. Use -1 to follow the global setting, 0 for no limit.', [{ name: 'blocked', label: 'Calls', type: 'select', value: String(o.blocked), options: [['0', 'Allowed'], ['1', 'Blocked from calling']] }, { name: 'min_followers', label: 'Followers needed (-1 = global)', value: String(o.min_followers) }, { name: 'max_call_minutes', label: 'Minutes per call (-1 = global)', value: String(o.max_call_minutes) }, { name: 'period_max_calls', label: 'Calls per window (-1 = global)', value: String(o.period_max_calls) }, { name: 'period_max_minutes', label: 'Minutes per window (-1 = global)', value: String(o.period_max_minutes) }], 'Save', function (w) { w.userId = r.user.id; hq('/video-call/user', 'POST', w).then(function () { toast('Saved'); render(); }).catch(fail); }); }).catch(fail); }); }
    if (act === 'vc-endall') { return confirmBox('End all calls?', 'Every call that is ringing or live is closed right now.', 'End all', function () { hq('/video-call/end-all', 'POST', {}).then(function (r) { toast('Ended ' + r.ended + ' call(s)'); render(); }).catch(fail); }, true); }
    if (act === 'cm-wipe') { var nm = { voice: 'voice notes', image: 'chat photos', video: 'chat videos' }[id]; return confirmBox('Delete all ' + nm + '?', 'Every ' + nm + ' file is removed from storage for everybody. In chats people will see ' + (id === 'voice' ? '"Voice record cleared"' : 'that the file was removed') + '. This cannot be undone.', 'Delete all', function () { hq('/chat-media/wipe', 'POST', { kind: id }).then(function (r) { toast('Cleared ' + r.cleared + ' file(s)'); render(); }).catch(fail); }, true); }
    if (act === 'st-del') { return confirmBox('Remove this story?', 'It disappears for everyone right now.', 'Remove', function () { hq('/stories/' + id, 'DELETE').then(function () { toast('Removed'); render(); }).catch(fail); }, true); }
    if (act === 'aic-tog') { var kk = el.getAttribute('data-k'), body = {}; body[kk] = !window.__aiC[kk]; return hq('/ai/settings', 'POST', body).then(function () { render(); }).catch(fail); }
    if (act === 'aic-edit') { var cc = window.__aiC; return form('AI settings', 'Numbers are whole numbers. Search card: smart = now and then, always, or off.', [
      { name: 'name', label: 'AI name', value: cc.name }, { name: 'default_tokens', label: 'Free tokens per user', type: 'number', value: cc.default_tokens },
      { name: 'search_mode', label: 'Search card', type: 'select', options: [['smart', 'Smart: now and then'], ['always', 'Always'], ['off', 'Off']], value: cc.search_mode },
      { name: 'search_first', label: 'Show on the first search? (1 yes, 0 no)', type: 'number', value: cc.search_first },
      { name: 'search_skip_min', label: 'Skip at least this many searches', type: 'number', value: cc.search_skip_min }, { name: 'search_skip_max', label: 'Skip at most this many searches', type: 'number', value: cc.search_skip_max },
      { name: 'scan_limit', label: 'Profile scans allowed', type: 'number', value: cc.scan_limit }, { name: 'scan_window_days', label: '... every this many days', type: 'number', value: cc.scan_window_days },
      { name: 'offline_note', label: 'Message when unavailable', value: cc.offline_note }], 'Save', function (v) { hq('/ai/settings', 'POST', v).then(function () { toast('Saved'); closeSheet(); render(); }).catch(fail); }); }
    if (act === 'aic-give') { return form('Give tokens', 'Type the username. Set = new total. Add = add on top.', [{ name: 'user', label: 'Username' }, { name: 'amount', label: 'Tokens', type: 'number', value: 100 }, { name: 'mode', label: 'Mode', type: 'select', options: [['set', 'Set total to this'], ['add', 'Add this many']], value: 'set' }], 'Give', function (v) { hq('/ai/tokens', 'POST', { user: v.user, amount: Number(v.amount), mode: v.mode }).then(function (r) { toast(r.message); closeSheet(); }).catch(fail); }); }
    if (act === 'aic-giveall') { return form('Tokens for everyone', 'Applies to everyone who has used the AI. New users get the free amount from AI settings.', [{ name: 'amount', label: 'Tokens', type: 'number', value: 100 }, { name: 'mode', label: 'Mode', type: 'select', options: [['set', 'Set everyone to this'], ['add', 'Add this many to everyone']], value: 'set' }], 'Apply', function (v) { hq('/ai/tokens', 'POST', { all: true, amount: Number(v.amount), mode: v.mode }).then(function (r) { toast(r.message); closeSheet(); }).catch(fail); }, true); }
    if (act === 'ai-add') { return form('Add an AI key', 'Paste the key from Google AI Studio. It is tested right away.', [{ name: 'label', label: 'Name (for you)', value: 'Key ' + (Object.keys(window.__aiK).length + 1) }, { name: 'key', label: 'API key', ph: 'AIza...' }], 'Add and test', function (v) { hq('/aikeys', 'POST', { label: v.label, key: v.key }).then(function (r) { aiShow('Key added. Test result', r.test); render(); }).catch(fail); }); }
    if (act === 'ai-test') { return hq('/aikeys/' + id + '/test', 'POST', {}).then(function (r) { aiShow('Test result', r.test); render(); }).catch(fail); }
    if (act === 'ai-testall') { return hq('/aikeys/test-all', 'POST', {}).then(function (r) { aiShow('All keys', r); render(); }).catch(fail); }
    if (act === 'ai-toggle') { return hq('/aikeys/' + id + '/toggle', 'POST', {}).then(function () { render(); }).catch(fail); }
    if (act === 'ai-del') { return confirmBox('Delete this key?', 'It is removed from the app. The key still exists in your Google account.', 'Delete', function () { hq('/aikeys/' + id, 'DELETE').then(function () { toast('Deleted'); closeSheet(); render(); }).catch(fail); }, true); }
    if (act === 'ai-model') { return hq('/aikeys/models').then(function (j) {
      var opts = (j.models || []).map(function (m) { return [m.name, m.name + (m.label ? ' - ' + m.label : '')]; });
      if (j.current && !opts.some(function (o) { return o[0] === j.current; })) opts.unshift([j.current, j.current + ' (current)']);
      if (!opts.length) { return form('AI model', (j.message || 'Could not load the list.') + ' Type a model name instead.', [{ name: 'model', label: 'Model name', value: j.current }], 'Save', function (v) { hq('/aikeys/model', 'POST', { model: v.model }).then(function () { toast('Saved'); closeSheet(); render(); }).catch(fail); }); }
      form('Choose the AI model', 'These are the models your key can use right now. The first ones are the fastest and cheapest. Pick one, save, then press Test API.', [{ name: 'model', label: 'Model', type: 'select', options: opts, value: j.current }], 'Use this model', function (v) { hq('/aikeys/model', 'POST', { model: v.model }).then(function () { toast('Model saved'); closeSheet(); render(); }).catch(fail); });
    }).catch(fail); }
    if (act === 'ag-key') { return confirmBox('Make a new key', 'Any AI already connected with the old key stops working until you paste the new one.', 'Make key', function () { hq('/agent/key', 'POST', {}).then(function (r) { openSheet('<h3>Your AI key</h3><div class="sub">Shown once. Copy it into your AI tool as the header <b>x-agent-key</b>.</div><div class="box" style="margin:10px 0;font-size:15px;font-family:monospace;word-break:break-all;user-select:all">' + esc(r.key) + '</div><div class="acts"><button class="btn" data-act="close">Done</button></div>'); }).catch(fail); }); }
    if (act === 'ag-share') { return hq('/agent').then(function (j) { return hq('/agent/settings', 'POST', { shareRestricted: !j.shareRestricted }); }).then(function () { toast('Updated'); render(); }).catch(fail); }
    if (act === 'ag-add') { return agForm(null); }
    if (act === 'ag-edit') { return agForm(window.__agK[id]); }
    if (act === 'ag-del') { return confirmBox('Delete note', 'Remove this note?', 'Delete', function () { hq('/agent/knowledge/' + id, 'DELETE').then(function () { toast('Deleted'); closeSheet(); render(); }).catch(fail); }, true); }
    if (act === 'un-fix') { return hq('/usernames/fix', 'POST', {}).then(function (r) { toast('Renamed ' + r.renamed + ' account(s). Usernames are locked.'); render(); }).catch(fail); }
    if (act === 'su-tog') { return hq('/signup-config', 'POST', { email_verify: !(window.__suC && window.__suC.email_verify) }).then(function () { toast('Saved'); render(); }).catch(fail); }
    if (act === 'sc-clear') { return hq('/signup-codes/clear', 'POST', {}).then(function () { toast('Cleared'); render(); }).catch(fail); }
    if (act === 'cm-toggle') { return hq('/chat-media').then(function (j) { return hq('/chat-media/config', 'POST', { enabled: j.config.enabled ? 0 : 1 }); }).then(function () { toast('Saved'); render(); }).catch(fail); }
    /* [ADS] dashboard buttons */
    if (act === 'ad-new') { var A = window.__ads || { labels: [] }; return form('Create ad from a post', 'The ad uses a post that is already published. Type the post ID, or a username to use that person\'s latest post (latest video for Action and Video Ads).', [{ name: 'post', label: 'Post ID or username' }, { name: 'kind', label: 'Ad type', type: 'select', options: [['feed', 'Feed Ad - shows in the feed'], ['action', 'Action Ad - reels, button at the bottom'], ['video', 'Video Ad - plays inside reels after a countdown'], ['banner', 'Banner Ad - small banner with an X']], value: 'feed' }, { name: 'ctaLabel', label: 'Button text', type: 'select', options: (A.labels || []).map(function (x) { return [x, x]; }), value: 'Learn more' }, { name: 'ctaUrl', label: 'Button link (https://...)', ph: 'https://' }, { name: 'countries', label: 'Only show in these countries (optional, separate with commas)', ph: 'Nigeria, Ghana' }], 'Create ad', function (v) { hq('/ads', 'POST', v).then(function () { toast('Ad created'); closeSheet(); render(); }).catch(fail); }); }
    if (act === 'ad-onoff') { return hq('/ads/cfg', 'POST', { enabled: !(window.__ads && window.__ads.cfg.enabled) }).then(function () { toast('Saved'); render(); }).catch(fail); }
    if (act === 'ad-videoonoff') { return hq('/ads/cfg', 'POST', { video_on: !(window.__ads && window.__ads.cfg.video_on) }).then(function () { toast('Saved'); render(); }).catch(fail); }
    if (act === 'ad-freq') { var C1 = window.__ads.cfg; return form('How often ads show', 'Numbers are posts or reels between ads.', [{ name: 'feed_first_after', label: 'Feed: first ad after how many posts', type: 'number', value: String(C1.feed_first_after) }, { name: 'feed_every', label: 'Feed: then one ad every how many posts', type: 'number', value: String(C1.feed_every) }, { name: 'reel_first_after', label: 'Reels: first ad after how many reels', type: 'number', value: String(C1.reel_first_after) }, { name: 'reel_every', label: 'Reels: then one ad every how many reels', type: 'number', value: String(C1.reel_every) }, { name: 'banner_on', label: 'Banner ads', type: 'select', options: [['1', 'ON'], ['0', 'OFF']], value: C1.banner_on ? '1' : '0' }, { name: 'banner_every', label: 'Banner: one every how many posts', type: 'number', value: String(C1.banner_every) }, { name: 'impression_gap_min', label: 'Same ad to the same person again after (minutes)', type: 'number', value: String(C1.impression_gap_min) }, { name: 'allow_own', label: 'Advertisers can see their own ads (for testing)', type: 'select', options: [['0', 'No'], ['1', 'Yes']], value: C1.allow_own ? '1' : '0' }], 'Save', function (v) { hq('/ads/cfg', 'POST', { feed_first_after: Number(v.feed_first_after), feed_every: Number(v.feed_every), reel_first_after: Number(v.reel_first_after), reel_every: Number(v.reel_every), banner_on: v.banner_on === '1', banner_every: Number(v.banner_every), impression_gap_min: Number(v.impression_gap_min), allow_own: v.allow_own === '1' }).then(function () { toast('Saved'); closeSheet(); render(); }).catch(fail); }); }
    if (act === 'ad-video') { var C2 = window.__ads.cfg, flds = [{ name: 'video_audience', label: 'Which reels carry Video Ads', type: 'select', options: [['eligible', 'Boosted viral, monetized or verified (recommended)'], ['everyone', 'Every reel (even zero followers)'], ['followers', 'Reels from people with enough followers'], ['monetized', 'Only content monetization ON'], ['verified', 'Only verified users']], value: C2.video_audience }, { name: 'min_followers', label: 'Followers needed (used by the "followers" choice)', type: 'number', value: String(C2.min_followers) }, { name: 'min_video_s', label: 'Shortest video that can get an ad (seconds)', type: 'number', value: String(C2.min_video_s) }, { name: 'viewer_cap_per_hour', label: 'Most Video Ads one person sees per hour (0 = no limit)', type: 'number', value: String(C2.viewer_cap_per_hour) }], nm2 = { viral: 'Admin viral boost', monetized: 'Content monetization ON', verified: 'Verified users', followers: 'Many followers', normal: 'Everybody else (only if "Every reel")' };
      window.__ads.tiers.forEach(function (k) { flds.push({ name: 'r_' + k, label: nm2[k] + ': ads for videos of 30s or less, up to 1 min, up to 3 min, longer (4 numbers)', value: C2.rules[k].join(',') }); });
      return form('Video Ad rules', 'For each kind of creator, type how many ads a video gets by its length, for example 1,2,3,4 (0 = none, most 6).', flds, 'Save', function (v) { var rules = {}; window.__ads.tiers.forEach(function (k) { rules[k] = String(v['r_' + k]).split(',').map(function (x) { return Number(x.trim()); }); }); hq('/ads/cfg', 'POST', { video_audience: v.video_audience, min_followers: Number(v.min_followers), min_video_s: Number(v.min_video_s), viewer_cap_per_hour: Number(v.viewer_cap_per_hour), rules: rules }).then(function () { toast('Saved'); closeSheet(); render(); }).catch(fail); }); }
    if (act === 'ad-sheet') { var C3 = window.__ads.cfg; return form('Text of the "Ad" sheet', 'People see this when they tap the Ad label.', [{ name: 'sheet_title', label: 'Title', value: C3.sheet_title }, { name: 'sheet_body', type: 'textarea', label: 'Explanation', value: C3.sheet_body }, { name: 'sheet_button', label: 'Button text', value: C3.sheet_button }], 'Save', function (v) { hq('/ads/cfg', 'POST', v).then(function () { toast('Saved'); closeSheet(); render(); }).catch(fail); }); }
    if (act === 'ad-stats') { return hq('/ads/' + encodeURIComponent(id) + '/stats').then(function (r) { var w = r.who || {}; var ct = (r.byCountry || []).map(function (x) { return esc(x.country || 'Unknown') + ': <b>' + n(x.imp) + '</b> seen, ' + n(x.clk) + ' clicks'; }).join('<br>') || 'Nobody has seen it yet.'; var sf = (r.surf || []).map(function (x) { return esc(x.surface) + ': ' + n(x.n); }).join(' - ') || 'none'; form('Ad statistics', '<b>' + n(w.total) + '</b> impressions by <b>' + n(w.people) + '</b> people.<br>Seen by verified users: ' + n(w.verified) + ' - by monetized creators: ' + n(w.monetized) + '<br>Impressions inside monetized creators\' reels (payable): <b>' + n(w.payable) + '</b><br>Where: ' + sf + '<br><br><b>Countries (from the phone\'s IP address, or the profile country)</b><br>' + ct, [], 'Close', function () { closeSheet(); }); }).catch(fail); }
    if (act === 'ad-pause' || act === 'ad-resume' || act === 'ad-end') { var st = act === 'ad-pause' ? 'paused' : (act === 'ad-resume' ? 'active' : 'ended'); var go = function () { hq('/ads/' + encodeURIComponent(id) + '/status', 'POST', { status: st }).then(function () { toast('Saved'); closeSheet(); render(); }).catch(fail); }; return act === 'ad-end' ? confirmBox('End this ad?', 'It stops showing for good. Its statistics stay.', 'End ad', go, true) : go(); }
    if (act === 'fs-time') { return hq('/feed-settings').then(function (j) { return form('Hide watched posts for', 'Choose how long a post stays hidden after someone sees it.', [{ name: 'hide_minutes', label: 'Hide time', type: 'select', options: j.options.map(function (o) { return [String(o[0]), o[1]]; }), value: String(j.hide_minutes) }], 'Save', function (v) { hq('/feed-settings', 'POST', { hide_minutes: Number(v.hide_minutes) }).then(function () { toast('Saved'); closeSheet(); render(); }).catch(fail); }); }).catch(fail); }
    if (act === 'fs-ne') { return hq('/feed-settings').then(function (j) { return hq('/feed-settings', 'POST', { never_empty: !j.never_empty }); }).then(function () { toast('Saved'); render(); }).catch(fail); }
    if (act === 'cm-sw') { return hq('/chat-media').then(function (j) { var o = {}; o[id] = j.config[id] ? 0 : 1; return hq('/chat-media/config', 'POST', o); }).then(function () { toast('Saved'); render(); }).catch(fail); }
    if (act === 'cm-voice-limit') { return hq('/chat-media').then(function (j) { var c = j.config; return form('Voice record number limit', 'How many times the receiver can play one voice note before it disappears (0 = unlimited). Longest recording in seconds (5 to 300).', [{ name: 'voice_play_limit', label: 'Plays allowed (0 = unlimited)', value: String(c.voice_play_limit) }, { name: 'voice_max_seconds', label: 'Longest recording (seconds)', value: String(c.voice_max_seconds) }], 'Save', function (v) { hq('/chat-media/config', 'POST', { voice_play_limit: v.voice_play_limit, voice_max_seconds: v.voice_max_seconds }).then(function () { toast('Saved'); render(); }).catch(fail); }); }).catch(fail); }
    if (act === 'cm-daily') { return hq('/chat-media').then(function (j) { var c = j.config; return form('Daily limits per person', 'Use 0 for no limit. The count restarts every day at midnight (UTC).', [{ name: 'image_daily_max', label: 'Photos per day', value: String(c.image_daily_max) }, { name: 'video_daily_max', label: 'Videos per day', value: String(c.video_daily_max) }, { name: 'voice_daily_max', label: 'Voice notes per day', value: String(c.voice_daily_max) }, { name: 'daily_mb', label: 'Total MB per day', value: String(c.daily_mb) }], 'Save', function (v) { hq('/chat-media/config', 'POST', v).then(function () { toast('Saved'); render(); }).catch(fail); }); }).catch(fail); }
    if (act === 'cm-storage') { return hq('/chat-media').then(function (j) { var s = j.storage || {}; return form('Voice recorder storage setup', 'Backblaze B2 credentials. Leave the application key empty to keep the one already saved.', [{ name: 'endpoint', label: 'Endpoint URL (origin), e.g. https://s3.us-west-004.backblazeb2.com', value: s.endpoint || '' }, { name: 'key_id', label: 'Key ID', value: s.keyId || '' }, { name: 'app_key', label: 'Application key', type: 'password', value: '' }, { name: 'bucket', label: 'Bucket name', value: s.bucket || '' }, { name: 'active', label: 'Use this storage for chat files', type: 'select', value: s.active ? '1' : '0', options: [['1', 'ON'], ['0', 'OFF (use the normal storage)']] }], 'Save', function (v) { hq('/chat-media/storage', 'POST', v).then(function () { toast('Saved'); render(); }).catch(fail); }); }).catch(fail); }
    if (act === 'cm-storage-test') { toast('Testing...'); return hq('/chat-media/storage/test', 'POST', {}).then(function (r) { return form('Storage test', r.ok ? '<span class="tag g">Correct</span> ' + esc(r.message) : '<div class="bad">' + esc(r.message) + '</div>', [], 'OK', function () { closeSheet && closeSheet(); }); }).catch(fail); }
    if (act === 'cm-config') { return hq('/chat-media').then(function (j) { var c = j.config; return form('Auto-delete chat files', 'Files older than this many days are deleted automatically. Use 0 to keep them.', [{ name: 'image_days', label: 'Photos (days)', value: String(c.image_days) }, { name: 'video_days', label: 'Videos (days)', value: String(c.video_days) }, { name: 'voice_days', label: 'Voice notes (days)', value: String(c.voice_days) }], 'Save', function (v) { hq('/chat-media/config', 'POST', { image_days: v.image_days, video_days: v.video_days, voice_days: v.voice_days }).then(function () { toast('Saved'); render(); }).catch(fail); }); }).catch(fail); }
    if (act === 'apfilter') { S.apStatus = el.getAttribute('data-f'); return render(); }
    if (act === 'ap-approve') return confirmBox('Approve this appeal?', 'The block or suspension is removed and they can log in again.', 'Approve', function () { hq('/appeals/' + id + '/decision', 'POST', { action: 'approve' }).then(function () { toast('Approved. They can log in again'); render(); }).catch(fail); });
    if (act === 'ap-decline') return form('Decline this appeal', 'The restriction stays. They can appeal again tomorrow.', [{ name: 'note', label: 'Note for your records (optional)' }], 'Decline', function (v) { hq('/appeals/' + id + '/decision', 'POST', { action: 'decline', note: v.note }).then(function () { toast('Declined'); render(); }).catch(fail); }, true);
    if (act === 'ct-read') return hq('/contact-messages/' + id + '/read', 'POST', {}).then(function () { render(); }).catch(fail);
    if (act === 'ovtab') { S.ov = el.getAttribute('data-t'); return render(); }
    if (act === 'cr-status') { S.crStatus = el.getAttribute('data-s'); return render(); }
    if (act === 'cr-scope') { S.crScope = el.getAttribute('data-s'); return render(); }
    if (act === 'cr-mf') { S.crMf = el.getAttribute('data-f'); return render(); }
    if (act === 'cr-user-misses') { S.crUser = id || ''; S.crMf = 'all'; S.tab = 'cr_misses'; return shell(); }
    if (act === 'cr-search') { S.crq = document.getElementById('crq').value; return render(); }
    if (act === 'pick-user') { var pi = sheet.querySelector('[data-pick]'); if (pi) pi.value = el.getAttribute('data-u'); var pb = document.getElementById('pickres'); if (pb) pb.style.display = 'none'; return; }
    if (act === 'cr-trm') return confirmBox('Delete "' + el.getAttribute('data-name') + '" for good?', 'It disappears from every creator\'s screen right now and cannot come back. Finished history is kept.', 'Delete forever', function () { hq('/creator/templates/' + id + '/remove', 'POST', {}).then(function () { toast('Deleted'); closeSheet(); render(); }).catch(fail); }, true);
    if (act === 'cr-cadd') { if ((S.crBtns || []).length < 6) { collectContent(); S.crBtns.push({ label: '', url: '', bg: '#1877F2', fg: '#FFFFFF' }); drawContent(); } return; }
    if (act === 'cr-cdel') { collectContent(); S.crBtns.splice(Number(el.getAttribute('data-i')), 1); return drawContent(); }
    if (act === 'cr-csave2') { collectContent(); return hq('/creator/content', 'POST', S.crContent).then(function () { toast('Saved - creators see it now'); }).catch(fail); }
    if (act === 'cr-creset') { S.crContent = JSON.parse(JSON.stringify(S.crDefaults)); S.crBtns = S.crContent.buttons.slice(); return drawContent(); }
    if (act === 'cr-dup') return hq('/creator/templates/' + id + '/duplicate', 'POST', {}).then(function () { toast('Duplicated - edit the copy'); render(); }).catch(fail);
    if (act === 'cr-newtask') return taskForm();
    if (act === 'cr-edit') return taskForm(S.tpl && S.tpl[id]);
    if (act === 'cr-give') return giveForm(el.getAttribute('data-u'));
    if (act === 'cr-drop') return confirmBox('Drop this task to every creator now?', 'Each creator gets it in their list and a notification right away.', 'Drop now', function () { hq('/creator/templates/' + id + '/drop', 'POST', {}).then(function (r) { toast('Delivered to ' + r.delivered + ' creator(s)'); closeSheet(); }).catch(fail); });
    if (act === 'cr-tdel') return hq('/creator/templates/' + id + '/delete', 'POST', {}).then(function () { toast('Turned off'); render(); }).catch(fail);
    if (act === 'cr-ton') { var t0 = S.tpl && S.tpl[id]; if (!t0) return; return hq('/creator/templates', 'POST', { id: id, kind: t0.kind, title: t0.title, description: t0.description, metric: t0.metric, target: t0.target, reward: t0.reward, route: t0.route, weight: t0.weight, once: t0.once, active: true }).then(function () { toast('Turned on'); render(); }).catch(fail); }
    if (act === 'cr-app') { var dec = el.getAttribute('data-d'); return form(dec === 'approve' ? 'Approve this creator?' : 'Reject this application?', dec === 'approve' ? 'Monetization is switched on and they get a notification.' : 'They get a notification with your reason and can apply again.', [{ name: 'note', label: dec === 'approve' ? 'Note (optional)' : 'Reason shown to the user', type: 'textarea' }], dec === 'approve' ? 'Approve' : 'Reject', function (v) { hq('/creator/applications/' + id + '/decision', 'POST', { decision: dec, note: v.note }).then(function () { toast('Done'); closeSheet(); render(); }).catch(fail); }, dec !== 'approve'); }
    if (act === 'cr-miss') return hq('/creator/misses/' + id, 'POST', { decision: el.getAttribute('data-d') }).then(function (r) { toast(r.decision === 'excused' ? 'Excused - does not count against them' : 'Declined - still counts'); render(); }).catch(fail);
    if (act === 'cr-bxfind') { return form('Change one person\'s BX', 'Type their username.', [{ name: 'q', label: 'Username', value: '' }], 'Find', function (v) { hq('/creator/bx-find?q=' + encodeURIComponent(v.q)).then(function (r) { form('@' + r.user.username + ' (' + r.user.name + ')', 'Now has <b>' + n(r.wallet.balance) + '</b> BX. Use a negative number to take BX away (for example -500), or a positive number to give BX.', [{ name: 'amount', label: 'Amount (negative = take away)', type: 'number' }, { name: 'reason', label: 'Reason' }], 'Apply', function (w) { hq('/creator/bx', 'POST', { userId: r.user.id, amount: Number(w.amount), reason: w.reason }).then(function (x) { toast('Balance now ' + n(x.wallet.balance)); closeSheet(); render(); }).catch(fail); }); }).catch(fail); }); }
    if (act === 'cr-bxall') { return form('Change everyone\'s BX', 'Choose how. Nothing changes until you confirm the preview.', [{ name: 'mode', label: 'How', type: 'select', options: [['amount', 'REDUCE: take a fixed amount from everyone'], ['percent', 'REDUCE: take a percent from everyone'], ['zero', 'REDUCE: set everyone to 0'], ['give', 'INCREASE: give a fixed amount to everyone'], ['givepercent', 'INCREASE: add a percent to everyone who has BX']], value: 'amount' }, { name: 'value', label: 'Amount, or percent (ignored for "Set to 0")', type: 'number', value: '100' }, { name: 'reason', label: 'Reason' }], 'Preview', function (v) { var body = { mode: v.mode, value: Number(v.value), reason: v.reason, dry: true }; hq('/creator/bx-bulk', 'POST', body).then(function (r) { if (!r.users) { toast('Nobody to change'); closeSheet(); return; } var up = v.mode === 'give' || v.mode === 'givepercent'; confirmBox((up ? 'Give BX to ' : 'Reduce BX for ') + r.users + ' people?', 'This ' + (up ? 'adds ' : 'takes away ') + n(r.total) + ' BX in total. It cannot be undone automatically.', up ? 'Give BX' : 'Reduce BX', function () { body.dry = false; hq('/creator/bx-bulk', 'POST', body).then(function (x) { toast('Done for ' + x.users + ' people'); render(); }).catch(fail); }, true); }).catch(fail); }); }
    if (act === 'cr-bx') { var uu = el.getAttribute('data-u'); return form('Adjust BX for @' + uu, 'Use a negative number to remove BX.', [{ name: 'amount', label: 'Amount', type: 'number' }, { name: 'reason', label: 'Reason' }], 'Apply', function (v) { hq('/creator/bx', 'POST', { userId: id, amount: Number(v.amount), reason: v.reason }).then(function (r) { toast('Balance now ' + n(r.wallet.balance)); closeSheet(); render(); }).catch(fail); }); }
    if (act === 'cr-cadd1') { var cs = document.getElementById('ccsel'); if (!cs || !cs.value) { toast('Choose a country first'); return; } S.crc[cs.value] = 1; drawCountries(); return saveCountries('Added'); }
    if (act === 'cr-crem') { ev.preventDefault(); delete S.crc[el.getAttribute('data-c')]; drawCountries(); return saveCountries('Removed'); }
    if (act === 'cr-call' || act === 'cr-cnone') { var q = (document.getElementById('ccq') || { value: '' }).value.toLowerCase(); S.crAll.forEach(function (c) { if (!q || c.toLowerCase().indexOf(q) >= 0) { if (act === 'cr-call') S.crc[c] = 1; else delete S.crc[c]; } }); drawCountries(); return saveCountries(); }
    if (act === 'cr-csave') return hq('/creator/countries', 'POST', { countries: Object.keys(S.crc).filter(function (k) { return S.crc[k]; }) }).then(function (r) { toast(r.eligible.length + ' countries saved'); }).catch(fail);
    if (act === 'cr-cfgsave') { var body = {}; document.querySelectorAll('[data-cfg]').forEach(function (i) { body[i.getAttribute('data-cfg')] = Number(i.value); }); return hq('/creator/config', 'POST', body).then(function () { toast('Rules saved'); }).catch(fail); }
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
    if (act === 'banner') return hq('/banner', 'POST', { text: document.getElementById('bn').value, duration: document.getElementById('bd').value }).then(function () { toast('Banner is live'); render(); }).catch(fail);
    if (act === 'banner-off') return hq('/banner', 'POST', { text: '' }).then(function () { toast('Banner removed'); render(); }).catch(fail);
    if (act === 'sus-act') return hq('/suspicious/' + id + '/action', 'POST', { action: el.getAttribute('data-a') }).then(function (r) { toast(r.note || 'Done'); render(); }).catch(fail);
    if (act === 'sus-scan') return hq('/suspicious/scan', 'POST', {}).then(function () { toast('Scan finished'); render(); }).catch(fail);
    if (act === 'c-del') return hq('/comments/' + id + '/delete', 'POST', {}).then(function () { toast('Comment deleted'); render(); }).catch(fail);
    if (act === 'csearch') { S.cq = document.getElementById('cq').value; return render(); }
    if (act === 'cred-env') return credEnv(el.getAttribute('data-c'));
    if (act === 'cred-test') return ctl('/credentials/' + id + '/test', 'POST', {}).then(function (r) { var ok = !!(r.ok || (r.result && r.result.ok)); var msg = (r.result && r.result.message) || r.message || ''; openSheet('<h3>' + (ok ? 'Works' : 'Failed') + '</h3><div class="sub" style="white-space:pre-wrap">' + esc(msg) + '</div><div class="acts"><button class="btn p" data-act="close">OK</button></div>'); render(); }).catch(fail);
    if (act === 'cred-show') return credShow(id);
    if (act === 'kv-toggle') return kvToggle(el);
    if (act === 'kv-copy') return kvCopy(el);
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
    if (act === 'minver0') return hq('/min-version', 'POST', { version: 0 }).then(function () { toast('Force update is off'); render(); }).catch(fail);
    if (act === 'minver') return hq('/min-version', 'POST', { version: Number(document.getElementById('mv').value) }).then(function () { toast('Saved - older apps must update'); render(); }).catch(fail);
    if (act === 'globallogout') return form('Log out everyone', 'Type LOGOUT EVERYONE to confirm.', [{ name: 'confirm', label: 'Confirmation' }], 'Log everyone out', function (v) { hq('/global-logout', 'POST', { confirm: v.confirm }).then(function () { toast('Everyone logged out'); closeSheet(); render(); }).catch(fail); }, true);
  });
  document.addEventListener('change', function (ev) {
    if (ev.target.getAttribute && ev.target.getAttribute('data-c') && S.crc) { if (ev.target.checked) S.crc[ev.target.getAttribute('data-c')] = 1; else delete S.crc[ev.target.getAttribute('data-c')]; var el2 = document.getElementById('ccn'); if (el2) el2.textContent = Object.keys(S.crc).length + ' country(ies) selected'; }
    if (ev.target.id === 'ba') { var c = document.getElementById('bc'); if (c) c.style.display = ev.target.value === 'country' ? 'block' : 'none'; }
  });
  var pickT = null;
  document.addEventListener('input', function (ev) {
    if (ev.target.id === 'ccq') drawCountries();
    if (ev.target.getAttribute && ev.target.getAttribute('data-pick')) {
      var q = ev.target.value.trim(), box = document.getElementById('pickres'); clearTimeout(pickT);
      if (q.length < 2) { box.style.display = 'none'; return; }
      pickT = setTimeout(function () {
        hq('/users?q=' + encodeURIComponent(q) + '&filter=all&page=0').then(function (j) {
          box.style.display = 'block';
          box.innerHTML = (j.users || []).slice(0, 8).map(function (u) { return '<div class="row" style="margin:3px;padding:8px;cursor:pointer" data-act="pick-user" data-u="' + esc(u.username) + '"><b>' + esc(nm(u)) + '</b> <span class="sub">@' + esc(u.username) + ' · ' + esc(u.email || '') + '</span></div>'; }).join('') || '<div class="sub" style="padding:8px">No match</div>';
        }).catch(function () { });
      }, 250);
    }
  });
  document.addEventListener('keydown', function (ev) {
    if (ev.target.id === 'crq' && ev.key === 'Enter') { S.crq = ev.target.value; render(); }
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
