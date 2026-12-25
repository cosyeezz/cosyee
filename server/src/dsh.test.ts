import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { dshAccountArgs, dshAccountEnv } from './accounts/dsh-env.js';
import {
  baseUrlDisplay,
  computeDshIdentityHash,
  DSH_ACCOUNT_META_FILE,
  DSH_CRED_FILE,
  hashDshApiKey,
  normalizeBaseUrl,
  parseAccountProfile,
  parseAccountSummary,
  parseApiBalance,
  parseDshCredentials,
  readDshAccountMeta,
  renderAccountCredentials,
  renderApiKeyCredentials,
  unwrapPlatform,
} from './accounts/dsh-status.js';
import { DshAccounts, platformBrowserUrl } from './accounts/dsh.js';
import { Manager } from './claude/manager.js';
import { AcpRpcError } from './delegate/acp.js';
import { compareDshVersion, DshCli, isDshVersion } from './delegate/dshCli.js';
import { dshNodeError, dshNodeProbeStats, nodeVersionOk, parseNodeVersion, readDshVersion, resetDshNodeCache, resolveDshInfo, resolveDshNode, resolveDshNodeDetailed } from './delegate/dsh.js';
import {
  DshBackend,
  dshAcpFlavor,
  dshEffortOf,
  dshModelList,
  dshPromptText,
  isDshAuthError,
  parseDshConfigOptions,
  resolveDshModelValue,
} from './delegate/dshAcp.js';
import { DELEGATE_AUTO_COMPACT_TOKENS, DELEGATE_NATIVE_COMPACT_RATIO } from './delegate/compact.js';
import {
  DSH_COMPACT_HEADROOM,
  DSH_COMPACT_RETAIN_RATIO,
  DSH_COMPACT_THRESHOLD_RATIO,
  DSH_CONTEXT_WINDOW,
  DSH_DEFAULT_CONTEXT_WINDOW,
  DSH_DISABLED_PLUGINS,
  DSH_PATCH_FILE,
  DSH_RESERVED_OUTPUT,
  dshCodeBuddyGatewayModels,
  dshCompactTriggerTokens,
  dshEffectiveContextWindow,
  dshNativeCompactRatios,
  isLocalCodeBuddyGatewayUrl,
  renderDshPatch,
  writeDshPatch,
} from './delegate/dshPatch.js';
import { bareModel, decodeZstdFrames, DshUsageAdapter, findDshSessionLog, parseDshTurnUsage, readDshSessionLog } from './delegate/usage/dshUsage.js';
import { createHandler } from './http.js';
import { Pins } from './pins.js';
import { Previews } from './preview.js';
import { Sessions } from './sessions.js';
import { DotState } from './state.js';
import { Trash } from './trash.js';
import { sanitize, StateStore, Workspaces } from './workspaces.js';
import { testDual } from './engine/testing/testDual.js';

