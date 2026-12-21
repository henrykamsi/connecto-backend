/* Update Hub dashboard page. Loaded by the dashboard; call window.__uhRender(root, ctx). */
(function () {
  var C = null, D = null, root = null, up = null;
  var COLORS = [['#1877F2', 'Blue'], ['#31A24C', 'Green'], ['#E41E3F', 'Red'], ['#F5A623', 'Orange'], ['#7B2FF7', 'Purple'], ['#E4405F', 'Pink'], ['#1A1A1A', 'Black']];
  var STYLES = [['bold', 'Bold'], ['italic', 'Italic'], ['bolditalic', 'Bold and italic'], ['normal', 'Normal']];
  var draft = null;

  function esc(s) { return C.esc(s); }
  function css(st) { return (st === 'bold' || st === 'bolditalic' ? 'font-weight:800;' : 'font-weight:400;') + (st === 'italic' || st === 'bolditalic' ? 'font-style:italic;' : ''); }
  function mb(n) { return n ? (n / 1048576).toFixed(1) + ' MB' : ''; }
  function newDraft() {
    return { key: '', size: 0, sha256: '', versionCode: '', versionName: '', title: D.defaults.title, body: D.defaults.body, buttonText: D.defaults.buttonText, buttonColor: D.defaults.buttonColor, buttonStyle: 'bold', fileName: '' };
  }

  function load() {
    root.innerHTML = '<div class="mut">Loading...</div>';
    C.hq('/update').then(function (j) { D = j; if (!draft) draft = newDraft(); paint(); }).catch(C.fail);
  }

  function colorBtns(sel) {
    return COLORS.map(function (c) { return '<button type="button" data-uh="color" data-v="' + c[0] + '" title="' + c[1] + '" style="width:30px;height:30px;border-radius:50%;margin:3px;cursor:pointer;background:' + c[0] + ';border:3px solid ' + (sel.toUpperCase() === c[0] ? '#fff' : 'transparent') + ';outline:' + (sel.toUpperCase() === c[0] ? '2px solid ' + c[0] : 'none') + '"></button>'; }).join('');
  }
  function styleBtns(sel) {
    return STYLES.map(function (x) { return '<button type="button" class="btn s' + (sel === x[0] ? ' p' : '') + '" data-uh="style" data-v="' + x[0] + '" style="margin:2px;' + css(x[0]) + '">' + x[1] + '</button>'; }).join('');
  }
  function preview(d) {
    return '<div style="background:#0003;border-radius:14px;padding:16px;text-align:center"><div style="font-size:17px;font-weight:700">' + esc(d.title) + '</div><div style="margin:8px 0 14px;opacity:.8;font-size:14px">' + esc(d.body) + '</div><span style="display:inline-block;padding:10px 34px;border-radius:24px;color:#fff;background:' + esc(d.buttonColor) + ';' + css(d.buttonStyle) + '">' + esc(d.buttonText) + '</span></div>';
  }

  function paint() {
    var L = D.latest, h = '';
    h += '<div class="box" style="margin-bottom:14px"><b>Live version</b><div style="margin-top:6px">' + (L ? 'Version <b>' + esc(L.versionName) + '</b> (number ' + L.versionCode + ') ' + mb(L.size) : '<span class="mut">Nothing published yet.</span>') + '</div>' +
      (D.versions.length ? '<div class="sub" style="margin-top:8px">People using the app (last 7 days): ' + D.versions.map(function (v) { return 'v' + v.versionCode + ': <b>' + v.sessions + '</b>'; }).join(' &nbsp; ') + '</div>' : '<div class="sub" style="margin-top:8px">No version numbers received yet. They appear after people open an app that has the Update Hub.</div>') + '</div>';

    h += '<div class="box" style="margin-bottom:14px"><b>Automatic upload from GitHub (optional)</b><div class="sub">Copy this key once and add it in GitHub: your connecto-app repo, Settings, Secrets and variables, Actions, New repository secret. Name: <b>UPDATEHUB_CI_KEY</b>. After that, every green build appears below as ready to publish.</div><input readonly id="uh-ci" value="' + esc(D.ciKey) + '" style="margin-top:8px"><div class="acts" style="margin-top:8px"><button class="btn s" data-uh="copyci">Copy key</button></div></div>';
    h += '<div class="box" style="margin-bottom:14px"><b>1. Publish a new version</b>';
    if (!D.storage) h += '<div class="bad" style="margin:6px 0">File storage (B2) is not set up, uploads will fail.</div>';
    h += '<div class="lab">APK file</div><input type="file" id="uh-file" accept=".apk,application/vnd.android.package-archive">';
    h += '<div id="uh-prog" class="sub" style="margin-top:6px">' + (draft.key ? 'Uploaded: ' + esc(draft.fileName) + ' (' + mb(draft.size) + ')' : '') + '</div>';
    h += '<div class="lab">Version number (whole number, must rise every time)</div><input id="uh-vc" inputmode="numeric" value="' + esc(draft.versionCode) + '">';
    h += '<div class="lab">Version name (what people see, like 1.0.47)</div><input id="uh-vn" value="' + esc(draft.versionName) + '">';
    h += '<div class="lab">Title</div><input id="uh-title" value="' + esc(draft.title) + '">';
    h += '<div class="lab">Message</div><textarea id="uh-body" rows="3">' + esc(draft.body) + '</textarea>';
    h += '<div class="lab">Button text</div><input id="uh-bt" value="' + esc(draft.buttonText) + '">';
    h += '<div class="lab">Button colour</div><div>' + colorBtns(draft.buttonColor) + '</div>';
    h += '<div class="lab">Button text style</div><div>' + styleBtns(draft.buttonStyle) + '</div>';
    h += '<div class="lab">How it looks in the app</div><div id="uh-prev">' + preview(draft) + '</div>';
    h += '<div class="acts" style="margin-top:12px"><button class="btn p" data-uh="publish">Publish this version</button><button class="btn" data-uh="publishtest">Publish test (no file)</button></div><div class="sub">Test publish shows the update box and lets you try locks without uploading anything. The Update button will not download.</div></div>';

    h += '<div class="box" style="margin-bottom:14px"><b>2. Restrictions (lock parts of the app for old versions)</b><div class="sub">Pick the parts, type the lowest version that may still use them. Older versions see your message with the Update button.</div>';
    h += '<div class="chk" style="margin-top:8px">' + D.features.map(function (f) {
      var lk = D.locks.filter(function (l) { return l.feature === f.key; })[0];
      return '<label style="display:block;margin:5px 0"><input type="checkbox" class="uh-f" value="' + esc(f.key) + '"> ' + esc(f.label) + (lk ? ' <span class="bad" style="font-size:12px">locked below ' + lk.minVersion + '</span>' : '') + '</label>';
    }).join('') + '</div>';
    var live = D.releases.filter(function (r) { return r.status !== 'draft'; });
    h += '<div class="lab">Block every version older than</div><select id="uh-min">' + (live.length ? live.map(function (r) { return '<option value="' + r.versionCode + '"' + (L && r.versionCode === L.versionCode ? ' selected' : '') + '>' + esc(r.versionName) + ' (number ' + r.versionCode + ')' + (L && r.versionCode === L.versionCode ? ' - newest' : '') + '</option>'; }).join('') : '<option value="">Publish a version first</option>') + '</select>';
    h += '<div id="uh-blk" class="sub" style="margin-top:6px"></div>';
    h += '<div class="lab">Message shown to old versions</div><textarea id="uh-lm" rows="2">' + esc(D.defaults.lockMessage) + '</textarea>';
    h += '<div class="acts" style="margin-top:12px"><button class="btn p" data-uh="lock">Lock selected</button><button class="btn" data-uh="unlock">Unlock selected</button><button class="btn d" data-uh="unlockall">Remove all locks</button></div></div>';

    h += '<div class="box"><b>Past versions</b>';
    if (!D.releases.length) h += '<div class="mut" style="margin-top:6px">None yet.</div>';
    D.releases.forEach(function (r) {
      h += '<div style="display:flex;justify-content:space-between;align-items:center;gap:8px;padding:8px 0;border-top:1px solid #ffffff14"><div><b>' + esc(r.versionName) + '</b> ' + (r.status === 'draft' ? '<span class="bad">ready to publish</span> ' : '') + '<span class="mut">(number ' + r.versionCode + ', ' + mb(r.size) + ', ' + esc(String(r.createdAt || '').slice(0, 10)) + ')</span></div><div>' + (r.status === 'draft' ? '<button class="btn s p" data-uh="golive" data-id="' + esc(r.id) + '">Publish</button> ' : '') + (r.apk === false ? '' : '') + '<button class="btn s" data-uh="edit" data-id="' + esc(r.id) + '">Edit text</button> <button class="btn s d" data-uh="remove" data-id="' + esc(r.id) + '">Remove</button></div></div>';
    });
    h += '</div>';
    root.innerHTML = h;
    blockedLine();
  }

  function readDraft() {
    var g = function (id) { var e = document.getElementById(id); return e ? e.value : null; };
    if (g('uh-vc') !== null) { draft.versionCode = g('uh-vc'); draft.versionName = g('uh-vn'); draft.title = g('uh-title'); draft.body = g('uh-body'); draft.buttonText = g('uh-bt'); }
  }
  function blockedLine() {
    var e = document.getElementById('uh-min'), t = document.getElementById('uh-blk'); if (!e || !t) return;
    var mv = parseInt(e.value, 10) || 0;
    var hit = D.versions.filter(function (v) { return v.versionCode < mv; });
    var n = hit.reduce(function (a, v) { return a + v.sessions; }, 0);
    t.innerHTML = mv ? 'Blocked: versions below ' + mv + (hit.length ? ' - now in use: ' + hit.map(function (v) { return 'v' + v.versionCode + ' (' + v.sessions + ')'; }).join(', ') + ' = ' + n + ' sign-ins' : ' (nobody seen using them in the last 7 days; old apps with no Update Hub count as the oldest)') : '';
  }
  function livePrev() { readDraft(); var p = document.getElementById('uh-prev'); if (p) p.innerHTML = preview(draft); }

  function doUpload(file) {
    var prog = document.getElementById('uh-prog');
    if (up) { up.abort(); }
    var x = new XMLHttpRequest(); up = x;
    x.open('POST', C.base + '/update/upload?name=' + encodeURIComponent(file.name));
    x.setRequestHeader('Authorization', 'Bearer ' + C.token());
    x.setRequestHeader('Content-Type', 'application/octet-stream');
    x.upload.onprogress = function (e) { if (e.lengthComputable && prog) prog.textContent = 'Uploading ' + Math.round(e.loaded * 100 / e.total) + '%  (' + mb(e.loaded) + ' of ' + mb(e.total) + ')'; };
    x.onload = function () {
      up = null; var j = {}; try { j = JSON.parse(x.responseText); } catch (_) { }
      if (x.status !== 200 || j.success === false) { if (prog) prog.textContent = 'Upload failed: ' + (j.error || 'error ' + x.status); return; }
      readDraft();
      draft.key = j.key; draft.size = j.size; draft.sha256 = j.sha256; draft.fileName = file.name;
      if (j.versionCode) draft.versionCode = String(j.versionCode);
      if (j.versionName) draft.versionName = j.versionName;
      paint();
      C.toast(j.versionCode ? 'Uploaded. Version read from the APK: ' + j.versionCode : 'Uploaded. Type the version number.');
    };
    x.onerror = function () { up = null; if (prog) prog.textContent = 'Upload failed: no connection.'; };
    if (prog) prog.textContent = 'Uploading 0%';
    x.send(file);
  }

  function checked() { return [].slice.call(root.querySelectorAll('.uh-f:checked')).map(function (e) { return e.value; }); }

  function onClick(e) {
    var t = e.target.closest ? e.target.closest('[data-uh]') : null; if (!t || !root.contains(t)) return;
    var a = t.getAttribute('data-uh'), v = t.getAttribute('data-v'), id = t.getAttribute('data-id');
    if (a === 'color') { readDraft(); draft.buttonColor = v; paint(); }
    else if (a === 'style') { readDraft(); draft.buttonStyle = v; paint(); }
    else if (a === 'copyci') {
      var ci = document.getElementById('uh-ci'); ci.select(); try { document.execCommand('copy'); C.toast('Key copied'); } catch (_) { C.toast('Select and copy the key'); }
    } else if (a === 'publishtest') {
      readDraft(); var d2 = JSON.parse(JSON.stringify(draft)); d2.testOnly = true; d2.key = '';
      C.hq('/update/release', 'POST', d2).then(function () { C.toast('Test version published'); draft = null; load(); }).catch(C.fail);
    } else if (a === 'golive') {
      C.hq('/update/release/' + id + '/publish', 'POST', {}).then(function () { C.toast('Published'); load(); }).catch(C.fail);
    } else if (a === 'publish') {
      readDraft();
      C.hq('/update/release', 'POST', draft).then(function () { C.toast('Published'); draft = null; load(); }).catch(C.fail);
    } else if (a === 'lock') {
      var f = checked(); var mn = document.getElementById('uh-min').value, msg = document.getElementById('uh-lm').value;
      C.hq('/update/locks', 'POST', { features: f, minVersion: mn, message: msg }).then(function (j) { C.toast('Locked ' + j.count); readDraft(); load(); }).catch(C.fail);
    } else if (a === 'unlock') {
      var f2 = checked(); if (!f2.length) return C.toast('Tick the parts to unlock');
      C.hq('/update/unlock', 'POST', { features: f2 }).then(function () { C.toast('Unlocked'); readDraft(); load(); }).catch(C.fail);
    } else if (a === 'unlockall') {
      C.confirmBox('Remove all locks?', 'Every part of the app opens again for every version.', 'Remove all', function () { C.hq('/update/unlock-all', 'POST', {}).then(function () { C.toast('All locks removed'); load(); }).catch(C.fail); }, true);
    } else if (a === 'remove') {
      C.confirmBox('Remove this version?', 'The APK file is deleted too.', 'Remove', function () { C.hq('/update/release/' + id + '/remove', 'POST', {}).then(function () { C.toast('Removed'); load(); }).catch(C.fail); }, true);
    } else if (a === 'edit') {
      var r = D.releases.filter(function (x) { return x.id === id; })[0]; if (!r) return;
      C.form('Edit text', '', [
        { name: 'title', label: 'Title', value: r.title }, { name: 'body', label: 'Message', type: 'textarea', value: r.body },
        { name: 'buttonText', label: 'Button text', value: r.buttonText },
        { name: 'buttonColor', label: 'Button colour', type: 'select', value: r.buttonColor, options: COLORS },
        { name: 'buttonStyle', label: 'Button text style', type: 'select', value: r.buttonStyle, options: STYLES }
      ], 'Save', function (v2) { C.hq('/update/release/' + id + '/text', 'POST', v2).then(function () { C.closeSheet(); C.toast('Saved'); load(); }).catch(C.fail); });
    }
  }
  function onInput(e) { if (e.target && /^uh-(vc|vn|title|body|bt)$/.test(e.target.id)) livePrev(); }
  function onChange(e) { if (e.target && e.target.id === 'uh-min') blockedLine(); if (e.target && e.target.id === 'uh-file' && e.target.files[0]) doUpload(e.target.files[0]); }

  window.__uhRender = function (r, ctx) {
    C = ctx; root = r;
    if (root.__uhBound !== true) { root.__uhBound = true; root.addEventListener('click', onClick); root.addEventListener('input', onInput); root.addEventListener('change', onChange); }
    load();
  };
})();
