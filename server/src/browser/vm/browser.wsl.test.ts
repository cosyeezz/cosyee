// 单独显式启用。只复用/创建 cosyee-engine-test-browser-* 测试发行版，绝不注销已有发行版。
import { it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build } from 'esbuild';
import { browserSite, prepareNetwork, removeNetwork, verifyNetwork } from './network.js';
import type { VmHost } from '../../engine/contract.js';

const ubuntu = 'bb415d824822c4b878125729af451a5d18fb13d1cf5cbed9a7393ad64ac6039e';
const node = 'e18f625c59096773a08eabc889e41a9b44a265478ca3ad36441b66f8216dde17';
const chrome = '41145cd1d7b45a1e6138cb5dd57af3ceadd500693c011638c9befc8be8cede84';
// 存放发行版镜像和虚拟磁盘的目录。
const base = process.env.COSYEE_ENGINE_VM_DIR ?? '';
const prefix = 'cosyee-engine-test-browser-';

function checked(file: string, hash: string): Buffer {
  const bytes = readFileSync(file);
  expect(createHash('sha256').update(bytes).digest('hex')).toBe(hash);
  return bytes;
}

function run(stage: string, exe: string, args: string[], input?: Buffer | string): string {
  const r = spawnSync(exe, args, { windowsHide: true, input, timeout: 360000, maxBuffer: 8 << 20 });
  // 不转发原始日志、命令行、网络或 Chrome 输出。
  if (r.status !== 0) throw new Error(stage + ' failed: ' + (r.status ?? r.error?.name));
  return r.stdout.toString().trim();
}

function terminate(name: string): void {
  spawnSync('wsl.exe', ['--terminate', name], { windowsHide: true, timeout: 60000, maxBuffer: 1 << 20 });
}

function listTestDistros(): string[] {
  const r = spawnSync('wsl.exe', ['-l', '-q'], { windowsHide: true, timeout: 30000, maxBuffer: 4 << 20 });
  if (r.status !== 0) return [];
  let text = r.stdout.toString('utf16le').replace(/\0/g, '');
  if (!text.includes('\n') && r.stdout.toString('utf8').includes('\n')) text = r.stdout.toString('utf8');
  return text.split(/\r?\n/).map(name => name.trim()).filter(name => name.startsWith(prefix));
}

const complete = `
test -x /opt/runtime/bin/node
test -x /opt/google/chrome/chrome
test -x /usr/bin/Xvfb
command -v xdotool >/dev/null
command -v ip >/dev/null
command -v bwrap >/dev/null
id browser >/dev/null
python3 -c 'import Xlib, PIL'
test -f /etc/wsl.conf
grep -q '^appendWindowsPath=false' /etc/wsl.conf
test ! -e /mnt/c/Windows
`;

const image = String.raw`
import io, sys, tarfile
with tarfile.open(sys.argv[1], 'r:gz') as src, tarfile.open(sys.argv[2], 'x') as out:
    for entry in src:
        if entry.name.removeprefix('./') in ('etc/wsl.conf', 'etc/wsl-distribution.conf'):
            continue
        out.addfile(entry, src.extractfile(entry) if entry.isfile() else None)
    data = b"[boot]\nsystemd=false\n[automount]\nenabled=false\nmountFsTab=false\n[interop]\nenabled=false\nappendWindowsPath=false\n"
    cfg = tarfile.TarInfo('etc/wsl.conf')
    cfg.size = len(data)
    out.addfile(cfg, io.BytesIO(data))
`;

