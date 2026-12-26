// Kiro 账号后端单测：内置 kiro.rs 单实例服务（启停、端口冲突）、账号与服务里凭据/分组/Key 的映射（添加、重新登录、移除、回滚）、
// 旧格式账号迁移、模型映射、5 种登录方式、SSRF/脱敏校验、HTTP/1.0 路由。
// 全部使用临时目录和一个内存里的假 kiro.rs（Admin API + /v1/models），绝不读取本机真实 Kiro 登录、不联网。
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import type { ChildProcess } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createAccountPurge } from './accounts/account-purge.js';
import { OBSERVATION_TTL_MS } from './accounts/account-observation.js';
import { readApiConfig, writeApiConfig } from './accounts/api-config.js';
import { Accounts } from './accounts/index.js';
import { KirocliAccountSource } from './accounts/kirocli-env.js';
import { claudeEnv, setBeforeClaudeEnv } from './claude/bin.js';
import { createKiroAdapter } from './components/kiro.js';
import { ComponentUpdater } from './components/updater.js';
import { createHandler } from './http.js';
import { KiroEngine, KiroService, KIRO_ENGINE_MISSING, KIRO_SERVICE_STOPPED } from './kiro/index.js';
import { buildKiroModelMap, officialModelId } from './kiro/models.js';
import {
  KiroProxyManager,
  createServiceConfig,
  kiroChildEnv,
  kiroConfigPath,
  kiroCredsPath,
  readKiroServiceConfig,
  writeKiroServiceConfig,
} from './kiro/proxy.js';
import { buildKiroCredential, isValidRegion, kiroApiRegion, normalizeStartUrl, sanitizeKiroError } from './kiro/sanitize.js';
import { setActiveConfigDir } from './paths.js';
import { StateStore, Workspaces } from './workspaces.js';

let tmp: string;
let base: string;
let root: string;
let home: string;
const saved: Record<string, string | undefined> = {};
const stores: StateStore[] = [];

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

class FakeProc extends EventEmitter {
  stdout = new PassThrough();
  stderr = new PassThrough();
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  pid = undefined;
  killed = false;
  exit(code: number, signal: NodeJS.Signals | null = null) {
    if (this.exitCode !== null || this.signalCode !== null) return;
    this.exitCode = code;
    this.signalCode = signal;
    this.emit('close', code, signal);
  }
  kill() {
    this.killed = true;
    this.exit(0);
    return true;
  }
}

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-kiro-'));
  base = path.join(tmp, 'claude');
  root = path.join(tmp, 'accounts');
  home = path.join(tmp, 'cosyee');
  fs.mkdirSync(base, { recursive: true });
  fs.mkdirSync(root, { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  for (const k of ['CLAUDE_CONFIG_DIR', 'COSYEE_ACCOUNTS_DIR', 'COSYEE_HOME', 'COSYEE_KIRO_RS', 'KIRO_API_KEY']) {
    saved[k] = process.env[k];
  }
  process.env.CLAUDE_CONFIG_DIR = base;
  process.env.COSYEE_ACCOUNTS_DIR = root;
  process.env.COSYEE_HOME = home;
  delete process.env.COSYEE_KIRO_RS;
  setActiveConfigDir(null);
  setBeforeClaudeEnv(null);
});

afterEach(() => {
  for (const store of stores.splice(0)) store.closeAccounts();
  setBeforeClaudeEnv(null);
  setActiveConfigDir(null);
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); // 后台写入可能还在收尾（CI 偶发 ENOTEMPTY）
});

function createFakeBin(name = 'kiro-rs-fake'): string {
  const p = path.join(tmp, name + (process.platform === 'win32' ? '.exe' : ''));
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, 'fake-binary');
  return p;
}

/** 内置服务的数据目录（与 KiroService 默认值一致：<COSYEE_HOME>/kiro-rs/service） */
function serviceDir(): string {
  return path.join(home, 'kiro-rs', 'service');
}

interface FakeCred {
  id: number;
  body: Record<string, unknown>;
  groups: string[];
  /** kiro.rs 查过额度后才有的登录邮箱 */
  email?: string;
  /** kiro.rs 自动禁用（比如额度用完 QuotaExceeded） */
  disabled?: boolean;
  disabledReason?: string;
}
interface FakeKey {
  id: number;
  key: string;
  name: string;
  group: string;
}

/**
 * 内存里的假 kiro.rs：按 config.json 里的 adminApiKey 认 Admin API，模拟分组、凭据、客户端 Key、余额与 /v1/models。
 * 只认 127.0.0.1 的请求，其他地址交给 fallback。
 */
class FakeKiroServer {
  groups = new Set<string>();
  descriptions = new Map<string, string>();
  beforeModels?: (signal?: AbortSignal | null) => Promise<void>;
  beforeCredentialDelete?: () => Promise<void>;
  /** 仅变更本次列表响应，不改服务中实际绑定。 */
  credentialList?: (rows: Record<string, unknown>[]) => number | void;
  /** 合成扩展响应；不假设已部署版本会在重复错误中提供 ID。 */
  identifyDuplicate = false;
  creds = new Map<number, FakeCred>();
  keys = new Map<number, FakeKey>();
  calls: string[] = [];
  nextCred = 1;
  nextKey = 1;
  /** 返回 true 时该凭据的余额查询失败（502） */
  balanceFail: (c: FakeCred) => boolean = () => false;
  /** 返回字符串时添加该凭据失败（400，消息为该字符串） */
  addFail: (body: Record<string, unknown>) => string | null = () => null;
  /** 为 true 时创建客户端 Key 失败（500） */
  keyFail = false;
  /** 新凭据的登录邮箱（模拟 kiro.rs 验证额度后读到的邮箱） */
  emailOf: (body: Record<string, unknown>) => string | undefined = () => undefined;
  /** 让 /v1/models 返回错误状态 */
  modelsStatus = 200;
  models = ['claude-sonnet-4-5', 'claude-sonnet-4-5-thinking', 'claude-opus-4-5', 'claude-haiku-4-5'];
  balance = { subscriptionTitle: 'KIRO PRO', currentUsage: 12.5, usageLimit: 500, nextResetAt: 1700000000.5 };

  private adminKey(): string | null {
    return readKiroServiceConfig(serviceDir())?.adminApiKey ?? null;
  }

  private json(status: number, body: unknown): Response {
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  }

  private err(status: number, message: string): Response {
    return this.json(status, { error: { type: 'error', message } });
  }

  callsOf(prefix: string): string[] {
    return this.calls.filter((c) => c.startsWith(prefix));
  }

  fetch: typeof globalThis.fetch = async (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
    if (url.hostname !== '127.0.0.1') throw new Error(`Unexpected fetch: ${url.toString()}`);
    const method = (init?.method ?? 'GET').toUpperCase();
    const key = new Headers(init?.headers).get('x-api-key');
    const body: Record<string, unknown> = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};

    if (url.pathname === '/v1/models') {
      const k = [...this.keys.values()].find((x) => x.key === key);
      if (!k) return this.err(401, 'invalid key');
      const has = [...this.creds.values()].some((c) => c.groups.includes(k.group));
      if (!has) return this.err(401, 'no credentials in group');
      this.calls.push(`${method} /v1/models`);
      await this.beforeModels?.(init?.signal);
      if (this.modelsStatus !== 200) return this.err(this.modelsStatus, 'models failed');
      return this.json(200, { data: this.models.map((id) => ({ id })) });
    }

    const pfx = '/api/admin';
    if (!url.pathname.startsWith(pfx)) return this.err(404, 'not found');
    if (!key || key !== this.adminKey()) return this.err(401, 'unauthorized');
    const p = url.pathname.slice(pfx.length);
    this.calls.push(`${method} ${p}`);
    let m: RegExpExecArray | null;

    if (method === 'GET' && p === '/credentials') {
      const list = [...this.creds.values()].map((c) => ({
        id: c.id, groups: [...c.groups], email: c.email ?? null, disabled: c.disabled ?? false, disabledReason: c.disabledReason ?? null,
      }));
      const failure = this.credentialList?.(list);
      if (failure) return this.err(failure, 'synthetic private response');
      return this.json(200, { total: list.length, available: list.length, currentId: list[0]?.id ?? 0, credentials: list });
    }
    if (method === 'POST' && p === '/credentials') {
      const fail = this.addFail(body);
      if (fail) return this.err(400, fail);
      const dup = [...this.creds.values()].find(
        (c) =>
          (typeof body.refreshToken === 'string' && c.body.refreshToken === body.refreshToken) ||
          (typeof body.kiroApiKey === 'string' && c.body.kiroApiKey === body.kiroApiKey),
      );
      if (dup) return this.identifyDuplicate
        ? this.json(400, { credentialId: dup.id, error: { type: 'error', message: '凭据已存在' } })
        : this.err(400, '凭据已存在');
      const id = this.nextCred++;
      const { groups, ...rest } = body;
      const email = this.emailOf(rest);
      this.creds.set(id, { id, body: rest, groups: Array.isArray(groups) ? (groups as string[]) : [], ...(email ? { email } : {}) });
      return this.json(200, { success: true, message: 'ok', credentialId: id });
    }
    if (method === 'DELETE' && (m = /^\/credentials\/(\d+)$/.exec(p))) {
      const id = Number(m[1]);
      await this.beforeCredentialDelete?.();
      if (!this.creds.delete(id)) return this.err(404, '凭据不存在');
      return this.json(200, { success: true, message: 'deleted' });
    }
    if (method === 'GET' && (m = /^\/credentials\/(\d+)\/balance$/.exec(p))) {
      const c = this.creds.get(Number(m[1]));
      if (!c) return this.err(404, '凭据不存在');
      if (this.balanceFail(c)) return this.err(502, 'upstream rejected ksk_leaked_secret_xyz');
      const b = this.balance;
      return this.json(200, { id: c.id, ...b, remaining: b.usageLimit - b.currentUsage, usagePercentage: 2.5 });
    }
    if (method === 'GET' && p === '/groups') {
      const groups = [...this.groups].map(name => ({ name, description: this.descriptions.get(name),
        credentialCount: [...this.creds.values()].filter(c => c.groups.includes(name)).length,
        clientKeyCount: [...this.keys.values()].filter(k => k.group === name).length }));
      return this.json(200, { total: groups.length, groups });
    }
    if (method === 'GET' && p === '/client-keys') {
      const keys = [{ id: 0, isSystem: true }, { id: 9000, name: 'cosyee tailnet' },
        ...[...this.keys.values()].map(({ id, name, group }) => ({ id, name, group }))];
      return this.json(200, { total: keys.length, keys });
    }
    if (method === 'POST' && p === '/groups') {
      const name = String(body.name ?? '');
      if (this.groups.has(name)) return this.err(409, '分组已存在');
      this.groups.add(name);
      this.descriptions.set(name, String(body.description));
      return this.json(200, { success: true, message: 'ok' });
    }
    if (method === 'DELETE' && (m = /^\/groups\/([^/]+)$/.exec(p))) {
      const name = decodeURIComponent(m[1]!);
      if (url.search || [...this.keys.values()].some(k => k.group === name)
        || [...this.creds.values()].some(c => c.groups.includes(name))) return this.err(409, '禁止强删或删除非空分组');
      if (!this.groups.delete(name)) return this.err(404, '分组不存在');
      this.descriptions.delete(name);
      return this.json(200, { success: true, message: 'ok' });
    }
    if (method === 'POST' && p === '/client-keys') {
      if (this.keyFail) return this.err(500, 'key store broken');
      const group = String(body.group ?? '');
      if (!this.groups.has(group)) return this.err(400, '分组不存在');
      const id = this.nextKey++;
      const k: FakeKey = { id, key: `sk-fake-${id}-${'x'.repeat(24)}`, name: String(body.name ?? ''), group };
      this.keys.set(id, k);
      return this.json(200, { id, key: k.key, name: k.name, createdAt: '2026-01-01T00:00:00Z' });
    }
    if (method === 'DELETE' && (m = /^\/client-keys\/(\d+)$/.exec(p))) {
      if (!this.keys.delete(Number(m[1]))) return this.err(404, 'Key 不存在');
      return this.json(200, { success: true, message: 'ok' });
    }
    return this.err(404, `unhandled ${method} ${p}`);
  };
}

/** 构造一套完全隔离的测试环境（Accounts、KiroService、可控运行会话数、假 kiro.rs） */
function makeHarness(opts: {
  binPath?: string | null;
  /** 非 127.0.0.1 的请求（OIDC 等）走这里 */
  fetch?: typeof globalThis.fetch;
  runningMap?: Map<string, number>;
  loginTimeoutMs?: number;
  withoutGeneration?: boolean;
  hostBlocked?: (id: string) => string | undefined;
  now?: () => number;
  ideTokenFile?: string;
  cliDbFile?: string;
  server?: FakeKiroServer;
  spawnOverride?: (bin: string, args: string[], env: NodeJS.ProcessEnv) => FakeProc;
} = {}) {
  const store = new StateStore(path.join(home, 'state.json'));
  stores.push(store);
  const runningMap = opts.runningMap ?? new Map<string, number>();
  const spawned: Array<{ bin: string; args: string[]; env: NodeJS.ProcessEnv; proc: FakeProc }> = [];
  const fakeBin = opts.binPath === undefined ? createFakeBin() : opts.binPath;
  const server = opts.server ?? new FakeKiroServer();
  const logs: string[] = [];
  const modelsChanged: string[] = [];
  const changes: Array<{ reset?: string; notify?: 'reload' | 'refresh' }> = [];

  const ideFile = opts.ideTokenFile ?? path.join(tmp, 'nonexistent-ide-token.json');
  const cliFile = opts.cliDbFile ?? path.join(tmp, 'nonexistent-cli.sqlite3');

  const runtimeChanged = vi.fn<(targets?: ReadonlyArray<{ id: string; generation: number }>) => void>();
  let kiroRef: KiroService | null = null;
  const accounts = new Accounts({
    store,
    running: (id) => (id ? (runningMap.get(id) ?? 0) : [...runningMap.values()].reduce((a, b) => a + b, 0)),
    processes: () => 0,
    stop: async () => {},
    kiroState: (id, dir) => kiroRef?.accountState(id, dir) ?? { proxy: 'stopped', error: null, credential: 'unknown' },
    noteKiroConfig: (id, dir, generation, legacy) => kiroRef?.noteAccountConfig(id, dir, generation, legacy),
    kiroLoggingIn: id => !!kiroRef?.isLoggingIn(id),
    removeKiroAccount: (id, dir) => kiroRef?.removeAccount(id, dir) ?? Promise.resolve(),
    onChanged: (e) => changes.push(e),
  });

  const loginFetch: typeof globalThis.fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url.startsWith('http://127.0.0.1:')) return server.fetch(input, init);
    if (opts.fetch) return opts.fetch(input, init);
    throw new Error(`Unexpected fetch: ${url}`);
  };

  let nextPort = 29100;
  const kiro = new KiroService({
    accounts: {
      accountDb: store.accountDb, loginCommitted: vi.fn(),
      listKiroAccounts: () => accounts.listKiroAccounts(),
      allocateNewDir: () => accounts.allocateKiroDir(),
      existingKiroDir: (id) => accounts.existingKiroDir(id),
      hostBlocked: opts.hostBlocked,
      running: (id) => runningMap.get(id) ?? 0,
      stopAccountProcesses: (id) => accounts.stopAccountProcesses(id),
      generation: opts.withoutGeneration ? undefined : id => {
        const row = store.accountDb.get({ family: 'claude', id });
        return row?.api?.kind === 'kiro' && row.removedAt === null && !row.disabled ? row.generation : undefined;
      },
      commitNew: (id, dir, label, models) => accounts.commitNewKiro(id, dir, label, models),
      commitRelogin: (id, label, models, generation) => accounts.commitReloginKiro(id, label, models, generation),
      applyAutoModelMap: (id, models, generation) => {
        if (generation === undefined) return false;
        const before = store.accountDb.revision;
        accounts.kiroModelsChanged(id, models, generation);
        return store.accountDb.revision !== before;
      },
      discardDir: (dir) => accounts.discardKiroDir(dir),
      kiroEmailTaken: (email, except) => accounts.kiroEmailTaken(email, except),
      modelsChanged: (id) => modelsChanged.push(id),
      infoChanged: (id, generation) => accounts.kiroInfoChanged(id, generation),
      runtimeChanged,
    },
    engine: {
      env: () => ({ ...process.env, ...(fakeBin ? { COSYEE_KIRO_RS: fakeBin } : {}) }),
      // 引擎的自动检查永远连不上网，绝不联网
      fetch: async () => {
        throw new Error('offline');
      },
    },
    proxy: {
      now: opts.now,
      fetch: server.fetch,
      pickFreePort: async () => nextPort++,
      isPortFree: async () => true,
      readyPollMs: 5,
      readyTimeoutMs: 500,
      spawnProxy: (bin, args, env) => {
        const proc = opts.spawnOverride ? opts.spawnOverride(bin, args, env) : new FakeProc();
        spawned.push({ bin, args, env, proc });
        return proc as unknown as ChildProcess;
      },
    },
    admin: { fetch: server.fetch, log: (m) => logs.push(m) },
    login: {
      fetch: loginFetch,
      loginTimeoutMs: opts.loginTimeoutMs,
      kiroIdeTokenPath: () => ideFile,
      kiroCliDbPath: () => cliFile,
      pollDelayMs: () => 5,
      callbackPorts: [0],
    },
  });
  accounts.registerModelMapSource({
    id: 'kiro',
    label: 'kiro.rs',
    autoUpdates: true,
    match: (c) => !!c.kiro,
    list: async (id, signal) => (await kiro.modelList(id, signal)).models,
    restore: async (id) => {
      await kiro.refreshModels(id);
    },
  });
  kiroRef = kiro;
  return { store, accounts, kiro, spawned, runningMap, server, logs, modelsChanged, changes, runtimeChanged };
}

type Harness = ReturnType<typeof makeHarness>;

function storedApi(h: Harness, id: string) {
  return h.store.accountDb.get({ family: 'claude', id })!.api!;
}

/** 用 apiKey 方式登录一个新账号并等完成，返回账号 id 与目录 */
async function loginApiKey(h: Harness, apiKey: string, label?: string): Promise<{ id: string; dir: string }> {
  const job = h.kiro.startLogin({ method: 'apiKey', apiKey, ...(label ? { label } : {}) });
  await h.kiro.login.waitForLogin();
  const st = h.kiro.getLogin(job.loginId);
  if (st.status !== 'done') throw new Error(`login failed: ${st.error}`);
  const id = st.accountId!;
  return { id, dir: h.accounts.dirFor(id)! };
}

/** 造一个旧格式账号（每账号一个进程时代）：cosyee-api.json 里是 {method, port}，凭据在 <dir>/kiro/credentials.json */
function makeLegacyAccount(h: Harness, id: string, cred: Record<string, unknown> | null, method: 'builderId' | 'apiKey' = 'builderId'): string {
  const dir = path.join(root, id);
  fs.mkdirSync(path.join(dir, 'kiro'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'cosyee-api.json'),
    JSON.stringify({ baseUrl: 'http://127.0.0.1:19999', apiKey: 'legacy-proxy-key', authType: 'apiKey', kiro: { method, port: 19999 } }),
  );
  if (cred) fs.writeFileSync(path.join(dir, 'kiro', 'credentials.json'), JSON.stringify([cred]));
  h.accounts.commitNewKiro(id, dir, `旧 ${id}`);
  return dir;
}

