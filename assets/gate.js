/* ============================================================================
   XY6300 站点门禁（服务端验密码）
   ----------------------------------------------------------------------------
   与旧的"图形密码帘子"不同：密码只存在云端（scrypt 哈希），验证在云函数里做。
   外人翻源码拿不到密码，直接 curl 数据接口也会被 401 挡回。
   用法：
     <script src="../assets/gate.js"></script>
     Gate.ready().then(ok => { if (ok) initApp(); });
     Gate.authHeader() → { Authorization: 'Bearer <token>' }   // 给数据接口带令牌
   ========================================================================== */
(function (global) {
  'use strict';

  var GATE_API = 'https://art-d9giyyspp3921f818-1312774719.ap-shanghai.app.tcloudbase.com/gate';
  var TOKEN_LS = 'xy6300.gate.token';
  var EXPIRE_LS = 'xy6300.gate.expire';
  var timeoutMs = 12000;

  function getToken() { try { return localStorage.getItem(TOKEN_LS) || ''; } catch (e) { return ''; } }
  function setToken(t, exp) {
    try {
      localStorage.setItem(TOKEN_LS, t);
      localStorage.setItem(EXPIRE_LS, String(exp || 0));
    } catch (e) { /* 隐私模式下忽略 */ }
  }
  function clearToken() {
    try { localStorage.removeItem(TOKEN_LS); localStorage.removeItem(EXPIRE_LS); } catch (e) { /* 忽略 */ }
  }
  function cachedValid() {
    var t = getToken(), exp = 0;
    try { exp = Number(localStorage.getItem(EXPIRE_LS)) || 0; } catch (e) { /* 忽略 */ }
    return !!t && exp > Date.now() + 60000;   // 留 1 分钟余量，别用到最后一秒
  }

  /* 调云函数。带令牌的请求自动补 Authorization */
  function call(action, extra, withToken) {
    var body = Object.assign({ action: action }, extra || {});
    var headers = { 'Content-Type': 'application/json' };
    if (withToken !== false) {
      var t = getToken();
      if (t) headers.Authorization = 'Bearer ' + t;
    }
    var ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    var timer = ctrl ? setTimeout(function () { ctrl.abort(); }, timeoutMs) : null;
    return fetch(GATE_API, {
      method: 'POST', headers: headers, body: JSON.stringify(body),
      signal: ctrl ? ctrl.signal : undefined, cache: 'no-store'
    }).then(function (r) { return r.json(); })
      .catch(function () { return { ok: false, error: '网络不可用，请稍后再试' }; })
      .then(function (j) { if (timer) clearTimeout(timer); return j; });
  }

  function authHeader() {
    var t = getToken();
    return t ? { Authorization: 'Bearer ' + t } : {};
  }
  /* 给 <img src> 这类没法带 header 的请求用：返回 '?t=xxx' 或 '&t=xxx' */
  function authQuery(prefix) {
    var t = getToken();
    return t ? (prefix || '?') + 't=' + encodeURIComponent(t) : '';
  }

  /* ---------- 锁屏 UI（动态注入，不依赖页面结构） ---------- */
  var css = [
    '.gate-mask{position:fixed;inset:0;z-index:100000;display:grid;place-items:center;padding:24px;',
    'background:rgba(8,8,10,.94);backdrop-filter:blur(20px);font-family:-apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif;color:#F3F1EC}',
    '.gate-box{width:min(380px,100%);text-align:center}',
    '.gate-mark{font-family:ui-monospace,Menlo,monospace;font-size:11px;letter-spacing:.34em;color:rgba(243,241,236,.5)}',
    '.gate-box h2{margin:16px 0 8px;font-size:21px;font-weight:500;letter-spacing:.02em}',
    '.gate-box p{margin:0 0 22px;font-size:13px;line-height:1.7;color:rgba(243,241,236,.55)}',
    '.gate-box input{width:100%;box-sizing:border-box;padding:13px 14px;border-radius:10px;border:1px solid rgba(255,255,255,.2);',
    'background:rgba(255,255,255,.05);color:#fff;font-size:15px;font-family:inherit;outline:none;text-align:center;letter-spacing:.08em}',
    '.gate-box input:focus{border-color:rgba(226,35,26,.8)}',
    '.gate-box input.hidden{display:none}',
    '.gate-err{min-height:20px;margin:10px 0 0;font-size:12px;color:#ff8a85}',
    '.gate-btn{margin-top:10px;width:100%;padding:12px;border-radius:10px;border:1px solid #E2231A;background:#E2231A;',
    'color:#fff;font-size:14px;font-family:inherit;cursor:pointer}',
    '.gate-btn:disabled{opacity:.6;cursor:default}',
    '.gate-foot{margin-top:18px;font-size:11px;color:rgba(243,241,236,.35);line-height:1.8}',
    '.gate-foot a{color:rgba(243,241,236,.6);cursor:pointer;text-decoration:underline;margin:0 6px}',
    '@media(prefers-reduced-motion:reduce){*}'
  ].join('');
  var st = document.createElement('style'); st.textContent = css; document.head.appendChild(st);

  var mask = document.createElement('div');
  mask.className = 'gate-mask';
  mask.innerHTML =
    '<div class="gate-box">' +
    '  <div class="gate-mark">XY · 6300</div>' +
    '  <h2 id="gate-title">私人区域</h2>' +
    '  <p id="gate-tip">这里是我自己的工作台。请输入访问密码。</p>' +
    '  <input id="gate-pwd" type="password" autocomplete="current-password" placeholder="访问密码" spellcheck="false">' +
    '  <input id="gate-pwd-new" class="hidden" type="password" autocomplete="new-password" placeholder="新密码（至少 8 位）" spellcheck="false" style="margin-top:10px">' +
    '  <div class="gate-err" id="gate-err"></div>' +
    '  <button class="gate-btn" id="gate-ok">解锁</button>' +
    '  <div class="gate-foot" id="gate-foot">' +
    '    <a id="gate-change">修改密码</a><span>·</span><a id="gate-home">返回首页</a>' +
    '  </div>' +
    '</div>';
  mask.style.display = 'none';
  document.body.appendChild(mask);

  var pendingResolve = null;
  var mode = 'login';   // login | change

  function show(tip) {
    mask.style.display = 'grid';
    document.body.style.overflow = 'hidden';
    if (tip) document.getElementById('gate-tip').textContent = tip;
    setTimeout(function () { document.getElementById('gate-pwd').focus(); }, 60);
  }
  function hide() {
    mask.style.display = 'none';
    document.body.style.overflow = '';
    document.getElementById('gate-err').textContent = '';
  }
  function err(msg) { document.getElementById('gate-err').textContent = msg || ''; }
  function resetForm() {
    mode = 'login';
    document.getElementById('gate-title').textContent = '私人区域';
    document.getElementById('gate-tip').textContent = '这里是我自己的工作台。请输入访问密码。';
    document.getElementById('gate-pwd').placeholder = '访问密码';
    document.getElementById('gate-pwd').classList.remove('hidden');
    document.getElementById('gate-pwd-new').classList.add('hidden');
    document.getElementById('gate-pwd').value = '';
    document.getElementById('gate-pwd-new').value = '';
    document.getElementById('gate-ok').textContent = '解锁';
  }

  document.getElementById('gate-ok').addEventListener('click', doSubmit);
  document.getElementById('gate-pwd').addEventListener('keydown', function (e) { if (e.key === 'Enter') doSubmit(); });
  document.getElementById('gate-home').addEventListener('click', function () { location.href = '/'; });
  function openChange() {
    mode = 'change';
    document.getElementById('gate-title').textContent = '修改密码';
    document.getElementById('gate-tip').textContent = '旧密码验证身份，新密码至少 8 位。';
    document.getElementById('gate-pwd').placeholder = '当前密码';
    document.getElementById('gate-pwd-new').classList.remove('hidden');
    document.getElementById('gate-ok').textContent = '确认修改';
    err('');
    show();
  }
  document.getElementById('gate-change').addEventListener('click', openChange);
  document.getElementById('gate-pwd-new').addEventListener('keydown', function (e) { if (e.key === 'Enter') doSubmit(); });

  function doSubmit() {
    var btn = document.getElementById('gate-ok');
    btn.disabled = true; err('');

    if (mode === 'change') {
      var oldPwd = document.getElementById('gate-pwd').value;
      var newPwd = document.getElementById('gate-pwd-new').value;
      if (!oldPwd || !newPwd) { err('两栏都要填'); btn.disabled = false; return; }
      if (newPwd.length < 8) { err('新密码至少 8 位'); btn.disabled = false; return; }
      call('change', { oldPassword: oldPwd, newPassword: newPwd }).then(function (j) {
        btn.disabled = false;
        if (!j.ok) { err(j.error || '修改失败'); return; }
        setToken(j.token, j.expiresAt);
        resetForm();
        hide();
        if (pendingResolve) { var r = pendingResolve; pendingResolve = null; r(true); }
        alert('密码已修改。这台设备已自动用新密码解锁；其他设备下次打开时请用新密码。');
      });
      return;
    }

    var val = document.getElementById('gate-pwd').value.trim();
    if (!val) { btn.disabled = false; return; }
    call('login', { password: val }, false).then(function (j) {
      btn.disabled = false;
      if (!j.ok) { err(j.error || '验证失败'); return; }
      setToken(j.token, j.expiresAt);
      document.getElementById('gate-pwd').value = '';
      hide();
      if (pendingResolve) { var r = pendingResolve; pendingResolve = null; r(true); }
    });
  }

  /* 静默恢复：只在已有有效令牌时返回 true，绝不弹锁屏。
     首页用它来"外人照常看公开区，自己回来才自动展开私密区" */
  function tryRestore() {
    return new Promise(function (resolve) {
      if (!cachedValid()) return resolve(false);
      call('verify', {}).then(function (j) { resolve(!!j.ok); });
    });
  }

  /* 准备就绪：本地缓存有效→直接用；否则问服务端；再不行弹锁屏 */
  function ready() {
    return new Promise(function (resolve) {
      function finish(ok) { resolve(ok); }
      if (cachedValid()) return call('verify', {}).then(function (j) { if (j.ok) finish(true); else ask(); });
      ask();
      function ask() {
        pendingResolve = resolve;
        show();
      }
    });
  }

  function logout() {
    clearToken();
    location.reload();
  }

  /* 让发往指定 API 域名（如 CloudBase 云函数）的请求自动带令牌。
     画布有几十处 fetch，逐个改容易漏；这里统一拦一层。
     用法：Gate.protectFetch('art-d9giyyspp3921f818-1312774719.ap-shanghai.app.tcloudbase.com') */
  function protectFetch(hostFragment) {
    if (global.__gateFetchPatched) return;
    global.__gateFetchPatched = true;
    var orig = global.fetch.bind(global);
    global.fetch = function (input, init) {
      init = init || {};
      var url = typeof input === 'string' ? input : (input && input.url) || '';
      var t = getToken();
      if (t && url.indexOf(hostFragment) >= 0 && url.indexOf('/gate') < 0) {
        init.headers = Object.assign({}, init.headers || {}, { Authorization: 'Bearer ' + t });
      }
      return orig(input, init);
    };
  }

  global.Gate = {
    ready: ready,
    tryRestore: tryRestore,
    call: call,
    authHeader: authHeader,
    authQuery: authQuery,
    token: getToken,
    logout: logout,
    changePassword: openChange,
    protectFetch: protectFetch,
    api: GATE_API
  };
})(window);