const probe = String.raw`
import { BrowserGuest } from './guest.ts';
import { spawn as realSpawn, spawnSync } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';

const handlers = new Map();
const pages = new Set();
let chrome = null;
let tapSerial = 900000;
const pending = new Map();
const decoder = new StringDecoder('utf8');
let tapBuffer = '';
let xvfbOut = '';
let xvfbDisplay = '';

const spawnTap = (exe, args, opts) => {
  const child = realSpawn(exe, args, opts);
  if (args.includes('-displayfd')) {
    child.stdout.on('data', chunk => {
      xvfbOut += chunk.toString();
      const num = xvfbOut.trim().split(/\s+/)[0];
      if (/^\d+$/.test(num)) xvfbDisplay = ':' + num;
    });
  }
  if (args.includes('--remote-debugging-pipe')) {
    chrome = child;
    const out = child.stdio[4];
    out.on('data', chunk => {
      tapBuffer += typeof chunk === 'string' ? chunk : decoder.write(chunk);
      let pos;
      while ((pos = tapBuffer.indexOf('\0')) !== -1) {
        const raw = tapBuffer.slice(0, pos);
        tapBuffer = tapBuffer.slice(pos + 1);
        let msg;
        try { msg = JSON.parse(raw); } catch { continue; }
        if (msg && msg.id && pending.has(msg.id)) {
          const waiter = pending.get(msg.id);
          pending.delete(msg.id);
          if (msg.error) waiter.reject(new Error('tap'));
          else waiter.resolve(msg.result);
        }
      }
    });
  }
  return child;
};

const tapCall = (method, params, sessionId) => new Promise((resolve, reject) => {
  if (!chrome) { reject(new Error('tap')); return; }
  const id = ++tapSerial;
  pending.set(id, { resolve, reject });
  const msg = { id, method, params };
  if (sessionId) msg.sessionId = sessionId;
  chrome.stdio[3].write(JSON.stringify(msg) + '\0');
});

const guest = new BrowserGuest('test', spawnTap);
guest.bind({
  handle: (method, fn) => { handlers.set(method, fn); return () => handlers.delete(method); },
  on: () => () => {},
  emit: (method, payload) => {
    if (method === 'browser.page') pages.add(payload.targetId);
    if (method === 'browser.gone') pages.delete(payload);
  },
});
const call = action => handlers.get('browser.action')(action);
const valid = picture => picture.data.startsWith('/9j/') && picture.data.length > 1000 &&
  picture.metadata.deviceWidth > 0;
let stage = 1;
try {
  await handlers.get('browser.start')({ key: 'test', netns: process.argv[2] });
  stage = 2;
  const targetId = await call({ type: 'new' });
  stage = 3;
  await call({ type: 'activate', targetId });
  stage = 4;
  if (!valid(await call({ type: 'frame', targetId, window: false }))) throw new Error();
  stage = 5;
  if (!valid(await call({ type: 'frame', targetId, window: true }))) throw new Error();
  await call({
    type: 'input', targetId, window: true,
    input: { type: 'input_mouse', eventType: 'mouseMoved', button: 'none', x: 80, y: 80 },
  });
  stage = 6;

  const attach = await tapCall('Target.attachToTarget', { targetId, flatten: true });
  const probeSession = attach.sessionId;
  const evaluate = async expression => {
    const result = await tapCall('Runtime.evaluate', {
      expression, returnByValue: true, awaitPromise: true,
    }, probeSession);
    if (result.exceptionDetails) throw new Error();
    return result.result.value;
  };
  const html = '<!doctype html><html><body style="margin:0">' +
    '<textarea id="inp" spellcheck="false" style="position:fixed;left:0;top:0;width:100%;height:100%;' +
    'margin:0;padding:4px 10px;border:0;outline:0;resize:none;font-family:monospace;font-size:20px;' +
    'line-height:24px"></textarea></body></html>';
  const nav = await tapCall('Page.navigate', {
    url: 'data:text/html;charset=utf-8,' + encodeURIComponent(html),
  }, probeSession);
  if (nav && nav.errorText) throw new Error();
  let ready = false;
  for (let i = 0; i < 50; i++) {
    try {
      ready = await evaluate("document.readyState === 'complete' && !!document.getElementById('inp')");
    } catch {}
    if (ready) break;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  if (!ready) throw new Error();
  stage = 7;

  const mouse = (eventType, x, y, button, clickCount) => call({
    type: 'input', targetId, window: true,
    input: {
      type: 'input_mouse', eventType, x, y, button,
      ...(clickCount === undefined ? {} : { clickCount }),
    },
  });
  const click = async (x, y, count) => {
    await mouse('mouseMoved', x, y, 'none');
    await mouse('mousePressed', x, y, 'left', count);
    await mouse('mouseReleased', x, y, 'left', count);
  };
  const key = (eventType, keyName, code, modifiers, text, vk) => call({
    type: 'input', targetId, window: true,
    input: {
      type: 'input_keyboard', eventType, key: keyName, code, modifiers,
      ...(text ? { text } : {}),
      ...(vk ? { windowsVirtualKeyCode: vk } : {}),
    },
  });
  const settle = ms => new Promise(resolve => setTimeout(resolve, ms));
  const pointerMask = () => {
    if (!xvfbDisplay) throw new Error();
    const r = spawnSync('/usr/bin/python3', ['-I', '-c',
      'import sys; from Xlib import display; ' +
      'print(display.Display(sys.argv[1]).screen().root.query_pointer().mask)',
      xvfbDisplay], { encoding: 'utf8', env: { ...process.env, DISPLAY: xvfbDisplay } });
    if (r.status !== 0) throw new Error();
    return Number(r.stdout.trim());
  };

  await click(200, 400, 1);
  await settle(100);
  if (await evaluate("document.activeElement && document.activeElement.id") !== 'inp') throw new Error();
  stage = 8;

  await evaluate("(function(){var i=document.getElementById('inp');i.value='';i.focus();i.setSelectionRange(0,0);})()");
  await key('keyDown', 'Shift', 'ShiftLeft', 8);
  await key('keyDown', 'A', 'KeyA', 8, 'A', 65);
  await key('keyUp', 'A', 'KeyA', 8);
  await key('keyUp', 'Shift', 'ShiftLeft', 0);
  await settle(150);
  if (await evaluate("document.getElementById('inp').value") !== 'A') throw new Error();
  stage = 9;

  await evaluate("(function(){var i=document.getElementById('inp');i.value='hello world';i.focus();i.setSelectionRange(0,0);})()");
  await key('keyDown', 'Control', 'ControlLeft', 2);
  await key('keyDown', 'a', 'KeyA', 2, undefined, 65);
  await key('keyUp', 'a', 'KeyA', 2);
  await key('keyUp', 'Control', 'ControlLeft', 0);
  await settle(150);
  const selection = await evaluate("[document.getElementById('inp').selectionStart,document.getElementById('inp').selectionEnd]");
  if (selection[0] !== 0 || selection[1] !== 11) throw new Error();
  stage = 10;

  await call({ type: 'input', targetId, window: true, input: { type: 'input_text', text: 'abc def' } });
  await settle(250);
  if (await evaluate("document.getElementById('inp').value") !== 'abc def') throw new Error();
  stage = 11;

  const wordX = await evaluate(
    "(function(){" +
    "var i=document.getElementById('inp');" +
    "i.value=('hello world'+String.fromCharCode(10)).repeat(30);" +
    "i.focus();i.setSelectionRange(0,0);i.scrollTop=0;" +
    "var s=getComputedStyle(i);" +
    "var c=document.createElement('canvas').getContext('2d');" +
    "c.font='20px monospace';" +
    "var r=i.getBoundingClientRect();" +
    "var o=c.measureText('hello ').width+c.measureText('wor').width/2;" +
    "return Math.round(window.screenX+r.left+parseFloat(s.paddingLeft)+parseFloat(s.borderLeftWidth)+o);" +
    "})()"
  );
  await click(wordX, 400, 2);
  await settle(200);
  const selected = await evaluate(
    "(function(){var i=document.getElementById('inp');return i.value.slice(i.selectionStart,i.selectionEnd);})()"
  );
  if (typeof selected !== 'string' || selected.trim() !== 'world') throw new Error();
  stage = 12;

  await evaluate("(function(){var i=document.getElementById('inp');i.value='';i.focus();i.setSelectionRange(0,0);})()");
  let keyInvalid = false;
  try {
    await call({
      type: 'input', targetId, window: true,
      input: { type: 'input_keyboard', eventType: 'keyDown', key: String.fromCharCode(1), code: '', modifiers: 2 },
    });
  } catch (error) {
    keyInvalid = error && error.code === 'INVALID_ARGUMENT';
  }
  if (!keyInvalid || pointerMask() !== 0) throw new Error();
  stage = 13;
  await key('keyDown', 'g', 'KeyG', 0, 'g', 71);
  await key('keyUp', 'g', 'KeyG', 0);
  await settle(150);
  if (await evaluate("document.getElementById('inp').value") !== 'g' || pointerMask() !== 0) throw new Error();
  stage = 14;

  let invalid = false;
  try {
    await call({
      type: 'input', targetId, window: true,
      input: { type: 'input_mouse', eventType: 'mousePressed', button: 'none', x: 1, y: 1 },
    });
  } catch (error) {
    invalid = error && error.code === 'INVALID_ARGUMENT' && typeof error.message === 'string' &&
      error.message.length > 0;
  }
  if (!invalid) throw new Error();
  stage = 15;

  let blocked = false;
  try { await call({ type: 'navigate', targetId, url: 'http://192.0.2.1/' }); }
  catch (error) { blocked = error && error.code === 'EGRESS_BLOCKED'; }
  if (!blocked || !pages.has(targetId) ||
      !valid(await call({ type: 'frame', targetId, window: false }))) throw new Error();
  stage = 16;
  console.log('chrome page-jpeg window-jpeg XTEST blocked input keyboard');
} catch {
  process.exitCode = stage + 50;
} finally {
  await guest.close();
}
`;

