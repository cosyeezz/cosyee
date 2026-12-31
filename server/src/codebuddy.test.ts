import { type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { quotaBinding } from './accounts/quota-binding.js';
import { fault } from './engine/contract.js';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CODEBUDDY_CRED_FILE,
  CODEBUDDY_DENIED_TOOLS,
  codebuddyAccountEnv,
  credFileIn,
  ensureCodeBuddySettings,
} from './accounts/codebuddy-env.js';
import { cleanAuthUrl, CodeBuddyAccounts, hashUid, planName, readCredFile } from './accounts/codebuddy.js';
import { accountUseCount, createAccountPurge } from './accounts/account-purge.js';
import * as quotaIO from './accounts/codebuddy-quota.js';
import { CodeBuddyCli } from './delegate/codebuddyCli.js';
import { codebuddySpawnSpec, isNodeScript, parseCodeBuddyVersion, resolveCodeBuddyInfo } from './delegate/codebuddy.js';
import { CodeBuddyUsageAdapter, parseCodeBuddyQuota } from './engine/adapters/codebuddy/requestUsage.js';
import { CodeBuddyGateway } from './codebuddy/gateway.js';
import { GatewayKeyStore } from './codebuddy/keys.js';
import { isolatedAccountsRoot } from './accounts/isolated.js';
import { allocateStagingDir, hasStagingMarker } from './accounts/loginStaging.js';
import { StateStore } from './workspaces.js';
import { loginFacade } from './accounts/managerLoginTestHelper.js';
import { testDual } from './engine/testing/testDual.js';

let tmp: string;
const cleanups: (() => void | Promise<void>)[] = [];
let flows: ReturnType<typeof loginFacade>;
async function failure(input: Parameters<typeof flows.start>[0]) {
  return (await flows.wait(flows.start(input), 'failed')).error;
}
const savedRoot = process.env.COSYEE_CODEBUDDY_ACCOUNTS_DIR;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-codebuddy-'));
  process.env.COSYEE_CODEBUDDY_ACCOUNTS_DIR = path.join(tmp, 'accs');
});
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  if (savedRoot === undefined) delete process.env.COSYEE_CODEBUDDY_ACCOUNTS_DIR;
  else process.env.COSYEE_CODEBUDDY_ACCOUNTS_DIR = savedRoot;
  fs.rmSync(tmp, { recursive: true, force: true });
});

const SECRET = 'secret-access-token-xyz';

function writeCred(file: string, o: { uid?: string; nickname?: string; type?: string; token?: boolean; refreshExp?: number } = {}): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(
    file,
    JSON.stringify({
      account: { uid: o.uid ?? 'uid-1', nickname: o.nickname ?? '小明', type: o.type ?? 'personal', phoneNumber: '13800000000' },
      auth: {
        ...(o.token === false ? {} : { accessToken: SECRET }),
        refreshToken: 'secret-refresh-token',
        ...(o.refreshExp ? { refreshExpiresAt: o.refreshExp } : {}),
      },
    }),
  );
}

// ───────────── 定位 / 启动 ─────────────

describe('CodeBuddy CLI 定位与启动', () => {
  it('npm 垫片穿透到 <pkg>/bin/codebuddy；COSYEE_CODEBUDDY 指向不存在的文件返回 null', () => {
    const npmDir = path.join(tmp, 'npm');
    const pkgBin = path.join(npmDir, 'node_modules', '@tencent-ai', 'codebuddy-code', 'bin');
    fs.mkdirSync(pkgBin, { recursive: true });
    fs.writeFileSync(path.join(pkgBin, 'codebuddy'), '#!/usr/bin/env node\nconsole.log(1)\n');
    const shim = path.join(npmDir, process.platform === 'win32' ? 'codebuddy.cmd' : 'codebuddy');
    fs.writeFileSync(shim, '@echo off\n');
    const info = resolveCodeBuddyInfo({ PATH: npmDir }, { homedir: tmp });
    expect(info?.rawPath).toBe(shim);
    expect(info?.execPath).toBe(path.join(pkgBin, 'codebuddy'));
    expect(info?.installKind).toBe('npm');

    expect(resolveCodeBuddyInfo({ PATH: npmDir, COSYEE_CODEBUDDY: path.join(tmp, 'nope.exe') })).toBeNull();
    const custom = path.join(tmp, 'cb.exe');
    fs.writeFileSync(custom, '');
    expect(resolveCodeBuddyInfo({ COSYEE_CODEBUDDY: custom })?.installKind).toBe('custom');
    expect(resolveCodeBuddyInfo({ PATH: path.join(tmp, 'empty') }, { homedir: path.join(tmp, 'h'), platform: 'linux' })).toBeNull();
  });

  it('node 脚本用 node 直接启动；版本号解析', () => {
    const script = path.join(tmp, 'codebuddy');
    fs.writeFileSync(script, '#!/usr/bin/env node\n');
    expect(isNodeScript(script)).toBe(true);
    expect(isNodeScript(path.join(tmp, 'x.exe'))).toBe(false);
    const spec = codebuddySpawnSpec(script, ['--acp']);
    expect(spec.args).toEqual([script, '--acp']);
    expect(spec.verbatim).toBe(false);
    expect(parseCodeBuddyVersion('2.187.0\n')).toBe('2.187.0');
    expect(parseCodeBuddyVersion('CodeBuddy Code v2.190.1-beta.3')).toBe('2.190.1-beta.3');
    expect(parseCodeBuddyVersion('nothing')).toBeNull();
  });
});

// ───────────── 账号隔离 ─────────────

describe('账号隔离环境', () => {
  it('Windows 换 USERPROFILE，其它平台换 HOME；剥离会绕过账号目录的变量；CODEBUDDY_CONFIG_DIR 指向 <home>/.codebuddy', () => {
    const home = path.join(tmp, 'acct');
    const base = {
      PATH: '/bin',
      USERPROFILE: 'C:\\Users\\real',
      HOME: '/home/real',
      CODEBUDDY_API_KEY: 'leak',
      codebuddy_auth_token: 'leak2',
      CODEBUDDY_CONFIG_DIR: '/x',
      CODEBUDDY_SOMETHING_FILE_DESCRIPTOR: '3',
    };
    const win = codebuddyAccountEnv(home, base, 'win32');
    expect(win.USERPROFILE).toBe(path.resolve(home));
    expect(win.HOME).toBe('/home/real');
    expect(win.CODEBUDDY_CONFIG_DIR).toBe(path.join(path.resolve(home), '.codebuddy'));
    expect(win.CODEBUDDY_DISABLE_AUTO_MEMORY).toBe('1');
    for (const k of Object.keys(win)) {
      expect(k.toUpperCase()).not.toBe('CODEBUDDY_API_KEY');
      expect(k.toUpperCase()).not.toBe('CODEBUDDY_AUTH_TOKEN');
      expect(k).not.toMatch(/FILE_DESCRIPTOR/);
    }
    const nix = codebuddyAccountEnv(home, base, 'linux');
    expect(nix.HOME).toBe(path.resolve(home));
    expect(nix.CODEBUDDY_DISABLE_AUTO_MEMORY).toBe('1');
    const none = codebuddyAccountEnv(null, base, 'win32');
    expect(none.CODEBUDDY_CONFIG_DIR).toBeUndefined();
    expect(none.USERPROFILE).toBe('C:\\Users\\real');
    expect(none.CODEBUDDY_DISABLE_AUTO_MEMORY).toBe('1');
  });

  it('ensureCodeBuddySettings 补齐 permissions.deny，保留用户设置，幂等', () => {
    const home = path.join(tmp, 'acct');
    const file = path.join(home, '.codebuddy', 'settings.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ model: 'x', permissions: { deny: ['Bash(rm:*)'], allow: ['Read'] } }));
    ensureCodeBuddySettings(home);
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    expect(j.model).toBe('x');
    expect(j.permissions.allow).toEqual(['Read']);
    expect(j.permissions.deny[0]).toBe('Bash(rm:*)');
    expect(CODEBUDDY_DENIED_TOOLS).toContain('Skill');
    for (const t of CODEBUDDY_DENIED_TOOLS) expect(j.permissions.deny).toContain(t);
    const m = fs.statSync(file).mtimeMs;
    ensureCodeBuddySettings(home);
    expect(fs.statSync(file).mtimeMs).toBe(m);
  });

  it('readCredFile：只取 uid 哈希 / 昵称 / 类型，登出标记与 refresh 过期都算未登录', () => {
    const f = path.join(tmp, 'c', CODEBUDDY_CRED_FILE);
    writeCred(f, { refreshExp: 2_000 });
    const info = readCredFile(f, 1_000);
    expect(info).toEqual({ loggedIn: true, uidHash: hashUid('uid-1'), nickname: '小明', type: 'personal' });
    expect(JSON.stringify(info)).not.toContain(SECRET);
    expect(JSON.stringify(info)).not.toContain('13800000000');
    expect(readCredFile(f, 3_000).loggedIn).toBe(false);
    fs.writeFileSync(`${f}.logged-out`, '');
    expect(readCredFile(f, 1_000).loggedIn).toBe(false);
    expect(readCredFile(path.join(tmp, 'none'), 1).loggedIn).toBe(false);
    expect(planName('personal')).toBe('个人版');
    expect(planName('enterprise')).toBe('企业版');
    expect(planName('personal', '某某公司')).toBe('某某公司');
  });

  it('cleanAuthUrl 只认 https 的腾讯 / CodeBuddy 域名', () => {
    expect(cleanAuthUrl('https://www.codebuddy.ai/login?x=1')).toBe('https://www.codebuddy.ai/login?x=1');
    expect(cleanAuthUrl('https://copilot.tencent.com/a')).toBeTruthy();
    expect(cleanAuthUrl('http://www.codebuddy.ai/login')).toBeNull();
    expect(cleanAuthUrl('https://evil.com/codebuddy.ai')).toBeNull();
    expect(cleanAuthUrl('https://codebuddy.ai.evil.com/')).toBeNull();
    expect(cleanAuthUrl(42)).toBeNull();
  });
});

// ───────────── 用量 ─────────────

describe('CodeBuddyUsageAdapter', () => {
  it('跳过开头帧和估算帧；cached 记为读缓存；tool_call 归到之后的用量点；同一 messageId 覆盖；额度回调', () => {
    const quotas: any[] = [];
    const ad = new CodeBuddyUsageAdapter({ sessionId: 'S', model: 'hy4flash-free', onQuota: (q) => quotas.push(q) });
    expect(ad.push({ sessionUpdate: 'usage_update', used: 0, size: 960000 })).toEqual([]);
    expect(ad.window()).toBe(960000);
    expect(ad.push({ sessionUpdate: 'usage_update', used: 1200, size: 960000, _meta: { 'codebuddy.ai/requestId': 'r1', usageByCategory: {} } })).toEqual([]);
    ad.push({ sessionUpdate: 'tool_call', toolCallId: 't1' });
    ad.push({ sessionUpdate: 'tool_call', toolCallId: 't1' });
    const frame = {
      sessionUpdate: 'usage_update',
      used: 15000,
      size: 960000,
      _meta: {
        'codebuddy.ai/messageId': 'm1',
        usage: {
          prompt_tokens: 15000,
          completion_tokens: 300,
          prompt_tokens_details: { cached_tokens: 12000 },
          prompt_cache_hit_tokens: 11000,
          completion_tokens_details: { reasoning_tokens: 120 },
          quota: { model: 'hy4-flash', percent: 12.5, reset_at: 1_800_000_000 },
        },
      },
    };
    const [p] = ad.push(frame);
    expect(p).toMatchObject({ id: 'codebuddy:S:m1', input: 3000, read: 12000, create: 0, output: 300, tools: ['t1'], model: 'hy4flash-free' });
    expect(p!.rate).toBeCloseTo(80);
    expect(ad.reasoningOf('codebuddy:S:m1')).toBe(120);
    expect(quotas).toEqual([{ model: 'hy4-flash', percent: 12.5, resetAt: 1_800_000_000_000 }]);
    const [again] = ad.push(frame);
    expect(again!.id).toBe('codebuddy:S:m1');
    expect(again!.tools).toEqual(['t1']);
  });

  it('quota 不依赖 messageId：没 messageId 的帧也回调，null / 空 quota 忽略', () => {
    const quotas: any[] = [];
    const ad = new CodeBuddyUsageAdapter({ sessionId: 'S', onQuota: (q) => quotas.push(q) });
    ad.push({ sessionUpdate: 'usage_update', _meta: { usage: { quota: { model: 'm1', percent: 30, reset_at: '1800000000' } } } });
    ad.push({ sessionUpdate: 'usage_update', _meta: { usage: { quota: null } } });
    ad.push({ sessionUpdate: 'usage_update', _meta: { usage: { quota: {} } } });
    expect(quotas).toEqual([{ model: 'm1', percent: 30, resetAt: 1_800_000_000_000 }]);
  });

  it('积分：顶层 cost.amount / usage.credit 记入 credits；original_credit 不计；cost-only 帧并入上一个点重发且同 key 覆盖', () => {
    const ad = new CodeBuddyUsageAdapter({ sessionId: 'S', model: 'glm-5' });
    const usageFrame = (mid: string, usage: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
      sessionUpdate: 'usage_update',
      size: 960000,
      ...extra,
      _meta: { 'codebuddy.ai/messageId': mid, usage: { prompt_tokens: 100, completion_tokens: 10, ...usage } },
    });
    // 免费模型：credit 0 + original_credit 原价，不计
    const [free] = ad.push(usageFrame('f1', { credit: 0, original_credit: 0.22 }));
    expect(free!.credits).toBeUndefined();
    // 顶层 cost
    const [a] = ad.push(usageFrame('m1', {}, { cost: { amount: 0.5, currency: '' } }));
    expect(a).toMatchObject({ id: 'codebuddy:S:m1', credits: 0.5 });
    // usage.credit 兜底（也认 credits）
    expect(ad.push(usageFrame('m2', { credit: 1.25 }))[0]!.credits).toBe(1.25);
    expect(ad.push(usageFrame('m3', { credits: 2 }))[0]!.credits).toBe(2);
    // 重发覆盖
    expect(ad.push(usageFrame('m3', { credits: 2 }))[0]!.credits).toBe(2);
    // cost-only 工具帧：并入最近的点 m3，重发；同 key 覆盖，不同 key 累加
    const tool = { sessionUpdate: 'usage_update', used: 0, size: 0, cost: { amount: 0.3 }, _meta: { 'codebuddy.ai/messageId': 'img1' } };
    const [t1] = ad.push(tool);
    expect(t1).toMatchObject({ id: 'codebuddy:S:m3', credits: 2.3, input: 100 });
    expect(ad.push(tool)[0]!.credits).toBe(2.3);
    expect(ad.push({ ...tool, cost: { amount: 0.4 }, _meta: { 'codebuddy.ai/messageId': 'img2' } })[0]!.credits).toBe(2.7);
    // key 就是已有点的 messageId：覆盖该点自己的积分
    expect(ad.push({ sessionUpdate: 'usage_update', cost: { amount: 0.75 }, _meta: { 'codebuddy.ai/messageId': 'm1' } })[0]).toMatchObject({ id: 'codebuddy:S:m1', credits: 0.75 });
  });

  it('积分：没有任何请求点时 cost-only 帧生成独立零 token 点', () => {
    const ad = new CodeBuddyUsageAdapter({ sessionId: 'S' });
    const [p] = ad.push({ sessionUpdate: 'usage_update', used: 0, size: 0, cost: { amount: 0.6, currency: '' }, _meta: { requestId: 'q1', messageId: 'x' } });
    expect(p).toMatchObject({ id: 'codebuddy:S:credit:x', input: 0, read: 0, output: 0, credits: 0.6 });
    expect(ad.push({ sessionUpdate: 'usage_update', cost: { amount: 0 } })).toEqual([]);
  });

  it('parseCodeBuddyQuota 校验与夹紧', () => {
    expect(parseCodeBuddyQuota({ model: 'm', percent: 150 })).toEqual({ model: 'm', percent: 100, resetAt: null });
    expect(parseCodeBuddyQuota({ model: 'm', percent: '30', reset_at: 1_800_000_000_000 })).toEqual({ model: 'm', percent: 30, resetAt: 1_800_000_000_000 });
    expect(parseCodeBuddyQuota({ percent: 1 })).toBeNull();
    expect(parseCodeBuddyQuota('x')).toBeNull();
  });
});

