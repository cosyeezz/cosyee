import { expect, it, vi } from 'vitest';
import type { PiAccounts } from '../../accounts/pi.js';
import { piPlacement } from './piPlacement.js';

vi.mock('../../delegate/pi.js', () => ({ resolvePiInfo: () => ({ rawPath: process.execPath }) }));

function fixture() {
  const row = { id: 'pi-a', label: 'Pi', loggedIn: true, disabled: false };
  const state = { installed: true, list: [row], login: null as null | { accountId: string; status: string } };
  const ref = { id: row.id, dir: process.cwd(), label: 'Pi' };
  const source = { list: () => state, loggedIn: () => true, accountFor: () => ref,
    isLoggingIn: () => state.login?.accountId === row.id };
  const host = piPlacement('test', () => source as unknown as PiAccounts, async () => { throw Error('no guest'); });
  return { row, state, ref, host };
}

it.each(['disabled', 'logged out', 'hidden', 'uninstalled', 'identity changed', 'starting', 'waiting'])(
  'rechecks Pi at launch after discovery: %s', async reason => {
    const { host, state, row, ref } = fixture();
    expect(await host.piAdapter.accounts()).toHaveLength(1);
    expect(host.piLaunch(row.id)?.dir).toBe(ref.dir);
    if (reason === 'disabled') row.disabled = true;
    else if (reason === 'logged out') row.loggedIn = false;
    else if (reason === 'hidden') state.list = [];
    else if (reason === 'uninstalled') state.installed = false;
    else if (reason === 'identity changed') ref.id = 'pi-b';
    else state.login = { accountId: row.id, status: reason };
    expect(host.piLaunch(row.id)).toBeUndefined();
    expect(await host.piAdapter.accounts()).toEqual([]);
  });

it('does not borrow another account while one is logging in', () => {
  const { host, state, row } = fixture();
  state.login = { accountId: 'pi-b', status: 'waiting' };
  expect(host.piLaunch('pi-b')).toBeUndefined();
  expect(host.piLaunch(row.id)?.dir).toBe(process.cwd());
});
