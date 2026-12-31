import { expect, it, vi } from 'vitest';
import type { SubagentRoute } from '@cosyee/shared';
import type { TranslateRunnerFactory, TranslateRun } from '../translate/engine.js';
import { createDirectAi } from './directAi.js';

const proposal = { ports: [10240, 65535, 45003], title: '反向验证', reason: '本机未保端口，对端有保端口迹象', reverse: true };
function fixture() {
  const controller = new AbortController();
  const input = {
    peer: 'peer-{{tool:Shell}}', candidates: [45001], signal: controller.signal,
    steps: ['本机 45002 未保端口', '回滚完成，仍在线中继；对端可协作'],
  };
  const route = vi.fn<() => SubagentRoute | null>(() => ({
    backend: 'claude', group: 'claude', model: 'test', effort: null,
    fallbacks: [{ group: 'claude', model: null, effort: null }],
  }));
  const dispose = vi.fn();
  const run = vi.fn(async (_req: TranslateRun) => ({ text: JSON.stringify(proposal) }));
  const create = vi.fn<TranslateRunnerFactory['create']>(() => ({
    run, dispose, oneShot: true, accountId: 'test', ready: Promise.resolve(), exited: new Promise(() => {}),
  }));
  const quota = { noteFailure: vi.fn(() => 'exhausted'), noteSuccess: vi.fn() };
  const ask = createDirectAi({ factory: { create }, quota, route, resolveAccountKind: () => 'subscription' });
  return { ask, controller, input, create, run, dispose, route, quota };
}

it('稳定规则与单次证据分离，模板数据不递归解析，支持两种方向', async () => {
  const f = fixture();
  expect(await f.ask(f.input)).toEqual(proposal);
  const options = f.create.mock.calls[0][1];
  expect(options?.rawMessage).toBe(true);
  expect(options?.systemPrompt).toContain('不得调用工具');
  expect(options?.systemPrompt).not.toContain(f.input.peer);
  const text = f.run.mock.calls[0][0].text;
  expect(JSON.parse(text.split('\n').at(-1)!)).toEqual({ peer: f.input.peer, steps: f.input.steps, excludedPorts: [45001, 45002] });
  expect(f.dispose).toHaveBeenCalledTimes(1);
  f.run.mockResolvedValueOnce({ text: JSON.stringify({ ...proposal, reverse: false }) });
  expect(await f.ask({ ...f.input, peer: '改名' })).toEqual({ ...proposal, reverse: false });
});

it.each([
  { ports: [45001] }, { ports: [45002, 45003] }, { ports: [45003, 45003] }, { ports: [10239] },
  { ports: [65536] }, { ports: [45003.1] }, { ports: ['45003'] }, { ports: [11001, 11002, 11003, 11004] },
  { reverse: 'false' }, { command: 'echo bad' }, { reason: '' }, { title: 'a\nb' },
])('拒绝不合约的整个组合 %j', async patch => {
  const f = fixture();
  f.run.mockResolvedValueOnce({ text: JSON.stringify({ ...proposal, ...patch }) });
  expect(await f.ask(f.input)).toMatchObject({ ports: [], reverse: false });
  expect(f.run).toHaveBeenCalledTimes(1);
});

it('未知回滚时保留停止原因；自由文本不生成操作', async () => {
  const f = fixture();
  const stop = { ports: [], reverse: false, title: '先核实', reason: '回滚未知' };
  f.run.mockResolvedValueOnce({ text: JSON.stringify(stop) }).mockResolvedValueOnce({ text: 'run command' });
  expect(await f.ask({ ...f.input, steps: ['回滚未知'] })).toEqual(stop);
  expect(await f.ask(f.input)).toMatchObject({ ports: [], reverse: false });
});

it('缺证据、未授权、取消不启动模型', async () => {
  const f = fixture();
  expect((await f.ask({ ...f.input, steps: [] })).ports).toEqual([]);
  f.route.mockReturnValueOnce(null);
  expect((await f.ask(f.input)).ports).toEqual([]);
  f.controller.abort();
  await expect(f.ask(f.input)).rejects.toMatchObject({ name: 'AbortError' });
  expect(f.create).not.toHaveBeenCalled();
});

it('额度耗尽记失败，不换号或复试，不泄露错误', async () => {
  const f = fixture();
  f.run.mockRejectedValueOnce(new Error('secret'));
  const result = await f.ask(f.input);
  expect(result.ports).toEqual([]);
  expect(result.reason).not.toContain('secret');
  expect(f.quota.noteFailure).toHaveBeenCalledOnce();
  expect(f.create).toHaveBeenCalledOnce();
  expect(f.dispose).toHaveBeenCalledOnce();
});

it('调用中取消不采纳晚到的端口并释放运行器', async () => {
  const f = fixture();
  f.run.mockImplementationOnce(async req => {
    f.controller.abort();
    expect(req.signal.aborted).toBe(true);
    return { text: JSON.stringify(proposal) };
  });
  await expect(f.ask(f.input)).rejects.toMatchObject({ name: 'AbortError' });
  expect(f.dispose).toHaveBeenCalledOnce();
});