it.skipIf(process.platform !== 'win32' || process.env.COSYEE_BROWSER_WSL_TEST !== '1' || base === '')(
  'WSL2 | 有界面 Chrome、页签和完整窗口 JPEG、XTEST 键鼠语义、TUN 关闭阻断与复用测试发行版', async () => {
    const bundle = await build({
      stdin: { contents: probe, resolveDir: import.meta.dirname }, platform: 'node', format: 'esm',
      write: false, bundle: true, target: 'node24',
    });
    const canonical = prefix + 'k-' + createHash('sha256')
      .update(ubuntu + node + chrome).digest('hex').slice(0, 12);
    const installed = listTestDistros();
    let activeName: string | undefined;
    let reused = false;
    const candidates = [
      ...installed.filter(name => name === canonical),
      ...installed.filter(name => name !== canonical),
    ];
    for (const candidate of candidates) {
      const r = spawnSync('wsl.exe', [
        '-d', candidate, '--cd', '/', '-u', 'root', '--exec', 'sh', '-eu', '-c', complete,
      ], { windowsHide: true, timeout: 120000, maxBuffer: 1 << 20 });
      if (r.status === 0) {
        activeName = candidate;
        reused = true;
        break;
      }
      terminate(candidate);
    }
    let archiveDir: string | undefined;
    let deb: Buffer | undefined;
    let runtime: Buffer | undefined;
    try {
      if (!activeName) {
        const source = join(base, ubuntu, 'asset');
        checked(source, ubuntu);
        deb = checked(process.env.COSYEE_BROWSER_TEST_DEB!, chrome);
        runtime = checked(join(base, node, 'asset'), node);
        archiveDir = mkdtempSync(join(tmpdir(), 'browser-rootfs-'));
        const archive = join(archiveDir, 'rootfs.tar');
        run('rootfs', 'python.exe', ['-I', '-c', image, source, archive]);
        run('import', 'wsl.exe', ['--import', canonical, join(base, canonical), archive, '--version', '2']);
        activeName = canonical; // --import 成功后立即记录，finally 必须终止发行版
      }
      const name = activeName;
      console.log('browser.wsl ' + (reused ? 'reused' : 'created') + ' ' + name);
      const exec = (stage: string, args: readonly string[], input?: Buffer | string) =>
        run(stage, 'wsl.exe', ['-d', name, '--cd', '/', '-u', 'root', '--exec', ...args], input);
      const shell = (stage: string, sh: string, input?: Buffer | string) =>
        exec(stage, ['sh', '-eu', '-c', sh], input);
      const vm = {
        exec: async (args: readonly string[]) => {
          const r = spawnSync('wsl.exe', [
            '-d', name, '--cd', '/', '-u', 'root', '--exec', ...args,
          ], { windowsHide: true, timeout: 120000, maxBuffer: 8 << 20 });
          return {
            code: r.status ?? 1,
            stdout: r.stdout.toString(),
            stderr: r.stderr.toString(),
          };
        },
      } as unknown as VmHost;
      if (reused) {
        const site = browserSite('test', 'test');
        const nsName = site.netns.split('/').pop()!;
        shell('clean', 'rm -rf /home/browser/profile; mkdir -p /home/browser /opt/probe; ' +
          'chown browser:browser /home/browser; chmod 755 /home/browser; ' +
          'ip netns del ' + nsName + ' 2>/dev/null || true');
        shell('isolation', 'grep -q ^appendWindowsPath=false /etc/wsl.conf; test ! -e /mnt/c/Windows');
        shell('bundle', 'cat > /opt/probe/test.mjs', bundle.outputFiles[0].text);
      } else {
        shell('isolation', 'grep -q ^appendWindowsPath=false /etc/wsl.conf; test ! -e /mnt/c/Windows');
        shell('packages', `
          export DEBIAN_FRONTEND=noninteractive
          apt-get -o Acquire::Retries=2 -o Acquire::http::Timeout=15 update -qq
          apt-get -o Acquire::Retries=2 -o Acquire::http::Timeout=15 install -y --no-install-recommends \
            iproute2 xvfb python3-xlib python3-pil xdotool xz-utils bubblewrap fonts-liberation \
            libasound2t64 libatk-bridge2.0-0t64 libcups2t64 libgtk-3-0t64 libnss3 libgbm1 libxss1
          useradd -m -s /bin/sh browser
          mkdir /opt/package /opt/runtime /opt/probe
        `);
        shell('chrome', 'dpkg-deb -x - /opt/package; mv /opt/package/opt/google /opt/google', deb);
        shell('node', 'tar -xJ -C /opt/runtime --strip-components=1 --wildcards "*/bin/node"', runtime);
        shell('bundle', 'cat > /opt/probe/test.mjs', bundle.outputFiles[0].text);
      }
      const site = browserSite('test', 'test');
      await prepareNetwork(vm, site);
      const ns = ['nsenter', '--net=' + site.netns];
      exec('test TUN', [...ns, 'sh', '-eu', '-c',
        'ip tuntap add dev tun0 mode tun; ip link set tun0 up; ip route add default dev tun0']);
      const id = await verifyNetwork(vm, site);
      exec('TUN down', [...ns, 'sh', '-eu', '-c', 'ip link set tun0 down']);
      await expect(verifyNetwork(vm, site)).rejects.toMatchObject({
        error: { code: 'EGRESS_BLOCKED', retryable: true },
      });
      exec('TUN up', [...ns, 'sh', '-eu', '-c', 'ip link set tun0 up; ip route add default dev tun0']);
      expect(await verifyNetwork(vm, site)).toBe(id);
      exec('lose TUN', [...ns, 'sh', '-eu', '-c',
        'ip tuntap del dev tun0 mode tun; test -z "$(ip -4 route)"; test "$(ip -o link | wc -l)" = 1']);
      const result = exec('guest', [...ns, 'runuser', '-u', 'browser', '--', 'env', '-i', 'PATH=/usr/bin:/bin',
        'bwrap', '--die-with-parent', '--unshare-pid', '--unshare-ipc', '--unshare-uts',
        '--ro-bind', '/usr', '/usr', '--ro-bind', '/etc', '/etc', '--ro-bind', '/opt', '/opt',
        '--symlink', 'usr/bin', '/bin', '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64',
        '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp', '--tmpfs', '/run',
        '--bind', '/home/browser', '/home/browser', '--chdir', '/home/browser',
        '/opt/runtime/bin/node', '/opt/probe/test.mjs', id]);
      expect(result).toBe('chrome page-jpeg window-jpeg XTEST blocked input keyboard');
      await removeNetwork(vm, site);
    } finally {
      if (activeName) terminate(activeName);
      if (archiveDir) {
        try { rmSync(archiveDir, { recursive: true, force: true }); } catch {}
      }
    }
  }, 1200000);
