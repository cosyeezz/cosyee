// 注入到每个页面（本地服务器列表页 + 服务端网页）的客户端外壳脚本。
// 桌面端：窗口去掉系统标题栏和菜单栏，换成这里画的一行标题栏（菜单 / 当前服务器 / 窗口按钮）。
//   - 标题栏放在 Shadow DOM 里，不受页面样式影响；颜色直接取页面的设计变量（--bg-sidebar、--text …），
//     所以服务端网页切换深浅主题时标题栏自动跟着变；页面没有这些变量时按 data-theme / 背景亮度兜底。
//   - 页面整体下移一个标题栏高度（html 的 padding-top），并暴露 --cosyee-titlebar-h 给页面自己用。
//   - 只调用窗口相关的接口（最小化 / 最大化 / 关闭 / 拖动），远程页面也只开放了这些权限。
// 手机端：没有标题栏；页面按系统栏 / 输入法让位，返回手势回到服务器列表（配合 client/android/MainActivity.kt）。
// __HOME__ / __OS__ 由 lib.rs 替换。
(function () {
  'use strict';
  if (window.__cosyeeShell || window.top !== window) return;
  window.__cosyeeShell = true;

  var HOME = '__HOME__';
  var OS = '__OS__';
  var H = 38;
  var isHome = location.href.indexOf(HOME) === 0;
  var mobile = OS === 'android' || OS === 'ios';
  var mac = OS === 'macos';

  // ── 屏幕扫码桥接（仅桌面 Windows / macOS）──
  // 2FA 面板据此判断能不能“扫描屏幕上的二维码”。原生流程见 src-tauri/src/qrscan.rs：
  // 隐藏主窗口 → 截全部屏幕 → 覆盖层选码 → 识别 → 还原主窗口。
  // 远程页面只开放了 qr_scan_screen 这一个命令（capabilities/remote.json）。
  // 返回 {status:'ok',texts} | {status:'cancelled'} | {status:'error',message}，永不 reject；并发调用复用同一个进行中的 Promise。
  if (OS === 'windows' || mac) {
    var qrInflight = null;
    window.__cosyeeScreenQr = {
      available: true,
      scan: function () {
        if (qrInflight) return qrInflight;
        var T = window.__TAURI__;
        if (!T || !T.core || !T.core.invoke) {
          return Promise.resolve({ status: 'error', message: '当前环境不支持扫描屏幕二维码' });
        }
        var p = Promise.resolve().then(function () { return T.core.invoke('qr_scan_screen'); }).then(function (r) {
          if (r && (r.status === 'ok' || r.status === 'cancelled' || r.status === 'error')) return r;
          return { status: 'error', message: '扫描屏幕二维码失败：返回结果异常' };
        }, function (e) {
          var m = typeof e === 'string' ? e : (e && e.message) || '';
          return { status: 'error', message: '扫描屏幕二维码失败' + (m ? '：' + m : '') };
        });
        qrInflight = p;
        var clear = function () { if (qrInflight === p) qrInflight = null; };
        p.then(clear, clear);
        return p;
      }
    };
  }

  // ── 内置浏览器独立窗口桥接（仅桌面，服务端页面）──
  // 网页端（web/src/ui/browser/popout.ts）看到 __cosyeeBrowserWindow 才显示「在独立窗口中打开」。
  // 原生流程见 src-tauri/src/browserwin.rs；远程页面开放了 browser_window 这一个命令（capabilities/remote.json）。
  if (!mobile && !isHome) {
    var browserWindowCall = function (action, url) {
      var T = window.__TAURI__;
      if (!T || !T.core || !T.core.invoke) return Promise.reject(new Error('当前环境不支持独立窗口'));
      return T.core.invoke('browser_window', { action: action, url: url || null }).then(function () { return undefined; });
    };
    window.__cosyeeBrowserWindow = {
      open: function (url) { return browserWindowCall('open', url); },
      close: function () { return browserWindowCall('close'); }
    };
  }

  // ── 系统默认浏览器打开外链桥接（桌面与手机，服务端页面）──
  // 远程页面开放了 open_external 命令（桌面 capabilities/remote.json，移动端 capabilities/remote-mobile.json）。
  if (!isHome && window.__TAURI__ && window.__TAURI__.core && window.__TAURI__.core.invoke) {
    window.__cosyeeOpenExternal = function (url) {
      var T = window.__TAURI__;
      if (!T || !T.core || !T.core.invoke) return Promise.reject(new Error('当前环境不支持打开外部链接'));
      return T.core.invoke('open_external', { url: url }).then(function () { return undefined; });
    };
  }

  // ── 本机远程连接转发桥接（仅桌面，服务端页面）──
  // 标题栏切换到远程服务器后，工具箱 Tailscale 面板的「远程连接」经此桥调本机 127.0.0.1:7878。
  // 原生流程见 src-tauri/src/localremote.rs；远程页面开放了 local_remote 命令（capabilities/remote.json）。
  if (!mobile && !isHome && window.__TAURI__ && window.__TAURI__.core && window.__TAURI__.core.invoke) {
    window.__cosyeeLocalRemote = {
      sendFiles: function (target, peer) {
        return window.__TAURI__.core.invoke('local_send_files', { target: target, peer: peer });
      },
      request: function (method, path, body) {
        var T = window.__TAURI__;
        if (!T || !T.core || !T.core.invoke) return Promise.reject(new Error('当前环境不支持本机远程连接转发'));
        return T.core.invoke('local_remote', {
          method: method,
          path: path,
          body: body === undefined ? null : body
        });
      }
    };
  }

  /** 页面当前是深色还是浅色：优先 data-theme，其次背景亮度 */
  function pageTheme() {
    var root = document.documentElement;
    var t = root && root.getAttribute('data-theme');
    if (t === 'light' || t === 'dark') return t;
    try {
      var el = document.body || root;
      var c = getComputedStyle(el).backgroundColor.match(/[\d.]+/g);
      if (c && (c.length < 4 || Number(c[3]) > 0)) {
        var l = (0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]) / 255;
        return l > 0.55 ? 'light' : 'dark';
      }
    } catch (e) { /* 忽略 */ }
    return matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
  }
  // ── 切换服务器时沿用界面习惯 ──
  // localStorage 按源隔离，换一台服务器就是另一份；切换时把这几项编码进目标地址的查询参数 ?cz-carry=，
  // 目标页面上本脚本先于页面脚本运行，在页面读取之前写进它的 localStorage，再把参数去掉。
  // 不用 #hash：macOS 客户端实测带 #cz-carry= 跳转时服务端返回 404「文件不存在」（# 之后的内容进了请求路径，
  // 其中的 cz.flowZoom 被当成扩展名）；查询参数不影响路径，服务端照常回 index.html。
  // 值为 null 表示当前页面没设（用默认），目标上也删掉，两边保持一致。
  var CARRY = ['cz-layout', 'cz-mode', 'cz-theme', 'cz.flowZoom', 'cosyee.browser.width'];
  var CARRY_KEY = 'cz-carry';
  function carryQuery() {
    var o = {};
    try { CARRY.forEach(function (k) { o[k] = localStorage.getItem(k); }); } catch (e) { return ''; }
    return '?' + CARRY_KEY + '=' + encodeURIComponent(JSON.stringify(o));
  }
  if (!isHome) {
    var carryRaw = null, carryLeft = location.search;
    try {
      var qs = new URLSearchParams(location.search);
      if (qs.has(CARRY_KEY)) {
        carryRaw = qs.get(CARRY_KEY);
        qs.delete(CARRY_KEY);
        carryLeft = qs.toString() ? '?' + qs.toString() : '';
      }
    } catch (e) { /* 忽略 */ }
    if (carryRaw !== null) {
      try {
        var carried = JSON.parse(carryRaw);
        CARRY.forEach(function (k) {
          if (!carried || !Object.prototype.hasOwnProperty.call(carried, k)) return;
          var v = carried[k];
          if (v === null) localStorage.removeItem(k);
          else if (typeof v === 'string' && v.length < 4096) localStorage.setItem(k, v);
        });
      } catch (e) { /* 带过来的内容不对就忽略，用目标自己的设置 */ }
      try { history.replaceState(history.state, '', location.pathname + carryLeft + location.hash); } catch (e) { /* 忽略 */ }
    }
  }

  function goList(extra) {
    location.href = HOME + 'index.html?list=1&theme=' + pageTheme() + (extra || '');
  }

  window.addEventListener('keydown', function (e) {
    if ((e.ctrlKey || e.metaKey) && e.shiftKey && (e.key === 'L' || e.key === 'l')) {
      e.preventDefault();
      goList();
    }
  }, true);

  function whenReady(fn) {
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', fn);
    else fn();
  }

  // ── 原生层的简短提示（例如下载完成），由 Rust / MainActivity 调 window.__cosyeeToast ──
  // 放在 Shadow DOM 里，不受页面样式影响；几秒后自动消失，新提示替换旧提示。
  var toastHost = null, toastTimer = 0;
  window.__cosyeeToast = function (msg) {
    var rootEl = document.documentElement;
    if (!rootEl || typeof msg !== 'string') return;
    if (!toastHost) {
      toastHost = document.createElement('div');
      toastHost.setAttribute('data-cosyee-toast', '');
      var sr = toastHost.attachShadow({ mode: 'open' });
      sr.innerHTML = '<style>div{position:fixed;left:50%;bottom:calc(24px + var(--cosyee-inset-bottom,0px));'
        + 'transform:translateX(-50%);z-index:2147483647;max-width:min(560px,calc(100vw - 32px));'
        + 'padding:9px 14px;border-radius:8px;background:rgba(32,30,28,.94);color:#f4f1ec;'
        + 'font:13px/1.45 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;'
        + 'box-shadow:0 6px 24px rgba(0,0,0,.28);word-break:break-all;pointer-events:none;'
        + 'transition:opacity .2s}div[hidden]{display:block;opacity:0}</style><div hidden></div>';
    }
    var box = toastHost.shadowRoot.querySelector('div');
    box.textContent = msg;
    if (!toastHost.isConnected) rootEl.appendChild(toastHost);
    box.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { box.hidden = true; }, 4000);
  };

  // ───────────── 手机：系统栏避让 + 返回手势 ─────────────
  // 原生层（client/android/MainActivity.kt）提供 CosyeeNative：系统栏 / 输入法占的区域、状态栏图标深浅。
  // 返回手势 / 返回键先问 window.__cosyeeBack：页面可以监听可取消的 'cosyee:back' 事件自己处理
  // （例如关掉打开的侧栏），没人处理就回到服务器列表；已经在服务器列表页时交还系统。
  if (mobile) {
    var N = window.CosyeeNative;
    var insets = null;
    function applyInsets() {
      var rootEl = document.documentElement;
      if (!rootEl || !insets) return;
      var s = document.getElementById('__cosyee_inset_style');
      if (!s) {
        s = document.createElement('style');
        s.id = '__cosyee_inset_style';
        (document.head || rootEl).appendChild(s);
      }
      var t = insets[0], r = insets[1], b = insets[2], l = insets[3];
      s.textContent = 'html{--cosyee-inset-top:' + t + 'px;--cosyee-inset-bottom:' + b + 'px;'
        + 'padding:' + t + 'px ' + r + 'px ' + b + 'px ' + l + 'px!important;box-sizing:border-box!important;'
        + 'scroll-padding-top:' + t + 'px;-webkit-tap-highlight-color:transparent}';
      rootEl.setAttribute('data-cosyee-insets', '');
    }
    window.__cosyeeInsets = function (t, r, b, l) {
      insets = [t, r, b, l];
      applyInsets();
    };
    if (N && N.insets) {
      var v = String(N.insets()).split(',').map(Number);
      if (v.length === 4 && v.every(isFinite)) insets = v;
    }
    applyInsets();

    var dark = null;
    function syncBars() {
      var d = pageTheme() === 'dark';
      if (d === dark || !N || !N.setDark) return;
      dark = d;
      N.setDark(d);
    }

    window.__cosyeeBack = function () {
      var ev;
      try { ev = new CustomEvent('cosyee:back', { cancelable: true }); } catch (e) { ev = null; }
      if (ev && !window.dispatchEvent(ev)) return true;
      if (isHome) return false;
      goList();
      return true;
    };

    whenReady(function () {
      applyInsets(); // 解析过程中 head 可能被替换，样式补挂一次
      syncBars();
      new MutationObserver(syncBars).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'class', 'style'] });
    });
    window.addEventListener('load', function () { applyInsets(); syncBars(); });
    return;
  }

  // ───────────── 桌面：单行标题栏 ─────────────
  var I = {
    menu: '<path d="M4 7h16M4 12h16M4 17h10"/>',
    list: '<rect x="3.5" y="4" width="17" height="6.5" rx="2"/><rect x="3.5" y="13.5" width="17" height="6.5" rx="2"/><path d="M7.5 7.25h.01M7.5 16.75h.01"/>',
    reload: '<path d="M19.5 12a7.5 7.5 0 1 1-2.2-5.3"/><path d="M19.5 4.5v4h-4"/>',
    power: '<path d="M12 3.5v8"/><path d="M7.05 6.6a7.5 7.5 0 1 0 9.9 0"/>',
    server: '<rect x="3.5" y="4.5" width="17" height="11" rx="2"/><path d="M8.5 19.5h7M12 15.5v4"/>',
    swap: '<path d="M8 9.5 12 5.5l4 4M8 14.5l4 4 4-4"/>',
    next: '<path d="M4.5 8.5h13l-3.5-3.5"/><path d="M19.5 15.5h-13l3.5 3.5"/>',
    check: '<path d="m5 12.5 4.5 4.5L19 7.5"/>',
    copy: '<rect x="8.5" y="8.5" width="11" height="11" rx="2"/><path d="M15.5 8.5V6.5a2 2 0 0 0-2-2h-7a2 2 0 0 0-2 2v7a2 2 0 0 0 2 2h2"/>',
    globe: '<circle cx="12" cy="12" r="8.5"/><path d="M3.5 12h17M12 3.5c2.6 2.4 3.9 5.2 3.9 8.5s-1.3 6.1-3.9 8.5c-2.6-2.4-3.9-5.2-3.9-8.5S9.4 5.9 12 3.5z"/>',
    github: '<path d="M15 22v-4a4.8 4.8 0 0 0-1-3.5c3 0 6-2 6-5.5.08-1.25-.27-2.48-1-3.5.28-1.15.28-2.35 0-3.5 0 0-1 0-3 1.5-2.64-.5-5.36-.5-8 0C6 2 5 2 5 3.5c-.3 1.15-.3 2.35 0 3.5A5.4 5.4 0 0 0 4 9c0 3.5 3 5.5 6 5.5-.39.49-.68 1.05-.85 1.65-.17.6-.22 1.23-.15 1.85v4"/><path d="M9 18c-4.51 2-5-2-7-2"/>',
    twofa: '<path d="M12 3.2 5.2 6v5.2c0 4.5 2.9 7.8 6.8 9.3 3.9-1.5 6.8-4.8 6.8-9.3V6z"/><circle cx="12" cy="10" r="2"/><path d="M12 12v4.2M12 14.5h1.8"/>',
    checkin: '<rect x="3.75" y="5.25" width="16.5" height="15" rx="2.7"/><path d="M8.25 3.15v3.75M15.75 3.15v3.75M3.75 10.5h16.5"/><path d="M8.7 15.3l2.25 2.25 4.35-4.5"/>',
    tailnet: '<g fill="currentColor" stroke="none"><circle cx="4.5" cy="4.5" r="2.78" fill-opacity=".32"/><circle cx="12" cy="4.5" r="2.78" fill-opacity=".32"/><circle cx="19.5" cy="4.5" r="2.78" fill-opacity=".32"/><circle cx="4.5" cy="12" r="2.78" fill-opacity="1"/><circle cx="12" cy="12" r="2.78" fill-opacity="1"/><circle cx="19.5" cy="12" r="2.78" fill-opacity="1"/><circle cx="4.5" cy="19.5" r="2.78" fill-opacity=".32"/><circle cx="12" cy="19.5" r="2.78" fill-opacity="1"/><circle cx="19.5" cy="19.5" r="2.78" fill-opacity=".32"/></g>',
    android: '<rect x="6.4" y="2.6" width="11.2" height="18.8" rx="2.4"/><path d="M10.5 5.8h3"/><circle cx="12" cy="17.9" r=".7" fill="currentColor" stroke="none"/>',
    waveform: '<path d="M3.75 10.5v3M7.9 6.75v10.5M12 3.75v16.5M16.1 7.5v9M20.25 10.2v3.6"/>',
    palette: '<path d="M12 3.3a8.7 8.7 0 1 0 0 17.4h1.2a2.1 2.1 0 0 0 2.1-2.1c0-.6-.2-1.1-.6-1.5a2 2 0 0 1 1.5-3.2h1.6A2.9 2.9 0 0 0 20.7 11c0-4.4-3.9-7.7-8.7-7.7z"/><circle cx="8.1" cy="9.9" r="1.05" fill="currentColor" stroke="none"/><circle cx="12" cy="7.65" r="1.05" fill="currentColor" stroke="none"/><circle cx="15.9" cy="9.9" r="1.05" fill="currentColor" stroke="none"/><circle cx="8.25" cy="14.4" r="1.05" fill="currentColor" stroke="none"/>',
    mail: '<rect x="3.5" y="5.5" width="17" height="13" rx="2.2"/><path d="M4.2 6.3 12 12l7.8-5.7"/>',
    address: '<path d="M12 2.7c-3.75 0-6.6 2.85-6.6 6.6 0 4.95 6.6 12 6.6 12s6.6-7.05 6.6-12c0-3.75-2.85-6.6-6.6-6.6Z"/><circle cx="12" cy="9.3" r="2.33"/>',
    toolbox: '<rect x="3.3" y="7.8" width="17.4" height="12" rx="2.4"/><path d="M9 7.8V5.7a1.5 1.5 0 0 1 1.5-1.5h3a1.5 1.5 0 0 1 1.5 1.5v2.1"/><path d="M3.3 12.9h6.6M14.1 12.9h6.6"/><rect x="9.9" y="11.4" width="4.2" height="3" rx=".9"/>'
  };
  function icon(name) {
    return '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + I[name] + '</svg>';
  }
  var LOGO = '<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><path d="M17.26 8.18A6.5 6.5 0 1 0 17.26 15.82" fill="none" stroke="var(--_accent)" stroke-width="2.6" stroke-linecap="round"/><circle cx="19" cy="12" r="1.55" fill="var(--_accent)"/></svg>';
  // Windows 风格的窗口按钮：10px 细线图标
  var WIN = {
    min: '<svg viewBox="0 0 10 10" width="10" height="10"><path d="M0 5.5h10" stroke="currentColor" stroke-width="1"/></svg>',
    max: '<svg viewBox="0 0 10 10" width="10" height="10"><rect x=".5" y=".5" width="9" height="9" rx="1" fill="none" stroke="currentColor" stroke-width="1"/></svg>',
    restore: '<svg viewBox="0 0 10 10" width="10" height="10" fill="none" stroke="currentColor" stroke-width="1"><rect x=".5" y="2.5" width="7" height="7" rx="1"/><path d="M2.5 2.5V1.5a1 1 0 0 1 1-1h5a1 1 0 0 1 1 1v5a1 1 0 0 1-1 1h-1"/></svg>',
    close: '<svg viewBox="0 0 10 10" width="10" height="10"><path d="M.5.5l9 9M9.5.5l-9 9" stroke="currentColor" stroke-width="1"/></svg>'
  };
  var KEY = mac ? '⌘⇧L' : 'Ctrl+Shift+L';
  var RELOAD_KEY = mac ? '⌘R' : 'Ctrl+R';
  var BROWSER_KEY = mac ? '⇧⌘P' : 'Ctrl+Shift+P';

  var CSS = [
    ':host{all:initial;position:fixed;inset:0 0 auto 0;height:' + H + 'px;z-index:2147483646;display:block;',
    '  --_bg:var(--bg-sidebar,#141210);--_fg:var(--text,#ece9e5);--_fg2:var(--text-2,#bcb8b4);--_fg3:var(--text-3,#99958f);',
    '  --_line:var(--border,#2e2b28);--_hover:var(--bg-hover,#302d2a);--_menu:var(--bg-menu,#2a2723);--_accent:var(--accent,#4a90e2);--_warn:var(--warn,#e5a044);',
    '  --_ok:var(--ok,#3ddc97);--_danger:var(--danger,#ff5d5d);',
    '  --_g-fill:var(--glass-fill,linear-gradient(180deg,rgb(255 246 236/.095),rgb(255 246 236/.04) 60%,rgb(255 246 236/.055)));',
    '  --_g-edge:var(--glass-edge,rgb(255 244 232/.1));--_g-hi:var(--glass-hi,rgb(255 255 255/.1));--_g-lo:var(--glass-lo,rgb(0 0 0/.28));',
    '  --_shadow:0 1px 2px rgb(0 0 0/.3),0 18px 40px -12px rgb(0 0 0/.6);',
    '  font:13px/1 Inter,"Noto Sans SC","Source Han Sans SC","Microsoft YaHei UI","PingFang SC",system-ui,sans-serif;',
    '  -webkit-font-smoothing:antialiased;color:var(--_fg);user-select:none;-webkit-user-select:none}',
    ':host([data-tone=light]){--_bg:var(--bg-sidebar,#f2f0eb);--_fg:var(--text,#1f1f1f);--_fg2:var(--text-2,#4b4b4b);--_fg3:var(--text-3,#7a7a7a);',
    '  --_line:var(--border,#e3dfd6);--_hover:var(--bg-hover,#ece9e2);--_menu:var(--bg-menu,#fff);--_accent:var(--accent,#2f6fd1);--_warn:var(--warn,#b56b13);',
    '  --_ok:var(--ok,#1fa971);--_danger:var(--danger,#dc2f3f);',
    '  --_g-fill:var(--glass-fill,linear-gradient(180deg,rgb(255 255 255/.98),rgb(255 255 255/.78)));',
    '  --_g-edge:var(--glass-edge,rgb(60 40 20/.09));--_g-hi:var(--glass-hi,#fff);--_g-lo:var(--glass-lo,rgb(60 40 20/.05));',
    '  --_shadow:0 1px 2px rgb(60 40 20/.08),0 18px 40px -14px rgb(60 40 20/.28)}',
    '*{box-sizing:border-box}',
    'button{font:inherit;color:inherit;background:none;border:0;margin:0;padding:0;cursor:default;-webkit-app-region:no-drag}',
    'button:focus-visible{outline:2px solid var(--_accent);outline-offset:-2px}',
    '.bar{display:flex;align-items:center;height:100%;padding-left:' + (mac ? 84 : 6) + 'px;background:var(--_bg);',
    '  border-bottom:1px solid var(--_line);transition:background-color .2s,border-color .2s}',
    '.ib{position:relative;display:grid;place-items:center;width:30px;height:28px;border-radius:8px;color:var(--_fg3);',
    '  transition:background-color .14s,color .14s,transform .12s cubic-bezier(.16,1,.3,1),box-shadow .14s}',
    '.ib[hidden]{display:none}',
    '.ib .dot{position:absolute;top:4px;right:4px;width:6px;height:6px;border-radius:999px;background:var(--_warn);box-shadow:0 0 0 1.5px var(--_bg);pointer-events:none}',
    '.ib .dot[hidden]{display:none}',
    '.ib:hover,.ib[aria-expanded=true]{background:var(--_hover);color:var(--_fg)}',
    '.ib:active{transform:scale(.92)}',
    '.brand{display:flex;align-items:center;gap:7px;margin-left:6px;font-weight:600;letter-spacing:.01em;color:var(--_fg)}',
    /* 模式切换：工作台 | 管家，选中项是滑动胶囊（与 web/src/core/hubModeTitlebarCompat.ts 注入的样式一致） */
    '.mode{position:relative;display:flex;align-items:center;height:24px;margin-left:10px;padding:2px;border-radius:999px;',
    '  background:color-mix(in srgb,var(--_hover) 70%,transparent);border:1px solid var(--_line)}',
    '.mode[hidden]{display:none}',
    '.mode .pill{position:absolute;top:2px;bottom:2px;left:2px;width:calc(50% - 2px);border-radius:999px;background:var(--_g-fill);',
    '  border:1px solid var(--_g-edge);box-shadow:inset 0 1px 0 var(--_g-hi),0 1px 2px rgb(0 0 0/.12);',
    '  transition:transform .26s cubic-bezier(.2,.9,.25,1.1)}',
    '.mode[data-mode=hub] .pill{transform:translateX(100%)}',
    '.mode button{position:relative;z-index:1;height:100%;padding:0 10px;border-radius:999px;font-size:12px;color:var(--_fg3);',
    '  transition:color .16s}',
    '.mode button:hover{color:var(--_fg)}',
    '.mode button[aria-checked=true]{color:var(--_fg)}',
    '.sep{margin:0 2px 0 8px;color:var(--_fg3);opacity:.6;font-weight:300}',
    '.crumb{display:flex;align-items:center;gap:6px;height:26px;max-width:min(320px,40vw);padding:0 6px 0 8px;border-radius:7px;',
    '  color:var(--_fg2);transition:background-color .12s,color .12s}',
    '.crumb:hover{background:var(--_hover);color:var(--_fg)}',
    '.crumb span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
    '.crumb svg{flex:none;color:var(--_fg3)}',
    '.crumb .sw{width:14px;height:14px;opacity:.7}',
    /* 下一台服务器：紧贴服务器名右侧的小图标按钮，只有一台时隐藏 */
    '.nx{display:grid;place-items:center;width:26px;height:26px;margin-left:2px;border-radius:7px;color:var(--_fg3);',
    '  transition:background-color .12s,color .12s,transform .12s cubic-bezier(.16,1,.3,1)}',
    '.nx[hidden]{display:none}',
    '.nx:hover{background:var(--_hover);color:var(--_fg)}',
    '.nx:active{transform:scale(.9)}',
    '.nx svg{width:15px;height:15px}',
    '.grow{flex:1;align-self:stretch}',
    '.tools{display:flex;align-items:center;gap:2px;margin-right:' + (mac ? 8 : 4) + 'px}',
    /* 被远程桌面连着时的指标胶囊：质量点 + 帧率 · 延迟，点开看详情（数据见 initRemoteStats） */
    '.rs{display:flex;align-items:center;gap:6px;height:24px;margin-right:6px;padding:0 9px 0 8px;border-radius:999px;',
    '  font-size:11.5px;font-variant-numeric:tabular-nums;white-space:nowrap;color:var(--_fg2);',
    '  background:color-mix(in srgb,var(--_fg) 7%,transparent);box-shadow:inset 0 0 0 1px var(--_line);',
    '  transition:background-color .14s,color .14s,transform .12s cubic-bezier(.16,1,.3,1)}',
    '.rs[hidden]{display:none}',
    '.rs:hover,.rs[aria-expanded=true]{background:color-mix(in srgb,var(--_fg) 12%,transparent);color:var(--_fg)}',
    '.rs:active{transform:scale(.96)}',
    '.rd{flex:none;width:6px;height:6px;border-radius:999px;background:var(--_fg3)}',
    '.rd.good{background:var(--_ok);box-shadow:0 0 6px color-mix(in srgb,var(--_ok) 60%,transparent)}',
    '.rd.fair{background:var(--_warn);box-shadow:0 0 6px color-mix(in srgb,var(--_warn) 60%,transparent)}',
    '.rd.poor{background:var(--_danger);box-shadow:0 0 6px color-mix(in srgb,var(--_danger) 60%,transparent)}',
    '.rsp{position:absolute;top:' + (H + 4) + 'px;right:8px;width:260px;padding:12px;border-radius:12px;',
    '  background:color-mix(in srgb,var(--_menu) 88%,transparent);border:1px solid var(--_line);',
    '  -webkit-backdrop-filter:blur(22px) saturate(1.4);backdrop-filter:blur(22px) saturate(1.4);',
    '  box-shadow:inset 0 1px 0 var(--_g-hi),var(--_shadow);transform-origin:calc(100% - 40px) 0;',
    '  opacity:0;transform:translateY(-4px) scale(.97);visibility:hidden;pointer-events:none;',
    '  transition:opacity .16s cubic-bezier(.16,1,.3,1),transform .22s cubic-bezier(.16,1,.3,1),visibility 0s linear .22s}',
    '.rsp.open{opacity:1;transform:none;visibility:visible;pointer-events:auto;transition-delay:0s}',
    '.rsp .hd{display:flex;align-items:center;gap:8px;margin-bottom:12px}',
    '.rsp .tt{flex:1;min-width:0;font-size:12px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
    '.rsp .gr{display:flex;align-items:center;gap:5px;font-size:11px;color:var(--_fg2)}',
    '.rsp .gr.good{color:var(--_ok)}.rsp .gr.fair{color:var(--_warn)}.rsp .gr.poor{color:var(--_danger)}',
    '.rsp dl{display:grid;grid-template-columns:1fr 1fr;gap:8px 12px;margin:0}',
    '.rsp dl div{min-width:0;display:flex;flex-direction:column;gap:2px}',
    '.rsp dt{font-size:10.5px;color:var(--_fg3)}',
    '.rsp dd{margin:0;font-size:13px;font-weight:500;font-variant-numeric:tabular-nums;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
    '.rsp dl div:nth-child(-n+2) dd{font-size:16px;font-weight:600;letter-spacing:-.01em}',
    '.rsp dl div.w{grid-column:1/-1}',
    '.tools[hidden]{display:none}',
    '.ib[aria-pressed=true]{background:color-mix(in srgb,var(--_fg) 12%,transparent);color:var(--_fg);',
    '  box-shadow:inset 0 0 0 1px var(--_line)}',
    '.ib[aria-pressed=true]:hover{background:color-mix(in srgb,var(--_fg) 16%,transparent);color:var(--_fg)}',
    '.win{display:flex;align-self:stretch}',
    '.wb{display:grid;place-items:center;width:46px;height:100%;color:var(--_fg2);transition:background-color .1s,color .1s}',
    '.wb:hover{background:var(--_hover);color:var(--_fg)}',
    '.wb.close:hover{background:#c42b1c;color:#fff}',
    '.wb:active{opacity:.8}',
    /* 菜单：磨砂玻璃面板 + 跟随悬停项滑动的液态胶囊 */
    '.menu{position:absolute;top:' + (H + 4) + 'px;left:' + (mac ? 80 : 6) + 'px;min-width:232px;padding:5px;border-radius:12px;',
    '  background:color-mix(in srgb,var(--_menu) 84%,transparent);border:1px solid var(--_line);',
    '  -webkit-backdrop-filter:blur(22px) saturate(1.4);backdrop-filter:blur(22px) saturate(1.4);',
    '  box-shadow:inset 0 1px 0 var(--_g-hi),var(--_shadow);transform-origin:14px 0;',
    '  opacity:0;transform:translateY(-4px) scale(.97);filter:blur(2px);visibility:hidden;pointer-events:none;',
    '  transition:opacity .16s cubic-bezier(.16,1,.3,1),transform .22s cubic-bezier(.16,1,.3,1),filter .16s,visibility 0s linear .22s}',
    '.menu.open{opacity:1;transform:none;filter:none;visibility:visible;pointer-events:auto;transition-delay:0s}',
    '.cap{position:absolute;top:0;left:0;border-radius:8px;background:var(--_g-fill);border:1px solid var(--_g-edge);',
    '  box-shadow:inset 0 1px 0 var(--_g-hi),inset 0 -1px 0 var(--_g-lo),0 1px 2px rgb(0 0 0/.12);opacity:0;pointer-events:none;',
    '  transition:opacity .18s}',
    '.cap.on{opacity:1}',
    '.mi{position:relative;z-index:1;display:flex;align-items:center;gap:10px;width:100%;height:34px;padding:0 10px;border-radius:8px;',
    '  color:var(--_fg2);text-align:left;outline:none}',
    '.mi:focus-visible{outline:none}',
    '.mi.hot{color:var(--_fg)}',
    '.mi svg{flex:none;color:var(--_fg3);transition:color .12s}',
    '.mi.hot svg{color:var(--_fg)}',
    '.mi .k{margin-left:auto;padding-left:18px;font-size:11.5px;color:var(--_fg3);font-variant-numeric:tabular-nums;letter-spacing:.02em}',
    '.mi.danger.hot,.mi.danger.hot svg{color:var(--danger,#ff5d5d)}',
    /* 服务器切换下拉：同一套磨砂面板，悬停用纯色底（不走液态胶囊） */
    '.sm{left:0;min-width:240px;max-width:min(380px,90vw);transform-origin:20px 0}',
    '.sm .mi{height:40px;gap:10px;padding:0 10px}',
    '.sm .mi:hover,.sm .mi:focus-visible,.sm .row:hover .mi{background:var(--_hover);color:var(--_fg)}',
    '.sm .mi:hover svg,.sm .mi:focus-visible svg,.sm .row:hover .mi svg{color:var(--_fg)}',
    '.sm .row{position:relative}',
    '.sm .row.ip .mi{padding-right:42px}',
    /* 复制 IP：行右侧的小按钮，平时淡、悬停行时亮 */
    '.sm .cp{position:absolute;z-index:2;top:50%;right:6px;width:28px;height:28px;margin-top:-14px;display:grid;place-items:center;',
    '  border-radius:7px;color:var(--_fg3);opacity:.55;transition:background-color .12s,color .12s,opacity .12s}',
    '.sm .row:hover .cp,.sm .row:focus-within .cp{opacity:1}',
    '.sm .cp:hover{background:color-mix(in srgb,var(--_fg) 10%,transparent);color:var(--_fg)}',
    '.sm .cp.ok{opacity:1;color:var(--_accent)}',
    '.sm .cp svg{width:15px;height:15px}',
    '.sm .t{display:flex;flex-direction:column;gap:4px;min-width:0;flex:1}',
    '.sm .t b{font-weight:500;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
    '.sm .t small{font-size:11px;color:var(--_fg3);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
    '.sm .mi.cur{color:var(--_fg)}',
    '.sm .mi.cur .ck{color:var(--_accent)}',
    '.sm .none{padding:10px;color:var(--_fg3);font-size:12px}',
    '.hr{height:1px;margin:5px 8px;background:var(--_line)}',
    '@media (prefers-reduced-motion:reduce){.menu,.cap,.mode .pill{transition:none}}'
  ].join('\n');

  var host, root, bar, menu, smenu, cap, maxBtn, hot = -1, items = [];

  // 当前模式（工作台 / 管家），与 web/src/core/hubMode.ts 同键同义；页面稍后会派发 cosyee:mode-state 校正
  function readMode() {
    try { return localStorage.getItem('cz-mode') === 'hub' ? 'hub' : 'work'; } catch (e) { return 'work'; }
  }

  function serverLabel() {
    var h = location.hostname;
    if (h === '127.0.0.1' || h === 'localhost' || h === '[::1]') return '本机';
    if (isIp(h)) { var p = peerFor(h); return p ? p.name : h; }
    return h.split('.')[0] || h;
  }
  function syncCrumb() {
    var c = root && root.getElementById('c');
    if (c) c.querySelector('span').textContent = serverLabel();
    syncNext();
  }
  /** 循环的下一台：当前所在服务器的下一条，最后一条之后回到第一条；当前不在列表里就从第一条开始 */
  function nextServer() {
    var list = servers();
    if (list.length < 2) return null;
    var cur = -1;
    for (var i = 0; i < list.length; i++) if (sameOrigin(list[i].url)) { cur = i; break; }
    return list[(cur + 1) % list.length];
  }
  function syncNext() {
    var b = root && root.getElementById('nx');
    if (!b) return;
    var s = nextServer();
    b.hidden = !s;
    if (s) {
      var t = '切换到下一台：' + srvTitle(s);
      b.title = t;
      b.setAttribute('aria-label', t);
    }
  }
  function goServer(s) {
    if (s && !sameOrigin(s.url)) location.href = s.url.replace(/\/+$/, '') + '/' + carryQuery();
  }

  window.__cosyeeGoServer = function (url) {
    if (typeof url !== 'string') return;
    try {
      var parsed = new URL(url);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') goServer({ url: parsed.href });
    } catch (_) {}
  };
  window.__cosyeeOpenServerList = function () { goList(); };

  // ── 远程桌面会话指标胶囊（本机作为 Windows 被控端、正被远程桌面连着时出现）──
  // 经 __cosyeeLocalRemote 桥读本机 GET /api/remote/host/sessions（RemoteHostSessions，见 shared/src/remote.ts）。
  // 没有会话时服务端只跑一次 netstat，不起 PowerShell；本机不支持（非 Windows）就停止轮询。
  // 格式化规则与 web/src/ui/remote/sessionStats.ts 一致。
  var RS_POLL_MS = 3000;
  var RS_IDLE_MS = 30000;
  var RS_LABEL = { good: '好', fair: '一般', poor: '差', idle: '画面静止' };
  function rsNum(v) { return typeof v === 'number' && isFinite(v); }
  function rsMs(v) { return !rsNum(v) ? '—' : (v < 10 ? Math.round(v * 10) / 10 : Math.round(v)) + ' ms'; }
  function rsKbps(v) {
    if (!rsNum(v)) return '—';
    if (v >= 1000000) return Math.round(v / 100000) / 10 + ' Gbps';
    if (v >= 1000) return Math.round(v / 100) / 10 + ' Mbps';
    return Math.round(v) + ' Kbps';
  }
  function rsPct(v) { return !rsNum(v) ? '—' : (v > 0 && v < 0.1 ? '<0.1%' : Math.round(v * 10) / 10 + '%'); }
  function rsEsc(t) { return String(t).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); }
  function rsSummary(s) {
    var rtt = rsNum(s.rttMs) ? rsMs(s.rttMs) : null;
    if (s.quality === 'idle' || !rsNum(s.fps)) return rtt ? '静止 · ' + rtt : '静止';
    return Math.round(s.fps) + ' fps' + (rtt ? ' · ' + rtt : '');
  }
  function rsRows(s) {
    var sk = s.skipped || {};
    var parts = [['客户端', sk.client], ['网络', sk.network], ['被控端', sk.server]].filter(function (p) { return rsNum(p[1]); });
    var total = parts.length ? parts.reduce(function (a, p) { return a + p[1]; }, 0) : null;
    var top = parts.filter(function (p) { return p[1] >= 0.5; }).sort(function (a, b) { return b[1] - a[1]; })[0];
    var rows = [
      ['帧率', s.quality === 'idle' ? '画面静止' : (rsNum(s.fps) ? Math.round(s.fps) + ' fps' : '—')],
      [s.transport ? '延迟 · ' + String(s.transport).toUpperCase() : '延迟', rsMs(s.rttMs)],
      ['带宽', rsKbps(s.bandwidthKbps)],
      ['发送', rsKbps(s.sentKbps)],
      ['丢包', rsPct(s.lossPct)],
      ['画质', rsNum(s.frameQuality) ? String(Math.round(s.frameQuality)) : '—'],
      ['编码', rsMs(s.encodeMs)]
    ];
    if (s.resolution) rows.push(['分辨率', String(s.resolution).replace('x', '×')]);
    rows.push(['跳帧', rsNum(total) ? Math.round(total) + ' 帧/秒' + (top ? '，' + top[0] + '跟不上' : '') : '—', 'w']);
    return rows;
  }
  function initRemoteStats() {
    var btn = root.getElementById('rs');
    var pop = root.querySelector('.rsp');
    var bridge = window.__cosyeeLocalRemote;
    if (!btn || !pop || !bridge || OS !== 'windows') return;
    var timer = null;
    var last = null;
    function paint() {
      var list = last || [];
      var s = list[0];
      btn.hidden = !s;
      if (!s) { setOpen(false); return; }
      var more = list.length > 1 ? ' +' + (list.length - 1) : '';
      btn.querySelector('.rd').className = 'rd ' + s.quality;
      btn.querySelector('.rt').textContent = rsSummary(s) + more;
      var label = '正被远程桌面连着' + (s.clientIp ? '（来自 ' + s.clientIp + '）' : '') + '：连接质量' + RS_LABEL[s.quality] + '，' + rsSummary(s);
      btn.setAttribute('aria-label', label);
      btn.title = label;
      pop.innerHTML = '<div class="hd"><span class="tt">' + rsEsc('被远程中' + (s.clientIp ? ' · ' + s.clientIp : '')) + '</span>'
        + '<span class="gr ' + rsEsc(s.quality) + '"><span class="rd ' + rsEsc(s.quality) + '"></span>'
        + rsEsc(s.quality === 'idle' ? RS_LABEL.idle : '质量' + RS_LABEL[s.quality]) + '</span></div><dl>'
        + rsRows(s).map(function (r) { return '<div' + (r[2] ? ' class="' + r[2] + '"' : '') + '><dt>' + rsEsc(r[0]) + '</dt><dd>' + rsEsc(r[1]) + '</dd></div>'; }).join('')
        + '</dl>';
    }
    function setOpen(on) {
      pop.classList.toggle('open', on);
      btn.setAttribute('aria-expanded', String(on));
    }
    function poll() {
      timer = null;
      if (document.hidden) { timer = setTimeout(poll, RS_POLL_MS); return; }
      bridge.request('GET', '/api/remote/host/sessions').then(function (r) {
        // local_remote 返回 { status, body }（见 localremote.rs LocalRemoteReply）
        if (!r || r.status < 200 || r.status >= 300) throw new Error('HTTP ' + (r && r.status));
        var d = JSON.parse(r.body || '{}');
        if (!d || d.supported === false) { last = null; paint(); return; }
        last = Array.isArray(d.sessions) ? d.sessions : [];
        paint();
        timer = setTimeout(poll, RS_POLL_MS);
      }).catch(function () {
        // 旧服务端没有这个接口或本机服务没起：放慢重试
        last = null;
        paint();
        timer = setTimeout(poll, RS_IDLE_MS);
      });
    }
    btn.onclick = function () { setOpen(!pop.classList.contains('open')); };
    document.addEventListener('pointerdown', function (e) {
      if (!pop.classList.contains('open')) return;
      var path = e.composedPath ? e.composedPath() : [];
      if (path.indexOf(pop) < 0 && path.indexOf(btn) < 0) setOpen(false);
    }, true);
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && pop.classList.contains('open')) { setOpen(false); btn.focus(); }
    });
    document.addEventListener('visibilitychange', function () {
      if (!document.hidden && timer === null) poll();
    });
    poll();
  }

  function build() {
    host = document.createElement('cosyee-titlebar');
    root = host.attachShadow({ mode: 'open' });
    var html = '<style>' + CSS + '</style>'
      + '<div class="bar" data-tauri-drag-region="deep">'
      + '<button class="ib" id="m" aria-label="菜单" aria-haspopup="menu" aria-expanded="false" title="菜单">' + icon('menu') + '</button>'
      + '<span class="brand">' + LOGO + 'Cosyee</span>';
    // 工作台 | 管家：服务器列表页（isHome）没有会话，不放
    if (!isHome) {
      html += '<div class="mode" id="hubmode" role="radiogroup" aria-label="模式" data-mode="' + readMode() + '">'
        + '<span class="pill" aria-hidden="true"></span>'
        + '<button type="button" role="radio" data-m="work" aria-checked="' + (readMode() === 'work') + '">工作台</button>'
        + '<button type="button" role="radio" data-m="hub" aria-checked="' + (readMode() === 'hub') + '">管家</button>'
        + '</div>';
    }
    if (!isHome) {
      html += '<span class="sep">/</span>'
        + '<button class="crumb" id="c" aria-haspopup="menu" aria-expanded="false" title="' + location.origin + ' — 切换服务器">'
        + icon('server') + '<span></span>' + icon('swap').replace('<svg ', '<svg class="sw" ') + '</button>'
        + '<button class="nx" id="nx" hidden>' + icon('next') + '</button>';
    }
    html += '<div class="grow"></div>';
    if (!isHome) {
      html += '<button class="rs" id="rs" hidden aria-haspopup="dialog" aria-expanded="false"><span class="rd"></span><span class="rt"></span></button>';
    }
    // 右侧工具：两步验证、内置浏览器、每日签到、Tailscale、设计系统、安卓模拟器、语音用量、邮件、工具箱。页面（cosyee 网页）支持时才显示：页面加载后发 cosyee:browser-ready
    if (!isHome) {
      html += '<div class="tools" hidden>'
        + '<button class="ib" id="t" aria-label="两步验证" aria-pressed="false" title="两步验证">' + icon('twofa') + '</button>'
        + '<button class="ib" id="b" aria-label="内置浏览器" aria-pressed="false" title="内置浏览器 ' + BROWSER_KEY + '">' + icon('globe') + '</button>'
        + '<button class="ib" id="g" aria-label="GitHub" title="GitHub 项目主页">' + icon('github') + '</button>'
        + '<button class="ib" id="k" aria-label="每日签到" aria-pressed="false" title="每日签到" hidden>' + icon('checkin') + '<span class="dot" hidden></span></button>'
        + '<button class="ib" id="n" aria-label="Tailscale" aria-pressed="false" title="Tailscale" hidden>' + icon('tailnet') + '</button>'
        + '<button class="ib" id="d" aria-label="设计系统" aria-pressed="false" title="设计系统" hidden>' + icon('palette') + '</button>'
        + '<button class="ib" id="a" aria-label="安卓模拟器" aria-pressed="false" title="安卓模拟器" hidden>' + icon('android') + '</button>'
        + '<button class="ib" id="s" aria-label="语音用量" aria-pressed="false" aria-haspopup="dialog" title="语音用量" hidden>' + icon('waveform') + '<span class="dot" hidden></span></button>'
        + '<button class="ib" id="l" aria-label="邮件" aria-pressed="false" aria-haspopup="dialog" title="邮件" hidden>' + icon('mail') + '</button>'
        + '<button class="ib" id="r" aria-label="测试地址" aria-pressed="false" aria-haspopup="dialog" title="测试地址" hidden>' + icon('address') + '</button>'
        + '<button class="ib" id="x" aria-label="工具箱" aria-pressed="false" aria-haspopup="menu" aria-expanded="false" title="工具箱">' + icon('toolbox') + '<span class="dot" hidden></span></button>'
        + '</div>';
    }
    if (!mac) {
      html += '<div class="win">'
        + '<button class="wb" id="w-min" aria-label="最小化" title="最小化">' + WIN.min + '</button>'
        + '<button class="wb" id="w-max" aria-label="最大化" title="最大化">' + WIN.max + '</button>'
        + '<button class="wb close" id="w-close" aria-label="关闭" title="关闭">' + WIN.close + '</button>'
        + '</div>';
    }
    html += '</div>'
      + '<div class="menu" role="menu" aria-label="Cosyee"><span class="cap" aria-hidden="true"></span>'
      + '<button class="mi" role="menuitem" data-a="list">' + icon('list') + '服务器列表<span class="k">' + KEY + '</span></button>'
      + '<button class="mi" role="menuitem" data-a="reload">' + icon('reload') + '重新加载<span class="k">' + RELOAD_KEY + '</span></button>'
      + '<div class="hr" role="separator"></div>'
      + '<button class="mi danger" role="menuitem" data-a="stop">' + icon('power') + '停止本机服务</button>'
      + '</div>'
      + '<div class="menu sm" role="menu" aria-label="切换服务器"></div>'
      + '<div class="rsp" role="dialog" aria-label="远程桌面会话指标"></div>';
    root.innerHTML = html;
    bar = root.querySelector('.bar');
    menu = root.querySelector('.menu');
    smenu = root.querySelector('.sm');
    cap = root.querySelector('.cap');
    items = Array.prototype.slice.call(root.querySelectorAll('.mi'));
    var crumb = root.getElementById('c');
    if (crumb) {
      syncCrumb();
      crumb.onclick = function () {
        var rect = crumb.getBoundingClientRect();
        if (window.dispatchEvent(new CustomEvent('cosyee:servers-menu', {
          cancelable: true,
          detail: { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom }
        }))) toggleServers();
      };
      window.addEventListener('cosyee:servers-menu-state', function (e) {
        crumb.setAttribute('aria-expanded', String(!!(e.detail && e.detail.open)));
      });
      root.getElementById('nx').onclick = function () { toggleServers(false); goServer(nextServer()); };
      smenu.addEventListener('keydown', onServersKey);
    }
    root.getElementById('m').onclick = function () { toggle(); };
    var modeEl = root.getElementById('hubmode');
    if (modeEl) {
      var paintMode = function (m) {
        modeEl.setAttribute('data-mode', m);
        Array.prototype.forEach.call(modeEl.querySelectorAll('button[data-m]'), function (b) {
          b.setAttribute('aria-checked', String(b.getAttribute('data-m') === m));
        });
      };
      modeEl.onclick = function (e) {
        var b = e.target.closest ? e.target.closest('button[data-m]') : null;
        if (!b || b.getAttribute('data-m') === modeEl.getAttribute('data-mode')) return;
        var r = b.getBoundingClientRect();
        window.dispatchEvent(new CustomEvent('cosyee:mode', { detail: { mode: b.getAttribute('data-m'), x: r.left + r.width / 2, y: r.top + r.height / 2 } }));
      };
      window.addEventListener('cosyee:mode-state', function (e) {
        var m = e.detail && e.detail.mode;
        if (m === 'work' || m === 'hub') paintMode(m);
      });
    }
    var twoFaBtn = root.getElementById('t');
    if (twoFaBtn) {
      twoFaBtn.onclick = function () { window.dispatchEvent(new CustomEvent('cosyee:2fa')); };
      window.addEventListener('cosyee:2fa-state', function (e) {
        twoFaBtn.setAttribute('aria-pressed', String(!!(e.detail && e.detail.open)));
      });
    }
    var browserBtn = root.getElementById('b');
    if (browserBtn) {
      browserBtn.onclick = function () { window.dispatchEvent(new CustomEvent('cosyee:browser')); };
      var showTools = function () { browserBtn.parentNode.hidden = false; };
      if (window.__cosyeeBrowserReady) showTools();
      window.addEventListener('cosyee:browser-ready', showTools);
      window.addEventListener('cosyee:browser-state', function (e) {
        browserBtn.setAttribute('aria-pressed', String(!!(e.detail && e.detail.open)));
      });
    }
    // GitHub（g）：在内置浏览器面板打开项目主页（页面收下 cosyee:browser-open），没人收下时用系统浏览器
    var githubBtn = root.getElementById('g');
    if (githubBtn) {
      githubBtn.onclick = function () {
        var url = 'https://github.com/cosyeezz/cosyee';
        var ev = new CustomEvent('cosyee:browser-open', { detail: { url: url }, cancelable: true });
        if (window.dispatchEvent(ev) && typeof window.__cosyeeOpenExternal === 'function') window.__cosyeeOpenExternal(url);
      };
    }
    var checkinBtn = root.getElementById('k');
    var toolboxBtn = root.getElementById('x');
    // Tailscale（n）、设计系统（d）与安卓模拟器（a）：点按派发事件，页面回报打开状态
    var extraBtns = { tailnet: root.getElementById('n'), design: root.getElementById('d'), android: root.getElementById('a') };
    Object.keys(extraBtns).forEach(function (id) {
      var btn = extraBtns[id];
      if (!btn) return;
      btn.onclick = function () { window.dispatchEvent(new CustomEvent('cosyee:' + id)); };
      window.addEventListener('cosyee:' + id + '-state', function (e) {
        btn.setAttribute('aria-pressed', String(!!(e.detail && e.detail.open)));
      });
    });
    // 语音用量（s）：页面收下 cosyee:speech 就切换面板；旧页面不认这个事件时退回 cosyee:speech-usage（只打开）
    var speechBtn = root.getElementById('s');
    if (speechBtn) {
      speechBtn.onclick = function () {
        if (window.dispatchEvent(new CustomEvent('cosyee:speech', { cancelable: true }))) window.dispatchEvent(new CustomEvent('cosyee:speech-usage'));
      };
      window.addEventListener('cosyee:speech-state', function (e) {
        speechBtn.setAttribute('aria-pressed', String(!!(e.detail && e.detail.open)));
      });
    }
    // 邮件（l）：页面收下 cosyee:mail 就切换面板
    var mailBtn = root.getElementById('l');
    if (mailBtn) {
      mailBtn.onclick = function () { window.dispatchEvent(new CustomEvent('cosyee:mail')); };
      window.addEventListener('cosyee:mail-state', function (e) {
        mailBtn.setAttribute('aria-pressed', String(!!(e.detail && e.detail.open)));
      });
    }
    // 测试地址（r）：页面收下 cosyee:address 就切换面板
    var addressBtn = root.getElementById('r');
    if (addressBtn) {
      addressBtn.onclick = function () { window.dispatchEvent(new CustomEvent('cosyee:address')); };
      window.addEventListener('cosyee:address-state', function (e) {
        addressBtn.setAttribute('aria-pressed', String(!!(e.detail && e.detail.open)));
      });
    }
    initRemoteStats();
    if (checkinBtn) {
      checkinBtn.onclick = function () { window.dispatchEvent(new CustomEvent('cosyee:checkin')); };
      window.addEventListener('cosyee:checkin-state', function (e) {
        checkinBtn.setAttribute('aria-pressed', String(!!(e.detail && e.detail.open)));
      });
    }
    if (toolboxBtn) {
      var checkinDotEl = checkinBtn ? checkinBtn.querySelector('.dot') : null;
      var toolboxDotEl = toolboxBtn.querySelector('.dot');
      toolboxBtn.onclick = function () { window.dispatchEvent(new CustomEvent('cosyee:toolbox')); };
      var applyToolboxState = function (d) {
        if (!d) return;
        var isOpen = !!d.open;
        toolboxBtn.setAttribute('aria-pressed', String(isOpen));
        toolboxBtn.setAttribute('aria-expanded', String(isOpen));
        var p = d.placement;
        if (p) {
          if (twoFaBtn) twoFaBtn.hidden = !p.twofa;
          if (browserBtn) browserBtn.hidden = !p.browser;
          if (checkinBtn) checkinBtn.hidden = !p.checkin;
          if (extraBtns.tailnet) extraBtns.tailnet.hidden = !p.tailnet;
          if (extraBtns.design) extraBtns.design.hidden = !p.design;
          if (extraBtns.android) extraBtns.android.hidden = !p.android;
          if (speechBtn) speechBtn.hidden = !p.speech;
          if (mailBtn) mailBtn.hidden = !p.mail;
          if (addressBtn) addressBtn.hidden = !p.address;
        }
        // 顶栏顺序（工具箱托盘拖动调整）：按 order 依次排到 GitHub 按钮之前；旧页面不带 order 时保持原顺序
        if (Array.isArray(d.order)) {
          var byId = { twofa: twoFaBtn, browser: browserBtn, checkin: checkinBtn, tailnet: extraBtns.tailnet, design: extraBtns.design, android: extraBtns.android, speech: speechBtn, mail: mailBtn, address: addressBtn };
          var ghBtn = root.getElementById('g');
          if (ghBtn && ghBtn.parentNode) {
            d.order.forEach(function (id) {
              var b = byId[id];
              if (b && b.parentNode === ghBtn.parentNode) ghBtn.parentNode.insertBefore(b, ghBtn);
            });
          }
        }
        if (speechBtn) {
          var speechDotEl = speechBtn.querySelector('.dot');
          speechDotEl.hidden = !d.speechDot;
          speechBtn.title = d.speechDot ? '语音用量（有云端额度已停用）' : '语音用量';
        }
        var hasDot = !!d.checkinDot;
        var checkinInTop = !!(p && p.checkin);
        if (checkinDotEl) checkinDotEl.hidden = !(hasDot && checkinInTop);
        if (toolboxDotEl) toolboxDotEl.hidden = !(hasDot && !checkinInTop);
      };
      if (window.__cosyeeToolboxState) applyToolboxState(window.__cosyeeToolboxState);
      window.addEventListener('cosyee:toolbox-state', function (e) { applyToolboxState(e.detail); });
    }
    items.forEach(function (b, i) {
      b.addEventListener('pointerenter', function () { setHot(i); });
      b.onclick = function () { run(b.getAttribute('data-a')); };
    });
    menu.addEventListener('pointerleave', function () { setHot(-1); });
    menu.addEventListener('keydown', onMenuKey);
    if (!mac) {
      maxBtn = root.getElementById('w-max');
      root.getElementById('w-min').onclick = function () { win('minimize'); };
      maxBtn.onclick = function () { win('toggleMaximize'); };
      root.getElementById('w-close').onclick = function () { win('close'); };
      window.addEventListener('resize', syncMax);
      syncMax();
    }
  }

  function tauriWindow() {
    var T = window.__TAURI__;
    return T && T.window && T.window.getCurrentWindow ? T.window.getCurrentWindow() : null;
  }
  function win(op) {
    var w = tauriWindow();
    if (w) w[op]().catch(function () {});
  }
  var maxTimer = 0;
  function syncMax() {
    clearTimeout(maxTimer);
    maxTimer = setTimeout(function () {
      var w = tauriWindow();
      if (!w || !maxBtn) return;
      w.isMaximized().then(function (m) {
        maxBtn.innerHTML = m ? WIN.restore : WIN.max;
        maxBtn.title = m ? '向下还原' : '最大化';
        maxBtn.setAttribute('aria-label', maxBtn.title);
      }).catch(function () {});
    }, 60);
  }

  // ── 菜单 ──
  function isOpen() { return menu.classList.contains('open'); }
  function toggle(force) {
    var open = force === undefined ? !isOpen() : force;
    if (open && smenu) toggleServers(false);
    menu.classList.toggle('open', open);
    root.getElementById('m').setAttribute('aria-expanded', String(open));
    if (open) { setHot(0, true); items[0].focus({ preventScroll: true }); }
    else { setHot(-1); }
  }
  function run(a) {
    toggle(false);
    if (a === 'list') goList();
    else if (a === 'reload') location.reload();
    else if (a === 'stop') goList('&stop=1');
  }
  // ── 服务器切换下拉：列表由原生层在页面加载完后注入（window.__cosyeeServers，JSON 字符串） ──
  function servers() {
    try {
      var a = JSON.parse(window.__cosyeeServers || '[]');
      return Array.isArray(a) ? a.filter(function (s) { return s && typeof s.url === 'string'; }) : [];
    } catch (e) { return []; }
  }
  function esc(t) { return String(t).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); }
  function isLocalUrl(u) { return /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:|\/|$)/i.test(u); }
  function sameOrigin(u) { try { return new URL(u).origin === location.origin; } catch (e) { return false; } }
  function srvOpen() { return smenu.classList.contains('open'); }
  // tailnet 节点名单（原生层注入 window.__cosyeePeers：[{name, dns, ips, me}]），用来显示机器名、复制 IP
  function peers() {
    try {
      var a = JSON.parse(window.__cosyeePeers || '[]');
      return Array.isArray(a) ? a.filter(function (p) { return p && typeof p.name === 'string' && Array.isArray(p.ips); }) : [];
    } catch (e) { return []; }
  }
  function isIp(h) { return /^[\d.]+$/.test(h) || h.indexOf(':') >= 0; }
  function urlHost(u) { try { return new URL(u).hostname.replace(/^\[|\]$/g, '').toLowerCase(); } catch (e) { return ''; } }
  /** 地址对应的 tailnet 节点：IP 按地址匹配，机器名 / MagicDNS 名按名字匹配，本机地址对应这台设备自己 */
  function peerFor(host) {
    host = String(host || '').replace(/^\[|\]$/g, '').toLowerCase();
    if (!host) return null;
    var local = host === '127.0.0.1' || host === 'localhost' || host === '::1';
    var ps = peers();
    for (var i = 0; i < ps.length; i++) {
      var p = ps[i], dns = String(p.dns || '').toLowerCase();
      if (local ? p.me : (p.ips.indexOf(host) >= 0 || p.name.toLowerCase() === host || dns === host || dns.indexOf(host + '.') === 0)) return p;
    }
    return null;
  }
  /** 行上要复制的 IP：地址本身是 IP 就用它，否则用节点的 IPv4（没有再用 IPv6） */
  function copyIp(host, p) {
    if (host && isIp(host) && !/^(127\.|::1$)/.test(host)) return host;
    if (!p) return '';
    return p.ips.filter(function (ip) { return ip.indexOf(':') < 0; })[0] || p.ips[0] || '';
  }
  // 服务端网页多半是 http，不是安全上下文，没有 navigator.clipboard，退回 execCommand('copy')
  function copyText(text) {
    try {
      if (navigator.clipboard && window.isSecureContext) return navigator.clipboard.writeText(text).then(function () { return true; }, function () { return legacyCopy(text); });
    } catch (e) { /* 退回 */ }
    return Promise.resolve(legacyCopy(text));
  }
  function legacyCopy(text) {
    var back = root.activeElement, ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.cssText = 'position:fixed;top:0;left:-9999px;opacity:0';
    root.appendChild(ta);
    ta.select();
    var ok = false;
    try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
    ta.remove();
    if (back && back.focus) back.focus({ preventScroll: true });
    return ok;
  }
  function doCopy(btn) {
    var ip = btn.getAttribute('data-ip');
    copyText(ip).then(function (ok) {
      btn.classList.toggle('ok', !!ok);
      btn.innerHTML = icon(ok ? 'check' : 'copy');
      btn.title = ok ? '已复制 ' + ip : '复制失败';
      clearTimeout(btn._t);
      btn._t = setTimeout(function () {
        btn.classList.remove('ok');
        btn.innerHTML = icon('copy');
        btn.title = '复制 IP ' + ip;
      }, 1400);
    });
  }
  // 名称没改过（默认就是地址）时用机器名当标题；改过名就保留，机器名放到副标题
  function srvTitle(s) {
    var host = urlHost(s.url), p = peerFor(host);
    var named = s.name && s.name.toLowerCase() !== host;
    return named ? s.name : (p ? p.name : (s.name || s.url));
  }
  function renderServers() {
    var list = servers(), h = '';
    list.forEach(function (s, i) {
      var cur = sameOrigin(s.url), host = urlHost(s.url), p = peerFor(host), ip = copyIp(host, p);
      var title = srvTitle(s);
      var sub = (p && title !== p.name ? p.name + ' · ' : '') + s.url;
      h += '<div class="row' + (ip ? ' ip' : '') + '">'
        + '<button class="mi' + (cur ? ' cur' : '') + '" role="menuitemradio" aria-checked="' + cur + '" data-i="' + i + '"'
        + (ip ? ' data-ip="' + esc(ip) + '"' : '') + '>'
        + icon(isLocalUrl(s.url) ? 'server' : 'globe')
        + '<span class="t"><b>' + esc(title) + '</b><small>' + esc(sub) + '</small></span>'
        + (cur ? '<span class="ck">' + icon('check') + '</span>' : '') + '</button>'
        + (ip ? '<button class="cp" tabindex="-1" data-ip="' + esc(ip) + '" title="复制 IP ' + esc(ip) + '" aria-label="复制 IP ' + esc(ip) + '">' + icon('copy') + '</button>' : '')
        + '</div>';
    });
    if (!list.length) h += '<div class="none">还没有保存的服务器</div>';
    h += '<div class="hr" role="separator"></div>'
      + '<button class="mi" role="menuitem" data-a="list" style="height:34px">' + icon('list') + '管理服务器…<span class="k">' + KEY + '</span></button>';
    smenu.innerHTML = h;
    Array.prototype.forEach.call(smenu.querySelectorAll('.mi'), function (b) {
      b.onclick = function () {
        toggleServers(false);
        if (b.getAttribute('data-a') === 'list') return goList();
        goServer(list[Number(b.getAttribute('data-i'))]);
      };
    });
    Array.prototype.forEach.call(smenu.querySelectorAll('.cp'), function (b) {
      b.onclick = function (e) { e.stopPropagation(); doCopy(b); };
    });
  }
  function toggleServers(force) {
    var c = root.getElementById('c');
    if (!c) return;
    var open = force === undefined ? !srvOpen() : force;
    if (open) {
      toggle(false);
      renderServers();
      var r = c.getBoundingClientRect();
      smenu.style.left = Math.max(6, r.left) + 'px';
    }
    smenu.classList.toggle('open', open);
    c.setAttribute('aria-expanded', String(open));
    if (open) {
      var cur = smenu.querySelector('.mi.cur') || smenu.querySelector('.mi');
      if (cur) cur.focus({ preventScroll: true });
    }
  }
  function onServersKey(e) {
    var bs = Array.prototype.slice.call(smenu.querySelectorAll('.mi'));
    var i = bs.indexOf(root.activeElement);
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      var n = bs.length;
      bs[i < 0 ? 0 : (i + (e.key === 'ArrowDown' ? 1 : n - 1)) % n].focus({ preventScroll: true });
    } else if (e.key === 'Escape') {
      toggleServers(false);
      root.getElementById('c').focus();
    } else if (e.key === 'Tab') {
      toggleServers(false);
    } else if ((e.ctrlKey || e.metaKey) && (e.key === 'c' || e.key === 'C') && i >= 0 && bs[i].hasAttribute('data-ip')) {
      // 键盘选中某一行时 Ctrl/⌘+C 复制它的 IP
      e.preventDefault();
      var cp = bs[i].parentNode.querySelector('.cp');
      if (cp) doCopy(cp);
    }
  }
  // 页面加载完才收到列表 / 节点名单；下拉已经开着时就地刷新
  window.addEventListener('cosyee:servers', function () {
    if (!root) return;
    syncCrumb();
    if (!srvOpen()) return;
    var f = root.activeElement, at = f && f.getAttribute ? f.getAttribute('data-i') || f.getAttribute('data-a') : null;
    renderServers();
    var again = at && smenu.querySelector('.mi[data-i="' + at + '"],.mi[data-a="' + at + '"]');
    if (again) again.focus({ preventScroll: true });
  });

  function onMenuKey(e) {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      var n = items.length, i = hot < 0 ? 0 : (hot + (e.key === 'ArrowDown' ? 1 : n - 1)) % n;
      setHot(i);
      items[i].focus({ preventScroll: true });
    } else if (e.key === 'Escape') {
      toggle(false);
      root.getElementById('m').focus();
    } else if (e.key === 'Tab') {
      toggle(false);
    }
  }
  document.addEventListener('pointerdown', function (e) {
    if (!menu || e.composedPath().indexOf(host) >= 0) return;
    if (isOpen()) toggle(false);
    if (srvOpen()) toggleServers(false);
  }, true);
  window.addEventListener('blur', function () { if (menu && isOpen()) toggle(false); if (smenu && srvOpen()) toggleServers(false); });

  // 液态胶囊：切换时前沿先到、后沿跟上（沿移动方向拉长），到位后轻微回弹
  var capBox = null, capAnim = null;
  var reduce = matchMedia('(prefers-reduced-motion: reduce)');
  function setHot(i, instant) {
    if (hot >= 0 && items[hot]) items[hot].classList.remove('hot');
    hot = i;
    if (i < 0) { cap.classList.remove('on'); capBox = null; return; }
    var el = items[i];
    el.classList.add('hot');
    var to = { y: el.offsetTop, x: el.offsetLeft, w: el.offsetWidth, h: el.offsetHeight };
    var from = capBox;
    capBox = to;
    cap.style.width = to.w + 'px';
    cap.style.left = to.x + 'px';
    var end = 'translateY(' + to.y + 'px)';
    if (capAnim) capAnim.cancel();
    var wasOn = cap.classList.contains('on');
    cap.classList.add('on');
    if (!from || !wasOn || instant || reduce.matches || !cap.animate) {
      cap.style.height = to.h + 'px';
      cap.style.transform = end;
      return;
    }
    var down = to.y > from.y;
    var top = Math.min(from.y, to.y), span = Math.abs(to.y - from.y) + to.h;
    cap.style.height = to.h + 'px';
    cap.style.transform = end;
    capAnim = cap.animate([
      { transform: 'translateY(' + from.y + 'px)', height: from.h + 'px' },
      { transform: 'translateY(' + (down ? top + span * 0.18 : top) + 'px)', height: (span * 0.82) + 'px', offset: 0.42 },
      { transform: 'translateY(' + (to.y + (down ? 1.5 : -1.5)) + 'px)', height: to.h + 'px', offset: 0.78 },
      { transform: end, height: to.h + 'px' }
    ], { duration: 420, easing: 'cubic-bezier(.3,.7,.2,1)' });
  }

  // ── 主题兜底：页面没有设计变量时按亮度给标题栏定深浅 ──
  function syncTone() {
    if (host) host.setAttribute('data-tone', pageTheme());
  }

  function padStyle() {
    var s = document.getElementById('__cosyee_tb_style');
    if (s) return;
    s = document.createElement('style');
    s.id = '__cosyee_tb_style';
    s.textContent = 'html{--cosyee-titlebar-h:' + H + 'px;padding-top:' + H + 'px!important;box-sizing:border-box!important;scroll-padding-top:' + H + 'px}';
    (document.head || document.documentElement).appendChild(s);
  }

  function mount() {
    var rootEl = document.documentElement;
    if (!rootEl) return;
    rootEl.dataset.cosyeeTitlebar = '1';
    padStyle();
    if (!host) build();
    if (!host.isConnected) rootEl.appendChild(host);
    syncTone();
  }

  if (document.documentElement) mount();
  whenReady(function () {
    mount();
    // data-theme / class / style 变化（服务端网页切主题）时同步兜底色调
    new MutationObserver(syncTone).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'class', 'style'] });
    if (document.body) new MutationObserver(syncTone).observe(document.body, { attributes: true, attributeFilter: ['class', 'style'] });
  });
  window.addEventListener('load', mount);
})();
