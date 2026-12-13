// 内置代理对 Chrome 的注入：启动参数、Secure DNS、重启提示签名、CDP 时区/语言覆盖
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ChildProcess } from 'node:child_process';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocketServer } from 'ws';
import { DEFAULT_DIRECT_CIDRS, DEFAULT_DIRECT_DOMAINS } from '@cosyee/shared';
import { ChromeProcess, chromeLaunchArgs, disableSecureDns } from './chrome.js';
import { chromeProxyArgs } from '../proxy/chrome.js';
import { chromeNeedsRestart, setProxyRuntime, type ProxyRuntime } from '../proxy/runtime.js';

const ON: ProxyRuntime = {
  mode: 'custom',
  gatewayPort: 18080,
  directCidrs: [...DEFAULT_DIRECT_CIDRS],
  directBackends: [],
  directDomains: [...DEFAULT_DIRECT_DOMAINS],
  browserLang: 'auto',
  exit: { ip: '1.2.3.4', country: 'US', timezone: 'America/Los_Angeles', acceptLanguage: 'en-US,en', source: 't', at: 1 },
};
const OFF: Partial<ProxyRuntime> = { mode: 'off', gatewayPort: null, exit: null };

describe('chromeLaunchArgs 代理参数', () => {
  const base = { profileDir: '/p', port: 9222, headless: false, lang: 'zh-CN', acceptLang: 'zh-CN,zh', platform: 'win32' as const };

  it('代理关闭：与不传代理参数完全一致', () => {
    expect(chromeLaunchArgs({ ...base, proxyArgs: chromeProxyArgs({ ...ON, ...OFF }) })).toEqual(chromeLaunchArgs(base));
  });

  it('代理生效：包含代理、绕过名单、WebRTC、QUIC、DNS 规则', () => {
    const a = chromeLaunchArgs({ ...base, proxyArgs: chromeProxyArgs(ON) });
    expect(a).toContain('--proxy-server=http://127.0.0.1:18080');
    const bypass = a.find((x) => x.startsWith('--proxy-bypass-list='))!;
    expect(bypass.split('=')[1]!.split(';')).toEqual(expect.arrayContaining(['<local>', 'localhost', '*.local', '*.ts.net', '10.0.0.0/8', '192.168.0.0/16']));
    expect(a).toContain('--force-webrtc-ip-handling-policy=disable_non_proxied_udp');
    expect(a).toContain('--disable-quic');
    const rules = a.find((x) => x.startsWith('--host-resolver-rules='))!;
    expect(rules).toMatch(/^--host-resolver-rules=MAP \* ~NOTFOUND , EXCLUDE localhost , EXCLUDE 127\.0\.0\.1 , /);
    expect(rules).toContain('EXCLUDE *.ts.net');
    expect(rules).toContain('EXCLUDE *.local');
  });
});

describe('disableSecureDns', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cz-doh-'));
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('写 dns_over_https.mode=off 并保留其他字段', () => {
    const file = path.join(dir, 'Local State');
    fs.writeFileSync(file, JSON.stringify({ browser: { enabled_labs_experiments: ['x'] }, dns_over_https: { mode: 'secure', templates: 't' } }));
    expect(disableSecureDns(dir)).toBe(true);
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    expect(data).toEqual({ browser: { enabled_labs_experiments: ['x'] }, dns_over_https: { mode: 'off', templates: 't' } });
    expect(fs.readdirSync(dir).filter((f) => f.endsWith('.tmp'))).toEqual([]);
  });

  it('文件损坏时不覆盖', () => {
    const file = path.join(dir, 'Local State');
    fs.writeFileSync(file, '[1,2]');
    expect(disableSecureDns(dir)).toBe(false);
    expect(fs.readFileSync(file, 'utf8')).toBe('[1,2]');
  });
});

