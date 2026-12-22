import { expect, it, onTestFinished, vi } from 'vitest';
import { transportPair } from '../../vm/testkit.js';
import type { EngineToolOutput, HostServices } from '../contract.js';
import { fixture } from './fake-adapter.js';
import { exposeHost } from './sandbox.js';

const output: EngineToolOutput = { sessionId: 's', toolName: 'Read', content: [{ type: 'text', text: 'x'.repeat(1800) }] };
const short = { content: [{ type: 'text' as const, text: '摘要' }] };

it('主进程按账号检查会话归属，不把其他账号或已关闭会话的结果交给宿主', async () => {
  const toolResult = vi.fn(async () => short);
  const f = fixture(true, { toolResult });
  onTestFinished(() => f.dispose());
  const create = vi.spyOn(f.adapter, 'createDriver');
  const engine = await f.registry.get(f.type);
  const [a, b] = await engine.accounts();
  const session = await engine.open({ cwd: f.cwd, account: a.ref });
  await session.warm();
  const send = create.mock.calls[0][0].host.toolResult!;
  const same = await engine.open({ cwd: f.cwd, account: a.ref });
  const other = await engine.open({ cwd: f.cwd, account: b.ref });
  await Promise.all([same.warm(), other.warm()]);
  const own = { ...output, sessionId: session.sessionId };
  await expect(send(own)).resolves.toEqual(short);
  const sibling = { ...output, sessionId: same.sessionId };
  await expect(send(sibling)).resolves.toEqual(short);
  await expect(send({ ...output, sessionId: other.sessionId })).rejects.toMatchObject({ code: 'SESSION_CLOSED' });
  await session.close();
  await expect(send(own)).rejects.toMatchObject({ code: 'SESSION_CLOSED' });
  expect(toolResult.mock.calls).toEqual([[own, undefined], [sibling, undefined]]);
});

it('主进程未配置 toolResult 时返回 null', async () => {
  const f = fixture();
  onTestFinished(() => f.dispose());
  const create = vi.spyOn(f.adapter, 'createDriver');
  const engine = await f.registry.get(f.type);
  const first = await engine.open({ cwd: f.cwd });
  await first.warm();
  const send = create.mock.calls[0][0].host.toolResult!;
  await expect(send({ ...output, sessionId: first.sessionId })).resolves.toBeNull();
});

async function sandbox(toolResult?: HostServices['toolResult']) {
  const pair = transportPair();
  const off = exposeHost(pair.server, { toolResult, api: vi.fn(), callTool: vi.fn(), call: vi.fn() });
  onTestFinished(async () => { off(); await pair.close(); });
  await pair.open();
  return (signal?: AbortSignal) => pair.client.call('host.toolResult', output, { signal });
}

it('沙箱反向调用传回结果，也把在途取消转到宿主', async () => {
  const toolResult = vi.fn<NonNullable<HostServices['toolResult']>>().mockResolvedValueOnce(short)
    .mockImplementationOnce((_, o) => new Promise(resolve => o!.signal!.addEventListener('abort', () => resolve(null))));
  const send = await sandbox(toolResult);
  expect(await send()).toEqual(short);
  expect(toolResult.mock.calls[0][0]).toEqual(output);
  const controller = new AbortController();
  const pending = send(controller.signal);
  await vi.waitFor(() => expect(toolResult).toHaveBeenCalledTimes(2));
  const signal = toolResult.mock.calls[1][1]!.signal!;
  expect(signal.aborted).toBe(false);
  controller.abort();
  await expect(pending).rejects.toMatchObject({ code: 'CANCELLED' });
  await vi.waitFor(() => expect(signal.aborted).toBe(true));
});

it('沙箱宿主不提供 toolResult 时返回 null', async () => {
  const send = await sandbox();
  expect(await send()).toBeNull();
});