let tmp: string;
/** 本用例里建的 StateStore：删临时目录前先等它们落盘完，免得删完又写出 state.json */
const stores: StateStore[] = [];
const instances: DshAccounts[] = [];
const trackServers = () => vi.spyOn(http, 'createServer');
let servers: ReturnType<typeof trackServers> | undefined;
beforeEach(() => {
  resetDshNodeCache();
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-dsh-'));
  for (const key of [
    'HOME', 'USERPROFILE', 'COSYEE_HOME', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'DSH_HOME', 'PI_CODING_AGENT_DIR',
    'APPDATA', 'LOCALAPPDATA', 'CLAUDE_SECURESTORAGE_CONFIG_DIR', 'AGY_HOME', 'GEMINI_CLI_HOME', 'ANTIGRAVITY_HOME',
    'CODEBUDDY_HOME', 'CODEBUDDY_CONFIG_DIR', 'KIRO_HOME', 'KIRO_CLI_HOME', 'PI_HOME',
    'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'XDG_STATE_HOME', 'XDG_RUNTIME_DIR',
    'COSYEE_ACCOUNTS_DIR', 'COSYEE_SUBAGENT_ACCOUNTS_DIR', 'COSYEE_AGY_ACCOUNTS_DIR', 'COSYEE_CODEX_ACCOUNTS_DIR',
    'COSYEE_CODEBUDDY_ACCOUNTS_DIR', 'COSYEE_PI_ACCOUNTS_DIR', 'COSYEE_KIROCLI_DIR',
  ]) vi.stubEnv(key, path.join(tmp, key));
  vi.stubEnv('COSYEE_DSH_ACCOUNTS_DIR', path.join(tmp, 'accs'));
});
afterEach(async () => {
  for (const acc of instances.splice(0)) acc.dispose();
  // OAuth 回调在响应发完后才延迟关停；不等定时器，直接关闭本测试尚在监听的回环服务。
  if (servers) {
    const opened = servers.mock.results;
    servers.mockRestore();
    servers = undefined;
    for (const result of opened) {
      if (result.type !== 'return' || !result.value.listening) continue;
      const server = result.value;
      await new Promise<void>((resolve, reject) => {
        server.close(error => error ? reject(error) : resolve());
        server.closeAllConnections();
      });
    }
  }
  for (const store of stores.splice(0)) {
    try { await store.idle(); } finally { store.closeAccounts(); }
  }
  vi.unstubAllEnvs();
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

function openStore(file = path.join(tmp, 'state.json')) {
  const store = new StateStore(file);
  stores.push(store);
  return store;
}

function expectRemoved(store: StateStore, id: string, dir: string, credential: Buffer) {
  const key = { family: 'dsh' as const, id };
  const db = store.accountDb;
  expect(db.get(key)).toMatchObject({ id, dir, removedAt: expect.any(Number) });
  expect(db.hasReservedId(key)).toBe(true);
  expect(db.hasReservedDir(dir)).toBe(true);
  expect(fs.readFileSync(path.join(dir, DSH_CRED_FILE)).equals(credential)).toBe(true);
}

const API_KEY = 'sk-test-secret-key-123456';
const TOKEN = 'platform-secret-token-abcdef';
const PLATFORM = 'https://platform.test';
const API = 'https://api.test';

const zstd = (zlib as unknown as { zstdCompressSync?: (b: Buffer) => Buffer }).zstdCompressSync;

function makePkg(root: string, version = '0.2.2-rc.5'): string {
  const pkg = path.join(root, 'node_modules', '@deepseek-ai', 'dsh');
  fs.mkdirSync(path.join(pkg, 'lib'), { recursive: true });
  fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh', version }));
  fs.writeFileSync(path.join(pkg, 'lib', 'bin.js'), '#!/usr/bin/env node\n');
  return path.join(pkg, 'lib', 'bin.js');
}

// ───────────── 定位 / node 版本 ─────────────

describe('dsh 定位', () => {
  it('npm 垫片穿透到 lib/bin.js；COSYEE_DSH 支持包目录，指错返回 null；读 package.json 版本', () => {
    const npmDir = path.join(tmp, 'npm');
    const bin = makePkg(npmDir);
    const shim = path.join(npmDir, process.platform === 'win32' ? 'dsh.cmd' : 'dsh');
    fs.writeFileSync(shim, '@echo off\n"%~dp0\\node_modules\\@deepseek-ai\\dsh\\lib\\bin.js" %*\n');
    const info = resolveDshInfo({ PATH: npmDir }, { homedir: tmp });
    expect(info).toMatchObject({ binJs: bin, rawPath: shim, installKind: 'npm' });
    expect(readDshVersion(bin)).toBe('0.2.2-rc.5');

    const pkgDir = path.dirname(path.dirname(bin));
    expect(resolveDshInfo({ COSYEE_DSH: pkgDir, PATH: '' }, { homedir: tmp })).toMatchObject({ binJs: bin, installKind: 'custom' });
    expect(resolveDshInfo({ COSYEE_DSH: path.join(tmp, 'nope'), PATH: npmDir }, { homedir: tmp })).toBeNull();
    // 同名但不是 dsh 的包不认
    fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({ name: 'other' }));
    expect(resolveDshInfo({ PATH: npmDir }, { homedir: tmp })).toBeNull();
  });

  it('旧兼容门槛：parseNodeVersion / nodeVersionOk 保持 >= 24.9 语义', () => {
    expect(parseNodeVersion('v24.19.0')).toEqual([24, 19]);
    expect(parseNodeVersion('garbage')).toBeNull();
    expect(nodeVersionOk([24, 9])).toBe(true);
    expect(nodeVersionOk([25, 0])).toBe(true);
    expect(nodeVersionOk([24, 8])).toBe(false);
    expect(nodeVersionOk([22, 20])).toBe(false);
    expect(nodeVersionOk(null)).toBe(false);
  });

  describe.skipIf(process.platform === 'win32')('Node 运行时解析（真实范围边界/缓存/优先级/与 spawn 一致）', () => {
    const writeFakeNode = (file: string, version: string) => {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, `#!/bin/sh\necho v${version}\n`, { mode: 0o755 });
      fs.chmodSync(file, 0o755);
      return file;
    };
    const setEngines = (bin: string, range: unknown) => {
      const pkgPath = path.join(path.dirname(path.dirname(bin)), 'package.json');
      const pkg: Record<string, unknown> = { name: '@deepseek-ai/dsh', version: '0.3.0-rc.3' };
      if (range !== undefined) pkg.engines = typeof range === 'string' ? { node: range } : range;
      fs.writeFileSync(pkgPath, JSON.stringify(pkg));
    };
    const DSH_RANGE = '^24.22.3 || >=26.13.1';
    // 隔离宿主 node（process.execPath）对候选列表的影响，断言与宿主 Node 版本无关
    const noHostEnv = (PATH: string) => ({ PATH, COSYEE_HOME: path.join(tmp, 'no-host-home') });
    const setExecPath = (value: string) => {
      Object.defineProperty(process, 'execPath', { value, configurable: true, writable: true });
    };
    let savedExecPath: PropertyDescriptor | undefined;
    beforeEach(() => {
      savedExecPath = Object.getOwnPropertyDescriptor(process, 'execPath');
      setExecPath(path.join(tmp, 'no-host-node'));
    });
    afterEach(() => {
      if (savedExecPath) Object.defineProperty(process, 'execPath', savedExecPath);
    });

    it('真实范围边界：24.22.2 不满足、24.22.3 满足、25.x 不满足、26.13.0 不满足、26.13.1 满足', () => {
      const root = path.join(tmp, 'range');
      const bin = makePkg(root);
      setEngines(bin, DSH_RANGE);
      const nodeDir = path.join(tmp, 'range-node');
      const nodeFile = path.join(nodeDir, process.platform === 'win32' ? 'node.exe' : 'node');
      for (const [version, ok] of [['24.22.2', false], ['24.22.3', true], ['25.0.0', false], ['26.13.0', false], ['26.13.1', true]] as const) {
        writeFakeNode(nodeFile, version);
        resetDshNodeCache();
        const detailed = resolveDshNodeDetailed(bin, noHostEnv(nodeDir), 'linux');
        if (ok) {
          expect(detailed.ok).toBe(true);
          expect(detailed.node).toBe(nodeFile);
          expect(detailed.error).toBeNull();
          expect(resolveDshNode(bin, noHostEnv(nodeDir), 'linux')).toBe(nodeFile);
        } else {
          // 不兼容候选被跳过，最终无匹配则拒绝并给出正确范围与版本提示
          expect(detailed.ok).toBe(false);
          expect(detailed.error).toMatch(new RegExp(`^DeepSeek Harness 需要 Node\\.js \\^24\\.22\\.3 \\|\\| >=26\\.13\\.1 以上，本机是 ${version.replace(/\./g, '\\.')}$`));
          expect(detailed.error).not.toContain(nodeDir);
          expect(() => resolveDshNode(bin, noHostEnv(nodeDir), 'linux')).toThrow(/需要 Node\.js \^24\.22\.3 \|\| >=26\.13\.1 以上/);
        }
      }
    });

    it('缓存：同路径解释器被替换后按文件签名失效重新探测，未变时复用缓存不重复 spawn', () => {
      const root = path.join(tmp, 'cache');
      const bin = makePkg(root);
      setEngines(bin, '^24.22.3');
      const nodeDir = path.join(tmp, 'cache-node');
      const nodeFile = writeFakeNode(path.join(nodeDir, process.platform === 'win32' ? 'node.exe' : 'node'), '24.22.2');
      resetDshNodeCache();
      expect(() => resolveDshNode(bin, noHostEnv(nodeDir), 'linux')).toThrow(/需要 Node\.js \^24\.22\.3 以上/);
      expect(dshNodeProbeStats().spawns).toBe(1);
      // 缓存未变：再次解析命中缓存，不再 spawn
      expect(() => resolveDshNode(bin, noHostEnv(nodeDir), 'linux')).toThrow();
      expect(dshNodeProbeStats().spawns).toBe(1);
      // 同路径替换成兼容版本（内容长度/大小变化）：重新探测并命中
      writeFakeNode(nodeFile, '24.22.3');
      expect(resolveDshNode(bin, noHostEnv(nodeDir), 'linux')).toBe(nodeFile);
      expect(dshNodeProbeStats().spawns).toBe(2);
      // 再调用命中缓存
      expect(resolveDshNode(bin, noHostEnv(nodeDir), 'linux')).toBe(nodeFile);
      expect(dshNodeProbeStats().spawns).toBe(2);
    });

    it('旧包声明缺失或无效 engines 时沿用 >=24.9 兼容门槛', () => {
      const root = path.join(tmp, 'legacy');
      const bin = makePkg(root);
      const nodeDir = path.join(tmp, 'legacy-node');
      const nodeFile = path.join(nodeDir, process.platform === 'win32' ? 'node.exe' : 'node');
      for (const engines of [undefined, '', 'not-a-range', { node: 123 }]) {
        setEngines(bin, engines);
        resetDshNodeCache();
        writeFakeNode(nodeFile, '24.8.9');
        expect(dshNodeError(bin, noHostEnv(nodeDir), 'linux')).toBe('DeepSeek Harness 需要 Node.js >=24.9 以上，本机是 24.8.9');
        expect(() => resolveDshNode(bin, noHostEnv(nodeDir), 'linux')).toThrow(/需要 Node\.js >=24\.9 以上/);
        writeFakeNode(nodeFile, '24.9.0');
        resetDshNodeCache();
        expect(dshNodeError(bin, noHostEnv(nodeDir), 'linux')).toBeNull();
        expect(resolveDshNode(bin, noHostEnv(nodeDir), 'linux')).toBe(nodeFile);
      }
    });

    it('其他候选都不兼容时回退到当前进程 node（process.execPath）', () => {
      const root = path.join(tmp, 'fallback');
      const bin = makePkg(root);
      // 任意版本都满足，确保与宿主 Node 的具体版本无关
      setEngines(bin, '*');
      const pathDir = path.join(tmp, 'fallback-path');
      const broken = path.join(pathDir, process.platform === 'win32' ? 'node.exe' : 'node');
      fs.mkdirSync(pathDir, { recursive: true });
      fs.writeFileSync(broken, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
      fs.chmodSync(broken, 0o755);
      const hostNode = path.join(tmp, 'fallback-host-node');
      fs.writeFileSync(hostNode, '');
      setExecPath(hostNode);
      resetDshNodeCache();
      const detailed = resolveDshNodeDetailed(bin, noHostEnv(pathDir), 'linux');
      expect(detailed.ok).toBe(true);
      expect(detailed.node).toBe(hostNode);
      expect(detailed.error).toBeNull();
      expect(resolveDshNode(bin, noHostEnv(pathDir), 'linux')).toBe(hostNode);
      expect(dshNodeProbeStats().spawns).toBe(1);
    });

    it('优先顺序：兼容相邻 Node > 专用运行时；跳过不兼容候选后命中后续候选/专用运行时；去重', () => {
      const savedHome = process.env.COSYEE_HOME;
      const home = path.join(tmp, 'home');
      process.env.COSYEE_HOME = home;
      try {
        const root = path.join(tmp, 'prio');
        const bin = makePkg(root);
        setEngines(bin, DSH_RANGE);
        const dedicated = writeFakeNode(path.join(home, 'dsh-runtime', 'node', 'bin', 'node'), '24.22.3');
        const adjacent = writeFakeNode(path.join(root, 'node'), '24.24.0');
        const pathDir = path.join(tmp, 'prio-path');
        const pathNode = writeFakeNode(path.join(pathDir, 'node'), '24.23.0');
        resetDshNodeCache();
        // 相邻 Node 兼容时优先于专用运行时
        expect(resolveDshNode(bin, { PATH: pathDir }, 'linux')).toBe(adjacent);
        // 相邻 Node 不兼容 → 跳过并命中专用运行时
        writeFakeNode(adjacent, '22.23.2');
        resetDshNodeCache();
        expect(resolveDshNode(bin, { PATH: pathDir }, 'linux')).toBe(dedicated);
        // 相邻、专用都不兼容 → 跳过并命中 PATH 后续候选
        writeFakeNode(dedicated, '26.13.0');
        resetDshNodeCache();
        expect(resolveDshNode(bin, { PATH: pathDir }, 'linux')).toBe(pathNode);
        // PATH 中重复/多个不兼容目录：去重后探测次数只计每个不同文件一次，命中后续候选
        writeFakeNode(pathNode, '25.0.0');
        const pathDir2 = path.join(tmp, 'prio-path2');
        const pathNode2 = writeFakeNode(path.join(pathDir2, 'node'), '26.13.1');
        resetDshNodeCache();
        expect(resolveDshNode(bin, { PATH: [pathDir, pathDir, pathDir2].join(path.delimiter) }, 'linux')).toBe(pathNode2);
        // 相邻 Node、专用运行时、PATH 第一个（PATH 第二个重复目录已去重）共探测 4 个不同文件
        expect(dshNodeProbeStats().spawns).toBe(4);
      } finally {
        if (savedHome === undefined) delete process.env.COSYEE_HOME;
        else process.env.COSYEE_HOME = savedHome;
      }
    });

    it('可用性检查与 spawn 使用同一解析结果和同一绝对路径', () => {
      const savedHome = process.env.COSYEE_HOME;
      const home = path.join(tmp, 'home-spawn');
      process.env.COSYEE_HOME = home;
      try {
        const root = path.join(tmp, 'spawn');
        const bin = makePkg(root);
        setEngines(bin, DSH_RANGE);
        const dedicated = writeFakeNode(path.join(home, 'dsh-runtime', 'node', 'bin', 'node'), '24.24.0');
        resetDshNodeCache();
        const resolved = resolveDshNodeDetailed(bin, process.env, 'linux');
        expect(resolved).toEqual({ node: dedicated, ok: true, error: null });
        expect(dshNodeError(bin, process.env, 'linux')).toBeNull();
        const spec = dshAcpFlavor.spawnCommand!(bin, ['--profile', 'acp']);
        expect(spec.command).toBe(resolved.node);
        expect(spec.command).toBe(dedicated);
        expect(spec.args).toEqual([bin, '--profile', 'acp']);
        // 无兼容解释器时拒绝启动
        setEngines(bin, '>=99.0.0');
        resetDshNodeCache();
        const bad = resolveDshNodeDetailed(bin, process.env, 'linux');
        expect(bad.ok).toBe(false);
        expect(bad.error).toBe('DeepSeek Harness 需要 Node.js >=99.0.0 以上，本机是 24.24.0');
        expect(bad.error).not.toContain(home);
        expect(() => dshAcpFlavor.spawnCommand!(bin, [])).toThrow(/需要 Node\.js >=99\.0\.0 以上/);
        const backend = new DshBackend({ binPath: bin, nodeError: () => dshNodeError(bin, process.env, 'linux') });
        expect(backend.availability().ok).toBe(false);
        expect(backend.availability().reason).toBe('DeepSeek Harness 需要 Node.js >=99.0.0 以上，本机是 24.24.0');
      } finally {
        if (savedHome === undefined) delete process.env.COSYEE_HOME;
        else process.env.COSYEE_HOME = savedHome;
      }
    });
  });
});

// ───────────── 覆盖层 / 环境 ─────────────

describe('覆盖层与账号环境', () => {
  it('覆盖层禁子代理 / 会话上传 / 交互插件；自定义 Base URL 写到 llm-deepseek；内容不变不重写', () => {
    const plain = renderDshPatch();
    for (const id of [
      'subagent', 'tool-subagent', 'workflow-ptc', 'session-log-deepseek',
      'tool-goal', 'plan-mode', 'user-questions',
      'skill', 'skill-filesystem', 'tool-skill', 'tool-todo',
    ]) {
      expect(DSH_DISABLED_PLUGINS).toContain(id);
      expect(plain).toContain(`- id: ${id}\n  disabled: true`);
    }
    expect(plain).not.toContain('llm-deepseek');
    const custom = renderDshPatch({ baseUrl: 'https://relay.example.com/v1' });
    expect(custom).toContain('- id: llm-deepseek\n  name: "@deepseek-ai/dsh-llm-deepseek-api-key"\n  config:\n    baseURL: "https://relay.example.com/v1"');

    const dir = path.join(tmp, 'acct');
    fs.mkdirSync(dir);
    const p = writeDshPatch(dir);
    expect(p).toBe(path.join(path.resolve(dir), DSH_PATCH_FILE));
    const m1 = fs.statSync(p).mtimeMs;
    fs.utimesSync(p, new Date(1000), new Date(1000));
    writeDshPatch(dir);
    expect(fs.statSync(p).mtimeMs).toBe(1000);
    writeDshPatch(dir, { baseUrl: 'https://relay.example.com' });
    expect(fs.statSync(p).mtimeMs).not.toBe(1000);
    void m1;
  });

  it('覆盖层把原生自动压缩兜底设到 90%（受 W − 预留输出 − headroom 限制，远高于 19 万宿主阈值）', () => {
    expect(DSH_COMPACT_THRESHOLD_RATIO).toBe(DELEGATE_NATIVE_COMPACT_RATIO);
    expect(DSH_COMPACT_RETAIN_RATIO).toBe(0.16);
    expect(DSH_COMPACT_RETAIN_RATIO).toBeLessThan(DSH_COMPACT_THRESHOLD_RATIO);
    // 官方 1M 模型：min(1_048_576 × 0.9, 1_048_576 − 256_000 − 65_536) = 727_040
    const officialTrigger = dshCompactTriggerTokens(DSH_COMPACT_THRESHOLD_RATIO, DSH_CONTEXT_WINDOW, DSH_RESERVED_OUTPUT, DSH_COMPACT_HEADROOM);
    expect(officialTrigger).toBe(727_040);
    expect(officialTrigger).toBeGreaterThan(DELEGATE_AUTO_COMPACT_TOKENS);
    // 目录外默认 1_000_000 模型：678_464，同样高于宿主阈值
    expect(dshCompactTriggerTokens(DSH_COMPACT_THRESHOLD_RATIO, DSH_DEFAULT_CONTEXT_WINDOW)).toBe(678_464);
    // 保留量远低于兜底触发点且低于宿主阈值
    expect(Math.floor((DSH_CONTEXT_WINDOW - DSH_RESERVED_OUTPUT) * DSH_COMPACT_RETAIN_RATIO)).toBe(126_812);
    const entry = '- id: compaction-basic\n  name: "@deepseek-ai/dsh-compaction-basic"\n  config:\n    thresholdRatio: 0.9\n    retainRatio: 0.16\n';
    expect(renderDshPatch()).toContain(entry);
    expect(renderDshPatch({ baseUrl: 'https://relay.example.com/v1' })).toContain(entry);
    expect(DSH_DISABLED_PLUGINS).not.toContain('compaction-basic');
    // 小窗口时原生兜底比例仍保证不低于宿主阈值且 retain < threshold
    const small = dshNativeCompactRatios(200_000);
    expect(Math.floor(200_000 * small.thresholdRatio)).toBeGreaterThanOrEqual(DELEGATE_AUTO_COMPACT_TOKENS);
    expect(small.retainRatio).toBeLessThan(small.thresholdRatio);
  });

  it('指向本机 CodeBuddy 网关时在 llm-deepseek config 补 models 与 defaultContextWindow，保留 baseURL 且按网关模型窗口计算', () => {
    expect(isLocalCodeBuddyGatewayUrl('http://127.0.0.1:8787/codebuddy/v1')).toBe(true);
    expect(isLocalCodeBuddyGatewayUrl('http://localhost:8787/codebuddy/v1')).toBe(true);
    expect(isLocalCodeBuddyGatewayUrl('https://127.0.0.1/codebuddy')).toBe(true);
    expect(isLocalCodeBuddyGatewayUrl('https://relay.example.com/codebuddy/v1')).toBe(false);
    expect(isLocalCodeBuddyGatewayUrl('http://127.0.0.1:8787/v1')).toBe(false);
    expect(isLocalCodeBuddyGatewayUrl('http://127.0.0.1:8787/codebuddy-other/v1')).toBe(false);
    expect(isLocalCodeBuddyGatewayUrl(null)).toBe(false);

    const models = dshCodeBuddyGatewayModels();
    expect(models[0]).toEqual({
      id: 'deepseek-v4.1-flash',
      name: 'DeepSeek-V4.1-Flash',
      contextWindow: 1_000_000,
      maxTokens: 128_000,
      inputModalities: ['text', 'image'],
    });
    expect(models.some((m) => m.id === 'deepseek-v4-pro')).toBe(true);
    expect(dshEffectiveContextWindow({ baseUrl: 'http://127.0.0.1:8787/codebuddy/v1' })).toBe(1_000_000);
    expect(dshEffectiveContextWindow({ baseUrl: null })).toBe(DSH_CONTEXT_WINDOW);

    const gwPatch = renderDshPatch({ baseUrl: 'http://127.0.0.1:8787/codebuddy/v1' });
    expect(gwPatch).toContain(
      '- id: llm-deepseek\n'
      + '  name: "@deepseek-ai/dsh-llm-deepseek-api-key"\n'
      + '  config:\n'
      + '    baseURL: "http://127.0.0.1:8787/codebuddy/v1"\n'
      + '    defaultContextWindow: 1000000\n'
      + '    models:\n'
      + '      - id: "deepseek-v4.1-flash"\n'
      + '        name: "DeepSeek-V4.1-Flash"\n'
      + '        contextWindow: 1000000\n'
      + '        maxTokens: 128000\n'
      + '        inputModalities: ["text", "image"]\n',
    );
    expect(gwPatch).toContain('- id: "deepseek-v4-pro"');
    // 普通自定义中转不注入网关 models / defaultContextWindow
    const relayPatch = renderDshPatch({ baseUrl: 'https://relay.example.com/v1' });
    expect(relayPatch).not.toContain('defaultContextWindow:');
    expect(relayPatch).not.toContain('models:');
  });

  it('环境：DSH_HOME 指向账号目录，剥离宿主 DSH_* / DEEPSEEK_* / Cosyee 内部变量，按变体设权限模式；启动参数带覆盖层', () => {
    const dir = path.join(tmp, 'acct');
    const base = {
      PATH: '/bin',
      DSH_HOME: '/home/me/.dsh',
      DSH_PROFILE: 'cli',
      DEEPSEEK_API_KEY: 'sk-host',
      COSYEE_TOKEN: 'x',
      CLAUDE_CODE_ENTRYPOINT: 'cli',
    };
    const rw = dshAccountEnv(dir, base);
    expect(rw.DSH_HOME).toBe(path.resolve(dir));
    expect(rw.DSH_AGENTS_HOME).toBe(path.join(path.resolve(dir), 'agents'));
    expect(rw.DSH_TELEMETRY_DISABLED).toBe('1');
    expect(rw.DSH_PERMISSION_MODE).toBe('danger-full-access');
    expect(rw.DSH_PROFILE).toBeUndefined();
    expect(rw.DEEPSEEK_API_KEY).toBeUndefined();
    expect(rw.COSYEE_TOKEN).toBeUndefined();
    expect(rw.CLAUDE_CODE_ENTRYPOINT).toBeUndefined();
    expect(rw.PATH).toBe('/bin');

    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, DSH_ACCOUNT_META_FILE), JSON.stringify({ method: 'apiKey', baseUrl: 'https://relay.example.com/' }));
    const args = dshAccountArgs(dir);
    expect(args.slice(0, 3)).toEqual(['--profile', 'acp', '--patch']);
    expect(fs.readFileSync(args[3]!, 'utf8')).toContain('baseURL: "https://relay.example.com"');
    expect(fs.existsSync(path.join(dir, 'agents'))).toBe(true);
  });
});

