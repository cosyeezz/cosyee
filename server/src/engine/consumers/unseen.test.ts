import { tmpdir } from 'node:os';
import { afterEach, expect, it } from 'vitest';
import { WorkspaceLimiter } from '../../delegate/limiter.js';
import { createUnseenAdapter } from '../conformance/unseen.js';
import { createHostTestRegistry } from '../runtime/testing.js';
import { executeAgent } from './automation.js';
import { EngineSocketBridge, type BridgeClient, type BridgeMsg } from './bridge.js';
import { DelegateService, type DelegateRoute } from './delegate.js';
import { MainSessions } from './main.js';
import { oneShot } from './oneshot.js';

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function tick(ms = 10) { return new Promise((resolve) => setTimeout(resolve, ms)); }
async function waitFor<T>(check: () => T | undefined | false, ms = 2000): Promise<T> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const value = check();
    if (value) return value;
    await tick(2);
  }
  throw new Error('等待陌生引擎事件超时');
}

it('陌生引擎端到端：主会话、委派换号、自动化与一问一答均不修改消费者代码', async () => {
  const seen = createUnseenAdapter();
  const registry = createHostTestRegistry([seen.adapter]);
  const sessions = new MainSessions(registry);
  const bridge = new EngineSocketBridge(sessions, { defaultType: seen.type });
  cleanups.push(async () => { bridge.dispose(); await sessions.dispose(); await registry.dispose(); });

  // 主会话：通过浏览器桥发送，引擎没有 steer 能力时自动退回 queue
  const frames: (BridgeMsg & Record<string, any>)[] = [];
  const client: BridgeClient = { send: (m) => { frames.push(m as any); } };
  const work = tmpdir();
  await bridge.handle(client, {
    t: 'send', sessionId: 'unseen-main', cwd: work, isNew: true, text: '你好', id: 'um1',
    config: { engine: seen.type, model: 'u-model' },
  });
  const echo = await waitFor(() => frames.find((m) => m.t === 'event'
    && (m.e as { type?: string } | undefined)?.type === 'assistant'));
  expect((echo.e as any).message.content[0].text).toBe('回声:你好');
  expect(echo).toMatchObject({ epoch: expect.any(String), seq: expect.any(Number) });
  await waitFor(() => frames.find((m) => m.t === 'status' && m.status === 'idle' && m.seq! > 0));
  const mainInfo = await (await registry.session('unseen-main')).info();
  expect(mainInfo).toMatchObject({ kind: 'chat', account: { type: seen.type, accountId: 'one' } });
  const mainStart = seen.starts.find((s) => s.sessionId === 'unseen-main')!;
  expect(mainStart).toMatchObject({ kind: 'chat', unattended: false, ephemeral: false });

  // 委派：默认账号额度用尽后换号并带 retryOf 继续
  const quotas: string[] = [];
  const delegate = new DelegateService(registry, {
    limiter: new WorkspaceLimiter(4),
    noteQuota: (account, _model, error) => { if (!error) quotas.push(account.accountId); },
  });
  const route: DelegateRoute = { type: seen.type, machine: registry.machine, model: 'u-model' };
  const result = await delegate.run({
    routes: [route], cwd: work, message: { messageId: 'dm1', content: [{ type: 'text', text: '[QUOTA] 任务' }] },
  });
  expect(result).toMatchObject({ outcome: 'ok', info: { account: { accountId: 'two' } } });
  expect(result.info.kind).toBe('delegate');
  expect(quotas).toContain('two');
  const delegateStart = seen.starts.find((s) => s.sessionId === result.info.sessionId && s.account.accountId === 'two')!;
  expect(delegateStart).toMatchObject({ kind: 'delegate', unattended: true, ephemeral: false });
  expect(seen.starts.some((s) => s.sessionId === result.info.sessionId && s.account.accountId === 'one')).toBe(true);

  // 自动化：新建任务会话并返回摘要
  const automated: [string, string | undefined][] = [];
  const auto = await executeAgent({
    kind: 'agent', prompt: '日报', cwd: work, backend: seen.type, session: 'new', model: 'u-model',
  }, {
    id: 'run-auto', taskName: '日报任务', number: 2, signal: new AbortController().signal,
    onSession: (id, accountId) => automated.push([id, accountId]),
  }, { registry, toolkitCommand: 'tool' });
  expect(auto).toMatchObject({ status: 'ok', output: expect.stringContaining('回声:日报'), accountId: 'one' });
  expect(automated).toHaveLength(1);
  const automationStart = seen.starts.find((s) => s.sessionId === auto.sessionId)!;
  expect(automationStart).toMatchObject({ kind: 'automation', unattended: true, ephemeral: false });

  // 一问一答：临时会话、增量去重、结束后删除
  const deltas: string[] = [];
  const one = await oneShot(registry, {
    cwd: work, content: [{ type: 'text', text: '[STREAM] 翻译' }],
    routes: [{ type: seen.type, accountId: 'one', model: 'u-model' }],
    onDelta: (part) => deltas.push(part),
  });
  expect(one.text).toBe('你好');
  expect(deltas).toEqual(['你', '好']);
  const oneStart = seen.starts.find((s) => s.sessionId === one.info.sessionId)!;
  expect(oneStart).toMatchObject({ kind: 'oneshot', unattended: true, ephemeral: true });
  await expect(registry.session(one.info.sessionId)).rejects.toMatchObject({ code: 'SESSION_NOT_FOUND' });
});