// ───────────── 账号管理 ─────────────

type Json = Record<string, any>;

/** 假的 codebuddy --acp：按 handler 回应 JSON-RPC 请求 */
function fakeAcp(handler: (m: Json, send: (o: Json) => void, child: any) => Json | 'none' | undefined) {
  const ee = new EventEmitter() as any;
  ee.stdin = new PassThrough();
  ee.stdout = new PassThrough();
  ee.stderr = new PassThrough();
  ee.exitCode = null;
  ee.signalCode = null;
  ee.pid = 0;
  ee.kill = vi.fn(() => {
    if (ee.exitCode === null) {
      ee.exitCode = 1;
      ee.emit('close', 1);
    }
  });
  const send = (o: Json) => ee.stdout.write(JSON.stringify(o) + '\n');
  let buf = '';
  ee.stdin.on('data', (c: Buffer) => {
    buf += c.toString('utf8');
    let i: number;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      const m = JSON.parse(line);
      const r = handler(m, send, ee);
      if (r === 'none' || r === undefined) continue;
      send({ jsonrpc: '2.0', id: m.id, result: r });
    }
  });
  return ee as ChildProcess;
}

const userInfoAcp = (envs: NodeJS.ProcessEnv[]) => (_bin: string, env: NodeJS.ProcessEnv) => {
  envs.push(env);
  return fakeAcp((m) => {
    if (m.method === 'initialize') return { protocolVersion: 1, authMethods: [{ id: 'internal' }] };
    if (m.method === '_codebuddy.ai/getUserInfo') return { userInfo: { userId: 'uid-1', userNickname: '小明', enterpriseName: null, token: SECRET } };
    return {};
  });
};

async function setup(over: Partial<ConstructorParameters<typeof CodeBuddyAccounts>[0]> = {}) {
  const store = new StateStore(path.join(tmp, 'state.json'));
  await store.load();
  const local = path.join(tmp, 'localhome', 'auth', CODEBUDDY_CRED_FILE);
  const envs: NodeJS.ProcessEnv[] = [];
  let running = 0;
  const changed = vi.fn();
  const acc = new CodeBuddyAccounts({
    store,
    resolveCodeBuddy: () => 'C:\\codebuddy.js',
    localCredFile: () => local,
    spawnAcp: userInfoAcp(envs),
    running: () => running,
    onChanged: changed,
    ...over,
  });
  flows = loginFacade('codebuddy', acc, store.accountDb);
  cleanups.push(() => store.closeAccounts(), () => acc.dispose(), flows.facade.dispose);
  return { store, acc, local, envs, changed, setRunning: (n: number) => { running = n; } };
}

const until = async (fn: () => boolean, ms = 3000) => {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) throw new Error('timeout');
    await new Promise((r) => setTimeout(r, 10));
  }
};