describe('sanitize & validation', () => {
  it('region 与 startUrl 严格校验防 SSRF', () => {
    expect(isValidRegion('us-east-1')).toBe(true);
    expect(isValidRegion('ap-southeast-1')).toBe(true);
    expect(isValidRegion('us-gov-west-1')).toBe(true);
    expect(isValidRegion('us-east-1.evil.com')).toBe(false);
    expect(isValidRegion('us-east-1/foo')).toBe(false);
    expect(isValidRegion('')).toBe(false);

    expect(normalizeStartUrl('https://myorg.awsapps.com/start')).toBe('https://myorg.awsapps.com/start');
    expect(normalizeStartUrl('https://abc.app.aws/start')).toBe('https://abc.app.aws/start');
    expect(normalizeStartUrl('http://myorg.awsapps.com/start')).toBeNull();
    expect(normalizeStartUrl('https://evil.com/awsapps.com')).toBeNull();
    expect(normalizeStartUrl('https://user:pass@myorg.awsapps.com/start')).toBeNull();
    expect(normalizeStartUrl('https://myorg.awsapps.com:8443/start')).toBeNull();
    expect(normalizeStartUrl('https://awsapps.com/start')).toBeNull();
  });

  it('API 区域：profileArn 优先，登录区域没有端点时回退 us-east-1', () => {
    expect(kiroApiRegion('us-east-1', null)).toBe('us-east-1');
    expect(kiroApiRegion('eu-central-1', null)).toBe('eu-central-1');
    expect(kiroApiRegion('ap-southeast-1', null)).toBe('us-east-1');
    expect(kiroApiRegion('us-gov-west-1', null)).toBe('us-gov-west-1');
    expect(kiroApiRegion('us-east-1', 'arn:aws:codewhisperer:eu-central-1:1:profile/X')).toBe('eu-central-1');
    expect(kiroApiRegion('us-east-1', 'arn:aws:x:evil.com/:1:y')).toBe('us-east-1');
  });

  it('错误脱敏不泄露 ksk_ / Bearer / token 字段', () => {
    const s = sanitizeKiroError('failed: ksk_supersecret123 Bearer abcdef123456 refreshToken=rt_secret_999');
    expect(s).not.toContain('supersecret123');
    expect(s).not.toContain('abcdef123456');
    expect(s).not.toContain('rt_secret_999');
  });

  it('buildKiroCredential 只有 accessToken 与未来 expiresAt 同时存在才一起写入', () => {
    const now = Date.parse('2026-11-24T12:00:00Z');
    // 有未来 expiresAt 但缺 accessToken → 都不写
    const c1 = buildKiroCredential({ authMethod: 'social', refreshToken: 'r1', expiresAt: '2026-11-24T13:00:00Z' }, now);
    expect(c1.accessToken).toBeUndefined();
    expect(c1.expiresAt).toBeUndefined();
    // 已过期 → 都不写
    const c2 = buildKiroCredential({ authMethod: 'social', refreshToken: 'r1', accessToken: 'a1', expiresAt: '2026-11-24T11:00:00Z' }, now);
    expect(c2.accessToken).toBeUndefined();
    expect(c2.expiresAt).toBeUndefined();
    // 两者都有且未过期 → 一起写
    const c3 = buildKiroCredential({ authMethod: 'social', refreshToken: 'r1', accessToken: 'a1', expiresAt: '2026-11-24T13:00:00Z' }, now);
    expect(c3.accessToken).toBe('a1');
    expect(c3.expiresAt).toBe('2026-11-24T13:00:00.000Z');
  });
});

describe('buildKiroModelMap（模型映射）', () => {
  it('每个系列取版本最高的做别名，其余进 extra，-thinking 丢掉', () => {
    const map = buildKiroModelMap([
      'claude-sonnet-4-5',
      'claude-sonnet-4-5-thinking',
      'claude-sonnet-4',
      'claude-opus-4-5',
      'claude-opus-4-1',
      'claude-haiku-4-5',
      'auto',
    ]);
    expect(map).toEqual({
      alias: { opus: { id: 'claude-opus-4-5' }, sonnet: { id: 'claude-sonnet-4-5' }, haiku: { id: 'claude-haiku-4-5' } },
      extra: [{ id: 'claude-sonnet-4' }, { id: 'claude-opus-4-1' }, { id: 'auto' }],
    });
    expect(JSON.stringify(map)).not.toContain('thinking');
  });

  it('Kiro 的点号版本号（claude-sonnet-5.5）也能比出最高版本，并换成官方 id（CLI 与价格表只认短横线）', () => {
    const map = buildKiroModelMap([
      'auto', 'claude-haiku-4.5', 'claude-haiku-5.5', 'claude-opus-4.8', 'claude-opus-5', 'claude-opus-5.5',
      'claude-sonnet-4.6', 'claude-sonnet-5', 'claude-sonnet-5.5', 'glm-5', 'claude-opus-5-5',
    ]);
    expect(map?.alias).toEqual({
      opus: { id: 'claude-opus-5-5' }, sonnet: { id: 'claude-sonnet-5-5' }, haiku: { id: 'claude-haiku-5-5' },
    });
    const extra = map?.extra?.map((m) => m.id) ?? [];
    expect(extra).toContain('claude-opus-5');
    expect(extra).toContain('claude-opus-4-8');
    expect(extra).toContain('glm-5');
    expect(JSON.stringify(map)).not.toMatch(/claude-[a-z]+-\d+\.\d/);
  });

  it('officialModelId 只改 Claude 模型的点号，其它 id 原样', () => {
    expect(officialModelId('claude-opus-5.5')).toBe('claude-opus-5-5');
    expect(officialModelId('claude-sonnet-4.6-20250929')).toBe('claude-sonnet-4-6-20250929');
    expect(officialModelId('claude-opus-5-5')).toBe('claude-opus-5-5');
    expect(officialModelId('glm-4.6')).toBe('glm-4.6');
    expect(officialModelId('claude-opus-5.5-thinking')).toBe('claude-opus-5.5-thinking');
  });

  it('只有 fable 5-1 时只配 fable；版本按数字比较而不是字符串（4-10 > 4-9）', () => {
    expect(buildKiroModelMap(['claude-fable-5-1'])).toEqual({ alias: { fable: { id: 'claude-fable-5-1' } } });
    const m = buildKiroModelMap(['claude-sonnet-4-9', 'claude-sonnet-4-10']);
    expect(m?.alias?.sonnet?.id).toBe('claude-sonnet-4-10');
  });

  it('同版本带日期后缀的取日期最新的；没有可用模型返回 null', () => {
    const m = buildKiroModelMap(['claude-sonnet-4-5-20250101', 'claude-sonnet-4-5-20250929']);
    expect(m?.alias?.sonnet?.id).toBe('claude-sonnet-4-5-20250929');
    expect(buildKiroModelMap([])).toBeNull();
    expect(buildKiroModelMap(['claude-opus-4-5-thinking'])).toBeNull();
  });
});

describe('api-config 与 kiroChildEnv', () => {
  it('新格式 {method, credentialId, keyId} 往返，旧格式 {method, port} 仍可识别并原样写回', () => {
    const dir = path.join(root, 'acc-k1');
    writeApiConfig(dir, {
      baseUrl: 'http://127.0.0.1:19999',
      apiKey: 'proxy-key-123456',
      authType: 'apiKey',
      kiro: { method: 'builderId', credentialId: 3, keyId: 7 },
    });
    expect(readApiConfig(dir)?.kiro).toEqual({ method: 'builderId', credentialId: 3, keyId: 7 });
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'cosyee-api.json'), 'utf8')).kiro).toEqual({
      method: 'builderId',
      credentialId: 3,
      keyId: 7,
    });

    const old = path.join(root, 'acc-old');
    fs.mkdirSync(old, { recursive: true });
    fs.writeFileSync(
      path.join(old, 'cosyee-api.json'),
      JSON.stringify({ baseUrl: 'http://127.0.0.1:1', apiKey: 'k-123456', authType: 'apiKey', kiro: { method: 'apiKey', port: 18080 } }),
    );
    expect(readApiConfig(old)?.kiro).toEqual({ method: 'apiKey', legacyPort: 18080 });
    writeApiConfig(old, readApiConfig(old)!);
    expect(JSON.parse(fs.readFileSync(path.join(old, 'cosyee-api.json'), 'utf8')).kiro).toEqual({ method: 'apiKey', port: 18080 });
  });

  it('kiroChildEnv 删除 KIRO_API_KEY', () => {
    const env = kiroChildEnv({ PATH: 'x', KIRO_API_KEY: 'ksk_must_not_leak', kiro_api_key: 'ksk_2' });
    expect(env.KIRO_API_KEY).toBeUndefined();
    expect(env.kiro_api_key).toBeUndefined();
    expect(env.PATH).toBe('x');
  });
});

describe('KiroProxyManager（单实例服务）', () => {
  function makeProxy(opts: { bin?: () => string | null; enabled?: () => boolean; server?: FakeKiroServer; accounts?: () => Array<{ id: string; dir: string; label: string }> } = {}) {
    const server = opts.server ?? new FakeKiroServer();
    const procs: FakeProc[] = [];
    const bins: string[] = [];
    const args: string[][] = [];
    const envs: NodeJS.ProcessEnv[] = [];
    const defaultBin = createFakeBin();
    const proxy = new KiroProxyManager({
      engine: { binaryPath: opts.bin ?? (() => defaultBin), isEnabled: opts.enabled ?? (() => true) },
      dataDir: serviceDir,
      listKiroAccounts: opts.accounts ?? (() => []),
      fetch: server.fetch,
      isPortFree: async () => true,
      pickFreePort: async () => 31000,
      readyPollMs: 5,
      readyTimeoutMs: 500,
      spawnProxy: (bin, a, env) => {
        const p = new FakeProc();
        procs.push(p);
        bins.push(bin);
        args.push(a);
        envs.push(env);
        return p as unknown as ChildProcess;
      },
    });
    return { proxy, server, procs, bins, args, envs };
  }

  it('start 创建 config.json（0600、两个不同的随机密钥）与空 credentials.json，只起一个进程，并发 / 重复调用幂等', async () => {
    const { proxy, procs, args, envs } = makeProxy();
    process.env.KIRO_API_KEY = 'ksk_must_not_leak';
    await Promise.all([proxy.start(), proxy.start()]);
    await proxy.start();
    expect(procs.length).toBe(1);

    const cfg = readKiroServiceConfig(serviceDir())!;
    expect(cfg.apiKey).not.toBe(cfg.adminApiKey);
    expect(args[0]).toEqual(['--config', kiroConfigPath(serviceDir()), '--credentials', kiroCredsPath(serviceDir())]);
    expect(JSON.parse(fs.readFileSync(kiroCredsPath(serviceDir()), 'utf8'))).toEqual([]);
    expect(JSON.parse(fs.readFileSync(kiroConfigPath(serviceDir()), 'utf8')).updateAutoApply).toBe(false);
    if (process.platform !== 'win32') {
      expect(fs.statSync(kiroConfigPath(serviceDir())).mode & 0o777).toBe(0o600);
    }
    expect(envs[0]!.KIRO_API_KEY).toBeUndefined();

    expect(proxy.serviceState()).toEqual({ proxy: 'ready', error: null });
    expect(proxy.baseUrl()).toBe(`http://127.0.0.1:${cfg.port}`);
    await proxy.stop();
  });

  it('状态订阅只发布边沿，崩溃仍自动重启，旧进程和退订不再通知', async () => {
    const { proxy, procs } = makeProxy();
    const states: string[] = [];
    const off = proxy.subscribeState(() => states.push(proxy.serviceState().proxy));
    try {
      await proxy.start();
      await proxy.start();
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      procs[0]!.exit(1);
      expect(states).toEqual(['starting', 'ready', 'failed']);
      await vi.advanceTimersByTimeAsync(1000);
      expect(procs).toHaveLength(2);
      await proxy.start();
      procs[0]!.emit('close', 1, null);
      expect(states).toEqual(['starting', 'ready', 'failed', 'starting', 'ready']);
      proxy.killSync();
      await proxy.stop();
      expect(states.slice(5)).toEqual(['stopped']);
      off();
      await proxy.start();
      expect(states).toHaveLength(6);
    } finally {
      off();
      vi.useRealTimers();
      await proxy.stop();
    }
  });

  it('stop 后状态为 stopped、进程被杀；kick 在后台重新启动', async () => {
    const { proxy, procs } = makeProxy();
    await proxy.start();
    await proxy.stop();
    expect(procs[0]!.killed).toBe(true);
    expect(proxy.serviceState().proxy).toBe('stopped');
    proxy.kick();
    await proxy.start();
    expect(procs.length).toBe(2);
    proxy.killSync();
    expect(proxy.isRunning()).toBe(false);
  });

  it('enabled=false 与没有引擎时 start / kick / claudeEnv 绝不启进程并给出明确错误', async () => {
    const off = makeProxy({ enabled: () => false });
    expect(() => off.proxy.kick()).toThrow(KIRO_SERVICE_STOPPED);
    await expect(off.proxy.start()).rejects.toThrow(KIRO_SERVICE_STOPPED);
    expect(off.procs.length).toBe(0);

    const none = makeProxy({ bin: () => null });
    expect(() => none.proxy.kick()).toThrow(KIRO_ENGINE_MISSING);
    await expect(none.proxy.start()).rejects.toThrow(KIRO_ENGINE_MISSING);
    expect(none.procs.length).toBe(0);

    const dir = path.join(root, 'acc-off');
    writeApiConfig(dir, { baseUrl: 'http://127.0.0.1:1', apiKey: 'k-123456', authType: 'apiKey', kiro: { method: 'apiKey', credentialId: 1, keyId: 1 } });
    setBeforeClaudeEnv(() => off.proxy.kick());
    expect(() => claudeEnv(dir)).toThrow(KIRO_SERVICE_STOPPED);
  });

  it('配置里的端口被真实占用时 start 换端口：写 config.json 并改写全部账号的 baseUrl，旧格式账号不动', async () => {
    const blocker = net.createServer();
    await new Promise<void>((r) => blocker.listen(0, '127.0.0.1', () => r()));
    const occupied = (blocker.address() as AddressInfo).port;
    try {
      const server = new FakeKiroServer();
      const bin = createFakeBin();
      const dirA = path.join(root, 'acc-a');
      const dirB = path.join(root, 'acc-b');
      const dirLegacy = path.join(root, 'acc-legacy');
      for (const [d, id] of [[dirA, 1], [dirB, 2]] as const) {
        writeApiConfig(d, {
          baseUrl: `http://127.0.0.1:${occupied}`,
          apiKey: `client-key-${id}`,
          authType: 'apiKey',
          kiro: { method: 'apiKey', credentialId: id, keyId: id },
        });
      }
      fs.mkdirSync(dirLegacy, { recursive: true });
      fs.writeFileSync(
        path.join(dirLegacy, 'cosyee-api.json'),
        JSON.stringify({ baseUrl: 'http://127.0.0.1:19999', apiKey: 'legacy-k', authType: 'apiKey', kiro: { method: 'apiKey', port: 19999 } }),
      );
      const cfg0 = createServiceConfig(occupied);
      writeKiroServiceConfig(serviceDir(), cfg0);

      const procs: FakeProc[] = [];
      const proxy = new KiroProxyManager({
        // 不替换 isPortFree：走真实的端口检测
        engine: { binaryPath: () => bin, isEnabled: () => true },
        dataDir: serviceDir,
        fetch: server.fetch,
        readyPollMs: 5,
        readyTimeoutMs: 500,
        listKiroAccounts: () => [
          { id: 'a', dir: dirA, label: 'A' },
          { id: 'b', dir: dirB, label: 'B' },
          { id: 'l', dir: dirLegacy, label: 'L' },
        ],
        spawnProxy: () => {
          const p = new FakeProc();
          procs.push(p);
          return p as unknown as ChildProcess;
        },
      });
      await proxy.start();
      setBeforeClaudeEnv(() => proxy.kick());

      const env = claudeEnv(dirA);
      expect(procs.length).toBe(1);
      const cfg = readKiroServiceConfig(serviceDir())!;
      expect(cfg.port).not.toBe(occupied);
      expect(cfg.apiKey).toBe(cfg0.apiKey);
      expect(env.ANTHROPIC_BASE_URL).toBe(`http://127.0.0.1:${cfg.port}`);
      expect(env.ANTHROPIC_API_KEY).toBe('client-key-1');
      expect(readApiConfig(dirB)!.baseUrl).toBe(`http://127.0.0.1:${cfg.port}`);
      // 旧格式账号还没迁移，不改它
      expect(readApiConfig(dirLegacy)!.baseUrl).toBe('http://127.0.0.1:19999');
      await proxy.stop();
    } finally {
      await new Promise<void>((r) => blocker.close(() => r()));
    }
  });

  it('进程启动后报端口被占用时，ready 用异步分配的新端口重试一次', async () => {
    const server = new FakeKiroServer();
    const procs: FakeProc[] = [];
    const bin = createFakeBin();
    const proxy = new KiroProxyManager({
      engine: { binaryPath: () => bin, isEnabled: () => true },
      dataDir: serviceDir,
      listKiroAccounts: () => [],
      // 第一个进程起不来（端口被别人占了），探测连不上；第二个进程起来后才有响应
      fetch: async (input, init) => {
        if (procs.length < 2) throw new Error('connect ECONNREFUSED');
        return server.fetch(input, init);
      },
      isPortFree: async () => true,
      pickFreePort: async () => 31234,
      readyPollMs: 5,
      readyTimeoutMs: 500,
      spawnProxy: () => {
        const p = new FakeProc();
        procs.push(p);
        if (procs.length === 1) {
          // 第一次启动：立刻报端口占用并退出
          setTimeout(() => {
            p.stderr.write('Error: Address already in use (os error 48)');
            setTimeout(() => p.exit(1), 2);
          }, 1);
        }
        return p as unknown as ChildProcess;
      },
    });
    await proxy.start();
    expect(procs.length).toBe(2);
    expect(readKiroServiceConfig(serviceDir())!.port).toBe(31234);
    expect(proxy.serviceState().proxy).toBe('ready');
    await proxy.stop();
  });

  it('Admin 传输异常只返回固定 502，不重试或改写正常的 HTTP 401 响应', async () => {
    const server = new FakeKiroServer();
    const transport = vi.spyOn(server, 'fetch');
    const { proxy } = makeProxy({ server });
    try {
      await proxy.start();
      const failure = new Error('synthetic-transport /fake/private/file http://fixture.invalid/ synthetic-response');
      failure.stack = 'synthetic-stack';
      transport.mockClear().mockRejectedValueOnce(failure);
      await expect(proxy.request('GET', '/groups')).rejects.toMatchObject({ status: 502, message: '请求 kiro.rs 服务失败' });
      expect(transport).toHaveBeenCalledOnce();
      const json = { error: { message: 'unauthorized' } };
      transport.mockResolvedValueOnce(new Response(JSON.stringify(json), { status: 401 }));
      expect(await proxy.request('GET', '/groups')).toEqual({ status: 401, ok: false, json });
      expect(transport).toHaveBeenCalledTimes(2);
    } finally {
      await proxy.stop();
      transport.mockRestore();
    }
  });

  it('引擎升级后：空闲时 restartIdle 换新版本，有执行中会话时保持 outdated', async () => {
    let cur = createFakeBin('kiro-v1');
    const { proxy, bins } = makeProxy({ bin: () => cur });
    await proxy.start();
    expect(proxy.isOutdated()).toBe(false);

    cur = createFakeBin('kiro-v2');
    expect(proxy.isOutdated()).toBe(true);
    await proxy.restartIdle(() => true);
    expect(proxy.isOutdated()).toBe(true);
    expect(bins.length).toBe(1);

    await proxy.restartIdle(() => false);
    expect(proxy.isOutdated()).toBe(false);
    expect(bins[bins.length - 1]).toBe(cur);
    await proxy.stop();
  });

  it('request 用管理密钥访问 Admin API（按需启动服务）；adminEndpoint 给出管理页面地址与密钥', async () => {
    const { proxy } = makeProxy();
    const r = await proxy.request('GET', '/credentials');
    expect(r.ok).toBe(true);
    expect((r.json as { total: number }).total).toBe(0);

    const ep = await proxy.adminEndpoint();
    expect(ep.url).toBe(`http://127.0.0.1:${proxy.port()}/admin`);
    expect(ep.key).toBe(readKiroServiceConfig(serviceDir())!.adminApiKey);

    await proxy.stop();
  });
});