// ───────────── 凭据 / 平台响应 ─────────────

describe('凭据与平台响应解析', () => {
  it('API Key / 账号凭据：生成的 YAML 能被读回；引号与转义', () => {
    const k = parseDshCredentials(renderApiKeyCredentials('sk-"weird"\\key'));
    expect(k).toEqual({ authMode: 'apiKey', token: null, apiKey: 'sk-"weird"\\key', deviceId: null });
    const a = parseDshCredentials(renderAccountCredentials(TOKEN, 'dev-1', PLATFORM));
    expect(a).toEqual({ authMode: 'account', token: TOKEN, apiKey: null, deviceId: 'dev-1' });
    expect(parseDshCredentials('version: 1\n').authMode).toBeNull();
    expect(parseDshCredentials('garbage: [\n').authMode).toBeNull();
  });

  it('Base URL 归一：官方地址为 null，不合法为 undefined，界面只显示 host', () => {
    expect(normalizeBaseUrl('')).toBeNull();
    expect(normalizeBaseUrl('https://api.deepseek.com/')).toBeNull();
    expect(normalizeBaseUrl('https://api.deepseek.com/anthropic')).toBeNull();
    expect(normalizeBaseUrl(' https://relay.example.com/v1/ ')).toBe('https://relay.example.com/v1');
    expect(normalizeBaseUrl('ftp://x.com')).toBeUndefined();
    expect(normalizeBaseUrl('https://u:p@x.com')).toBeUndefined();
    expect(normalizeBaseUrl('https://x.com/?k=1')).toBeUndefined();
    expect(normalizeBaseUrl('not a url')).toBeUndefined();
    expect(baseUrlDisplay('https://relay.example.com/v1')).toBe('relay.example.com');
    expect(baseUrlDisplay(null)).toBeNull();
  });

  it('平台外壳、钱包合并、API 余额、身份', () => {
    expect(unwrapPlatform({ code: 0, data: { biz_code: 0, biz_data: { a: 1 } } })).toEqual({ ok: true, data: { a: 1 } });
    expect(unwrapPlatform({ code: 40003, msg: 'token invalid' })).toEqual({ ok: false, code: 40003, message: 'token invalid' });
    expect(unwrapPlatform({ code: 0, data: { biz_code: 7, biz_msg: 'bad' } })).toEqual({ ok: false, code: 7, message: 'bad' });
    expect(unwrapPlatform('x')).toMatchObject({ ok: false });

    const q = parseAccountSummary(
      {
        normal_wallets: [{ currency: 'CNY', balance: '10.50' }, { currency: 'USD', balance: 0 }],
        bonus_wallets: [{ currency: 'CNY', balance: '2' }, { currency: 'CNY', balance: 'oops' }],
      },
      42,
    );
    expect(q).toEqual({
      wallets: [
        { currency: 'CNY', total: 12.5, granted: 2, toppedUp: 10.5 },
        { currency: 'USD', total: 0, granted: 0, toppedUp: 0 },
      ],
      available: true,
      fetchedAt: 42,
    });
    expect(parseAccountSummary({ normal_wallets: [{ currency: 'CNY', balance: '0' }] }, 1)?.available).toBe(false);
    expect(parseAccountSummary({}, 1)).toBeNull();

    expect(
      parseApiBalance({ is_available: true, balance_infos: [{ currency: 'CNY', total_balance: '3.2', granted_balance: '0', topped_up_balance: '3.2' }] }, 5),
    ).toEqual({ wallets: [{ currency: 'CNY', total: 3.2, granted: 0, toppedUp: 3.2 }], available: true, fetchedAt: 5 });
    expect(parseApiBalance({ nope: 1 }, 5)).toBeNull();

    expect(parseAccountProfile({ id: 'u1', mobile: '138****0000', email: 'a@b.c' })).toEqual({ userId: 'u1', contact: '138****0000' });
    expect(parseAccountProfile({ email: 'a@b.c' })).toEqual({ userId: null, contact: 'a@b.c' });
    expect(parseAccountProfile({})).toBeNull();
    const h1 = computeDshIdentityHash({ authMode: 'account', userId: 'u1' });
    expect(h1).toMatch(/^[0-9a-f]{64}$/);
    expect(computeDshIdentityHash({ authMode: 'account', userId: 'u1', contact: 'other' })).toBe(h1);
    expect(computeDshIdentityHash({ authMode: null })).toBeNull();
    expect(hashDshApiKey(' k ')).toBe(hashDshApiKey('k'));
  });

  it('平台链接只认平台域名和固定路径', () => {
    expect(platformBrowserUrl(`${PLATFORM}/dsh/authorize?id=1`, PLATFORM, '/dsh/authorize')).toBe(`${PLATFORM}/dsh/authorize?id=1`);
    expect(platformBrowserUrl('https://evil.test/dsh/authorize', PLATFORM, '/dsh/authorize')).toBeNull();
    expect(platformBrowserUrl(`${PLATFORM}/other`, PLATFORM, '/dsh/authorize')).toBeNull();
    expect(platformBrowserUrl(42, PLATFORM, '/dsh/authorize')).toBeNull();
  });
});