describe('ChromeProcess 代理注入', () => {
  let dir: string;
  let wss: WebSocketServer | null = null;
  let cp: ChromeProcess | null = null;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cz-chrome-proxy-'));
  });
  afterEach(async () => {
    cp?.dispose();
    cp = null;
    if (wss) {
      for (const c of wss.clients) c.terminate();
      await new Promise<void>((r) => wss!.close(() => r()));
      wss = null;
    }
    // 不用 resetProxyRuntimeForTest：它会清掉 chrome.ts 模块加载时登记的重启探针
    setProxyRuntime(OFF);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  async function launch() {
    const sent: { method: string; params?: Record<string, unknown>; sessionId?: string }[] = [];
    wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    await new Promise<void>((r) => wss!.once('listening', r));
    const port = (wss.address() as AddressInfo).port;
    const wsUrl = `ws://127.0.0.1:${port}/devtools/browser/fake`;
    const proc = new EventEmitter() as ChildProcess & { pid: number; kill: () => boolean };
    proc.pid = 4242;
    proc.kill = () => { proc.emit('exit', 0, null); return true; };
    wss.on('connection', (ws) => {
      ws.on('message', (data) => {
        const m = JSON.parse(String(data)) as { id: number; method: string; params?: Record<string, unknown>; sessionId?: string };
        sent.push({ method: m.method, params: m.params ?? {}, sessionId: m.sessionId }); // CdpConn 省略空 params，Chrome 视同 {}
        let result: Record<string, unknown> = {};
        if (m.method === 'Target.getTargets') result = { targetInfos: [{ targetId: 'MAIN1', type: 'page', url: 'https://example.com' }] };
        if (m.method === 'Browser.getVersion') result = { userAgent: 'Mozilla/5.0 HeadlessChrome/135.0.0.0' };
        ws.send(JSON.stringify({ id: m.id, result }));
        if (m.method === 'Target.setAutoAttach') {
          ws.send(JSON.stringify({ method: 'Target.attachedToTarget', params: { sessionId: 'S1', targetInfo: { targetId: 'MAIN1', type: 'page' } } }));
          ws.send(JSON.stringify({ method: 'Target.attachedToTarget', params: { sessionId: 'W1', targetInfo: { targetId: 'SW', type: 'service_worker' } } }));
        }
      });
    });
    const spawnSpy = vi.fn(() => proc);
    cp = new ChromeProcess({
      profileId: 'default',
      profileDir: path.join(dir, 'profile'),
      dataDir: dir,
      helper: null,
      headless: true,
      deps: {
        findChrome: () => '/usr/bin/google-chrome',
        freePort: async () => port,
        spawn: spawnSpy as unknown as typeof import('node:child_process').spawn,
        fetch: vi.fn(async () => ({ ok: true, json: async () => ({ webSocketDebuggerUrl: wsUrl }) })) as unknown as typeof fetch,
        platform: 'linux',
        sleep: async () => {},
        readChromeVersion: () => '135.0.0.0',
      },
    });
    await cp.ensure();
    const args = (spawnSpy.mock.calls[0] as unknown as [string, string[]])[1];
    return { sent, args };
  }

  const until = async (cond: () => boolean) => {
    for (let i = 0; i < 100 && !cond(); i++) await new Promise((r) => setTimeout(r, 10));
  };

  it('代理关闭：无代理参数、不写 Local State、不附着不下发覆盖、无需重启', async () => {
    setProxyRuntime(OFF);
    const { sent, args } = await launch();
    expect(args.some((a) => a.startsWith('--proxy-server'))).toBe(false);
    expect(fs.existsSync(path.join(dir, 'profile', 'Local State'))).toBe(false);
    expect(sent.map((s) => s.method)).not.toContain('Target.setAutoAttach');
    expect(sent.some((s) => s.method.startsWith('Emulation.'))).toBe(false);
    expect(chromeNeedsRestart()).toBe(false);
  });

  it('代理生效：参数、Secure DNS、签名持久化；设置变化后提示重启；page 下发覆盖，切 off 清除', async () => {
    setProxyRuntime(ON);
    const { sent, args } = await launch();
    expect(args).toContain('--proxy-server=http://127.0.0.1:18080');
    const ls = JSON.parse(fs.readFileSync(path.join(dir, 'profile', 'Local State'), 'utf8'));
    expect(ls.dns_over_https.mode).toBe('off');
    const state = JSON.parse(fs.readFileSync(path.join(dir, 'chrome', 'default.json'), 'utf8'));
    expect(state.proxySig).toBe(chromeProxyArgs(ON).join('\n'));
    expect(chromeNeedsRestart()).toBe(false);

    // page session S1 收到时区 / locale / UA(acceptLanguage)；service worker 不下发
    await until(() => sent.some((s) => s.method === 'Network.setUserAgentOverride'));
    const onS1 = sent.filter((s) => s.sessionId === 'S1');
    expect(onS1).toEqual(expect.arrayContaining([
      { method: 'Emulation.setTimezoneOverride', params: { timezoneId: 'America/Los_Angeles' }, sessionId: 'S1' },
      { method: 'Emulation.setLocaleOverride', params: { locale: 'en-US' }, sessionId: 'S1' },
      { method: 'Network.setUserAgentOverride', params: { userAgent: 'Mozilla/5.0 Chrome/135.0.0.0', acceptLanguage: 'en-US,en' }, sessionId: 'S1' },
    ]));
    expect(sent.some((s) => s.sessionId === 'W1')).toBe(false);

    // 出口未提供语言：只保留时区，撤销 locale 与 Accept-Language
    sent.length = 0;
    setProxyRuntime({ exit: { ...ON.exit!, acceptLanguage: '' } });
    await until(() => sent.some((s) => s.method === 'Network.setUserAgentOverride'));
    expect(sent.filter((s) => s.sessionId === 'S1')).toEqual(expect.arrayContaining([
      { method: 'Emulation.setTimezoneOverride', params: { timezoneId: 'America/Los_Angeles' }, sessionId: 'S1' },
      { method: 'Emulation.setLocaleOverride', params: {}, sessionId: 'S1' },
      { method: 'Network.setUserAgentOverride', params: { userAgent: 'Mozilla/5.0 Chrome/135.0.0.0' }, sessionId: 'S1' },
    ]));

    // 端口变化：参数签名不同，提示重启
    setProxyRuntime({ gatewayPort: 18081 });
    expect(chromeNeedsRestart()).toBe(true);

    // 切 off：清除时区；仍提示重启（启动参数带着代理）
    sent.length = 0;
    setProxyRuntime(OFF);
    await until(() => sent.some((s) => s.method === 'Emulation.setTimezoneOverride'));
    expect(sent.filter((s) => s.sessionId === 'S1')).toEqual([
      { method: 'Emulation.setTimezoneOverride', params: { timezoneId: '' }, sessionId: 'S1' },
    ]);
    expect(chromeNeedsRestart()).toBe(true);
  });
});
