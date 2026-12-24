/* Website control page. window.__wbRender(root, ctx) */
(function () {
  var C = null, D = null, root = null;
  function esc(s) { return C.esc(s); }
  function sw(k, label, hint) { return '<label style="display:block;margin:10px 0"><input type="checkbox" id="wb-' + k + '"' + (D.settings[k] === '1' ? ' checked' : '') + '> <b>' + label + '</b>' + (hint ? '<div class="sub" style="margin-left:22px">' + hint + '</div>' : '') + '</label>'; }
  function fld(k, label, hint, ph) { return '<div class="lab">' + label + '</div><input id="wb-' + k + '" value="' + esc(D.settings[k]) + '" placeholder="' + esc(ph || '') + '">' + (hint ? '<div class="sub">' + hint + '</div>' : ''); }
  function area(k, label, hint) { return '<div class="lab">' + label + '</div><textarea id="wb-' + k + '" rows="3" style="width:100%">' + esc(D.settings[k]) + '</textarea>' + (hint ? '<div class="sub">' + hint + '</div>' : ''); }
  function paint() {
    var on = D.settings.site_on === '1';
    var h = '<div class="box" style="margin-bottom:14px"><b>Website status</b> ' + (on ? '<span class="tag g">ON</span>' : '<span class="tag r">OFF</span>') +
      '<div class="sub">Address: https://connecto.henryglobaltech.name.ng</div>' +
      sw('site_on', 'Website is ON', 'Switch off to hide the website. Visitors then see the message below and a button to the Security Hub only.') +
      area('preview_message', 'Message shown when the website is off', 'Short and clear. For example: The website is currently unavailable.') + '</div>';
    h += '<div class="box" style="margin-bottom:14px"><b>App download</b><div class="sub">Paste your store or APK link. Every Get the Android app and Download button on the website uses it straight away. Leave empty to show the launch list form.</div>' +
      fld('download_url', 'Download link', 'Must start with https://', 'https://...') + '</div>';
    h += '<div class="box" style="margin-bottom:14px"><b>Contact</b>' +
      fld('support_email', 'Support email shown on the website', 'Empty hides the email line.', 'support@yourdomain') +
      fld('contact_inbox', 'Send a copy of every website message to', 'Contact form, launch list, reports and ad enquiries. They also stay in the Contact messages page.', 'you@gmail.com') + '</div>';
    h += '<div class="box" style="margin-bottom:14px"><b>What visitors can do</b>' +
      sw('signup_on', 'Sign up on the website', 'Off: the Sign up page says sign up is paused.') +
      sw('hub_on', 'Security Hub login', 'Off: nobody can log in to the website Security Hub.') +
      sw('delete_on', 'Delete account on the website', 'Off: people must delete in the app.') +
      sw('email_code_login', 'Ask for an emailed code at Security Hub login', 'Used when the person has no authenticator app. Strongly recommended.') +
      fld('idle_minutes', 'Security Hub session ends after this many minutes without activity', 'Website only. The phone app is not affected. From 1 to 60.') + '</div>';
    h += '<div class="box" style="margin-bottom:14px"><b>Open in the app</b>' + fld('app_package', 'Android package name', 'Used by Open in the app after sign up.') + '</div>';
    h += '<div class="box" style="margin-bottom:14px"><b>Notices</b>' +
      sw('launch_on', 'Show the launch notice', 'The green Launching... label and the launch band on the home page.') + fld('launch_text', 'Launch notice text', '', 'Launching January 2027') +
      sw('banner_on', 'Show a banner at the top of every page') + area('banner_text', 'Banner text') + '</div>';
    h += '<div class="acts"><button class="btn p" data-wb="save">Save</button></div>';
    root.innerHTML = h;
  }
  function load() { root.innerHTML = '<div class="mut">Loading...</div>'; C.hq('/web').then(function (j) { D = j; paint(); }).catch(C.fail); }
  function val(k) { var e = document.getElementById('wb-' + k); return e ? (e.type === 'checkbox' ? e.checked : e.value) : ''; }
  function save() {
    var b = {}; Object.keys(D.settings).forEach(function (k) { b[k] = val(k); });
    C.hq('/web/save', 'POST', b).then(function () { C.toast('Saved. The website updates within a few seconds.'); load(); }).catch(C.fail);
  }
  window.__wbRender = function (r, ctx) {
    root = r; C = ctx;
    if (!r.__wbBound) { r.__wbBound = true; r.addEventListener('click', function (e) { var t = e.target.closest('[data-wb]'); if (t && t.getAttribute('data-wb') === 'save') save(); }); }
    load();
  };
})();

