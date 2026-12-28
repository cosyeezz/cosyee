import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import type { PiAccounts } from '../../accounts/pi.js';
import { piPlacement } from './piPlacement.js';

const claimed = vi.hoisted(() => ({ row: null as null | { kind: 'delegate'; parent: { sessionId: string; taskId: string }; accountId: string; cwd: string } }));
vi.mock('./delegateBackend.js', () => ({ legacyDelegate: () => claimed.row }));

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

it('旧委派有历史文件才认领，没有就当作不存在', async () => {
  const { host, ref } = fixture();
  ref.dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-pi-legacy-')));
  const id = crypto.randomUUID();
  try {
    expect(await host.piAdapter.adopt!(id)).toBeNull();
    claimed.row = { kind: 'delegate', parent: { sessionId: 'A', taskId: 'dlg_pi' }, accountId: 'pi-a', cwd: ref.dir };
    expect(await host.piAdapter.adopt!(id)).toBeNull();
    const dir = path.join(ref.dir, 'sessions', 'work');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `2026-01-01_${id}.jsonl`), JSON.stringify({ type: 'session', id, cwd: ref.dir }) + '\n');
    expect(await host.piAdapter.adopt!(id)).toMatchObject({ kind: 'delegate', parent: claimed.row.parent, accountId: 'pi-a', cwd: ref.dir, native: { kind: 'uuid', id } });
  } finally {
    claimed.row = null;
    fs.rmSync(ref.dir, { recursive: true, force: true });
  }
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
