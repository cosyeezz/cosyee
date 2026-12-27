import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { AgyAccountEntry } from '@cosyee/shared';
import { locateAgy } from '../../host/cliFiles.js';
import { createAgyHost, type AgyHostOptions } from './host.js';
import { createAgyAdapter } from '../../host/codexFamily.js';

let dir: string;
beforeEach(() => { dir = mkdtempSync(path.join(tmpdir(), 'cosyee-agy-host-')); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

const entry = (id: string, o: Partial<AgyAccountEntry> = {}): AgyAccountEntry =>
  ({ id, label: id, plan: null, loggedIn: true, active: false, isDefault: false, running: 0, ...o });

function setup(rows: AgyAccountEntry[], o: Partial<AgyHostOptions> = {}) {
  const list = vi.fn((_?: { probe?: boolean }) => ({ installed: true, list: rows }) as never);
  const accountFor = (id: string) => rows.some(a => a.id === id) ? { id, dir, label: id } : null;
  return { host: createAgyHost({ locate: locateAgy, machine: 'local', accounts: { list, accountFor }, ...o }), list };
}

it('公共适配器要求探测时也只读本地；停用账号不给目录', async () => {
  const { host, list } = setup([entry('a', { active: true }), entry('b', { loggedIn: false }), entry('c', { disabled: true })]);
  const engine = createAgyAdapter(host);
  expect((await engine.accounts()).map(a => [a.ref.accountId, a.state, a.isDefault])).toEqual([
    ['a', 'ready', true], ['b', 'auth-required', false], ['c', 'disabled', false]]);
  expect((await engine.site('a', 'host')).home).toBe(path.resolve(dir));
  await expect(engine.site('c', 'host')).rejects.toMatchObject({ code: 'ACCOUNT_NOT_FOUND' });
  await expect(engine.site('none', 'host')).rejects.toMatchObject({ code: 'ACCOUNT_NOT_FOUND' });
  expect(list.mock.calls.length).toBeGreaterThan(0);
  expect(list.mock.calls.every(([q]) => q?.probe === false)).toBe(true);
});

it('定位每次重新读取；指定的文件不存在或卸载后返回空', () => {
  const file = path.join(dir, 'agy.cmd');
  const { host } = setup([], { env: { COSYEE_AGY: file } });
  expect(host.cli).toBeUndefined();
  writeFileSync(file, '');
  expect(host.cli).toEqual({ command: file });
  rmSync(file);
  expect(host.cli).toBeUndefined();
  expect(locateAgy({ COSYEE_AGY: dir })).toBeUndefined();
});

it('旧会话和账号变化由宿主注入；没接启动位置时登录报不支持', async () => {
  const off = () => {};
  const { host } = setup([entry('a')], { watch: () => off,
    legacy: id => id === 's' ? { accountId: 'a', cwd: dir, nativeId: 'n' } : null });
  const engine = createAgyAdapter(host);
  expect(await engine.adopt!('s')).toEqual({ native: { kind: 'session', id: 'n' }, accountId: 'a', cwd: dir, kind: 'delegate' });
  expect(await engine.adopt!('x')).toBeNull();
  expect(engine.watchAccounts!(() => {})).toBe(off);
  await expect(engine.login!('a')).rejects.toMatchObject({ code: 'UNSUPPORTED' });
});
