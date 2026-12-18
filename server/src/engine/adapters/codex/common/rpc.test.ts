import type { ChildProcess } from 'node:child_process';
import { PassThrough } from 'node:stream';
import { expect, it } from 'vitest';
import type { DriverContext } from '../../../contract.js';
import { Rpc } from './rpc.js';

function fakeRpc() {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const child = Object.assign(new PassThrough(), { stdin, stdout }) as unknown as ChildProcess;
  let done!: () => void;
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolve => {
    done = () => resolve({ code: 0, signal: null });
  });
  const ctx: DriverContext = {
    workDir: process.cwd(),
    machine: 'local',
    platform: process.platform,
    log: () => {},
    host: { call: async () => null, api: async () => { throw Error(); }, callTool: async () => { throw Error(); } },
    fetch: async () => { throw Error(); },
    spawn: () => ({ child, pid: 1, exited, stop: async () => { stdin.end(); done(); } }),
  };
  const rpc = new Rpc(ctx, { command: 'fake' }, [], process.cwd(), {});
  return { rpc, stdout };
}

it('onSettle 抛异常时该请求以错误结束，其他在途请求仍正常完成', async () => {
  const { rpc, stdout } = fakeRpc();
  const first = rpc.call('one', {}, 0, () => { throw Error('boom'); });
  const second = rpc.call('two', {}, 0);
  const third = rpc.call('three', {}, 0, () => { throw Error('boom3'); });
  stdout.write([
    { id: 1, result: { value: 1 } },
    { id: 2, result: { value: 2 } },
    { id: 3, error: { code: -32602, message: 'bad' } },
  ].map(line => JSON.stringify(line)).join('\n') + '\n');
  const timeout = new Promise<never>((_, reject) => setTimeout(() => reject(Error('请求悬空')), 500));
  await expect(Promise.race([first, timeout])).rejects.toMatchObject({ code: 'INTERNAL' });
  await expect(second).resolves.toEqual({ value: 2 });
  await expect(Promise.race([third, timeout])).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  await rpc.stop();
});

it('通知回调抛异常不会阻断后续响应或影响在途请求', async () => {
  const { rpc, stdout } = fakeRpc();
  rpc.listeners.set('session-1', {
    update() { throw Error('update boom'); },
    async request() { return {}; },
    gone() {},
  });
  const pending = rpc.call('after-notify', {}, 0);
  stdout.write(JSON.stringify({ method: 'session/update', params: { sessionId: 'session-1' } }) + '\n');
  stdout.write(JSON.stringify({ id: 1, result: { ok: true } }) + '\n');
  await expect(pending).resolves.toEqual({ ok: true });
  await rpc.stop();
});
