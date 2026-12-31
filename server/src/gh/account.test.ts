import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { afterEach, expect, it, vi } from 'vitest';
import { GitHubAuthError, GitHubClient } from '../twofa/github.js';
import { GitHubAccounts } from './account.js';
import { VaultService } from '../vault/service.js';

const secret = 'ghp_fakeOnlyNotARealToken';
const url = 'https://github.com/login/device';
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });
function fixture(env = '', missing = false) {
  const changed = vi.fn(async () => {});
  const children: ReturnType<typeof fake>[] = [];
  function fake() {
    const events = new EventEmitter();
    return Object.assign(events, { stderr: new PassThrough(), kill: vi.fn(() => events.emit('close', null)) });
  }
  const launch = vi.fn((_file: string, args: string[]) => {
    const child = fake();
    children.push(child);
    if (missing) queueMicrotask(() => child.emit('error', Object.assign(Error(secret), { code: 'ENOENT' })));
    if (args[1] === 'logout') queueMicrotask(() => child.emit('close', 0));
    return child as unknown as ChildProcess;
  });
  const service = new GitHubAccounts(changed, { launch, candidates: () => ['fake'], envToken: () => env,
    client: () => new GitHubClient({
      getToken: async () => { if (missing) throw new GitHubAuthError(secret, 'gh_missing'); return secret; },
      fetch: async () => Response.json({ login: 'tester', name: secret, avatar_url: `https://example.invalid/${secret}` },
        { headers: { 'x-oauth-scopes': `repo, ${secret}` } }),
    }),
  });
  function start() {
    const result = service.login();
    const child = children.at(-1)!;
    child.stderr.write(`${secret}\n! First copy your one-time code: 1A2B-`);
    child.stderr.write(`3C4D\nOpen this URL to continue in your web browser: ${url}\n`);
    return result;
  }
  return { service, children, start, launch, changed };
}

it('分片设备码、单流程、完成后刷新并只退出 github.com 当前账号', async () => {
  const f = fixture();
  const login = await f.start();
  expect(login).toEqual({ id: expect.any(String), userCode: '1A2B-3C4D', verificationUrl: url, expiresAt: expect.any(Number) });
  expect(f.launch).toHaveBeenCalledWith('fake', ['auth', 'login', '--web', '-h', 'github.com', '-p', 'https']);
  await expect(f.service.login()).rejects.toMatchObject({ status: 409 });
  await expect(f.service.logout()).rejects.toMatchObject({ status: 409 });
  expect(await f.service.status(login.id)).toEqual({ state: 'pending' });
  f.children[0].emit('close', 0);
  await vi.waitFor(async () => expect(await f.service.status(login.id)).toEqual({ state: 'done' }));
  expect(await f.service.account()).toEqual({ state: 'signed-in', login: 'tester', scopes: ['repo'] });
  await f.service.logout();
  expect(f.launch).toHaveBeenLastCalledWith('fake', ['auth', 'logout', '-h', 'github.com', '-u', 'tester']);
  expect(f.changed).toHaveBeenCalledTimes(2);
});

it('取消、过期可立即重新登录，关闭回收进程', async () => {
  vi.useFakeTimers();
  const f = fixture();
  const first = await f.start();
  expect(await f.service.status(first.id, true)).toEqual({ state: 'cancelled' });
  const next = await f.start();
  await vi.advanceTimersByTimeAsync(next.expiresAt - Date.now());
  expect(await f.service.status(next.id)).toEqual({ state: 'expired' });
  await f.start();
  await f.service.shutdown();
  for (const child of f.children) expect(child.kill).toHaveBeenCalledOnce();
  expect(f.changed).not.toHaveBeenCalled();
});

it('拒绝伪造域名，启动超时和失败输出不泄露令牌', async () => {
  vi.useFakeTimers();
  const f = fixture();
  const failed = expect(f.service.login()).rejects.toThrow('无法取得 GitHub 设备验证码');
  f.children[0].stderr.write(`one-time code: ABCD-EFGH https://github.com.evil.invalid/${secret}`);
  await vi.advanceTimersByTimeAsync(30_000);
  await failed;
  const next = await f.start();
  f.children[1].emit('close', 1);
  await vi.advanceTimersByTimeAsync(1);
  expect(await f.service.status(next.id)).toEqual({ state: 'failed' });
});

it('隐私库切换账号后丢弃旧缓存，退出后不再显示旧账号', async () => {
  let login = 'first';
  const vault = new VaultService({
    getToken: async () => {
      if (!login) throw new GitHubAuthError('未登录', 'gh_logged_out');
      return `fake-token-${login}`;
    },
    fetch: async (url, init) => String(url).endsWith('/user')
      ? Response.json({ login: new Headers(init?.headers).get('authorization')?.split('-').at(-1) })
      : new Response(null, { status: 404 }),
  });
  try {
    expect((await vault.probeState()).gh?.login).toBe('first');
    login = 'second';
    await vault.githubChanged();
    expect(vault.getStatus().gh?.login).toBe('second');
    login = '';
    await vault.githubChanged();
    expect(vault.getStatus().gh).toBeUndefined();
    expect(vault.getStatus().state).toBe('gh_logged_out');
  } finally { vault.dispose(); }
});

it('环境令牌仅展示账号，缺少 gh 不回显原始错误', async () => {
  const f = fixture(secret);
  expect(await f.service.account()).toEqual({ state: 'env', login: 'tester', scopes: ['repo'] });
  await expect(f.service.login()).rejects.toMatchObject({ status: 409 });
  await expect(f.service.logout()).rejects.toMatchObject({ status: 409 });
  expect(f.launch).not.toHaveBeenCalled();
  const missing = fixture('', true);
  expect(await missing.service.account()).toEqual({ state: 'missing-cli' });
  await expect(missing.service.login()).rejects.toThrow('未安装 GitHub CLI');
});
