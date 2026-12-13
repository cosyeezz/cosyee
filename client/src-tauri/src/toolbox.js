// 桌面客户端外壳的工具箱模块：注册表、布局持久化、顶栏按钮渲染、Shadow DOM 下拉（托盘 + 3 列格子 + 拖动 + FLIP + 右键菜单 + 键盘）与旧网页兼容层。
// 由 lib.rs shell_script() 拼接在 titlebar.js 之前注入，通过一次性全局 window.__cosyeeCreateToolbox 交给 titlebar.js 使用并随即清除。
(function () {
  'use strict';
  if (window.__cosyeeShell || window.top !== window) return;

  var MAX_TOPBAR = 5;
  var MAX_TOOLS = 32;
  var MAX_LIST = 64;
  var TOOL_ID_RE = /^[a-z0-9-]{1,32}$/;
  var LS_KEY = 'cz-client-toolbox-layout';
  var PH = '__ph';

  // 允许的 SVG 标签与属性白名单（DOMParser 清洗，去掉 on*、href、style 等）
  var SVG_TAGS = {
    svg: 1, path: 1, circle: 1, rect: 1, line: 1,
    polyline: 1, polygon: 1, g: 1, ellipse: 1
  };
  var SVG_ATTRS = {
    viewbox: 'viewBox',
    width: 'width',
    height: 'height',
    fill: 'fill',
    stroke: 'stroke',
    'stroke-width': 'stroke-width',
    'stroke-linecap': 'stroke-linecap',
    'stroke-linejoin': 'stroke-linejoin',
    'stroke-dasharray': 'stroke-dasharray',
    'stroke-dashoffset': 'stroke-dashoffset',
    'stroke-miterlimit': 'stroke-miterlimit',
    'stroke-opacity': 'stroke-opacity',
    'fill-opacity': 'fill-opacity',
    'fill-rule': 'fill-rule',
    'clip-rule': 'clip-rule',
    opacity: 'opacity',
    d: 'd',
    cx: 'cx',
    cy: 'cy',
    r: 'r',
    rx: 'rx',
    ry: 'ry',
    x: 'x',
    y: 'y',
    x1: 'x1',
    y1: 'y1',
    x2: 'x2',
    y2: 'y2',
    points: 'points',
    transform: 'transform'
  };

  function sanitizeSvg(raw) {
    if (typeof raw !== 'string' || !raw.trim()) return null;
    try {
      var parser = new DOMParser();
      var doc = parser.parseFromString(raw, 'image/svg+xml');
      if (doc.querySelector('parsererror')) return null;
      var srcRoot = doc.documentElement;
      if (!srcRoot || srcRoot.localName.toLowerCase() !== 'svg') return null;

      var copyNode = function (src) {
        var tag = src.localName ? src.localName.toLowerCase() : '';
        if (!SVG_TAGS[tag]) return null;
        var el = document.createElementNS('http://www.w3.org/2000/svg', tag);
        var attrs = src.attributes;
        for (var i = 0; i < attrs.length; i++) {
          var a = attrs[i];
          var lname = a.name.toLowerCase();
          if (lname.indexOf('on') === 0 || lname === 'href' || lname === 'xlink:href') continue;
          var canonical = SVG_ATTRS[lname];
          if (!canonical) continue;
          var val = a.value;
          if (/javascript:|url\s*\(/i.test(val)) continue;
          el.setAttribute(canonical, val);
        }
        for (var c = src.firstChild; c; c = c.nextSibling) {
          if (c.nodeType === 1) {
            var child = copyNode(c);
            if (child) el.appendChild(child);
          }
        }
        return el;
      };

      var clean = copyNode(srcRoot);
      if (!clean) return null;
      clean.setAttribute('aria-hidden', 'true');
      if (!clean.getAttribute('viewBox')) clean.setAttribute('viewBox', '0 0 24 24');
      return clean;
    } catch (e) {
      return null;
    }
  }

  function cloneIcon(svgNode, size) {
    if (!svgNode) return null;
    var n = svgNode.cloneNode(true);
    n.setAttribute('width', String(size));
    n.setAttribute('height', String(size));
    return n;
  }

  function isValidId(id) {
    return typeof id === 'string' && TOOL_ID_RE.test(id);
  }

  function uniqValidIds(list, limit) {
    var out = [];
    if (!Array.isArray(list)) return out;
    for (var i = 0; i < list.length; i++) {
      var id = list[i];
      if (!isValidId(id) || out.indexOf(id) >= 0) continue;
      out.push(id);
      if (out.length >= limit) break;
    }
    return out;
  }

  function normalizeLayout(raw, registeredIds) {
    var topbar = uniqValidIds(raw && raw.topbar, MAX_TOPBAR);
    var menu = uniqValidIds(raw && raw.menu, MAX_LIST);
    if (Array.isArray(registeredIds)) {
      for (var i = 0; i < registeredIds.length; i++) {
        var id = registeredIds[i];
        if (menu.indexOf(id) < 0 && menu.length < MAX_LIST) menu.push(id);
      }
    }
    return { topbar: topbar, menu: menu };
  }

  function sameLayout(a, b) {
    if (!a || !b) return false;
    return a.topbar.join(',') === b.topbar.join(',') && a.menu.join(',') === b.menu.join(',');
  }

  // 存储：有 __TAURI__ 时走 Rust 命令 toolbox_layout_get/set；否则（验证页）走 localStorage
  function hasTauriInvoke() {
    return !!(window.__TAURI__ && window.__TAURI__.core && window.__TAURI__.core.invoke);
  }

  function loadStoredLayout() {
    if (hasTauriInvoke()) {
      return window.__TAURI__.core.invoke('toolbox_layout_get').then(function (res) {
        if (res && typeof res === 'object' && Array.isArray(res.topbar)) {
          return {
            topbar: uniqValidIds(res.topbar, MAX_TOPBAR),
            menu: uniqValidIds(res.menu, MAX_LIST)
          };
        }
        return null;
      }).catch(function () { return null; });
    }
    try {
      var raw = localStorage.getItem(LS_KEY);
      if (raw) {
        var parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object' && Array.isArray(parsed.topbar)) {
          return Promise.resolve({
            topbar: uniqValidIds(parsed.topbar, MAX_TOPBAR),
            menu: uniqValidIds(parsed.menu, MAX_LIST)
          });
        }
      }
    } catch (e) { /* 忽略 */ }
    return Promise.resolve(null);
  }

  function saveStoredLayout(layout) {
    var clean = {
      topbar: uniqValidIds(layout.topbar, MAX_TOPBAR),
      menu: uniqValidIds(layout.menu, MAX_LIST)
    };
    if (hasTauriInvoke()) {
      window.__TAURI__.core.invoke('toolbox_layout_set', { layout: clean }).catch(function (e) {
        console.warn('[cosyeeToolbox] save layout failed:', e);
      });
      return;
    }
    try {
      localStorage.setItem(LS_KEY, JSON.stringify(clean));
    } catch (e) { /* 忽略 */ }
  }

  // 旧网页兼容层用的内置工具
  var LEGACY_ICONS = {
    twofa: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3.2 5.2 6v5.2c0 4.5 2.9 7.8 6.8 9.3 3.9-1.5 6.8-4.8 6.8-9.3V6z"/><circle cx="12" cy="10" r="2"/><path d="M12 12v4.2M12 14.5h1.8"/></svg>',
    browser: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="8.5"/><path d="M3.5 12h17M12 3.5c2.6 2.4 3.9 5.2 3.9 8.5s-1.3 6.1-3.9 8.5c-2.6-2.4-3.9-5.2-3.9-8.5S9.4 5.9 12 3.5z"/></svg>',
    checkin: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3.75" y="5.25" width="16.5" height="15" rx="2.7"/><path d="M8.25 3.15v3.75M15.75 3.15v3.75M3.75 10.5h16.5"/><path d="M8.7 15.3l2.25 2.25 4.35-4.5"/></svg>',
    tailnet: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><g fill="currentColor" stroke="none"><circle cx="4.5" cy="4.5" r="2.78" fill-opacity=".32"/><circle cx="12" cy="4.5" r="2.78" fill-opacity=".32"/><circle cx="19.5" cy="4.5" r="2.78" fill-opacity=".32"/><circle cx="4.5" cy="12" r="2.78" fill-opacity="1"/><circle cx="12" cy="12" r="2.78" fill-opacity="1"/><circle cx="19.5" cy="12" r="2.78" fill-opacity="1"/><circle cx="4.5" cy="19.5" r="2.78" fill-opacity=".32"/><circle cx="12" cy="19.5" r="2.78" fill-opacity="1"/><circle cx="19.5" cy="19.5" r="2.78" fill-opacity=".32"/></g></svg>',
    design: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3.3a8.7 8.7 0 1 0 0 17.4h1.2a2.1 2.1 0 0 0 2.1-2.1c0-.6-.2-1.1-.6-1.5a2 2 0 0 1 1.5-3.2h1.6A2.9 2.9 0 0 0 20.7 11c0-4.4-3.9-7.7-8.7-7.7z"/><circle cx="8.1" cy="9.9" r="1.05" fill="currentColor" stroke="none"/><circle cx="12" cy="7.65" r="1.05" fill="currentColor" stroke="none"/><circle cx="15.9" cy="9.9" r="1.05" fill="currentColor" stroke="none"/><circle cx="8.25" cy="14.4" r="1.05" fill="currentColor" stroke="none"/></svg>',
    android: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="6.4" y="2.6" width="11.2" height="18.8" rx="2.4"/><path d="M10.5 5.8h3"/><circle cx="12" cy="17.9" r=".7" fill="currentColor" stroke="none"/></svg>',
    speech: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3.75 10.5v3M7.9 6.75v10.5M12 3.75v16.5M16.1 7.5v9M20.25 10.2v3.6"/></svg>',
    mail: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3.5" y="5.5" width="17" height="13" rx="2.2"/><path d="M4.2 6.3 12 12l7.8-5.7"/></svg>',
    address: '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 2.7c-3.75 0-6.6 2.85-6.6 6.6 0 4.95 6.6 12 6.6 12s6.6-7.05 6.6-12c0-3.75-2.85-6.6-6.6-6.6Z"/><circle cx="12" cy="9.3" r="2.33"/></svg>',
    tasks: '<svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 2.4a5.6 5.6 0 105.1 3.3"/><path d="M13.6 2.9v2.9h-2.9M8 5.2V8l2 1.2"/></svg>',
    login: '<svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="5.6" cy="8.4" r="2.6"/><path d="M7.9 7.4L13.5 3.8M11.5 5.1l1.2 1.8M9.8 6.2l1.1 1.6"/></svg>'
  };

  var LEGACY_TOOLS = [
    { id: 'twofa', label: '两步验证', event: 'cosyee:2fa', stateEvent: 'cosyee:2fa-state', defaultVisible: true },
    { id: 'browser', label: '内置浏览器', event: 'cosyee:browser', stateEvent: 'cosyee:browser-state', defaultVisible: true },
    { id: 'checkin', label: '每日签到', event: 'cosyee:checkin', stateEvent: 'cosyee:checkin-state', defaultVisible: false },
    { id: 'tailnet', label: 'Tailscale', event: 'cosyee:tailnet', stateEvent: 'cosyee:tailnet-state', defaultVisible: false },
    { id: 'design', label: '设计系统', event: 'cosyee:design', stateEvent: 'cosyee:design-state', defaultVisible: false },
    { id: 'android', label: '安卓模拟器', event: 'cosyee:android', stateEvent: 'cosyee:android-state', defaultVisible: false },
    { id: 'speech', label: '语音用量', event: 'cosyee:speech', stateEvent: 'cosyee:speech-state', defaultVisible: false },
    { id: 'mail', label: '邮件', event: 'cosyee:mail', stateEvent: 'cosyee:mail-state', defaultVisible: false },
    { id: 'address', label: '测试地址', event: 'cosyee:address', stateEvent: 'cosyee:address-state', defaultVisible: false },
    { id: 'tasks', label: '定时任务', event: 'cosyee:tasks', stateEvent: 'cosyee:tasks-state', defaultVisible: false },
    { id: 'login', label: '登录态', event: 'cosyee:login', stateEvent: 'cosyee:login-state', defaultVisible: false }
  ];

  // Shadow DOM 内工具箱下拉 + 右键菜单 + 拖影样式（对齐 web/src/ui/toolbox/ToolboxMenu.css）
  var TOOLBOX_CSS = [
    ':host{',
    '  --tb-r-sm:var(--r-sm,6px);--tb-r-md:var(--r-md,10px);--tb-r-lg:var(--r-lg,14px);',
    '  --tb-border-strong:var(--border-strong,color-mix(in srgb,var(--_fg) 16%,transparent));',
    '  --tb-bg-elev:var(--bg-elev,var(--_menu));',
    '  --tb-blur:var(--mat-blur,blur(22px) saturate(1.4));',
    '  --tb-hi:var(--mat-hi,inset 0 1px 0 var(--_g-hi));',
    '  --tb-ease:var(--ease,cubic-bezier(.2,.8,.2,1));',
    '  --tb-ease-out:var(--ease-out,cubic-bezier(.16,1,.3,1));',
    '  --tb-track:color-mix(in srgb,var(--_fg) 4%,transparent);',
    '  --tb-slot-edge:color-mix(in srgb,var(--_fg) 16%,transparent);',
    '  --tb-tile:color-mix(in srgb,var(--_fg) 5%,transparent);',
    '  --tb-glass:color-mix(in srgb,var(--_fg) 7%,transparent);',
    '  --tb-glass-edge:color-mix(in srgb,var(--_fg) 10%,transparent);',
    '}',
    ':host([data-tone=light]){',
    '  --tb-glass:color-mix(in srgb,var(--tb-bg-elev) 90%,transparent);',
    '  --tb-glass-edge:color-mix(in srgb,var(--_fg) 8%,transparent);',
    '}',
    '.ib .dot.info{background:var(--_accent)}',
    '.tbox-pop{position:fixed;top:44px;right:12px;z-index:2147483647;width:272px;max-width:calc(100vw - 24px);',
    '  padding:8px;border-radius:var(--tb-r-lg);border:1px solid var(--tb-border-strong);',
    '  background:color-mix(in srgb,var(--_menu) 86%,transparent);',
    '  -webkit-backdrop-filter:var(--tb-blur);backdrop-filter:var(--tb-blur);',
    '  box-shadow:var(--tb-hi),0 2px 6px rgba(0,0,0,.14),0 20px 48px -12px rgba(0,0,0,.42);',
    '  color:var(--_fg);overflow:hidden;transform-origin:top right;user-select:none;-webkit-user-select:none;',
    '  opacity:0;transform:translateY(-4px) scale(.96);visibility:hidden;pointer-events:none;',
    '  transition:opacity 120ms cubic-bezier(.4,0,1,1),transform 120ms cubic-bezier(.4,0,1,1),visibility 0s linear 120ms}',
    ':host([data-tone=light]) .tbox-pop{background:color-mix(in srgb,var(--_menu) 92%,transparent);',
    '  box-shadow:inset 0 1px 0 rgba(255,255,255,.95),0 2px 8px rgba(20,18,15,.07),0 22px 48px -14px rgba(20,18,15,.18)}',
    '.tbox-pop.open{opacity:1;transform:none;visibility:visible;pointer-events:auto;',
    '  transition:opacity 180ms var(--tb-ease-out),transform 180ms var(--tb-ease-out),visibility 0s}',
    '.tbox-tray{display:flex;align-items:center;gap:10px;padding:6px 6px 6px 10px;border-radius:var(--tb-r-md);',
    '  background:var(--tb-track);transition:background-color 160ms var(--tb-ease),box-shadow 160ms var(--tb-ease),opacity 160ms var(--tb-ease)}',
    '.tbox-pop.is-dragging .tbox-tray{box-shadow:inset 0 0 0 1px var(--tb-slot-edge)}',
    '.tbox-tray.is-over{background:color-mix(in srgb,var(--_accent) 9%,transparent);',
    '  box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--_accent) 35%,transparent)!important}',
    '.tbox-tray.is-blocked{box-shadow:none!important;opacity:.7}',
    '.tbox-tray.is-blocked .tbox-tray-label{color:var(--_warn)}',
    '.tbox-tray-label{flex:none;font-size:11px;letter-spacing:.06em;color:var(--_fg3);white-space:nowrap;transition:color 160ms var(--tb-ease)}',
    '.tbox-tray-icons{display:flex;gap:4px;margin-left:auto}',
    '.tbox-slot{position:relative;display:inline-flex;align-items:center;justify-content:center;width:30px;height:30px;flex:none;padding:0;',
    '  border-radius:var(--tb-r-sm);border:1px solid var(--tb-glass-edge);background:var(--tb-glass);box-shadow:var(--tb-hi);',
    '  color:var(--_fg);cursor:pointer;touch-action:none;-webkit-touch-callout:none;',
    '  transition:transform 160ms cubic-bezier(.34,1.56,.64,1),background-color 120ms var(--tb-ease)}',
    '.tbox-slot:hover{background:color-mix(in srgb,var(--tb-glass) 70%,var(--_hover))}',
    '.tbox-slot:active{transform:scale(.92)}',
    '.tbox-slot:focus-visible{outline:1px solid var(--tb-border-strong);outline-offset:1px}',
    '.tbox-slot.is-active{box-shadow:var(--tb-hi),inset 0 0 0 1px var(--tb-border-strong)}',
    '.tbox-slot.is-empty{border:1px dashed var(--tb-slot-edge);background:transparent;box-shadow:none;cursor:default}',
    '.tbox-slot.is-ph{border:1px dashed color-mix(in srgb,var(--_accent) 45%,transparent);',
    '  background:color-mix(in srgb,var(--_accent) 8%,transparent);box-shadow:none}',
    '.tbox-grid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:2px;margin-top:8px}',
    '.tbox-cell{position:relative;display:flex;flex-direction:column;align-items:center;gap:6px;min-width:0;padding:10px 4px 8px;',
    '  border-radius:var(--tb-r-md);cursor:pointer;outline:none;touch-action:none;-webkit-touch-callout:none;',
    '  transition:background-color 120ms var(--tb-ease),transform 160ms cubic-bezier(.34,1.56,.64,1)}',
    '.tbox-pop:not(.is-dragging) .tbox-cell:hover,.tbox-cell:focus-visible{background:var(--_hover)}',
    '.tbox-cell:focus-visible{box-shadow:inset 0 0 0 1px var(--tb-border-strong)}',
    '.tbox-pop:not(.is-dragging) .tbox-cell:active{transform:scale(.96)}',
    '.tbox-tile{position:relative;display:inline-flex;align-items:center;justify-content:center;width:38px;height:38px;',
    '  border-radius:var(--tb-r-md);background:var(--tb-tile);color:var(--_fg2);transition:color 120ms var(--tb-ease)}',
    '.tbox-pop:not(.is-dragging) .tbox-cell:hover .tbox-tile,.tbox-cell.is-active .tbox-tile{color:var(--_fg)}',
    '.tbox-cell.is-active .tbox-tile{box-shadow:inset 0 0 0 1px var(--tb-border-strong)}',
    '.tbox-cell.is-ph .tbox-tile{background:color-mix(in srgb,var(--_accent) 8%,transparent);',
    '  box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--_accent) 40%,transparent)}',
    '.tbox-name{max-width:100%;font-size:11px;line-height:1.3;padding-block:1px 2px;color:var(--_fg2);text-align:center;',
    '  white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
    '.tbox-pop:not(.is-dragging) .tbox-cell:hover .tbox-name{color:var(--_fg)}',
    '.tbox-dot{position:absolute;top:3px;right:3px;width:6px;height:6px;border-radius:999px;background:var(--_warn);',
    '  box-shadow:0 0 0 1.5px var(--_menu);pointer-events:none}',
    '.tbox-dot.info{background:var(--_accent)}',
    '.tbox-tile .tbox-dot{top:5px;right:5px}',
    '.tbox-foot{padding:8px 4px 0;font-size:11px;color:var(--_fg3);line-height:1.4}',
    '.tbox-ghost{position:fixed;z-index:2147483647;display:inline-flex;align-items:center;justify-content:center;width:42px;height:42px;',
    '  border-radius:var(--tb-r-md);border:1px solid var(--tb-glass-edge);background:color-mix(in srgb,var(--_menu) 80%,transparent);',
    '  -webkit-backdrop-filter:var(--tb-blur);backdrop-filter:var(--tb-blur);color:var(--_fg);',
    '  box-shadow:var(--tb-hi),var(--_shadow);transform:translate(-50%,-50%) scale(1.04) rotate(-2deg);pointer-events:none;',
    '  transition:width 160ms var(--tb-ease-out),height 160ms var(--tb-ease-out),border-radius 160ms var(--tb-ease-out),opacity 160ms var(--tb-ease)}',
    '.tbox-ghost[hidden]{display:none}',
    '.tbox-ghost.is-slot{width:32px;height:32px;border-radius:var(--tb-r-sm)}',
    '.tbox-ghost.is-out{opacity:.55}',
    '.tbox-ctx{position:fixed;z-index:2147483647;min-width:168px;padding:4px;border-radius:var(--tb-r-md);',
    '  border:1px solid var(--tb-border-strong);background:color-mix(in srgb,var(--_menu) 92%,transparent);',
    '  -webkit-backdrop-filter:var(--tb-blur);backdrop-filter:var(--tb-blur);',
    '  box-shadow:var(--tb-hi),var(--_shadow);color:var(--_fg);user-select:none;-webkit-user-select:none}',
    '.tbox-ctx[hidden]{display:none}',
    '.tbox-ctx-item{display:flex;align-items:center;gap:8px;width:100%;min-height:30px;padding:0 9px;border-radius:var(--tb-r-sm);',
    '  font-size:12px;color:var(--_fg2);text-align:left;cursor:pointer;transition:background-color 100ms,color 100ms}',
    '.tbox-ctx-item:hover:not(:disabled),.tbox-ctx-item:focus-visible:not(:disabled){background:var(--_hover);color:var(--_fg);outline:none}',
    '.tbox-ctx-item:disabled{opacity:.48;cursor:not-allowed}',
    '.tbox-ctx-item svg{flex:none;color:var(--_fg3)}',
    '.tbox-ctx-item:hover:not(:disabled) svg{color:var(--_fg)}',
    '.tbox-ctx-note{margin-left:auto;padding-left:10px;font-size:11px;color:var(--_fg3);white-space:nowrap}',
    '@media (prefers-reduced-motion:reduce){.tbox-pop,.tbox-pop *,.tbox-ghost{transition-duration:.01ms!important}}'
  ].join('\n');

  function reduceMotion() {
    if (document.documentElement && document.documentElement.dataset && document.documentElement.dataset.motion === 'reduce') return true;
    try { return matchMedia('(prefers-reduced-motion: reduce)').matches; } catch (e) { return false; }
  }

  window.__cosyeeCreateToolbox = function (opts) {
    var host = opts.host;
    var root = opts.root;
    var toolsEl = opts.toolsEl;
    var ghBtn = opts.ghBtn;
    var tbBtn = opts.tbBtn;
    var closeOtherMenus = opts.closeOtherMenus || function () {};
    var browserKey = opts.browserKey || '';

    // 注入工具箱专用样式
    var styleEl = document.createElement('style');
    styleEl.textContent = TOOLBOX_CSS;
    root.appendChild(styleEl);

    // 创建下拉 DOM、拖影、右键菜单
    var popEl = document.createElement('div');
    popEl.className = 'tbox-pop';
    popEl.setAttribute('role', 'menu');
    popEl.setAttribute('aria-label', '工具箱');
    popEl.innerHTML = '<div class="tbox-tray"><span class="tbox-tray-label">顶栏</span><div class="tbox-tray-icons"></div></div>'
      + '<div class="tbox-grid"></div>'
      + '<div class="tbox-foot">拖动图标：放进顶栏、取下或换位置</div>';
    root.appendChild(popEl);

    var trayEl = popEl.querySelector('.tbox-tray');
    var trayLabelEl = popEl.querySelector('.tbox-tray-label');
    var trayIconsEl = popEl.querySelector('.tbox-tray-icons');
    var gridEl = popEl.querySelector('.tbox-grid');

    var ghostEl = document.createElement('div');
    ghostEl.className = 'tbox-ghost';
    ghostEl.hidden = true;
    ghostEl.setAttribute('aria-hidden', 'true');
    root.appendChild(ghostEl);

    var ctxEl = document.createElement('div');
    ctxEl.className = 'tbox-ctx';
    ctxEl.setAttribute('role', 'menu');
    ctxEl.hidden = true;
    root.appendChild(ctxEl);

    // ── 核心状态 ──
    var registered = false;
    var tools = [];            // ToolDesc[] (清洗后)
    var toolById = {};         // id -> tool
    var toolStates = {};       // id -> { active: boolean, dot: 'warn'|'info'|null }
    var topbarButtons = {};    // id -> HTMLButtonElement (动态创建的顶栏按钮)

    var storedLoaded = false;
    var storedLayout = null;
    var pendingInitial = null;
    var layout = { topbar: [], menu: [] };

    var open = false;
    var drag = null;
    var ctx = null;
    var suppressClick = false;
    var lastPointer = { type: 'mouse', at: 0 };
    var lastRenderKey = '';
    var prevFlipRects = null;
    var seedFlipRects = {};

    // ── 兼容层状态 ──
    var compatActive = false;
    var compatTimer = 0;
    var compatReady = false;
    var sawLegacyEvent = false;
    var legacyToolboxState = null;
    var legacyPressed = {};    // id -> boolean
    var legacyButtons = {};    // id -> HTMLButtonElement

    // 预先异步加载客户端持久化的布局
    loadStoredLayout().then(function (loaded) {
      storedLoaded = true;
      storedLayout = loaded;
      if (!registered) return;
      reconcileLayout();
      renderTopbar();
      if (open) renderPopover(false);
    });

    function defaultLayoutForTools() {
      var top = [];
      var menu = [];
      for (var i = 0; i < tools.length; i++) {
        var t = tools[i];
        menu.push(t.id);
        if (t.defaultTopbar && top.length < MAX_TOPBAR) top.push(t.id);
      }
      return { topbar: top, menu: menu };
    }

    function registeredIds() {
      return tools.map(function (t) { return t.id; });
    }

    function reconcileLayout() {
      var ids = registeredIds();
      if (storedLoaded) {
        if (storedLayout) {
          layout = normalizeLayout(storedLayout, ids);
        } else if (pendingInitial) {
          layout = normalizeLayout(pendingInitial, ids);
          storedLayout = { topbar: layout.topbar.slice(), menu: layout.menu.slice() };
          saveStoredLayout(storedLayout);
        } else {
          layout = normalizeLayout(defaultLayoutForTools(), ids);
        }
      } else {
        // 异步加载未返回前先按 initialLayout 或 defaultTopbar 渲染
        layout = normalizeLayout(pendingInitial || defaultLayoutForTools(), ids);
      }
    }

    function updateLayout(next) {
      var clean = normalizeLayout(next, registeredIds());
      if (sameLayout(clean, layout)) return;
      layout = clean;
      storedLayout = { topbar: clean.topbar.slice(), menu: clean.menu.slice() };
      storedLoaded = true;
      saveStoredLayout(storedLayout);
      renderTopbar();
      if (open) renderPopover(true);
    }

    function safeSelect(id) {
      var t = toolById[id];
      if (!t || typeof t.onSelect !== 'function') return;
      try {
        t.onSelect();
      } catch (err) {
        console.warn('[cosyeeToolbox] onSelect error for "' + id + '":', err);
      }
    }

    function dotOf(id) {
      var st = toolStates[id];
      return st ? st.dot : null;
    }

    function activeOf(id) {
      var st = toolStates[id];
      return !!(st && st.active);
    }

    // 工具箱入口 #x 的提示点 = 不在顶栏的工具里有 dot 的那些
    function syncToolboxEntryDot() {
      var dotEl = tbBtn.querySelector('.dot');
      if (!dotEl) return;
      if (compatActive) return; // 兼容层由 applyLegacyToolboxState 管理
      var topSet = {};
      for (var i = 0; i < layout.topbar.length; i++) topSet[layout.topbar[i]] = 1;
      var kind = null;
      for (var j = 0; j < tools.length; j++) {
        var id = tools[j].id;
        if (topSet[id]) continue;
        var d = dotOf(id);
        if (d === 'warn') { kind = 'warn'; break; }
        if (d === 'info' && !kind) kind = 'info';
      }
      dotEl.hidden = !kind;
      dotEl.classList.toggle('info', kind === 'info');
    }

    function clearDynamicButtons() {
      var nodes = toolsEl.querySelectorAll('button[data-tool-id]');
      for (var i = 0; i < nodes.length; i++) nodes[i].remove();
      topbarButtons = {};
      legacyButtons = {};
    }

    function createTopbarBtn(id, label, svgNode, onClick) {
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'ib';
      btn.setAttribute('data-tool-id', id);
      btn.setAttribute('aria-label', label);
      btn.setAttribute('aria-pressed', String(activeOf(id)));
      btn.title = label;
      var ic = cloneIcon(svgNode, 16);
      if (ic) btn.appendChild(ic);
      var dot = document.createElement('span');
      dot.className = 'dot';
      var d = dotOf(id);
      dot.hidden = !d;
      if (d === 'info') dot.classList.add('info');
      btn.appendChild(dot);
      btn.onclick = onClick;
      return btn;
    }

    function renderTopbar() {
      if (!registered) return;
      clearDynamicButtons();
      toolsEl.hidden = tools.length === 0;
      for (var i = 0; i < layout.topbar.length; i++) {
        var id = layout.topbar[i];
        var t = toolById[id];
        if (!t) continue;
        (function (tool) {
          var btn = createTopbarBtn(tool.id, tool.label, tool.svgNode, function () {
            safeSelect(tool.id);
          });
          toolsEl.insertBefore(btn, ghBtn);
          topbarButtons[tool.id] = btn;
        })(t);
      }
      syncToolboxEntryDot();
    }

    function syncSingleState(id) {
      if (!registered) return;
      var btn = topbarButtons[id];
      var active = activeOf(id);
      var dot = dotOf(id);
      if (btn) {
        btn.setAttribute('aria-pressed', String(active));
        var dEl = btn.querySelector('.dot');
        if (dEl) {
          dEl.hidden = !dot;
          dEl.classList.toggle('info', dot === 'info');
        }
      }
      syncToolboxEntryDot();
      if (open) {
        var slot = trayIconsEl.querySelector('[data-toolbox-slot="' + id + '"]');
        if (slot) {
          slot.classList.toggle('is-active', active);
          syncItemDot(slot, dot);
        }
        var cell = gridEl.querySelector('[data-toolbox-cell="' + id + '"]');
        if (cell) {
          cell.classList.toggle('is-active', active);
          var tile = cell.querySelector('.tbox-tile');
          if (tile) syncItemDot(tile, dot);
        }
      }
    }

    function syncItemDot(container, dot) {
      var existing = container.querySelector('.tbox-dot');
      if (!dot) {
        if (existing) existing.remove();
        return;
      }
      if (!existing) {
        existing = document.createElement('span');
        existing.className = 'tbox-dot';
        existing.setAttribute('aria-hidden', 'true');
        container.appendChild(existing);
      }
      existing.classList.toggle('info', dot === 'info');
    }

    // ── 下拉打开/关闭与定位 ──
    function positionPopover() {
      var r = tbBtn.getBoundingClientRect();
      var vw = window.innerWidth || 1280;
      var popW = Math.min(272, vw - 24);
      var top = Math.round(r.bottom + 6);
      var right = Math.max(12, Math.round(vw - r.right));
      if (vw - right - popW < 12) right = Math.max(12, vw - popW - 12);
      popEl.style.top = top + 'px';
      popEl.style.right = right + 'px';
    }

    function setOpen(next) {
      if (compatActive) return;
      var want = !!next;
      if (want === open) return;
      if (want) closeOtherMenus();
      open = want;
      tbBtn.setAttribute('aria-pressed', String(open));
      tbBtn.setAttribute('aria-expanded', String(open));
      if (open) {
        positionPopover();
        prevFlipRects = null;
        lastRenderKey = '';
        renderPopover(false);
        popEl.classList.add('open');
      } else {
        closeCtx();
        endDrag(false);
        popEl.classList.remove('open');
        prevFlipRects = null;
        lastRenderKey = '';
      }
    }

    // ── FLIP 与下拉渲染 ──
    function snapshotFlip() {
      var map = {};
      var els = popEl.querySelectorAll('[data-flip]');
      for (var i = 0; i < els.length; i++) {
        var el = els[i];
        map[el.getAttribute('data-flip')] = el.getBoundingClientRect();
      }
      return map;
    }

    function runFlip(prev) {
      var reduce = reduceMotion();
      var next = {};
      var els = popEl.querySelectorAll('[data-flip]');
      for (var i = 0; i < els.length; i++) {
        var el = els[i];
        var id = el.getAttribute('data-flip');
        var r = el.getBoundingClientRect();
        next[id] = r;
        if (!prev || reduce || typeof el.animate !== 'function') continue;
        var p = seedFlipRects[id] || prev[id];
        if (p) {
          var dx = p.left + p.width / 2 - (r.left + r.width / 2);
          var dy = p.top + p.height / 2 - (r.top + r.height / 2);
          var s = r.width > 0 ? p.width / r.width : 1;
          if (Math.abs(dx) > 0.5 || Math.abs(dy) > 0.5 || Math.abs(s - 1) > 0.01) {
            el.animate([
              { transform: 'translate(' + dx + 'px, ' + dy + 'px) scale(' + s + ')' },
              { transform: 'none' }
            ], { duration: 260, easing: 'cubic-bezier(.2, .8, .2, 1)' });
          }
        } else {
          el.animate([
            { opacity: 0, transform: 'scale(.6)' },
            { opacity: 1, transform: 'none' }
          ], { duration: 220, easing: 'cubic-bezier(.34, 1.56, .64, 1)' });
        }
      }
      seedFlipRects = {};
      prevFlipRects = next;
    }

    function visibleTopbarIds() {
      return layout.topbar.filter(function (id) { return !!toolById[id]; });
    }

    function canEnterTray(d) {
      return d.from === 'tray' || layout.topbar.length < MAX_TOPBAR;
    }

    function renderPopover(animateFlip) {
      var topbar = visibleTopbarIds();
      var effTarget = drag ? (drag.target || drag.from) : null;
      var effIndex = drag ? (drag.target ? drag.index : drag.fromIndex) : -1;

      var trayIds = topbar.filter(function (id) { return !drag || id !== drag.id; });
      if (drag && effTarget === 'tray') {
        trayIds.splice(Math.min(Math.max(0, effIndex), trayIds.length), 0, PH);
      }

      var topSet = {};
      for (var i = 0; i < topbar.length; i++) topSet[topbar[i]] = 1;
      var gridBase = layout.menu.filter(function (id) { return !!toolById[id] && !topSet[id]; });
      var gridIds = gridBase.filter(function (id) { return !drag || id !== drag.id; });
      if (drag && effTarget === 'grid') {
        var at = drag.target === 'grid' ? drag.index : gridBase.indexOf(drag.id);
        gridIds.splice(Math.max(0, Math.min(at, gridIds.length)), 0, PH);
      }

      var trayBlocked = !!(drag && drag.from === 'grid' && !canEnterTray(drag));
      popEl.classList.toggle('is-dragging', !!drag);
      trayEl.classList.toggle('is-over', !!(drag && effTarget === 'tray' && drag.from === 'grid'));
      trayEl.classList.toggle('is-blocked', trayBlocked);
      trayLabelEl.textContent = trayBlocked ? ('最多 ' + MAX_TOPBAR + ' 个') : '顶栏';

      var key = trayIds.join(',') + '|' + gridIds.join(',');
      if (key === lastRenderKey && lastRenderKey !== '') return;

      var prev = animateFlip ? (prevFlipRects || snapshotFlip()) : null;
      lastRenderKey = key;

      // 渲染托盘
      trayIconsEl.innerHTML = '';
      for (var ti = 0; ti < trayIds.length; ti++) {
        var tid = trayIds[ti];
        if (tid === PH) {
          var phSlot = document.createElement('span');
          phSlot.className = 'tbox-slot is-ph';
          phSlot.setAttribute('data-toolbox-slot', PH);
          phSlot.setAttribute('aria-hidden', 'true');
          trayIconsEl.appendChild(phSlot);
          continue;
        }
        var tt = toolById[tid];
        var slot = document.createElement('button');
        slot.type = 'button';
        slot.className = 'tbox-slot' + (activeOf(tid) ? ' is-active' : '');
        slot.setAttribute('data-flip', tid);
        slot.setAttribute('data-toolbox-slot', tid);
        slot.setAttribute('role', 'menuitem');
        slot.title = tt.label + '（拖回下方取下）';
        slot.setAttribute('aria-label', tt.label + '，在顶栏');
        var sic = cloneIcon(tt.svgNode, 15);
        if (sic) slot.appendChild(sic);
        syncItemDot(slot, dotOf(tid));
        bindItemEvents(slot, tid, 'tray');
        trayIconsEl.appendChild(slot);
      }
      var emptyCount = Math.max(0, MAX_TOPBAR - trayIds.length);
      for (var ei = 0; ei < emptyCount; ei++) {
        var emptySlot = document.createElement('span');
        emptySlot.className = 'tbox-slot is-empty';
        emptySlot.setAttribute('aria-hidden', 'true');
        trayIconsEl.appendChild(emptySlot);
      }

      // 渲染 3 列格子
      gridEl.innerHTML = '';
      for (var gi = 0; gi < gridIds.length; gi++) {
        var gid = gridIds[gi];
        if (gid === PH) {
          var phCell = document.createElement('div');
          phCell.className = 'tbox-cell is-ph';
          phCell.setAttribute('data-toolbox-cell', PH);
          phCell.setAttribute('aria-hidden', 'true');
          phCell.innerHTML = '<span class="tbox-tile"></span><span class="tbox-name">&nbsp;</span>';
          gridEl.appendChild(phCell);
          continue;
        }
        var gt = toolById[gid];
        var cell = document.createElement('div');
        cell.className = 'tbox-cell' + (activeOf(gid) ? ' is-active' : '');
        cell.setAttribute('data-flip', gid);
        cell.setAttribute('data-toolbox-cell', gid);
        cell.setAttribute('role', 'menuitem');
        cell.tabIndex = 0;
        cell.title = gt.label + '（拖到上方放进顶栏）';
        var tile = document.createElement('span');
        tile.className = 'tbox-tile';
        var gic = cloneIcon(gt.svgNode, 18);
        if (gic) tile.appendChild(gic);
        syncItemDot(tile, dotOf(gid));
        var nameEl = document.createElement('span');
        nameEl.className = 'tbox-name';
        nameEl.textContent = gt.label;
        cell.appendChild(tile);
        cell.appendChild(nameEl);
        bindItemEvents(cell, gid, 'grid');
        gridEl.appendChild(cell);
      }

      runFlip(prev);
    }

    function bindItemEvents(el, id, zone) {
      el.addEventListener('pointerdown', function (e) { onItemPointerDown(e, id, zone); });
      el.addEventListener('click', function () {
        if (suppressClick) { suppressClick = false; return; }
        safeSelect(id);
        setOpen(false);
      });
      el.addEventListener('contextmenu', function (e) { openCtx(e, id, el); });
      el.addEventListener('keydown', function (e) {
        if (e.target !== el) return;
        if (e.key === 'ContextMenu' || (e.key === 'F10' && e.shiftKey)) {
          openCtx(e, id, el);
        } else if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          safeSelect(id);
          setOpen(false);
        }
      });
    }

    // ── 拖动与 hitTest（使用 offsetLeft / offsetTop，不受 FLIP transform 影响） ──
    function hitTest(d, x, y) {
      var within = function (r, p) {
        return x >= r.left - p && x <= r.right + p && y >= r.top - p && y <= r.bottom + p;
      };
      var pr = popEl.getBoundingClientRect();
      var px = x - pr.left - popEl.clientLeft;
      var py = y - pr.top - popEl.clientTop;

      var queryItems = function (container, attr) {
        var all = container.querySelectorAll('[' + attr + ']');
        var list = [];
        for (var i = 0; i < all.length; i++) {
          var v = all[i].getAttribute(attr);
          if (v !== d.id && v !== PH) list.push(all[i]);
        }
        return list;
      };

      if (within(trayEl.getBoundingClientRect(), 10) && canEnterTray(d)) {
        var slots = queryItems(trayEl, 'data-toolbox-slot');
        var sIdx = 0;
        for (var i = 0; i < slots.length; i++) {
          if (slots[i].offsetLeft + slots[i].offsetWidth / 2 < px) sIdx++;
        }
        return { id: d.id, from: d.from, fromIndex: d.fromIndex, x: x, y: y, target: 'tray', index: sIdx };
      }

      if (within(gridEl.getBoundingClientRect(), 6)) {
        var cells = queryItems(gridEl, 'data-toolbox-cell');
        var gIdx = 0;
        for (var j = 0; j < cells.length; j++) {
          var n = cells[j];
          var top = n.offsetTop;
          var bottom = top + n.offsetHeight;
          if (bottom < py || (top <= py && py <= bottom && n.offsetLeft + n.offsetWidth / 2 < px)) gIdx++;
        }
        return { id: d.id, from: d.from, fromIndex: d.fromIndex, x: x, y: y, target: 'grid', index: gIdx };
      }

      return { id: d.id, from: d.from, fromIndex: d.fromIndex, x: x, y: y, target: null, index: d.index };
    }

    function updateGhost(d) {
      if (!d) {
        ghostEl.hidden = true;
        ghostEl.innerHTML = '';
        return;
      }
      var effTarget = d.target || d.from;
      var isSlot = effTarget === 'tray';
      ghostEl.hidden = false;
      ghostEl.style.left = d.x + 'px';
      ghostEl.style.top = d.y + 'px';
      ghostEl.classList.toggle('is-slot', isSlot);
      ghostEl.classList.toggle('is-out', !d.target);
      var wantSize = isSlot ? '15' : '18';
      var curSvg = ghostEl.querySelector('svg');
      if (!curSvg || curSvg.getAttribute('width') !== wantSize) {
        ghostEl.innerHTML = '';
        var t = toolById[d.id];
        if (t) {
          var ic = cloneIcon(t.svgNode, Number(wantSize));
          if (ic) ghostEl.appendChild(ic);
        }
      }
    }

    function commitDrag(d, ghostRect) {
      if (!d.target) return;
      // 保留当前页面未登记但在布局里的 id
      var hiddenTop = layout.topbar.filter(function (x) { return !toolById[x]; });
      var pins = layout.topbar.filter(function (x) { return !!toolById[x] && x !== d.id; });
      var menu = layout.menu.slice();
      if (d.target === 'tray') {
        pins.splice(Math.min(Math.max(0, d.index), pins.length), 0, d.id);
      } else {
        var visible = menu.filter(function (x) { return !!toolById[x] && x !== d.id && pins.indexOf(x) < 0; });
        var before = visible[d.index];
        menu = menu.filter(function (x) { return x !== d.id; });
        var pos = before ? menu.indexOf(before) : menu.length;
        menu.splice(pos < 0 ? menu.length : pos, 0, d.id);
      }
      var next = { topbar: pins.concat(hiddenTop), menu: menu };
      if (sameLayout(next, layout)) return;
      if (ghostRect) seedFlipRects[d.id] = ghostRect;
      updateLayout(next);
    }

    var activeDragCleanup = null;
    function endDrag(doCommit) {
      if (activeDragCleanup) {
        activeDragCleanup();
        activeDragCleanup = null;
      }
      if (drag) {
        var cur = drag;
        var gRect = doCommit && !ghostEl.hidden ? ghostEl.getBoundingClientRect() : null;
        drag = null;
        updateGhost(null);
        if (doCommit) {
          suppressClick = true;
          commitDrag(cur, gRect);
        }
        if (open) renderPopover(true);
      }
    }

    function onItemPointerDown(e, id, from) {
      lastPointer = { type: e.pointerType || 'mouse', at: Date.now() };
      suppressClick = false;
      if (e.button !== 0) return;
      var sx = e.clientX;
      var sy = e.clientY;
      var touch = e.pointerType && e.pointerType !== 'mouse';
      var fromIndex = from === 'tray' ? visibleTopbarIds().indexOf(id) : 0;
      var started = false;
      var timer = 0;

      var begin = function (x, y) {
        if (started || !open) return;
        started = true;
        closeCtx();
        drag = hitTest({ id: id, from: from, fromIndex: fromIndex, x: x, y: y, target: from, index: fromIndex }, x, y);
        updateGhost(drag);
        renderPopover(true);
        if (touch && navigator.vibrate) try { navigator.vibrate(8); } catch (err) {}
      };

      var onMove = function (ev) {
        if (!started) {
          var dist = Math.hypot(ev.clientX - sx, ev.clientY - sy);
          if (touch) {
            if (dist > 8) cleanup();
            return;
          }
          if (dist > 4) begin(ev.clientX, ev.clientY);
          return;
        }
        ev.preventDefault();
        drag = hitTest(drag, ev.clientX, ev.clientY);
        updateGhost(drag);
        renderPopover(true);
      };

      var onUp = function () {
        if (started) {
          endDrag(true);
        } else {
          cleanup();
        }
      };

      var onCancel = function () {
        if (started) {
          endDrag(false);
        } else {
          cleanup();
        }
      };

      var cleanup = function () {
        clearTimeout(timer);
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onCancel);
        if (activeDragCleanup === cleanup) activeDragCleanup = null;
      };

      activeDragCleanup = cleanup;
      if (touch) timer = setTimeout(function () { begin(sx, sy); }, 280);
      window.addEventListener('pointermove', onMove, { passive: false });
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onCancel);
    }

    // ── 右键菜单 ──
    function closeCtx() {
      if (!ctx) return;
      ctx = null;
      ctxEl.hidden = true;
      ctxEl.innerHTML = '';
    }

    function moveToZone(id, zone) {
      if (zone === 'grid') {
        updateLayout({
          topbar: layout.topbar.filter(function (x) { return x !== id; }),
          menu: layout.menu
        });
      } else if (layout.topbar.indexOf(id) < 0 && layout.topbar.length < MAX_TOPBAR) {
        updateLayout({
          topbar: layout.topbar.concat([id]),
          menu: layout.menu
        });
      }
    }

    function openCtx(e, id, anchorEl) {
      e.preventDefault();
      e.stopPropagation();
      // 触屏长按会同时触发 contextmenu，交给拖动处理
      if (lastPointer.type !== 'mouse' && Date.now() - lastPointer.at < 1500 && typeof e.clientX === 'number') return;
      var t = toolById[id];
      if (!t) return;
      var r = anchorEl.getBoundingClientRect();
      var fromMouse = typeof e.clientX === 'number' && (e.clientX !== 0 || e.clientY !== 0);
      var x = fromMouse ? e.clientX : r.left + r.width / 2;
      var y = fromMouse ? e.clientY : r.bottom;
      ctx = { id: id, anchor: anchorEl };

      var inTop = layout.topbar.indexOf(id) >= 0;
      var full = layout.topbar.length >= MAX_TOPBAR;

      ctxEl.innerHTML = '';
      var mkItem = function (label, iconNode, note, disabled, onClick) {
        var b = document.createElement('button');
        b.type = 'button';
        b.className = 'tbox-ctx-item';
        b.setAttribute('role', 'menuitem');
        if (disabled) b.disabled = true;
        if (iconNode) {
          var ic = cloneIcon(iconNode, 14);
          if (ic) b.appendChild(ic);
        }
        var sp = document.createElement('span');
        sp.textContent = label;
        b.appendChild(sp);
        if (note) {
          var n = document.createElement('span');
          n.className = 'tbox-ctx-note';
          n.textContent = note;
          b.appendChild(n);
        }
        if (!disabled && onClick) {
          b.onclick = function () {
            closeCtx();
            onClick();
          };
        }
        return b;
      };

      ctxEl.appendChild(mkItem('打开', t.svgNode, null, false, function () {
        safeSelect(id);
        setOpen(false);
      }));
      if (inTop) {
        ctxEl.appendChild(mkItem('移出顶栏', null, null, false, function () {
          moveToZone(id, 'grid');
        }));
      } else {
        ctxEl.appendChild(mkItem('放进顶栏', null, full ? ('顶栏最多 ' + MAX_TOPBAR + ' 个') : null, full, function () {
          moveToZone(id, 'tray');
        }));
      }

      ctxEl.hidden = false;
      ctxEl.style.left = '0px';
      ctxEl.style.top = '0px';
      var cr = ctxEl.getBoundingClientRect();
      var vw = window.innerWidth || 1280;
      var vh = window.innerHeight || 800;
      var left = Math.min(Math.max(8, x), Math.max(8, vw - cr.width - 8));
      var top = Math.min(Math.max(8, y), Math.max(8, vh - cr.height - 8));
      ctxEl.style.left = Math.round(left) + 'px';
      ctxEl.style.top = Math.round(top) + 'px';

      var first = ctxEl.querySelector('.tbox-ctx-item:not(:disabled)');
      if (first) first.focus({ preventScroll: true });
    }

    ctxEl.addEventListener('keydown', function (e) {
      if (!ctx) return;
      var btns = Array.prototype.slice.call(ctxEl.querySelectorAll('.tbox-ctx-item:not(:disabled)'));
      var idx = btns.indexOf(root.activeElement);
      if (e.key === 'Escape') {
        e.preventDefault();
        var back = ctx.anchor;
        closeCtx();
        if (back && back.isConnected) back.focus({ preventScroll: true });
      } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        if (btns.length) {
          var next = idx < 0 ? 0 : (idx + (e.key === 'ArrowDown' ? 1 : btns.length - 1)) % btns.length;
          btns[next].focus({ preventScroll: true });
        }
      }
    });

    // ── 全局键盘与点击外部 ──
    document.addEventListener('pointerdown', function (e) {
      var path = e.composedPath ? e.composedPath() : [];
      if (ctx && path.indexOf(ctxEl) < 0) closeCtx();
      if (!open) return;
      if (path.indexOf(popEl) >= 0 || path.indexOf(tbBtn) >= 0 || path.indexOf(ctxEl) >= 0) return;
      setOpen(false);
    }, true);

    document.addEventListener('keydown', function (e) {
      if (!open || ctx) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        setOpen(false);
        tbBtn.focus({ preventScroll: true });
        return;
      }
      if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp' && e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
      var trayBtns = Array.prototype.slice.call(popEl.querySelectorAll('button[data-toolbox-slot]'));
      var gridBtns = Array.prototype.slice.call(popEl.querySelectorAll('[data-toolbox-cell]:not(.is-ph)'));
      var all = trayBtns.concat(gridBtns);
      if (!all.length) return;
      e.preventDefault();
      var cur = all.indexOf(root.activeElement);
      if (cur < 0) {
        all[0].focus({ preventScroll: true });
        return;
      }
      var inTray = cur < trayBtns.length;
      var next = cur;
      if (e.key === 'ArrowRight') next = Math.min(all.length - 1, cur + 1);
      else if (e.key === 'ArrowLeft') next = Math.max(0, cur - 1);
      else if (e.key === 'ArrowDown') next = inTray ? (gridBtns.length ? trayBtns.length : cur) : Math.min(all.length - 1, cur + 3);
      else if (e.key === 'ArrowUp') {
        var gi = cur - trayBtns.length;
        next = inTray ? cur : (gi >= 3 ? cur - 3 : (trayBtns.length ? trayBtns.length - 1 : cur));
      }
      if (all[next]) all[next].focus({ preventScroll: true });
    });

    window.addEventListener('blur', function () {
      if (ctx) closeCtx();
      if (open) setOpen(false);
    });
    window.addEventListener('resize', function () {
      if (open) positionPopover();
    });

    // ── #x 工具箱入口按钮点击 ──
    tbBtn.onclick = function () {
      if (compatActive) {
        window.dispatchEvent(new CustomEvent('cosyee:toolbox'));
        return;
      }
      if (!registered) return;
      setOpen(!open);
    };

    // ── 旧网页兼容层 ──
    function applyLegacyToolboxState(d) {
      if (!d || !compatActive) return;
      var isOpen = !!d.open;
      tbBtn.setAttribute('aria-pressed', String(isOpen));
      tbBtn.setAttribute('aria-expanded', String(isOpen));
      var p = d.placement;
      if (p) {
        for (var i = 0; i < LEGACY_TOOLS.length; i++) {
          var id = LEGACY_TOOLS[i].id;
          var btn = legacyButtons[id];
          if (btn) btn.hidden = !p[id];
        }
      }
      if (Array.isArray(d.order)) {
        for (var j = 0; j < d.order.length; j++) {
          var b = legacyButtons[d.order[j]];
          if (b && b.parentNode === toolsEl) toolsEl.insertBefore(b, ghBtn);
        }
      }
      var speechBtn = legacyButtons.speech;
      if (speechBtn) {
        var sDot = speechBtn.querySelector('.dot');
        if (sDot) sDot.hidden = !d.speechDot;
        speechBtn.title = d.speechDot ? '语音用量（有云端额度已停用）' : '语音用量';
      }
      var checkinBtn = legacyButtons.checkin;
      var hasDot = !!d.checkinDot;
      var checkinInTop = !!(p && p.checkin);
      if (checkinBtn) {
        var cDot = checkinBtn.querySelector('.dot');
        if (cDot) cDot.hidden = !(hasDot && checkinInTop);
      }
      var tbDot = tbBtn.querySelector('.dot');
      if (tbDot) {
        tbDot.hidden = !(hasDot && !checkinInTop);
        tbDot.classList.remove('info');
      }
    }

    function activateCompat() {
      if (registered || compatActive) return;
      compatActive = true;
      clearDynamicButtons();
      toolsEl.hidden = false;
      for (var i = 0; i < LEGACY_TOOLS.length; i++) {
        (function (def) {
          var svgNode = sanitizeSvg(LEGACY_ICONS[def.id]);
          var btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'ib';
          btn.setAttribute('data-tool-id', def.id);
          btn.setAttribute('aria-label', def.label);
          btn.setAttribute('aria-pressed', String(!!legacyPressed[def.id]));
          btn.title = def.id === 'browser' && browserKey ? (def.label + ' ' + browserKey) : def.label;
          btn.hidden = !def.defaultVisible;
          var ic = cloneIcon(svgNode, 16);
          if (ic) btn.appendChild(ic);
          if (def.id === 'checkin' || def.id === 'speech') {
            var dot = document.createElement('span');
            dot.className = 'dot';
            dot.hidden = true;
            btn.appendChild(dot);
          }
          btn.onclick = function () {
            if (def.id === 'speech') {
              if (window.dispatchEvent(new CustomEvent('cosyee:speech', { cancelable: true }))) {
                window.dispatchEvent(new CustomEvent('cosyee:speech-usage'));
              }
            } else {
              window.dispatchEvent(new CustomEvent(def.event));
            }
          };
          toolsEl.insertBefore(btn, ghBtn);
          legacyButtons[def.id] = btn;
        })(LEGACY_TOOLS[i]);
      }
      if (legacyToolboxState) applyLegacyToolboxState(legacyToolboxState);
    }

    function deactivateCompat() {
      clearTimeout(compatTimer);
      compatTimer = 0;
      if (!compatActive) return;
      compatActive = false;
      clearDynamicButtons();
      tbBtn.setAttribute('aria-pressed', 'false');
      tbBtn.setAttribute('aria-expanded', 'false');
      var tbDot = tbBtn.querySelector('.dot');
      if (tbDot) tbDot.hidden = true;
    }

    function markLegacySeen() {
      if (registered) return;
      sawLegacyEvent = true;
      if (compatReady && !compatActive) activateCompat();
    }

    // 监听旧网页事件（仅在未 register 时生效）
    if (window.__cosyeeBrowserReady) markLegacySeen();
    window.addEventListener('cosyee:browser-ready', function () { markLegacySeen(); });
    if (window.__cosyeeToolboxState) {
      legacyToolboxState = window.__cosyeeToolboxState;
      markLegacySeen();
    }
    window.addEventListener('cosyee:toolbox-state', function (e) {
      legacyToolboxState = e.detail || null;
      if (registered) return;
      markLegacySeen();
      if (compatActive) applyLegacyToolboxState(legacyToolboxState);
    });
    LEGACY_TOOLS.forEach(function (def) {
      window.addEventListener(def.stateEvent, function (e) {
        var on = !!(e.detail && e.detail.open);
        legacyPressed[def.id] = on;
        if (compatActive && legacyButtons[def.id]) {
          legacyButtons[def.id].setAttribute('aria-pressed', String(on));
        }
      });
    });

    compatTimer = setTimeout(function () {
      compatReady = true;
      if (!registered && sawLegacyEvent) activateCompat();
    }, 3000);

    // ── 对外注册接口：window.__cosyeeToolbox ──
    var api = {
      version: 1,
      register: function (list, regOpts) {
        deactivateCompat();
        registered = true;
        var nextTools = [];
        var nextMap = {};
        if (Array.isArray(list)) {
          for (var i = 0; i < list.length && nextTools.length < MAX_TOOLS; i++) {
            var item = list[i];
            if (!item || !isValidId(item.id) || nextMap[item.id]) continue;
            if (typeof item.label !== 'string' || typeof item.onSelect !== 'function') continue;
            var svgNode = sanitizeSvg(item.icon);
            var clean = {
              id: item.id,
              label: item.label,
              svgNode: svgNode,
              onSelect: item.onSelect,
              defaultTopbar: !!item.defaultTopbar
            };
            nextTools.push(clean);
            nextMap[clean.id] = clean;
          }
        }
        tools = nextTools;
        toolById = nextMap;
        if (regOpts && regOpts.initialLayout && typeof regOpts.initialLayout === 'object') {
          pendingInitial = {
            topbar: uniqValidIds(regOpts.initialLayout.topbar, MAX_TOPBAR),
            menu: uniqValidIds(regOpts.initialLayout.menu, MAX_LIST)
          };
        }
        reconcileLayout();
        renderTopbar();
        if (open) {
          lastRenderKey = '';
          renderPopover(false);
        }
      },
      setState: function (id, st) {
        if (!isValidId(id) || !st || typeof st !== 'object') return;
        var cur = toolStates[id] || { active: false, dot: null };
        if (Object.prototype.hasOwnProperty.call(st, 'active')) cur.active = !!st.active;
        if (Object.prototype.hasOwnProperty.call(st, 'dot')) {
          cur.dot = (st.dot === 'warn' || st.dot === 'info') ? st.dot : null;
        }
        toolStates[id] = cur;
        syncSingleState(id);
      },
      setOpen: function (val) {
        if (typeof val === 'boolean') setOpen(val);
      }
    };

    return {
      api: api,
      close: function () { setOpen(false); },
      isOpen: function () { return open; }
    };
  };
})();