describe('账号与内置服务的映射（添加、回滚、重新登录、移除、额度、模型）', () => {
  it('添加账号：分组 → 凭据 → 余额验证 → 客户端 Key → cosyee-api.json，不下发系统 Key', async () => {
    const h = makeHarness();
    const { id, dir } = await loginApiKey(h, 'ksk_valid_key_001', 'Key账号');
    const svc = readKiroServiceConfig(serviceDir())!;

    expect([...h.server.groups]).toEqual([id]);
    expect(h.server.creds.size).toBe(1);
    const cred = [...h.server.creds.values()][0]!;
    expect(cred.groups).toEqual([id]);
    expect(cred.body).toMatchObject({ authMethod: 'api_key', kiroApiKey: 'ksk_valid_key_001' });
    expect(h.server.keys.size).toBe(1);
    const key = [...h.server.keys.values()][0]!;
    expect(key.group).toBe(id);
    expect(key.name).toBe(`cosyee ${id}`);

    // 顺序：先分组，再凭据，再余额验证，最后客户端 Key
    const order = h.server.calls.filter((c) => /^(POST \/groups|POST \/credentials|GET \/credentials\/\d+\/balance|POST \/client-keys)$/.test(c));
    expect(order).toEqual(['POST /groups', 'POST /credentials', `GET /credentials/${cred.id}/balance`, 'POST /client-keys']);

    const api = readApiConfig(dir)!;
    expect(api.kiro).toEqual({ method: 'apiKey', credentialId: cred.id, keyId: key.id });
    expect(api.apiKey).toBe(key.key);
    expect(api.apiKey).not.toBe(svc.apiKey); // 系统 Key 绝不下发给账号
    expect(api.apiKey).not.toBe(svc.adminApiKey);
    expect(api.authType).toBe('apiKey');
    expect(api.baseUrl).toBe(`http://127.0.0.1:${svc.port}`);
    expect(api.models).toBeUndefined();
    expect(storedApi(h, id).models).toEqual({
      alias: { opus: { id: 'claude-opus-4-5' }, sonnet: { id: 'claude-sonnet-4-5' }, haiku: { id: 'claude-haiku-4-5' } },
    });
    expect(h.modelsChanged).toEqual([]); // 登录时写入映射不触发重置

    // 账号列表：有 kiro（含 models）、无 api，不含任何密钥
    const entry = h.accounts.list().list.find((x) => x.id === id)!;
    expect(entry.api).toBeUndefined();
    expect(entry.plan).toBe('Kiro');
    expect(entry.name).toBe('Key账号');
    expect(entry.kiro).toEqual({ method: 'apiKey', proxy: 'ready', error: null, credential: 'unknown', email: null, models: storedApi(h, id).models, kirocliDelegateDefault: true });
    // 原有刷新同时核验了目标原址；后续单点观察不重复通知。
    const generation = h.store.accountDb.get({ family: 'claude', id })!.generation;
    expect(h.kiro.peekAccountState(id, generation)).toEqual({ proxy: 'ready', credential: 'unknown' });
    h.runtimeChanged.mockClear();
    await h.kiro.loadCredentials();
    expect(h.kiro.peekAccountState(id, generation)).toEqual({ proxy: 'ready', credential: 'ok', legacy: false });
    expect(h.kiro.accountState(id, dir).credential).toBe('ok');
    const callsBeforeObservation = h.server.calls.length;
    await h.accounts.observeStatus(id, generation, new AbortController().signal);
    expect(h.server.calls).toHaveLength(callsBeforeObservation);
    expect(h.runtimeChanged.mock.calls).toEqual([[[{ id, generation }]]]);
    expect(h.kiro.peekAccountState(id, generation)).toEqual({ proxy: 'ready', credential: 'ok', legacy: false });
    expect(h.accounts.list().list.find((x) => x.id === id)!.kiro?.credential).toBe('ok');
    const listJson = JSON.stringify(h.accounts.list());
    expect(listJson).not.toContain(key.key);
    expect(listJson).not.toContain('ksk_valid_key_001');
    expect(listJson).not.toContain(svc.adminApiKey);

    // saveApi 不允许修改 Kiro 账号
    await expect(h.accounts.saveApi({ id, baseUrl: 'https://x.test', apiKey: 'sk-1' })).rejects.toThrow('Kiro');
    await h.kiro.dispose();
  });

  it('代理故障只发布固定提示，旧账号和组件不透传诊断，CLI 保留未知语义', async () => {
    const h = makeHarness();
    const { id, dir } = await loginApiKey(h, 'ksk_cli_error_001');
    const cli = new KirocliAccountSource({
      listKiroAccounts: () => h.accounts.listKiroAccounts(),
      credentialState: (key, path) => h.kiro.accountState(key, path).credential,
    });
    const marker = 'synthetic-path/opaque-diagnostic';
    const error = 'kiro.rs 服务运行失败';
    try {
      await h.kiro.loadCredentials();
      expect(cli.check(id)).toEqual({ usable: true, reason: null });
      h.spawned[0]!.proc.emit('error', new Error(marker));
      expect(h.kiro.proxy.serviceState()).toEqual({ proxy: 'failed', error });
      const state = vi.spyOn(h.kiro.proxy, 'serviceState').mockReturnValue({ proxy: 'failed', error: marker });
      expect(h.kiro.accountState(id, dir)).toEqual({ proxy: 'failed', error, credential: 'unknown' });
      expect(h.accounts.list().list.find(a => a.id === id)?.kiro).toMatchObject({ proxy: 'failed', error });
      expect(h.kiro.componentService()).toMatchObject({ state: 'failed', error });
      expect(cli.check(id)).toEqual({ usable: null, reason: null });
      expect(JSON.stringify([h.kiro.status(), h.kiro.componentService(), h.logs])).not.toContain(marker);
      state.mockReturnValue({ proxy: 'ready', error: marker });
      expect(h.kiro.accountState(id, dir).error).toBeNull();
      expect(h.kiro.componentService().error).toBeNull();
      state.mockRestore();
      h.spawned[0]!.proc.exit(1);
      await expect(h.kiro.proxy.start()).rejects.toMatchObject({ status: 502, message: error });
      vi.spyOn(h.kiro.proxy, 'pickFreePort').mockRejectedValueOnce(new Error(marker));
      fs.rmSync(kiroConfigPath(serviceDir()));
      await expect(h.kiro.proxy.start({ force: true })).rejects.toMatchObject({ status: 502, message: error });
    } finally {
      await h.kiro.dispose();
    }
  });

  it('Admin 传输异常不会把路径、地址、响应或内部栈带入登录进度与日志', async () => {
    const h = makeHarness();
    try {
      h.server.addFail = () => {
        const failure = new Error('synthetic-transport /fake/private/file http://fixture.invalid/ synthetic-response');
        failure.stack = 'synthetic-stack';
        throw failure;
      };
      const job = h.kiro.startLogin({ method: 'apiKey', apiKey: 'ksk_fake_transport_001' });
      await h.kiro.login.waitForLogin();
      expect(h.kiro.getLogin(job.loginId)).toMatchObject({
        status: 'failed', error: '请求 kiro.rs 服务失败', url: null, userCode: null,
      });
      expect(JSON.stringify([h.kiro.status(), h.kiro.componentService(), h.logs]))
        .not.toMatch(/synthetic-|fake\/private|fixture\.invalid/);
      expect(h.server.groups.size).toBe(0);
    } finally {
      await h.kiro.dispose();
    }
  });

  it('模拟启动异常不会进入公开 502、服务状态或登录进度', async () => {
    const marker = 'synthetic-untrusted-diagnostic';
    const h = makeHarness({ spawnOverride: () => { throw new Error(marker); } });
    try {
      await expect(h.kiro.startService()).rejects.toMatchObject({ status: 502, message: 'kiro.rs 服务运行失败' });
      await expect(h.kiro.proxy.start()).rejects.toMatchObject({ status: 502, message: 'kiro.rs 服务运行失败' });
      const job = h.kiro.startLogin({ method: 'apiKey', apiKey: 'ksk_fake_spawn_001' });
      await h.kiro.login.waitForLogin();
      expect(h.kiro.getLogin(job.loginId)).toMatchObject({ status: 'failed', url: null, userCode: null });
      expect(JSON.stringify([h.kiro.status(), h.kiro.componentService(), h.logs])).not.toContain(marker);
    } finally {
      await h.kiro.dispose();
    }
  });

  it('两个账号各有独立的分组、凭据与 Key，Key 只能用自己分组的凭据', async () => {
    const h = makeHarness();
    const a = await loginApiKey(h, 'ksk_acc_a_0001');
    const b = await loginApiKey(h, 'ksk_acc_b_0001');
    expect(h.server.groups.size).toBe(2);
    expect(h.server.creds.size).toBe(2);
    expect(readApiConfig(a.dir)!.apiKey).not.toBe(readApiConfig(b.dir)!.apiKey);
    expect(readApiConfig(a.dir)!.kiro).not.toEqual(readApiConfig(b.dir)!.kiro);
    expect(readApiConfig(a.dir)!.baseUrl).toBe(readApiConfig(b.dir)!.baseUrl);
    await h.kiro.dispose();
  });

  it('builderId 设备码流程（authorization_pending → slow_down → 成功），凭据按 idc 写入服务，不泄露令牌', async () => {
    let tokenCalls = 0;
    const entered = deferred();
    const gate = deferred();
    const h = makeHarness({
      fetch: async (input) => {
        const url = String(input);
        if (url === 'https://oidc.us-east-1.amazonaws.com/client/register') {
          return new Response(JSON.stringify({ clientId: 'cid_1', clientSecret: 'csec_super_secret' }), { status: 200 });
        }
        if (url === 'https://oidc.us-east-1.amazonaws.com/device_authorization') {
          return new Response(JSON.stringify({
            deviceCode: 'dev_1',
            userCode: 'ABCD-EFGH',
            verificationUri: 'https://device.sso.us-east-1.amazonaws.com/',
            verificationUriComplete: 'https://device.sso.us-east-1.amazonaws.com/?user_code=ABCD-EFGH',
            interval: 1,
            expiresIn: 600,
          }), { status: 200 });
        }
        if (url === 'https://oidc.us-east-1.amazonaws.com/token') {
          tokenCalls++;
          if (tokenCalls === 1) {
            entered.resolve();
            await gate.promise;
            return new Response(JSON.stringify({ error: 'authorization_pending' }), { status: 400 });
          }
          if (tokenCalls === 2) return new Response(JSON.stringify({ error: 'slow_down' }), { status: 400 });
          return new Response(JSON.stringify({ accessToken: 'at_secret_val', refreshToken: 'rt_secret_val', expiresIn: 3600 }), { status: 200 });
        }
        throw new Error(`unexpected ${url}`);
      },
    });

    const job = h.kiro.startLogin({ method: 'builderId', label: '我的 Kiro' });
    await entered.promise;
    try {
      const waiting = h.kiro.getLogin(job.loginId);
      expect(waiting).toMatchObject({ status: 'waiting', userCode: 'ABCD-EFGH',
        url: 'https://device.sso.us-east-1.amazonaws.com/?user_code=ABCD-EFGH' });
      expect(h.kiro.login.currentLogin()).toEqual(waiting);
      expect(h.kiro.status().login).toEqual(waiting);
    } finally {
      gate.resolve();
      await h.kiro.login.waitForLogin();
    }
    const final = h.kiro.getLogin(job.loginId);
    expect(tokenCalls).toBe(3);
    expect(final).toMatchObject({ status: 'done', url: null, userCode: null });
    expect(h.kiro.login.currentLogin()).toEqual(final);
    expect(h.kiro.status().login).toEqual(final);
    expect(JSON.stringify([final, h.changes, h.runtimeChanged.mock.calls])).not.toMatch(/ABCD-EFGH|user_code|device\.sso/);

    const listJson = JSON.stringify(h.accounts.list());
    for (const s of ['at_secret_val', 'rt_secret_val', 'csec_super_secret']) expect(listJson).not.toContain(s);
    const entry = h.accounts.list().list.find((x) => x.id === final.accountId)!;
    expect(entry.name).toBe('我的 Kiro');
    expect(entry.kiro).toMatchObject({ method: 'builderId', proxy: 'ready', error: null });

    const cred = [...h.server.creds.values()][0]!;
    expect(cred.body).toMatchObject({ authMethod: 'idc', refreshToken: 'rt_secret_val', clientId: 'cid_1', clientSecret: 'csec_super_secret' });
    expect(cred.groups).toEqual([final.accountId]);
    expect(readApiConfig(h.accounts.dirFor(final.accountId!)!)!.kiro).toMatchObject({ method: 'builderId', credentialId: cred.id });
    await h.kiro.dispose();
  });

  describe('Google / GitHub 登录（Kiro 官方登录页）', () => {
    const TOKEN_URL = 'https://prod.us-east-1.auth.desktop.kiro.dev/oauth/token';
    const ARN = 'arn:aws:codewhisperer:eu-central-1:123456789012:profile/TEST';
    const grantFetch = (respond: () => Response | Promise<Response> = () => Response.json({
      accessToken: 'at_social_secret', refreshToken: 'rt_social_secret', expiresIn: 3600, profileArn: ARN,
    })) => vi.fn<typeof globalThis.fetch>(async input => {
      if (String(input) !== TOKEN_URL) throw new Error(`unexpected ${String(input)}`);
      return respond();
    });
    /** 等到登录页就绪，按页面里的 state 拼出回调链接 */
    async function waiting(h: Harness, loginId: string, query: Record<string, string> = {}) {
      await vi.waitFor(() => expect(h.kiro.getLogin(loginId).status).toBe('waiting'));
      const login = h.kiro.getLogin(loginId);
      const page = new URL(login.url!);
      const cb = new URL('/oauth/callback', page.searchParams.get('redirect_uri')!);
      cb.search = String(new URLSearchParams({ code: 'code_secret', state: page.searchParams.get('state')!, ...query }));
      return { login, callback: cb.toString() };
    }

    it('新增：浏览器回调后自动登记，方式以页面实际授权的为准，进度与列表不含机密', async () => {
      const fetchFn = grantFetch();
      const h = makeHarness({ fetch: fetchFn });
      try {
        const job = h.kiro.startLogin({ method: 'google', label: '个人' });
        const { login, callback } = await waiting(h, job.loginId, { login_option: 'github' });
        expect(login).toMatchObject({ acceptsCallback: true, userCode: null });
        expect((await fetch(callback)).status).toBe(200);
        await h.kiro.login.waitForLogin();

        const done = h.kiro.getLogin(job.loginId);
        expect(done).toMatchObject({ status: 'done', url: null, error: null });
        expect(done).not.toHaveProperty('acceptsCallback');
        const cred = [...h.server.creds.values()][0]!;
        expect(cred.body).toMatchObject({
          authMethod: 'social', refreshToken: 'rt_social_secret', accessToken: 'at_social_secret',
          profileArn: ARN, authRegion: 'us-east-1', apiRegion: 'eu-central-1',
        });
        expect(storedApi(h, done.accountId!).kiroMethod).toBe('github');
        expect(h.accounts.list().list.find(a => a.id === done.accountId)!.kiro!.method).toBe('github');
        expect(JSON.stringify([done, h.accounts.list(), h.logs, h.changes])).not.toMatch(/_secret/);
        await expect(fetch(callback)).rejects.toThrow(); // 端口已释放
      } finally {
        await h.kiro.dispose();
      }
    });

    it('重新登录：粘贴回调链接即可从其他方式换成 Google，账号与客户端 Key 不变，旧凭据回收', async () => {
      const h = makeHarness({ fetch: grantFetch() });
      try {
        const { id, dir } = await loginApiKey(h, 'ksk_before_google_01');
        const before = readApiConfig(dir)!;
        const job = h.kiro.startLogin({ method: 'google', accountId: id });
        const { callback } = await waiting(h, job.loginId, { login_option: 'google' });
        expect(() => h.kiro.submitLoginCallback('other', callback)).toThrow('登录已结束或不存在');
        expect(() => h.kiro.submitLoginCallback(job.loginId, 'https://evil.test/')).toThrow('回调链接不合法');
        expect(h.kiro.getLogin(job.loginId).status).toBe('waiting');
        h.kiro.submitLoginCallback(job.loginId, callback);
        await h.kiro.login.waitForLogin();
        expect(h.kiro.getLogin(job.loginId)).toMatchObject({ status: 'done', accountId: id });
        const after = readApiConfig(dir)!;
        expect(after.apiKey).toBe(before.apiKey);
        expect(after.kiro).toMatchObject({ method: 'google' });
        expect(storedApi(h, id).kiroMethod).toBe('google');
        expect([...h.server.creds.values()].map(c => c.body.authMethod)).toEqual(['social']);
        expect(() => h.kiro.submitLoginCallback(job.loginId, callback)).toThrow('登录已结束或不存在');
      } finally {
        await h.kiro.dispose();
      }
    });

    it.each([
      ['页面上改选了 Builder ID', { login_option: 'builderid', code: '' }, undefined, '你在 Kiro 页面选择了其他登录方式，请回到这里选择对应的方式重试'],
      ['换令牌失败', {}, () => new Response('upstream_secret', { status: 401 }), '换取 Kiro 登录令牌失败（HTTP 401）'],
    ] as const)('重新登录时%s：任务失败，原登录一字不变', async (_name, query, respond, error) => {
      const h = makeHarness({ fetch: grantFetch(respond) });
      try {
        const { id, dir } = await loginApiKey(h, 'ksk_keep_old_0001');
        const before = fs.readFileSync(path.join(dir, 'cosyee-api.json'), 'utf8');
        const creds = [...h.server.creds.keys()];
        const job = h.kiro.startLogin({ method: 'google', accountId: id });
        const { callback } = await waiting(h, job.loginId, query);
        h.kiro.submitLoginCallback(job.loginId, callback);
        await h.kiro.login.waitForLogin();
        expect(h.kiro.getLogin(job.loginId)).toMatchObject({ status: 'failed', error, url: null });
        expect(JSON.stringify([h.kiro.status(), h.logs])).not.toMatch(/_secret/);
        expect(fs.readFileSync(path.join(dir, 'cosyee-api.json'), 'utf8')).toBe(before);
        expect([...h.server.creds.keys()]).toEqual(creds);
      } finally {
        await h.kiro.dispose();
      }
    });

    it.each(['已取消', '登录超时', '服务已关闭'] as const)('%s后释放回调端口，不换令牌也不登记', async reason => {
      const fetchFn = grantFetch();
      const h = makeHarness({ fetch: fetchFn, loginTimeoutMs: reason === '登录超时' ? 300 : undefined });
      try {
        const job = h.kiro.startLogin({ method: 'google' });
        const { callback } = await waiting(h, job.loginId);
        if (reason === '已取消') h.kiro.cancelLogin(job.loginId);
        if (reason === '服务已关闭') await h.kiro.dispose();
        await h.kiro.login.waitForLogin();
        const failed = h.kiro.login.currentLogin()!;
        expect(failed).toMatchObject({ status: 'failed', error: reason, url: null });
        expect(failed).not.toHaveProperty('acceptsCallback');
        await expect(fetch(callback)).rejects.toThrow();
        expect(fetchFn).not.toHaveBeenCalled();
        expect(h.server.creds.size).toBe(0);
        expect(h.accounts.list().list.filter(a => a.kiro)).toEqual([]);
      } finally {
        await h.kiro.dispose();
      }
    });

    it('等待设备码的登录不接受回调链接', async () => {
      const h = makeHarness({ fetch: () => new Promise(() => {}) });
      try {
        const job = h.kiro.startLogin({ method: 'builderId' });
        expect(() => h.kiro.submitLoginCallback(job.loginId, 'http://127.0.0.1:3128/oauth/callback')).toThrow('当前登录不需要回调链接');
      } finally {
        h.kiro.login.dispose();
      }
    });
  });

  it('kiroIde 导入（IdC 带 40 位 hex clientIdHash）不修改源文件；非法 hash 被拒绝且不留目录和服务数据', async () => {
    const cacheDir = path.join(tmp, 'sso-cache');
    fs.mkdirSync(cacheDir, { recursive: true });
    const hash = '1'.repeat(40);
    const tokFile = path.join(cacheDir, 'kiro-auth-token.json');
    const origTok = JSON.stringify({
      refreshToken: 'ide_rt_1',
      accessToken: 'ide_at_1',
      expiresAt: '2099-01-01T00:00:00Z',
      authMethod: 'IdC',
      clientIdHash: hash,
      region: 'us-east-1',
    });
    fs.writeFileSync(tokFile, origTok);
    fs.writeFileSync(path.join(cacheDir, `${hash}.json`), JSON.stringify({ clientId: 'ide_cid', clientSecret: 'ide_csec' }));

    const h = makeHarness({ ideTokenFile: tokFile });
    expect(h.kiro.status().imports.kiroIde).toBe(true);
    const job = h.kiro.startLogin({ method: 'kiroIde' });
    await h.kiro.login.waitForLogin();
    expect(h.kiro.getLogin(job.loginId).status).toBe('done');
    expect(fs.readFileSync(tokFile, 'utf8')).toBe(origTok);
    expect([...h.server.creds.values()][0]!.body).toMatchObject({ authMethod: 'idc', clientId: 'ide_cid', refreshToken: 'ide_rt_1' });

    fs.writeFileSync(tokFile, JSON.stringify({ refreshToken: 'ide_rt_2', authMethod: 'IdC', clientIdHash: '../evil' }));
    const beforeDirs = fs.readdirSync(root);
    const job2 = h.kiro.startLogin({ method: 'kiroIde' });
    await h.kiro.login.waitForLogin();
    expect(h.kiro.getLogin(job2.loginId).status).toBe('failed');
    expect(fs.readdirSync(root)).toEqual(beforeDirs);
    expect(h.server.creds.size).toBe(1);
    await h.kiro.dispose();
  });

  it('kiroCli 只读导入临时 SQLite（social），不修改数据库', async () => {
    const req = createRequire(import.meta.url);
    const { DatabaseSync } = req('node:sqlite') as typeof import('node:sqlite');
    const dbFile = path.join(tmp, 'kiro-cli.sqlite3');
    const db = new DatabaseSync(dbFile);
    db.exec('CREATE TABLE auth_kv (key TEXT PRIMARY KEY, value TEXT)');
    db.prepare('INSERT INTO auth_kv (key, value) VALUES (?, ?)').run(
      'kirocli:social:token',
      JSON.stringify({
        refresh_token: 'cli_rt_1',
        access_token: 'cli_at_1',
        expires_at: '2099-01-01T00:00:00Z',
        profile_arn: 'arn:aws:codewhisperer:us-east-1:123:profile/abc',
      }),
    );
    db.close();

    const h = makeHarness({ cliDbFile: dbFile });
    expect(h.kiro.status().imports.kiroCli).toBe(true);
    const job = h.kiro.startLogin({ method: 'kiroCli' });
    await h.kiro.login.waitForLogin();
    expect(h.kiro.getLogin(job.loginId).status).toBe('done');
    expect([...h.server.creds.values()][0]!.body).toMatchObject({
      authMethod: 'social',
      refreshToken: 'cli_rt_1',
      profileArn: 'arn:aws:codewhisperer:us-east-1:123:profile/abc',
    });
    await h.kiro.dispose();
  });

  it('未安装引擎或总开关关闭时直接返回 409', () => {
    const hNoEngine = makeHarness({ binPath: null });
    expect(() => hNoEngine.kiro.startLogin({ method: 'apiKey', apiKey: 'ksk_12345678' })).toThrow(KIRO_ENGINE_MISSING);
    const hOff = makeHarness();
    hOff.kiro.engine.setEnabled(false);
    expect(() => hOff.kiro.startLogin({ method: 'apiKey', apiKey: 'ksk_12345678' })).toThrow(KIRO_SERVICE_STOPPED);
  });

  it('回滚：apiKey 余额验证失败 → 服务里的凭据与分组被删，不留目录，错误脱敏', async () => {
    const h = makeHarness();
    h.server.balanceFail = () => true;
    const before = fs.readdirSync(root);
    const job = h.kiro.startLogin({ method: 'apiKey', apiKey: 'ksk_leaked_secret_xyz' });
    await h.kiro.login.waitForLogin();
    const st = h.kiro.getLogin(job.loginId);
    expect(st.status).toBe('failed');
    expect(st.error).not.toContain('ksk_leaked_secret_xyz');
    expect(h.server.creds.size).toBe(0);
    expect(h.server.keys.size).toBe(0);
    expect(h.server.groups.size).toBe(0);
    expect(fs.readdirSync(root)).toEqual(before);
    expect(h.accounts.listKiroAccounts()).toEqual([]);
    await h.kiro.dispose();
  });

  it('回滚：服务拒绝凭据（刷新失败）→ 分组被删，错误不含令牌', async () => {
    const h = makeHarness();
    h.server.addFail = () => 'refresh failed for refreshToken=secret_tok_123';
    const job = h.kiro.startLogin({ method: 'apiKey', apiKey: 'ksk_whatever_001' });
    await h.kiro.login.waitForLogin();
    const st = h.kiro.getLogin(job.loginId);
    expect(st.status).toBe('failed');
    expect(st.error).not.toContain('secret_tok_123');
    expect(h.server.groups.size).toBe(0);
    expect(h.server.creds.size).toBe(0);
    await h.kiro.dispose();
  });

  it('回滚：创建客户端 Key 失败 → 凭据与分组被删', async () => {
    const h = makeHarness();
    h.server.keyFail = true;
    const job = h.kiro.startLogin({ method: 'apiKey', apiKey: 'ksk_key_step_001' });
    await h.kiro.login.waitForLogin();
    expect(h.kiro.getLogin(job.loginId).status).toBe('failed');
    expect(h.server.creds.size).toBe(0);
    expect(h.server.groups.size).toBe(0);
    expect(h.accounts.listKiroAccounts()).toEqual([]);
    await h.kiro.dispose();
  });

  it('同一份凭据已属于另一个账号：新账号失败，不动原账号的凭据，只回滚自己新建的分组', async () => {
    const h = makeHarness();
    const a = await loginApiKey(h, 'ksk_shared_key_01');
    const job = h.kiro.startLogin({ method: 'apiKey', apiKey: 'ksk_shared_key_01' });
    await h.kiro.login.waitForLogin();
    const st = h.kiro.getLogin(job.loginId);
    expect(st.status).toBe('failed');
    expect(st.error).toContain('这个 Kiro 账号已经添加过了');
    expect(h.server.creds.size).toBe(1);
    expect(h.server.keys.size).toBe(1);
    expect([...h.server.groups]).toEqual([a.id]);
    await h.kiro.dispose();
  });

  it('登录被取消：服务里不留数据', async () => {
    const h = makeHarness();
    h.server.balanceFail = () => true;
    const before = fs.readdirSync(root);
    const discard = h.accounts.discardKiroDir.bind(h.accounts);
    const cleanup = vi.spyOn(h.accounts, 'discardKiroDir').mockImplementationOnce(dir => {
      expect(() => h.kiro.startLogin({ method: 'builderId' })).toThrow('正在进行');
      discard(dir);
    });
    const job = h.kiro.startLogin({ method: 'apiKey', apiKey: 'ksk_cancel_me_01' });
    h.kiro.cancelLogin(job.loginId);
    expect(h.kiro.status().login).toMatchObject({ status: 'failed', error: '已取消', url: null, userCode: null });
    await h.kiro.login.waitForLogin();
    expect(cleanup).toHaveBeenCalledOnce();
    expect(fs.readdirSync(root)).toEqual(before);
    expect(h.kiro.getLogin(job.loginId).status).not.toBe('done');
    expect(h.server.creds.size).toBe(0);
    expect(h.server.groups.size).toBe(0);
    expect(h.accounts.listKiroAccounts()).toEqual([]);
    await h.kiro.dispose();
  });

  it.each(['starting', 'waiting'] as const)('登录弹窗：%s 只返回独立进度副本，不读文件或查询服务', async status => {
    const h = makeHarness();
    const pending = {
      loginId: 'test', status, accountId: 'target', error: null,
      url: status === 'waiting' ? 'https://example.test/device' : null,
      userCode: status === 'waiting' ? 'mock' : null,
    };
    const current = vi.spyOn(h.kiro.login, 'currentLogin').mockReturnValue(pending);
    const unused = [
      vi.spyOn(h.kiro.engine, 'status'), vi.spyOn(h.kiro.engine, 'isEnabled'), vi.spyOn(h.kiro.login, 'importsStatus'),
      vi.spyOn(h.kiro, 'serviceStatus'), vi.spyOn(h.kiro, 'componentService'), vi.spyOn(h.kiro.proxy, 'serviceState'),
      vi.spyOn(h.accounts, 'listKiroAccounts'), vi.spyOn(h.store.accountDb, 'get'), vi.spyOn(h.kiro, 'loadCredentials'),
      vi.spyOn(fs, 'readFileSync'), vi.spyOn(fs, 'statSync'), vi.spyOn(fs, 'existsSync'), vi.spyOn(fs, 'readdirSync'),
    ];
    try {
      const result = h.kiro.loginStatus();
      expect(result).toStrictEqual({ login: pending });
      expect(result.login).not.toBe(pending);
      expect(current).toHaveBeenCalledOnce();
      for (const spy of unused) expect(spy).not.toHaveBeenCalled();
      expect(h.spawned).toHaveLength(0);
      expect(h.server.calls).toEqual([]);
    } finally {
      for (const spy of unused) spy.mockRestore();
      current.mockRestore();
      await h.kiro.dispose();
    }
  });

  it('登录弹窗：无任务时只读安装元信息并 stat 引擎和两个导入路径，不查账号或探测服务', async () => {
    const binPath = createFakeBin();
    const ideTokenFile = path.join(tmp, 'ide.json');
    const cliDbFile = path.join(tmp, 'cli.sqlite3');
    fs.writeFileSync(ideTokenFile, 'not a token');
    const h = makeHarness({ binPath, ideTokenFile, cliDbFile });
    const status = vi.spyOn(h.kiro.engine, 'status');
    const read = vi.spyOn(fs, 'readFileSync');
    const stat = vi.spyOn(fs, 'statSync');
    const unused = [
      vi.spyOn(fs, 'readdirSync'), vi.spyOn(h.accounts, 'listKiroAccounts'), vi.spyOn(h.accounts, 'existingKiroDir'),
      vi.spyOn(h.store.accountDb, 'get'), vi.spyOn(h.kiro, 'serviceStatus'), vi.spyOn(h.kiro, 'componentService'),
      vi.spyOn(h.kiro, 'loadCredentials'), vi.spyOn(h.kiro.proxy, 'serviceState'), vi.spyOn(h.kiro.proxy, 'start'),
      vi.spyOn(h.kiro.engine, 'check'), vi.spyOn(h.kiro.engine, 'startBuild'), vi.spyOn(h.kiro.admin, 'listCredentials'),
    ];
    try {
      expect(h.kiro.loginStatus()).toStrictEqual({
        login: null, enabled: true, installed: true, imports: { kiroIde: true, kiroCli: false }, job: null,
      });
      expect(status).toHaveBeenCalledOnce();
      expect(new Set(read.mock.calls.map(([file]) => file))).toEqual(new Set([path.join(home, 'kiro-rs', 'engine.json')]));
      expect(stat.mock.calls.map(([file]) => file)).toEqual([binPath, ideTokenFile, cliDbFile]);
      for (const spy of unused) expect(spy).not.toHaveBeenCalled();
      expect(h.spawned).toHaveLength(0);
      expect(h.server.calls).toEqual([]);
    } finally {
      for (const spy of [read, stat, status, ...unused]) spy.mockRestore();
      await h.kiro.dispose();
    }
  });

  it.each([
    { terminal: 'done', source: 'none', state: 'running' },
    { terminal: 'failed', source: 'managed', state: 'failed' },
  ] as const)('登录弹窗：忽略 $terminal 终态和任务原文，仅保留 $state 枚举', async ({ terminal, source, state }) => {
    const h = makeHarness();
    const current = vi.spyOn(h.kiro.login, 'currentLogin').mockReturnValue({
      loginId: 'old', status: terminal, accountId: 'old', error: 'synthetic-login', url: null, userCode: null,
    });
    const enabled = vi.spyOn(h.kiro.engine, 'isEnabled').mockReturnValue(false);
    const engine = vi.spyOn(h.kiro.engine, 'status').mockReturnValue({
      source, current: null, latest: null, checkedAt: null, updateAvailable: false,
      build: { state, error: 'synthetic-error', step: 'synthetic-step' },
    });
    try {
      expect(h.kiro.loginStatus()).toStrictEqual({
        login: null, enabled: false, installed: source !== 'none', imports: { kiroIde: false, kiroCli: false }, job: state,
      });
      expect(engine).toHaveBeenCalledOnce();
      engine.mockImplementationOnce(() => { throw new Error('synthetic-diagnostic'); });
      expect(() => h.kiro.loginStatus()).toThrow(/^无法读取 Kiro 登录状态$/);
    } finally {
      for (const spy of [current, enabled, engine]) spy.mockRestore();
      await h.kiro.dispose();
    }
  });

  it.each(['已取消', '登录超时', '服务已关闭'])('等待授权时%s：立即撤下设备码；迟到的成功响应不能提交或提前解锁', async reason => {
    const gate = deferred();
    const entered = deferred();
    let tokens = 0;
    const h = makeHarness({
      loginTimeoutMs: 1000,
      fetch: async input => {
        const url = String(input);
        if (url.endsWith('/client/register')) return Response.json({ clientId: 'test', clientSecret: 'test' });
        if (url.endsWith('/device_authorization')) return Response.json({
          deviceCode: 'test', verificationUri: 'https://example.test/device', userCode: 'mock',
        });
        if (!url.endsWith('/token')) throw new Error('unexpected request');
        tokens++;
        entered.resolve();
        await gate.promise; // 模拟不响应 abort 的服务商
        return Response.json({ refreshToken: 'synthetic' });
      },
    });
    const { id, dir } = await loginApiKey(h, 'ksk_first_key_001');
    // 先填充状态页的凭据缓存，区分页面正常读取和迟到授权触发的请求。
    await h.kiro.loadCredentials();
    const before = fs.readFileSync(path.join(dir, 'cosyee-api.json'));
    const revision = h.store.accountDb.revision;
    const calls = h.server.calls.length;
    const peer = makeHarness({ server: h.server });
    expect(peer.store.accountDb).not.toBe(h.store.accountDb);
    expect(peer.store.accountDb.migrationId).toBe(h.store.accountDb.migrationId);
    const opts = { method: 'builderId', accountId: id };
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let closing: Promise<void> | undefined;
    try {
      const job = h.kiro.startLogin(opts);
      await vi.advanceTimersByTimeAsync(5);
      await entered.promise;
      const waiting = h.kiro.getLogin(job.loginId);
      expect(waiting).toMatchObject({ status: 'waiting', url: 'https://example.test/device', userCode: 'mock' });
      expect(h.kiro.status().login).toEqual(waiting);
      if (reason === '已取消') h.kiro.cancelLogin(job.loginId);
      if (reason === '登录超时') await vi.advanceTimersByTimeAsync(995);
      if (reason === '服务已关闭') closing = h.kiro.dispose();
      const failed = { ...waiting, status: 'failed', url: null, userCode: null, error: reason };
      expect(h.kiro.login.currentLogin()).toEqual(failed);
      expect(h.kiro.getLogin(job.loginId)).toEqual(failed);
      h.kiro.cancelLogin(job.loginId);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(h.kiro.status().login).toEqual(failed);
      expect(h.kiro.isLoggingIn(id)).toBe(true);
      expect(peer.kiro.login.currentLogin()).toBeNull();
      expect(peer.accounts.isLoggingIn(id)).toBe(true);
      for (const client of [h, peer]) {
        expect(() => client.kiro.startLogin(opts)).toThrow('正在进行');
        expect(() => client.kiro.startLogin({ method: 'builderId' })).toThrow('正在进行');
        await expect(client.accounts.remove(id)).rejects.toThrow('正在登录');
      }
      gate.resolve();
      await h.kiro.login.waitForLogin();
      expect(h.kiro.getLogin(job.loginId)).toEqual(failed);
      expect(h.kiro.isLoggingIn(id)).toBe(false);
      expect(peer.accounts.isLoggingIn(id)).toBe(false);
      expect(tokens).toBe(1);
      expect(h.server.calls).toHaveLength(calls);
      expect(h.store.accountDb.revision).toBe(revision);
      expect(fs.readFileSync(path.join(dir, 'cosyee-api.json')).equals(before)).toBe(true);
      if (closing) expect(() => h.kiro.startLogin(opts)).toThrow('服务已关闭');
      await peer.accounts.remove(id);
    } finally {
      vi.useRealTimers();
      gate.resolve();
      await h.kiro.login.waitForLogin();
      await (closing ?? h.kiro.dispose());
      await peer.kiro.dispose();
    }
  });

  it.each(['/client/register', '/device_authorization'])('起始阶段取消后，迟到的 %s 不再发起下一步或恢复授权', async stage => {
    const gate = deferred();
    const entered = deferred();
    const calls: string[] = [];
    const h = makeHarness({ fetch: async input => {
      const endpoint = new URL(String(input)).pathname;
      calls.push(endpoint);
      if (endpoint === stage) {
        entered.resolve();
        await gate.promise;
      }
      if (endpoint === '/client/register') return Response.json({ clientId: 'test', clientSecret: 'test' });
      return Response.json({ deviceCode: 'test', verificationUri: 'https://example.test/device', userCode: 'mock' });
    } });
    const { id } = await loginApiKey(h, 'ksk_first_key_001');
    const job = h.kiro.startLogin({ method: 'builderId', accountId: id });
    try {
      await entered.promise;
      h.kiro.cancelLogin(job.loginId);
      expect(h.kiro.isLoggingIn(id)).toBe(true);
      expect(h.kiro.getLogin(job.loginId)).toMatchObject({ status: 'failed', error: '已取消', url: null, userCode: null });
    } finally {
      gate.resolve();
      await h.kiro.login.waitForLogin();
      await h.kiro.dispose();
    }
    expect(calls.at(-1)).toBe(stage);
    expect(h.kiro.login.currentLogin()).toMatchObject({ status: 'failed', error: '已取消', url: null, userCode: null });
    expect(h.kiro.isLoggingIn(id)).toBe(false);
  });

  it('双连接：取消重登后回滚未结束，另一连接不能重登、软移除或清理墓碑', async () => {
    const h = makeHarness();
    const { id, dir } = await loginApiKey(h, 'ksk_first_key_001');
    const peer = makeHarness({ server: h.server });
    const key = { family: 'claude' as const, id };
    const original = fs.readFileSync(path.join(dir, 'cosyee-api.json'));
    const db = peer.store.accountDb;
    // 外层隔离环境可能把 CODEX_HOME 与 TEMP 设为同一路径，保留目录不得包含测试账号。
    const priorCodexHome = process.env.CODEX_HOME;
    process.env.CODEX_HOME = path.join(tmp, 'codex');
    const cleanup = vi.spyOn(h.kiro, 'cleanupRemoved');
    const purge = createAccountPurge(db, {
      inspect: row => ({
        loggingIn: peer.accounts.isLoggingIn(row.id), running: false, shared: false, sourceBound: false,
        ownsDirectory: true, root, protectedDirs: [], external: 'owned',
      }),
      cleanupExternal: (row, check) => h.kiro.cleanupRemoved(row.id, dir, check),
    });
    const opts = { method: 'apiKey', accountId: id, apiKey: 'ksk_second_key_002' };
    const entered = deferred();
    const gate = deferred();
    h.server.beforeCredentialDelete = () => { entered.resolve(); return gate.promise; };
    h.server.beforeModels = async () => h.kiro.cancelLogin(job.loginId);
    const job = h.kiro.startLogin(opts);
    try {
      await entered.promise;
      expect(h.kiro.getLogin(job.loginId)).toMatchObject({ status: 'failed', error: '已取消', url: null, userCode: null });
      expect(peer.kiro.isLoggingIn(id)).toBe(true);
      expect(() => peer.kiro.startLogin(opts)).toThrow('正在进行');
      await expect(peer.accounts.remove(id)).rejects.toThrow('正在登录');
      // 模拟另一路旧写入留下墓碑，清理协调器仍须看到原任务占用。
      db.write([{ op: 'remove', key, at: Date.now() }]);
      await expect(purge({ ...key, confirm: 'purge' })).rejects.toThrow('仍受保护');
      expect(cleanup).not.toHaveBeenCalled();
      expect(h.server.creds.size).toBe(2);
      expect(fs.readFileSync(path.join(dir, 'cosyee-api.json')).equals(original)).toBe(true);
      gate.resolve();
      await h.kiro.login.waitForLogin();
      expect([...h.server.creds.keys()]).toEqual([1]);
      expect(peer.accounts.isLoggingIn(id)).toBe(false);
      await purge({ ...key, confirm: 'purge' });
      expect(cleanup).toHaveBeenCalledOnce();
      expect(db.hasReservedId(key)).toBe(true);
      expect(fs.existsSync(dir)).toBe(false);
    } finally {
      if (priorCodexHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = priorCodexHome;
      gate.resolve();
      await h.kiro.login.waitForLogin();
      await peer.kiro.dispose();
      await h.kiro.dispose();
    }
  });

  it('关闭时迟到的重登回调不能提交，原任务返回前不能用另一连接开始登录', async () => {
    const h = makeHarness();
    const { id, dir } = await loginApiKey(h, 'ksk_first_key_001');
    const peer = makeHarness({ server: h.server });
    const key = { family: 'claude' as const, id };
    const generation = h.store.accountDb.get(key)!.generation;
    const before = fs.readFileSync(path.join(dir, 'cosyee-api.json'));
    const entered = deferred();
    const gate = deferred();
    const commit = vi.spyOn(h.accounts, 'commitReloginKiro');
    let rejected = false;
    vi.spyOn(h.kiro.admin, 'relogin').mockImplementationOnce(async params => {
      entered.resolve();
      await gate.promise;
      // 即使下层忽略 abort 并尝试提交、随后返回成功，也不可回写。
      try { params.commit(); } catch { rejected = true; }
      return { method: 'apiKey', credentialId: 1, keyId: 1 };
    });
    const opts = { method: 'apiKey', accountId: id, apiKey: 'ksk_second_key_002' };
    const job = h.kiro.startLogin(opts);
    try {
      await entered.promise;
      await h.kiro.dispose();
      h.kiro.disposeSync();
      expect(h.kiro.getLogin(job.loginId)).toMatchObject({ status: 'failed', error: '服务已关闭', url: null, userCode: null });
      expect(peer.accounts.isLoggingIn(id)).toBe(true);
      expect(() => peer.kiro.startLogin(opts)).toThrow('正在进行');
      gate.resolve();
      await h.kiro.login.waitForLogin();
      expect(rejected).toBe(true);
      expect(commit).not.toHaveBeenCalled();
      expect(h.kiro.getLogin(job.loginId).status).toBe('failed');
      expect(peer.store.accountDb.get(key)!.generation).toBe(generation);
      expect(fs.readFileSync(path.join(dir, 'cosyee-api.json')).equals(before)).toBe(true);
      const next = peer.kiro.startLogin(opts);
      await peer.kiro.login.waitForLogin();
      expect(peer.kiro.getLogin(next.loginId).status).toBe('done');
      expect(peer.store.accountDb.get(key)!.generation).toBe(generation + 1);
    } finally {
      gate.resolve();
      await h.kiro.login.waitForLogin();
      await peer.kiro.dispose();
      await h.kiro.dispose();
    }
  });

  it('无进程的同步导入失败直接释放，失败态仍可按 loginId 查询', async () => {
    const h = makeHarness();
    const { id } = await loginApiKey(h, 'ksk_first_key_001');
    const job = h.kiro.startLogin({ method: 'kiroIde', accountId: id });
    expect(h.kiro.getLogin(job.loginId)).toMatchObject({ status: 'failed', url: null, userCode: null });
    expect(h.kiro.isLoggingIn(id)).toBe(false);
    await h.accounts.remove(id);
    await h.kiro.dispose();
  });

  it('重新登录：新凭据加入同一分组，旧凭据删除，客户端 Key 不变，其他字段保持', async () => {
    const h = makeHarness();
    const { id, dir } = await loginApiKey(h, 'ksk_first_key_001');
    const before = readApiConfig(dir)!;
    const oldId = (before.kiro as { credentialId: number }).credentialId;
    const previousModels = storedApi(h, id).models;
    const key = { family: 'claude' as const, id };
    const generation = h.store.accountDb.get(key)!.generation;

    const job = h.kiro.startLogin({ method: 'apiKey', accountId: id, apiKey: 'ksk_second_key_002' });
    await h.kiro.login.waitForLogin();
    expect(h.kiro.getLogin(job.loginId).status).toBe('done');
    expect(h.store.accountDb.get(key)!.generation).toBe(generation + 1);
    expect(h.kiro.isLoggingIn(id)).toBe(false);

    const after = readApiConfig(dir)!;
    const newId = (after.kiro as { credentialId: number }).credentialId;
    expect(newId).not.toBe(oldId);
    expect((after.kiro as { keyId: number }).keyId).toBe((before.kiro as { keyId: number }).keyId);
    expect(after.apiKey).toBe(before.apiKey);
    expect(after.baseUrl).toBe(before.baseUrl);
    expect(after.models).toBeUndefined();
    expect(storedApi(h, id).models).toEqual(previousModels);
    expect([...h.server.creds.keys()]).toEqual([newId]);
    expect(h.server.creds.get(newId)!.groups).toEqual([id]);
    expect(h.server.creds.get(newId)!.body.kiroApiKey).toBe('ksk_second_key_002');
    expect(h.server.keys.size).toBe(1);
    expect(h.server.groups.size).toBe(1);
    await h.kiro.dispose();
  });

  it.each(['取消', '代次变化', '停用', '移除', 'SQL 失败'])('重登等待模型时%s：不提前换文件；失败保留旧凭据且仅回滚新增项', async reason => {
    const h = makeHarness();
    const { id, dir } = await loginApiKey(h, 'ksk_first_key_001');
    const key = { family: 'claude' as const, id };
    const db = h.store.accountDb;
    const old = db.get(key)!;
    const original = fs.readFileSync(path.join(dir, 'cosyee-api.json'));
    const originalIds = [...h.server.creds.keys()];
    const gate = deferred();
    const entered = deferred();
    h.server.beforeModels = () => { entered.resolve(); return gate.promise; };
    const job = h.kiro.startLogin({ method: 'apiKey', accountId: id, apiKey: 'ksk_second_key_002' });
    await entered.promise;
    const write = vi.spyOn(db, 'write');
    try {
      expect(h.kiro.isLoggingIn(id)).toBe(true);
      expect(h.server.creds.size).toBe(2);
      expect(fs.readFileSync(path.join(dir, 'cosyee-api.json')).equals(original)).toBe(true);
      if (reason === '取消') h.kiro.cancelLogin(job.loginId);
      if (reason === '代次变化') db.write([{ op: 'invalidate', key }]);
      if (reason === '停用') db.write([{ op: 'patch', key, patch: { disabled: true } }]);
      if (reason === '移除') {
        db.write([{ op: 'remove', key, at: Date.now() }]);
        expect(db.get(key)!.removedAt).not.toBeNull();
      }
      if (reason === 'SQL 失败') write.mockImplementationOnce(() => { throw new Error('synthetic SQL private error'); });
    } finally {
      gate.resolve();
      await h.kiro.login.waitForLogin();
      write.mockRestore();
    }
    expect(h.kiro.getLogin(job.loginId).status).toBe('failed');
    expect(h.kiro.getLogin(job.loginId).error).not.toContain('synthetic SQL private error');
    expect(h.kiro.isLoggingIn(id)).toBe(false);
    expect(fs.readFileSync(path.join(dir, 'cosyee-api.json')).equals(original)).toBe(true);
    expect([...h.server.creds.keys()]).toEqual(originalIds);
    expect(h.server.keys.size).toBe(1);
    expect(db.get(key)?.api).toEqual(old.api);
    await h.kiro.dispose();
  });

  it('重登成功后旧凭据才可回收；提交后新增共享时保留旧凭据并报告', async () => {
    const h = makeHarness();
    const { id } = await loginApiKey(h, 'ksk_first_key_001');
    const old = [...h.server.creds.values()][0]!;
    const commit = h.accounts.commitReloginKiro.bind(h.accounts);
    vi.spyOn(h.accounts, 'commitReloginKiro').mockImplementationOnce((...args) => {
      expect(h.server.creds.has(old.id)).toBe(true);
      commit(...args);
      old.groups.push('shared');
    });
    const job = h.kiro.startLogin({ method: 'apiKey', accountId: id, apiKey: 'ksk_second_key_002' });
    await h.kiro.login.waitForLogin();
    expect(h.kiro.getLogin(job.loginId).status).toBe('done');
    expect(h.server.creds.size).toBe(2);
    expect(h.server.callsOf('DELETE')).toEqual([]);
    expect(h.logs).toContain('未能确认旧凭据回收，需人工核对');
    await h.kiro.dispose();
  });

  it('新建登记失败且分组被额外 Key 使用时不回滚共享组，不解绑其他 Key', async () => {
    const h = makeHarness();
    vi.spyOn(h.accounts, 'commitNewKiro').mockImplementationOnce(id => {
      h.server.keys.set(88, { id: 88, key: 'synthetic', group: id, name: 'other' });
      throw new Error('synthetic SQL failure');
    });
    const job = h.kiro.startLogin({ method: 'apiKey', apiKey: 'ksk_first_key_001' });
    await h.kiro.login.waitForLogin();
    expect(h.kiro.getLogin(job.loginId).status).toBe('failed');
    expect(h.server.callsOf('DELETE')).toEqual([]);
    expect(h.server.groups.has(h.server.keys.get(88)!.group)).toBe(true);
    expect(h.logs).toContain('未能确认新建资源回滚，需人工核对');
    await h.kiro.dispose();
  });

  it('重新登录失败：新凭据被删，旧凭据与配置原样保留；有执行中会话时 409', async () => {
    const h = makeHarness();
    const { id, dir } = await loginApiKey(h, 'ksk_valid_key_001');
    const origCfg = fs.readFileSync(path.join(dir, 'cosyee-api.json'), 'utf8');
    const origCreds = [...h.server.creds.keys()];

    h.runningMap.set(id, 1);
    expect(() => h.kiro.startLogin({ method: 'apiKey', accountId: id, apiKey: 'ksk_valid_key_002' })).toThrow('正在执行');
    h.runningMap.set(id, 0);

    h.server.balanceFail = (c) => c.body.kiroApiKey === 'ksk_bad_relogin_999';
    const job = h.kiro.startLogin({ method: 'apiKey', accountId: id, apiKey: 'ksk_bad_relogin_999' });
    await h.kiro.login.waitForLogin();
    const st = h.kiro.getLogin(job.loginId);
    expect(st.status).toBe('failed');
    expect(st.error).not.toContain('ksk_leaked_secret_xyz');
    expect([...h.server.creds.keys()]).toEqual(origCreds);
    expect(fs.readFileSync(path.join(dir, 'cosyee-api.json'), 'utf8')).toBe(origCfg);
    expect(h.accounts.listKiroAccounts().map((a) => a.id)).toEqual([id]);
    await h.kiro.dispose();
  });

  it('重新登录用服务里已存在的同一份凭据：视为成功，凭据与 Key 都不变', async () => {
    const h = makeHarness();
    h.server.identifyDuplicate = true;
    const { id, dir } = await loginApiKey(h, 'ksk_same_key_0001');
    const before = fs.readFileSync(path.join(dir, 'cosyee-api.json'), 'utf8');
    const job = h.kiro.startLogin({ method: 'apiKey', accountId: id, apiKey: 'ksk_same_key_0001' });
    await h.kiro.login.waitForLogin();
    expect(h.kiro.getLogin(job.loginId).status).toBe('done');
    expect(fs.readFileSync(path.join(dir, 'cosyee-api.json'), 'utf8')).toBe(before);
    expect(h.server.creds.size).toBe(1);
    await h.kiro.dispose();
  });

  it.each(['重复但没有来源 ID', '明确属于另一账号'])('重登凭据%s：不能报告成功，原配置与两方绑定不变', async kind => {
    const h = makeHarness();
    const a = await loginApiKey(h, 'ksk_same_key_0001');
    const b = await loginApiKey(h, 'ksk_other_key_0002');
    h.server.identifyDuplicate = kind === '明确属于另一账号';
    const snapshot = () => [a, b].map(({ dir }) => fs.readFileSync(path.join(dir, 'cosyee-api.json')));
    const before = snapshot();
    const revision = h.store.accountDb.revision;
    const job = h.kiro.startLogin({ method: 'apiKey', accountId: a.id,
      apiKey: h.server.identifyDuplicate ? 'ksk_other_key_0002' : 'ksk_same_key_0001' });
    await h.kiro.login.waitForLogin();
    expect(h.kiro.getLogin(job.loginId)).toMatchObject({ status: 'failed', error: expect.stringContaining('无法确认') });
    expect(snapshot().every((raw, i) => raw.equals(before[i]!))).toBe(true);
    expect(h.store.accountDb.revision).toBe(revision);
    expect(h.server.callsOf('DELETE')).toEqual([]);
    expect(h.server.creds.size).toBe(2);
    expect(h.server.keys.size).toBe(2);
    await h.kiro.dispose();
  });

  it('同一个登录邮箱不能添加两次；重新登录成别的已添加账号时拒绝，原凭据不动', async () => {
    const h = makeHarness();
    h.server.emailOf = (b) => (String(b.kiroApiKey).includes('_a_') ? 'Same@Example.com' : 'other@example.com');
    const a = await loginApiKey(h, 'ksk_acc_a_0001');
    const b = await loginApiKey(h, 'ksk_acc_b_0001');
    const credsBefore = [...h.server.creds.keys()];

    // 同邮箱（大小写不同）的另一份凭据：失败，服务里新建的分组 / 凭据 / Key 全部回滚，不留目录
    const job = h.kiro.startLogin({ method: 'apiKey', apiKey: 'ksk_acc_a_0002' });
    await h.kiro.login.waitForLogin();
    expect(h.kiro.getLogin(job.loginId)).toMatchObject({ status: 'failed', error: '这个 Kiro 账号已经添加过了' });
    expect([...h.server.creds.keys()]).toEqual(credsBefore);
    expect(h.server.groups.size).toBe(2);
    expect(h.server.keys.size).toBe(2);
    expect(h.accounts.listKiroAccounts().map((x) => x.id).sort()).toEqual([a.id, b.id].sort());

    // 账号 b 重新登录成了 a 的邮箱：拒绝，b 的旧凭据和配置不变
    const cfgB = fs.readFileSync(path.join(b.dir, 'cosyee-api.json'), 'utf8');
    const job2 = h.kiro.startLogin({ method: 'apiKey', accountId: b.id, apiKey: 'ksk_acc_a_0003' });
    await h.kiro.login.waitForLogin();
    expect(h.kiro.getLogin(job2.loginId).status).toBe('failed');
    expect(h.kiro.getLogin(job2.loginId).error).toContain('已经添加过了');
    expect([...h.server.creds.keys()]).toEqual(credsBefore);
    expect(fs.readFileSync(path.join(b.dir, 'cosyee-api.json'), 'utf8')).toBe(cfgB);

    // 自己用同一个邮箱重新登录可以
    const job3 = h.kiro.startLogin({ method: 'apiKey', accountId: a.id, apiKey: 'ksk_acc_a_0004' });
    await h.kiro.login.waitForLogin();
    expect(h.kiro.getLogin(job3.loginId).status).toBe('done');
    await h.kiro.dispose();
  });

  it.each(['缺省', 'null', '空字符串'])('目标邮箱%s：可新建，重登和额度同步保留已有邮箱', async kind => {
    const h = makeHarness();
    const noEmail = (rows: Record<string, unknown>[]) => {
      const target = rows.at(-1);
      if (!target) return;
      if (kind === '缺省') delete target.email;
      else target.email = kind === 'null' ? null : '';
    };
    h.server.credentialList = noEmail;
    const { id, dir } = await loginApiKey(h, 'ksk_first_key_001');
    expect(storedApi(h, id).kiroEmail).toBeUndefined();
    h.server.credentialList = undefined;
    const email = 'old@example.test';
    h.server.creds.get(1)!.email = email;
    await h.kiro.balance(id);
    expect(storedApi(h, id).kiroEmail).toBe(email);
    h.server.credentialList = noEmail;
    const job = h.kiro.startLogin({ method: 'apiKey', accountId: id, apiKey: 'ksk_second_key_002' });
    await h.kiro.login.waitForLogin();
    expect(h.kiro.getLogin(job.loginId).status).toBe('done');
    expect([...h.server.creds.keys()]).toEqual([2]);
    await h.kiro.balance(id);
    expect(readApiConfig(dir)?.kiro).toMatchObject({ email, credentialId: 2 });
    expect(storedApi(h, id).kiroEmail).toBe(email);
    await h.kiro.dispose();
  });

  it.each(['读取失败', '缺行', '邮箱错形', '邮箱不合法', '分组不符'])('凭据列表%s：新建与重登拒绝登记，复核恢复后只回滚新增项，余额不清空邮箱', async kind => {
    const h = makeHarness();
    h.server.emailOf = () => 'old@example.test';
    const { id, dir } = await loginApiKey(h, 'ksk_first_key_001');
    const before = fs.readFileSync(path.join(dir, 'cosyee-api.json'));
    const revision = h.store.accountDb.revision;
    const failOnce = (targetId: number) => {
      h.server.credentialList = rows => {
        const index = rows.findIndex(row => row.id === targetId);
        if (index === -1) return;
        h.server.credentialList = undefined;
        if (kind === '读取失败') return 503;
        if (kind === '缺行') rows.splice(index, 1);
        if (kind === '邮箱错形') rows[index]!.email = {};
        if (kind === '邮箱不合法') rows[index]!.email = 'invalid value';
        if (kind === '分组不符') rows[index]!.groups = ['other'];
      };
    };
    for (const accountId of [undefined, id]) {
      failOnce(h.server.nextCred);
      const job = h.kiro.startLogin({ method: 'apiKey', accountId, apiKey: 'ksk_second_key_002' });
      await h.kiro.login.waitForLogin();
      expect(h.kiro.getLogin(job.loginId)).toMatchObject({ status: 'failed', error: '无法核实 Kiro 凭据邮箱' });
      expect(h.store.accountDb.revision).toBe(revision);
      expect([...h.server.creds.keys()]).toEqual([1]);
      expect([...h.server.keys.keys()]).toEqual([1]);
      expect([...h.server.groups]).toEqual([id]);
    }
    failOnce(1);
    await expect(h.kiro.balance(id)).resolves.toMatchObject({ used: 12.5 });
    expect(fs.readFileSync(path.join(dir, 'cosyee-api.json')).equals(before)).toBe(true);
    expect(storedApi(h, id).kiroEmail).toBe('old@example.test');
    expect(h.logs.join(' ')).not.toContain('synthetic private response');
    await h.kiro.dispose();
  });

  it.each(['新建', '重登'])('%s查重和回滚时均无法获取凭据列表，不猜测归属，不发 DELETE', async kind => {
    const h = makeHarness();
    const { id, dir } = await loginApiKey(h, 'ksk_first_key_001');
    const before = fs.readFileSync(path.join(dir, 'cosyee-api.json'));
    const revision = h.store.accountDb.revision;
    h.server.credentialList = rows => rows.length > 1 ? 503 : undefined;
    const job = h.kiro.startLogin({ method: 'apiKey', accountId: kind === '重登' ? id : undefined, apiKey: 'ksk_second_key_002' });
    await h.kiro.login.waitForLogin();
    expect(h.kiro.getLogin(job.loginId)).toMatchObject({ status: 'failed', error: '无法核实 Kiro 凭据邮箱' });
    expect(h.store.accountDb.revision).toBe(revision);
    expect(fs.readFileSync(path.join(dir, 'cosyee-api.json')).equals(before)).toBe(true);
    expect(h.server.callsOf('DELETE')).toEqual([]);
    expect(h.server.creds.size).toBe(2);
    expect(h.server.keys.has(1)).toBe(true);
    expect(h.logs.some(msg => msg.includes('需人工核对'))).toBe(true);
    await h.kiro.dispose();
  });

  it('历史重复的 Kiro 账号（同一邮箱）：列表隐藏后来的，按类型计数，dedupe 仅软移除', async () => {
    const h = makeHarness();
    const a = await loginApiKey(h, 'ksk_acc_a_0001');
    const b = await loginApiKey(h, 'ksk_acc_b_0001');
    const c = await loginApiKey(h, 'ksk_acc_c_0001');
    // 绕过添加时的检查，直接造出同邮箱的两个账号（老版本留下的）
    for (const [x, email] of [[a, 'dup@example.com'], [b, 'DUP@example.com'], [c, 'c@example.com']] as const) {
      const cfg = readApiConfig(x.dir)!;
      writeApiConfig(x.dir, { ...cfg, kiro: { ...cfg.kiro!, email } as typeof cfg.kiro });
      h.accounts.kiroInfoChanged(x.id);
    }
    const l = h.accounts.list();
    expect(l.list.filter((x) => x.kiro).map((x) => x.id)).toEqual([a.id, c.id]);
    expect(l.duplicates).toBe(1);
    expect(l.duplicateKinds).toEqual({ kiro: 1 });
    expect(h.accounts.kiroEmailTaken('dup@EXAMPLE.com')).toBe(true);
    expect(h.accounts.kiroEmailTaken('c@example.com', c.id)).toBe(false);

    const bCred = (readApiConfig(b.dir)!.kiro as { credentialId: number }).credentialId;
    expect(await h.accounts.dedupe()).toEqual({ removed: 1, skipped: 0 });
    expect(h.server.creds.has(bCred)).toBe(true);
    expect(h.server.groups.has(b.id)).toBe(true);
    expect(fs.existsSync(b.dir)).toBe(true);
    expect(h.store.accountDb.get({ family: 'claude', id: b.id })!.removedAt).not.toBeNull();
    expect(h.accounts.list().duplicates).toBeUndefined();
    await h.kiro.dispose();
  });

  it('软移除保留目录和外部资源；单独清理只删目标凭据、Key 和分组，不强删', async () => {
    const h = makeHarness();
    const a = await loginApiKey(h, 'ksk_acc_a_0001');
    const b = await loginApiKey(h, 'ksk_acc_b_0001');
    const keyB = readApiConfig(b.dir)!.kiro as { credentialId: number; keyId: number };

    const calls = h.server.calls.length;
    await h.accounts.remove(a.id);
    expect(h.server.calls.length).toBe(calls);
    expect(fs.existsSync(a.dir)).toBe(true);
    expect(h.store.accountDb.get({ family: 'claude', id: a.id })!.removedAt).not.toBeNull();
    expect(h.server.groups.size + h.server.creds.size + h.server.keys.size).toBe(6);
    expect(await h.kiro.cleanupRemoved(a.id, a.dir, () => {})).toBe('clean');
    expect(fs.existsSync(a.dir)).toBe(true);
    expect([...h.server.groups]).toEqual([b.id]);
    expect([...h.server.creds.keys()]).toEqual([keyB.credentialId]);
    expect([...h.server.keys.keys()]).toEqual([keyB.keyId]);
    expect(h.server.callsOf('DELETE /groups/')).toEqual([`DELETE /groups/${a.id}`]);

    await h.accounts.remove(b.id);
    expect(await h.kiro.cleanupRemoved(b.id, b.dir, () => {})).toBe('clean');
    expect(h.server.groups.size + h.server.creds.size + h.server.keys.size).toBe(0);
    await h.kiro.dispose();
  });

  it('移除账号时服务已关闭：保留墓碑，清理返回 retry 且不启动', async () => {
    const h = makeHarness();
    const { id, dir } = await loginApiKey(h, 'ksk_acc_off_0001');
    await h.kiro.stopService(true);
    await h.accounts.remove(id);
    expect(fs.existsSync(dir)).toBe(true);
    expect(h.store.accountDb.get({ family: 'claude', id })!.removedAt).not.toBeNull();
    expect(await h.kiro.cleanupRemoved(id, dir, () => {})).toBe('retry');
    expect(h.spawned).toHaveLength(1);
    expect(h.server.creds.size).toBe(1);
    await h.kiro.dispose();
  });

  it('额度：从服务读取并换算重置时间；写入 cachedBalance 缓存并在移除账号时清理；凭据不在服务里时给出重新登录提示', async () => {
    const h = makeHarness();
    const { id, dir } = await loginApiKey(h, 'ksk_valid_key_001');
    expect(h.kiro.cachedBalance(id)).toBeNull();
    const expected = { subscription: 'KIRO PRO', used: 12.5, limit: 500, resetsAt: 1700000000500 };
    expect(await h.kiro.balance(id)).toEqual(expected);
    const callsAfter = h.server.calls.length;
    expect(h.kiro.cachedBalance(id)).toEqual(expected);
    expect(h.server.calls.length).toBe(callsAfter);

    h.server.creds.clear();
    await expect(h.kiro.balance(id)).rejects.toThrow('重新登录');
    // 失败时仍保留旧缓存；移除账号后清空
    expect(h.kiro.cachedBalance(id)).toEqual(expected);
    await h.kiro.removeAccount(id, dir);
    expect(h.kiro.cachedBalance(id)).toBeNull();
    await h.kiro.dispose();
  });

  it('当前额度：成功应答时采样，读取不续期、不补查，回拨、重置及十五分钟边界拒绝历史', async () => {
    let now = 1_700_000_000_000;
    const h = makeHarness({ now: () => now });
    const { id } = await loginApiKey(h, 'ksk_balance_clock_001');
    try {
      expect(h.kiro.currentBalance(id)).toBeNull();
      const pending = h.kiro.balance(id);
      now += 100;
      const fetchedAt = now;
      const value = await pending;
      const expected = { value, fetchedAt };
      const calls = h.server.calls.length;
      const spies = [vi.spyOn(fs, 'readFileSync'), vi.spyOn(h.accounts, 'existingKiroDir'), vi.spyOn(h.accounts, 'listKiroAccounts'),
        vi.spyOn(h.kiro.proxy, 'start'), vi.spyOn(h.kiro.admin, 'balance'), vi.spyOn(h.kiro, 'loadCredentials'), vi.spyOn(h.kiro, 'refreshModels')];
      const first = h.kiro.currentBalance(id);
      now = value.resetsAt! - 1;
      const before = h.kiro.currentBalance(id);
      now++;
      const reset = h.kiro.currentBalance(id);
      const counts = spies.map(s => s.mock.calls.length);
      for (const spy of spies) spy.mockRestore();
      expect(counts).toEqual([0, 0, 0, 0, 0, 0, 0]);
      expect(h.server.calls).toHaveLength(calls);
      expect(first).toEqual(expected);
      expect(before).toEqual(expected);
      expect(reset).toBeNull();
      expect(h.kiro.cachedBalance(id)).toEqual(value);
      h.server.balance.nextResetAt = 0;
      const second = await h.kiro.balance(id);
      const at = now;
      expect(second.resetsAt).toBeNull();
      now = at - 1;
      expect(h.kiro.currentBalance(id)).toBeNull();
      now = at + OBSERVATION_TTL_MS - 1;
      expect(h.kiro.currentBalance(id)).toEqual({ value: second, fetchedAt: at });
      now++;
      expect(h.kiro.currentBalance(id)).toBeNull();
      expect(h.kiro.cachedBalance(id)).toEqual(second);
    } finally {
      await h.kiro.dispose();
    }
  });

  it('当前额度：失败和原址不可查只撤下当前值，代理重新就绪不能复活旧样本', async () => {
    const h = makeHarness();
    h.server.balance.nextResetAt = 0;
    const { id } = await loginApiKey(h, 'ksk_balance_proxy_001');
    try {
      const first = await h.kiro.balance(id);
      expect(h.kiro.currentBalance(id)?.value).toEqual(first);
      vi.spyOn(h.store.accountDb, 'get').mockImplementationOnce(() => { throw new Error('模拟代次读取失败'); });
      expect(h.kiro.currentBalance(id)).toBeNull();
      vi.spyOn(h.accounts, 'existingKiroDir').mockImplementationOnce(() => { throw new Error('模拟原址不可查'); });
      await expect(h.kiro.balance(id)).rejects.toThrow('模拟原址不可查');
      expect(h.kiro.currentBalance(id)).toBeNull();
      expect(h.kiro.cachedBalance(id)).toEqual(first);
      await h.kiro.balance(id);
      h.server.balanceFail = () => true;
      await expect(h.kiro.balance(id)).rejects.toMatchObject({ status: 502 });
      expect(h.kiro.currentBalance(id)).toBeNull();
      expect(h.kiro.cachedBalance(id)).toEqual(first);
      h.server.balanceFail = () => false;
      await h.kiro.balance(id);
      expect(h.kiro.currentBalance(id)?.value).toEqual(first);
      const gate = deferred();
      vi.spyOn(h.kiro.admin, 'balance').mockImplementationOnce(async () => {
        await gate.promise;
        return { ...first, used: 99 };
      });
      const pending = h.kiro.balance(id);
      h.spawned[0]!.proc.emit('error', new Error('synthetic-failure'));
      expect(h.kiro.currentBalance(id)).toBeNull();
      await h.kiro.proxy.start();
      expect(h.kiro.currentBalance(id)).toBeNull();
      gate.resolve();
      await expect(pending).rejects.toMatchObject({ status: 409 });
      expect(h.kiro.currentBalance(id)).toBeNull();
      expect(h.kiro.cachedBalance(id)).toEqual(first);
      await h.kiro.balance(id);
      expect(h.kiro.currentBalance(id)?.value).toEqual(first);
      await h.kiro.proxy.stop();
      await h.kiro.proxy.start();
      expect(h.kiro.currentBalance(id)).toBeNull();
      expect(h.kiro.cachedBalance(id)).toEqual(first);
    } finally {
      await h.kiro.dispose();
    }
  });

  it.each(['成功', '失败'])('当前额度：同代新请求%s后迟到的旧应答不污染当前态或历史', async result => {
    let now = 1_700_000_000_000;
    const h = makeHarness({ now: () => now });
    const { id } = await loginApiKey(h, 'ksk_balance_order_001');
    try {
      const first = await h.kiro.balance(id);
      const gate = deferred();
      const query = vi.spyOn(h.kiro.admin, 'balance').mockImplementationOnce(async () => {
        await gate.promise;
        if (result === '成功') throw new Error('过时失败');
        return { ...first, used: 99 };
      });
      const pending = h.kiro.balance(id);
      const next = { ...first, used: 33 };
      const fetchedAt = ++now;
      if (result === '成功') {
        const extended = { ...next, diagnostic: 'synthetic-untrusted-field' };
        query.mockResolvedValueOnce(extended);
        await h.kiro.balance(id);
      } else {
        query.mockRejectedValueOnce(new Error('新请求失败'));
        await expect(h.kiro.balance(id)).rejects.toThrow('新请求失败');
      }
      now++;
      gate.resolve();
      await expect(pending).rejects.toMatchObject({ status: 409 });
      expect(h.kiro.currentBalance(id)).toEqual(result === '成功' ? { value: next, fetchedAt } : null);
      expect(h.kiro.cachedBalance(id)).toEqual(result === '成功' ? next : first);
    } finally {
      await h.kiro.dispose();
    }
  });

  it.each([-1, OBSERVATION_TTL_MS])('当前额度：时钟偏移 %i 的挂起请求不能写回或续期', async delta => {
    let now = 1_700_000_000_000;
    const h = makeHarness({ now: () => now });
    const { id } = await loginApiKey(h, 'ksk_balance_late_001');
    try {
      const first = await h.kiro.balance(id);
      vi.spyOn(h.kiro.admin, 'balance').mockResolvedValueOnce({ ...first, used: 99 });
      const pending = h.kiro.balance(id);
      now += delta;
      await expect(pending).rejects.toMatchObject({ status: 409 });
      expect(h.kiro.currentBalance(id)).toBeNull();
      expect(h.kiro.cachedBalance(id)).toEqual(first);
    } finally {
      await h.kiro.dispose();
    }
  });

  it('额度：重登后旧值与迟到结果都不可用，新代失败保留上次成功值和时间', async () => {
    const h = makeHarness();
    const { id } = await loginApiKey(h, 'ksk_balance_first_001');
    const key = { family: 'claude' as const, id };
    const generation = h.store.accountDb.get(key)!.generation;
    const first = await h.kiro.balance(id);
    const next = { ...first, used: 25, resetsAt: 1700000001500 };
    const gate = deferred();
    const query = vi.spyOn(h.kiro.admin, 'balance').mockImplementationOnce(async () => {
      await gate.promise;
      return { ...first, used: 99 };
    });
    const pending = h.kiro.balance(id);
    try {
      const job = h.kiro.startLogin({ accountId: id, method: 'apiKey', apiKey: 'ksk_balance_second_001' });
      expect(h.kiro.cachedBalance(id)).toBeNull();
      await expect(h.kiro.balance(id)).rejects.toMatchObject({ status: 409, message: '账号状态已变化' });
      await h.kiro.login.waitForLogin();
      expect(h.kiro.getLogin(job.loginId).status).toBe('done');
      expect(h.store.accountDb.get(key)!.generation).toBe(generation + 1);
      expect(h.kiro.cachedBalance(id)).toBeNull();
      query.mockResolvedValueOnce(next);
      await expect(h.kiro.balance(id)).resolves.toEqual(next);
    } finally {
      gate.resolve();
      await expect(pending).rejects.toMatchObject({ status: 409, message: '账号状态已变化' });
    }
    expect(h.kiro.cachedBalance(id)).toEqual(next);
    query.mockRejectedValueOnce(new Error('模拟查询失败'));
    await expect(h.kiro.balance(id)).rejects.toThrow('模拟查询失败');
    expect(h.kiro.cachedBalance(id)).toEqual(next);
    expect(query).toHaveBeenCalledTimes(3);
    await h.kiro.dispose();
  });

  it('额度：未注入代次仍兼容旧调用，失败保留缓存，移除清空', async () => {
    const h = makeHarness({ withoutGeneration: true });
    h.server.balance.nextResetAt = 0;
    const { id, dir } = await loginApiKey(h, 'ksk_balance_no_hook');
    const first = await h.kiro.balance(id);
    expect(first.used).toBe(12.5);
    expect(h.kiro.cachedBalance(id)).toEqual(first);
    expect(h.kiro.currentBalance(id)).toBeNull();
    h.server.balanceFail = () => true;
    await expect(h.kiro.balance(id)).rejects.toMatchObject({ status: 502 });
    expect(h.kiro.cachedBalance(id)).toEqual(first);
    await h.kiro.removeAccount(id, dir);
    expect(h.kiro.cachedBalance(id)).toBeNull();
    await h.kiro.dispose();
  });

  it('额度：登录期间隐藏，取消后恢复同代缓存', async () => {
    const h = makeHarness();
    h.server.balance.nextResetAt = 0;
    const { id, dir } = await loginApiKey(h, 'ksk_balance_old_001');
    const first = await h.kiro.balance(id);
    expect(h.kiro.cachedBalance(id)).toEqual(first);
    expect(h.kiro.currentBalance(id)?.value).toEqual(first);
    const job = h.kiro.startLogin({ accountId: id, method: 'apiKey', apiKey: 'ksk_balance_old_002' });
    expect(h.kiro.cachedBalance(id)).toBeNull();
    expect(h.kiro.currentBalance(id)).toBeNull();
    h.kiro.cancelLogin(job.loginId);
    await h.kiro.login.waitForLogin();
    expect(h.kiro.getLogin(job.loginId).status).toBe('failed');
    expect(h.kiro.cachedBalance(id)).toEqual(first);
    await h.kiro.removeAccount(id, dir);
    expect(h.kiro.cachedBalance(id)).toBeNull();
    await h.kiro.dispose();
  });

  it.each(['手动增代', '停用', '移除', '关闭'])('额度：%s 后拒绝在途旧值，读取不发起新请求', async reason => {
    const h = makeHarness();
    h.server.balance.nextResetAt = 0;
    const { id, dir } = await loginApiKey(h, 'ksk_balance_current_001');
    const key = { family: 'claude' as const, id };
    const first = await h.kiro.balance(id);
    const gate = deferred();
    const query = vi.spyOn(h.kiro.admin, 'balance').mockImplementationOnce(async () => {
      await gate.promise;
      return first;
    });
    const pending = h.kiro.balance(id);
    if (reason === '手动增代') h.store.accountDb.write([{ op: 'invalidate', key }]);
    if (reason === '停用') h.store.accountDb.write([{ op: 'patch', key, patch: { disabled: true } }]);
    if (reason === '移除') await h.kiro.removeAccount(id, dir);
    if (reason === '关闭') await h.kiro.dispose();
    expect(h.kiro.cachedBalance(id)).toBeNull();
    expect(h.kiro.currentBalance(id)).toBeNull();
    gate.resolve();
    await expect(pending).rejects.toMatchObject({ status: 409, message: '账号状态已变化' });
    if (reason === '停用' || reason === '关闭') {
      await expect(h.kiro.balance(id)).rejects.toMatchObject({ status: 409, message: '账号状态已变化' });
    }
    expect(h.kiro.cachedBalance(id)).toBeNull();
    expect(query).toHaveBeenCalledOnce();
    await h.kiro.dispose();
  });

  it('邮箱：查额度时从服务同步进账号，列表显示为标题并刷新；读不到时保留旧值', async () => {
    const h = makeHarness();
    const { id, dir } = await loginApiKey(h, 'ksk_valid_key_001');
    expect(h.accounts.list().list.find((x) => x.id === id)!.name).toBe('Kiro');
    await h.kiro.loadCredentials();
    const before = h.changes.length;

    const cred = [...h.server.creds.values()][0]!;
    cred.email = 'kiro.user@example.com';
    await h.kiro.balance(id);
    expect((readApiConfig(dir)!.kiro as { email?: string }).email).toBe('kiro.user@example.com');
    const entry = h.accounts.list().list.find((x) => x.id === id)!;
    expect(entry.name).toBe('kiro.user@example.com');
    expect(entry.kiro?.email).toBe('kiro.user@example.com');
    expect(h.changes.slice(before)).toEqual([{ notify: 'refresh' }]);

    // 没变化不再通知；服务里暂时没有邮箱时保留旧值
    await h.kiro.balance(id);
    delete cred.email;
    await h.kiro.balance(id);
    expect(h.changes.length).toBe(before + 1);
    expect((readApiConfig(dir)!.kiro as { email?: string }).email).toBe('kiro.user@example.com');
    await h.kiro.dispose();
  });

  it('额度查询失败返回脱敏的 502', async () => {
    const h = makeHarness();
    const { id } = await loginApiKey(h, 'ksk_valid_key_001');
    h.server.balanceFail = () => true;
    const err = await h.kiro.balance(id).catch((e: Error & { status?: number }) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as { status?: number }).status).toBe(502);
    expect((err as Error).message).not.toContain('ksk_leaked_secret_xyz');
    await h.kiro.dispose();
  });

  it('刷新模型：有变化时写回映射并通知；无变化不通知；拉取失败保留旧映射', async () => {
    const h = makeHarness();
    const { id, dir } = await loginApiKey(h, 'ksk_valid_key_001');
    const first = storedApi(h, id).models;
    expect(readApiConfig(dir)!.models).toBeUndefined();
    expect(await h.kiro.refreshModels(id)).toBe(false);
    expect(h.modelsChanged).toEqual([]);

    h.server.models = ['claude-sonnet-4-5', 'claude-sonnet-4-6', 'claude-sonnet-4-6-thinking', 'claude-fable-5-1', 'claude-opus-4-5'];
    expect(await h.kiro.refreshModels(id)).toBe(true);
    expect(h.modelsChanged).toEqual([id]);
    expect(storedApi(h, id).models).toEqual({
      alias: { opus: { id: 'claude-opus-4-5' }, sonnet: { id: 'claude-sonnet-4-6' }, fable: { id: 'claude-fable-5-1' } },
      extra: [{ id: 'claude-sonnet-4-5' }],
    });

    const second = storedApi(h, id).models;
    h.server.modelsStatus = 500;
    h.server.models = ['claude-haiku-4-5'];
    expect(await h.kiro.refreshModels(id)).toBe(false);
    expect(storedApi(h, id).models).toEqual(second);
    expect(second).not.toEqual(first);
    expect(h.logs.some((l) => l.includes('刷新 Kiro 模型列表失败'))).toBe(true);
    expect(h.modelsChanged).toEqual([id]);
    await h.kiro.dispose();
  });

  it.each(['手工映射', '移除', '停用', '代次变化'])('后台模型请求晚于%s返回时拒绝覆盖且不通知', async reason => {
    const h = makeHarness();
    const { id } = await loginApiKey(h, 'ksk_first_key_001');
    const key = { family: 'claude' as const, id };
    const old = storedApi(h, id).models;
    const custom = { alias: { opus: { id: 'custom' } } };
    h.server.models = ['claude-sonnet-5'];
    const gate = deferred();
    const entered = deferred();
    h.server.beforeModels = () => { entered.resolve(); return gate.promise; };
    const request = h.kiro.refreshModels(id);
    await entered.promise;
    try {
      if (reason === '手工映射') await h.accounts.saveModelMap(id, custom);
      if (reason === '移除') await h.accounts.remove(id);
      if (reason === '停用') h.store.accountDb.write([{ op: 'patch', key, patch: { disabled: true } }]);
      if (reason === '代次变化') h.store.accountDb.write([{ op: 'invalidate', key }]);
    } finally {
      gate.resolve();
    }
    expect(await request).toBe(false);
    expect(h.modelsChanged).toEqual([]);
    expect(storedApi(h, id).models).toEqual(reason === '手工映射' ? custom : old);
    await h.kiro.dispose();
  });

  it('映射候选取消传到 Kiro 模型请求', async () => {
    const h = makeHarness();
    const gate = deferred(), entered = deferred(), controller = new AbortController();
    try {
      const { id } = await loginApiKey(h, 'ksk_valid_key_001');
      let network: AbortSignal | null | undefined;
      h.server.beforeModels = signal => {
        network = signal;
        entered.resolve();
        return new Promise<void>((resolve, reject) => {
          signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
          void gate.promise.then(resolve);
        });
      };
      const request = h.accounts.modelMapOptions(id, controller.signal).catch(() => null);
      await entered.promise;
      controller.abort();
      expect(network?.aborted).toBe(true);
      expect(await request).toBeNull();
    } finally { gate.resolve(); await h.kiro.dispose(); }
  });

  it('自定义映射：保存后标记自定义、刷新不覆盖、列表带出；空映射 400、忙会话 409；恢复自动后重新拉取', async () => {
    const runningMap = new Map<string, number>();
    const h = makeHarness({ runningMap });
    const { id, dir } = await loginApiKey(h, 'ksk_valid_key_001');

    h.server.models = ['claude-opus-5.5', 'claude-sonnet-5.5', 'glm-5'];
    const listing = await h.kiro.modelList(id);
    expect(listing.models).toEqual(['claude-opus-5-5', 'claude-sonnet-5-5', 'glm-5']);

    const custom = { alias: { opus: { id: 'claude-opus-4-8' } }, extra: [{ id: 'glm-5' }] };
    await h.accounts.saveModelMap(id, custom);
    expect(storedApi(h, id)).toMatchObject({ models: custom, modelsCustom: true });
    expect(readApiConfig(dir)!.modelsCustom).toBeUndefined();
    expect(h.changes.at(-1)).toEqual({ reset: id, notify: 'refresh' });
    expect(h.accounts.list().list.find((x) => x.id === id)!.kiro).toMatchObject({ models: custom, modelsCustom: true });
    expect(h.accounts.list().list.find((x) => x.id === id)!.modelMap).toEqual({ custom: true, autoUpdates: true, source: 'kiro' });

    expect(await h.kiro.refreshModels(id)).toBe(false);
    expect(storedApi(h, id).models).toEqual(custom);

    await expect(h.accounts.saveModelMap(id, {})).rejects.toMatchObject({ status: 400 });
    runningMap.set(id, 1);
    await expect(h.accounts.saveModelMap(id, null)).rejects.toMatchObject({ status: 409 });
    expect(storedApi(h, id).modelsCustom).toBe(true);
    runningMap.delete(id);

    await h.accounts.saveModelMap(id, null);
    const auto = storedApi(h, id);
    expect(auto.modelsCustom).toBeUndefined();
    expect(auto.models).toEqual({
      alias: { opus: { id: 'claude-opus-5-5' }, sonnet: { id: 'claude-sonnet-5-5' } },
      extra: [{ id: 'glm-5' }],
    });
    await h.kiro.dispose();
  });
});