// ───────────── 用量 ─────────────

function logLines(turn: number, reqs: { id: string; input: number; read?: number; write?: number; output: number; reasoning?: number; tools?: string[] }[], ended = true): string {
  const out = [JSON.stringify({ type: 'turn/start', data: { turn } })];
  for (const r of reqs) {
    out.push(
      JSON.stringify({
        type: 'assistant/message',
        data: {
          turn,
          message: {
            id: r.id,
            source: { model: 'deepseek-v4-flash' },
            content: [{ type: 'text', text: 'hi' }, ...(r.tools ?? []).map((id) => ({ type: 'tool-call', id }))],
          },
          usage: { inputTokens: r.input, cacheReadTokens: r.read ?? 0, cacheWriteTokens: r.write ?? 0, outputTokens: r.output, reasoningTokens: r.reasoning ?? 0 },
        },
      }),
    );
  }
  if (ended) out.push(JSON.stringify({ type: 'turn/end', data: { turn } }));
  return out.join('\n') + '\n';
}

describe('DshUsageAdapter', () => {
  it('会话日志：多帧 zstd 解码（坏帧跳过），只取最后一轮，同 id 覆盖', async () => {
    const text = logLines(1, [{ id: 'm0', input: 1, output: 1 }]) + logLines(2, [{ id: 'm1', input: 100, read: 900, output: 20, reasoning: 5, tools: ['t1'] }, { id: 'm1', input: 120, read: 900, output: 30 }]);
    const parsed = parseDshTurnUsage(text);
    expect(parsed.turn).toBe(2);
    expect(parsed.ended).toBe(true);
    expect(parsed.requests).toEqual([{ messageId: 'm1', turn: 2, input: 120, read: 900, create: 0, output: 30, reasoning: 0, model: 'deepseek-v4-flash', tools: [] }]);
    expect(parseDshTurnUsage(logLines(3, [], false)).ended).toBe(false);

    if (!zstd) return;
    const half = Math.floor(text.length / 2);
    const buf = Buffer.concat([zstd(Buffer.from(text.slice(0, half))), zstd(Buffer.from(text.slice(half))), Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 1, 2])]);
    expect(decodeZstdFrames(buf)).toBe(text);

    const sid = 'sess-0123456789';
    const sdir = path.join(tmp, 'home', 'sessions', 'F--proj', sid);
    fs.mkdirSync(sdir, { recursive: true });
    fs.writeFileSync(path.join(sdir, 'session.v4.jsonl.zstd'), buf);
    expect(findDshSessionLog(path.join(tmp, 'home'), sid)).toBe(path.join(sdir, 'session.v4.jsonl.zstd'));
    expect(findDshSessionLog(path.join(tmp, 'home'), '../x')).toBeNull();
    expect(await readDshSessionLog(path.join(tmp, 'home'), sid)).toBe(text);
  });

  it('usage_update 缺 messageId 也出 live 估算点；tool_call 挂到最近的点；settle 按顺序写回同 id 且补多出的请求（不双计）', async () => {
    let log: string | null = null;
    const sleep = vi.fn(async () => {
      log = logLines(1, [
        { id: 'm0', input: 100, read: 800, output: 15, tools: ['call-0'] },
        { id: 'm1', input: 50, read: 950, output: 40, reasoning: 12, tools: ['call-1'] },
        { id: 'm2', input: 30, read: 970, output: 20 },
      ]);
    });
    const a = new DshUsageAdapter({
      sessionId: 's1',
      turnId: 't1',
      home: null,
      model: '["deepseek-official","deepseek-v4-pro"]',
      readLog: async () => log,
      sleep,
      settleMs: 300,
    });
    expect(a.wants('agent_message_chunk')).toBe(true);
    expect(a.wants('plan')).toBe(false);
    // 还没有 messageId（纯工具调用请求）也立即出估算点
    const [liveEst] = a.push({ sessionUpdate: 'usage_update', used: 900, size: 1_000_000 });
    expect(liveEst).toMatchObject({ id: 'dsh:s1:live:t1:1', input: 900, output: 0, estimated: true, model: 'deepseek-v4-pro' });
    expect(a.window()).toBe(1_000_000);
    const [liveWithTool] = a.push({ sessionUpdate: 'tool_call', toolCallId: 'call-0' });
    expect(liveWithTool).toMatchObject({ id: 'dsh:s1:live:t1:1', tools: ['call-0'] });

    a.push({ sessionUpdate: 'agent_message_chunk', messageId: 'm1' });
    const [est] = a.push({ sessionUpdate: 'usage_update', used: 1000, size: 1_000_000 });
    expect(est).toMatchObject({ id: 'dsh:m1', input: 1000, output: 0, estimated: true, model: 'deepseek-v4-pro' });
    expect(a.push({ sessionUpdate: 'usage_update', used: 1000 })).toEqual([]);
    const [withTool] = a.push({ sessionUpdate: 'tool_call', toolCallId: 'call-1' });
    expect(withTool?.tools).toEqual(['call-1']);
    expect(a.push({ sessionUpdate: 'tool_call', toolCallId: 'call-1' })).toEqual([]);

    const exact = await a.settle();
    expect(sleep).toHaveBeenCalled();
    expect(exact).toEqual([
      { id: 'dsh:s1:live:t1:1', turn: 0, input: 100, create: 0, read: 800, rate: expect.closeTo(800 / 9, 5), output: 15, at: expect.any(Number), tools: ['call-0'], model: 'deepseek-v4-flash' },
      { id: 'dsh:m1', turn: 0, input: 50, create: 0, read: 950, rate: 95, output: 40, at: expect.any(Number), tools: ['call-1'], model: 'deepseek-v4-flash' },
      { id: 'dsh:m2', turn: 0, input: 30, create: 0, read: 970, rate: 97, output: 20, at: expect.any(Number), model: 'deepseek-v4-flash' },
    ]);
    expect(exact.every((p) => p.estimated === undefined)).toBe(true);
    expect(a.reasoningOf('dsh:m1')).toBe(12);
  });

  it('连续纯工具请求（全部缺 messageId）依次出 live 点，settle 按顺序覆盖同一批 id 且不双计', async () => {
    const log = logLines(1, [
      { id: 'req-1', input: 200, read: 300, output: 10 },
      { id: 'req-2', input: 100, read: 500, output: 20 },
    ]);
    const a = new DshUsageAdapter({ sessionId: 's2', turnId: 't2', home: null, readLog: async () => log, sleep: async () => {}, settleMs: 100 });
    const [p1] = a.push({ sessionUpdate: 'usage_update', used: 500 });
    const [p2] = a.push({ sessionUpdate: 'usage_update', used: 600 });
    expect(p1?.id).toBe('dsh:s2:live:t2:1');
    expect(p2?.id).toBe('dsh:s2:live:t2:2');
    const exact = await a.settle();
    expect(exact.map((p) => p.id)).toEqual(['dsh:s2:live:t2:1', 'dsh:s2:live:t2:2']);
    expect(exact[0]).toMatchObject({ input: 200, read: 300, output: 10 });
    expect(exact[1]).toMatchObject({ input: 100, read: 500, output: 20 });
  });

  it('读不到日志：settle 不出点，估算点保留', async () => {
    const a = new DshUsageAdapter({ sessionId: 's1', home: null, readLog: async () => null, sleep: async () => {}, settleMs: 300 });
    expect(await a.settle()).toEqual([]);
    expect(bareModel('deepseek-official/deepseek-v4-flash')).toBe('deepseek-v4-flash');
    expect(bareModel('["deepseek-account","deepseek-v4-pro"]')).toBe('deepseek-v4-pro');
  });
});

// ───────────── ACP 适配 ─────────────

