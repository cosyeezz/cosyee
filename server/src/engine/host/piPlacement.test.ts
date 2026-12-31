import { expect, it, vi } from 'vitest';
import type { PiAccounts } from '../../accounts/pi.js';
import { piPlacement } from './piPlacement.js';

const ensure = vi.hoisted(() => vi.fn(async (_dir: string) => {}));
vi.mock('../../accounts/pi-status.js', async original => ({
  ...await original<typeof import('../../accounts/pi-status.js')>(), ensurePiCustomCapabilities: ensure }));

vi.mock('../../delegate/pi.js', () => ({ resolvePiInfo: () => ({ rawPath: process.execPath }) }));

function fixture(blocked?: (id: string) => unknown) {
  const row = { id: 'pi-a', label: 'Pi', loggedIn: true, disabled: false };
  const state = { installed: true, list: [row] };
  const loggingIn = new Set<string>();
  const ref = { id: row.id, dir: process.cwd(), label: 'Pi' };
  const source = { list: () => state, loggedIn: () => true, accountFor: () => ref,
    isLoggingIn: (id: string) => loggingIn.has(id) };
  const host = piPlacement('test', () => source as unknown as PiAccounts, async () => { throw Error('no guest'); }, blocked);
  return { row, state, loggingIn, ref, host };
}

it.each(['disabled', 'logged out', 'hidden', 'uninstalled', 'identity changed', 'logging in'])(
  'rechecks Pi at launch after discovery: %s', async reason => {
    const { host, state, loggingIn, row, ref } = fixture();
    expect(await host.piAdapter.accounts()).toHaveLength(1);
    expect(host.piLaunch(row.id)?.dir).toBe(ref.dir);
    if (reason === 'disabled') row.disabled = true;
    else if (reason === 'logged out') row.loggedIn = false;
    else if (reason === 'hidden') state.list = [];
    else if (reason === 'uninstalled') state.installed = false;
    else if (reason === 'identity changed') ref.id = 'pi-b';
    else loggingIn.add(row.id);
    expect(host.piLaunch(row.id)).toBeUndefined();
    expect(await host.piAdapter.accounts()).toEqual([]);
  });

it('does not borrow another account while one is logging in', () => {
  const { host, loggingIn, row } = fixture();
  loggingIn.add('pi-b');
  expect(host.piLaunch('pi-b')).toBeUndefined();
  expect(host.piLaunch(row.id)?.dir).toBe(process.cwd());
});

it('启动前补全账号自定义模型能力；绑了节点或账号不可用时不从本机请求', async () => {
  const call = (f: ReturnType<typeof fixture>, id = f.row.id) => f.host.piAdapter.hostCall!('prepare', {}, { accountId: id });
  const f = fixture();
  expect(await call(f)).toEqual({ ticket: 1 });
  expect(ensure.mock.calls).toEqual([[f.ref.dir, false, expect.any(String)]]);
  await call(f, 'other');
  f.row.disabled = true;
  await call(f);
  await call(fixture(() => '已绑定节点'));
  expect(ensure).toHaveBeenCalledOnce();
});
