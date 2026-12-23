import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { CodeBuddyAccountEntry } from '@cosyee/shared';
import { createCodeBuddyHost, locateCodeBuddy, type CodeBuddyHostOptions } from './host.js';
import { createCodeBuddyAdapter } from './index.js';

let dir: string;
beforeEach(() => { dir = mkdtempSync(path.join(tmpdir(), 'cosyee-cb-host-')); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

const entry = (id: string, o: Partial<CodeBuddyAccountEntry> = {}): CodeBuddyAccountEntry =>
  ({ id, label: '', plan: null, loggedIn: true, active: false, isDefault: false, running: 0, ...o });

function setup(rows: CodeBuddyAccountEntry[], o: Partial<CodeBuddyHostOptions> = {}, missing: string[] = []) {
  const list = vi.fn(() => ({ installed: true, list: rows, login: null }) as never);
  const noteQuota = vi.fn();
  const accountFor = vi.fn((id: string) => missing.includes(id) ? null : { id, generation: 1, dir });
  const host = createCodeBuddyHost({ machine: 'local', accounts: { list, noteQuota, accountFor }, ...o });
  return { host, list, noteQuota };
}

it('账号状态与旧服务一致，只读本地不探测', async () => {
  const { host, list } = setup([
    entry('a', { label: '甲', active: true }), entry('b', { nickname: '乙', loggedIn: false }),
    entry('c', { disabled: true }), entry('d', { loggedIn: null }), entry('e'),
  ], {}, ['c', 'e']);
  const rows = await host.accounts();
  expect(rows.map(a => [a.id, a.label, a.state, a.isDefault, a.home])).toEqual([
    ['a', '甲', 'ready', true, dir], ['b', '乙', 'auth-required', false, dir],
    ['c', 'c', 'disabled', false, ''], ['d', 'd', 'unknown', false, dir],
    // 已登录但旧服务不给目录：正在登录或凭据与账号不符
    ['e', 'e', 'auth-required', false, ''],
  ]);
  expect(list.mock.calls).toEqual([[{ probe: false }]]);
});

it('停用账号不能启动，默认账号可用，未接登录时不声明登录', async () => {
  const { host } = setup([entry('a', { active: true }), entry('c', { disabled: true })], {}, ['c']);
  const engine = createCodeBuddyAdapter(host);
  await expect(engine.site('c', 'host')).rejects.toMatchObject({ code: 'ACCOUNT_UNAVAILABLE' });
  expect((await engine.site('a', 'host')).home).toBe(dir);
  expect(await engine.defaultAccount({ kind: 'delegate' })).toBe('a');
  expect(engine.capabilities.some(c => c.id === 'login')).toBe(false);
  expect(engine.capabilities.some(c => c.id === 'quota')).toBe(true);
});

it('额度读观测值，驱动报来的额度写回旧服务', async () => {
  const { host, noteQuota } = setup([
    entry('a', { quota: [{ model: 'm1', percent: 40, resetAt: 9, at: 1 }, { model: 'm2', percent: 5, resetAt: null, at: 1 }] }),
    entry('b'),
  ]);
  const ref = (accountId: string) => ({ machine: 'local', type: 'codebuddy', accountId });
  expect(await host.quota!(ref('a'))).toEqual([
    { id: 'm1', label: 'm1', usedPercent: 40, resetsAt: 9 }, { id: 'm2', label: 'm2', usedPercent: 5 }]);
  expect(await host.quota!(ref('b'))).toBeNull();
  const engine = createCodeBuddyAdapter(host);
  await engine.hostCall!('observeQuota', { id: 'm1', label: 'm1', usedPercent: 41, resetsAt: 10 }, { accountId: 'a' } as never);
  host.observeQuota!(ref('a'), { id: 'm2', label: 'm2', usedPercent: 6 });
  host.observeQuota!(ref('a'), { id: 'm3', label: 'm3', usedPercent: null });
  expect(noteQuota.mock.calls).toEqual([
    ['a', { model: 'm1', percent: 41, resetAt: 10 }], ['a', { model: 'm2', percent: 6, resetAt: null }]]);
});

it('定位：脚本用 Node 启动，.cmd 交给宿主包装，指定的文件不存在时返回空', () => {
  const js = path.join(dir, 'codebuddy.js');
  const cmd = path.join(dir, 'codebuddy.cmd');
  writeFileSync(js, '');
  writeFileSync(cmd, '');
  expect(locateCodeBuddy({ COSYEE_CODEBUDDY: js })).toEqual({ command: expect.stringMatching(/node(\.exe)?$/i), args: [js] });
  expect(locateCodeBuddy({ COSYEE_CODEBUDDY: cmd })).toEqual({ command: cmd });
  expect(locateCodeBuddy({ COSYEE_CODEBUDDY: path.join(dir, 'none.exe') })).toBeUndefined();
});

it('旧会话、账号变化和沙箱安装由宿主注入', async () => {
  const off = () => {};
  const watch = vi.fn(() => off);
  const { host } = setup([entry('a')], { watch, legacy: id => id === 's' ? { accountId: 'a', cwd: dir, nativeId: 's' } : null });
  const engine = createCodeBuddyAdapter(host);
  expect(await engine.adopt!('s')).toEqual({ native: { kind: 'acp', id: 's' }, accountId: 'a', cwd: dir, kind: 'delegate' });
  expect(await engine.adopt!('x')).toBeNull();
  const cb = () => {};
  expect(engine.watchAccounts!(cb)).toBe(off);
  expect(watch).toHaveBeenCalledWith(cb);
  await expect(engine.guestInstall()).rejects.toMatchObject({ code: 'ENGINE_UNAVAILABLE' });
  expect(setup([]).host.watchAccounts).toBeUndefined();
});
