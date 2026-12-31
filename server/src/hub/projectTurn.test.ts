import { tmpdir } from 'node:os';
import { expect, it, onTestFinished, vi } from 'vitest';
import { createEngineRunnerFactory, type ObservedRunner } from '../engine/host/oneshotRunner.js';
import { createKit } from '../engine/host/oneshotTestKit.js';
import type { FrontTextBinding, FrontTextDeps } from './frontText.js';
import { projectTurn } from './projectTurn.js';

const system = '独立角色';
const input = '  原始输入\n';
const text = '  不是 JSON\n';
function setup(backend: 'pi' | 'codebuddy' = 'pi') {
  const kit = createKit([{ type: backend, accounts: [{ id: 'other' }, { id: 'target' }] }]);
  onTestFinished(() => kit.dispose());
  const host = new AbortController();
  const call = new AbortController();
  const binding: FrontTextBinding = { backend, group: backend, model: 'small', accountId: 'target',
    generation: 7, machine: 'local', placement: 'host', tools: false };
  const state = { generation: 7 };
  const deps: FrontTextDeps = {
    binding, systemPrompt: '前台协议', signal: host.signal, timeoutMs: 3000, onUsage: vi.fn(),
    history: () => { throw new Error('不能读取前台历史'); },
    authorize: () => binding,
    textFactory: pin => createEngineRunnerFactory({ registry: kit.registry, cwd: tmpdir(), frontOnly: true,
      actualModelOnly: true, candidates: () => [pin], executionGeneration: () => state.generation }),
  };
  const run = () => projectTurn(deps, system, input, call.signal);
  return { kit, host, call, state, deps, run };
}

it.each(['pi', 'codebuddy'] as const)('%s 只发送角色与原文，使用独立、无工具、固定账号的真实运行器', async backend => {
  const { kit, deps, run } = setup(backend);
  kit.plan(backend, 'target', ctx => {
    ctx.usage({ requestId: 'u', model: 'small', input: 3, output: 2 });
    ctx.assistant(text);
    ctx.ok();
  });
  expect(await run()).toBe(text);
  expect(kit.counts).toMatchObject({ open: 1, prompt: 1, close: 1 });
  expect(kit.starts[0].spec).toMatchObject({ systemPrompt: system, model: 'small',
    spec: { persistence: 'ephemeral', launch: { textOnly: true } },
    resources: { tools: { only: [] }, skills: [], mcp: [], cosyeeTools: [] } });
  expect(kit.prompts).toMatchObject([{ accountId: 'target', content: [{ type: 'text', text: input }] }]);
  expect(deps.onUsage).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ accountId: 'target' }));
});

it.each(['换代', '错模型', '缺模型'])('执行中%s 不交付文本', async reason => {
  const { kit, state, run } = setup();
  kit.plan('pi', 'target', ctx => {
    if (reason === '换代') state.generation++;
    if (reason !== '缺模型') ctx.settings(reason === '错模型' ? 'large' : 'small');
    ctx.assistant(text);
    ctx.ok();
  });
  await expect(run()).rejects.toThrow('角色回合');
  expect(kit.counts.close).toBe(1);
});

it.each(['错账号', '未发送', '停止失败', '宿主取消', '调用取消', '预热超时', '执行超时', '停止超时'])('%s 拒绝且仅停止一次', async reason => {
  const { deps, run, call, host } = setup();
  vi.useFakeTimers();
  onTestFinished(() => { vi.useRealTimers(); });
  const never = new Promise<never>(() => {});
  const runner: ObservedRunner = {
    oneShot: true, ready: reason === '预热超时' ? never : Promise.resolve(), exited: never,
    accountId: 'target', accountFamily: 'pi', accountGeneration: 7, accountCurrent: () => true,
    frontBinding: { account: { machine: 'local', type: 'pi', accountId: reason === '错账号' ? 'other' : 'target' }, model: 'small' },
    dispose: vi.fn(), stop: vi.fn(async () => {
      if (reason === '停止失败') throw new Error(input);
      if (reason === '停止超时') return never;
    }),
    async run(request) {
      if (reason !== '未发送') request.onSendState?.('sent');
      if (reason === '执行超时') await new Promise<void>(resolve => {
        request.signal.addEventListener('abort', () => resolve(), { once: true });
      });
      if (reason === '宿主取消') host.abort(input);
      if (reason === '调用取消') call.abort(input);
      return { text, model: 'small' };
    },
  };
  const send = vi.spyOn(runner, 'run');
  deps.textFactory = () => ({ create: () => runner });
  const rejected = expect(run()).rejects.toThrow(/^角色回合(执行失败|证据不足|取消或超时|停止失败)$/);
  await vi.advanceTimersByTimeAsync(9000);
  await rejected;
  expect(send).toHaveBeenCalledTimes(['错账号', '预热超时'].includes(reason) ? 0 : 1);
  expect(runner.stop).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});