describe('CodeBuddyAccounts', () => {
  it('按位置选默认、去重、探测与测试；虚拟机不进网关，停机不探测', async () => {
    vi.stubEnv('COSYEE_HOME', tmp);
    cleanups.push(() => { vi.unstubAllEnvs(); });
    let installed = false, running = false;
    const guest = vi.fn(async () => {
      const child = userInfoAcp([])('', {});
      const exited = new Promise<{ code: number; signal: null }>(resolve => child.once('close', () => resolve({ code: 0, signal: null })));
      return { child, exited, pid: 0, async stop() { child.kill(); } };
    });
    const runTest = vi.fn(async () => ({ ok: true, model: 'one', ms: 1 }));
    const { store, acc, envs, local } = await setup({ resolveCodeBuddy: () => installed ? 'fake' : null,
      vmRunning: () => running, vmProbe: guest, runTest });
    const dir = path.join(isolatedAccountsRoot('codebuddy'), 'guest001');
    const host = path.join(tmp, 'local001');
    for (const file of [credFileIn(dir), credFileIn(host), local]) writeCred(file);
    store.accountDb.write([
      { op: 'add', family: 'codebuddy', place: 'host', directoryPlace: 'host', account: { id: 'local001', dir: host, createdAt: 1, label: '' } },
      { op: 'add', family: 'codebuddy', place: 'vm', directoryPlace: 'vm', account: { id: 'guest001', dir, createdAt: 2, label: '' } },
      { op: 'active', family: 'codebuddy', id: 'local001' },
    ]);
    expect(acc.activeId()).toBe('guest001');
    expect(acc.activeLoggedIn()).toBe(true);
    expect(acc.list()).toMatchObject({ installed: false, list: [{ id: 'guest001', active: true }] });
    await acc.triggerRefresh('guest001');
    expect(guest).not.toHaveBeenCalled();
    expect(acc.verifySource('guest001')).toBe(false);
    expect(acc.listRaw().find(a => a.id === 'guest001')?.place).toBe('vm');
    const gateway = new CodeBuddyGateway({ listAccounts: () => acc.listRaw(), loggedIn: () => true,
      resolveMainKey: () => 'guest001', shareKey: new GatewayKeyStore(() => tmp) });
    expect(gateway.candidates({ kind: 'share' }).map(a => a.id)).toEqual(['local001']);
    expect(gateway.candidates({ kind: 'main', accountId: 'guest001' })).toEqual([]);
    expect(await acc.testAccount('guest001')).toMatchObject({ ok: true });
    expect(runTest).toHaveBeenCalledOnce();
    running = true;
    await acc.triggerRefresh('guest001');
    expect(guest).toHaveBeenCalledOnce();
    expect(store.accountDb.get({ family: 'codebuddy', id: 'guest001' })?.observation?.login.status).toBe('loggedIn');
    expect(envs).toHaveLength(0);
    installed = true;
    expect(acc.activeId()).toBe('local001');
    expect(acc.list({ probe: false }).list).toHaveLength(2);
    expect(await acc.dedupe()).toEqual({ removed: 0, skipped: 0 });
    expect(acc.verifySource('guest001')).toBe(false);
  });

  function guestRoot() {
    vi.stubEnv('COSYEE_HOME', tmp);
    cleanups.push(() => { vi.unstubAllEnvs(); });
    return isolatedAccountsRoot('codebuddy');
  }

  function registerGuest(store: StateStore, dir: string) {
    const id = path.basename(dir);
    writeCred(credFileIn(dir));
    store.accountDb.write([{ op: 'add', family: 'codebuddy', place: 'vm', directoryPlace: 'vm', account: {
      id, dir, createdAt: 1, label: '', identityHash: hashUid('uid-1')!,
    } }]);
    return id;
  }

  it('虚拟机账号目录越界时 accountFor 拒绝且不读取有效凭据', async () => {
    guestRoot();
    const { store, acc } = await setup();
    const dir = path.join(tmp, 'outside1');
    const id = registerGuest(store, dir);
    const reads = vi.spyOn(fs, 'readFileSync');
    try {
      const ref = acc.accountFor(id);
      expect(reads.mock.calls.some(([file]) => file === credFileIn(dir))).toBe(false);
      expect(ref === null).toBe(true);
    } finally { reads.mockRestore(); }
  });

  it('启动清理虚拟机隔离根遗留暂存，保留活跃流程及已登记目录', async () => {
    const root = guestRoot();
    const active = new Set<string>();
    const { store, acc } = await setup({ activeStagingDirs: () => active });
    const stage = () => allocateStagingDir({ root, family: 'codebuddy', db: store.accountDb, mark: true }).dir;
    const orphan = stage(), pending = stage(), registered = stage();
    active.add(pending);
    registerGuest(store, registered);
    acc.init();
    expect(fs.existsSync(orphan)).toBe(false);
    expect(hasStagingMarker(pending)).toBe(true);
    expect(hasStagingMarker(registered)).toBe(true);
    expect(fs.existsSync(credFileIn(registered))).toBe(true);
  });

  it('只有同身份虚拟机账号时本机导入不显示已添加', async () => {
    const root = guestRoot();
    const { store, acc, local } = await setup();
    writeCred(local);
    registerGuest(store, path.join(root, 'guest001'));
    expect(acc.localImportStatus()).toMatchObject({ available: true, added: false });
  });

  it.each(['成功', '失败', '中止', '成功但停止报错'])('虚拟机探测%s：请求停止后等真实退出才释放占用并返回', async mode => {
    const root = guestRoot();
    const controller = new AbortController();
    const child = mode.startsWith('成功') ? userInfoAcp([])('', {}) : fakeAcp((m, send) => {
      if (mode === '中止') queueMicrotask(() => controller.abort());
      else send({ id: m.id, error: { message: '探测失败' } });
      return 'none';
    });
    let exit!: () => void;
    const exited = new Promise<{ code: number; signal: null }>(resolve => { exit = () => resolve({ code: 0, signal: null }); });
    const stop = vi.fn(async () => {
      child.kill();
      if (mode === '成功但停止报错') throw new Error('停止失败');
    });
    const { store, acc } = await setup({ vmRunning: () => true, vmProbe: async () => ({ child, exited, pid: 0, stop }) });
    const id = registerGuest(store, path.join(root, 'guest001'));
    const key = { family: 'codebuddy', id } as const;
    const settled = vi.fn();
    const result = acc.refreshSnapshot(id, store.accountDb.get(key)!.generation, controller.signal).finally(settled);
    try {
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(stop).toHaveBeenCalledOnce();
      expect(settled).not.toHaveBeenCalled();
      expect(accountUseCount(store.accountDb, key)).toBe(1);
    } finally { exit(); await result; }
    expect(await result).toBe(mode.startsWith('成功'));
    expect(accountUseCount(store.accountDb, key)).toBe(0);
  });

  it.each(['换代成功', '换代失败', '换位置成功', '换位置失败', '停机后立即开机', '进程启动后停机并立即开机', '主动取消'])('虚拟机探测途中%s，丢弃结果且下次列表立即重试', async reason => {
    vi.stubEnv('COSYEE_HOME', tmp);
    cleanups.push(() => { vi.unstubAllEnvs(); });
    const id = 'guest001', dir = path.join(isolatedAccountsRoot('codebuddy'), id);
    const key = { family: 'codebuddy', id } as const;
    const controller = new AbortController();
    const probe = async () => {
      const child = userInfoAcp([])('', {});
      const exited = new Promise<{ code: number; signal: null }>(resolve => child.once('close', () => resolve({ code: 0, signal: null })));
      return { child, exited, pid: 0, async stop() { child.kill(); } };
    };
    const guest = vi.fn(probe);
    const { store, acc, changed } = await setup({ vmRunning: () => true, vmProbe: guest });
    const db = store.accountDb;
    writeCred(credFileIn(dir), { nickname: '' });
    db.write([{ op: 'add', family: key.family, place: 'vm', directoryPlace: 'vm', account: { id, dir, createdAt: 1, label: '', identityHash: hashUid('uid-1')! } }]);
    const before = db.get(key)!;
    guest.mockImplementationOnce(async () => {
      if (reason.startsWith('换代')) db.write([{ op: 'invalidate', key }]);
      if (reason.startsWith('换位置')) db.setPlace(key, 'host');
      if (reason === '主动取消') controller.abort();
      if (reason === '停机后立即开机') throw fault('vm_not_running', '停机');
      if (reason === '进程启动后停机并立即开机') {
        const child = fakeAcp(() => 'none');
        setImmediate(() => child.emit('close', -1, null));
        return { child, exited: Promise.resolve({ code: -1, signal: null }), pid: 0, async stop() {} };
      }
      if (reason.endsWith('失败') || controller.signal.aborted) throw fault('INTERNAL', '断网');
      return probe();
    });
    changed.mockClear();
    const result = await acc.refreshSnapshot(id, before.generation, controller.signal);
    expect(guest).toHaveBeenCalledOnce();
    expect(changed).not.toHaveBeenCalled();
    expect(result).toBe(false);
    expect(db.get(key)).toEqual({ ...before, generation: before.generation + Number(reason.startsWith('换代')),
      ...(reason.startsWith('换位置') ? { place: 'host', directoryPlace: 'vm' } : { place: 'vm' }) });
    if (reason.startsWith('换位置')) db.setPlace(key, 'vm');
    const refresh = vi.spyOn(acc, 'triggerRefresh');
    acc.list();
    await Promise.all(refresh.mock.results.map(r => r.value));
    expect(guest).toHaveBeenCalledTimes(2);
    expect(db.get(key)?.observation?.login.status).toBe('loggedIn');
    acc.list();
    expect(guest).toHaveBeenCalledTimes(2);
  });

  it.each(['超时', '启动失败', '运行中取消错误'])('虚拟机探测%s保留旧值并限频，途中停机不计失败', async failure => {
    vi.stubEnv('COSYEE_HOME', tmp);
    cleanups.push(() => { vi.unstubAllEnvs(); });
    let now = Date.now(), running = true, stopDuringProbe = false, success = true;
    const guest = vi.fn(async () => {
      if (stopDuringProbe) running = false;
      if (!success && failure === '启动失败') throw new Error('启动失败');
      if (!success && failure === '运行中取消错误') throw fault('CANCELLED', '超时');
      const child = success ? userInfoAcp([])('', {}) : fakeAcp(() => 'none');
      const exited = new Promise<{ code: number; signal: null }>(resolve => child.once('close', () => resolve({ code: 0, signal: null })));
      return { child, exited, pid: 0, async stop() { child.kill(); } };
    });
    const { store, acc, envs } = await setup({ now: () => now, vmRunning: () => running, vmProbe: guest, probeTimeoutMs: 15 });
    const id = 'guest001', dir = path.join(isolatedAccountsRoot('codebuddy'), id);
    writeCred(credFileIn(dir), { nickname: '' });
    const key = { family: 'codebuddy', id } as const;
    store.accountDb.write([{ op: 'add', family: key.family, place: 'vm', directoryPlace: 'vm', account: { id, dir, createdAt: 1, label: '', identityHash: hashUid('uid-1')! } }]);
    await acc.triggerRefresh(id);
    const old = store.accountDb.get(key)?.observation;
    expect(old?.login.status).toBe('loggedIn');
    success = false;
    guest.mockClear();
    now += 30 * 60_000;
    const refresh = vi.spyOn(acc, 'triggerRefresh');
    const list = async () => {
      refresh.mockClear();
      expect(acc.list().list[0]).toMatchObject({ id, loggedIn: true, nickname: '小明' });
      // 等本轮结束，避免在途合并掩盖失败缓存缺失。
      await Promise.all(refresh.mock.results.map(r => r.value));
    };
    await list();
    now += 59_999;
    await list();
    await list();
    expect(guest).toHaveBeenCalledOnce();
    now++;
    stopDuringProbe = true;
    await list();
    await list();
    expect(guest).toHaveBeenCalledTimes(2);
    running = true;
    stopDuringProbe = false;
    await list();
    await list();
    expect(guest).toHaveBeenCalledTimes(3);
    expect(store.accountDb.get(key)?.observation).toEqual(old);
    expect(envs).toHaveLength(0);
  });

  it('没装 CLI：列表为空，不能登录', async () => {
    const { acc } = await setup({ resolveCodeBuddy: () => null });
    expect(acc.list()).toMatchObject({ installed: false, list: [] });
    expect(await failure({ method: 'importLocal' })).toMatch(/没有安装/);
  });

  it('账号没选直连：能登录，但不起进程、不测试、网关不用；选了以后照常', async () => {
    let ready = false;
    const runTest = vi.fn(async () => ({ ok: true, model: 'm', ms: 1 }));
    const { acc, local, envs } = await setup({ hostBlocked: () => ready ? undefined : '请先到「虚拟机与网络」给这个账号选择直连', runTest });
    writeCred(local);
    const id = await flows.add({ method: 'importLocal' });
    expect(acc.list({ probe: true }).list[0]).toMatchObject({ id, loggedIn: true });
    expect(acc.supportsSnapshotRefresh(id)).toBe(false);
    await acc.triggerRefresh(id);
    expect(acc.verifySource(id)).toBe(false);
    await expect(acc.testAccount(id)).rejects.toMatchObject({ status: 409, message: expect.stringContaining('选择直连') });
    expect(envs).toEqual([]);
    expect(runTest).not.toHaveBeenCalled();

    ready = true;
    expect(acc.verifySource(id)).toBe(true);
    await acc.triggerRefresh(id);
    expect(envs.length).toBeGreaterThan(0);
    expect(await acc.testAccount(id)).toMatchObject({ ok: true });
  });

  it('留着节点的账号不能在本机重新登录，新增不受影响', async () => {
    const { acc, local } = await setup({ loginBlocked: () => '这个账号选了节点' });
    writeCred(local);
    const id = await flows.add({ method: 'importLocal' });
    expect(await failure({ method: 'importLocal', accountId: id })).toBe('这个账号选了节点');
  });

  it('复制本机登录：立即完成、复制凭据不改本机文件、判重、探测在隔离 home 里起进程且不泄露令牌', async () => {
    const { acc, local, store, envs } = await setup();
    expect(acc.list().localImport).toEqual({ available: false, nickname: null, added: false });
    expect(await failure({ method: 'importLocal' })).toBe('本机 CodeBuddy 没有登录，或者登录已失效');

    writeCred(local);
    const before = fs.readFileSync(local, 'utf8');
    expect(acc.list().localImport).toEqual({ available: true, nickname: '小明', added: false });
    const l = await flows.wait(flows.start({ method: 'importLocal', label: ' 工作 ' }), 'done');
    expect(l.status).toBe('done');
    const id = l.accountId!;
    expect(fs.readFileSync(local, 'utf8')).toBe(before);
    const a = store.state.codebuddyAccounts.list[0]!;
    expect(a).toMatchObject({ id, label: '工作', source: 'importLocal', identityHash: hashUid('uid-1') });
    expect(fs.readFileSync(credFileIn(a.dir), 'utf8')).toBe(before);
    expect(fs.existsSync(path.join(a.dir, '.codebuddy', 'settings.json'))).toBe(true);
    expect(JSON.stringify(store.state)).not.toContain(SECRET);

    const list = acc.list();
    expect(list.localImport.added).toBe(true);
    expect(list.list[0]).toMatchObject({ id, label: '工作', nickname: '小明', plan: '个人版', loggedIn: true, active: true, source: 'importLocal' });
    expect(list.list[0]).not.toHaveProperty('quota');
    expect(JSON.stringify(list)).not.toContain(SECRET);
    expect(acc.activeAccount()).toEqual({ id, dir: a.dir, label: '工作', generation: 1 });

    await until(() => envs.length > 0);
    const env = envs[0]!;
    const homeVar = process.platform === 'win32' ? env.USERPROFILE : env.HOME;
    expect(homeVar).toBe(path.resolve(a.dir));
    expect(env.CODEBUDDY_CONFIG_DIR).toBe(path.join(path.resolve(a.dir), '.codebuddy'));

    expect(await failure({ method: 'importLocal' })).toBe('这个账号已经添加过了');
    // 重新登录（覆盖已有账号）可以
    const r = await flows.wait(flows.start({ method: 'importLocal', accountId: id }), 'done');
    expect(r).toMatchObject({ status: 'done', accountId: id });
    expect(store.state.codebuddyAccounts.list).toHaveLength(1);
  });

  it('登出标记：未登录；重新复制登录后清掉标记', async () => {
    const { acc, local, store } = await setup();
    writeCred(local);
    const id = await flows.add({ method: 'importLocal' });
    // 没填备注就留空，不能拿账号编号当备注
    expect(store.state.codebuddyAccounts.list[0]!.label).toBe('');
    const dir = store.state.codebuddyAccounts.list[0]!.dir;
    fs.writeFileSync(`${credFileIn(dir)}.logged-out`, '');
    expect(acc.loggedIn(id!)).toBe(false);
    expect(acc.activeLoggedIn()).toBe(false);
    expect(await flows.add({ method: 'importLocal', accountId: id })).toBe(id);
    expect(fs.existsSync(`${credFileIn(dir)}.logged-out`)).toBe(false);
    expect(acc.loggedIn(id!)).toBe(true);
  });

  it('网页登录：在空目录里 authenticate，链接经 _codebuddy.ai/authUrl 给出，完成后加入列表', async () => {
    const envs: NodeJS.ProcessEnv[] = [];
    let finish: (() => void) | null = null;
    const { acc, store } = await setup({
      spawnAcp: (_bin, env) => {
        envs.push(env);
        const home = (process.platform === 'win32' ? env.USERPROFILE : env.HOME)!;
        return fakeAcp((m, send) => {
          if (m.method === 'initialize') return { authMethods: [{ id: 'internal' }] };
          if (m.method === 'authenticate') {
            expect(fs.existsSync(credFileIn(home))).toBe(false);
            send({ jsonrpc: '2.0', method: '_codebuddy.ai/authUrl', params: { authUrl: 'https://www.codebuddy.ai/login?state=abc' } });
            finish = () => {
              writeCred(credFileIn(home), { uid: 'uid-2', nickname: '小红' });
              send({ jsonrpc: '2.0', id: m.id, result: {} });
            };
            return 'none';
          }
          if (m.method === '_codebuddy.ai/getUserInfo') return { userInfo: { userId: 'uid-2', userNickname: '小红' } };
          return {};
        });
      },
    });
    const { facade, start, wait } = flows;
    expect(facade.listLogins()).toEqual([]);
    const l = start({ method: 'browser', label: 'B' });
    expect(facade.listLogins()).toMatchObject([{ flowId: l, status: 'preparing' }]);
    await until(() => !!facade.getLogin(l)?.waiting?.url);
    const current = (await wait(l, 'waiting')).waiting!;
    expect(current.url).toBe('https://www.codebuddy.ai/login?state=abc');
    current.url = null;
    expect(facade.getLogin(l)?.waiting?.url).toBe('https://www.codebuddy.ai/login?state=abc');
    expect(envs).toHaveLength(1);
    expect(await failure({ method: 'browser' })).toMatch(/已有一个登录/);
    finish!();
    const got = await wait(l, 'done');
    expect(facade.listLogins()).toEqual([]);
    expect(store.state.codebuddyAccounts.list).toHaveLength(1);
    expect(store.state.codebuddyAccounts.list[0]).toMatchObject({ id: got.accountId, label: 'B', source: 'browser' });
    expect(acc.list().list[0]).toMatchObject({ nickname: '小红', loggedIn: true });
  });

  it.each(['browser', 'importLocal'])('迟到重登 %s 在停用再启用后不能改写原文件或 SQL', async (method) => {
    let finish: (() => void) | undefined;
    const { acc, local, store, setRunning } = await setup({
      spawnAcp: (_bin, env) => fakeAcp((m, send) => {
        if (m.method === 'initialize') return { authMethods: [{ id: 'internal' }] };
        if (m.method !== 'authenticate') return {};
        finish = () => {
          writeCred(credFileIn(env.USERPROFILE ?? env.HOME!), { nickname: 'changed' });
          send({ jsonrpc: '2.0', id: m.id, result: {} });
        };
        return 'none';
      }),
    });
    writeCred(local);
    const id = await flows.add({ method: 'importLocal' });
    const db = store.accountDb;
    const key = { family: 'codebuddy' as const, id };
    const file = credFileIn(db.get(key)!.dir!);
    const original = fs.readFileSync(file);
    writeCred(local, { nickname: 'changed' });
    const retry = { method, accountId: id };
    expect(db.get(key)?.generation).toBe(1);
    let revision = 0;
    const cycle = () => {
      db.write([{ op: 'active', family: key.family, id: null }, { op: 'patch', key, patch: { disabled: true } }]);
      expect(db.get(key)?.generation).toBe(2);
      db.write([{ op: 'patch', key, patch: { disabled: false } }]);
      expect(db.get(key)?.generation).toBe(3);
      revision = db.revision;
    };
    const realRename = fs.promises.rename;
    const rename = vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
      await realRename(from, to);
      if (method === 'importLocal' && to === file && !revision) {
        expect(fs.readFileSync(file)).not.toEqual(original);
        cycle();
      }
    });
    try {
      if (method === 'browser') {
        const job = flows.start(retry);
        await until(() => !!finish);
        cycle();
        finish!();
        await flows.wait(job, 'failed');
        expect(flows.facade.listLogins()).toEqual([]);
        expect(rename).not.toHaveBeenCalled();
      } else {
        expect(await failure(retry)).toMatch(/状态已变化/);
      }
    } finally {
      rename.mockRestore();
    }
    expect(db.revision).toBe(revision);
    expect(db.get(key)).toMatchObject({ generation: 3, disabled: false, identityHash: hashUid('uid-1') });
    expect(fs.readFileSync(file)).toEqual(original);
    setRunning(1);
    expect(await failure(retry)).toMatch(/任务/);
    setRunning(0);
    writeCred(local, { uid: 'changed' });
    expect(await failure({ accountId: id, method: 'importLocal' })).toBe('登录的不是同一个账号');
    expect(fs.readFileSync(file)).toEqual(original);
    writeCred(local, { nickname: 'changed' });
    expect(await flows.add({ accountId: id, method: 'importLocal' })).toBe(id);
    expect(db.get(key)).toMatchObject({ generation: 4, identityHash: hashUid('uid-1') });
    expect(readCredFile(file).nickname).toBe('changed');
    db.write([{ op: 'patch', key, patch: { disabled: true } }]);
    expect(await failure(retry)).toBe('账号状态已变化，请重新登录');
  });

  it('切换为本机导入时 SQL 提交失败会恢复旧凭据与登出标记，重试同身份只换一次代次', async () => {
    const { acc, store, local } = await setup();
    const dir = path.join(process.env.COSYEE_CODEBUDDY_ACCOUNTS_DIR!, 'browseraccount');
    const key = { family: 'codebuddy' as const, id: 'browseraccount' };
    const file = credFileIn(dir);
    writeCred(file, { nickname: 'before' });
    writeCred(local, { nickname: 'after' });
    const before = fs.readFileSync(file);
    const marker = file + '.logged-out';
    fs.writeFileSync(marker, 'restore');
    const entries = () => fs.readdirSync(path.dirname(file)).sort();
    const original = entries();
    store.accountDb.write([{ op: 'add', family: key.family, account: {
      id: key.id, label: '', dir, createdAt: Date.now(), identityHash: hashUid('uid-1')!, source: 'browser',
    } }, { op: 'add', family: 'claude', account: { id: 'rollbackmain', label: '', createdAt: 1, dir: path.join(tmp, 'rollbackmain') },
      api: { kind: 'codebuddy', codebuddyAccountId: key.id, tag: 'custom' } }]);
    const login = { accountId: key.id, method: 'importLocal' };
    let replaced = false;
    const write = vi.spyOn(store.accountDb, 'write').mockImplementationOnce(() => {
      replaced = fs.readFileSync(file).equals(fs.readFileSync(local)) && !fs.existsSync(marker);
      throw new Error(SECRET);
    });
    try {
      expect(await failure(login)).toBe('复制本机登录失败');
    } finally {
      write.mockRestore();
    }
    expect(replaced).toBe(true);
    expect(fs.readFileSync(file)).toEqual(before);
    expect(fs.readFileSync(marker, 'utf8')).toBe('restore');
    expect(entries()).toEqual(original);
    expect(store.accountDb.get(key)).toMatchObject({ generation: 1, source: 'browser' });
    expect(await flows.add(login)).toBe(key.id);
    expect(store.accountDb.get(key)).toMatchObject({ generation: 2, source: 'importLocal' });
    expect(fs.existsSync(marker)).toBe(false);
    expect(entries()).toEqual(original.filter((name) => name !== path.basename(marker)));
    expect(flows.facade.listLogins()).toEqual([]);
  });

  it('网页登录取消：删掉登录目录，不加账号', async () => {
    const { acc, store } = await setup({
      spawnAcp: () => fakeAcp((m, send) => {
        if (m.method === 'initialize') return { authMethods: [{ id: 'internal' }] };
        if (m.method === 'authenticate') {
          send({ jsonrpc: '2.0', method: '_codebuddy.ai/authUrl', params: { authUrl: 'https://www.codebuddy.ai/login' } });
          return 'none';
        }
        return {};
      }),
    });
    const l = flows.start({ method: 'browser' });
    await flows.wait(l, 'waiting');
    await flows.facade.cancelLogin(l);
    expect((await flows.wait(l, 'failed')).error).toBe('用户已取消登录');
    expect(store.state.codebuddyAccounts.list).toHaveLength(0);
    await until(() => (fs.existsSync(process.env.COSYEE_CODEBUDDY_ACCOUNTS_DIR!) ? fs.readdirSync(process.env.COSYEE_CODEBUDDY_ACCOUNTS_DIR!).length === 0 : true));
  });

  it('额度只写账号库：旧文件不读不改，重启丢弃过期项、同模型较新者覆盖', async () => {
    const quotaFile = path.join(tmp, 'codebuddy-quota.json');
    let now = 1_000_000;
    const old = JSON.stringify({ old: [] });
    fs.writeFileSync(quotaFile, old);
    const read = vi.spyOn(fs, 'readFileSync');
    const { acc, local, store } = await setup({ now: () => now });
    writeCred(local);
    const a1 = await flows.add({ method: 'importLocal' });
    acc.noteQuota(a1!, { model: 'm-live', percent: 40, resetAt: 5_000_000 });
    acc.noteQuota(a1!, { model: 'm-soon', percent: 90, resetAt: 2_000_000 });
    now = 1_500_000;
    acc.noteQuota(a1!, { model: 'm-live', percent: 55, resetAt: 5_000_000 });
    const saved = store.accountDb.get({ family: 'codebuddy', id: a1 })!.observation!.quota.value;
    expect(saved).toContainEqual({ model: 'm-live', percent: 55, resetAt: 5_000_000, at: 1_500_000 });
    expect(JSON.stringify(saved)).not.toContain(SECRET);

    // 重启：m-soon 在 now=2_500_000 时已过期，不读回、也不输出
    now = 2_500_000;
    const again = new CodeBuddyAccounts({ store, resolveCodeBuddy: () => 'C:\\codebuddy.js', localCredFile: () => local, now: () => now });
    cleanups.push(() => again.dispose());
    expect(again['quotaOf'](store.accountDb.get({ family: 'codebuddy', id: a1 })!).map((q) => q.model)).toEqual(['m-live']);
    // 运行中过期也不再输出
    now = 6_000_000;
    expect(again['quotaOf'](store.accountDb.get({ family: 'codebuddy', id: a1 })!)).toEqual([]);
    await again.remove(a1);
    expect(read.mock.calls.some(([file]) => file === quotaFile)).toBe(false);
    read.mockRestore();
    expect(fs.readFileSync(quotaFile, 'utf8')).toBe(old);
  });

  it('手动刷新不借用在途登录探测，积分切片可入库；失败保留成功时间，模型事件不清失败', async () => {
    let now = Date.now();
    const collectBalance = vi.fn(async () => true);
    const { acc, store, local } = await setup({ now: () => now, collectBalance });
    writeCred(local);
    const id = await flows.add({ method: 'importLocal' });
    const key = { family: 'codebuddy' as const, id };
    const signal = new AbortController().signal;
    now++;
    const login = acc.triggerRefresh(id);
    const result = acc.refreshSnapshot(id, 1, signal, true);
    await login;
    expect(await result).toBe(true);
    expect(collectBalance).toHaveBeenCalledWith(id, 1, signal, true);
    const at = ++now;
    expect(acc.observeBalance(id, 1, at, { at, credits: 9, groups: [
      { kind: 'slice:test', name: '今日切片额度', total: 10, used: 1, remain: 9 },
    ] }, quotaBinding(store.accountDb.get(key)!))).toBe(true);
    expect(acc.observeBalance(id, 1, ++now)).toBe(true);
    acc.noteQuota(id, { model: 'new', percent: 0, resetAt: null }, 1);
    expect(store.accountDb.get(key)?.observation?.credits).toMatchObject({ status: 'failed', fetchedAt: at, value: { credits: 9 } });
  });

  it('重开只恢复当前 SQL 额度，旧文件不重新采样，积分使用原采样时间', async () => {
    let now = Date.now();
    const quotaFile = path.join(tmp, 'quota-reopen.json');
    const { acc, store, local } = await setup({ now: () => now });
    writeCred(local);
    const id = await flows.add({ method: 'importLocal' });
    const key = { family: 'codebuddy' as const, id };
    const db = store.accountDb;
    now++;
    acc.noteQuota(id, { model: 'current', percent: 33, resetAt: null }, 1);
    const original = db.get(key)!.observation!.quota;
    const at = ++now;
    expect(acc.observeBalance(id, 1, at, { at, credits: 12, groups: [] }, 'previous')).toBe(false);
    expect(acc.observeBalance(id, 1, at, { at, credits: 12, groups: [] }, quotaBinding(db.get(key)!))).toBe(true);
    const reopen = () => {
      fs.writeFileSync(quotaFile, JSON.stringify({ [id]: [{ model: 'old', percent: 99, resetAt: null, at: at - 100 }] }));
      const manager = new CodeBuddyAccounts({
        store, now: () => now, localCredFile: () => local,
        resolveCodeBuddy: () => 'mock', spawnAcp: userInfoAcp([]),
      });
      cleanups.push(() => manager.dispose());
      return manager;
    };
    now += 100;
    const first = reopen();
    const signal = new AbortController().signal;
    expect(first['quotaOf'](db.get(key)!)).toEqual(original.value);
    expect(await first.refreshSnapshot(id, 1, signal)).toBe(true);
    expect(db.get(key)?.observation?.quota).toEqual(original);
    expect(db.get(key)?.observation?.credits).toMatchObject({ checkedAt: at, fetchedAt: at, value: { credits: 12 } });
    expect(first.list({ probe: false }).list[0]).not.toHaveProperty('credits');
    expect(db.get(key)?.observation?.credits?.value?.at).toBe(at);
    expect(first.observeBalance(id, 1, ++now)).toBe(true);
    first.noteQuota(id, { model: 'current', percent: 44, resetAt: null }, 1);
    expect(db.get(key)?.observation?.credits).toMatchObject({ status: 'failed', fetchedAt: at, value: { credits: 12 } });
    now++;
    expect(await flows.add({ method: 'importLocal', accountId: id })).toBe(id);
    now++;
    const second = reopen();
    expect(second.list({ probe: false }).list[0]).not.toHaveProperty('quota');
    expect(await second.refreshSnapshot(id, 2, signal)).toBe(true);
    expect(db.get(key)?.observation).toMatchObject({ quota: { value: null, checkedAt: null }, credits: { value: null } });
  });

  it('transcript 回填：每个模型取最新非空 quota，跳过 null / 过期项，并入后持久化并推 onChanged', async () => {
    const quotaFile = path.join(tmp, 'codebuddy-quota.json');
    const now = Date.now();
    const { acc, local, store, changed } = await setup();
    writeCred(local);
    const a1 = await flows.add({ method: 'importLocal' });
    const dir = store.state.codebuddyAccounts.list.find((x) => x.id === a1)!.dir;
    const proj = path.join(dir, '.codebuddy', 'projects', 'p1');
    fs.mkdirSync(proj, { recursive: true });
    const sec = (ms: number) => String(Math.floor(ms / 1000));
    const row = (ts: number, quota: unknown) => JSON.stringify({ timestamp: ts, providerData: { rawUsage: { quota } } });
    fs.writeFileSync(
      path.join(proj, 's1.jsonl'),
      [
        row(now - 5000, { model: 'ds-flash', percent: 10, reset_at: sec(now + 3_600_000), shared_models: [] }),
        row(now - 4000, null),
        row(now - 3000, { model: 'ds-flash', percent: 20, reset_at: sec(now + 3_600_000), shared_models: [] }),
        row(now - 2000, { model: 'hy4-flash', percent: 5, reset_at: sec(now + 7_200_000), shared_models: [] }),
        row(now - 1000, { model: 'old-model', percent: 99, reset_at: sec(now - 60_000), shared_models: [] }),
        row(now - 500, null),
        '{broken json "quota":{',
      ].join('\n') + '\n',
    );
    const stale = path.join(proj, 'stale.jsonl');
    fs.writeFileSync(stale, row(now, { model: 'stale-file', percent: 1, reset_at: sec(now + 3_600_000) }) + '\n');
    const old = new Date(now - 10 * 24 * 3600_000);
    fs.utimesSync(stale, old, old);

    changed.mockClear();
    acc.list();
    acc.list();
    const models = () => acc['quotaOf'](store.accountDb.get({ family: 'codebuddy', id: a1 })!);
    await until(() => models().length === 2);
    const quota = models();
    expect(quota.map((q) => [q.model, q.percent]).sort()).toEqual([['ds-flash', 20], ['hy4-flash', 5]]);
    expect(quota.find((q) => q.model === 'ds-flash')).toMatchObject({ resetAt: Math.floor((now + 3_600_000) / 1000) * 1000, at: now - 3000 });
    await until(() => changed.mock.calls.length > 0);
    expect(fs.existsSync(quotaFile)).toBe(false);
  });

  it('额度观测、切换、改名、执行中不能移除、移除保留目录和凭据', async () => {
    const { acc, local, store, changed, setRunning } = await setup();
    writeCred(local);
    const a1 = await flows.add({ method: 'importLocal' });
    // 第二个账号：直接写一个不同 uid 的凭据
    writeCred(local, { uid: 'uid-9', nickname: '另一个' });
    const a2 = await flows.add({ method: 'importLocal' });
    expect(acc.activeId()).toBe(a1);

    changed.mockClear();
    acc.noteQuota(a1!, { model: 'hy4-flash', percent: 20, resetAt: null });
    expect(changed).toHaveBeenCalledTimes(1);
    acc.noteQuota(a1!, { model: 'hy4-flash', percent: 20, resetAt: null });
    expect(changed).toHaveBeenCalledTimes(1);
    expect(acc['quotaOf'](store.accountDb.get({ family: 'codebuddy', id: a1 })!)).toMatchObject([{ model: 'hy4-flash', percent: 20 }]);
    acc.noteQuota('nope', { model: 'm', percent: 1, resetAt: null });

    await acc.switchTo(a2!);
    expect(acc.activeId()).toBe(a2);
    await expect(acc.switchTo('missing')).rejects.toMatchObject({ status: 404 });
    acc.setLabel(a2!, '  备用\n');
    expect(acc.list().list.find((x) => x.id === a2)?.label).toBe('备用');

    setRunning(1);
    await expect(acc.remove(a1!)).rejects.toMatchObject({ status: 409 });
    await expect(acc.remove(a1!, { force: true })).rejects.toMatchObject({ status: 409 });
    setRunning(0);
    const dir1 = store.state.codebuddyAccounts.list.find((x) => x.id === a1)!.dir;
    await acc.remove(a1!);
    expect(fs.existsSync(credFileIn(dir1))).toBe(true);
    expect(store.accountDb.get({ family: 'codebuddy', id: a1! })?.removedAt).toEqual(expect.any(Number));
    expect(store.state.codebuddyAccounts.list.map((x) => x.id)).toEqual([a2]);
  });

  it('同一身份重复的账号被隐藏，dedupe 软移除', async () => {
    const { acc, local, store } = await setup();
    writeCred(local);
    await flows.add({ method: 'importLocal' });
    // 模拟旧数据里的重复条目
    const dup = path.join(process.env.COSYEE_CODEBUDDY_ACCOUNTS_DIR!, 'dup0000001');
    writeCred(credFileIn(dup));
    store.accountDb.write([{ op: 'add', family: 'codebuddy', place: 'host', directoryPlace: 'host', account: {
      id: 'dup0000001', label: '', dir: dup, createdAt: Date.now() + 1000, identityHash: hashUid('uid-1')!,
    } }]);
    expect(acc.list().duplicates).toBe(1);
    expect(acc.list().list).toHaveLength(1);
    expect(await acc.dedupe()).toEqual({ removed: 1, skipped: 0 });
    expect(fs.existsSync(credFileIn(dup))).toBe(true);
    expect(store.accountDb.get({ family: 'codebuddy', id: 'dup0000001' })?.removedAt).toEqual(expect.any(Number));
  });

  it('探测取消先返回，kill 后至真实 close 保持采集占用，只允许软移除', async () => {
    const child = fakeAcp(() => 'none');
    const kill = vi.spyOn(child, 'kill').mockReturnValue(true);
    const { acc, store, local } = await setup({ spawnAcp: () => child });
    writeCred(local);
    const id = await flows.add({ method: 'importLocal' });
    const db = store.accountDb;
    const key = { family: 'codebuddy' as const, id };
    const controller = new AbortController();
    const result = acc.refreshSnapshot(id, 1, controller.signal);
    controller.abort();
    try {
      expect(await result).toBe(false);
      expect(kill).toHaveBeenCalled();
      expect(accountUseCount(db, key, 'collection')).toBe(1);
      await acc.remove(id);
      const purge = createAccountPurge(db, { inspect: () => { throw new Error('不应开始清理'); } });
      await expect(purge({ ...key, confirm: 'purge' })).rejects.toThrow(/占用/);
    } finally {
      child.emit('close', 0);
      kill.mockRestore();
    }
    await until(() => accountUseCount(db, key) === 0);
  });

  it('延迟 transcript 和积分读取分别挡住彻底清理，移除后旧结果不写回', async () => {
    let finishCredits!: (value: boolean) => void;
    let finishScan!: () => void;
    const refreshCredits = vi.fn(() => new Promise<boolean>((resolve) => { finishCredits = resolve; }));
    const { acc, store, local, changed } = await setup({ collectBalance: refreshCredits });
    const db = store.accountDb;
    writeCred(local);
    const id = await flows.add({ method: 'importLocal' });
    const key = { family: 'codebuddy' as const, id };
    const scan = vi.spyOn(quotaIO, 'scanTranscriptQuota').mockImplementation((_dir, at) =>
      new Promise((resolve) => { finishScan = () => resolve([{ model: 'model', percent: 10, at, resetAt: null }]); }));
    try {
      acc.list({ probe: false });
      expect(scan).not.toHaveBeenCalled();
      expect(refreshCredits).not.toHaveBeenCalled();
      expect(accountUseCount(db, key)).toBe(0);
      acc.list();
      expect(refreshCredits).not.toHaveBeenCalled();
      const probe = acc.refreshSnapshot(id, 1, new AbortController().signal, true);
      await until(() => refreshCredits.mock.calls.length === 1 && accountUseCount(db, key, 'collection') === 2);
      expect(scan).toHaveBeenCalledTimes(1);
      expect(refreshCredits).toHaveBeenCalledTimes(1);
      await acc.remove(id);
      const purge = createAccountPurge(db, { inspect: () => { throw new Error('不应开始清理'); } });
      const revision = db.revision;
      changed.mockClear();
      await expect(purge({ ...key, confirm: 'purge' })).rejects.toThrow(/占用/);
      finishScan();
      await until(() => accountUseCount(db, key) === 1);
      await expect(purge({ ...key, confirm: 'purge' })).rejects.toThrow(/占用/);
      finishCredits(true);
      await probe;
      expect(acc.observeBalance(id, 1, Date.now(), { at: Date.now(), credits: 12, groups: [] })).toBe(false);
      await until(() => accountUseCount(db, key) === 0);
      expect(db.revision).toBe(revision);
      expect(changed).not.toHaveBeenCalled();
    } finally {
      finishScan?.();
      finishCredits?.(false);
      scan.mockRestore();
    }
  });

  it('同大小同时间外部换人，在途本地观察、额度回填和后台积分都不能落地', async () => {
    let now = Date.now();
    let finishScan!: () => void;
    const collectBalance = vi.fn(async () => true);
    const { acc, store, local, changed } = await setup({ now: () => now, collectBalance });
    writeCred(local);
    const id = await flows.add({ method: 'importLocal' });
    const db = store.accountDb;
    const key = { family: 'codebuddy' as const, id };
    const file = credFileIn(db.get(key)!.dir!);
    const time = new Date(Math.floor(now / 1000) * 1000);
    fs.utimesSync(file, time, time);
    const original = fs.statSync(file);
    const scan = vi.spyOn(quotaIO, 'scanTranscriptQuota').mockImplementation((_dir, at) =>
      new Promise(resolve => { finishScan = () => resolve([{ model: 'old', percent: 42, at, resetAt: null }]); }));
    const revision = db.revision;
    now++;
    changed.mockClear();
    try {
      const observation = acc.observeLocalLogin(id, 1, new AbortController().signal);
      acc.list();
      expect(scan).toHaveBeenCalledTimes(1);
      expect(collectBalance).not.toHaveBeenCalled();
      writeCred(file, { uid: 'uid-2' });
      fs.utimesSync(file, time, time);
      expect(fs.statSync(file)).toMatchObject({ size: original.size, mtimeMs: original.mtimeMs });
      expect(acc.observeBalance(id, 1, now, { at: now, credits: 19, groups: [] })).toBe(false);
      finishScan();
      await observation;
      await until(() => accountUseCount(db, key) === 0);
      expect(acc.verifySource(id)).toBe(false);
      expect(acc.list().list[0]).toMatchObject({ loggedIn: false, nickname: null });
      expect(collectBalance).not.toHaveBeenCalled();
      expect(db.revision).toBe(revision);
      expect(changed).not.toHaveBeenCalled();
    } finally {
      finishScan?.();
      scan.mockRestore();
    }
  });

  it('只读列表、写操作不触发探测、积分刷新或 transcript 回填，单账号刷新不登录', async () => {
    let now = Date.now();
    const refreshCredits = vi.fn(async () => true);
    const { acc, store, local, envs } = await setup({ collectBalance: refreshCredits, now: () => now });
    const scan = vi.spyOn(acc, 'backfillQuota');
    writeCred(local);
    const id = await flows.add({ method: 'importLocal' });
    const key = { family: 'codebuddy' as const, id };
    acc.setLabel(id, 'new');
    expect(acc.list({ probe: false, refresh: true }).list[0].label).toBe('new');
    expect(envs).toHaveLength(0);
    expect(scan).not.toHaveBeenCalled();
    expect(refreshCredits).not.toHaveBeenCalled();
    now++;
    acc.noteQuota(id, { model: 'flash', percent: 32, resetAt: null });
    expect(store.accountDb.get(key)?.observation?.quota.value).toMatchObject([{ model: 'flash', percent: 32 }]);
    const signal = new AbortController().signal;
    expect(await acc.refreshSnapshot(id, 0, signal)).toBe(false);
    expect(await acc.refreshSnapshot(id, 1, signal)).toBe(true);
    expect(envs).toHaveLength(1);
    expect(store.accountDb.get(key)?.observation?.login.checkedAt).toBe(now);
    expect(JSON.stringify(store.accountDb.get(key))).not.toContain(SECRET);
    expect(refreshCredits).not.toHaveBeenCalled();
  });

  it('撤销探测会关闭进程；旧代次不能覆盖重登结果', async () => {
    let child!: ChildProcess;
    let reply!: () => void;
    const { acc, store, local } = await setup({
      spawnAcp: () => (child = fakeAcp((m, send) => {
        if (m.method === 'initialize') return {};
        if (m.method === '_codebuddy.ai/getUserInfo') {
          reply = () => send({ jsonrpc: '2.0', id: m.id, result: { userInfo: { userNickname: 'old' } } });
          return 'none';
        }
        throw new Error('不应调用其他 ACP 方法');
      })),
    });
    writeCred(local);
    const id = await flows.add({ method: 'importLocal' });
    const key = { family: 'codebuddy' as const, id };
    const controller = new AbortController();
    const cancelled = acc.refreshSnapshot(id, 1, controller.signal);
    controller.abort();
    expect(await cancelled).toBe(false);
    expect(child.kill).toHaveBeenCalled();
    const pending = acc.refreshSnapshot(id, 1, new AbortController().signal);
    await until(() => !!reply);
    writeCred(local, { nickname: 'fresh' });
    expect(await flows.add({ method: 'importLocal', accountId: id })).toBe(id);
    reply();
    expect(await pending).toBe(false);
    expect(store.accountDb.get(key)).toMatchObject({ generation: 2, observation: { nickname: 'fresh' } });
  });

  it.each(['browser', 'importLocal'])('已引用源 %s 原凭据过期仍可同 UID 重登，主账号墓碑继续保护', async (method) => {
    let uid = 'uid-1';
    const { acc, local, store } = await setup({
      spawnAcp: (_bin, env) => fakeAcp((m) => {
        if (m.method === 'initialize') return { authMethods: [{ id: 'internal' }] };
        if (m.method === 'authenticate') writeCred(credFileIn(env.USERPROFILE ?? env.HOME!), { uid, nickname: 'updated' });
        return {};
      }),
    });
    const db = store.accountDb;
    const id = 'sharedsource';
    const dir = path.join(tmp, id);
    const key = { family: 'codebuddy' as const, id };
    const main = { family: 'claude' as const, id: 'linkedmain' };
    const file = credFileIn(dir);
    writeCred(file, { refreshExp: 1 });
    const original = fs.readFileSync(file);
    const api = { kind: 'codebuddy' as const, codebuddyAccountId: id, tag: 'custom' as const };
    db.write([
      { op: 'add', directoryPlace: 'host', family: key.family, account: { id, dir, label: '', createdAt: 1,
        ...(method === 'browser' && { identityHash: hashUid(uid)! }) } },
      { op: 'add', directoryPlace: 'host', family: main.family, account: { id: main.id, label: '', dir: path.join(tmp, main.id), createdAt: 2 }, api },
    ]);
    const retry = async () => {
      writeCred(local, { uid, nickname: 'updated' });
      const job = flows.start({ method, accountId: id });
      const result = await flows.wait(job, uid === 'different' ? 'failed' : 'done');
      expect(flows.facade.listLogins()).toEqual([]);
      expect(accountUseCount(db, key)).toBe(0);
      return result;
    };
    const mismatch = async () => {
      uid = 'different';
      const before = db.revision;
      const bytes = fs.readFileSync(file);
      expect(await retry()).toMatchObject({ status: 'failed', error: '该账号已被主账号引用，请使用原身份重新登录' });
      expect(db.revision).toBe(before);
      expect(fs.readFileSync(file)).toEqual(bytes);
      expect(accountUseCount(db, key)).toBe(0);
      uid = 'uid-1';
    };
    expect(readCredFile(file).loggedIn).toBe(false);
    await mismatch();
    for (const generation of [2, 3]) {
      const prior = db.get(main);
      expect(await retry()).toMatchObject({ status: 'done', accountId: id });
      expect(db.get(key)).toMatchObject({ id, dir, generation, identityHash: hashUid(uid), source: method });
      expect(db.get(main)).toEqual(prior);
      expect(fs.readFileSync(file)).not.toEqual(original);
      expect(readCredFile(file).loggedIn).toBe(true);
      if (generation === 2) {
        db.write([{ op: 'remove', key: main, at: Date.now() }]);
        await mismatch();
      }
    }
  });

  it.each(['free', 'bound', 'tombstone'])('本地 UID 更换 %s 隔离旧额度，已引用源始终保留原身份', async (kind) => {
    let now = Date.now();
    const quotaFile = path.join(tmp, 'quota.json');
    const collectBalance = vi.fn(async () => true);
    const { acc, local, store, envs } = await setup({ now: () => now, collectBalance });
    const db = store.accountDb;
    writeCred(local);
    const id = await flows.add({ method: 'importLocal' });
    const key = { family: 'codebuddy' as const, id };
    const file = credFileIn(db.get(key)!.dir!);
    const main = { family: 'claude' as const, id: 'boundmain' };
    if (kind !== 'free') {
      db.write([{ op: 'add', directoryPlace: 'host', family: main.family,
        account: { id: main.id, label: '', createdAt: now, dir: path.join(tmp, main.id) },
        api: { kind: 'codebuddy', codebuddyAccountId: id, tag: 'custom' } }]);
      if (kind === 'tombstone') db.write([{ op: 'remove', key: main, at: now }]);
    }
    const originalMain = db.get(main);
    const q = { model: 'model', percent: 18, resetAt: null };
    const observe = (generation: number) => acc.observeLocalLogin(id, generation, new AbortController().signal);
    now++;
    acc.noteQuota(id, q, 1);
    db.write([{ op: 'observe', key, generation: 1, value: { at: now, credits: { at: now, credits: 12, groups: [] } } }]);
    const original = db.get(key)!;
    expect(original.observation?.credits?.value?.credits).toBe(12);
    expect(original.observation?.quota.value).toMatchObject([q]);
    now++;
    await observe(1);
    expect(db.get(key)).toEqual(original);
    writeCred(file, { uid: 'another', refreshExp: now - 1 });
    await observe(1);
    expect(db.get(key)).toEqual(original);
    writeCred(file, { uid: 'another' });
    const bytes = fs.readFileSync(file);
    expect(acc.verifySource(id)).toBe(false);
    const conflicted = acc.list({ probe: false }).list[0]!;
    expect(conflicted).toMatchObject({ loggedIn: false, nickname: null, plan: null });
    expect(conflicted).not.toHaveProperty('quota');
    expect(conflicted).not.toHaveProperty('credits');
    expect(collectBalance).not.toHaveBeenCalled();
    expect(await acc.refreshSnapshot(id, 1, new AbortController().signal)).toBe(false);
    expect(db.get(key)).toEqual(original);
    const late = observe(1);
    db.write([{ op: 'observe', key, generation: 1, value: { at: now + 1, nickname: 'later' } }]);
    await late;
    expect(db.get(key)).toMatchObject({ generation: 1, observation: { nickname: 'later' } });
    now += 2;
    await observe(1);
    expect(db.get(key)).toMatchObject({
      generation: 2, identityHash: hashUid(kind === 'free' ? 'another' : 'uid-1'),
      observation: { login: { status: kind === 'free' ? 'loggedIn' : 'invalid', lastLoginAt: null },
        quota: { value: null }, credits: { value: null } },
    });
    expect(acc.verifySource(id, 'another')).toBe(kind === 'free');
    expect(acc.list({ probe: false }).list[0]).not.toHaveProperty('quota');
    expect(acc.list({ probe: false }).list[0]).not.toHaveProperty('credits');
    expect(collectBalance).not.toHaveBeenCalled();
    expect(fs.existsSync(quotaFile)).toBe(false);
    const revision = db.revision;
    now++;
    await observe(2);
    await observe(1);
    acc.noteQuota(id, q, 1);
    const scan = vi.spyOn(quotaIO, 'scanTranscriptQuota').mockResolvedValue([{ ...q, at: now - 20 }]);
    try {
      if (kind !== 'free') acc.noteQuota(id, q, 2);
      expect(await acc.backfillQuota(id)).toBe(false);
      expect(scan).toHaveBeenCalledTimes(kind === 'free' ? 1 : 0);
    } finally {
      scan.mockRestore();
    }
    expect(db.revision).toBe(revision);
    expect(db.get(main)).toEqual(originalMain);
    expect(fs.readFileSync(file)).toEqual(bytes);
    expect(envs).toHaveLength(0);
  });

  it('v1 已核实的本地 UID 不随外部覆盖改绑，重开无证据时不展示历史额度或积分', async () => {
    let now = Date.now();
    const { acc, store, local, envs } = await setup({ now: () => now });
    const db = store.accountDb;
    const key = { family: 'codebuddy' as const, id: 'legacycb' };
    const dir = path.join(tmp, key.id);
    const file = credFileIn(dir);
    writeCred(file);
    db.write([
      { op: 'add', directoryPlace: 'host', family: key.family, account: { id: key.id, dir, createdAt: now, label: '' } },
      { op: 'observe', key, generation: 1, value: { at: now, quota: [{ model: 'old', percent: 18, resetAt: null, at: now }],
        credits: { at: now, credits: 12, groups: [] } } },
    ]);
    expect(acc.verifySource(key.id)).toBe(true);
    const revision = db.revision;
    const signal = new AbortController().signal;
    now++;
    writeCred(file, { uid: 'second' });
    await acc.observeLocalLogin(key.id, 1, signal);
    expect(await acc.refreshSnapshot(key.id, 1, signal)).toBe(false);
    expect(acc.verifySource(key.id)).toBe(false);
    expect(envs).toHaveLength(0);
    expect(db.revision).toBe(revision);
    const again = new CodeBuddyAccounts({ store, resolveCodeBuddy: () => 'mock', localCredFile: () => local, now: () => now });
    cleanups.push(() => again.dispose());
    const entry = again.list({ probe: false }).list[0]!;
    expect(entry).not.toHaveProperty('quota');
    expect(entry).not.toHaveProperty('credits');
    expect(db.revision).toBe(revision);
    writeCred(file);
    expect(await acc.refreshSnapshot(key.id, 1, signal)).toBe(true);
    expect(db.get(key)).toMatchObject({ identityHash: hashUid('uid-1'), generation: 2,
      observation: { quota: { value: null }, credits: { value: null } } });
  });

  it('探测返回另一 UID 或等待中换入另一 UID，不能写 SQL、缓存或通知', async () => {
    const collectBalance = vi.fn(async () => true);
    const { acc, store, local, changed } = await setup({ collectBalance });
    writeCred(local);
    const id = await flows.add({ method: 'importLocal' });
    const key = { family: 'codebuddy' as const, id };
    const db = store.accountDb;
    const file = credFileIn(db.get(key)!.dir!);
    const revision = db.revision;
    const signal = new AbortController().signal;
    const result = { kind: 'ok' as const, loggedIn: true, nickname: 'other', enterprise: 'other', uidHash: hashUid('other') };
    const probe = vi.spyOn(acc, 'probeDir').mockResolvedValueOnce(result);
    changed.mockClear();
    expect(await acc.refreshSnapshot(id, 1, signal)).toBe(false);
    probe.mockResolvedValueOnce({ ...result, uidHash: null });
    expect(await acc.refreshSnapshot(id, 1, signal)).toBe(false);
    probe.mockResolvedValueOnce({ ...result, uidHash: hashUid('uid-1') });
    const pending = acc.refreshSnapshot(id, 1, signal);
    writeCred(file, { uid: 'other' });
    expect(await pending).toBe(false);
    expect(db.revision).toBe(revision);
    expect(collectBalance).not.toHaveBeenCalled();
    expect(changed).not.toHaveBeenCalled();
    expect(acc.list({ probe: false }).list[0]).toMatchObject({ loggedIn: false, nickname: null, plan: null });
    probe.mockRestore();
  });

  it('主动刷新区分暂时不可读和确证缺失，不启动探测或拼入余额', async () => {
    let now = Date.now();
    const collectBalance = vi.fn(async () => true);
    const { store, acc, envs, local } = await setup({ now: () => now, collectBalance });
    writeCred(local);
    const id = await flows.add({ method: 'importLocal' });
    const key = { family: 'codebuddy' as const, id };
    const db = store.accountDb;
    const row = db.get(key)!;
    const file = credFileIn(row.dir!);
    const refresh = () => acc.refreshSnapshot(id, 1, new AbortController().signal);
    now++;
    fs.writeFileSync(file, '{');
    expect(await refresh()).toBe(false);
    expect(db.get(key)).toEqual(row);
    fs.unlinkSync(file);
    expect(await refresh()).toBe(true);
    expect(db.get(key)?.observation?.login).toMatchObject({ status: 'loggedOut', checkedAt: now });
    expect(collectBalance).not.toHaveBeenCalled();
    expect(envs).toHaveLength(0);
  });

  it('原身份验证与登录有效性独立，过期仍可核对，错误 UID 或显式登出拒绝', async () => {
    const { acc, local, store } = await setup();
    writeCred(local);
    const id = await flows.add({ method: 'importLocal' });
    const file = credFileIn(store.accountDb.get({ family: 'codebuddy', id })!.dir!);
    writeCred(file, { refreshExp: 1 });
    expect(acc.verifySource(id)).toBe(true);
    expect(acc.verifySource(id, 'uid-1')).toBe(true);
    expect(acc.verifySource(id, 'unknown')).toBe(false);
    fs.writeFileSync(file + '.logged-out', '');
    expect(acc.verifySource(id)).toBe(false);
  });

  it('换入后新建的主账号引用仍能阻止改绑，回滚文件并归还重登占用', async () => {
    const { acc, local, store } = await setup();
    const db = store.accountDb;
    // 未登记 UID 且原凭据不可识别，门面允许尝试重登；换入期间出现引用后必须拒绝。
    const id = 'unknownbefore';
    const key = { family: 'codebuddy' as const, id };
    const dir = path.join(tmp, id);
    db.write([{ op: 'add', directoryPlace: 'host', family: key.family, account: { id, dir, label: '', createdAt: 1 } }]);
    const file = credFileIn(dir);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{}');
    const original = fs.readFileSync(file);
    writeCred(local, { uid: 'changed' });
    const rename = fs.promises.rename;
    let revision = 0;
    const swap = vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
      await rename(from, to);
      if (to !== file || revision) return;
      expect(fs.readFileSync(file)).not.toEqual(original);
      expect(accountUseCount(db, key, 'operation')).toBe(1);
      expect(acc.isLoggingIn(id)).toBe(true);
      db.write([{ op: 'add', directoryPlace: 'host', family: 'claude',
        account: { id: 'newmain', label: '', createdAt: 1, dir: path.join(tmp, 'newmain') },
        api: { kind: 'codebuddy', codebuddyAccountId: id, tag: 'custom' } }]);
      revision = db.revision;
    });
    try {
      expect(await failure({ method: 'importLocal', accountId: id })).toBe('该账号已被主账号引用，请使用原身份重新登录');
    } finally {
      swap.mockRestore();
    }
    expect(db.revision).toBe(revision);
    expect(db.get(key)?.generation).toBe(1);
    expect(db.get(key)?.identityHash).toBeUndefined();
    expect(acc.isLoggingIn(id)).toBe(false);
    expect(db.hasCodeBuddyReference(id)).toBe(true);
    expect(fs.readFileSync(file)).toEqual(original);
    expect(accountUseCount(db, key)).toBe(0);
  });

  it('引用源缺少可核对的旧 UID 时拒绝替换，不能从新凭据反推', async () => {
    const { acc, local, store } = await setup();
    const db = store.accountDb;
    const id = 'unknownuid';
    const dir = path.join(tmp, id);
    const account = { id, label: '', dir, createdAt: 1 };
    db.write([
      { op: 'add', directoryPlace: 'host', family: 'codebuddy', account },
      { op: 'add', directoryPlace: 'host', family: 'claude', account: { ...account, id: 'boundmain', dir: path.join(tmp, 'boundmain') },
        api: { kind: 'codebuddy', codebuddyAccountId: id, tag: 'custom' } },
    ]);
    writeCred(local);
    fs.mkdirSync(dir);
    const revision = db.revision;
    expect(await failure({ method: 'importLocal', accountId: id })).toBe('该账号已被主账号引用，请使用原身份重新登录');
    expect(db.revision).toBe(revision);
    expect(fs.existsSync(credFileIn(dir))).toBe(false);
  });

  it('仍有主账号时预检和提交都拒绝；只剩历史引用后允许手动移除但不自动去重', async () => {
    const stopAccount = vi.fn(() => true);
    const { acc, store, local } = await setup({ stopAccount });
    writeCred(local);
    await flows.add({ method: 'importLocal' });
    const id = 'dupsource';
    const dir = path.join(tmp, id);
    writeCred(credFileIn(dir));
    const before = fs.readFileSync(credFileIn(dir), 'utf8');
    const account = { id, dir, label: '', createdAt: Date.now() + 1000 };
    const main = { family: 'claude' as const, id: 'mainaccount' };
    store.accountDb.write([
      { op: 'add', place: 'host', directoryPlace: 'host', family: 'codebuddy', account: { ...account, identityHash: hashUid('uid-1')! } },
      { op: 'add', place: 'host', directoryPlace: 'host', family: main.family, account: { ...account, id: main.id, dir: path.join(tmp, main.id) },
        api: { kind: 'codebuddy', codebuddyAccountId: id, tag: 'custom' } },
    ]);
    expect(flows.facade.previewRemove(id, 'codebuddy')).toMatchObject({ canRemove: false, reasons: [expect.stringContaining('主账号')] });
    await expect(flows.facade.remove(id, 'codebuddy')).rejects.toThrow('主账号');
    await expect(acc.remove(id)).rejects.toMatchObject({ status: 409 });
    expect(await acc.dedupe()).toEqual({ removed: 0, skipped: 1 });
    store.accountDb.write([{ op: 'remove', key: main, at: Date.now() }]);
    expect(await acc.dedupe()).toEqual({ removed: 0, skipped: 1 });
    expect(stopAccount).not.toHaveBeenCalled();
    expect(flows.facade.previewRemove(id, 'codebuddy')).toMatchObject({ canRemove: true, reasons: [] });
    await flows.facade.remove(id, 'codebuddy');
    expect(store.accountDb.get({ family: 'codebuddy', id })?.removedAt).toEqual(expect.any(Number));
    expect(store.accountDb.hasCodeBuddyReference(id)).toBe(true);
    expect(fs.readFileSync(credFileIn(dir), 'utf8')).toBe(before);
  });

  it('只剩历史关联的最后一个 CodeBuddy 账号可直接移除，停进程期间新增的关联仍受保护', async () => {
    const id = 'source01', main = { family: 'claude', id: 'main01' } as const;
    const stopAccount = vi.fn(() => true);
    const { store, acc } = await setup({ stopAccount });
    const db = store.accountDb, dir = path.join(tmp, id);
    const source = { family: 'codebuddy', id } as const;
    const account = { id, dir, label: '', createdAt: 1 };
    writeCred(credFileIn(dir));
    db.write([
      { op: 'add', family: source.family, place: 'host', directoryPlace: 'host', account: { ...account, identityHash: hashUid('uid-1')! } },
      { op: 'active', family: source.family, id },
      { op: 'add', family: main.family, place: 'host', account: { ...account, id: main.id, dir: path.join(tmp, main.id) },
        api: { kind: 'codebuddy', codebuddyAccountId: id } },
      { op: 'remove', key: main, at: 2 },
    ]);
    expect(flows.facade.list('codebuddy')).toMatchObject([{ id, isDefault: true }]);
    expect(flows.facade.previewRemove(id, 'codebuddy').canRemove).toBe(true);
    stopAccount.mockImplementationOnce(() => {
      db.write([{ op: 'restore', key: main, place: 'host' }]);
      return true;
    });
    await expect(flows.facade.remove(id, 'codebuddy')).rejects.toMatchObject({ status: 409 });
    expect(stopAccount).toHaveBeenCalledWith(id);
    expect(db.byCodeBuddyReference(id)).toEqual([main]);
    expect(db.get(source)?.removedAt).toBeNull();
    db.write([{ op: 'remove', key: main, at: 3 }]);
    await flows.facade.remove(id, 'codebuddy');
    expect(flows.facade.list('codebuddy')).toEqual([]);
    expect(store.state.codebuddyAccounts.list).toEqual([]);
    expect(db.snapshot().active.codebuddy).toBeNull();
    expect(db.get(main)?.removedAt).toBe(3);
    expect(db.get(source)?.removedAt).toEqual(expect.any(Number));
    expect(acc.verifySource(id)).toBe(false);

    store.closeAccounts();
    const reopened = await setup();
    const next = reopened.store.accountDb;
    expect(flows.facade.list('codebuddy')).toEqual([]);
    expect(next.hasCodeBuddyReference(id)).toBe(true);
    next.write([{ op: 'restore', key: main, place: 'host' }]);
    expect(reopened.acc.verifySource(id)).toBe(false);
    expect(reopened.acc.accountFor(id)).toBeNull();
    next.write([{ op: 'restore', key: source, place: 'host', directoryPlace: 'host' }]);
    expect(reopened.acc.verifySource(id)).toBe(true);
    expect(flows.facade.previewRemove(id, 'codebuddy').canRemove).toBe(false);
  });

  it('探测说凭据失效：显示未登录，凭据文件变了以后作废这个结论', async () => {
    let valid = true;
    const { acc, local, store } = await setup({
      spawnAcp: () => fakeAcp((m) => {
        if (m.method === 'initialize') return {};
        if (m.method === '_codebuddy.ai/getUserInfo') return valid ? { userInfo: { userId: 'uid-1', userNickname: '小明' } } : {};
        return {};
      }),
    });
    writeCred(local);
    valid = false;
    const id = await flows.add({ method: 'importLocal' });
    await acc.triggerRefresh(id!);
    await until(() => acc.loggedIn(id!) === false);
    const dir = store.state.codebuddyAccounts.list[0]!.dir;
    await new Promise((r) => setTimeout(r, 20));
    writeCred(credFileIn(dir), { nickname: '小明2' });
    expect(acc.loggedIn(id!)).toBe(true);
  });
});
// ───────────── 组件：版本 / 升级 ─────────────