const CONFIG_OPTIONS = [
  {
    id: 'model',
    category: 'model',
    currentValue: '["deepseek-official","deepseek-v4-flash"]',
    options: [
      { group: 'deepseek-official', options: [
        { value: '["deepseek-official","deepseek-v4-flash"]', name: 'DeepSeek V4 Flash' },
        { value: '["deepseek-official","deepseek-v4-pro"]', name: 'DeepSeek V4 Pro' },
      ] },
      { group: 'deepseek-account', options: [
        { value: '["deepseek-account","deepseek-v4-pro"]', name: 'DeepSeek V4 Pro (账号)' },
        { value: '["deepseek-account","deepseek-v4-max"]', name: 'DeepSeek V4 Max' },
      ] },
    ],
  },
  { id: 'reasoning_effort', currentValue: 'high', options: [{ value: 'off' }, { value: 'low' }, { value: 'high' }, { value: 'max' }] },
];

describe('dsh ACP 适配', () => {
  it('解析 configOptions：分组元组、同名只列一次（当前组优先）、思考档位', () => {
    const raw = parseDshConfigOptions(CONFIG_OPTIONS)!;
    expect(raw.options).toHaveLength(4);
    expect(raw.options[0]).toEqual({ value: '["deepseek-official","deepseek-v4-flash"]', group: 'deepseek-official', model: 'deepseek-v4-flash', name: 'DeepSeek V4 Flash' });
    expect(raw.efforts).toEqual(['off', 'low', 'high', 'max']);
    expect(raw.currentEffort).toBe('high');
    const list = dshModelList(raw);
    expect(list.map((m) => [m.value, m.displayName])).toEqual([
      ['deepseek-v4-flash', 'DeepSeek V4 Flash'],
      ['deepseek-v4-pro', 'DeepSeek V4 Pro'],
      ['deepseek-v4-max', 'DeepSeek V4 Max'],
    ]);
    expect(list[0]!.efforts).toEqual(['none', 'low', 'high', 'max']);
    expect(parseDshConfigOptions([])).toBeNull();
    expect(parseDshConfigOptions('x')).toBeNull();
  });

  it('模型值：当前组优先，其次账号组；没有返回 null', () => {
    const raw = parseDshConfigOptions(CONFIG_OPTIONS)!;
    expect(resolveDshModelValue(raw, 'deepseek-v4-pro')).toBe('["deepseek-official","deepseek-v4-pro"]');
    expect(resolveDshModelValue(raw, 'deepseek-v4-max')).toBe('["deepseek-account","deepseek-v4-max"]');
    expect(resolveDshModelValue(raw, '["deepseek-account","deepseek-v4-pro"]')).toBe('["deepseek-official","deepseek-v4-pro"]');
    expect(resolveDshModelValue(raw, 'gpt-5')).toBeNull();
    expect(resolveDshModelValue(undefined, 'deepseek-v4-pro')).toBeNull();
  });

  it('思考强度就近映射', () => {
    expect(dshEffortOf('none')).toBe('off');
    expect(dshEffortOf('medium')).toBe('high');
    expect(dshEffortOf('xhigh')).toBe('max');
    expect(dshEffortOf('ultra')).toBe('max');
    expect(dshEffortOf('low', ['high', 'max'])).toBe('high');
    expect(dshEffortOf('none', ['high'])).toBe('high');
  });

  it('系统提示词只拼在新会话首条；认证错误识别', () => {

    const first = dshPromptText('做事', '项目规则', true);
    expect(first).toMatch(/^<delegate-instructions>\n[\s\S]*项目规则\n<\/delegate-instructions>\n\n做事$/);
    expect(dshPromptText('做事', '项目规则', false)).toBe('做事');

    expect(isDshAuthError(new Error('no API key for provider route deepseek-official'))).toBe(true);
    expect(isDshAuthError(new AcpRpcError('Internal error', -32000, { message: 'Authentication Fails (invalid api key)' }))).toBe(true);
    expect(isDshAuthError('ACCOUNT_TOKEN_EXPIRED')).toBe(true);
    expect(isDshAuthError(new Error('ENOENT'))).toBe(false);
  });
});

// ───────────── 账号 ─────────────

type Route = (url: URL, init: RequestInit) => Response | Promise<Response> | undefined;

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const ok = (biz: unknown) => json({ code: 0, msg: '', data: { biz_code: 0, biz_msg: '', biz_data: biz } });

interface FakePlatform {
  fetch: (url: string, init: RequestInit) => Promise<Response>;
  calls: { url: string; init: RequestInit; body: any }[];
  keys: Map<string, 'ok' | 'bad'>;
  tokenValid: { v: boolean };
  extra: Route[];
}

function fakePlatform(): FakePlatform {
  const calls: FakePlatform['calls'] = [];
  const keys = new Map<string, 'ok' | 'bad'>([[API_KEY, 'ok']]);
  const tokenValid = { v: true };
  const extra: Route[] = [];
  const fetchFn = async (raw: string, init: RequestInit) => {
    const url = new URL(raw);
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : undefined;
    calls.push({ url: raw, init, body });
    for (const r of extra) {
      const res = await r(url, init);
      if (res) return res;
    }
    const h = (init.headers ?? {}) as Record<string, string>;
    if (url.origin === API && url.pathname === '/user/balance') {
      const key = (h.authorization ?? '').replace(/^Bearer /, '');
      if (keys.get(key) !== 'ok') return json({ error: { message: 'Authentication Fails' } }, 401);
      return json({ is_available: true, balance_infos: [{ currency: 'CNY', total_balance: '8.00', granted_balance: '1.00', topped_up_balance: '7.00' }] });
    }
    if (url.origin === PLATFORM) {
      if (h['x-dsh-auth-token'] !== undefined && (!tokenValid.v || h['x-dsh-auth-token'] !== TOKEN)) return json({ code: 40003, msg: 'token invalid', data: null });
      if (url.pathname === '/auth-api/v0/users/current') return ok({ id: 'user-1', email: 'someone@example.com', mobile: '138****0000' });
      if (url.pathname === '/api/v0/users/get_user_summary') return ok({ normal_wallets: [{ currency: 'CNY', balance: '20' }], bonus_wallets: [{ currency: 'CNY', balance: '5' }] });
      if (url.pathname === '/auth-api/v0/users/logout') return ok({});
      if (url.pathname === '/auth-api/v0/dsh/auth_init') return ok({ authorize_url: `${PLATFORM}/dsh/authorize?authorize_id=az1`, authorize_id: 'az1', expires_in: 600 });
      if (url.pathname === '/auth-api/v0/dsh/auth_exchange') return ok({ token: TOKEN, authorized_url: `${PLATFORM}/dsh/authorized` });
      if (url.pathname === '/auth-api/v0/dsh/auth_cancel') return ok({});
    }
    return json({}, 404);
  };
  return { fetch: fetchFn, calls, keys, tokenValid, extra };
}

async function setup(over: Partial<ConstructorParameters<typeof DshAccounts>[0]> = {}) {
  servers ??= trackServers();
  const store = stores[0] ?? openStore();
  await store.load();
  const plat = fakePlatform();
  let running = 0;
  const changed = vi.fn();
  const acc = new DshAccounts({
    store,
    resolveDsh: () => 'C:\\dsh\\lib\\bin.js',
    fetch: plat.fetch,
    platformOrigin: PLATFORM,
    apiOrigin: API,
    running: () => running,
    onChanged: changed,
    ...over,
  });
  instances.push(acc);
  return { store, acc, plat, changed, setRunning: (n: number) => { running = n; } };
}

const until = async (fn: () => boolean, ms = 3000) => {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) throw new Error('timeout');
    await new Promise((r) => setTimeout(r, 10));
  }
};

