/* Hashtags and Look Up dashboard pages. window.__soRender(root, ctx, page) */
(function () {
  var C = null, D = null, root = null, page = 'hashtags';
  var COUNTRIES = ['Nigeria', 'Ghana', 'Kenya', 'South Africa', 'Cameroon', 'Benin', 'Togo', 'Senegal', 'Ivory Coast', 'Tanzania', 'Uganda', 'Rwanda', 'Ethiopia', 'Egypt', 'Morocco', 'Algeria', 'Zambia', 'Zimbabwe', 'Angola', 'Namibia', 'Botswana', 'Sierra Leone', 'Liberia', 'Gambia', 'Niger', 'Mali', 'Chad', 'United Kingdom', 'United States', 'Canada', 'Ireland', 'France', 'Germany', 'Italy', 'Spain', 'Portugal', 'Netherlands', 'Belgium', 'Sweden', 'Norway', 'Denmark', 'Poland', 'Turkey', 'Russia', 'Ukraine', 'United Arab Emirates', 'Saudi Arabia', 'Qatar', 'Israel', 'India', 'Pakistan', 'Bangladesh', 'Sri Lanka', 'China', 'Japan', 'South Korea', 'Indonesia', 'Malaysia', 'Philippines', 'Singapore', 'Thailand', 'Vietnam', 'Australia', 'New Zealand', 'Brazil', 'Argentina', 'Mexico', 'Colombia', 'Chile', 'Peru', 'Jamaica', 'Trinidad and Tobago'];
  function esc(s) { return C.esc(s); }
  function n(v) { return Number(v || 0).toLocaleString(); }

  function load() {
    root.innerHTML = '<div class="mut">Loading...</div>';
    if (page === 'hashtags') C.hq('/social').then(function (j) { D = j; paintTags(); }).catch(C.fail);
    else Promise.all([C.hq('/lookups?status=new'), C.hq('/lookups?status=done')]).then(function (r) { D = { open: r[0].items || [], done: r[1].items || [] }; paintLook(); }).catch(C.fail);
  }
  function fld(k, label, hint) { return '<div class="lab">' + label + '</div><input id="so-' + k + '" value="' + esc(D.settings[k]) + '">' + (hint ? '<div class="sub">' + hint + '</div>' : ''); }

  function ruleText(r) {
    var w = [];
    if (r.boost_pct > 0) w.push('boost chance ' + r.boost_pct + '% (level ' + r.boost_stage + ', ' + r.boost_hours + ' h)');
    if (r.verified_only) w.push('verified only');
    if (r.creators_only) w.push('creators only');
    if (r.countries) w.push('countries: ' + esc(r.countries));
    if (r.min_followers || r.max_followers) w.push('followers ' + n(r.min_followers) + ' to ' + (r.max_followers ? n(r.max_followers) : 'no limit'));
    return w.length ? w.join('<br>') : 'Open to everyone, no boost';
  }
  function paintTags() {
    var h = '<div class="box" style="margin-bottom:14px"><b>Hashtag slot</b><div class="sub">Create a hashtag and decide what it does and who may use it. A person who is not allowed sees "not eligible for your account" when they use it.</div><div class="acts" style="margin-top:10px"><button class="btn p" data-so="new">Create new #tag</button></div></div>';
    if (!D.rules.length) h += '<div class="mut" style="margin-bottom:14px">No hashtag rules yet.</div>';
    D.rules.forEach(function (r) {
      h += '<div class="box" style="margin-bottom:10px"><b>#' + esc(r.tag) + '</b> ' + (r.active ? '' : '<span class="tag r">off</span>') + ' <span class="sub">used ' + n(r.uses) + ' times</span><div class="sub" style="margin-top:6px">' + ruleText(r) + '</div><div class="acts" style="margin-top:8px"><button class="btn s" data-so="edit" data-t="' + esc(r.tag) + '">Edit</button><button class="btn d s" data-so="del" data-t="' + esc(r.tag) + '">Delete</button></div></div>';
    });
    h += '<div class="box" style="margin-bottom:14px"><b>Post rules</b>';
    h += fld('spam_limit', 'More than this many # and @ in one post counts as spam');
    h += fld('spam_factor', 'Reach left for spam posts (percent)', 'For example 80 means a post meant to reach 100% reaches 80%.');
    h += fld('spam_heavy_at', 'This many # and @ or more is heavy spam');
    h += fld('spam_factor_heavy', 'Reach left for heavy spam (percent)');
    h += fld('max_tags', 'Most people one post can tag (Tag / collaborate)');
    h += fld('highlight_per_day', '@highlight notifications one person can send per day');
    h += '<label style="display:block;margin:10px 0"><input type="checkbox" id="so-highlight_on"' + (D.settings.highlight_on === '1' ? ' checked' : '') + '> @highlight is ON</label>';
    h += '<div class="acts" style="margin-top:10px"><button class="btn p" data-so="save">Save</button></div></div>';
    root.innerHTML = h;
  }
  function ruleForm(r) {
    r = r || { tag: '', boost_pct: 0, boost_stage: 2, boost_hours: 24, verified_only: 0, creators_only: 0, countries: '', min_followers: 0, max_followers: 0, active: 1 };
    var yn = [['0', 'No'], ['1', 'Yes']];
    C.form(r.tag ? 'Edit #' + r.tag : 'Create new #tag', 'Boost chance 5 means 5 posts out of every 100 with this tag are boosted. Leave countries empty for everyone.', [
      { name: 'tag', label: 'Hashtag name (without #)', value: r.tag },
      { name: 'boost_pct', label: 'Boost chance (0 to 100 percent of posts)', type: 'number', value: String(r.boost_pct) },
      { name: 'boost_stage', label: 'Boost level', type: 'select', options: [['1', '1 - small'], ['2', '2'], ['3', '3'], ['4', '4 - viral'], ['5', '5'], ['6', '6 - biggest']], value: String(r.boost_stage) },
      { name: 'boost_hours', label: 'How many hours the boost lasts', type: 'number', value: String(r.boost_hours) },
      { name: 'verified_only', label: 'Verified users only?', type: 'select', options: yn, value: String(r.verified_only) },
      { name: 'creators_only', label: 'Creators only (Stars or Ad Revenue on)?', type: 'select', options: yn, value: String(r.creators_only) },
      { name: 'pick', label: 'Add a country', type: 'select', options: [['', 'Pick a country to add']].concat(COUNTRIES.map(function (c) { return [c, c]; })), value: '' },
      { name: 'countries', label: 'Countries allowed (separate with commas, empty = everyone)', value: r.countries },
      { name: 'min_followers', label: 'Fewest followers needed', type: 'number', value: String(r.min_followers) },
      { name: 'max_followers', label: 'Most followers allowed (0 = no limit)', type: 'number', value: String(r.max_followers) },
      { name: 'active', label: 'Rule is on?', type: 'select', options: yn, value: String(r.active === undefined ? 1 : r.active) }
    ], 'Save', function (v) {
      var list = String(v.countries || '').split(',').map(function (x) { return x.trim(); }).filter(Boolean);
      if (v.pick && list.indexOf(v.pick) < 0) list.push(v.pick);
      v.countries = list.join(', '); delete v.pick;
      C.hq('/hashtags', 'POST', v).then(function () { C.closeSheet(); C.toast('Saved'); load(); }).catch(C.fail);
    });
  }

  function lookRow(x, open) {
    return '<div class="box" style="margin-bottom:10px"><b>@' + esc(x.username || '') + '</b> <span class="tag b">' + esc(x.kind) + '</span> <span class="sub">' + esc(x.created_at || '') + '</span><div style="margin:8px 0;white-space:pre-wrap">' + esc(x.text) + '</div><div class="sub">Post id: ' + esc(x.post_id) + '</div><div class="acts" style="margin-top:8px">' + (open ? '<button class="btn p s" data-so="done" data-id="' + esc(x.id) + '">Looked into it</button>' : '<button class="btn s" data-so="reopen" data-id="' + esc(x.id) + '">Put back</button>') + '<button class="btn d s" data-so="ldel" data-id="' + esc(x.id) + '">Delete</button></div></div>';
  }
  function paintLook() {
    var h = '<div class="box" style="margin-bottom:14px"><b>Look Up</b><div class="sub">Every post or comment where someone typed @Look_Up@Connecto lands here.</div></div>';
    h += '<h2>To look into (' + D.open.length + ')</h2>' + (D.open.length ? D.open.map(function (x) { return lookRow(x, true); }).join('') : '<div class="mut">Nothing waiting.</div>');
    h += '<h2>Done (' + D.done.length + ')</h2>' + D.done.map(function (x) { return lookRow(x, false); }).join('');
    root.innerHTML = h;
  }
  function val(id) { var e = document.getElementById(id); return e ? e.value : ''; }
  function onClick(e) {
    var b = e.target.closest ? e.target.closest('[data-so]') : null; if (!b) return;
    var a = b.getAttribute('data-so'), t = b.getAttribute('data-t'), id = b.getAttribute('data-id');
    if (a === 'new') ruleForm(null);
    else if (a === 'edit') ruleForm(D.rules.filter(function (r) { return r.tag === t; })[0]);
    else if (a === 'del') C.confirmBox('Delete #' + t + '?', 'Posts keep the tag but the rules stop.', 'Delete', function () { C.hq('/hashtags/delete', 'POST', { tag: t }).then(function () { C.toast('Deleted'); load(); }).catch(C.fail); }, true);
    else if (a === 'save') {
      var body = { highlight_on: document.getElementById('so-highlight_on').checked ? '1' : '0' };
      ['spam_limit', 'spam_factor', 'spam_heavy_at', 'spam_factor_heavy', 'max_tags', 'highlight_per_day'].forEach(function (k) { body[k] = val('so-' + k); });
      C.hq('/social/settings', 'POST', body).then(function () { C.toast('Saved'); load(); }).catch(C.fail);
    } else if (a === 'done' || a === 'reopen') C.hq('/lookups/' + id + '/' + (a === 'done' ? 'done' : 'reopen'), 'POST', {}).then(function () { load(); }).catch(C.fail);
    else if (a === 'ldel') C.confirmBox('Delete this?', '', 'Delete', function () { C.hq('/lookups/' + id + '/delete', 'POST', {}).then(function () { load(); }).catch(C.fail); }, true);
  }
  window.__soRender = function (r, ctx, which) {
    C = ctx; root = r; page = which || 'hashtags';
    if (root.__soBound !== true) { root.__soBound = true; root.addEventListener('click', onClick); }
    load();
  };
})();