describe('随 cosyee 启动与账号凭据状态', () => {
  it('不能从本机联网时：余额、模型和重新登录报原因且不发请求，新增账号不受影响', async () => {
    let blocked: string | undefined;
    const h = makeHarness({ hostBlocked: () => blocked });
    try {
      const { id } = await loginApiKey(h, 'ksk_gate_one_1234567890');
      blocked = '这个账号在虚拟机里运行';
      const denied = { status: 409, message: blocked };
      const fetch = vi.spyOn(h.server, 'fetch');
      await expect(h.kiro.balance(id)).rejects.toMatchObject(denied);
      await expect(h.kiro.modelList(id)).rejects.toMatchObject(denied);
      await expect(Promise.resolve().then(() => h.kiro.refreshModels(id))).rejects.toMatchObject(denied);
      expect(() => h.kiro.startLogin({ method: 'apiKey', apiKey: 'ksk_gate_two_1234567890', accountId: id })).toThrow(blocked);
      expect(fetch).not.toHaveBeenCalled();
      expect((await loginApiKey(h, 'ksk_gate_new_1234567890')).id).not.toBe(id);
      blocked = undefined;
      expect((await h.kiro.modelList(id)).models.length).toBeGreaterThan(0);
    } finally {
      await h.kiro.dispose();
    }
  });


  it('init：没有本机账号不启动 kiro.rs；本机登录后可管理，手动停止后 init 不启动', async () => {
    const h = makeHarness();
    h.kiro.init();
    await new Promise((r) => setTimeout(r, 20));
    expect(h.spawned).toHaveLength(0);
    await loginApiKey(h, 'ksk_local_init_001');
    expect(h.spawned.length).toBe(1);
    expect(h.kiro.componentService()).toMatchObject({ state: 'ready', enabled: true, accounts: { total: 1 } });
    await h.kiro.stopService(false);
    await h.kiro.dispose();

    const h2 = makeHarness();
    h2.kiro.init();
    await new Promise((r) => setTimeout(r, 20));
    expect(h2.spawned.length).toBe(0);
    expect(h2.kiro.componentService().state).toBe('stopped');
    await h2.kiro.startService();
    expect(h2.spawned.length).toBe(1);
    await h2.kiro.dispose();
  });

  it('纯内存展示不查库、不读文件、不调旧接口、不补查；原址与凭据独立过期', async () => {
    const h = makeHarness();
    const { id, dir } = await loginApiKey(h, 'ksk_runtime_test_001');
    const generation = h.store.accountDb.get({ family: 'claude', id })!.generation;
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    try {
      const start = Date.now();
      h.runtimeChanged.mockClear();
      h.kiro.noteAccountConfig(id, dir, generation, false);
      h.kiro.noteAccountConfig(id, dir, generation, false);
      expect(h.runtimeChanged.mock.calls).toEqual([[[{ id, generation }]]]);
      await h.kiro.loadCredentials();
      const calls = h.server.calls.length;
      const timers = vi.getTimerCount();
      const spies = [vi.spyOn(fs, 'readFileSync'), vi.spyOn(h.store.accountDb, 'get'), vi.spyOn(h.accounts, 'listKiroAccounts'),
        vi.spyOn(h.kiro, 'accountState'), vi.spyOn(h.kiro, 'loadCredentials'), vi.spyOn(h.kiro.admin, 'listCredentials')];
      const initial = h.kiro.peekAccountState(id, generation);
      const other = h.kiro.peekAccountState(id, generation + 1);
      vi.setSystemTime(start + 30_000);
      const stale = h.kiro.peekAccountState(id, generation);
      const counts = spies.map(s => s.mock.calls.length);
      for (const spy of spies) spy.mockRestore();
      expect(counts).toEqual([0, 0, 0, 0, 0, 0]);
      expect(vi.getTimerCount()).toBe(timers);
      expect(initial).toEqual({ proxy: 'ready', credential: 'ok', legacy: false });
      expect(other).toEqual({ proxy: 'ready', credential: 'unknown' });
      expect(stale).toEqual({ proxy: 'ready', credential: 'unknown', legacy: false, lastCredential: { state: 'ok', at: start } });
      h.kiro.noteAccountConfig(id, dir, generation, false);
      expect(h.kiro.peekAccountState(id, generation)).toEqual(stale);
      expect(h.server.calls).toHaveLength(calls);
      vi.setSystemTime(start + 30_000 + OBSERVATION_TTL_MS);
      expect(h.kiro.peekAccountState(id, generation)).toEqual(other);
      await h.kiro.loadCredentials();
      expect(h.kiro.peekAccountState(id, generation)).toEqual(initial);
      h.kiro.noteAccountConfig(id, dir, generation, false);
      expect(h.kiro.peekAccountState(id, generation)).toEqual(initial);
    } finally {
      vi.useRealTimers();
      await h.kiro.dispose();
    }
  });

  it('同一批只保留一个到期通知，刷新替换旧定时器，过期不触发读盘、查库或请求', async () => {
    const h = makeHarness();
    const a = await loginApiKey(h, 'ksk_expiry_a_001');
    const b = await loginApiKey(h, 'ksk_expiry_b_001');
    const targets = [a, b].map(({ id }) => ({ id, generation: h.store.accountDb.get({ family: 'claude', id })!.generation }));
    const [first, second] = [...h.server.creds.values()];
    first!.disabled = true;
    first!.disabledReason = 'QuotaExceeded';
    second!.disabled = true;
    second!.disabledReason = 'TooManyFailures';
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    try {
      const timers = vi.getTimerCount();
      await h.kiro.loadCredentials();
      expect(vi.getTimerCount()).toBe(timers + 1);
      await vi.advanceTimersByTimeAsync(1000);
      const at = Date.now();
      h.runtimeChanged.mockClear();
      await h.kiro.loadCredentials();
      expect(vi.getTimerCount()).toBe(timers + 1);
      const calls = h.server.calls.length;
      const spies = [vi.spyOn(fs, 'readFileSync'), vi.spyOn(h.store.accountDb, 'get'), vi.spyOn(h.accounts, 'listKiroAccounts'),
        vi.spyOn(h.kiro, 'loadCredentials'), vi.spyOn(h.kiro.admin, 'listCredentials')];
      try {
        await vi.advanceTimersByTimeAsync(29_999);
        expect(h.runtimeChanged).not.toHaveBeenCalled();
        expect(h.kiro.peekAccountState(a.id, targets[0]!.generation)).toEqual({ proxy: 'ready', legacy: false, credential: 'quota' });
        await vi.advanceTimersByTimeAsync(1);
        expect(h.runtimeChanged).toHaveBeenCalledOnce();
        expect(new Set(h.runtimeChanged.mock.calls[0]![0])).toEqual(new Set(targets));
        for (const [i, target] of targets.entries()) {
          expect(h.kiro.peekAccountState(target.id, target.generation)).toEqual({ proxy: 'ready', legacy: false,
            credential: 'unknown', lastCredential: { state: i === 0 ? 'quota' : 'disabled', at } });
        }
        await vi.advanceTimersByTimeAsync(OBSERVATION_TTL_MS - 30_001);
        expect(h.runtimeChanged).toHaveBeenCalledOnce();
        expect(vi.getTimerCount()).toBe(timers + 1);
        await vi.advanceTimersByTimeAsync(1);
        expect(h.runtimeChanged).toHaveBeenCalledTimes(2);
        expect(new Set(h.runtimeChanged.mock.calls[1]![0])).toEqual(new Set(targets));
        for (const target of targets) {
          expect(h.kiro.peekAccountState(target.id, target.generation)).toEqual({ proxy: 'ready', credential: 'unknown' });
        }
        await vi.advanceTimersByTimeAsync(OBSERVATION_TTL_MS);
        expect(h.runtimeChanged).toHaveBeenCalledTimes(2);
        expect(h.server.calls).toHaveLength(calls);
        expect(vi.getTimerCount()).toBe(timers);
        for (const spy of spies) expect(spy).not.toHaveBeenCalled();
      } finally {
        for (const spy of spies) spy.mockRestore();
      }
    } finally {
      await h.kiro.dispose();
      vi.useRealTimers();
    }
  });

  it('单目标重复确认只延长原址，不改变凭据时间；旧版到期、失效与移除共用一个定时器', async () => {
    const h = makeHarness();
    const a = await loginApiKey(h, 'ksk_expiry_note_a');
    const b = await loginApiKey(h, 'ksk_expiry_note_b');
    const ga = h.store.accountDb.get({ family: 'claude', id: a.id })!.generation;
    const gb = h.store.accountDb.get({ family: 'claude', id: b.id })!.generation;
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    try {
      const timers = vi.getTimerCount();
      const at = Date.now();
      await h.kiro.loadCredentials();
      h.kiro.noteAccountConfig(b.id, b.dir, gb, true);
      h.runtimeChanged.mockClear();
      await vi.advanceTimersByTimeAsync(30_000);
      expect(h.runtimeChanged.mock.calls).toEqual([[[{ id: a.id, generation: ga }]]]);
      h.kiro.noteAccountConfig(a.id, a.dir, ga, false);
      await vi.advanceTimersByTimeAsync(1000);
      h.kiro.noteAccountConfig(a.id, a.dir, ga, false);
      expect(h.runtimeChanged).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(timers + 1);
      await vi.advanceTimersByTimeAsync(OBSERVATION_TTL_MS - 31_000);
      expect(h.runtimeChanged.mock.calls[1]).toEqual([[{ id: b.id, generation: gb }]]);
      expect(h.kiro.peekAccountState(b.id, gb)).toEqual({ proxy: 'ready', credential: 'unknown' });
      await vi.advanceTimersByTimeAsync(30_999);
      expect(h.runtimeChanged).toHaveBeenCalledTimes(2);
      expect(h.kiro.peekAccountState(a.id, ga)).toEqual({ proxy: 'ready', legacy: false, credential: 'unknown',
        lastCredential: { state: 'ok', at } });
      await vi.advanceTimersByTimeAsync(1);
      expect(h.runtimeChanged.mock.calls[2]).toEqual([[{ id: a.id, generation: ga }]]);
      expect(h.kiro.peekAccountState(a.id, ga)).toEqual({ proxy: 'ready', credential: 'unknown' });
      expect(vi.getTimerCount()).toBe(timers);
      h.kiro.noteAccountConfig(a.id, a.dir, ga, false);
      expect(h.kiro.peekAccountState(a.id, ga).credential).toBe('unknown');
      h.kiro.noteAccountConfig(b.id, b.dir, gb, true);
      h.kiro.noteAccountConfig(b.id, b.dir, gb, undefined);
      await h.kiro.removeAccount(a.id, a.dir);
      expect(vi.getTimerCount()).toBe(timers);
      h.runtimeChanged.mockClear();
      await vi.advanceTimersByTimeAsync(OBSERVATION_TTL_MS);
      expect(h.runtimeChanged).not.toHaveBeenCalled();
    } finally {
      await h.kiro.dispose();
      vi.useRealTimers();
    }
  });

  it('已有刷新失败只保留先前事实和时间，代理换代与关停撤下历史并取消到期通知', async () => {
    const h = makeHarness();
    const { id, dir } = await loginApiKey(h, 'ksk_expiry_c_001');
    const generation = h.store.accountDb.get({ family: 'claude', id })!.generation;
    const peek = () => h.kiro.peekAccountState(id, generation);
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    try {
      const timers = vi.getTimerCount();
      const at = Date.now();
      await h.kiro.loadCredentials();
      await vi.advanceTimersByTimeAsync(500);
      h.server.credentialList = () => 503;
      h.runtimeChanged.mockClear();
      await h.kiro.loadCredentials();
      const stale = { proxy: 'ready', legacy: false, credential: 'unknown', lastCredential: { state: 'ok', at } };
      expect(peek()).toEqual(stale);
      expect(h.kiro.accountState(id, dir).credential).toBe('unknown');
      expect(vi.getTimerCount()).toBe(timers + 1); // 只剩原址到期
      await vi.advanceTimersByTimeAsync(31_000);
      await h.kiro.loadCredentials();
      expect(peek()).toEqual(stale);
      expect(h.runtimeChanged.mock.calls).toEqual([[[{ id, generation }]]]);
      expect(h.kiro.peekAccountState(id, generation + 1).lastCredential).toBeUndefined();
      expect(h.kiro.peekAccountState('other', generation).lastCredential).toBeUndefined();
      await h.kiro.proxy.stop();
      expect(peek()).toEqual({ proxy: 'stopped', legacy: false, credential: 'unknown' });
      h.server.credentialList = undefined;
      await h.kiro.proxy.start();
      expect(peek()).toEqual({ proxy: 'ready', legacy: false, credential: 'unknown' });
      await h.kiro.loadCredentials();
      expect(peek()).toEqual({ proxy: 'ready', legacy: false, credential: 'ok' });
      await h.kiro.dispose();
      expect(peek()).toEqual({ proxy: 'stopped', credential: 'unknown' });
      expect(vi.getTimerCount()).toBe(timers);
      h.runtimeChanged.mockClear();
      await vi.advanceTimersByTimeAsync(OBSERVATION_TTL_MS);
      expect(h.runtimeChanged).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
      await h.kiro.dispose();
    }
  });

  it('重登提交即撤下设备码与旧代事实，不额外读取全表；仅下一次已有刷新能确认新代', async () => {
    const gate = deferred();
    const entered = deferred();
    const h = makeHarness({ fetch: async input => {
      const url = String(input);
      if (url.endsWith('/client/register')) return Response.json({ clientId: 'mock', clientSecret: 'mock' });
      if (url.endsWith('/device_authorization')) return Response.json({
        deviceCode: 'mock', userCode: 'test-code', verificationUriComplete: 'https://example.test/device?user_code=test-code',
      });
      if (url.endsWith('/token')) return Response.json({ refreshToken: 'synthetic' });
      throw new Error('unexpected request');
    } });
    const { id, dir } = await loginApiKey(h, 'ksk_relogin_expiry_001');
    const key = { family: 'claude' as const, id };
    const generation = h.store.accountDb.get(key)!.generation;
    await h.kiro.loadCredentials();
    expect(h.kiro.peekAccountState(id, generation).credential).toBe('ok');
    const list = vi.spyOn(h.kiro.admin, 'listCredentials');
    const scan = vi.spyOn(h.accounts, 'listKiroAccounts');
    expect(list).not.toHaveBeenCalled();
    expect(scan).not.toHaveBeenCalled();
    h.server.beforeCredentialDelete = () => { entered.resolve(); return gate.promise; };
    const job = h.kiro.startLogin({ method: 'builderId', accountId: id });
    try {
      await entered.promise;
      const done = h.kiro.getLogin(job.loginId);
      expect(done).toMatchObject({ status: 'done', url: null, userCode: null });
      expect(h.kiro.login.currentLogin()).toEqual(done);
      expect(h.kiro.isLoggingIn(id)).toBe(true);
      expect(h.kiro.peekAccountState(id, generation + 1)).toEqual({ proxy: 'ready', credential: 'unknown' });
    } finally {
      gate.resolve();
      await h.kiro.login.waitForLogin();
    }
    const next = h.store.accountDb.get(key)!.generation;
    expect(next).toBe(generation + 1);
    expect(list).toHaveBeenCalledOnce(); // 重登原有的 credentialEmail 核验
    expect(scan).not.toHaveBeenCalled();
    expect(h.kiro.peekAccountState(id, generation)).toEqual({ proxy: 'ready', credential: 'unknown' });
    expect(h.kiro.peekAccountState(id, next)).toEqual({ proxy: 'ready', credential: 'unknown' });
    expect(h.kiro.accountState(id, dir).credential).toBe('unknown');
    h.kiro.noteAccountConfig(id, dir, next, false);
    expect(h.kiro.peekAccountState(id, next)).toEqual({ proxy: 'ready', credential: 'unknown', legacy: false });
    expect(list).toHaveBeenCalledOnce();
    expect(scan).not.toHaveBeenCalled();
    await h.kiro.loadCredentials();
    expect(list).toHaveBeenCalledTimes(2);
    expect(scan).toHaveBeenCalledOnce();
    expect(h.kiro.peekAccountState(id, next)).toEqual({ proxy: 'ready', credential: 'ok', legacy: false });
    await h.kiro.dispose();
  });

  it('单目标观察旧端口、文件缺失和恢复只更新原址，不查 Admin、不扫目录', async () => {
    const h = makeHarness();
    const id = 'legacy88';
    const dir = makeLegacyAccount(h, id, null);
    const file = path.join(dir, 'cosyee-api.json');
    const original = fs.readFileSync(file);
    const generation = h.store.accountDb.get({ family: 'claude', id })!.generation;
    const scan = vi.spyOn(h.accounts, 'listKiroAccounts');
    const observe = () => h.accounts.observeStatus(id, generation, new AbortController().signal);
    await observe();
    expect(h.kiro.peekAccountState(id, generation)).toEqual({ proxy: 'stopped', credential: 'unknown', legacy: true });
    await observe();
    expect(h.runtimeChanged).toHaveBeenCalledTimes(1);
    fs.unlinkSync(file);
    await observe();
    expect(h.kiro.peekAccountState(id, generation)).toEqual({ proxy: 'stopped', credential: 'unknown' });
    fs.writeFileSync(file, original);
    await observe();
    expect(h.kiro.peekAccountState(id, generation).legacy).toBe(true);
    expect(h.runtimeChanged.mock.calls).toEqual(Array(3).fill([[{ id, generation }]]));
    expect(scan).not.toHaveBeenCalled();
    expect(h.server.calls).toHaveLength(0);
    await h.kiro.dispose();
  });

  it('Admin 暂不可用或错误形状不沿用成功状态，不把失败当作 missing', async () => {
    const h = makeHarness();
    const { id, dir } = await loginApiKey(h, 'ksk_runtime_test_004');
    const generation = h.store.accountDb.get({ family: 'claude', id })!.generation;
    h.kiro.noteAccountConfig(id, dir, generation, false);
    await h.kiro.loadCredentials();
    expect(h.kiro.peekAccountState(id, generation).credential).toBe('ok');
    h.runtimeChanged.mockClear();
    h.server.credentialList = () => 503;
    await h.kiro.loadCredentials();
    expect(h.kiro.peekAccountState(id, generation).credential).toBe('unknown');
    h.server.credentialList = rows => { rows[0]!.disabled = 'bad'; };
    await h.kiro.loadCredentials();
    expect(h.kiro.peekAccountState(id, generation).credential).toBe('unknown');
    h.server.credentialList = rows => { rows[0]!.groups = [id, 'extra']; };
    await h.kiro.loadCredentials();
    expect(h.kiro.peekAccountState(id, generation).credential).toBe('unknown');
    expect(h.runtimeChanged.mock.calls).toEqual([[[{ id, generation }]]]);
    await h.kiro.dispose();
  });

  it('换代旧观察不能覆盖新原址，旧版和失效后不能复活同代旧凭据', async () => {
    const h = makeHarness();
    const { id, dir } = await loginApiKey(h, 'ksk_runtime_test_002');
    const key = { family: 'claude' as const, id };
    const generation = h.store.accountDb.get(key)!.generation;
    h.kiro.noteAccountConfig(id, dir, generation, false);
    await h.kiro.loadCredentials();
    h.store.accountDb.write([{ op: 'invalidate', key }]);
    const next = h.store.accountDb.get(key)!.generation;
    expect(next).toBeGreaterThan(generation);
    h.kiro.noteAccountConfig(id, dir, next, true);
    h.runtimeChanged.mockClear();
    h.kiro.noteAccountConfig(id, dir, generation, false);
    expect(h.runtimeChanged).not.toHaveBeenCalled();
    expect(h.kiro.peekAccountState(id, next)).toEqual({ proxy: 'ready', legacy: true, credential: 'unknown' });
    expect(h.kiro.peekAccountState(id, generation).legacy).toBeUndefined();
    h.kiro.noteAccountConfig(id, dir, next, false);
    expect(h.kiro.peekAccountState(id, next).credential).toBe('unknown');
    await h.kiro.loadCredentials();
    expect(h.kiro.peekAccountState(id, next).credential).toBe('ok');
    h.kiro.noteAccountConfig(id, dir, next, undefined);
    expect(h.kiro.peekAccountState(id, next)).toEqual({ proxy: 'ready', credential: 'unknown' });
    h.kiro.noteAccountConfig(id, dir, next, false);
    expect(h.kiro.peekAccountState(id, next).credential).toBe('unknown');
    await h.kiro.dispose();
  });

  it.each(['换代', '停用', '原址失效', '目录变化', '移除', '停机', '重启', '关闭', '超时', '正在重登'])(
    'Admin 挂起期间%s：迟到响应不写入也不通知', async reason => {
      const h = makeHarness();
      const { id, dir } = await loginApiKey(h, 'ksk_runtime_test_003');
      const key = { family: 'claude' as const, id };
      const generation = h.store.accountDb.get(key)!.generation;
      h.kiro.noteAccountConfig(id, dir, generation, false);
      const gate = deferred();
      const list = vi.spyOn(h.kiro.admin, 'listCredentials').mockImplementationOnce(async () => {
        await gate.promise;
        return [{ id: [...h.server.creds.keys()][0], groups: [id], disabled: true, disabledReason: 'QuotaExceeded' }];
      });
      const pending = h.kiro.loadCredentials();
      expect(h.kiro.loadCredentials()).toBe(pending);
      const loginGate = deferred();
      try {
        if (reason === '正在重登') {
          h.server.beforeModels = () => loginGate.promise;
          h.kiro.startLogin({ accountId: id, method: 'apiKey', apiKey: 'ksk_runtime_relogin_001' });
          expect(h.kiro.isLoggingIn(id)).toBe(true);
        }
        if (reason === '换代') h.store.accountDb.write([{ op: 'invalidate', key }]);
        if (reason === '停用') h.store.accountDb.write([{ op: 'patch', key, patch: { disabled: true } }]);
        if (reason === '原址失效') {
          h.kiro.noteAccountConfig(id, dir, generation, undefined);
          h.kiro.noteAccountConfig(id, dir, generation, false);
        }
        if (reason === '目录变化') vi.spyOn(h.accounts, 'existingKiroDir').mockReturnValueOnce(path.join(tmp, 'other'));
        if (reason === '移除') await h.kiro.removeAccount(id, dir);
        if (reason === '停机') await h.kiro.proxy.stop();
        if (reason === '重启') await h.kiro.restartService(true);
        if (reason === '关闭') await h.kiro.dispose();
        if (reason === '超时') vi.useFakeTimers({ toFake: ['Date'] }).setSystemTime(Date.now() + 31_000);
        h.runtimeChanged.mockClear();
        gate.resolve();
        await pending;
        expect(h.runtimeChanged).not.toHaveBeenCalled();
        expect(list).toHaveBeenCalledTimes(reason === '重启' ? 2 : 1);
        expect(h.kiro.peekAccountState(id, generation).credential).toBe(reason === '重启' ? 'ok' : 'unknown');
        if (reason === '关闭') {
          h.kiro.noteAccountConfig(id, dir, generation, false);
          await h.kiro.loadCredentials();
          expect(h.kiro.peekAccountState(id, generation)).toEqual({ proxy: 'stopped', credential: 'unknown' });
          expect(h.runtimeChanged).not.toHaveBeenCalled();
          expect(list).toHaveBeenCalledTimes(1);
        }
      } finally {
        gate.resolve();
        await pending;
        loginGate.resolve();
        await h.kiro.login.waitForLogin();
        vi.useRealTimers();
        await h.kiro.dispose();
      }
    },
  );

  it('凭据状态：QuotaExceeded → quota，其它禁用 → disabled，服务里没有 → missing；变化时刷新账号列表', async () => {
    const h = makeHarness();
    const a = await loginApiKey(h, 'ksk_state_a_0001', 'A');
    const b = await loginApiKey(h, 'ksk_state_b_0001', 'B');
    const c = await loginApiKey(h, 'ksk_state_c_0001', 'C');
    const d = await loginApiKey(h, 'ksk_state_d_0001', 'D');
    const credOf = (dir: string) => h.server.creds.get((readApiConfig(dir)!.kiro as { credentialId: number }).credentialId)!;
    credOf(b.dir).disabled = true;
    credOf(b.dir).disabledReason = 'QuotaExceeded';
    credOf(c.dir).disabled = true;
    credOf(c.dir).disabledReason = 'TooManyFailures';
    h.server.creds.delete((readApiConfig(d.dir)!.kiro as { credentialId: number }).credentialId);

    const targets = [a, b, c, d].map(({ id, dir }) => {
      const generation = h.store.accountDb.get({ family: 'claude', id })!.generation;
      h.kiro.noteAccountConfig(id, dir, generation, false);
      return { id, generation };
    });
    h.runtimeChanged.mockClear();
    h.changes.length = 0;
    await h.kiro.loadCredentials();
    expect(h.kiro.accountState(a.id, a.dir)).toMatchObject({ proxy: 'ready', credential: 'ok' });
    expect(h.kiro.accountState(b.id, b.dir)).toMatchObject({ credential: 'quota', credentialReason: 'QuotaExceeded' });
    expect(h.kiro.accountState(c.id, c.dir)).toMatchObject({ credential: 'disabled', credentialReason: 'TooManyFailures' });
    expect(h.kiro.accountState(d.id, d.dir)).toMatchObject({ credential: 'missing' });
    expect(h.kiro.componentService().accounts).toEqual({ total: 4, usable: 1 });
    expect(h.kiro.serviceStatus().usable).toBe(1);
    expect(h.runtimeChanged).toHaveBeenCalledTimes(1);
    expect(new Set(h.runtimeChanged.mock.calls[0]![0])).toEqual(new Set(targets));
    expect(targets.map(t => h.kiro.peekAccountState(t.id, t.generation).credential)).toEqual(['ok', 'quota', 'disabled', 'missing']);
    expect(h.changes).toHaveLength(0); // 不经邮箱更新通道

    const kb = h.accounts.list().list.find((x) => x.id === b.id)!;
    expect(kb.kiro).toMatchObject({ credential: 'quota', credentialReason: 'QuotaExceeded' });

    // 没变化时不再通知
    h.runtimeChanged.mockClear();
    h.changes.length = 0;
    await h.kiro.loadCredentials();
    expect(h.changes.length).toBe(0);
    expect(h.runtimeChanged).not.toHaveBeenCalled();
    credOf(b.dir).disabled = false;
    await h.kiro.loadCredentials();
    expect(h.runtimeChanged.mock.calls).toEqual([[[targets[1]]]]);

    // 服务停了：状态未知
    h.runtimeChanged.mockClear();
    await h.kiro.stopService(true);
    expect(h.runtimeChanged.mock.calls).toEqual([[]]);
    expect(h.kiro.peekAccountState(a.id, targets[0]!.generation)).toEqual({ proxy: 'stopped', credential: 'unknown', legacy: false });
    expect(h.kiro.accountState(a.id, a.dir)).toMatchObject({ proxy: 'stopped', credential: 'unknown' });
    await h.kiro.dispose();
  });
});

