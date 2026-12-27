/* Fake engagement page. window.__flRender(root, ctx) */
(function () {
  var C = null, root = null, S = { hits: [], user: null, posts: null };
  function esc(s) { return C.esc(s == null ? '' : s); }
  function paint(h) { root.innerHTML = h; }
  function draw() {
    var h = '<div class="box" style="margin-bottom:12px"><b>Find a user</b><div class="sub">Search by name, username, email or user ID.</div><input id="fl-q" placeholder="Type to search" autocomplete="off"><div class="acts"><button class="btn p" data-fl="find">Search</button></div><div id="fl-hits">' + hits() + '</div></div>';
    if (S.user) {
      h += '<div class="box"><b>' + esc(S.user.name) + '</b> <span class="sub">@' + esc(S.user.username) + '</span><div class="sub">Fake likes show in the post counter and in the profile total at once. Real likes are not changed.</div></div>';
      h += S.posts && S.posts.length ? S.posts.map(function (p) {
        return '<div class="box" style="margin-top:10px"><div><span class="tag">' + esc(p.kind) + '</span> <span class="sub">' + esc(p.created_at) + '</span></div><div style="margin:4px 0">' + esc(p.snippet || '(no text)') + '</div>' +
          '<div class="sub">Real likes <b>' + p.real_likes + '</b> | Fake likes <b>' + p.fake_likes + '</b> | Shown in the app <b>' + (p.real_likes + p.fake_likes) + '</b></div>' +
          '<div class="acts"><button class="btn p" data-fl="add" data-id="' + esc(p.id) + '">Add like</button>' + (p.fake_likes ? '<button class="btn d" data-fl="less" data-id="' + esc(p.id) + '">Take away</button>' : '') + '</div></div>';
      }).join('') : '<div class="mut" style="margin-top:10px">No posts.</div>';
    }
    paint(h);
  }
  function hits() { return S.hits.map(function (u) { return '<div class="sub" style="padding:6px 0;border-top:1px solid #eee"><b>' + esc(u.name) + '</b> @' + esc(u.username) + ' | ' + esc(u.email) + ' <button class="btn s" data-fl="pick" data-u="' + esc(u.id) + '">Show posts</button></div>'; }).join(''); }
  function load(key) { C.hq('/fl/posts?user=' + encodeURIComponent(key)).then(function (j) { S.user = j.user; S.posts = j.posts; draw(); }).catch(C.fail); }
  function ask(id, sign) {
    C.form(sign > 0 ? 'Add likes' : 'Take away fake likes', sign > 0 ? 'How many likes should this post receive?' : 'How many fake likes should be removed?', [{ name: 'n', label: 'Number of likes', type: 'number', value: '100' }], sign > 0 ? 'Add' : 'Take away', function (f) {
      var n = Math.abs(Math.trunc(Number(f.n))) * sign;
      C.hq('/fl/add', 'POST', { post_id: id, amount: n }).then(function () { C.toast('Done.'); C.closeSheet(); load(S.user.id); }).catch(C.fail);
    }, sign < 0);
  }
  window.__flRender = function (r, ctx) {
    root = r; C = ctx;
    if (!r.__flBound) {
      r.__flBound = true;
      r.addEventListener('click', function (e) {
        var t = e.target.closest('[data-fl]'); if (!t) return;
        var a = t.getAttribute('data-fl');
        if (a === 'find') { var q = document.getElementById('fl-q').value; C.hq('/fl/find?q=' + encodeURIComponent(q)).then(function (j) { S.hits = j.users; var h = document.getElementById('fl-hits'); if (h) h.innerHTML = hits(); }).catch(C.fail); }
        else if (a === 'pick') load(t.getAttribute('data-u'));
        else if (a === 'add') ask(t.getAttribute('data-id'), 1);
        else if (a === 'less') ask(t.getAttribute('data-id'), -1);
      });
    }
    draw();
  };
})();
