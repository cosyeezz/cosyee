import { it, expect } from 'vitest';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { bundleHost } from '../../../../engine-host/bundle.ts';
import { createLink, webSocketOverDuplex } from '../../engine/transport/index.ts';
import { createSandboxHost } from '../../vm/sandbox.ts';
import { VmBrowserManager } from './manager.js';
import { VmBrowserEntry } from './entry.js';
import { registerBrowserCaller, unregisterBrowserCaller } from '../caller.js';
import type { BrowserManager } from '../manager.js';
import { FakeEgress, FakeNetwork, sessionActor, userActor } from './fakes.js';
import { browserSite } from './network.js';
import { createVmHost, ensureBrowserRuntime, nodeDigest, ubuntuDigest } from '../../vm/vm.ts';

const root = process.env.COSYEE_ENGINE_VM_DIR;
const name = process.env.COSYEE_ENGINE_WSL_DISTRO;

// 仅操作显式指定且由本次测试专用的发行版；由调用方核对磁盘并注销。
it.skipIf(!root || !name || process.env.COSYEE_ENGINE_WSL_BROWSER !== '1')('安装并验证虚拟机浏览器运行环境', async () => {
  expect(name).toMatch(/^cosyee-engine-test-vmbrowser-[a-f0-9]{12}$/);
  const vm = createVmHost({ name: name!, disk: join(root!, name!),
    rootfs: join(root!, ubuntuDigest, 'asset'), node: join(root!, nodeDigest, 'asset') });
  await vm.ensure({ onProgress: s => console.log(s.state, s.progress) });
  await ensureBrowserRuntime(vm);
  const version = await vm.exec(['head', '-1', '/opt/engine/browser-version']);
  expect(version.stdout).toMatch(/^1 \d+\./);
  console.log('浏览器运行环境', version.stdout.trim());
  const bundle = await mkdtemp(join(tmpdir(), 'cosyee-bundle-'));
  await bundleHost(bundle, fileURLToPath(new URL('../../engine/transport/index.ts', import.meta.url)), {});
  const network = new FakeNetwork();
  const egress = new FakeEgress();
  egress.set('test', 'ns');
  const vmUse = { async acquire(_use: unknown, opts: { start: boolean; signal?: AbortSignal }) { if (opts.start) await vm.ensure({ signal: opts.signal }); return { release() {} }; } };
  const host = createSandboxHost({ vm, vmUse, network, bundle, machine: 'local', report: console.log,
    guestInstall: async () => { throw new Error('不启动 CLI'); },
    connect: dial => createLink({ reconnectDelayMs: 100, handshakeTimeoutMs: 15000,
      connect: async signal => webSocketOverDuplex(await dial(signal), signal) }),
  });
  // 独立 netns 中只有回环和无上游的 TUN。用同源页面回报输入与站点存储。
  const site = browserSite('test', 'ns');
  const ns = ['nsenter', '--net=' + site.netns];
  const observations: string[] = [];
  network.attachImpl = async spec => {
    expect(spec.allowDirect).toBe(false);
    const tun = await vm.exec([...ns, 'sh', '-ec', 'ip tuntap add dev tun0 mode tun; ip link set tun0 up; ip route add default dev tun0']);
    expect(tun.code).toBe(0);
    const web = vm.spawn([...ns, 'python3', '-I', '-u', '-c', `
from http.server import BaseHTTPRequestHandler, HTTPServer
class Handler(BaseHTTPRequestHandler):
 def do_GET(self):
  print(self.path)
  self.send_response(200); self.send_header('Content-Type','text/html'); self.end_headers()
  self.wfile.write(b'''<input style="position:absolute;inset:0;width:400px;height:160px" oninput="fetch('/typed-'+this.value)"><script>
fetch('/seen-'+localStorage.getItem('test'));localStorage.setItem('test','secret');</script>''')
server=HTTPServer(('127.0.0.1',18789), Handler); print('ready'); server.serve_forever()`]);
    web.child.stdout!.on('data', chunk => observations.push(chunk.toString()));
    web.child.stderr!.resume();
    return { verified: true, close: async () => { await web.stop({ graceMs: 100 }); } };
  };
  let failed = false;
  const manager = new VmBrowserManager({ vm, vmUse, network, egress, sandbox: { ...host, openBrowser: host.openBrowser! },
    authorize: () => true, profiles: () => [{ profileId: 'test', label: 'test' }],
    scheduleIdle: () => () => {}, onFailure: () => { failed = true; } });
  const one = sessionActor('one'), two = sessionActor('two');
  try {
    const s = await manager.open('test', one);
    const a = await s.create(one), b = await s.create(two);
    const navigate = { type: 'navigate', url: 'http://127.0.0.1:18789/' } as const;
    await s.operate(one, a, navigate);
    await expect.poll(() => observations.join('')).toContain('/seen-null');
    await s.operate(two, b, navigate);
    await expect.poll(() => observations.join('').match(/seen-null/g)?.length).toBe(2);
    expect(observations.join('')).not.toContain('seen-secret');
    expect(s.list(one).tabs.map(t => t.targetId)).toEqual([a]);
    for (const target of [a, b, a]) {
      const watcher = await s.watch(userActor(), target, () => {}, true);
      watcher.close();
    }
    for (const eventType of ['mousePressed', 'mouseReleased'] as const) {
      await s.operate(one, a, { type: 'input_mouse', eventType, button: 'left', x: 100, y: 60, clickCount: 1 });
    }
    await s.operate(one, a, { type: 'input_text', text: 'hello' });
    await expect.poll(() => observations.join('')).toContain('/typed-hello');
    expect((await s.screenshot(one, a)).data).toMatch(/^\/9j\//);
    await s.operate(two, b, { type: 'close' });
    await expect.poll(() => s.list(two).tabs.length).toBe(0);
    console.log('导航、隔离、切换、点击、输入、截图、关闭通过', observations.join(''));
    expect((await vm.exec(['pkill', '-KILL', '-u', 'browser', '-x', 'chrome'])).code).toBe(0);
    await expect.poll(() => failed, { timeout: 10000 }).toBe(true);
    await expect(s.screenshot(one, a)).rejects.toThrow();
    await manager.stop('test');
    const reopened = await manager.open('test', one);
    expect(await reopened.create(one)).toBeTruthy();
    console.log('崩溃通知、旧请求拒绝、重新打开通过');
  } finally { await manager.dispose(); }

  const local = { allTabs: () => [{ id: 'test', name: 'test', running: false, tabs: [] }] } as unknown as BrowserManager;
  const entry = new VmBrowserEntry(local, { vm, vmUse, network, sandbox: host, browserEgress: egress });
  registerBrowserCaller(one);
  try {
    const agent = (action: string) => entry.request('POST', '/api/browser/agent/vm',
      { profile: 'test', caller: one.caller, action, url: 'http://127.0.0.1:18789/' }, true);
    await agent('open');
    await expect(agent('screenshot')).resolves.toMatchObject({ data: expect.stringMatching(/^\/9j\//) });
    await agent('close');
    const body = { profile: 'test', url: 'http://127.0.0.1:18789/' };
    await expect(entry.request('POST', '/api/browser/open', body, false)).resolves.toMatchObject({ url: body.url });
    console.log('用户和代理经生产门面打开、截图与关闭通过');
  } finally {
    unregisterBrowserCaller(one.caller);
    await entry.close();
  }
}, 1_500_000);