describe('CodeBuddyCli', () => {
  const info = { execPath: 'C:\npm\node_modules\@tencent-ai\codebuddy-code\bin\codebuddy', rawPath: 'C:\npm\codebuddy.cmd', installKind: 'npm' as const };
  const mk = (over: Partial<ConstructorParameters<typeof CodeBuddyCli>[0]> = {}) => {
    let ver = '2.187.0';
    const retireAll = vi.fn();
    const onUpdated = vi.fn();
    const runCommand = vi.fn(async (_cmd: string, args: string[]) => {
      if (args.includes('--version')) return { code: 0, stdout: `${ver}\n`, stderr: '' };
      ver = '2.190.0';
      return { code: 0, stdout: 'added 1 package', stderr: '' };
    });
    let stat = 1;
    const cli = new CodeBuddyCli({
      resolveCodeBuddy: () => info,
      env: () => ({ PATH: '' }),
      statFile: () => ({ mtimeMs: stat, size: 1 }),
      runCommand,
      findNpm: () => 'C:\nodejs\npm.cmd',
      fetch: (async () => new Response(JSON.stringify({ version: '2.190.0' }), { status: 200, headers: { 'content-type': 'application/json' } })) as any,
      pool: { stats: () => ({ processes: 2, sessions: 3, busy: 1 }), runningCount: () => 1, retireAll, stopAll: () => ({ stopped: true, running: 0 }) },
      onUpdated,
      ...over,
    });
    return { cli, runCommand, retireAll, onUpdated, bump: () => { stat++; } };
  };

  it('状态、查最新版、用 npm 升级后回收空闲进程', async () => {
    const { cli, runCommand, retireAll, onUpdated, bump } = mk();
    const s0 = await cli.status();
    expect(s0).toMatchObject({ installed: true, custom: false, installKind: 'npm', version: '2.187.0', updateAvailable: false, processes: 2, busy: 1 });
    const s1 = await cli.check();
    expect(s1).toMatchObject({ latest: '2.190.0', updateAvailable: true, checkError: null });
    bump();
    await cli.update();
    await cli.waitForJob();
    const npmCall = runCommand.mock.calls.find((c) => c[1][0] === 'install')!;
    expect(npmCall[0]).toBe('C:\nodejs\npm.cmd');
    expect(npmCall[1]).toEqual(['install', '-g', '@tencent-ai/codebuddy-code@latest']);
    expect(retireAll).toHaveBeenCalled();
    expect(onUpdated).toHaveBeenCalled();
    expect((await cli.status()).version).toBe('2.190.0');
    cli.dispose();
  });

  it('自定义程序不升级；找不到 npm 失败', async () => {
    const custom = mk({ resolveCodeBuddy: () => ({ ...info, installKind: 'custom' }) });
    await expect(custom.cli.update()).rejects.toMatchObject({ status: 409 });
    const noNpm = mk({ findNpm: () => null });
    await noNpm.cli.update();
    await noNpm.cli.waitForJob();
    expect((await noNpm.cli.status()).job).toMatchObject({ state: 'failed' });
    expect((await noNpm.cli.status()).job?.error).toMatch(/找不到 npm/);
  });
});