describe('DshAccounts', () => {
  it('没装 dsh：列表为空，不能登录；method 不对 400', async () => {
    const { acc } = await setup({ resolveDsh: () => null });
    expect(acc.list()).toEqual({ installed: false, list: [], login: null });
    expect(() => acc.startLogin({ method: 'apiKey', apiKey: API_KEY })).toThrow(/没有安装/);
    const installed = await setup();
    expect(() => installed.acc.startLogin({ method: 'oauth' })).toThrow(/method/);
  });

  it('虚拟机模式下没选直连：能登录，但不查余额、不测试；选了以后照常', async () => {
    let ready = false;
    const runTest = vi.fn(async () => ({ ok: true, model: 'm', ms: 1 }));
    const { acc, store, plat } = await setup({ hostBlocked: () => ready ? undefined : '请先到「虚拟机与网络」给这个账号选择直连', runTest });
    const id = (await acc.startLogin({ method: 'apiKey', apiKey: API_KEY })).accountId!;
    const { generation } = store.accountDb.get({ family: 'dsh', id })!;
    const before = plat.calls.length;
    acc.list({ refresh: true });
    acc.refreshAfterRun(id);
    await acc.triggerRefresh(id);
    expect(await acc.refreshSnapshot(id, generation, new AbortController().signal)).toBe(false);
    await expect(acc.testAccount(id)).rejects.toMatchObject({ status: 409 });
    expect(plat.calls.length).toBe(before);
    expect(runTest).not.toHaveBeenCalled();

    ready = true;
    await acc.triggerRefresh(id);
    expect(plat.calls.length).toBeGreaterThan(before);
    expect(await acc.testAccount(id)).toMatchObject({ ok: true });
  });

  it('留着节点的账号不能在本机重新登录，新增不受影响', async () => {
    const { acc, plat } = await setup({ loginBlocked: () => '这个账号选了节点' });
    const id = (await acc.startLogin({ method: 'apiKey', apiKey: API_KEY })).accountId!;
    const before = plat.calls.length;
    await expect((async () => acc.startLogin({ method: 'apiKey', apiKey: API_KEY, accountId: id }))()).rejects.toMatchObject({ status: 409, message: '这个账号选了节点' });
    expect(plat.calls.length).toBe(before);
  });

  it('API Key：校验、写凭据和元信息、余额、判重、不泄露 key；无效 key 400，网络失败 502', async () => {
    const { acc, store, plat } = await setup();
    await expect(Promise.resolve().then(() => acc.startLogin({ method: 'apiKey', apiKey: '  ' }))).rejects.toMatchObject({ status: 400 });
    await expect(Promise.resolve().then(() => acc.startLogin({ method: 'apiKey', apiKey: 'a b' }))).rejects.toMatchObject({ status: 400 });
    await expect(Promise.resolve().then(() => acc.startLogin({ method: 'apiKey', apiKey: API_KEY, baseUrl: 'ftp://x' }))).rejects.toMatchObject({ status: 400 });

    plat.keys.set('sk-bad', 'bad');
    await expect(acc.startLogin({ method: 'apiKey', apiKey: 'sk-bad' })).rejects.toMatchObject({ status: 400 });
    plat.extra.push((u) => (u.origin === API && (plat.calls.at(-1)?.init.headers as any)?.authorization === 'Bearer sk-net' ? Promise.reject(new Error('ECONNRESET')) : undefined));
    await expect(acc.startLogin({ method: 'apiKey', apiKey: 'sk-net' })).rejects.toMatchObject({ status: 502 });
    expect(store.state.dshAccounts.list).toHaveLength(0);
    const accs = path.join(tmp, 'accs');
    expect(fs.existsSync(accs) ? fs.readdirSync(accs) : []).toEqual([]);

    const l = await acc.startLogin({ method: 'apiKey', apiKey: ` ${API_KEY} `, label: ' 主力 ' });
    expect(l).toMatchObject({ status: 'done', method: 'apiKey', error: null });
    const id = l.accountId!;
    const a = store.state.dshAccounts.list[0]!;
    expect(a).toMatchObject({ id, label: '主力', identityHash: hashDshApiKey(API_KEY) });
    expect(fs.readFileSync(path.join(a.dir, DSH_CRED_FILE), 'utf8')).toContain(API_KEY);
    expect(readDshAccountMeta(a.dir)).toEqual({ method: 'apiKey', baseUrl: null });
    expect(JSON.stringify(store.state)).not.toContain(API_KEY);
    // 校验请求的 key 只在 Authorization 头里
    expect(plat.calls.every((c) => !c.url.includes(API_KEY))).toBe(true);

    await until(() => acc.list().list[0]?.quota != null);
    const list = acc.list();
    expect(list.list[0]).toMatchObject({ id, label: '主力', loggedIn: true, active: true, authMode: 'apiKey', baseUrl: null, email: null, plan: null });
    expect(list.list[0]!.quota?.wallets).toEqual([{ currency: 'CNY', total: 8, granted: 1, toppedUp: 7 }]);
    expect(JSON.stringify(list)).not.toContain(API_KEY);
    expect(acc.activeAccount()).toEqual({ id, dir: a.dir, label: '主力' });
    expect(acc.activeLoggedIn()).toBe(true);
    expect(acc.kindOf(id)).toBe('api');

    await expect(acc.startLogin({ method: 'apiKey', apiKey: API_KEY })).rejects.toMatchObject({ status: 409 });
    // 重新登录（换 key）保留账号
    plat.keys.set('sk-new-key', 'ok');
    const r = await acc.startLogin({ method: 'apiKey', apiKey: 'sk-new-key', accountId: id });
    expect(r).toMatchObject({ status: 'done', accountId: id });
    expect(store.state.dshAccounts.list).toHaveLength(1);
    expect(fs.readFileSync(path.join(a.dir, DSH_CRED_FILE), 'utf8')).toContain('sk-new-key');
  });

  it('自定义 Base URL：不查余额，列表显示 host，覆盖层带地址', async () => {
    const { acc, store, plat } = await setup();
    const l = await acc.startLogin({ method: 'apiKey', apiKey: 'sk-relay', baseUrl: 'https://relay.example.com/v1/' });
    expect(l.status).toBe('done');
    expect(plat.calls.filter((c) => c.url.includes('/user/balance'))).toHaveLength(0);
    const a = store.state.dshAccounts.list[0]!;
    expect(readDshAccountMeta(a.dir)).toEqual({ method: 'apiKey', baseUrl: 'https://relay.example.com/v1' });
    await new Promise((r) => setTimeout(r, 30));
    expect(acc.list().list[0]).toMatchObject({ loggedIn: true, baseUrl: 'relay.example.com', quota: null });
    expect(fs.readFileSync(dshAccountArgs(a.dir)[3]!, 'utf8')).toContain('https://relay.example.com/v1');
    // 同一个 key 换个地址算不同账号
    const l2 = await acc.startLogin({ method: 'apiKey', apiKey: 'sk-relay', baseUrl: 'https://relay2.example.com' });
    expect(l2.status).toBe('done');
  });

  it('开放平台账号：auth_init → 浏览器回调（校验 state）→ auth_exchange → 302 到已授权页；身份只存哈希', async () => {
    const { acc, store, plat } = await setup();
    const l0 = acc.startLogin({ method: 'account', label: 'DS' }) as ReturnType<typeof acc.getLogin>;
    expect(l0.status).toBe('starting');
    await until(() => acc.getLogin(l0.loginId).status === 'waiting');
    const st = acc.getLogin(l0.loginId);
    expect(st.url).toBe(`${PLATFORM}/dsh/authorize?authorize_id=az1`);
    expect(() => acc.startLogin({ method: 'account' })).toThrow(/已有一个登录/);

    const init = plat.calls.find((c) => c.url.endsWith('/auth-api/v0/dsh/auth_init'))!.body;
    expect(init).toMatchObject({ code_challenge_method: 'S256' });
    expect(init.redirect_uri).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/oauth\/callback$/);
    const cb = new URL(init.redirect_uri);

    const bad = await fetch(`${cb.href}?code=c1&state=wrong`, { redirect: 'manual' });
    expect(bad.status).toBe(400);
    expect((await fetch(`${cb.origin}/other`, { redirect: 'manual' })).status).toBe(404);

    const res = await fetch(`${cb.href}?code=c1&state=${encodeURIComponent(init.state)}`, { redirect: 'manual' });
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe(`${PLATFORM}/dsh/authorized?login_source=web`);
    const ex = plat.calls.find((c) => c.url.endsWith('/auth_exchange'))!.body;
    expect(ex).toMatchObject({ code: 'c1', redirect_uri: init.redirect_uri });
    expect(ex.code_verifier).toMatch(/^[\w-]{43}$/);

    const done = acc.getLogin(l0.loginId);
    expect(done).toMatchObject({ status: 'done', error: null, method: 'account' });
    const a = store.state.dshAccounts.list[0]!;
    expect(a).toMatchObject({ id: done.accountId, label: 'DS', identityHash: computeDshIdentityHash({ authMode: 'account', userId: 'user-1' }) });
    expect(fs.readFileSync(path.join(a.dir, DSH_CRED_FILE), 'utf8')).toContain(TOKEN);
    const stateText = JSON.stringify(store.state);
    expect(stateText).not.toContain(TOKEN);
    expect(stateText).not.toContain('138****0000');
    expect(stateText).not.toContain('someone@example.com');

    await until(() => acc.list().list[0]?.quota != null);
    const e = acc.list().list[0]!;
    expect(e).toMatchObject({ loggedIn: true, authMode: 'account', email: '138****0000', baseUrl: null });
    expect(e.quota?.wallets).toEqual([{ currency: 'CNY', total: 25, granted: 5, toppedUp: 20 }]);
    expect(JSON.stringify(acc.list())).not.toContain(TOKEN);
    expect(acc.quotaSnapshots()).toEqual([{ id: a.id, label: 'DS', quota: e.quota }]);

    // 同一身份再登录：失败且不加账号
    const l2 = acc.startLogin({ method: 'account' }) as ReturnType<typeof acc.getLogin>;
    await until(() => acc.getLogin(l2.loginId).status === 'waiting');
    const init2 = plat.calls.filter((c) => c.url.endsWith('/auth_init')).at(-1)!.body;
    await fetch(`${init2.redirect_uri}?code=c2&state=${encodeURIComponent(init2.state)}`, { redirect: 'manual' });
    await until(() => acc.getLogin(l2.loginId).status === 'failed');
    expect(acc.getLogin(l2.loginId).error).toMatch(/已经添加过/);
    expect(store.state.dshAccounts.list).toHaveLength(1);
    acc.dispose();
  });

  it('登录取消：作废授权、删临时目录；平台返回外域链接直接失败', async () => {
    const { acc, store, plat } = await setup();
    const l = acc.startLogin({ method: 'account' }) as ReturnType<typeof acc.getLogin>;
    await until(() => acc.getLogin(l.loginId).status === 'waiting');
    acc.cancelLogin(l.loginId);
    await until(() => acc.getLogin(l.loginId).status === 'failed');
    expect(acc.getLogin(l.loginId).error).toBe('已取消');
    await until(() => plat.calls.some((c) => c.url.endsWith('/auth_cancel')));
    expect(plat.calls.find((c) => c.url.endsWith('/auth_cancel'))!.body).toMatchObject({ authorize_id: 'az1' });
    await until(() => fs.readdirSync(path.join(tmp, 'accs')).length === 0);
    expect(store.state.dshAccounts.list).toHaveLength(0);

    plat.extra.push((u) => (u.pathname.endsWith('/auth_init') ? ok({ authorize_url: 'https://evil.test/dsh/authorize', authorize_id: 'az2' }) : undefined));
    const l2 = acc.startLogin({ method: 'account' }) as ReturnType<typeof acc.getLogin>;
    await until(() => acc.getLogin(l2.loginId).status === 'failed');
    expect(acc.getLogin(l2.loginId).url).toBeNull();
    acc.dispose();
  });

  it('平台身份冲突拒绝整次刷新，同号轮换后仍可采集', async () => {
    let now = Date.now();
    const { store, acc, plat, changed } = await setup({ now: () => now });
    const key = { family: 'dsh' as const, id: 'profile1' };
    const dir = path.join(tmp, key.id);
    fs.mkdirSync(dir);
    const file = path.join(dir, DSH_CRED_FILE);
    const write = (token: string) => fs.writeFileSync(file, renderAccountCredentials(token, 'dev', PLATFORM));
    write('a');
    const identityHash = computeDshIdentityHash({ authMode: 'account', userId: 'first' })!;
    const db = store.accountDb;
    db.write([{ op: 'add', family: key.family, account: { id: key.id, label: '', dir, createdAt: now, identityHash } }]);
    let profile: string | null = 'first';
    plat.extra.push(url => url.pathname.endsWith('/current')
      ? ok({ id: profile, email: profile + '@example.com' })
      : ok({ normal_wallets: [{ currency: 'CNY', balance: profile === 'first' ? '3' : '9' }] }));
    const refresh = () => acc.refreshSnapshot(key.id, 1, new AbortController().signal);
    expect(await refresh()).toBe(true);
    const old = db.get(key);
    expect(old?.observation?.email).toBe('first@example.com');
    const revision = db.revision;
    changed.mockClear();
    write('b');
    for (profile of ['second', null]) {
      now++;
      expect(await refresh()).toBe(false);
      expect(db.get(key)).toEqual(old);
      expect(db.revision).toBe(revision);
      expect(changed).not.toHaveBeenCalled();
      expect(acc.list({ probe: false }).list[0]).toMatchObject({ email: null, quota: null });
      expect(acc.quotaSnapshots()).toEqual([]);
    }
    profile = 'first';
    now++;
    expect(await refresh()).toBe(true);
    expect(db.get(key)).toMatchObject({ generation: 1, identityHash, observation: { email: 'first@example.com', quota: { fetchedAt: now } } });
    expect(acc.list({ probe: false }).list[0]?.email).toBe('first@example.com');
    expect(acc.quotaSnapshots()).toMatchObject([{
      id: key.id, label: 'first@example.com', quota: { fetchedAt: now, wallets: [{ total: 3 }] },
    }]);
  });

  it('平台首次确认身份须排除同族重复，未知用户和失败不刷新旧余额时间', async () => {
    let now = Date.now();
    const { acc, store, changed, plat } = await setup({ now: () => now });
    const db = store.accountDb;
    const key = { family: 'dsh' as const, id: 'legacy01' };
    const dir = path.join(tmp, key.id);
    const account = { id: key.id, dir, label: '', createdAt: now };
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, DSH_CRED_FILE), renderAccountCredentials(TOKEN, 'dev', PLATFORM));
    db.write([
      { op: 'add', family: key.family, account },
      { op: 'add', family: key.family, account: { ...account, dir: path.join(tmp, 'other'), id: 'other01',
        identityHash: computeDshIdentityHash({ authMode: 'account', userId: 'user-1' })! } },
      { op: 'observe', key, generation: 1, value: { at: now, quota: { available: true, fetchedAt: now,
        wallets: [{ currency: 'CNY', total: 99, granted: null, toppedUp: null }] } } },
    ]);
    const old = db.get(key);
    const guard = acc.captureAccount(key.id);
    const refresh = () => acc.refreshSnapshot(key.id, 1, new AbortController().signal);
    changed.mockClear();
    now++;
    expect(await refresh()).toBe(false);
    plat.extra.push(() => Promise.reject(new Error('offline')));
    expect(await refresh()).toBe(false);
    plat.extra[0] = url => url.pathname.endsWith('/current') ? ok({ email: 'unknown@example.com' }) : undefined;
    expect(await refresh()).toBe(false);
    expect(db.get(key)).toEqual(old);
    expect(changed).not.toHaveBeenCalled();
    plat.extra[0] = url => url.pathname.endsWith('/current') ? ok({ id: 'user-2' }) : undefined;
    expect(await refresh()).toBe(true);
    expect(guard()).toBe(false);
    expect(db.get(key)).toMatchObject({ identityHash: computeDshIdentityHash({ authMode: 'account', userId: 'user-2' }),
      generation: 2, observation: { quota: { fetchedAt: now, value: { wallets: [{ total: 25 }] } } } });
  });

  it('探测：令牌失效（40003 / 401）显示未登录，凭据换了以后作废结论；网络失败不改登录态', async () => {
    const { acc, store, plat } = await setup();
    const l = acc.startLogin({ method: 'account' }) as ReturnType<typeof acc.getLogin>;
    await until(() => acc.getLogin(l.loginId).status === 'waiting');
    const init = plat.calls.find((c) => c.url.endsWith('/auth_init'))!.body;
    await fetch(`${init.redirect_uri}?code=c&state=${encodeURIComponent(init.state)}`, { redirect: 'manual' });
    await until(() => acc.getLogin(l.loginId).status === 'done');
    const id = store.state.dshAccounts.list[0]!.id;
    const dir = store.state.dshAccounts.list[0]!.dir;

    plat.tokenValid.v = false;
    expect(await acc.probeDir(dir)).toMatchObject({ kind: 'ok', loggedIn: false });
    await acc.triggerRefresh(id);
    expect(acc.loggedIn(id)).toBe(false);
    expect(acc.list().list[0]).toMatchObject({ loggedIn: false, quota: null });

    // 凭据文件变了（重新登录过）：旧结论作废
    fs.writeFileSync(path.join(dir, DSH_CRED_FILE), renderAccountCredentials(TOKEN, 'dev-2', PLATFORM) + '\n');
    expect(acc.loggedIn(id)).toBe(true);
    expect(acc.quotaSnapshots()).toEqual([]);

    plat.tokenValid.v = true;
    plat.extra.push(() => Promise.reject(new Error('offline')));
    expect(await acc.probeDir(dir)).toEqual({ kind: 'error' });
    plat.extra.length = 0;

    // API Key 401 → 未登录
    const k = await acc.startLogin({ method: 'apiKey', apiKey: API_KEY });
    const kd = store.state.dshAccounts.list.find((x) => x.id === k.accountId)!.dir;
    plat.keys.set(API_KEY, 'bad');
    expect(await acc.probeDir(kd)).toMatchObject({ kind: 'ok', loggedIn: false });
    acc.dispose();
  });

  it('切换、改名、执行中不能移除；移除和去重保留墓碑与凭据，不通知平台登出', async () => {
    const { acc, store, plat, setRunning } = await setup();
    const a1 = (await acc.startLogin({ method: 'apiKey', apiKey: API_KEY })).accountId!;
    plat.keys.set('sk-two', 'ok');
    const a2 = (await acc.startLogin({ method: 'apiKey', apiKey: 'sk-two' })).accountId!;
    expect(acc.activeId()).toBe(a1);
    await acc.switchTo(a2);
    expect(acc.activeId()).toBe(a2);
    await expect(acc.switchTo('zzzzzz')).rejects.toMatchObject({ status: 404 });
    acc.setLabel(a2, '  备用\n');
    expect(store.state.dshAccounts.list.find((x) => x.id === a2)!.label).toBe('备用');

    setRunning(1);
    await expect(acc.remove(a2)).rejects.toMatchObject({ status: 409 });
    setRunning(0);
    const dir2 = store.state.dshAccounts.list.find((x) => x.id === a2)!.dir;
    const credential = fs.readFileSync(path.join(dir2, DSH_CRED_FILE));
    await acc.remove(a2);
    expectRemoved(store, a2, dir2, credential);
    expect(acc.activeId()).toBe(a1);

    // 普通移除不撤销平台登录，凭据留给后续独立清理。
    const l = acc.startLogin({ method: 'account' }) as ReturnType<typeof acc.getLogin>;
    await until(() => acc.getLogin(l.loginId).status === 'waiting');
    const init = plat.calls.filter((c) => c.url.endsWith('/auth_init')).at(-1)!.body;
    await fetch(`${init.redirect_uri}?code=c&state=${encodeURIComponent(init.state)}`, { redirect: 'manual' });
    await until(() => acc.getLogin(l.loginId).status === 'done');
    const acctId = acc.getLogin(l.loginId).accountId!;
    const platformDir = store.state.dshAccounts.list.find(a => a.id === acctId)!.dir;
    const platformCredential = fs.readFileSync(path.join(platformDir, DSH_CRED_FILE));
    await acc.remove(acctId);
    expectRemoved(store, acctId, platformDir, platformCredential);
    expect(plat.calls.some(c => c.url.endsWith('/users/logout'))).toBe(false);

    // 同身份重复（旧版本留下的）：隐藏并可清理
    const src = store.state.dshAccounts.list[0]!;
    const dupDir = path.join(tmp, 'accs', 'dup0001');
    fs.mkdirSync(dupDir, { recursive: true });
    fs.copyFileSync(path.join(src.dir, DSH_CRED_FILE), path.join(dupDir, DSH_CRED_FILE));
    const original = fs.readFileSync(path.join(src.dir, DSH_CRED_FILE));
    store.accountDb.write([{ op: 'add', family: 'dsh', account: { ...src, id: 'dup0001', dir: dupDir, createdAt: Date.now() + 1000 } }]);
    expect(acc.list()).toMatchObject({ duplicates: 1 });
    expect(acc.list().list.map((x) => x.id)).toEqual([a1]);
    expect(await acc.dedupe()).toEqual({ removed: 1, skipped: 0 });
    expect(store.state.dshAccounts.list.map((x) => x.id)).toEqual([a1]);
    expectRemoved(store, 'dup0001', dupDir, original);
    expect(store.accountDb.get({ family: 'dsh', id: a1 })?.removedAt).toBeNull();
    expect(fs.readFileSync(path.join(src.dir, DSH_CRED_FILE)).equals(original)).toBe(true);
    expect(plat.calls.some(c => c.url.endsWith('/users/logout'))).toBe(false);
    acc.dispose();
  });

  it('state.json 清洗：丢掉不合法的账号条目和哈希', () => {
    const dir = path.join(tmp, 'accs', 'abcd1234');
    const state = sanitize({ dshAccounts: {
      list: [
        { id: 'abcd1234', label: 'x'.repeat(80), dir, createdAt: 5, identityHash: 'not-hex' },
        { id: 'abcd1234', label: 'dup', dir },
        { id: 'BAD!', dir },
        { id: 'eeee1111', dir: 'relative/dir' },
      ],
      active: 'abcd1234',
    } });
    expect(state.dshAccounts).toEqual({ list: [{ id: 'abcd1234', label: 'x'.repeat(40), dir, createdAt: 5 }], active: 'abcd1234' });
  });

  it('旧库迁移拒绝损坏的哈希，保留 state.json 原字节', async () => {
    const file = path.join(tmp, 'state.json');
    const account = { id: 'abcd1234', label: '', dir: path.join(tmp, 'accs', 'abcd1234'), createdAt: 5, identityHash: 'not-hex' };
    const bytes = Buffer.from(JSON.stringify({ dshAccounts: { list: [account], active: account.id } }, null, 2));
    fs.writeFileSync(file, bytes);
    await expect(openStore(file).load()).rejects.toThrow('账号库未成功加载');
    expect(fs.readFileSync(file)).toEqual(bytes);
  });

  it('旧库迁移保留合法哈希，也允许缺省', async () => {
    const file = path.join(tmp, 'state.json');
    const list = [
      { id: 'abcd1234', label: '', dir: path.join(tmp, 'accs', 'abcd1234'), createdAt: 5, identityHash: 'ab12'.repeat(16) },
      { id: 'eeee1111', label: '', dir: path.join(tmp, 'accs', 'eeee1111'), createdAt: 6 },
    ];
    const dshAccounts = { list, active: 'abcd1234' };
    fs.writeFileSync(file, JSON.stringify({ dshAccounts }));
    const store = openStore(file);
    await store.load();
    expect(store.accountDb.legacyFields().dshAccounts).toEqual(dshAccounts);
  });

  it('list({ probe: false }) 不触发探测；list({ refresh: true }) 强制重读；refreshAfterRun 3 分钟节流', async () => {
    let clock = 5_000_000;
    const { acc, plat } = await setup({ now: () => clock });
    const l = await acc.startLogin({ method: 'apiKey', apiKey: API_KEY, label: '主力' });
    const id = l.accountId!;

    // 首次 list 触发探测
    acc.list();
    await until(() => acc.list({ probe: false }).list[0]?.quota != null);
    const balCount = () => plat.calls.filter((c) => c.url.includes('/user/balance')).length;
    const afterFirst = balCount();

    // 缓存过期后 list({ probe: false }) 不触发探测
    clock += 120_000;
    acc.list({ probe: false });
    await new Promise((r) => setTimeout(r, 20));
    expect(balCount()).toBe(afterFirst);

    // 正常探测一次使缓存新鲜，1 秒后 list({ refresh: true }) 仍强制重读
    acc.list();
    await until(() => balCount() === afterFirst + 1);
    await new Promise((r) => setTimeout(r, 20));
    clock += 1_000;
    acc.list({ refresh: true });
    await until(() => balCount() === afterFirst + 2);
    await new Promise((r) => setTimeout(r, 20));

    // refreshAfterRun：首次立即重读，3 分钟内跳过，满 3 分钟后再次重读
    const beforeRun = balCount();
    acc.refreshAfterRun(id);
    await until(() => balCount() === beforeRun + 1);
    await new Promise((r) => setTimeout(r, 20));

    clock += 179_000;
    acc.refreshAfterRun(id);
    await new Promise((r) => setTimeout(r, 20));
    expect(balCount()).toBe(beforeRun + 1);

    clock += 1_000;
    acc.refreshAfterRun(id);
    await until(() => balCount() === beforeRun + 2);
    acc.dispose();
  });
});

