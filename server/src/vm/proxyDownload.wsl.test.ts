// 实机验证经产品代理链路的资产下载与虚拟机安装。默认跳过；用 COSYEE_ENGINE_WSL=1 开启。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { TOPOLOGY_ROUTES as routes } from '@cosyee/shared';
import { startServer, type RunningServer } from '../server.js';
import { waitProxyReady } from '../proxy/runtime.js';
import { assets } from './assets.js';
import { cleanupTestVm, registeredBasePath, wslTestTarget } from './wslTestSupport.js';

const box = vi.hoisted(() => ({
  name: '', disk: '',
  requested: [] as { name: string; disk: string }[],
  progress: [] as any[],
}));

vi.mock('./vm.js', async original => {
  const real = await original<typeof import('./vm.js')>();
  return {
    ...real,
    createVmHost: (options: any, platform?: NodeJS.Platform) => {
      if (options?.name !== 'cosyee-engine-v2') return real.createVmHost(options, platform);
      box.requested.push({ name: options.name, disk: options.disk });
      const vm = real.createVmHost({ ...options, name: box.name, disk: box.disk }, platform);
      return {
        ...vm,
        ensure: (o?: any) => vm.ensure({
          ...o,
          onProgress: (s: any) => { box.progress.push(s); o?.onProgress?.(s); },
        }),
      };
    },
  };
});

const target = wslTestTarget();
const enabled = target !== null;
const codexVersion = '0.179.0';
const piVersion = '1.11.0';
const setting = `wsl2:${codexVersion}:${piVersion}`;

async function jsonFetch(url: string, init?: RequestInit) {
  const response = await fetch(url, init);
  const text = await response.text();
  let body: any = text;
  try { body = JSON.parse(text); } catch { /* keep text */ }
  return { status: response.status, body, text };
}

async function postJson(url: string, body: unknown) {
  return jsonFetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
}

let root = '';
let srv: RunningServer | undefined;

afterEach(async () => {
  if (!enabled) return;
  try { await srv?.stop(); } catch { /* ignore */ }
  srv = undefined;
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  cleanupTestVm(target!);
  if (root && path.basename(root).startsWith('cosyee-')) {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
  root = '';
  box.name = ''; box.disk = ''; box.requested = []; box.progress = [];
});

it.runIf(enabled)('经产品代理链路从系统代理下载三项资产并完成安装', async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-proxy-download-'));
  const dirs = {
    home: path.join(root, 'cosyee-home'), user: path.join(root, 'cosyee-user'),
    appdata: path.join(root, 'cosyee-appdata'), localappdata: path.join(root, 'cosyee-localappdata'),
    temp: path.join(root, 'cosyee-temp'), claude: path.join(root, 'cosyee-claude'),
  };
  for (const dir of Object.values(dirs)) fs.mkdirSync(dir, { recursive: true });
  for (const [key, value] of Object.entries({
    COSYEE_HOME: dirs.home, HOME: dirs.user, USERPROFILE: dirs.user, APPDATA: dirs.appdata,
    LOCALAPPDATA: dirs.localappdata, TEMP: dirs.temp, TMP: dirs.temp, CLAUDE_CONFIG_DIR: dirs.claude,
    COSYEE_ENGINE_V2: setting, COSYEE_NO_PRICING_FETCH: '1', COSYEE_NO_UPSTREAM_FETCH: '1',
  })) vi.stubEnv(key, value);
  box.name = target!.name;
  box.disk = target!.disk;
  expect(registeredBasePath(box.name)).toBe('');
  expect(fs.existsSync(box.disk)).toBe(false);

  const stateFile = path.join(dirs.home, 'state.json');
  srv = await startServer({ port: 0, webDist: null, stateFile });
  const base = `http://127.0.0.1:${srv.port}`;
  expect(box.requested.length).toBe(1);
  expect(fs.existsSync(box.disk)).toBe(false);
  expect((await postJson(base + '/api/proxy/settings', { mode: 'system' })).status).toBe(200);
  await waitProxyReady();

  const response = await postJson(base + routes.vm, { action: 'install' });
  expect(response.status, response.text).toBe(200);
  expect(response.body.state).toBe('running');
  // 下载过程中要有中间进度，不能一直停在起点。
  expect(box.progress.filter(state => state.progress > 0 && state.progress < .25).length).toBeGreaterThan(10);
  for (const spec of [assets.rootfs, assets.node, assets.mihomo]) {
    const asset = path.join(box.disk, spec.sha256, 'asset');
    expect(fs.statSync(asset).size).toBe(spec.size);
  }
}, 1800_000);
