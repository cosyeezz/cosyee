// 零依赖 CDP 浏览器驱动与拼图工具库（需要 Node >= 22）
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export function assertNode22() {
  if (typeof globalThis.WebSocket !== 'function' || typeof globalThis.fetch !== 'function') {
    process.stderr.write('错误: 缺少全局 WebSocket 或 fetch，需要 Node ≥ 22。\n');
    process.exit(1);
  }
}

assertNode22();

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function toPosixPath(filePath) {
  return path.resolve(filePath).replace(/\\/g, '/');
}

export function getFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      server.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

export function findBrowser() {
  const envPath = process.env.UI_BROWSER?.trim();
  if (envPath) {
    if (fs.existsSync(envPath)) return envPath;
    throw new Error(`环境变量 UI_BROWSER 指定的浏览器不存在: ${envPath}`);
  }

  const platform = process.platform;
  const candidates = [];

  if (platform === 'win32') {
    const pf = process.env['ProgramFiles'] || 'C:\\Program Files';
    const pf86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
    const localApp = process.env.LOCALAPPDATA || '';
    candidates.push(
      path.join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    );
    if (localApp) {
      candidates.push(
        path.join(localApp, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
        path.join(localApp, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      );
    }
  } else if (platform === 'darwin') {
    candidates.push(
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
    );
  } else {
    const names = ['google-chrome', 'chromium', 'chromium-browser', 'microsoft-edge'];
    const dirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
    for (const name of names) {
      for (const dir of dirs) {
        candidates.push(path.join(dir, name));
      }
    }
  }

  for (const p of candidates) {
    try {
      if (fs.existsSync(p) && fs.statSync(p).isFile()) return p;
    } catch {
      // 忽略权限或无效路径
    }
  }

  throw new Error('未找到可用的 Chromium/Chrome/Edge 浏览器，请设置环境变量 UI_BROWSER 指向浏览器可执行文件。');
}

export function createCdpClient(wsUrl, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    let nextId = 0;
    const pending = new Map();
    const listeners = new Map();
    let closed = false;

    const timer = setTimeout(() => {
      try { ws.close(); } catch { /* ignore */ }
      reject(new Error(`连接 CDP WebSocket 超时: ${wsUrl}`));
    }, timeoutMs);

    ws.addEventListener('open', () => {
      clearTimeout(timer);
      resolve(client);
    });

    ws.addEventListener('error', (ev) => {
      clearTimeout(timer);
      if (ws.readyState !== WebSocket.OPEN) {
        reject(new Error(`连接 CDP WebSocket 失败: ${ev?.message || wsUrl}`));
      }
    });

    ws.addEventListener('close', () => {
      closed = true;
      for (const [, entry] of pending) {
        entry.reject(new Error(`CDP 连接已关闭（等待 ${entry.method} 响应）`));
      }
      pending.clear();
    });

    ws.addEventListener('message', (ev) => {
      let msg;
      try {
        msg = JSON.parse(String(ev.data));
      } catch {
        return;
      }
      if (typeof msg.id === 'number') {
        const entry = pending.get(msg.id);
        if (!entry) return;
        pending.delete(msg.id);
        if (msg.error) {
          const detail = msg.error.message || JSON.stringify(msg.error);
          entry.reject(new Error(`CDP ${entry.method} 失败: ${detail}`));
        } else {
          entry.resolve(msg.result);
        }
        return;
      }
      if (msg.method) {
        const set = listeners.get(msg.method);
        if (set) {
          for (const cb of [...set]) {
            try { cb(msg.params); } catch { /* 忽略回调内部未捕获异常 */ }
          }
        }
      }
    });

    const client = {
      send(method, params = {}) {
        if (closed || ws.readyState !== WebSocket.OPEN) {
          return Promise.reject(new Error(`CDP 未连接，无法发送 ${method}`));
        }
        return new Promise((res, rej) => {
          const id = ++nextId;
          pending.set(id, { method, resolve: res, reject: rej });
          ws.send(JSON.stringify({ id, method, params }));
        });
      },
      on(method, cb) {
        let set = listeners.get(method);
        if (!set) {
          set = new Set();
          listeners.set(method, set);
        }
        set.add(cb);
        return () => set.delete(cb);
      },
      async evaluate(expression) {
        const res = await client.send('Runtime.evaluate', {
          expression,
          awaitPromise: true,
          returnByValue: true,
        });
        if (res?.exceptionDetails) {
          const ex = res.exceptionDetails;
          const desc = ex.exception?.description
            || (ex.exception?.value !== undefined ? String(ex.exception.value) : '')
            || ex.text
            || '未知页面异常';
          throw new Error(`页面脚本执行异常: ${desc}`);
        }
        return res?.result?.value;
      },
      close() {
        if (!closed) {
          closed = true;
          try { ws.close(); } catch { /* ignore */ }
        }
      },
    };
  });
}