// ───────────── HTTP ─────────────

describe('HTTP /api/dsh-accounts*', () => {
  it('列表、API Key 登录、OAuth 轮询与取消、切换、改名、移除；不返回密钥', async () => {
    const { acc, store } = await setup();
    const workspaces = new Workspaces(store);
    const dots = new DotState(store);
    const sessions = new Sessions(dots);
    const pins = new Pins(store);
    const trash = new Trash(store, dots, pins);
    const manager = new Manager({ dual: testDual(), dots, sessions, pins, subagents: { get: () => store.state.subagents, set: () => {} } });
    let port = 0;
    const handler = createHandler({
      port: () => port,
      version: '0.0.0',
      webDist: null,
      workspaces,
      sessions,
      manager,
      account: { get: async () => null },
      dshAccounts: acc,
      usage: { get: async () => null },
      store,
      previews: new Previews(),
      pins,
      trash,
      pricing: { table: () => ({ source: 'builtin', fetchedAt: 0, models: [] }) },
    } as any);
    const srv = http.createServer((req, res) => void handler(req, res));
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
    port = (srv.address() as AddressInfo).port;
    const base = `http://127.0.0.1:${port}`;
    const post = (p: string, body: unknown) =>
      fetch(`${base}${p}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    try {
      expect(await (await fetch(`${base}/api/dsh-accounts`)).json()).toEqual({ installed: true, list: [], login: null });
      const r1 = await post('/api/dsh-accounts/login', { method: 'apiKey', apiKey: API_KEY, label: 'K' });
      expect(r1.status).toBe(200);
      const login = (await r1.json()) as any;
      expect(login).toMatchObject({ status: 'done', method: 'apiKey' });
      expect(JSON.stringify(login)).not.toContain(API_KEY);
      const id = login.accountId;
      expect((await post('/api/dsh-accounts/login', { method: 'apiKey', apiKey: API_KEY })).status).toBe(409);
      expect((await post('/api/dsh-accounts/login', { method: 'nope' })).status).toBe(400);
      expect((await post('/api/dsh-accounts/login', { method: 'apiKey', apiKey: 'sk-unknown' })).status).toBe(400);

      const l1 = (await (await fetch(`${base}/api/dsh-accounts?refresh=1`)).json()) as any;
      expect(l1.list[0]).toMatchObject({ id, label: 'K', loggedIn: true, active: true, authMode: 'apiKey' });
      expect(JSON.stringify(l1)).not.toContain(API_KEY);

      const r2 = (await (await post('/api/dsh-accounts/login', { method: 'account' })).json()) as any;
      expect(r2.status).toBe('starting');
      await until(() => acc.getLogin(r2.loginId).status === 'waiting');
      const polled = (await (await fetch(`${base}/api/dsh-accounts/login/${r2.loginId}`)).json()) as any;
      expect(polled).toMatchObject({ status: 'waiting', url: `${PLATFORM}/dsh/authorize?authorize_id=az1` });
      expect((await post(`/api/dsh-accounts/login/${r2.loginId}/cancel`, {})).status).toBe(200);
      await until(() => acc.getLogin(r2.loginId).status === 'failed');

      expect((await post('/api/dsh-accounts/label', { id, label: 'X' })).status).toBe(200);
      expect((await post('/api/dsh-accounts/switch', { id })).status).toBe(200);
      expect((await post('/api/dsh-accounts/switch', { id: 'zzzzzz' })).status).toBe(404);
      expect((await fetch(`${base}/api/dsh-accounts/login/abcdef`)).status).toBe(404);
      expect((await post('/api/dsh-accounts/dedupe', {})).status).toBe(200);
      expect((await post('/api/dsh-accounts/remove', { id })).status).toBe(200);
      expect(((await (await fetch(`${base}/api/dsh-accounts`)).json()) as any).list).toEqual([]);
    } finally {
      await new Promise<void>((r) => srv.close(() => r()));
      pins.dispose();
      sessions.titles.close();
    }
  });
});

// ───────────── 组件：版本 / 升级 ─────────────

describe('DshCli', () => {
  it('semver 比较含预发布', () => {
    expect(isDshVersion('0.2.2-rc.5')).toBe(true);
    expect(isDshVersion('latest')).toBe(false);
    expect(compareDshVersion('0.2.2-rc.5', '0.2.2-rc.4')).toBe(1);
    expect(compareDshVersion('0.2.2-rc.10', '0.2.2-rc.9')).toBe(1);
    expect(compareDshVersion('0.2.2', '0.2.2-rc.9')).toBe(1);
    expect(compareDshVersion('0.2.2-rc', '0.2.2-rc.1')).toBe(-1);
    expect(compareDshVersion('0.2.2-alpha', '0.2.2-1')).toBe(1);
    expect(compareDshVersion('0.3.0-rc.1', '0.2.9')).toBe(1);
    expect(compareDshVersion('1.0.0+build', '1.0.0')).toBe(0);
  });

  const info = { binJs: 'C:\\npm\\node_modules\\@deepseek-ai\\dsh\\lib\\bin.js', rawPath: 'C:\\npm\\dsh.cmd', installKind: 'npm' as const };
  const mk = (over: Partial<ConstructorParameters<typeof DshCli>[0]> = {}) => {
    let ver = '0.2.2-rc.4';
    const retireAll = vi.fn();
    const onUpdated = vi.fn();
    const runCommand = vi.fn(async () => {
      ver = '0.2.2-rc.5';
      return { code: 0, stdout: 'added 1 package', stderr: '' };
    });
    const cli = new DshCli({
      resolveDsh: () => info,
      readVersion: () => ver,
      nodeError: () => null,
      env: () => ({ PATH: '' }),
      runCommand,
      findNpm: () => 'C:\\nodejs\\npm.cmd',
      fetch: (async () => new Response(JSON.stringify({ version: '0.2.2-rc.5' }), { status: 200, headers: { 'content-type': 'application/json' } })) as any,
      pool: { stats: () => ({ processes: 2, sessions: 3, busy: 1 }), runningCount: () => 1, retireAll, stopAll: () => ({ stopped: true, running: 0 }) },
      onUpdated,
      ...over,
    });
    return { cli, runCommand, retireAll, onUpdated };
  };

  it('状态、查最新版（预发布）、用 npm 绝对路径升级后回收空闲进程', async () => {
    const { cli, runCommand, retireAll, onUpdated } = mk();
    expect(await cli.status()).toMatchObject({ installed: true, custom: false, installKind: 'npm', version: '0.2.2-rc.4', updateAvailable: false, processes: 2, busy: 1, nodeError: null });
    expect(await cli.check()).toMatchObject({ latest: '0.2.2-rc.5', updateAvailable: true, checkError: null });
    await cli.update();
    await cli.waitForJob();
    const call = runCommand.mock.calls[0] as unknown as [string, string[]];
    expect(call[0]).toBe('C:\\nodejs\\npm.cmd');
    expect(call[1]).toEqual(['install', '-g', '@deepseek-ai/dsh@latest']);
    expect(retireAll).toHaveBeenCalled();
    expect(onUpdated).toHaveBeenCalled();
    expect(await cli.status()).toMatchObject({ version: '0.2.2-rc.5', updateAvailable: false, job: null });
    expect(cli.log().lines.at(-1)).toMatch(/0\.2\.2-rc\.5/);
    cli.dispose();
  });

  it('自定义程序不升级；找不到 npm 失败；node 太旧给提示；版本信息无效记 checkError', async () => {
    const custom = mk({ resolveDsh: () => ({ ...info, installKind: 'custom' }) });
    await expect(custom.cli.update()).rejects.toMatchObject({ status: 409 });
    const noNpm = mk({ findNpm: () => null });
    await noNpm.cli.update();
    await noNpm.cli.waitForJob();
    expect((await noNpm.cli.status()).job).toMatchObject({ state: 'failed', error: expect.stringMatching(/找不到 npm/) });
    const old = mk({ nodeError: () => 'DeepSeek Harness 需要 Node.js 24.9 以上，本机是 v22.1.0' });
    expect((await old.cli.status()).nodeError).toMatch(/24\.9/);
    const badVer = mk({ fetch: (async () => new Response(JSON.stringify({ version: 'latest' }), { status: 200 })) as any });
    expect((await badVer.cli.check()).checkError).toMatch(/无效/);
    const none = mk({ resolveDsh: () => null });
    expect(await none.cli.status()).toMatchObject({ installed: false, version: null });
  });
});
