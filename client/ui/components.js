(function () {
  'use strict';
  var host = window.__COSYEE_COMP_HOST__;
  if (!host || !host.mountEl) return;

  var invoke = host.invoke;
  var h = host.h;
  var icon = host.icon;
  var svg = host.svg;
  var spinner = host.spinner;
  var heightFlow = host.heightFlow;
  var copyText = host.copyText;
  var apiErrInfo = host.apiErrInfo;
  var errText = host.errText;
  var localApi = host.localApi;
  var localGh = host.localGh;
  var createGhBlock = host.createGhBlock;
  var createSeg = host.createSeg;
  var flashHighlight = host.flashHighlight;
  var mountEl = host.mountEl;
  var checkAllBtn = host.checkAllBtn;

  var GROUPS = [
    { id: 'agent-cli', name: '智能体 CLI', icon: 'term', cls: 'g-a' },
    { id: 'runtime', name: '运行时服务', icon: 'bolt', cls: 'g-r' },
    { id: 'cli-tool', name: '命令行工具', icon: 'wrench', cls: 'g-c' },
    { id: 'pack', name: '技能包', icon: 'box', cls: 'g-p' },
  ];

  var groupStates = Object.create(null);
  var summaryData = null;

  function shortVer(v) {
    return /^[0-9a-f]{40}$/i.test(v || '') ? v.slice(0, 7) : (v || '');
  }
  function iconBtn(iconName, title) {
    var b = h('button', 'icon-btn');
    b.type = 'button';
    b.title = title;
    b.setAttribute('aria-label', title);
    b.innerHTML = '<svg class="i"><use href="#' + iconName + '"/></svg>';
    return b;
  }
  function partLevels(pt) {
    if (!pt || !Array.isArray(pt.levels)) return [];
    return pt.levels.filter(function (lv) {
      return lv && typeof lv.id === 'string' && lv.id && typeof lv.name === 'string' && lv.name;
    });
  }
  function hasPartJobRunning(st) {
    if (!st || !Array.isArray(st.parts)) return false;
    return st.parts.some(function (pt) { return pt && pt.job && pt.job.state === 'running'; });
  }
  function compJobRunning(st) {
    return !!(st && ((st.job && st.job.state === 'running') || hasPartJobRunning(st)));
  }

  function createCompLog(id, box) {
    var timer = null, from = 0, inFlight = null;
    function poll() {
      if (inFlight) return inFlight;
      var p = invoke('component_log', { id: id, from: from }).then(function (res) {
        if (res && typeof res.next === 'number' && res.next < from) { from = 0; box.textContent = ''; }
        if (res && Array.isArray(res.lines) && res.lines.length) {
          box.textContent += res.lines.join('\n') + '\n';
          box.scrollTop = box.scrollHeight;
          from = typeof res.next === 'number' ? res.next : from + res.lines.length;
        } else if (res && typeof res.next === 'number') from = res.next;
      }, function () {}).finally(function () { if (inFlight === p) inFlight = null; });
      inFlight = p;
      return p;
    }
    return {
      start: function (reset) {
        if (reset) { from = 0; box.textContent = ''; }
        if (!timer) timer = setInterval(poll, 500);
        poll();
      },
      stop: function (flush) {
        if (timer) { clearInterval(timer); timer = null; }
        if (flush) poll();
      },
      once: poll,
      active: function () { return !!timer; },
    };
  }

  function createKiroTailnet() {
    var wrap = h('div', 'comp-parts');
    var inner = h('div', 'comp-parts-in');
    inner.id = 'comp-net-kiro';
    inner.hidden = true;
    var box = h('div', 'comp-parts-box kt');
    inner.appendChild(box);
    wrap.appendChild(inner);
    var flow = heightFlow(wrap, inner);

    var head = h('div', 'kt-head');
    var seg = createSeg({
      label: 'kiro.rs 监听范围',
      options: [
        { value: 'local', label: '仅本机', title: '只接受本机连接' },
        { value: 'tailnet', label: 'Tailscale 内网', title: '其它设备可以通过 Tailscale 使用这个 kiro.rs' },
      ],
      onSelect: function (val) { setMode(val === 'tailnet'); },
    });
    seg.el.classList.add('kt-seg');
    var headNote = h('span', 'kt-note');
    head.append(seg.el, headNote);

    var statusLine = h('p', 'kt-status');
    statusLine.hidden = true;
    var body = h('div', 'kt-body');
    body.hidden = true;
    var fields = h('div', 'kt-fields');

    function copyBtn(title, getText) {
      var b = iconBtn('i-copy', title);
      b.classList.add('kt-copy');
      var t = null;
      b.onclick = async function () {
        var text = getText();
        if (!text) return;
        if (!(await copyText(text))) return;
        b.classList.add('copied');
        b.querySelector('use').setAttribute('href', '#i-check');
        if (t) clearTimeout(t);
        t = setTimeout(function () {
          b.classList.remove('copied');
          b.querySelector('use').setAttribute('href', '#i-copy');
        }, 1600);
      };
      return b;
    }
    function field(label, opts) {
      var row = h('div', 'kt-row');
      var lbl = h('span', 'kt-lbl', label);
      var val = h('code', 'kt-val');
      row.append(lbl, val);
      var extra = null;
      if (opts && opts.reveal) {
        extra = h('button', 'comp-link kt-reveal', '显示');
        extra.type = 'button';
        row.appendChild(extra);
      }
      var cp = copyBtn('复制' + label, function () { return opts.get(); });
      row.appendChild(cp);
      fields.appendChild(row);
      return { row: row, val: val, extra: extra, cp: cp };
    }

    var st = null, loading = false, busy = false, err = '', revealed = false, confirm = false, seq = 0, segReady = false;
    var fUrl = field('地址', { get: function () { return baseUrl(); } });
    var fKey = field('密钥', { reveal: true, get: function () { return (st && st.apiKey) || ''; } });
    var envWrap = h('div', 'kt-env');
    var envPre = h('pre', 'kt-env-pre');
    var envCopy = copyBtn('复制环境变量', function () { return envText(true); });
    envWrap.append(envPre, envCopy);

    var foot = h('div', 'kt-foot');
    var footHint = h('span', 'kt-hint');
    var bRotate = h('button', 'btn sm ghost kt-btn', '重新生成密钥');
    bRotate.type = 'button';
    foot.append(footHint, bRotate);

    var conf = h('div', 'comp-confirm');
    conf.setAttribute('role', 'alert');
    conf.hidden = true;
    var confText = h('span', '', '换新密钥后，之前填过旧密钥的设备需要改成新的。确认更换？');
    var confOk = h('button', 'btn sm danger', '确认更换');
    var confNo = h('button', 'btn sm ghost', '取消');
    confOk.type = confNo.type = 'button';
    conf.append(confText, confOk, confNo);

    body.append(fields, envWrap, foot, conf);
    box.append(head, statusLine, body);

    function baseUrl() {
      return (st && st.available && st.anthropicBaseUrl) || '';
    }
    function masked(k) {
      if (!k) return '—';
      return k.length <= 12 ? k : k.slice(0, 8) + '…' + k.slice(-4);
    }
    function envText(full) {
      var u = baseUrl();
      var k = (st && st.apiKey) || '';
      if (!u || !k) return '';
      return 'export ANTHROPIC_BASE_URL=' + u + '\nexport ANTHROPIC_API_KEY=' + (full ? k : masked(k));
    }
    async function load(rotate) {
      var my = ++seq;
      if (rotate) { busy = true; confirm = false; }
      else loading = true;
      err = '';
      render();
      try {
        st = await invoke(rotate ? 'kiro_tailnet_rotate' : 'kiro_tailnet');
        if (my !== seq) return;
        if (rotate) revealed = true;
      } catch (e) {
        if (my !== seq) return;
        err = apiErrInfo(e).error || errText(e);
      } finally {
        if (my !== seq) return;
        loading = false; busy = false;
        render();
      }
    }
    async function setMode(tailnet) {
      if (busy || loading || (st && !!st.enabled === tailnet)) return;
      var my = ++seq;
      busy = true; confirm = false; err = '';
      render();
      try {
        st = await invoke('kiro_tailnet_set', { enabled: tailnet });
        if (my !== seq) return;
      } catch (e) {
        if (my !== seq) return;
        err = apiErrInfo(e).error || errText(e);
      } finally {
        if (my !== seq) return;
        busy = false;
        render();
      }
    }
    function render() {
      var enabled = !!(st && st.enabled);
      seg.set(enabled ? 'tailnet' : 'local', segReady);
      segReady = true;
      seg.setDisabled(busy || loading || !st);
      headNote.textContent = busy ? '正在应用…' : (st && !enabled ? '仅本机可访问' : '');
      var msg = err || (loading && !st ? '正在读取配置…' : '');
      statusLine.hidden = !msg;
      statusLine.textContent = msg;
      statusLine.className = 'kt-status' + (err ? ' error' : '');
      var showBody = !!(st && enabled);
      body.hidden = !showBody;
      if (!showBody) return;
      var u = baseUrl();
      var k = st.apiKey || '';
      fUrl.val.textContent = u || '暂不可用';
      fUrl.cp.disabled = !u;
      fKey.val.textContent = revealed ? (k || '—') : masked(k);
      fKey.extra.textContent = revealed ? '隐藏' : '显示';
      fKey.extra.disabled = !k;
      fKey.cp.disabled = !k;
      envWrap.hidden = !(u && k);
      if (u && k) envPre.textContent = envText(revealed);
      footHint.textContent = !u
        ? (st.reason || '本机还没连上 Tailscale；连上后这里的地址就能被其它设备访问。')
        : '在其它设备的 Claude Code 里按上面两行配置，或用本机地址连 Cosyee。';
      bRotate.disabled = busy || loading;
      conf.hidden = !confirm;
      confOk.disabled = busy;
      confNo.disabled = busy;
    }

    fKey.extra.onclick = function () { revealed = !revealed; render(); };
    bRotate.onclick = function () { confirm = !confirm; render(); };
    confNo.onclick = function () { confirm = false; render(); };
    confOk.onclick = function () { load(true); };

    return {
      wrap: wrap,
      inner: inner,
      setOpen: function (v, animate) {
        if (v) load(false);
        else { seq++; loading = busy = confirm = false; }
        flow.set(v, animate);
      },
    };
  }

  // CodeBuddy 网关：Cosyee 端口上的 /codebuddy（Anthropic Messages 协议），复用已登录的 CodeBuddy 账号
  function createCodeBuddyGateway() {
    var wrap = h('div', 'comp-parts');
    var inner = h('div', 'comp-parts-in');
    inner.id = 'comp-net-codebuddy';
    inner.hidden = true;
    var box = h('div', 'comp-parts-box kt');
    inner.appendChild(box);
    wrap.appendChild(inner);
    var flow = heightFlow(wrap, inner);

    var head = h('div', 'kt-head');
    var seg = createSeg({
      label: 'CodeBuddy 网关访问范围',
      options: [
        { value: 'local', label: '仅本机', title: '只有本机程序能用这个网关' },
        { value: 'tailnet', label: 'Tailscale 内网', title: '其它设备也可以通过 Tailscale 使用这个网关' },
      ],
      onSelect: function (val) { setMode(val === 'tailnet'); },
    });
    seg.el.classList.add('kt-seg');
    var headNote = h('span', 'kt-note');
    head.append(seg.el, headNote);

    var statusLine = h('p', 'kt-status');
    statusLine.hidden = true;
    var body = h('div', 'kt-body');
    body.hidden = true;
    var fields = h('div', 'kt-fields');

    function copyBtn(title, getText) {
      var b = iconBtn('i-copy', title);
      b.classList.add('kt-copy');
      var t = null;
      b.onclick = async function () {
        var text = getText();
        if (!text) return;
        if (!(await copyText(text))) return;
        b.classList.add('copied');
        b.querySelector('use').setAttribute('href', '#i-check');
        if (t) clearTimeout(t);
        t = setTimeout(function () {
          b.classList.remove('copied');
          b.querySelector('use').setAttribute('href', '#i-copy');
        }, 1600);
      };
      return b;
    }
    function field(label, opts) {
      var row = h('div', 'kt-row');
      var lbl = h('span', 'kt-lbl', label);
      var val = h('code', 'kt-val');
      row.append(lbl, val);
      var extra = null;
      if (opts && opts.reveal) {
        extra = h('button', 'comp-link kt-reveal', '显示');
        extra.type = 'button';
        row.appendChild(extra);
      }
      var cp = copyBtn('复制' + label, function () { return opts.get(); });
      row.appendChild(cp);
      fields.appendChild(row);
      return { row: row, val: val, extra: extra, cp: cp };
    }

    var st = null, loading = false, busy = false, err = '', revealed = false, confirm = false, seq = 0, segReady = false;
    var fLocal = field('本机地址', { get: function () { return (st && st.localBaseUrl) || ''; } });
    var fNet = field('内网地址', { get: function () { return tailnetUrl(); } });
    var fKey = field('密钥', { reveal: true, get: function () { return (st && st.apiKey) || ''; } });
    var envWrap = h('div', 'kt-env');
    var envPre = h('pre', 'kt-env-pre');
    var envCopy = copyBtn('复制环境变量', function () { return envText(true); });
    envWrap.append(envPre, envCopy);

    var foot = h('div', 'kt-foot');
    var footHint = h('span', 'kt-hint');
    var bRotate = h('button', 'btn sm ghost kt-btn', '重新生成密钥');
    bRotate.type = 'button';
    foot.append(footHint, bRotate);

    var conf = h('div', 'comp-confirm');
    conf.setAttribute('role', 'alert');
    conf.hidden = true;
    var confText = h('span', '', '换新密钥后，之前填过旧密钥的程序和设备需要改成新的。主代理账号不受影响。确认更换？');
    var confOk = h('button', 'btn sm danger', '确认更换');
    var confNo = h('button', 'btn sm ghost', '取消');
    confOk.type = confNo.type = 'button';
    conf.append(confText, confOk, confNo);

    body.append(fields, envWrap, foot, conf);
    box.append(head, statusLine, body);

    function tailnetUrl() {
      return (st && st.enabled && st.tailnet && st.tailnet.available && st.tailnet.anthropicBaseUrl) || '';
    }
    function masked(k) {
      if (!k) return '—';
      return k.length <= 12 ? k : k.slice(0, 8) + '…' + k.slice(-4);
    }
    // 环境变量：内网地址可用时给内网地址（其它设备也能用），否则给本机地址
    function envText(full) {
      var u = tailnetUrl() || (st && st.localBaseUrl) || '';
      var k = (st && st.apiKey) || '';
      if (!u || !k) return '';
      return 'export ANTHROPIC_BASE_URL=' + u + '\nexport ANTHROPIC_API_KEY=' + (full ? k : masked(k));
    }
    async function load(rotate) {
      var my = ++seq;
      if (rotate) { busy = true; confirm = false; }
      else loading = true;
      err = '';
      render();
      try {
        st = await invoke(rotate ? 'codebuddy_gateway_rotate' : 'codebuddy_gateway');
        if (my !== seq) return;
        if (rotate) revealed = true;
      } catch (e) {
        if (my !== seq) return;
        err = apiErrInfo(e).error || errText(e);
      } finally {
        if (my !== seq) return;
        loading = false; busy = false;
        render();
      }
    }
    async function setMode(tailnet) {
      if (busy || loading || (st && !!st.enabled === tailnet)) return;
      var my = ++seq;
      busy = true; confirm = false; err = '';
      render();
      try {
        st = await invoke('codebuddy_gateway_set', { enabled: tailnet });
        if (my !== seq) return;
      } catch (e) {
        if (my !== seq) return;
        err = apiErrInfo(e).error || errText(e);
      } finally {
        if (my !== seq) return;
        busy = false;
        render();
      }
    }
    function render() {
      var enabled = !!(st && st.enabled);
      seg.set(enabled ? 'tailnet' : 'local', segReady);
      segReady = true;
      seg.setDisabled(busy || loading || !st);
      headNote.textContent = busy ? '正在应用…' : (st && !enabled ? '仅本机可访问' : '');
      var msg = err || (loading && !st ? '正在读取配置…' : '');
      statusLine.hidden = !msg;
      statusLine.textContent = msg;
      statusLine.className = 'kt-status' + (err ? ' error' : '');
      body.hidden = !st;
      if (!st) return;
      var lu = st.localBaseUrl || '';
      var nu = tailnetUrl();
      var k = st.apiKey || '';
      fLocal.val.textContent = lu || '—';
      fLocal.cp.disabled = !lu;
      fNet.row.hidden = !enabled;
      fNet.val.textContent = nu || '暂不可用';
      fNet.cp.disabled = !nu;
      fKey.val.textContent = revealed ? (k || '—') : masked(k);
      fKey.extra.textContent = revealed ? '隐藏' : '显示';
      fKey.extra.disabled = !k;
      fKey.cp.disabled = !k;
      var env = envText(revealed);
      envWrap.hidden = !env;
      if (env) envPre.textContent = env;
      footHint.textContent = enabled && !nu
        ? ((st.tailnet && st.tailnet.reason) || '本机还没连上 Tailscale；连上后内网地址就能被其它设备访问。')
        : '按上面两行配置 Claude Code 等 Anthropic 客户端，用已登录的 CodeBuddy 账号额度，额度用完自动换号。';
      bRotate.disabled = busy || loading;
      conf.hidden = !confirm;
      confOk.disabled = busy;
      confNo.disabled = busy;
    }

    fKey.extra.onclick = function () { revealed = !revealed; render(); };
    bRotate.onclick = function () { confirm = !confirm; render(); };
    confNo.onclick = function () { confirm = false; render(); };
    confOk.onclick = function () { load(true); };

    return {
      wrap: wrap,
      inner: inner,
      setOpen: function (v, animate) {
        if (v) load(false);
        else { seq++; loading = busy = confirm = false; }
        flow.set(v, animate);
      },
    };
  }

  function createCompItem(groupState, c) {
    var id = c.id;
    var root = h('div', 'comp-item');
    root.dataset.comp = id;

    var row = h('div', 'comp');
    var cn = h('span', 'cn', c.name || id);
    var cv = h('span', 'cv mono', '—');
    var cs = h('button', 'cs');
    cs.type = 'button';
    cs.title = '查看日志';
    var csDot = h('span', 'dot off');
    var csText = h('span', '', '未安装');
    cs.append(csDot, csText);
    var ca = h('span', 'ca');

    var bStart = iconBtn('i-play', '启动');
    var bStop = iconBtn('i-stop', '停止');
    var bRestart = iconBtn('i-power', '重启');
    var bAdmin = iconBtn('i-open', '打开 kiro.rs 管理页面');
    var bNet = iconBtn('i-globe', 'Tailscale 内网访问');
    bNet.classList.add('comp-net');
    bNet.hidden = true;
    bNet.setAttribute('aria-expanded', 'false');
    var bCheck = iconBtn('i-refresh', '检查更新');
    var bAct = h('button', 'btn sm');
    bAct.type = 'button';
    bAct.hidden = true;
    ca.append(bStart, bStop, bRestart, bAdmin, bNet, bCheck, bAct);
    row.append(cn, cv, cs, ca);

    var partsWrap = h('div', 'parts');
    partsWrap.hidden = true;
    var partsChips = h('div', 'parts-chips');
    var partDetail = h('div', 'part-detail');
    partDetail.hidden = true;
    partsWrap.append(partsChips, partDetail);

    var tn = id === 'kiro' ? createKiroTailnet() : id === 'codebuddy' ? createCodeBuddyGateway() : null;
    if (tn) bNet.setAttribute('aria-controls', tn.inner.id);
    if (id === 'codebuddy') {
      bNet.title = 'CodeBuddy 网关（Anthropic API 地址与密钥）';
      bNet.setAttribute('aria-label', bNet.title);
    }

    var ghBox = null, ghBlock = null, ghVersion = null;
    if (id === 'gh') {
      ghBox = h('div', 'comp-gh');
      ghBox.hidden = true;
    }

    var more = h('div', 'comp-more');
    more.hidden = true;
    var msgEl = h('p', 'comp-msg');
    msgEl.hidden = true;
    var conf = h('div', 'comp-confirm');
    conf.setAttribute('role', 'alert');
    conf.hidden = true;
    var confText = h('span');
    var confOk = h('button', 'btn sm danger');
    var confNo = h('button', 'btn sm ghost', '取消');
    confOk.type = confNo.type = 'button';
    conf.append(confText, confOk, confNo);
    var logBox = h('pre', 'comp-log');
    logBox.hidden = true;
    more.append(msgEl, conf, logBox);

    root.append(row, partsWrap);
    if (tn) root.appendChild(tn.wrap);
    if (ghBox) root.appendChild(ghBox);
    root.appendChild(more);

    var log = createCompLog(id, logBox);
    var st = null;
    var busy = false, busyLabel = '', msg = '', msgErr = false, logOpen = false, confirmAct = null, netOpen = false;
    var selectedPartId = null;
    var partControls = Object.create(null);
    var flashTimer = null;

    function isOffline() { return !!groupState.offline; }

    function setMsg(text, isErr, autoClear) {
      if (flashTimer) { clearTimeout(flashTimer); flashTimer = null; }
      msg = text || ''; msgErr = !!isErr;
      render();
      if (autoClear && msg) {
        flashTimer = setTimeout(function () { msg = ''; msgErr = false; render(); }, 3000);
      }
    }

    function getPartController(partId) {
      if (partControls[partId]) return partControls[partId];
      var box = h('div', 'comp-part');
      var prow = h('div', 'comp-part-row');
      var pmain = h('div', 'comp-part-main');
      var nameEl = h('span', 'comp-part-name');
      var verEl = h('span', 'comp-part-ver');
      var stEl = h('span', 'comp-part-st');
      var stSpin = spinner();
      stSpin.hidden = true;
      var stSpan = h('span');
      stEl.append(stSpin, stSpan);
      var loginStEl = h('span', 'comp-part-login-st');
      loginStEl.hidden = true;
      pmain.append(nameEl, verEl, stEl, loginStEl);

      var pacts = h('div', 'comp-part-acts');
      var bInstall = h('button', 'btn sm primary comp-part-btn');
      bInstall.type = 'button';
      bInstall.hidden = true;
      var bLogin = h('button', 'btn sm ghost comp-part-btn');
      bLogin.type = 'button';
      bLogin.hidden = true;
      var lvWrap = h('div', 'comp-lv');
      lvWrap.hidden = true;
      lvWrap.setAttribute('role', 'radiogroup');
      var swWrap = h('label', 'comp-sw');
      swWrap.hidden = true;
      var swInput = h('input');
      swInput.type = 'checkbox';
      swInput.setAttribute('role', 'switch');
      swWrap.appendChild(swInput);
      pacts.append(bInstall, bLogin, lvWrap, swWrap);
      prow.append(pmain, pacts);

      var noteEl = h('p', 'comp-part-note');
      noteEl.hidden = true;
      var errEl = h('p', 'comp-part-err');
      errEl.hidden = true;

      var authBox = h('div', 'comp-part-auth');
      authBox.hidden = true;
      var authTop = h('div', 'comp-part-auth-top');
      var authSpin = spinner();
      var authMsg = h('span');
      var bCancelLogin = h('button', 'btn sm ghost comp-part-btn', '取消');
      bCancelLogin.type = 'button';
      authTop.append(authSpin, authMsg, bCancelLogin);
      var authCodeRow = h('div', 'comp-part-auth-code-row');
      authCodeRow.hidden = true;
      var codeBtn = h('button', 'comp-part-code');
      codeBtn.type = 'button';
      codeBtn.title = '点击复制验证码';
      var codeText = h('span');
      var codeIcon = icon('copy');
      codeBtn.append(codeText, codeIcon);
      var codeHint = h('span', 'comp-part-code-hint', '点击复制验证码');
      authCodeRow.append(codeBtn, codeHint);
      var authUrlEl = h('div', 'comp-part-auth-url');
      authUrlEl.hidden = true;
      authBox.append(authTop, authCodeRow, authUrlEl);

      box.append(prow, noteEl, errEl, authBox);

      var cur = null, lvBtns = [], lvKey = '';
      var partBusy = false, enableBusy = false, levelBusy = false, levelPending = '', partErr = '';
      var loginState = 'idle', loginCode = '', loginUrl = '', loginErr = '';
      var loginTimer = null, loginGen = 0, copyTimer = null;

      function stopLoginPoll() {
        if (loginTimer) { clearTimeout(loginTimer); loginTimer = null; }
      }

      function renderPart() {
        if (!cur) return;
        var pt = cur;
        var job = pt.job || null;
        var jobRunning = !!(job && job.state === 'running');
        var jobFailed = !!(job && job.state === 'failed');
        var running = partBusy || jobRunning;
        var compBusy = busy || !!(st && st.job && st.job.state === 'running');
        var offline = isOffline();

        nameEl.textContent = pt.name || pt.id;
        var verText = '', verUp = false;
        if (pt.installed && pt.updateAvailable && pt.latest) {
          verText = (shortVer(pt.version) || '已安装') + ' → ' + shortVer(pt.latest);
          verUp = true;
        } else if (pt.installed && pt.version) {
          verText = shortVer(pt.version);
        }
        verEl.hidden = !verText;
        verEl.textContent = verText;
        verEl.className = 'comp-part-ver' + (verUp ? ' up' : '');

        var stLabel = '', stTone = '';
        if (running) {
          stLabel = (job && job.kind === 'update') || (!job && pt.installed) ? '更新中…' : '安装中…';
          stTone = 'up';
        } else if (jobFailed) {
          stLabel = job.kind === 'update' ? '更新失败' : '安装失败';
          stTone = 'bad';
        } else if (!pt.installed) {
          stLabel = '未安装';
          stTone = 'warn';
        } else if (pt.system) {
          stLabel = '系统自带';
        } else if (pt.updateAvailable) {
          stLabel = '有新版';
          stTone = 'up';
        } else {
          stLabel = '已安装';
          stTone = 'ok';
        }
        stSpin.hidden = !running;
        stSpan.textContent = stLabel;
        stEl.className = 'comp-part-st' + (stTone ? ' ' + stTone : '');

        var hasLogin = !!(pt.login && pt.installed);
        loginStEl.hidden = !hasLogin;
        if (hasLogin) {
          if (pt.login.loggedIn === true) {
            loginStEl.textContent = pt.login.account ? '已登录 · ' + pt.login.account : '已登录';
            loginStEl.className = 'comp-part-login-st ok';
          } else if (pt.login.loggedIn === false) {
            loginStEl.textContent = '未登录';
            loginStEl.className = 'comp-part-login-st';
          } else {
            loginStEl.textContent = '登录状态未知';
            loginStEl.className = 'comp-part-login-st';
          }
        }

        // 离线时安装/更新、启用/停用、档位切换照常可用（走离线 CLI 回退）；只有登录禁用
        var showInstall = running || !pt.installed || (pt.installed && pt.updateAvailable);
        bInstall.hidden = !showInstall;
        if (showInstall) {
          bInstall.textContent = running ? ((job && job.kind === 'update') || (!job && pt.installed) ? '更新中…' : '安装中…') : (pt.installed ? '更新' : '安装');
          bInstall.disabled = running || compBusy;
        }

        var loginActive = loginState === 'starting' || loginState === 'waiting';
        bLogin.hidden = !hasLogin;
        if (hasLogin) {
          bLogin.textContent = loginActive ? '登录中…' : (pt.login.loggedIn === true ? '重新登录' : '登录');
          bLogin.disabled = loginActive || running || offline;
          bLogin.title = offline ? '服务端离线时无法登录' : '';
        }

        var isTool = pt.kind === 'tool';
        swWrap.hidden = !isTool;
        if (isTool) {
          if (!enableBusy) swInput.checked = !!pt.enabled;
          swInput.disabled = enableBusy || levelBusy || running || !pt.installed;
          swInput.setAttribute('aria-label', '启用' + (pt.name || pt.id));
          swWrap.title = !pt.installed ? '未安装' : (pt.enabled ? '已启用' : '已停用');
        }

        var levels = isTool ? partLevels(pt) : [];
        lvWrap.hidden = levels.length < 2;
        if (levels.length >= 2) {
          var key = levels.map(function (lv) { return lv.id + '\u0001' + lv.name; }).join('\u0002');
          if (key !== lvKey) {
            lvKey = key;
            lvBtns = levels.map(function (lv) {
              var b = h('button', '', lv.name);
              b.type = 'button';
              b.setAttribute('role', 'radio');
              b.dataset.level = lv.id;
              b.onclick = function () { chooseLevel(lv.id); };
              return b;
            });
            lvWrap.replaceChildren.apply(lvWrap, lvBtns);
          }
          var curLevel = levelBusy && levelPending ? levelPending : String(pt.level || '');
          var lvOff = levelBusy || enableBusy || running || !pt.installed || !pt.enabled;
          var hasChecked = lvBtns.some(function (b) { return b.dataset.level === curLevel; });
          lvBtns.forEach(function (b, i) {
            var on = b.dataset.level === curLevel;
            b.setAttribute('aria-checked', String(on));
            b.tabIndex = on || (!hasChecked && i === 0) ? 0 : -1;
            b.disabled = lvOff;
          });
          lvWrap.setAttribute('aria-disabled', String(lvOff));
          lvWrap.setAttribute('aria-label', (pt.name || pt.id) + '档位');
          lvWrap.title = !pt.installed ? '未安装' : !pt.enabled ? '启用后可切换档位' : '档位';
        }

        noteEl.hidden = !pt.note;
        noteEl.textContent = pt.note || '';

        var errTextFull = partErr || (jobFailed ? (job.kind === 'update' ? '更新失败：' : '安装失败：') + (job.error || '未知错误') : '');
        errEl.hidden = !errTextFull;
        errEl.textContent = errTextFull;

        var showAuth = loginActive || loginState === 'failed';
        authBox.hidden = !showAuth;
        if (showAuth) {
          authBox.className = 'comp-part-auth' + (loginState === 'failed' ? ' error' : '');
          authSpin.hidden = !loginActive;
          if (loginState === 'starting') {
            authMsg.textContent = '正在打开授权页…';
            bCancelLogin.textContent = '取消';
          } else if (loginState === 'waiting') {
            authMsg.textContent = '已在内置浏览器打开授权页，请完成授权。';
            bCancelLogin.textContent = '取消';
          } else {
            authMsg.textContent = '登录失败：' + (loginErr || '未知错误');
            bCancelLogin.textContent = '关闭';
          }
          authCodeRow.hidden = !(loginState === 'waiting' && loginCode);
          if (loginCode) codeText.textContent = loginCode;
          authUrlEl.hidden = !(loginState === 'waiting' && loginUrl);
          if (loginUrl) authUrlEl.textContent = loginUrl;
        }
      }

      function applyLoginRes(res, gen) {
        if (gen !== loginGen) return;
        var stName = res && res.state;
        if (res && res.code) loginCode = res.code;
        if (res && res.url) loginUrl = res.url;
        if (stName === 'waiting') {
          loginState = 'waiting';
          loginErr = '';
          renderPart();
          stopLoginPoll();
          loginTimer = setTimeout(async function () {
            loginTimer = null;
            if (gen !== loginGen) return;
            try {
              var next = await invoke('component_part_login', { id: id, part: partId, action: 'status' });
              applyLoginRes(next, gen);
            } catch (e) {
              if (gen !== loginGen) return;
              loginState = 'failed';
              loginErr = apiErrInfo(e).error || errText(e);
              renderPart();
            }
          }, 1500);
        } else if (stName === 'done') {
          stopLoginPoll();
          loginState = 'idle'; loginCode = ''; loginUrl = ''; loginErr = '';
          renderPart();
          fetchGroup(groupState, true);
        } else if (stName === 'failed') {
          stopLoginPoll();
          loginState = 'failed';
          loginErr = (res && res.error) || '授权未完成';
          renderPart();
        } else {
          stopLoginPoll();
          loginState = 'idle'; loginCode = ''; loginUrl = ''; loginErr = '';
          renderPart();
        }
      }

      bInstall.onclick = async function () {
        if (partBusy || !cur) return;
        partBusy = true; partErr = '';
        renderPart();
        try {
          await invoke('component_part_install', { id: id, part: partId });
          logOpen = true;
          log.start(true);
          render();
          startGroupPoll(groupState);
          await fetchGroup(groupState, true);
        } catch (e) {
          var info = apiErrInfo(e);
          partErr = info.error || errText(e);
        } finally {
          partBusy = false;
          renderPart();
        }
      };

      swInput.onchange = async function () {
        if (enableBusy || !cur) return;
        var next = swInput.checked;
        enableBusy = true; partErr = '';
        renderPart();
        try {
          var res = await invoke('component_part_enable', { id: id, part: partId, enabled: next });
          if (res && res.id === id) setStatus(res);
          else await fetchGroup(groupState, true);
        } catch (e) {
          swInput.checked = !next;
          partErr = apiErrInfo(e).error || errText(e);
        } finally {
          enableBusy = false;
          renderPart();
        }
      };

      async function chooseLevel(next) {
        if (levelBusy || enableBusy || !cur || String(cur.level || '') === next) return;
        levelBusy = true; levelPending = next; partErr = '';
        renderPart();
        try {
          var res = await invoke('component_part_level', { id: id, part: partId, level: next });
          if (res && res.id === id) setStatus(res);
          else await fetchGroup(groupState, true);
        } catch (e) {
          partErr = apiErrInfo(e).error || errText(e);
        } finally {
          levelBusy = false; levelPending = '';
          renderPart();
        }
      }

      bLogin.onclick = async function () {
        if (!cur || isOffline()) return;
        stopLoginPoll();
        var gen = ++loginGen;
        loginState = 'starting'; loginCode = ''; loginUrl = ''; loginErr = ''; partErr = '';
        renderPart();
        try {
          var res = await invoke('component_part_login', { id: id, part: partId, action: 'start' });
          applyLoginRes(res, gen);
        } catch (e) {
          if (gen !== loginGen) return;
          loginState = 'failed';
          loginErr = apiErrInfo(e).error || errText(e);
          renderPart();
        }
      };

      bCancelLogin.onclick = async function () {
        var wasActive = loginState === 'starting' || loginState === 'waiting';
        stopLoginPoll();
        loginGen++;
        loginState = 'idle'; loginCode = ''; loginUrl = ''; loginErr = '';
        renderPart();
        if (wasActive) {
          invoke('component_part_login', { id: id, part: partId, action: 'cancel' }).catch(function () {});
        }
      };

      codeBtn.onclick = async function () {
        if (!loginCode) return;
        var ok = await copyText(loginCode);
        codeBtn.classList.toggle('copied', ok);
        codeHint.textContent = ok ? '已复制验证码' : '复制失败';
        if (copyTimer) clearTimeout(copyTimer);
        copyTimer = setTimeout(function () {
          codeBtn.classList.remove('copied');
          codeHint.textContent = '点击复制验证码';
        }, 2000);
      };

      partControls[partId] = {
        el: box,
        update: function (pt) { cur = pt; renderPart(); },
      };
      return partControls[partId];
    }

    function renderParts() {
      var parts = st && Array.isArray(st.parts) ? st.parts.filter(function (pt) { return pt && pt.id; }) : [];
      partsWrap.hidden = !parts.length;
      if (!parts.length) return;

      partsChips.textContent = '';
      var selectedPart = null;
      parts.forEach(function (pt) {
        var isSel = selectedPartId === pt.id;
        if (isSel) selectedPart = pt;
        var chip = h('button', 'chip part-chip');
        chip.type = 'button';
        var jRun = pt.job && pt.job.state === 'running';
        var jFail = pt.job && pt.job.state === 'failed';
        if (!pt.installed && !jRun) chip.classList.add('dash');
        if (pt.updateAvailable || jFail) chip.classList.add('warn');
        if (isSel) chip.classList.add('sel');
        if (jRun) {
          var sp = spinner();
          sp.style.width = '10px'; sp.style.height = '10px';
          chip.appendChild(sp);
        } else if (pt.installed) {
          var d = h('span', 'dot ' + (pt.updateAvailable || jFail ? 'warn' : (pt.kind === 'tool' && !pt.enabled ? 'off' : 'ok')));
          chip.appendChild(d);
        }
        chip.appendChild(document.createTextNode(pt.name || pt.id));
        chip.onclick = function () {
          selectedPartId = selectedPartId === pt.id ? null : pt.id;
          renderParts();
        };
        partsChips.appendChild(chip);
      });

      if (selectedPart) {
        var ctrl = getPartController(selectedPart.id);
        ctrl.update(selectedPart);
        if (partDetail.firstChild !== ctrl.el) {
          partDetail.textContent = '';
          partDetail.appendChild(ctrl.el);
        }
        partDetail.hidden = false;
      } else {
        partDetail.hidden = true;
      }
    }

    function renderGh() {
      if (!ghBox) return;
      var show = !!(st && st.installed);
      ghBox.hidden = !show;
      if (!show) return;
      var version = String(st.version || '');
      if (!ghBlock) {
        ghBlock = createGhBlock({ api: localApi, store: localGh, canInstall: false, where: '这台电脑' });
        ghBox.appendChild(ghBlock.el);
        if (localGh.st && !localGh.st.installed) localGh.load(true).catch(function () {});
      } else if (version !== ghVersion) {
        localGh.load(true).catch(function () {});
      }
      ghVersion = version;
    }

    function render() {
      if (!st) return;
      var job = st.job || null;
      var jobRun = !!(job && job.state === 'running');
      var jobFail = !!(job && job.state === 'failed');
      var partRun = hasPartJobRunning(st);
      var anyBusy = busy || jobRun || partRun;
      var svc = st.service || null;
      // 服务端只给 state（stopped / starting / ready / failed），没有 running / adminUrl 字段
      var svcState = svc ? svc.state : null;
      var svcUp = svcState === 'ready' || svcState === 'starting';
      var hasService = !!(svc || id === 'kiro');
      var offline = isOffline();

      cn.textContent = st.name || id;
      cv.textContent = st.installed && st.version ? shortVer(st.version) : '—';

      // Status column (.cs)
      cs.className = 'cs';
      cs.title = '查看日志';
      if (anyBusy) {
        var lbl = busyLabel || (job && job.kind === 'update' ? '更新中…' : job && job.kind === 'install' ? '安装中…' : '处理中…');
        csDot.className = 'dot warn';
        csText.textContent = lbl;
      } else if (jobFail) {
        csDot.className = 'dot warn';
        csText.textContent = (job.kind === 'update' ? '更新失败' : '安装失败');
        cs.classList.add('up');
      } else if (!st.installed) {
        csDot.className = 'dot off';
        csText.textContent = '未安装';
      } else if (st.updateAvailable && st.latest) {
        csDot.className = 'dot warn';
        csText.textContent = shortVer(st.latest) + ' 可用';
        cs.classList.add('up');
      } else if (svcState === 'failed') {
        csDot.className = 'dot warn';
        csText.textContent = '启动失败';
        cs.title = '启动失败：' + (svc.error || '未知错误') + '（点击查看日志）';
      } else if (svcState === 'stopped') {
        csDot.className = 'dot off';
        csText.textContent = '已停止';
      } else if (svcState === 'starting') {
        csDot.className = 'dot ok';
        csText.textContent = '启动中…';
      } else if (svcState === 'ready' && svc.outdated) {
        csDot.className = 'dot warn';
        csText.textContent = '需重启生效';
      } else if (svcState === 'ready') {
        csDot.className = 'dot ok';
        csText.textContent = '运行中';
      } else if (hasService && st.installed && offline) {
        csDot.className = 'dot off';
        csText.textContent = '服务端离线';
      } else {
        csDot.className = 'dot ok';
        csText.textContent = '最新';
      }

      // Service buttons (kiro.rs)
      var showSvc = !!(hasService && st.installed && svc);
      bStart.hidden = !(showSvc && !svcUp);
      bStop.hidden = !(showSvc && svcUp);
      bRestart.hidden = !(showSvc && svcUp);
      bAdmin.hidden = !(showSvc && svcState === 'ready');
      bStart.disabled = bStop.disabled = bRestart.disabled = bAdmin.disabled = anyBusy || offline;

      if (tn) {
        bNet.hidden = !st.installed;
        bNet.setAttribute('aria-expanded', String(netOpen));
        if (!st.installed && netOpen) { netOpen = false; tn.setOpen(false, false); }
      }

      // Primary action button (安装 / 更新) vs check button
      if (!st.installed) {
        bAct.hidden = false;
        bAct.className = 'btn sm';
        bAct.textContent = anyBusy ? '安装中…' : '安装';
        bAct.disabled = anyBusy;
        bCheck.hidden = true;
      } else if (st.updateAvailable) {
        bAct.hidden = false;
        bAct.className = 'btn sm primary';
        bAct.textContent = anyBusy ? '更新中…' : '更新';
        bAct.disabled = anyBusy;
        bCheck.hidden = true;
      } else {
        bAct.hidden = true;
        bCheck.hidden = false;
        bCheck.disabled = anyBusy;
      }

      renderParts();
      renderGh();

      // More area (msg / confirm / log)
      var errLine = msg || (jobFail ? (job.kind === 'update' ? '更新失败：' : '安装失败：') + (job.error || '未知错误') : '');
      msgEl.hidden = !errLine;
      msgEl.textContent = errLine;
      msgEl.className = 'comp-msg' + (msgErr || (!msg && jobFail) ? ' error' : '');

      conf.hidden = !confirmAct;
      if (confirmAct) {
        confText.textContent = confirmAct.text;
        confOk.textContent = confirmAct.okLabel;
        confOk.disabled = anyBusy;
        confNo.disabled = anyBusy;
      }

      var showLog = logOpen || jobRun || partRun;
      logBox.hidden = !showLog;
      if ((jobRun || partRun) && !log.active()) log.start(false);
      else if (!jobRun && !partRun && log.active()) log.stop(true);

      more.hidden = msgEl.hidden && conf.hidden && logBox.hidden;
    }

    async function runAction(label, fn, opts) {
      if (busy) return;
      busy = true; busyLabel = label + '…';
      setMsg('');
      render();
      try {
        var res = await fn();
        if (opts && opts.withLog) { logOpen = true; log.start(true); }
        if (opts && opts.onDone) opts.onDone(res);
        if (opts && opts.watchJob) startGroupPoll(groupState);
        await fetchGroup(groupState, true);
      } catch (e) {
        setMsg(label + '失败：' + (apiErrInfo(e).error || errText(e)), true);
      } finally {
        busy = false; busyLabel = '';
        render();
      }
    }

    bAct.onclick = function () {
      if (!st) return;
      var label = st.installed ? '更新' : '安装';
      runAction(label, function () { return invoke('component_update', { id: id }); }, { withLog: true, watchJob: true });
    };
    bCheck.onclick = function () {
      runAction('检查更新', function () { return invoke('component_check', { id: id }); }, {
        onDone: function (res) {
          if (res && !res.updateAvailable) setMsg('已是最新版本。', false, true);
        },
      });
    };
    bStart.onclick = function () {
      runAction('启动', function () { return invoke('component_service', { id: id, action: 'start' }); });
    };
    bStop.onclick = function () {
      runAction('停止', function () { return invoke('component_service', { id: id, action: 'stop' }); });
    };
    bRestart.onclick = function () {
      runAction('重启', function () { return invoke('component_service', { id: id, action: 'restart' }); });
    };
    bAdmin.onclick = function () {
      // kiro_admin 向服务端取管理地址与密钥，开独立窗口并注入密钥
      runAction('打开管理页面', function () { return invoke('kiro_admin'); });
    };
    bNet.onclick = function () {
      if (!tn) return;
      netOpen = !netOpen;
      bNet.setAttribute('aria-expanded', String(netOpen));
      tn.setOpen(netOpen, true);
    };
    confNo.onclick = function () { confirmAct = null; render(); };
    confOk.onclick = function () {
      if (!confirmAct) return;
      var act = confirmAct; confirmAct = null;
      runAction(act.label, act.fn);
    };
    cs.onclick = async function () {
      if (!st || compJobRunning(st)) return;
      logOpen = !logOpen;
      render();
      if (logOpen && !logBox.textContent.trim()) {
        await log.once();
        if (!logBox.textContent.trim()) logBox.textContent = '暂无日志。\n';
      }
    };

    function setStatus(next) {
      st = next;
      render();
    }

    setStatus(c);
    return {
      id: id,
      el: root,
      setStatus: setStatus,
      isRunning: function () { return compJobRunning(st) || busy; },
      stopLog: function () { log.stop(false); },
    };
  }

  function renderGroupHeader(gs) {
    var s = gs.summary;
    gs.countEl.textContent = s && typeof s.total === 'number' ? String(s.total) : '';
    var html = '';
    if (!s || s.installed === null || s.installed === undefined) {
      // 未检查：保留空进度轨，芯片列与其它分组对齐
      html = '<span class="chip dash">—</span>';
      if (s && s.total > 0) html += '<span class="minibar"></span>';
    } else {
      var total = s.total || 0;
      var inst = s.installed || 0;
      var up = s.updates || 0;
      var run = s.running || 0;
      if (run > 0) html += '<span class="chip"><span class="spin" style="width:10px;height:10px"></span>' + run + ' 处理中</span>';
      if (up > 0) html += '<span class="chip warn"><span class="dot warn"></span>' + up + ' 可更新</span>';
      if (inst > 0) html += '<span class="chip"><span class="dot ok"></span>' + inst + ' 已装</span>';
      else html += '<span class="chip dash">未安装</span>';
      if (total > 0) {
        var okPct = Math.max(0, Math.min(100, ((inst - up) / total) * 100));
        var upPct = Math.max(0, Math.min(100 - okPct, (up / total) * 100));
        html += '<span class="minibar"><i class="a" style="width:' + okPct + '%"></i><i class="b" style="width:' + upPct + '%"></i></span>';
      }
    }
    gs.sumEl.innerHTML = html;
  }

  function showSkeleton(gs) {
    gs.bodyEl.innerHTML = '<div class="sk-wrap">'
      + '<div class="sk-line" style="width:70%"></div>'
      + '<div class="sk-line" style="width:55%"></div>'
      + '<div class="sk-line" style="width:62%"></div>'
      + '</div>';
  }

  function stopGroupPoll(gs) {
    if (gs.pollTimer) { clearTimeout(gs.pollTimer); gs.pollTimer = null; }
  }

  function startGroupPoll(gs) {
    stopGroupPoll(gs);
    if (!gs.open) return;
    gs.pollTimer = setTimeout(function () {
      gs.pollTimer = null;
      if (!gs.open || document.hidden) return;
      var hasRunning = gs.items.some(function (it) { return it.isRunning(); });
      if (!hasRunning) return;
      fetchGroup(gs, true).finally(function () {
        if (gs.open && gs.items.some(function (it) { return it.isRunning(); })) startGroupPoll(gs);
      });
    }, 2000);
  }

  function fetchGroup(gs, quiet) {
    if (gs.inFlight) return gs.inFlight;
    if (!gs.loaded && !quiet) showSkeleton(gs);
    var p = invoke('components_status', { group: gs.def.id }).then(function (res) {
      gs.loaded = true;
      gs.offline = !!(res && res.offline);
      gs.err = '';
      var rawList = res && Array.isArray(res.list) ? res.list : [];
      var list = rawList.filter(function (c) {
        return c && typeof c.id === 'string' && c.id !== 'server' && c.updatedBy !== 'client';
      });

      // Update summary for this group from fetched list
      var inst = 0, up = 0, run = 0;
      list.forEach(function (c) {
        if (c.installed) inst++;
        if (c.updateAvailable) up++;
        if (compJobRunning(c)) run++;
      });
      gs.summary = { total: list.length, installed: inst, updates: up, running: run };
      renderGroupHeader(gs);

      if (!list.length) {
        gs.items.forEach(function (it) { it.stopLog(); });
        gs.items = [];
        gs.itemMap = Object.create(null);
        gs.bodyEl.innerHTML = '<div class="comp-empty">此分组暂无组件</div>';
      } else {
        // Clear skeleton / error message on first real render
        if (!gs.items.length) gs.bodyEl.textContent = '';
        var seen = Object.create(null);
        var nextItems = [];
        list.forEach(function (c) {
          seen[c.id] = true;
          var item = gs.itemMap[c.id];
          if (!item) {
            item = createCompItem(gs, c);
            gs.itemMap[c.id] = item;
            gs.bodyEl.appendChild(item.el);
          } else {
            item.setStatus(c);
          }
          nextItems.push(item);
        });
        gs.items.forEach(function (it) {
          if (!seen[it.id]) { it.stopLog(); it.el.remove(); delete gs.itemMap[it.id]; }
        });
        gs.items = nextItems;
      }

      if (gs.open && run > 0) startGroupPoll(gs);
      else stopGroupPoll(gs);
      return res;
    }, function (e) {
      var info = apiErrInfo(e);
      gs.err = info.error || errText(e);
      if (!gs.items.length) {
        gs.bodyEl.innerHTML = '<div class="comp-empty error">读取失败：' + gs.err.replace(/[<>&]/g, '') + '</div>';
      }
    }).finally(function () {
      if (gs.inFlight === p) gs.inFlight = null;
    });
    gs.inFlight = p;
    return p;
  }

  function setGroupOpen(gs, open) {
    gs.open = open;
    gs.el.classList.toggle('open', open);
    gs.hdEl.setAttribute('aria-expanded', String(open));
    if (open) {
      fetchGroup(gs, false);
    } else {
      stopGroupPoll(gs);
    }
  }

  function buildGroups() {
    mountEl.textContent = '';
    GROUPS.forEach(function (def) {
      var el = h('div', 'grp');
      el.dataset.g = def.id;
      var hd = h('div', 'fold-hd');
      hd.setAttribute('role', 'button');
      hd.tabIndex = 0;
      hd.setAttribute('aria-expanded', 'false');
      var gico = h('span', 'gico ' + def.cls);
      gico.innerHTML = svg(def.icon);
      var gname = h('span', 'gname');
      gname.appendChild(document.createTextNode(def.name));
      var countEl = h('small', 'num');
      gname.appendChild(countEl);
      var sumEl = h('span', 'gsum');
      var chev = icon('chev', 'chev');
      hd.append(gico, gname, sumEl, chev);

      var fold = h('div', 'fold');
      var body = h('div', 'comps');
      fold.appendChild(body);
      el.append(hd, fold);
      mountEl.appendChild(el);

      var gs = {
        def: def,
        el: el,
        hdEl: hd,
        countEl: countEl,
        sumEl: sumEl,
        bodyEl: body,
        open: false,
        loaded: false,
        offline: false,
        summary: null,
        items: [],
        itemMap: Object.create(null),
        inFlight: null,
        pollTimer: null,
      };
      groupStates[def.id] = gs;
      renderGroupHeader(gs);

      hd.onclick = function () { setGroupOpen(gs, !gs.open); };
      hd.onkeydown = function (e) {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setGroupOpen(gs, !gs.open); }
      };
    });
  }

  function refreshSummary() {
    return invoke('components_summary').then(function (res) {
      summaryData = res;
      var groups = (res && res.groups) || {};
      GROUPS.forEach(function (def) {
        var gs = groupStates[def.id];
        if (!gs) return;
        gs.summary = groups[def.id] || { total: 0, installed: null, updates: null, running: 0 };
        if (res && typeof res.offline === 'boolean') gs.offline = res.offline;
        renderGroupHeader(gs);
      });
      return res;
    }).catch(function () {});
  }

  if (checkAllBtn) {
    checkAllBtn.onclick = function () {
      checkAllBtn.disabled = true;
      var tasks = [refreshSummary()];
      GROUPS.forEach(function (def) {
        var gs = groupStates[def.id];
        if (gs && gs.open) tasks.push(fetchGroup(gs, true));
      });
      Promise.all(tasks).finally(function () { checkAllBtn.disabled = false; });
    };
  }

  document.addEventListener('visibilitychange', function () {
    if (document.hidden) {
      GROUPS.forEach(function (def) { stopGroupPoll(groupStates[def.id]); });
    } else {
      GROUPS.forEach(function (def) {
        var gs = groupStates[def.id];
        if (gs && gs.open && gs.items.some(function (it) { return it.isRunning(); })) startGroupPoll(gs);
      });
    }
  });

  buildGroups();
  refreshSummary();

  window.__COSYEE_COMP_API__ = {
    refreshSummary: refreshSummary,
    openGroup: function (groupId) {
      var gs = groupStates[groupId];
      if (gs && !gs.open) setGroupOpen(gs, true);
      return gs ? gs.inFlight || Promise.resolve() : Promise.resolve();
    },
    focusComp: function (compId, groupId) {
      var targetGroup = groupId || (compId === 'gh' ? 'cli-tool' : null);
      var gs = targetGroup && groupStates[targetGroup];
      if (!gs) { flashHighlight(mountEl); return; }
      if (!gs.open) setGroupOpen(gs, true);
      Promise.resolve(gs.inFlight).then(function () {
        var it = gs.itemMap[compId];
        flashHighlight(it ? it.el : gs.el);
      });
    },
  };
})();