const PROFILE_PREFIX = 'ui-shot-';
const OWNER_FILE = 'ui-shot-owner.json';
// 没有属主记录的旧目录（旧版脚本留下的）超过这个时长视为残留
const LEGACY_ORPHAN_MS = 60 * 60 * 1000;
// 属主进程号可能被复用，超过这个时长一律视为残留（单次截图不会跑这么久）
const MAX_PROFILE_AGE_MS = 6 * 60 * 60 * 1000;
// Chromium 时间戳：1601-01-01 起的微秒数
const CHROMIUM_EPOCH_OFFSET_US = 11644473600000000n;

function killByUserDataDirs(userDataDirs) {
  const names = userDataDirs
    .map((dir) => path.basename(dir))
    .filter((name) => name && name.startsWith(PROFILE_PREFIX));
  if (names.length === 0) return;

  if (process.platform === 'win32') {
    const list = names.map((name) => `'${name.replace(/'/g, "''")}'`).join(',');
    const ps = `$names = @(${list}); Get-CimInstance Win32_Process | Where-Object { $cl = $_.CommandLine; $_.ProcessId -ne $PID -and $cl -and $cl.Contains('--user-data-dir') -and ($names | Where-Object { $cl.Contains($_) }) } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`;
    spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', ps], {
      stdio: 'ignore',
      windowsHide: true,
    });
  } else {
    for (const dir of userDataDirs) {
      spawnSync('pkill', ['-f', dir], { stdio: 'ignore' });
    }
  }
}

function killByUserDataDir(userDataDir) {
  killByUserDataDirs([userDataDir]);
}

/**
 * 预先写好 Local State 里的系统密码检查缓存。
 * Windows 上 Chromium（Edge / Chrome）发现新配置目录里没有这份缓存，会用空密码对当前账户
 * 调一次 LogonUser 判断系统密码是否为空。账户有密码时这次登录必然失败，计入账户锁定次数；
 * 截图每次都用全新目录，十来张截图就能把账户锁住。缓存里的修改时间不早于密码实际修改时间时
 * Chromium 直接用缓存、不再试登录，所以写入当前时间。
 */
