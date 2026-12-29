// 虚拟机 Antigravity 账号：独立目录、先登记再登录、失败恢复凭据，任何入口都不在本机启动 agy。
import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgyQuota } from '@cosyee/shared';
import { AgyAccounts, type AgyAccountsDeps } from './accounts/agy.js';
import { agyAccountArgs, agyAccountEnv } from './accounts/agy-env.js';
import { isolatedAccountsRoot } from './accounts/isolated.js';
import { fault } from './engine/contract.js';
import { quotaInfoToAgy } from './usage.js';
import { StateStore } from './workspaces.js';

const TOKEN = 'antigravity-oauth-token';
const STATE = 'acp-auth-state.json';
const REAL_URL = 'https://accounts.google.com/o/oauth2/auth?client_id=test&state=xyz';
const PUBLIC_URL = '/api/login-page/abc';

let tmp: string;
const saved: Record<string, string | undefined> = {};
const open: Array<{ store: StateStore; accounts: AgyAccounts }> = [];

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-agy-vm-'));
  for (const k of ['COSYEE_HOME', 'COSYEE_AGY_ACCOUNTS_DIR']) saved[k] = process.env[k];
  process.env.COSYEE_HOME = path.join(tmp, 'home');
  process.env.COSYEE_AGY_ACCOUNTS_DIR = path.join(tmp, 'agy-accounts');
});
afterEach(async () => {
  for (const h of open.splice(0)) {
    h.accounts.dispose();
    await until(() => !loginOpen(h.accounts));
    await h.accounts.waitCleanups().catch(() => {});
    await h.store.idle().catch(() => {});
    h.store.closeAccounts();
  }
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

async function until(cond: () => boolean, ms = 2000) {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error('until 超时');
    await new Promise(r => setTimeout(r, 5));
  }
}
const loginOpen = (accounts: AgyAccounts) =>
  accounts.list({ probe: false }).list.some(row => accounts.isLoggingIn(row.id));

class FakeProc extends EventEmitter {
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  pid = 1;
  finish!: (code: number | null) => void;
  exited = new Promise<{ code: number | null; signal: null }>(r => { this.finish = code => r({ code, signal: null }); });
  stop = vi.fn(async () => { this.finish(null); });
  driver = { child: this as unknown as ChildProcess, pid: 1, exited: this.exited, stop: this.stop };
}

const token = (email: string, mark = 'new') =>
  JSON.stringify({ token: { access_token: mark, refresh_token: 'r' }, auth_method: 'oauth', id_token_email: email });
const quota: AgyQuota = { groups: [{ name: 'Gemini', buckets: [{ window: '5h', percent: 40, severity: 'normal', resetsAt: null }] }], at: 5 };

function harness(o: Partial<AgyAccountsDeps> = {}) {
  const deps = o;
  const store = new StateStore(path.join(tmp, 'state.json'));
  const procs: FakeProc[] = [];
  const pages: Array<() => string | null> = [];
  const end = vi.fn(async () => {});
  const host = {
    resolve: vi.fn(() => '/fake/agy'),
    login: vi.fn((): ChildProcess => { throw new Error('不该在本机登录'); }),
    probe: vi.fn((): ChildProcess => { throw new Error('不该在本机探测'); }),
    status: vi.fn(async () => null),
  };
  const start = vi.fn(async () => { const p = new FakeProc(); procs.push(p); return p.driver; });
  const vmQuota = vi.fn(async (): Promise<AgyQuota | null> => quota);
  const vmTest = vi.fn(async () => ({ ok: true, model: 'gemini-4-hydrogen', ms: 1 }));
  const resetAccount = vi.fn();
  const accounts = new AgyAccounts({
    store, resetAccount,
    livePids: () => [123],
    resolveAgy: host.resolve, spawnLogin: host.login, spawnProbe: host.probe, probeStatus: host.status,
    vmLogin: { start, page: l => { pages.push(l.page); return { url: PUBLIC_URL, end }; } },
    vmQuota, vmTest, ...deps,
  });
  open.push({ store, accounts });
  const noHost = () => {
    expect(host.login).not.toHaveBeenCalled();
    expect(host.probe).not.toHaveBeenCalled();
    expect(host.status).not.toHaveBeenCalled();
  };
  return { store, accounts, procs, pages, end, host, start, vmQuota, vmTest, resetAccount, noHost };
}
type H = ReturnType<typeof harness>;

function add(h: H, id: string, o: { email?: string; host?: boolean } = {}): string {
  const dir = path.join(o.host ? process.env.COSYEE_AGY_ACCOUNTS_DIR! : isolatedAccountsRoot('agy'), id);
  fs.mkdirSync(dir, { recursive: true });
  if (o.email) {
    fs.writeFileSync(path.join(dir, TOKEN), token(o.email, 'old'));
    fs.writeFileSync(path.join(dir, STATE), 'old-state');
  }
  h.store.accountDb.write([{ op: 'add', family: 'agy', directoryPlace: o.host ? 'host' : 'vm', account: { id, label: id, dir, createdAt: 1 } }]);
  return dir;
}

async function begin(h: H, id: string, onWaiting: (prompt: unknown) => void = () => {}, host = false) {
  const handle = await h.accounts.beginAccountLogin({ flowId: 'agy-flow', kind: 'agy', mode: 'relogin', accountId: id,
    dir: h.store.accountDb.get({ family: 'agy', id })!.dir!, route: host ? { place: 'host' } : { place: 'vm', via: 'direct' }, signal: new AbortController().signal, onWaiting });
  void handle.done.catch(() => {});
  return handle;
}
async function openPage(h: H, id: string) {
  let prompt: unknown;
  const handle = await begin(h, id, value => { prompt = value; });
  await until(() => h.procs.length > 0);
  h.procs.at(-1)!.stdout.write(`Open this link in a browser to log in with Google:\n\n  ${REAL_URL}\n\nThen paste the authorization code:\n`);
  await until(() => !!prompt);
  return { prompt, handle, proc: h.procs.at(-1)! };
}
const files = (dir: string) => fs.readdirSync(dir).filter(n => n.startsWith(TOKEN) || n.startsWith(STATE)).sort();
const keepsOld = (dir: string) => {
  expect(files(dir)).toEqual([STATE, TOKEN].sort());
  expect(fs.readFileSync(path.join(dir, TOKEN), 'utf8')).toBe(token('a@x.io', 'old'));
  expect(fs.readFileSync(path.join(dir, STATE), 'utf8')).toBe('old-state');
};

describe('虚拟机里的登录', () => {
  it('虚拟机账号拒绝本机登录，也不动原凭据', async () => {
    const h = harness();
    const dir = add(h, 'aaaa1111', { email: 'a@x.io' });
    await expect(begin(h, 'aaaa1111', undefined, true)).rejects.toThrow(/账号目录/);
    expect(h.start).not.toHaveBeenCalled();
    keepsOld(dir);
    h.noHost();
  });

  it('登录成功：真实地址只给虚拟机浏览器，凭据写进独立目录并清掉备份', async () => {
    const h = harness();
    const dir = add(h, 'aaaa1111', { email: 'a@x.io' });
    const { prompt, proc, handle } = await openPage(h, 'aaaa1111');
    const seen = JSON.stringify([prompt, h.accounts.list()]);
    expect(seen).toContain(PUBLIC_URL);
    expect(seen).not.toContain('google.com');
    expect(h.pages[0]!()).toBe(REAL_URL);

    await handle.submitCode!('4/code');
    fs.writeFileSync(path.join(dir, TOKEN), token('a@x.io'));
    proc.finish(0);
    await until(() => !loginOpen(h.accounts));
    const outcome = await handle.done;
    await outcome.swapCredentials!(() => { outcome.commitAccount({ id: 'aaaa1111', dir, place: 'vm', label: '', identityHash: outcome.identityHash, replaces: [] }); });
    outcome.afterCommit?.();
    expect(files(dir)).toEqual([TOKEN]);
    expect(h.accounts.loggedIn('aaaa1111')).toBe(true);
    expect(h.resetAccount).toHaveBeenCalledWith('aaaa1111');
    expect(h.end).toHaveBeenCalledTimes(1);
    h.noHost();
  });

  it.each([
    ['取消', async (_h: H, handle: Awaited<ReturnType<typeof begin>>) => handle.cancel(), '已取消'],
    ['命令失败', async (h: H) => h.procs[0]!.finish(1), '登录进程异常退出'],
    ['没写出凭据', async (h: H) => h.procs[0]!.finish(0), '登录没有完成'],
  ] as const)('%s后恢复登录前的凭据，并能再次登录', async (name, act, error) => {
    const h = harness();
    const dir = add(h, 'aaaa1111', { email: 'a@x.io' });
    const { handle } = await openPage(h, 'aaaa1111');
    expect(files(dir).every(n => n.endsWith('.cosyee-prev'))).toBe(true);
    // 半途写出的凭据不能留下
    if (name === '取消') fs.writeFileSync(path.join(dir, TOKEN), token('b@x.io'));
    await act(h, handle);
    await until(() => !loginOpen(h.accounts));
    await expect(handle.done).rejects.toThrow(error);
    keepsOld(dir);
    expect(h.end).toHaveBeenCalledTimes(1);
    await (await begin(h, 'aaaa1111')).cancel();
    h.noHost();
  });

  it('虚拟机启动失败时恢复凭据，只有引擎自己的中文原因会显示', async () => {
    for (const [thrown, error] of [
      [fault('ACCOUNT_UNAVAILABLE', '网络没有启动'), '网络没有启动'],
      [new Error(`spawn ${REAL_URL}`), '无法在虚拟机里登录 Antigravity'],
    ] as const) {
      const h = harness({ vmLogin: { start: async () => { throw thrown; }, page: () => ({ url: '', end: async () => {} }) } });
      const id = 'aaaa00' + String(error.length).padStart(2, '0');
      const dir = add(h, id, { email: 'a@x.io' });
      const handle = await begin(h, id);
      await until(() => !loginOpen(h.accounts));
      await expect(handle.done).rejects.toThrow(error);
      keepsOld(dir);
    }
  });

  it('服务在登录中途退出，下次启动换回原凭据', () => {
    const h = harness();
    const dir = add(h, 'aaaa1111', { email: 'a@x.io' });
    for (const name of [TOKEN, STATE]) fs.renameSync(path.join(dir, name), path.join(dir, name + '.cosyee-prev'));
    fs.writeFileSync(path.join(dir, TOKEN), token('b@x.io'));
    h.accounts.init();
    keepsOld(dir);
  });

});

describe('虚拟机账号不启动本机 agy', () => {
  it('列表、额度、测试、重置探测和后台刷新都不碰本机', async () => {
    const h = harness();
    const dir = add(h, 'aaaa1111', { email: 'a@x.io' });
    h.accounts.init();
    h.accounts.list({ refresh: true });
    await h.accounts.triggerRefresh('aaaa1111', dir);
    await h.accounts.refreshFromLiveProc('aaaa1111', 123);
    const { generation } = h.store.accountDb.get({ family: 'agy', id: 'aaaa1111' })!;
    expect(h.accounts.supportsSnapshotRefresh('aaaa1111')).toBe(true);
    expect(await h.accounts.refreshSnapshot('aaaa1111', generation, new AbortController().signal, true)).toBe(true);
    expect(h.vmQuota).toHaveBeenCalledWith('aaaa1111', expect.anything(), true);
    expect(h.accounts['observedQuota']('aaaa1111')).toEqual(quota);
    const result = await h.accounts.testAccount('aaaa1111');
    expect(result.ok).toBe(true);
    expect(result).not.toHaveProperty('quota');
    expect(h.vmTest).toHaveBeenCalledTimes(1);
    expect(() => h.accounts.setResetProbe('aaaa1111', true)).toThrow(/不支持重置探测/);
    try { h.accounts.runResetProbe('aaaa1111'); } catch { /* 没开启时报错即可 */ }
    h.noHost();
    expect(h.host.resolve).not.toHaveBeenCalled();
  });

  it('虚拟机里取不到额度时保留原值', async () => {
    const h = harness();
    add(h, 'aaaa1111', { email: 'a@x.io' });
    const { generation } = h.store.accountDb.get({ family: 'agy', id: 'aaaa1111' })!;
    const refresh = () => h.accounts.refreshSnapshot('aaaa1111', generation, new AbortController().signal);
    expect(await refresh()).toBe(true);
    h.vmQuota.mockResolvedValue(null);
    expect(await refresh()).toBe(false);
    expect(h.accounts['observedQuota']('aaaa1111')).toEqual(quota);
  });

  it('同一服务列出两处账号，默认按添加顺序', async () => {
    const vm = harness();
    add(vm, 'cccc3333', { email: 'a@x.io', host: true });
    add(vm, 'bbbb2222', { email: 'b@x.io' });
    expect(vm.accounts.activeId()).toBe('cccc3333');
    expect(vm.accounts.accountFor('cccc3333')).toMatchObject({ id: 'cccc3333' });
    expect(vm.accounts.list({ probe: false }).list.map(a => a.loggedIn)).toEqual([true, true]);
    await vm.accounts.testAccount('bbbb2222');
    expect(vm.vmTest).toHaveBeenCalledOnce();
    vm.noHost();
  });

  it('位置与目录冲突时拒绝，普通账号照常走本机', async () => {
    const h = harness({ livePids: () => [] });
    add(h, 'cccc3333', { email: 'a@x.io', host: true });
    const iso = add(h, 'bbbb2222', { email: 'b@x.io' });
    h.store.accountDb.setPlace({ family: 'agy', id: 'bbbb2222' }, 'host');
    expect(h.accounts.accountFor('bbbb2222')).toBeNull();
    expect(h.accounts.supportsSnapshotRefresh('bbbb2222')).toBe(false);
    await h.accounts.triggerRefresh('bbbb2222', iso);
    await expect(h.accounts.testAccount('bbbb2222')).rejects.toThrow('账号目录');
    await expect(begin(h, 'bbbb2222', undefined, true)).rejects.toThrow('账号目录');
    h.noHost();

    expect(h.accounts.accountFor('cccc3333')).toMatchObject({ id: 'cccc3333' });
    await h.accounts.triggerRefresh('cccc3333', h.accounts.accountFor('cccc3333')!.dir!).catch(() => {});
    expect(h.host.probe).toHaveBeenCalled();
    expect(h.vmQuota).not.toHaveBeenCalled();
  });

  it('没选位置的账号只列出来，不当作可用账号，也不能登录或测试', async () => {
    const h = harness();
    h.store.accountDb.setNodeBindingCheck(() => 'node');
    add(h, 'aaaa1111', { email: 'a@x.io', host: true });
    expect(h.store.accountDb.placeOf({ family: 'agy', id: 'aaaa1111' })).toBeNull();
    expect(h.accounts.activeId()).toBeNull();
    expect(h.accounts.accountFor('aaaa1111')).toBeNull();
    expect(h.accounts.list({ probe: false }).list).toEqual([expect.objectContaining({ id: 'aaaa1111', loggedIn: false, active: false })]);
    await expect(h.accounts.testAccount('aaaa1111')).rejects.toThrow('请先选择运行位置');
    await expect(begin(h, 'aaaa1111', undefined, true)).rejects.toThrow('请先选择运行位置');
    // 后面有能用的账号时跳过它
    add(h, 'bbbb2222', { email: 'b@x.io' });
    expect(h.accounts.activeId()).toBe('bbbb2222');
    h.noHost();
  });

  it('本机网络不可用只拦本机账号', async () => {
    const h = harness({ hostBlocked: () => '本机网络不可用' });
    add(h, 'aaaa1111', { email: 'a@x.io', host: true });
    add(h, 'bbbb2222', { email: 'b@x.io' });
    await expect(h.accounts.testAccount('aaaa1111')).rejects.toThrow('本机网络不可用');
    await expect(begin(h, 'aaaa1111', undefined, true)).rejects.toThrow('本机网络不可用');
    expect(await h.accounts.testAccount('bbbb2222')).toMatchObject({ ok: true });
    await openPage(h, 'bbbb2222');
    h.noHost();
  });

  it('列表不从虚拟机账号的凭据里读邮箱', () => {
    const h = harness();
    add(h, 'aaaa1111', { email: 'a@x.io', host: true });
    add(h, 'bbbb2222', { email: 'b@x.io' });
    expect(h.accounts.list({ probe: false }).list.map(a => a.email)).toEqual(['a@x.io', null]);
  });

  it('本机的环境变量和参数都不接受独立目录', async () => {
    const dir = path.join(isolatedAccountsRoot('agy'), 'aaaa1111');
    fs.mkdirSync(dir, { recursive: true });
    expect(() => agyAccountEnv(dir)).toThrow('只能在虚拟机里使用');
    expect(() => agyAccountArgs(dir)).toThrow('只能在虚拟机里使用');
  });
});

it('引擎额度按最后一个点拆回模型组和窗口', () => {
  const window = (id: string, usedPercent: number) => ({ id, label: id, usedPercent, resetsAt: 9 });
  expect(quotaInfoToAgy({ asOf: 7, windows: [window('Gemini 4.5.5h', 30), window('Gemini 4.5.weekly', 95), window('无窗口', 1)] } as never))
    .toEqual({ at: 7, groups: [{ name: 'Gemini 4.5', buckets: [
      { window: '5h', percent: 30, severity: 'normal', resetsAt: 9 },
      { window: 'weekly', percent: 95, severity: expect.not.stringMatching('normal'), resetsAt: 9 },
    ] }] });
  expect(quotaInfoToAgy(null)).toBeNull();
  expect(quotaInfoToAgy({ asOf: 7, windows: [] } as never)).toBeNull();
});