describe('旧格式（每账号一个进程）账号', () => {
  const idcCred = { authMethod: 'builder-id', refreshToken: 'legacy_rt_1', accessToken: 'legacy_at', clientId: 'legacy_cid', clientSecret: 'legacy_csec', region: 'us-east-1' };

  it('旧格式账号：额度查询提示重新登录；重新登录等同于重新添加并归档旧目录', async () => {
    const h = makeHarness();
    const dir = makeLegacyAccount(h, 'legacy2', idcCred, 'apiKey');
    await expect(h.kiro.balance('legacy2')).rejects.toThrow('请重新登录');

    const job = h.kiro.startLogin({ method: 'apiKey', accountId: 'legacy2', apiKey: 'ksk_relogin_legacy' });
    await h.kiro.login.waitForLogin();
    expect(h.kiro.getLogin(job.loginId).status).toBe('done');
    const api = readApiConfig(dir)!;
    expect('credentialId' in api.kiro!).toBe(true);
    expect(fs.existsSync(path.join(dir, 'kiro'))).toBe(false);
    expect(fs.existsSync(path.join(dir, 'kiro.migrated'))).toBe(true);
    expect([...h.server.creds.values()][0]!.body.kiroApiKey).toBe('ksk_relogin_legacy');
    await h.kiro.dispose();
  });

  it('移除尚未迁移的旧格式账号不碰服务', async () => {
    const h = makeHarness();
    const dir = makeLegacyAccount(h, 'legacy3', idcCred);
    await h.accounts.remove('legacy3');
    expect(fs.existsSync(dir)).toBe(true);
    expect(h.store.accountDb.get({ family: 'claude', id: 'legacy3' })!.removedAt).not.toBeNull();
    expect(h.server.calls).toEqual([]);
    await h.kiro.dispose();
  });
});

