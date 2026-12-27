import { tmpdir } from 'node:os';
import { afterEach, expect, it } from 'vitest';
import { createUnseenAdapter } from '../conformance/unseen.js';
import { createHostTestRegistry } from '../runtime/testing.js';
import { executeAgent } from './automation.js';
import { applyEngineEvent, createEngineSessionState, type EngineEvent } from '@cosyee/shared';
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

it('陌生引擎端到端：主会话、自动化与一问一答均不修改消费者代码', async () => {
  const seen = createUnseenAdapter();
  const registry = createHostTestRegistry([seen.adapter]);
  cleanups.push(() => registry.dispose());
  const work = tmpdir();
  const session = await (await registry.get(seen.type)).open({
    kind: 'chat', sessionId: 'unseen-main', cwd: work, model: 'u-model',
  });
  const controller = new AbortController();
  const frames: EngineEvent[] = [];
  let state = createEngineSessionState();
  const reader = (async () => {
    for await (const event of session.events(undefined, { signal: controller.signal })) {
      frames.push(event);
      state = applyEngineEvent(state, event);
    }
  })();
  cleanups.push(() => { controller.abort(); return reader; });
  await waitFor(() => frames[0]?.kind === 'snapshot');
  await session.send({ messageId: 'um1', content: [{ type: 'text', text: '你好' }] });
  const echo = await waitFor(() => frames.find(m => m.kind === 'message'
    && (m.data as { type?: string } | undefined)?.type === 'assistant'));
  expect(echo).toMatchObject({ epoch: expect.any(String), seq: expect.any(Number),
    data: { message: { content: [{ text: '回声:你好' }] } } });
  await waitFor(() => state.status === 'idle' && state.lastTurn?.outcome === 'ok');
  const ends = frames.filter(m => m.kind === 'turn.end');
  expect(ends).toHaveLength(1);
  expect(ends[0].seq).toBeGreaterThan(0);
  const mainInfo = await (await registry.session('unseen-main')).info();
  expect(mainInfo).toMatchObject({ kind: 'chat', account: { type: seen.type, accountId: 'one' } });
  const mainStart = seen.starts.find((s) => s.sessionId === 'unseen-main')!;
  expect(mainStart).toMatchObject({ spec: { persistence: 'durable', policy: { interactive: true }, origin: { source: 'user' } } });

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
  expect(automationStart).toMatchObject({ spec: { persistence: 'durable', policy: { interactive: false }, origin: { source: 'host' } } });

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
  expect(oneStart).toMatchObject({ spec: { persistence: 'ephemeral', policy: { interactive: false }, launch: { textOnly: true } } });
  await expect(registry.session(one.info.sessionId)).rejects.toMatchObject({ code: 'SESSION_NOT_FOUND' });
});
