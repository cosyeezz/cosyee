import { setImmediate as nextTurn } from 'node:timers/promises';
import { expect, it, vi } from 'vitest';
import type { VmHost } from '../engine/contract.ts';
import { ensureBrowserRuntime } from './browserRuntime.ts';

function guest(kind: 'macos' | 'wsl2' | 'none', macGuestId?: string, state = 'running') {
  const exec = vi.fn(async ([command]: readonly string[]) => ({
    code: 0, stdout: command === 'printenv' ? 'same\n' : '', stderr: '',
  }));
  const vm = { macGuestId, status: async () => ({ kind, state }), exec } as unknown as VmHost;
  return { vm, exec };
}

it('Mac 只经客体执行安装，同一实例共享，不与其他客体或同名 WSL 共享', async () => {
  const a = guest('macos', 'same');
  const b = guest('macos', 'same');
  const c = guest('macos', 'other');
  const wsl = guest('wsl2');
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  a.exec.mockImplementationOnce(async () => {
    await gate;
    return { code: 0, stdout: '', stderr: '' };
  });
  const first = ensureBrowserRuntime(a.vm);
  await nextTurn();
  const rest = [b, c, wsl].map(({ vm }) => ensureBrowserRuntime(vm));
  await nextTurn();
  release();
  await Promise.all([first, ...rest]);
  expect(a.exec.mock.calls.map(([argv]) => argv[0])).toEqual(['bash']);
  expect(b.exec).not.toHaveBeenCalled();
  expect(c.exec).toHaveBeenCalledTimes(1);
  expect(wsl.exec.mock.calls.map(([argv]) => argv[0])).toEqual(['printenv', 'bash']);
});

it.each([
  ['none', undefined, 'running'], ['none', 'same', 'running'], ['macos', undefined, 'running'],
  ['macos', ' ', 'running'], ['macos', 'same', 'unsupported'], ['macos', 'same', 'stopped'],
  ['wsl2', 'same', 'running'],
] as const)('拒绝不匹配的客体身份 %s / %s / %s', async (kind, id, state) => {
  const { vm, exec } = guest(kind, id, state);
  await expect(ensureBrowserRuntime(vm)).rejects.toMatchObject({ code: 'ENGINE_UNAVAILABLE' });
  expect(exec.mock.calls.some(([argv]) => argv[0] === 'bash')).toBe(false);
});

it('Mac 核实状态期间取消，不执行安装', async () => {
  const { vm, exec } = guest('macos', 'cancel');
  const caller = new AbortController();
  const result = ensureBrowserRuntime(vm, { signal: caller.signal });
  caller.abort();
  await expect(result).rejects.toMatchObject({ code: 'CANCELLED' });
  expect(exec).not.toHaveBeenCalled();
});