export function seedLocalState(userDataDir, now = Date.now()) {
  const lastChanged = BigInt(Math.floor(now)) * 1000n + CHROMIUM_EPOCH_OFFSET_US;
  const state = {
    password_manager: {
      os_password_blank: false,
      os_password_last_changed: String(lastChanged),
    },
  };
  fs.writeFileSync(path.join(userDataDir, 'Local State'), JSON.stringify(state));
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

export function isOrphanProfile(userDataDir, now = Date.now(), pidAlive = isPidAlive) {
  let owner = null;
  try {
    owner = JSON.parse(fs.readFileSync(path.join(userDataDir, OWNER_FILE), 'utf8'));
  } catch {
    owner = null;
  }
  if (owner && Number.isFinite(owner.startedAt)) {
    if (now - owner.startedAt > MAX_PROFILE_AGE_MS) return true;
    return !pidAlive(owner.pid);
  }
  let createdAt;
  try {
    const st = fs.statSync(userDataDir);
    createdAt = st.birthtimeMs > 0 ? st.birthtimeMs : st.mtimeMs;
  } catch {
    return false;
  }
  return now - createdAt > LEGACY_ORPHAN_MS;
}

/**
 * 清理上次截图进程被强制结束后留下的无界面浏览器和临时配置目录。
 * 只动属主进程已退出（或旧版无属主记录且超过 1 小时）的目录，正在跑的其他截图不受影响。
 */
export function sweepOrphanProfiles(tmpDir = os.tmpdir(), now = Date.now()) {
  let entries;
  try {
    entries = fs.readdirSync(tmpDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const orphans = entries
    .filter((ent) => ent.isDirectory() && ent.name.startsWith(PROFILE_PREFIX))
    .map((ent) => path.join(tmpDir, ent.name))
    .filter((dir) => isOrphanProfile(dir, now));
  if (orphans.length === 0) return [];

  killByUserDataDirs(orphans);
  const removed = [];
  for (const dir of orphans) {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
    } catch {
      // 句柄未释放的留到下次再清
    }
    if (!fs.existsSync(dir)) removed.push(dir);
  }
  return removed;
}

async function removeTempDir(userDataDir) {
  for (let i = 0; i < 8; i++) {
    try {
      fs.rmSync(userDataDir, { recursive: true, force: true });
      if (!fs.existsSync(userDataDir)) return;
    } catch {
      // Windows 上浏览器子进程刚退出时文件句柄可能短暂未释放
    }
    if (i === 3) {
      killByUserDataDir(userDataDir);
    }
    await sleep(200 * (i + 1));
  }
}

async function waitForEndpoints(port, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  let version = null;
  let pageTarget = null;

  while (Date.now() < deadline) {
    try {
      if (!version) {
        const vr = await fetch(`http://127.0.0.1:${port}/json/version`);
        if (vr.ok) version = await vr.json();
      }
      const tr = await fetch(`http://127.0.0.1:${port}/json`);
      if (tr.ok) {
        const targets = await tr.json();
        pageTarget = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
      }
      if (version?.webSocketDebuggerUrl && pageTarget?.webSocketDebuggerUrl) {
        return {
          browserWsUrl: version.webSocketDebuggerUrl,
          pageWsUrl: pageTarget.webSocketDebuggerUrl,
        };
      }
    } catch {
      // 浏览器仍在启动中
    }
    await sleep(150);
  }

  throw new Error(`等待浏览器调试端口 ${port} 就绪超时。`);
}

export async function launchBrowser(options = {}) {
  const {
    width = 1280,
    height = 900,
    deviceScaleFactor = 1,
    reduceMotion = false,
  } = options;

  const browserPath = findBrowser();
  const port = await getFreePort();
  sweepOrphanProfiles();
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), PROFILE_PREFIX));
  fs.writeFileSync(
    path.join(userDataDir, OWNER_FILE),
    JSON.stringify({ pid: process.pid, startedAt: Date.now() }),
  );
  seedLocalState(userDataDir);

  const args = [
    '--headless=new',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${userDataDir}`,
    `--window-size=${width},${height}`,
    'about:blank',
  ];

  const child = spawn(browserPath, args, {
    stdio: 'ignore',
    windowsHide: true,
  });

  let exited = false;
  const exitPromise = new Promise((resolve) => {
    child.once('exit', () => {
      exited = true;
      resolve();
    });
    child.once('error', () => {
      exited = true;
      resolve();
    });
  });

  let browserWsUrl = '';
  let cdp = null;
  let closing = null;

  const close = () => {
    if (closing) return closing;
    closing = (async () => {
      process.off('SIGINT', onSignal);
      process.off('SIGTERM', onSignal);

      if (cdp) {
        cdp.close();
        cdp = null;
      }

      if (browserWsUrl) {
        try {
          const bws = await createCdpClient(browserWsUrl, 3000);
          await bws.send('Browser.close').catch(() => {});
          bws.close();
        } catch {
          // 忽略关闭阶段连接失败
        }
      }

      if (!exited) {
        await Promise.race([exitPromise, sleep(3000)]);
      }

      if (!exited) {
        killByUserDataDir(userDataDir);
        await Promise.race([exitPromise, sleep(1000)]);
      } else {
        // 给浏览器子进程一点时间释放锁，若仍残留会在 removeTempDir 中兜底清理
        await sleep(150);
      }

      await removeTempDir(userDataDir);
    })();
    return closing;
  };

  const onSignal = async () => {
    await close();
    process.exit(130);
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);

  try {
    const endpoints = await waitForEndpoints(port);
    browserWsUrl = endpoints.browserWsUrl;
    cdp = await createCdpClient(endpoints.pageWsUrl);

    await cdp.send('Page.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width,
      height,
      deviceScaleFactor,
      mobile: false,
    });
    await cdp.send('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-reduced-motion', value: reduceMotion ? 'reduce' : 'no-preference' }],
    });
    await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true });

    return {
      cdp,
      port,
      userDataDir,
      browserPath,
      close,
    };
  } catch (err) {
    await close();
    throw err;
  }
}

export async function navigateAndWait(cdp, url, waitMs = 1500, loadTimeoutMs = 30000) {
  let off = () => {};
  const loaded = new Promise((resolve) => {
    const timer = setTimeout(() => {
      off();
      resolve();
    }, loadTimeoutMs);
    off = cdp.on('Page.loadEventFired', () => {
      clearTimeout(timer);
      off();
      resolve();
    });
  });

  const nav = await cdp.send('Page.navigate', { url });
  if (nav?.errorText) {
    off();
    throw new Error(`页面导航失败 (${url}): ${nav.errorText}`);
  }
  await loaded;
  if (waitMs > 0) await sleep(waitMs);
}

function toBase64(png) {
  return Buffer.isBuffer(png) ? png.toString('base64') : String(png);
}

function escapeHtml(text) {
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * 网格拼图：支持录帧裁剪缩放模式（grid）、自适应总览图模式（sheet）、残影叠加模式（ghost）与并排/上下对比模式（compare）。
 */
export async function stitchGrid(session, items, options = {}) {
  if (!items || items.length === 0) {
    throw new Error('拼图失败: 没有可拼接的图片。');
  }

  const {
    cols = 4,
    scale = 1,
    clip = null,
    viewportWidth = null,
    viewportHeight = null,
    gap = 6,
    padding = 6,
    background = '#2b2b2b',
    mode = 'grid', // 'grid' | 'compare' | 'sheet'
    outPath = null,
    rowLabels = null,
    maxEdge = mode === 'compare' ? null : 1568,
    ghost = false,
    stack = 'h', // 'h' | 'v'
  } = options;

  let html = '';
  let targetW = 1280;
  let targetH = 900;

  if (ghost) {
    const opacity = (1 / items.length).toFixed(4);
    if (clip || viewportWidth) {
      const cw = clip ? clip.width : (viewportWidth || 1280);
      const ch = clip ? clip.height : (viewportHeight || 900);
      const cellW = Math.max(1, Math.round(cw * scale));
      const cellH = Math.max(1, Math.round(ch * scale));
      const imgLeft = -Math.round((clip?.x || 0) * scale);
      const imgTop = -Math.round((clip?.y || 0) * scale);
      const imgW = viewportWidth ? Math.round(viewportWidth * scale) : cellW;
      targetW = padding * 2 + cellW;
      targetH = padding * 2 + cellH;
      const imgs = items.map((item) => `<img src="data:image/png;base64,${toBase64(item.png)}" />`).join('');
      html = `<!doctype html><html><head><meta charset="utf-8"><style>
        * { box-sizing: border-box; }
        html, body { margin: 0; padding: 0; background: ${background}; }
        .wrap { padding: ${padding}px; background: ${background}; display: inline-block; }
        .cell { position: relative; width: ${cellW}px; height: ${cellH}px; overflow: hidden; background: #1e1e1e; }
        .cell img { position: absolute; left: ${imgLeft}px; top: ${imgTop}px; width: ${imgW}px; display: block; opacity: ${opacity}; }
      </style></head><body><div class="wrap" id="root"><div class="cell">${imgs}</div></div></body></html>`;
    } else {
      const imgs = items.map((item, idx) => `<img class="${idx === 0 ? 'base' : 'layer'}" src="data:image/png;base64,${toBase64(item.png)}" />`).join('');
      html = `<!doctype html><html><head><meta charset="utf-8"><style>
        * { box-sizing: border-box; }
        html, body { margin: 0; padding: 0; background: ${background}; }
        .wrap { padding: ${padding}px; background: ${background}; display: inline-block; }
        .cell { position: relative; display: inline-block; background: #1e1e1e; }
        .cell img.base { display: block; opacity: ${opacity}; }
        .cell img.layer { position: absolute; left: 0; top: 0; display: block; opacity: ${opacity}; }
      </style></head><body><div class="wrap" id="root"><div class="cell">${imgs}</div></div></body></html>`;
    }
  } else if (mode === 'compare') {
    const dir = stack === 'v' ? 'column' : 'row';
    const cards = items.map((item) => {
      const b64 = toBase64(item.png);
      const label = item.label ?? '';
      return `<div class="cell"><div class="label">${escapeHtml(label)}</div><div class="frame"><img src="data:image/png;base64,${b64}" /></div></div>`;
    }).join('');

    html = `<!doctype html><html><head><meta charset="utf-8"><style>
      * { box-sizing: border-box; }
      html, body { margin: 0; padding: 0; background: ${background}; }
      .wrap { display: inline-flex; flex-direction: ${dir}; align-items: stretch; gap: ${gap}px; padding: ${padding}px; background: ${background}; }
      .cell { display: flex; flex-direction: column; background: #1e1e1e; }
      .label { padding: 6px 10px; background: #ffd400; color: #111; font: 700 14px/1.2 system-ui, sans-serif; white-space: nowrap; }
      .frame { flex: 1; display: flex; align-items: flex-start; justify-content: center; background: #1e1e1e; }
      .frame img { display: block; }
    </style></head><body><div class="wrap" id="root">${cards}</div></body></html>`;
  } else if (mode === 'sheet') {
    const actualCols = Math.min(Math.max(1, cols), items.length);
    const parts = [];
    for (let i = 0; i < items.length; i++) {
      if (rowLabels && i % actualCols === 0) {
        const rLabel = rowLabels[Math.floor(i / actualCols)];
        if (rLabel !== undefined && rLabel !== null && rLabel !== '') {
          parts.push(`<div class="row-label">${escapeHtml(rLabel)}</div>`);
        }
      }
      const item = items[i];
      const b64 = toBase64(item.png);
      const label = item.label ?? '';
      const header = label !== '' ? `<div class="label">${escapeHtml(label)}</div>` : '';
      parts.push(`<div class="cell">${header}<div class="frame"><img src="data:image/png;base64,${b64}" /></div></div>`);
    }

    html = `<!doctype html><html><head><meta charset="utf-8"><style>
      * { box-sizing: border-box; }
      html, body { margin: 0; padding: 0; background: ${background}; }
      .grid { display: inline-grid; grid-template-columns: repeat(${actualCols}, auto); align-items: start; justify-items: start; gap: ${gap}px; padding: ${padding}px; background: ${background}; }
      .row-label { grid-column: 1 / -1; width: 100%; padding: 4px 10px; background: #3c3c3c; color: #f4f4f4; font: 700 13px/1.3 system-ui, sans-serif; }
      .cell { display: flex; flex-direction: column; background: #1e1e1e; }
      .label { padding: 5px 8px; background: #ffd400; color: #111; font: 700 13px/1.2 system-ui, sans-serif; white-space: nowrap; }
      .frame { display: flex; align-items: flex-start; justify-content: flex-start; background: #1e1e1e; }
      .frame img { display: block; }
    </style></head><body><div class="grid" id="root">${parts.join('')}</div></body></html>`;
  } else {
    const cw = clip ? clip.width : (viewportWidth || 1280);
    const ch = clip ? clip.height : (viewportHeight || 900);
    const cellW = Math.max(1, Math.round(cw * scale));
    const cellH = Math.max(1, Math.round(ch * scale));
    const imgLeft = -Math.round((clip?.x || 0) * scale);
    const imgTop = -Math.round((clip?.y || 0) * scale);
    const imgW = viewportWidth ? Math.round(viewportWidth * scale) : cellW;
    const actualCols = Math.min(Math.max(1, cols), items.length);
    const rows = Math.ceil(items.length / actualCols);

    targetW = padding * 2 + actualCols * cellW + (actualCols - 1) * gap;
    targetH = padding * 2 + rows * cellH + (rows - 1) * gap + (rowLabels ? rows * 28 : 0);

    const parts = [];
    for (let i = 0; i < items.length; i++) {
      if (rowLabels && i % actualCols === 0) {
        const rLabel = rowLabels[Math.floor(i / actualCols)];
        if (rLabel !== undefined && rLabel !== null && rLabel !== '') {
          parts.push(`<div class="row-label">${escapeHtml(rLabel)}</div>`);
        }
      }
      const item = items[i];
      const b64 = toBase64(item.png);
      const label = item.label ?? '';
      const tag = label !== '' ? `<span class="tag">${escapeHtml(label)}</span>` : '';
      parts.push(`<div class="cell"><img src="data:image/png;base64,${b64}" />${tag}</div>`);
    }

    html = `<!doctype html><html><head><meta charset="utf-8"><style>
      * { box-sizing: border-box; }
      html, body { margin: 0; padding: 0; background: ${background}; }
      .grid { display: grid; grid-template-columns: repeat(${actualCols}, ${cellW}px); gap: ${gap}px; padding: ${padding}px; width: ${targetW}px; background: ${background}; }
      .row-label { grid-column: 1 / -1; padding: 4px 8px; background: #3c3c3c; color: #f4f4f4; font: 700 13px/1.3 system-ui, sans-serif; }
      .cell { position: relative; width: ${cellW}px; height: ${cellH}px; overflow: hidden; background: #1e1e1e; }
      .cell img { position: absolute; left: ${imgLeft}px; top: ${imgTop}px; width: ${imgW}px; display: block; }
      .tag { position: absolute; left: 4px; top: 4px; background: #ffd400; color: #111; padding: 1px 5px; font: 700 12px/1.3 system-ui, sans-serif; border-radius: 2px; }
    </style></head><body><div class="grid" id="root">${parts.join('')}</div></body></html>`;
  }

  const htmlFile = path.join(session.userDataDir, `stitch-${Date.now()}-${Math.random().toString(36).slice(2, 7)}.html`);
  fs.writeFileSync(htmlFile, html, 'utf8');

  const { cdp } = session;
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: Math.max(1, Math.ceil(targetW)),
    height: Math.max(1, Math.ceil(targetH)),
    deviceScaleFactor: 1,
    mobile: false,
  });

  await navigateAndWait(cdp, pathToFileURL(htmlFile).href, 0);

  // 等待全部图片加载与解码完成
  const size = await cdp.evaluate(`(async () => {
    const imgs = Array.from(document.querySelectorAll('img'));
    await Promise.all(imgs.map((img) => {
      if (img.complete && img.naturalWidth > 0) {
        return img.decode ? img.decode().catch(() => {}) : Promise.resolve();
      }
      return new Promise((res, rej) => {
        img.addEventListener('load', () => {
          if (img.decode) img.decode().then(res, res);
          else res();
        }, { once: true });
        img.addEventListener('error', () => rej(new Error('拼图图片加载失败')), { once: true });
      });
    }));
    const root = document.getElementById('root');
    const r = root ? root.getBoundingClientRect() : { width: document.body.scrollWidth, height: document.body.scrollHeight };
    return { width: Math.ceil(r.width), height: Math.ceil(r.height) };
  })()`);

  let finalW = Math.max(1, size.width);
  let finalH = Math.max(1, size.height);

  if (maxEdge && maxEdge > 0 && Math.max(finalW, finalH) > maxEdge) {
    const ratio = maxEdge / Math.max(finalW, finalH);
    finalW = Math.max(1, Math.round(finalW * ratio));
    finalH = Math.max(1, Math.round(finalH * ratio));
    await cdp.evaluate(`(() => {
      const root = document.getElementById('root');
      if (root) {
        root.style.transformOrigin = '0 0';
        root.style.transform = 'scale(' + ${ratio} + ')';
      }
    })()`);
  }

  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: finalW,
    height: finalH,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await sleep(60);

  const shot = await cdp.send('Page.captureScreenshot', {
    format: 'png',
    captureBeyondViewport: true,
    clip: { x: 0, y: 0, width: finalW, height: finalH, scale: 1 },
  });

  const buf = Buffer.from(shot.data, 'base64');
  if (outPath) {
    const resolved = path.resolve(outPath);
    fs.mkdirSync(path.dirname(resolved), { recursive: true });
    fs.writeFileSync(resolved, buf);
    return { file: toPosixPath(resolved), width: finalW, height: finalH };
  }
  return { buffer: buf, width: finalW, height: finalH };
}

/**
 * 在浏览器 canvas 中逐像素比对成对 PNG 图片，无需在 Node 端解码 PNG。
 */
export async function diffImages(session, pairs, options = {}) {
  const { threshold = 0.005, channelTolerance = 2 } = options;
  const { cdp } = session;
  await navigateAndWait(cdp, 'about:blank', 0);

  const results = [];
  for (const pair of pairs) {
    const baseB64 = toBase64(pair.basePng);
    const curB64 = toBase64(pair.curPng);
    const res = await cdp.evaluate(`(async () => {
      const loadImg = (b64) => new Promise((resolve, reject) => {
        const img = new Image();
        img.onload = () => {
          if (img.decode) img.decode().then(() => resolve(img), () => resolve(img));
          else resolve(img);
        };
        img.onerror = () => reject(new Error('比对图片解码失败'));
        img.src = 'data:image/png;base64,' + b64;
      });
      const [img1, img2] = await Promise.all([
        loadImg(${JSON.stringify(baseB64)}),
        loadImg(${JSON.stringify(curB64)}),
      ]);
      const w = Math.max(img1.naturalWidth, img2.naturalWidth, 1);
      const h = Math.max(img1.naturalHeight, img2.naturalHeight, 1);
      const c1 = document.createElement('canvas');
      c1.width = w; c1.height = h;
      const ctx1 = c1.getContext('2d');
      ctx1.drawImage(img1, 0, 0);
      const d1 = ctx1.getImageData(0, 0, w, h).data;

      const c2 = document.createElement('canvas');
      c2.width = w; c2.height = h;
      const ctx2 = c2.getContext('2d');
      ctx2.drawImage(img2, 0, 0);
      const d2 = ctx2.getImageData(0, 0, w, h).data;

      const tol = ${channelTolerance};
      const total = w * h;
      let diffPixels = 0;
      const out = new Uint8ClampedArray(d1.length);
      for (let i = 0; i < d1.length; i += 4) {
        const dr = Math.abs(d1[i] - d2[i]);
        const dg = Math.abs(d1[i + 1] - d2[i + 1]);
        const db = Math.abs(d1[i + 2] - d2[i + 2]);
        const da = Math.abs(d1[i + 3] - d2[i + 3]);
        if (dr > tol || dg > tol || db > tol || da > tol) {
          diffPixels++;
          out[i] = 255;
          out[i + 1] = 40;
          out[i + 2] = 80;
          out[i + 3] = 255;
        } else {
          const lum = Math.round((d2[i] * 0.299 + d2[i + 1] * 0.587 + d2[i + 2] * 0.114) * 0.35);
          out[i] = lum;
          out[i + 1] = lum;
          out[i + 2] = lum;
          out[i + 3] = 255;
        }
      }
      const ratio = total > 0 ? Math.round((diffPixels / total) * 1000000) / 1000000 : 0;
      let diffPng = null;
      if (ratio > ${threshold}) {
        const cd = document.createElement('canvas');
        cd.width = w; cd.height = h;
        const ctxd = cd.getContext('2d');
        ctxd.putImageData(new ImageData(out, w, h), 0, 0);
        diffPng = cd.toDataURL('image/png').split(',')[1];
      }
      return { ratio, diffPixels, totalPixels: total, width: w, height: h, diffPng };
    })()`);
    results.push({ file: pair.file, ...res });
  }
  return results;
}
