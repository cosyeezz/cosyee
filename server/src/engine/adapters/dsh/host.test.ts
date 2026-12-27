import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { DshAccountEntry, DshWallet } from '@cosyee/shared';
import { locateDsh } from '../../host/cliFiles.js';
import { createDshHost, type DshHostOptions } from './host.js';
import { createDshAdapter } from './index.js';

let dir: string;
beforeEach(() => { dir = mkdtempSync(path.join(tmpdir(), 'cosyee-dsh-host-')); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

const entry = (id: string, o: Partial<DshAccountEntry> = {}): DshAccountEntry =>
  ({ id, label: '', plan: null, loggedIn: true, active: false, isDefault: false, running: 0, ...o });

function setup(rows: DshAccountEntry[], o: Partial<DshHostOptions> = {}, wallets: DshWallet[] = []) {
  const list = vi.fn(() => ({ installed: true, list: rows }) as never);
  const host = createDshHost({ locate: locateDsh, machine: 'local', accounts: { list, accountFor: id => ({ id, dir }),
    quotaSnapshots: () => [{ id: 'a', label: 'a', quota: { wallets, available: true, fetchedAt: 1 } }] }, ...o });
  return { host, list };
}

/** 假安装包：engines 决定要哪个版本的 Node */
function install(engines?: string) {
  const root = path.join(dir, 'pkg');
  mkdirSync(path.join(root, 'lib'), { recursive: true });
  writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh', version: '1.2.3',
    bin: { dsh: 'lib/bin.js' }, ...(engines && { engines: { node: engines } }) }));
  writeFileSync(path.join(root, 'lib', 'bin.js'), '');
  return root;
}

it('账号状态与旧服务一致，只读本地不探测；停用账号旧服务仍给目录，也不能启动', async () => {
  const { host, list } = setup([
    entry('a', { label: '甲', active: true, authMode: 'account' }), entry('b', { loggedIn: false }),
    entry('c', { disabled: true }), entry('d', { loggedIn: null, email: '138****0000' }),
  ]);
  expect((await host.accounts()).map(a => [a.id, a.label, a.state, a.isDefault, a.group])).toEqual([
    ['a', '甲', 'ready', true, 'account'], ['b', 'b', 'auth-required', false, undefined],
    ['c', 'c', 'disabled', false, undefined], ['d', '138****0000', 'unknown', false, undefined],
  ]);
  expect(list.mock.calls).toEqual([[{ probe: false }]]);
  const engine = createDshAdapter(host);
  await expect(engine.site('c', 'host')).rejects.toMatchObject({ code: 'ACCOUNT_UNAVAILABLE' });
  expect((await engine.site('a', 'host')).home).toBe(dir);
  expect(engine.capabilities.some(c => c.id === 'login')).toBe(false);
});

it('余额按币种分别给出，没有余额返回空', async () => {
  const { host } = setup([entry('a')], {}, [
    { currency: 'CNY', total: 12.5, granted: null, toppedUp: null }, { currency: 'USD', total: 0, granted: 0, toppedUp: 0 }]);
  const ref = (accountId: string) => ({ machine: 'local', type: 'dsh', accountId });
  expect(await host.quota!(ref('a'))).toEqual([
    { id: 'wallet:CNY', label: 'CNY', usedPercent: null, remaining: { unit: 'cny', value: 12.5 } },
    { id: 'wallet:USD', label: 'USD', usedPercent: null, remaining: { unit: 'usd', value: 0 } }]);
  expect(await host.quota!(ref('b'))).toBeNull();
});

it('定位给出 Node、入口脚本和版本；没装返回空，Node 不够新时说明要求', () => {
  const root = install('>=18');
  expect(locateDsh({ ...process.env, COSYEE_DSH: root })).toEqual({
    command: expect.stringMatching(/node(\.exe)?$/i), args: [path.join(root, 'lib', 'bin.js')], version: '1.2.3' });
  expect(locateDsh({ COSYEE_DSH: path.join(dir, 'none') })).toBeUndefined();
  install('>=999');
  expect(() => locateDsh({ ...process.env, COSYEE_DSH: root })).toThrowError(/Node/);
});

it('旧会话、账号变化和沙箱安装由宿主注入', async () => {
  const off = () => {};
  const { host } = setup([entry('a')], { watch: () => off,
    legacy: id => id === 's' ? { accountId: 'a', cwd: dir, nativeId: 's' } : undefined });
  const engine = createDshAdapter(host);
  expect(await engine.adopt!('s')).toEqual({ native: { kind: 'acp', id: 's' }, accountId: 'a', cwd: dir, kind: 'delegate' });
  expect(await engine.adopt!('x')).toBeNull();
  expect(engine.watchAccounts!(() => {})).toBe(off);
  await expect(engine.guestInstall()).rejects.toMatchObject({ code: 'ENGINE_UNAVAILABLE' });
});