describe('HTTP /api/kiro 与 /api/components/kiro 路由（含 HTTP/1.0 无请求体、fromLocal 限制、服务启停）', () => {
  it('覆盖 kiro 端点与组件启停，HTTP/1.0 无 Origin 响应无 chunked/gzip，远程 403，忙会话 409', async () => {
    const h = makeHarness();
    // 先建一个 Kiro 账号
    const { id: accId } = await loginApiKey(h, 'ksk_http_test_001');

    const workspaces = new Workspaces(h.store);
    let port = 0;
    const handler = createHandler({
      port: () => port,
      version: '0.0.0-test',
      webDist: null,
      workspaces,
      sessions: {} as never,
      manager: { runningCount: () => 0 } as never,
      account: { get: async () => null },
      accounts: h.accounts,
      kiro: h.kiro,
      components: new ComponentUpdater({ adapters: [createKiroAdapter(h.kiro)], home: () => home }),
      usage: { get: async () => null },
      store: h.store,
      previews: {} as never,
      pins: {} as never,
      trash: {} as never,
      pricing: { table: () => ({ source: 'builtin', fetchedAt: 0, models: [] }) },
    });

    const srv = http.createServer((req, res) => { void handler(req, res); });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
    port = (srv.address() as AddressInfo).port;

    try {
      // 1. GET /api/kiro & GET /api/kiro/balance
      const stRes = await fetch(`http://127.0.0.1:${port}/api/kiro`);
      expect(stRes.status).toBe(200);
      const st = await stRes.json();
      expect(st.service.enabled).toBe(true);
      expect(st.service.accounts).toBe(1);

      const cachedBefore = await fetch(`http://127.0.0.1:${port}/api/kiro/balance?account=${accId}&cached=1`);
      expect(cachedBefore.status).toBe(200);
      expect(await cachedBefore.json()).toBeNull();

      const reset = Math.floor(Date.now() / 1000) + 3600.5;
      h.server.balance.nextResetAt = reset;
      const balRes = await fetch(`http://127.0.0.1:${port}/api/kiro/balance?account=${accId}`);
      expect(balRes.status).toBe(200);
      const bal = await balRes.json();

      const cachedAfter = await fetch(`http://127.0.0.1:${port}/api/kiro/balance?account=${accId}&cached=1`);
      expect(cachedAfter.status).toBe(200);
      expect(await cachedAfter.json()).toEqual(bal);
      expect(bal).toEqual({
        subscription: 'KIRO PRO',
        used: 12.5,
        limit: 500,
        resetsAt: reset * 1000,
      });
      h.server.balanceFail = () => true;
      expect((await fetch(`http://127.0.0.1:${port}/api/kiro/balance?account=${accId}`)).status).toBe(502);
      const afterFailure = await fetch(`http://127.0.0.1:${port}/api/kiro/balance?account=${accId}&cached=1`);
      expect(afterFailure.status).toBe(200);
      expect(await afterFailure.json()).toBeNull();
      expect(h.kiro.cachedBalance(accId)).toEqual(bal);
      h.server.balanceFail = () => { throw new Error('synthetic-transport /fake/private/file synthetic-response'); };
      const failed = await fetch(`http://127.0.0.1:${port}/api/kiro/balance?account=${accId}`);
      expect(failed.status).toBe(502);
      expect(await failed.json()).toEqual({ error: 'Kiro 额度查询失败' });
      h.server.balanceFail = () => false;

      // GET / POST /api/accounts/model-map：拉模型列表、保存自定义映射、缺参数 400、账号不存在 404
      expect((await fetch(`http://127.0.0.1:${port}/api/accounts/model-map`)).status).toBe(400);
      expect((await fetch(`http://127.0.0.1:${port}/api/accounts/model-map?account=nope`)).status).toBe(404);
      const ml = await fetch(`http://127.0.0.1:${port}/api/accounts/model-map?account=${accId}`);
      expect(ml.status).toBe(200);
      const mlBody = await ml.json();
      expect(Array.isArray(mlBody.models)).toBe(true);
      expect(mlBody.source).toEqual({ label: 'kiro.rs', autoUpdates: true });
      const post = (body: unknown) => fetch(`http://127.0.0.1:${port}/api/accounts/model-map`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      expect((await post({ account: accId })).status).toBe(400);
      const saved = await post({ account: accId, models: { alias: { opus: { id: 'claude-opus-4-8' } } } });
      expect(saved.status).toBe(200);
      expect(await saved.json()).toEqual({ ok: true });
      expect((await post({ account: accId, models: null })).status).toBe(200);

      // Google 登录：进度给出登录页与可粘贴标记；回调接口只回固定文案
      const kiroPost = (path: string, body: unknown) => fetch(`http://127.0.0.1:${port}/api/kiro/login${path}`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
      });
      const { loginId } = await (await kiroPost('', { method: 'google' })).json();
      await vi.waitFor(async () => {
        const login = await (await fetch(`http://127.0.0.1:${port}/api/kiro/login/${loginId}`)).json();
        expect(login).toMatchObject({ status: 'waiting', acceptsCallback: true, url: expect.stringMatching(/^https:\/\/app\.kiro\.dev\/signin\?/) });
      });
      const badCallback = await kiroPost(`/${loginId}/callback`, { url: 'https://evil.test/?code=code_secret' });
      expect(badCallback.status).toBe(400);
      expect(await badCallback.json()).toEqual({ error: '回调链接不合法，请粘贴浏览器地址栏里的完整链接' });
      expect((await kiroPost('/abc123/callback', { url: 'x' })).status).toBe(404);
      expect((await kiroPost(`/${loginId}/cancel`, {})).status).toBe(200);
      await h.kiro.login.waitForLogin();
      expect((await kiroPost(`/${loginId}/callback`, { url: 'x' })).status).toBe(404);

      // 2. 远程请求（带 Tailscale-User-Login 头）调 update 与 stop 返回 403；旧接口已删除
      expect((await fetch(`http://127.0.0.1:${port}/api/kiro/engine/build`, { method: 'POST' })).status).toBe(404);
      expect((await fetch(`http://127.0.0.1:${port}/api/kiro/service/stop`, { method: 'POST' })).status).toBe(404);
      const remoteBuild = await fetch(`http://127.0.0.1:${port}/api/components/kiro/update`, {
        method: 'POST',
        headers: { 'tailscale-user-login': 'alice@example.com' },
      });
      expect(remoteBuild.status).toBe(403);
      const remoteStop = await fetch(`http://127.0.0.1:${port}/api/components/kiro/stop`, {
        method: 'POST',
        headers: { 'tailscale-user-login': 'alice@example.com' },
      });
      expect(remoteStop.status).toBe(403);

      // 3. 有执行中 Kiro 会话时 stop 不带 force 返回 409 { error, running }
      h.runningMap.set(accId, 2);
      const busyStop = await fetch(`http://127.0.0.1:${port}/api/components/kiro/stop`, { method: 'POST' });
      expect(busyStop.status).toBe(409);
      const busyBody = await busyStop.json();
      expect(busyBody.running).toBe(2);

      // 4. 原生 TCP HTTP/1.0 POST /api/components/kiro/stop?force=1（Content-Length: 0、无 Origin）
      const rawResp = await new Promise<string>((resolve, reject) => {
        const sock = net.connect(port, '127.0.0.1', () => {
          sock.write(
            `POST /api/components/kiro/stop?force=1 HTTP/1.0\r\n` +
            `Host: 127.0.0.1:${port}\r\n` +
            `Content-Length: 0\r\n\r\n`,
          );
        });
        let data = '';
        sock.on('data', (c) => { data += c.toString('utf8'); });
        sock.on('end', () => resolve(data));
        sock.on('error', reject);
      });
      const [head, bodyText] = rawResp.split('\r\n\r\n');
      expect(head).toMatch(/^HTTP\/1\.1 200 OK/);
      expect(head!.toLowerCase()).not.toContain('transfer-encoding: chunked');
      expect(head!.toLowerCase()).not.toContain('content-encoding: gzip');
      expect(head!.toLowerCase()).toContain('content-length:');
      const parsed = JSON.parse(bodyText!);
      expect(parsed.id).toBe('kiro');
      expect(parsed.service).toMatchObject({ enabled: false, state: 'stopped' });
      h.runningMap.clear();

      // 5. POST /api/components/kiro/start 重新打开并启动服务，等就绪后返回；凭据状态读出来了
      const startRes = await fetch(`http://127.0.0.1:${port}/api/components/kiro/start`, { method: 'POST' });
      expect(startRes.status).toBe(200);
      const startBody = await startRes.json();
      expect(startBody.service).toMatchObject({ enabled: true, state: 'ready', accounts: { total: 1, usable: 1 } });
      const listed = await (await fetch(`http://127.0.0.1:${port}/api/components`)).json();
      expect(listed.list.map((c: { id: string }) => c.id)).toEqual(['kiro']);
      // GET /api/kiro 绝不包含 adminApiKey
      const cfg = readKiroServiceConfig(serviceDir())!;
      expect(JSON.stringify(startBody)).not.toContain(cfg.adminApiKey);
      expect(JSON.stringify(startBody)).not.toContain(cfg.apiKey);

      // 6. POST /api/kiro/service/admin：带 Origin 或 Sec-Fetch-Site/Mode 的网页请求一律 403
      const originAdmin = await fetch(`http://127.0.0.1:${port}/api/kiro/service/admin`, {
        method: 'POST',
        headers: { origin: `http://127.0.0.1:${port}` },
      });
      expect(originAdmin.status).toBe(403);
      const fetchSiteAdmin = await fetch(`http://127.0.0.1:${port}/api/kiro/service/admin`, {
        method: 'POST',
        headers: { 'sec-fetch-site': 'same-origin' },
      });
      expect(fetchSiteAdmin.status).toBe(403);
      const fetchModeAdmin = await fetch(`http://127.0.0.1:${port}/api/kiro/service/admin`, {
        method: 'POST',
        headers: { 'sec-fetch-mode': 'cors' },
      });
      expect(fetchModeAdmin.status).toBe(403);

      // 本机原生 HTTP/1.0 请求 POST /api/kiro/service/admin 成功返回 { url, key } 且 Cache-Control: no-store
      const adminRaw = await new Promise<string>((resolve, reject) => {
        const sock = net.connect(port, '127.0.0.1', () => {
          sock.write(
            `POST /api/kiro/service/admin HTTP/1.0\r\n` +
            `Host: 127.0.0.1:${port}\r\n` +
            `Content-Length: 0\r\n\r\n`,
          );
        });
        let data = '';
        sock.on('data', (c) => { data += c.toString('utf8'); });
        sock.on('end', () => resolve(data));
        sock.on('error', reject);
      });
      const [adminHead, adminBody] = adminRaw.split('\r\n\r\n');
      expect(adminHead).toMatch(/^HTTP\/1\.1 200 OK/);
      expect(adminHead!.toLowerCase()).toContain('cache-control: no-store');
      expect(adminHead!.toLowerCase()).not.toContain('transfer-encoding: chunked');
      expect(JSON.parse(adminBody!)).toEqual({
        url: `http://127.0.0.1:${cfg.port}/admin`,
        key: cfg.adminApiKey,
      });

      // 7. 模拟管理页面改写了 credentials.json：重启服务绝不覆盖它
      const credsFile = kiroCredsPath(serviceDir());
      const refreshedCreds = JSON.stringify([{ authMethod: 'api_key', kiroApiKey: 'ksk_updated_in_admin_ui' }]);
      fs.writeFileSync(credsFile, refreshedCreds);
      await h.kiro.restartService(true);
      expect(fs.readFileSync(credsFile, 'utf8')).toBe(refreshedCreds);
      expect(h.spawned.length).toBe(3); // 登录时一次、stop 后 start 一次、restart 一次
      expect(h.spawned[2]!.args).toEqual(['--config', kiroConfigPath(serviceDir()), '--credentials', credsFile]);

      // 8. 凭据在服务里被删掉时，查询余额给出明确 409 提示而非崩溃
      h.server.creds.clear();
      const missing = await fetch(`http://127.0.0.1:${port}/api/kiro/balance?account=${accId}`);
      expect(missing.status).toBe(409);
      expect((await missing.json()).error).toContain('重新登录');
    } finally {
      await new Promise<void>((r) => srv.close(() => r()));
      await h.kiro.dispose();
    }
  });
});
