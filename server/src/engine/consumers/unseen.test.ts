import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { afterEach, expect, it } from 'vitest';
import { REQUIRED_CAPS, type EngineError } from '@cosyee/shared';
import { WorkspaceLimiter } from '../../delegate/limiter.js';
import {
  fault, type DriverEvent, type DriverInventory, type DriverSession, type DriverStart,
  type EngineAdapter, type NativeSessionRef,
} from '../contract.js';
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

/** 上层从未见过的引擎类型：只用第一层接口实现，不修改任何消费者代码。 */
function createUnseenAdapter() {
  const machine = 'local';
  const type = 'unseen';
  const starts: DriverStart[] = [];
  const inventory: DriverInventory = {
    tools: [{ id: 'Read', name: 'Read', category: 'read', source: 'builtin', visible: true }],
    mcp: [],
  };
  const adapter: EngineAdapter = {
    type, label: '陌生引擎', icon: 'u', history: 'runtime',
    capabilities: REQUIRED_CAPS.map((id) => ({ id, version: 1 })),
    async accounts() {
      const ref = (accountId: string) => ({ type, machine, accountId });
      return [
        { ref: ref('one'), label: 'one', state: 'ready', isDefault: true },
        { ref: ref('two'), label: 'two', state: 'ready', isDefault: false },
        { ref: ref('off'), label: 'off', state: 'disabled', isDefault: false },
      ];
    },
    async defaultAccount() { return 'one'; },
    async site() { return { home: tmpdir(), env: {}, mounts: [] }; },
    async guestInstall() { throw fault('UNSUPPORTED', '不安装'); },
    async migrate({ native }) { return { ...native, id: randomUUID() }; },
    async createDriver() {
      return {
        async probe() { return { available: true }; },
        async models() {
          return [{ id: 'u-model', label: 'U', efforts: [], isDefault: true }];
        },
        async quota() { return null; },
        async inventory() { return inventory; },
        async start(spec, emit: (event: DriverEvent) => void): Promise<DriverSession> {
          starts.push(spec);
          const native: NativeSessionRef = spec.native ?? { kind: 'unseen', id: randomUUID() };
          let active: string | undefined;
          const finish = (outcome: 'ok' | 'error' | 'interrupted', text?: string, error?: EngineError) => {
            const turnId = active;
            active = undefined;
            if (!turnId) return;
            emit({ kind: 'turn.end', data: { outcome, text, ...(error ? { error } : {}) } });
          };
          return {
            native,
            async prompt(turn) {
              active = turn.turnId;
              const text = turn.messages.map((m) =>
                m.content.map((c) => c.type === 'text' ? c.text : '').join('')).join('\n');
              emit({
                kind: 'turn.start', data: {
                  turnId: turn.turnId, messageIds: turn.messages.map((m) => m.messageId),
                  startedBy: 'message', startedAt: Date.now(), anchor: turn.turnId,
                },
              });
              if (text.includes('[QUOTA]') && spec.account.accountId === 'one') {
                finish('error', undefined, fault('QUOTA_EXCEEDED', '额度用尽', { retryAt: Date.now() + 1000 }).error);
                return;
              }
              if (text.includes('[STREAM]')) {
                emit({ kind: 'message', data: { type: 'stream_event', event: {
                  type: 'content_block_delta', delta: { type: 'text_delta', text: '你' },
                } } });
                emit({ kind: 'message', data: { type: 'stream_event', event: {
                  type: 'content_block_delta', delta: { type: 'text_delta', text: '好' },
                } } });
                emit({ kind: 'message', data: { type: 'assistant', message: {
                  role: 'assistant', content: [{ type: 'text', text: '你好' }],
                } } });
                emit({ kind: 'usage', data: {
                  requestId: randomUUID(), turnId: turn.turnId, at: Date.now(), scope: 'main',
                  input: 1, output: 1, cacheRead: null, cacheWrite: null,
                } });
                finish('ok', '你好');
                return;
              }
              const reply = '回声:' + (text.split('\n')[0] ?? '');
              emit({ kind: 'message', data: { type: 'assistant', message: {
                role: 'assistant', content: [{ type: 'text', text: reply }],
              } } });
              finish('ok', reply);
            },
            async interrupt() { finish('interrupted'); },
            async configure(patch) {
              const fields: Record<string, { effective: 'now'; actual?: string }> = {};
              if (patch.model !== undefined) fields.model = { effective: 'now', actual: patch.model };
              if (patch.effort !== undefined) fields.effort = { effective: 'now', actual: patch.effort ?? undefined };
              return fields;
            },
            async reply() { return { ok: false, reason: 'stale' }; },
            async inventory() { return inventory; },
            async close() { active = undefined; },
          };
        },
        async release() {},
        async dispose() {},
      };
    },
  };
  return { adapter, type, starts };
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
