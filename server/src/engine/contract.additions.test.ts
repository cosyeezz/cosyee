import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, expectTypeOf, it, vi } from 'vitest';
import type {
  CompressionProgress, ConfigureSession, CosyeeUserEvent, EngineCompaction, EngineError, EngineErrorCode,
  EngineEvent, EngineMessage, EngineQueueItem, EngineSettings, PermissionMode, QueueItem, ServerMsg, SessionConfig,
} from '@cosyee/shared';
import type { EngineSession, ResourceRequest } from './contract.js';
import type { RegistryOptions } from './runtime/index.js';
import type { Session } from './runtime/session.js';
import type { QueuedMessageHeldReason, QueuedMessageState } from '../claude/queueStore.js';
import { fixture } from './runtime/fake-adapter.js';
import { testResourceRequest } from './testing/specFixture.js';

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false;
type Expect<T extends true> = T;

// 类型检查在 tsc 下生效；运行期由各 it 中的 expect 保证测试本身执行。
type _Checks = [
  Expect<Equal<ConfigureSession['permissionMode'], EngineSettings['permissionMode']>>,
  Expect<Equal<ConfigureSession['ultracode'], SessionConfig['ultracode']>>,
  Expect<'engine' extends keyof ConfigureSession ? false : true>,
  Expect<Equal<EngineCompaction['origin'], CompressionProgress['origin'] | undefined>>,
  Expect<Equal<EngineCompaction['startedAt'], CompressionProgress['startedAt'] | undefined>>,
  Expect<Equal<EngineCompaction['stage'], Exclude<CompressionProgress['phase'], 'done' | 'failed'> | undefined>>,
  Expect<Equal<EngineCompaction['phase'], 'running' | 'done' | 'failed'>>,
  // 快照展示真实原因，旧版可读的 heldReason 只存 compact / restart。
  Expect<Equal<NonNullable<QueueItem['held']>, 'compact' | 'restart' | 'handoff' | 'env' | 'switch' | 'binding'>>,
  Expect<Equal<EngineQueueItem['heldReason'], Exclude<QueueItem['held'], 'handoff' | 'env' | 'switch' | 'binding'>>>,
  Expect<Equal<NonNullable<EngineQueueItem['heldReason']>, QueuedMessageHeldReason>>,
  Expect<Equal<EngineQueueItem['state'], QueuedMessageState | undefined>>,
  Expect<Equal<NonNullable<EngineQueueItem['state']>, QueuedMessageState>>,
  Expect<Equal<EngineQueueItem['source'], EngineMessage['source']>>,
  Expect<CosyeeUserEvent['source'] extends EngineQueueItem['source'] ? true : false>,
  Expect<Equal<ResourceRequest['permissionMode'], EngineSettings['permissionMode']>>,
  Expect<Equal<RegistryOptions['onEvent'], ((sessionId: string, event: EngineEvent) => void) | undefined>>,
  Expect<Equal<Extract<ServerMsg, { t: 'status' }>['code'], EngineErrorCode | undefined>>,
  Expect<Equal<Exclude<Extract<ServerMsg, { t: 'status' }>['code'], undefined>, EngineError['code']>>,
  Expect<Equal<Extract<ServerMsg, { t: 'error'; sessionId: string }>['epoch'], string | undefined>>,
  Expect<Equal<Extract<ServerMsg, { t: 'error'; sessionId: string }>['seq'], number | undefined>>,
];
void (0 as unknown as _Checks);

async function withTempDb(run: (database: string) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), 'engine-contract-'));
  try {
    await run(join(dir, 'data.sqlite'));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function eventsFromStart(session: EngineSession, lastSeq: number): Promise<EngineEvent[]> {
  const info = await session.info();
  const out: EngineEvent[] = [];
  for await (const event of session.events({ epoch: info.epoch, seq: 0 })) {
    out.push(event);
    if (event.seq >= lastSeq) break;
  }
  return out;
}

async function withEventSession(onEvent: (event: EngineEvent) => void, run: (session: Session) => void | Promise<void>) {
  const f = fixture(true, { onEvent: (_, event) => onEvent(event) });
  try {
    const session = await (await f.registry.get(f.type)).open({ cwd: f.cwd });
    await run(session);
  } finally {
    await f.dispose();
  }
}

describe('契约只增类型', () => {
  it('新字段全部可选，旧字面量不加新字段仍可编译', () => {
    const configure: ConfigureSession = { model: 'one' };
    const compaction: EngineCompaction = { phase: 'running', trigger: 'auto' };
    const queued: EngineQueueItem = {
      messageId: 'm', content: [{ type: 'text', text: '问' }], mode: 'queue', at: 1,
    };
    const request: ResourceRequest = testResourceRequest({
      type: 'claude', accountId: 'a', cwd: '/tmp', kind: 'chat', unattended: false, ephemeral: false,
    });
    const status: ServerMsg = { t: 'status', sessionId: 's', status: 'idle' };
    const error: ServerMsg = { t: 'error', message: '失败', sessionId: 's' };
    const options: Pick<RegistryOptions, 'onEvent'> = {};
    expect(configure).toEqual({ model: 'one' });
    expect(compaction.phase).toBe('running');
    expect(queued.messageId).toBe('m');
    expect(request.spec.origin.source).toBe('user');
    expect(status.t).toBe('status');
    expect(error.t).toBe('error');
    expect(options).toEqual({});
  });

  it('新字段取值与旧定义一致且受限', () => {
    const configure: ConfigureSession = { permissionMode: 'plan', ultracode: true };
    expect(configure.permissionMode).toBe('plan');
    expectTypeOf<ConfigureSession['permissionMode']>().toEqualTypeOf<EngineSettings['permissionMode']>();
    expectTypeOf<NonNullable<ConfigureSession['permissionMode']>>().toEqualTypeOf<PermissionMode>();
    expectTypeOf<ConfigureSession['ultracode']>().toEqualTypeOf<SessionConfig['ultracode']>();
    expectTypeOf<EngineCompaction['origin']>().toEqualTypeOf<CompressionProgress['origin'] | undefined>();
    expectTypeOf<EngineCompaction['startedAt']>().toEqualTypeOf<CompressionProgress['startedAt'] | undefined>();
    expectTypeOf<NonNullable<EngineCompaction['stage']>>()
      .toEqualTypeOf<Exclude<CompressionProgress['phase'], 'done' | 'failed'>>();
    expectTypeOf<EngineCompaction['stage']>()
      .toEqualTypeOf<'waiting' | 'check' | 'compact' | 'restore' | 'inject' | undefined>();
    expectTypeOf<EngineCompaction['phase']>().toEqualTypeOf<'running' | 'done' | 'failed'>();
    expectTypeOf<EngineQueueItem['heldReason']>().toEqualTypeOf<Exclude<QueueItem['held'], 'handoff' | 'env' | 'switch' | 'binding'>>();
    expectTypeOf<NonNullable<EngineQueueItem['state']>>().toEqualTypeOf<QueuedMessageState>();
    expectTypeOf<ResourceRequest['permissionMode']>().toEqualTypeOf<EngineSettings['permissionMode']>();
    expectTypeOf<RegistryOptions['onEvent']>()
      .toEqualTypeOf<((sessionId: string, event: EngineEvent) => void) | undefined>();
    expectTypeOf<Extract<ServerMsg, { t: 'status' }>['code']>().toEqualTypeOf<EngineErrorCode | undefined>();
    expectTypeOf<Extract<ServerMsg, { t: 'error'; sessionId: string }>['epoch']>().toEqualTypeOf<string | undefined>();
    expectTypeOf<Extract<ServerMsg, { t: 'error'; sessionId: string }>['seq']>().toEqualTypeOf<number | undefined>();
    // @ts-expect-error permissionMode 仅 auto/plan
    const badMode: ConfigureSession = { permissionMode: 'bypass' };
    // @ts-expect-error ultracode 只能 boolean
    const badUltra: ConfigureSession = { ultracode: 'yes' };
    // @ts-expect-error origin 取值受限
    const badOrigin: EngineCompaction = { phase: 'running', trigger: 'auto', origin: 'auto' };
    // @ts-expect-error stage 不能取新 phase 的值
    const badStage: EngineCompaction = { phase: 'running', trigger: 'auto', stage: 'done' };
    // @ts-expect-error state 取值对齐 queueStore
    const badState: EngineQueueItem = { messageId: 'm', content: [], mode: 'queue', at: 1, state: 'running' };
    // @ts-expect-error status.code 必须是错误码
    const badCode: ServerMsg = { t: 'status', sessionId: 's', status: 'idle', code: 42 };
    expect([badMode, badUltra, badOrigin, badStage, badState, badCode]).toHaveLength(6);
  });
});

describe('RegistryOptions.onEvent', () => {
  it('每个事件调用一次，顺序与持久化、事件流一致，且在持久化之后通知', async () => {
    await withTempDb(async (database) => {
      const seen: { sessionId: string; event: EngineEvent }[] = [];
      const failures: string[] = [];
      let f!: ReturnType<typeof fixture>;
      f = fixture(true, {
        database,
        onEvent: (sessionId, event) => {
          seen.push({ sessionId, event });
          if (event.kind === 'turn.start') {
            if (!f.registry.store.hasTurn(sessionId, event.data.turnId)) failures.push('turn.start 未先持久化');
          } else if (event.kind === 'message' && (event.data as { type?: string }).type === 'assistant') {
            const page = f.registry.store.page(sessionId, { turns: 'all' });
            if (!page.entries.some((entry) => (entry as { type?: string }).type === 'assistant')) {
              failures.push('assistant message 未先持久化');
            }
          } else if (event.kind === 'usage') {
            const page = f.registry.store.page(sessionId, { turns: 'all' });
            const turns = page.turns as ({ usage?: { requestId: string }[] }[] | undefined);
            if (!turns?.[0]?.usage?.some((u) => u.requestId === event.data.requestId)) {
              failures.push('usage 未先持久化');
            }
          } else if (event.kind === 'turn.end') {
            const page = f.registry.store.page(sessionId, { turns: 'all' });
            if (page.turns?.[0]?.outcome !== 'ok') failures.push('turn.end 未先持久化');
          }
        },
      });
      try {
        f.script([{ kind: 'text', text: '回答' }]);
        const session = await (await f.registry.get(f.type)).open({ cwd: f.cwd });
        await session.send({ messageId: 'm1', content: [{ type: 'text', text: '问' }] });
        await vi.waitFor(() => expect(session.state().status).toBe('idle'));
        const id = session.sessionId;
        expect(seen.length).toBeGreaterThan(0);
        expect(failures).toEqual([]);
        expect(seen.every(({ sessionId }) => sessionId === id)).toBe(true);
        const events = seen.map(({ event }) => event);
        expect(events.map((event) => event.seq)).toEqual(events.map((_, i) => i + 1));
        const replayed = await eventsFromStart(session, events.at(-1)!.seq);
        expect(replayed.map((event) => [event.seq, event.kind, event.data]))
          .toEqual(events.map((event) => [event.seq, event.kind, event.data]));
        const persistedKinds = events
          .filter((event) => ['turn.start', 'message', 'usage', 'turn.end'].includes(event.kind))
          .map((event) => event.kind);
        expect(persistedKinds).toEqual(['turn.start', 'message', 'message', 'usage', 'turn.end']);
        const history = await session.history({ turns: 'all' });
        expect(history.entries.map((entry) => (entry as { type?: string }).type)).toEqual(['user', 'assistant']);
        await session.close();
      } finally {
        await f.dispose();
      }
    });
  });

  it('request 类事件先落盘再通知', async () => {
    await withTempDb(async (database) => {
      const seen: EngineEvent[] = [];
      const failures: string[] = [];
      let f!: ReturnType<typeof fixture>;
      f = fixture(true, {
        database,
        onEvent: (sessionId, event) => {
          seen.push(event);
          if (event.kind === 'request') {
            const stored = f.registry.store.get(sessionId)?.requests
              ?.some((r) => r.requestId === event.data.requestId) ?? false;
            if (!stored) failures.push('request 通知早于落盘');
          } else if (event.kind === 'request.closed') {
            const stored = f.registry.store.get(sessionId)?.requests
              ?.some((r) => r.requestId === event.data.requestId) ?? false;
            if (stored) failures.push('request.closed 通知早于落盘');
          }
        },
      });
      try {
        f.script([{ kind: 'question', questions: [{ question: '继续吗？', options: [{ label: '是' }] }] }]);
        const session = await (await f.registry.get(f.type)).open({ cwd: f.cwd });
        await session.send({ messageId: 'q1', content: [{ type: 'text', text: '提问' }] });
        await vi.waitFor(() => expect(session.state().requests).toHaveLength(1));
        const requestId = session.state().requests[0]!.requestId;
        await session.reply(requestId, { kind: 'answer', answers: { '继续吗？': '是' } });
        await vi.waitFor(() => expect(session.state().status).toBe('idle'));
        expect(seen.some((event) => event.kind === 'request')).toBe(true);
        expect(seen.some((event) => event.kind === 'request.closed')).toBe(true);
        expect(failures).toEqual([]);
        const seqs = seen.map((event) => event.seq);
        expect(seqs).toEqual(seqs.map((_, i) => i + 1));
        const history = await session.history({ turns: 'all' });
        expect(history.turns?.[0]?.outcome).toBe('ok');
        await session.close();
      } finally {
        await f.dispose();
      }
    });
  });

  it('批量关闭请求时监听器同步重入并抛错，通知仍与重放同序', async () => {
    const seen: EngineEvent[] = [];
    let reenter!: () => void;
    await withEventSession((event) => {
      seen.push(event);
      if (event.kind === 'request.closed' && event.data.requestId === 'a') {
        reenter();
        throw new Error('监听器故障');
      }
    }, async (session) => {
      const request = (requestId: string) => session['receive']({
        kind: 'request', data: { kind: 'plan', requestId, at: 1, plan: '计划' },
      });
      reenter = () => request('c');
      session['receive']({ kind: 'turn.start', data: {
        turnId: 't', messageIds: [], startedBy: 'engine', startedAt: 1,
      } });
      request('a');
      request('b');
      session['receive']({ kind: 'turn.end', data: { outcome: 'ok' } });
      const replayed = await eventsFromStart(session, session.stream.seq);
      expect(replayed.slice(3, 6).map((e) => e.kind)).toEqual(['request.closed', 'request.closed', 'request']);
      expect(seen.map((e) => e.seq)).toEqual(replayed.map((e) => e.seq));
      expect(session.store.get(session.sessionId)?.requests?.map((r) => r.requestId)).toEqual(['c']);
    });
  });

  it('嵌套 publishPersisted 等外层持久化完成后才按发布顺序通知', async () => {
    const trace: (number | string)[] = [];
    await withEventSession((event) => trace.push(event.seq), (session) => {
      session['publishPersisted'](() => {
        session.stream.publish('message', 'outer1');
        session['publishPersisted'](() => session.stream.publish('message', 'inner'), () => trace.push('inner'));
        session.stream.publish('message', 'outer2');
      }, () => trace.push('outer'));
      expect(trace).toEqual(['inner', 'outer', 1, 2, 3]);
    });
  });

  it('监听器多层重入发布时在最外层返回前按序送达且不重复', async () => {
    const seen: EngineEvent[] = [];
    let session!: Session;
    await withEventSession((event) => {
      seen.push(event);
      if (event.kind !== 'message') return;
      if (event.data === 'level-1') session.stream.publish('message', 'level-2');
      else if (event.data === 'level-2') session.stream.publish('message', 'level-3');
    }, async (s) => {
      session = s;
      session.stream.publish('message', 'level-1');
      expect(seen.map((event) => event.seq)).toEqual([1, 2, 3]);
      const replayed = await eventsFromStart(session, session.stream.seq);
      expect(seen.map((event) => event.seq)).toEqual(replayed.map((event) => event.seq));
      expect(new Set(seen.map((event) => event.seq)).size).toBe(seen.length);
      expect(seen.map((event) => [event.seq, event.kind, event.data]))
        .toEqual(replayed.map((event) => [event.seq, event.kind, event.data]));
    });
  });

  it('派发中内层持久化失败只撤销本层通知，已入队的通知仍送达', async () => {
    const seen: EngineEvent[] = [];
    const errors: string[] = [];
    let session!: Session;
    await withEventSession((event) => {
      seen.push(event);
      if (event.kind !== 'message' || event.data !== 'trigger') return;
      session.stream.publish('message', 'queued-Q');
      try {
        session['publishPersisted'](() => {
          session.stream.publish('message', 'inner');
          throw new Error('写入失败');
        });
      } catch (error) {
        errors.push((error as Error).message);
      }
    }, async (s) => {
      session = s;
      session.stream.publish('message', 'trigger');
      expect(errors).toEqual(['写入失败']);
      session.stream.publish('message', 'after');
      expect(seen.map((event) => [event.seq, event.kind, event.data])).toEqual([
        [1, 'message', 'trigger'],
        [2, 'message', 'queued-Q'],
        [4, 'message', 'after'],
      ]);
      const replayed = await eventsFromStart(session, session.stream.seq);
      expect(replayed.map((event) => [event.seq, event.kind])).toEqual([
        [1, 'message'], [2, 'message'], [3, 'message'], [4, 'message'],
      ]);
      expect(replayed[2]!.data).toBe('inner');
    });
  });

  it('派发中开轮写库失败不留下任何事件，已入队的通知仍送达', async () => {
    const seen: EngineEvent[] = [];
    const errors: string[] = [];
    let session!: Session;
    await withEventSession((event) => {
      seen.push(event);
      if (event.kind !== 'message' || event.data !== 'trigger') return;
      session.stream.publish('message', 'queued-Q');
      const { store } = session;
      const original = store.transaction.bind(store);
      const spy = vi.spyOn(store, 'transaction').mockImplementationOnce((work) => original(() => {
        work();
        throw new Error('写入失败');
      }));
      try {
        session['receive']({ kind: 'turn.start', data: {
          turnId: 'failed', messageIds: [], startedBy: 'engine', startedAt: 1,
        } });
      } catch (error) {
        errors.push((error as Error).message);
      } finally {
        spy.mockRestore();
      }
      expect(store.hasTurn(session.sessionId, 'failed')).toBe(false);
    }, async (s) => {
      session = s;
      session.stream.publish('message', 'trigger');
      expect(errors).toEqual(['写入失败']);
      expect(session.store.hasTurn(session.sessionId, 'failed')).toBe(false);
      session.stream.publish('message', 'after');
      expect(seen.map((event) => [event.seq, event.kind, event.data])).toEqual([
        [1, 'message', 'trigger'],
        [2, 'message', 'queued-Q'],
        [3, 'message', 'after'],
      ]);
      const replayed = await eventsFromStart(session, session.stream.seq);
      expect(replayed.map((event) => [event.seq, event.kind])).toEqual([
        [1, 'message'], [2, 'message'], [3, 'message'],
      ]);
    });
  });

  it('监听器深改事件副本不影响 publish 返回的事件、重放和会话状态', async () => {
    const changed: EngineEvent[] = [];
    await withEventSession((event) => {
      if (event.kind !== 'request' || event.data.kind !== 'question') return;
      event.sessionId = 'changed';
      event.data.questions[0]!.options[0]!.label = '否';
      changed.push(event);
    }, async (session) => {
      const publish = vi.spyOn(session.stream, 'publish');
      session['receive']({ kind: 'request', data: {
        kind: 'question', requestId: 'q', at: 1, questions: [{ question: '继续吗？', options: [{ label: '是' }] }],
      } });
      expect(changed).toHaveLength(1);
      const original = { questions: [{ options: [{ label: '是' }] }] };
      const replayed = await eventsFromStart(session, 1);
      expect(replayed).toMatchObject([{ sessionId: session.sessionId, data: original }]);
      expect(session.state().requests).toMatchObject([original]);
      expect(publish.mock.results[0]!.value).toEqual(replayed[0]);
    });
  });

  it('无法克隆时警告并跳过当前通知，后续事件照常派发', async () => {
    const seen: number[] = [];
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await withEventSession((event) => seen.push(event.seq), (session) => {
        session.stream.publish('message', { fn: () => {} });
        session.stream.publish('message', 'ok');
        expect(warn).toHaveBeenCalledTimes(1);
        expect(seen).toEqual([2]);
      });
    } finally {
      warn.mockRestore();
    }
  });

  it.each(['turn.start', 'turn.end'] as const)('%s 事务回滚丢弃本次通知且不影响后续派发', async (kind) => {
    const seen: string[] = [];
    await withEventSession((event) => seen.push(event.kind), (session) => {
      const start = () => session['receive']({ kind: 'turn.start', data: {
        turnId: 't', messageIds: [], startedBy: 'engine', startedAt: 1,
      } });
      if (kind === 'turn.end') {
        start();
        session['receive']({ kind: 'request', data: { kind: 'plan', requestId: 'a', at: 1, plan: '计划' } });
        seen.length = 0;
      }
      const { store, sessionId } = session;
      const transaction = store.transaction.bind(store);
      vi.spyOn(store, 'transaction').mockImplementationOnce((work) => transaction(() => {
        work();
        throw new Error('注入回滚');
      }));
      const end = () => session['receive']({ kind: 'turn.end', data: { outcome: 'ok' } });
      expect(kind === 'turn.start' ? start : end).toThrow('注入回滚');
      if (kind === 'turn.start') expect(store.hasTurn(sessionId, 't')).toBe(false);
      else expect(store.get(sessionId)?.requests).toHaveLength(1);
      session.stream.publish('message', 'ok');
      expect(seen).toEqual(['message']);
    });
  });

  it('steer.consumed 落库失败时同批显示消息与提示，待投记录保留待补存', async () => {
    const seen: EngineEvent[] = [];
    let live: Session | undefined;
    let ahead: number | undefined;
    const f = fixture(true, { onEvent: (_, event) => {
      seen.push(event);
      if (event.kind === 'queue' && event.data.items.length === 0) {
        ahead = live!.stream.seq - event.seq;
      }
    } });
    try {
      f.script([{ kind: 'gate', id: 'hold' }]);
      const session = await (await f.registry.get(f.type)).open({ cwd: f.cwd });
      live = session as unknown as Session;
      try {
        await session.send({ messageId: 'first', content: [{ type: 'text', text: '先' }] });
        await vi.waitFor(() => expect(session.state().turn).toBeTruthy());
        seen.length = 0;
        const { store } = session;
        // 受理、队列投影和预留均有事务；只让 steer.consumed 的回执确认落库失败。
        const confirm = store.receipts.confirm.bind(store.receipts);
        const spy = vi.spyOn(store.receipts, 'confirm').mockImplementationOnce((claim, acknowledge) => {
          confirm(claim, acknowledge);
          throw new Error('写入失败');
        });
        let result: Awaited<ReturnType<typeof session.send>>;
        try {
          result = await session.send({
            messageId: 'steer-1', content: [{ type: 'text', text: '插话' }], mode: 'steer',
          });
        } finally {
          spy.mockRestore();
        }
        expect(result).toMatchObject({ state: 'steered' });
        expect(store.pending(session.sessionId).map((item) => item.messageId)).toEqual(['steer-1']);
        expect(seen.map((event) => event.kind)).toEqual(['queue', 'queue', 'message', 'notice']);
        expect(seen[0]!.kind === 'queue' && seen[0]!.data.items.map((item) => item.messageId))
          .toEqual(['steer-1']);
        expect(seen[1]!.kind === 'queue' && seen[1]!.data.items).toEqual([]);
        expect(seen[3]!.kind === 'notice' && seen[3]!.data).toEqual({
          level: 'warn', code: 'INTERNAL', message: '插话已发送，但保存失败，稍后将补存。',
        });
        expect(ahead).toBe(2);
      } finally {
        await session.close();
        f.release('hold');
      }
    } finally {
      await f.dispose();
    }
  });

  it('监听器抛错被隔离：会话继续运行，事件照常持久化', async () => {
    await withTempDb(async (database) => {
      const calls: string[] = [];
      const changes: string[] = [];
      const f = fixture(true, {
        database,
        onEvent: (_sessionId, event) => {
          calls.push(event.kind);
          throw new Error('监听器故障');
        },
      });
      let id = '';
      let off: (() => void) | undefined;
      try {
        off = f.registry.watch((change) => { changes.push(change.kind); });
        f.script([{ kind: 'text', text: '第一次回答' }]);
        f.script([{ kind: 'text', text: '第二次回答' }]);
        const session = await (await f.registry.get(f.type)).open({ cwd: f.cwd });
        id = session.sessionId;
        await session.send({ messageId: 'a', content: [{ type: 'text', text: '甲' }] });
        await vi.waitFor(() => expect(session.state().status).toBe('idle'));
        const firstTurn = session.state().lastTurn!.turnId;
        expect(session.state().lastTurn?.outcome).toBe('ok');
        expect(changes).toContain('session');
        await session.send({ messageId: 'b', content: [{ type: 'text', text: '乙' }] });
        await vi.waitFor(() => {
          expect(session.state().status).toBe('idle');
          expect(session.state().lastTurn?.turnId).toBeTruthy();
          expect(session.state().lastTurn?.turnId).not.toBe(firstTurn);
        });
        expect(session.state().lastTurn?.outcome).toBe('ok');
        expect(calls.filter((kind) => kind === 'turn.end')).toHaveLength(2);
        expect(calls).toContain('usage');
        const history = await session.history({ turns: 'all' });
        expect(history.entries.map((entry) => (entry as { type?: string }).type))
          .toEqual(['user', 'assistant', 'user', 'assistant']);
        const turns = history.turns as ({ outcome?: string; usage?: unknown[] }[] | undefined);
        expect(turns?.map((turn) => turn.outcome)).toEqual(['ok', 'ok']);
        expect(turns?.every((turn) => turn.usage?.length === 1)).toBe(true);
        const info = await session.info();
        const replayed = await eventsFromStart(session, info.lastSeq);
        expect(replayed.filter((event) => event.kind === 'usage')).toHaveLength(2);
        expect(replayed.filter((event) => event.kind === 'turn.end')).toHaveLength(2);
        await session.close();
      } finally {
        off?.();
        await f.dispose();
      }
      const g = fixture(true, { database });
      try {
        const resumed = await g.registry.session(id);
        const history = await resumed.history({ turns: 'all' });
        expect(history.entries).toHaveLength(4);
        const turns = history.turns as ({ outcome?: string; usage?: unknown[] }[] | undefined);
        expect(turns?.map((turn) => turn.outcome)).toEqual(['ok', 'ok']);
        expect(turns?.[0]?.usage).toHaveLength(1);
      } finally {
        await g.dispose();
      }
    });
  });

  it('不配置 onEvent 时会话行为不变', async () => {
    await withTempDb(async (database) => {
      const f = fixture(true, { database });
      try {
        f.script([{ kind: 'text', text: '回答' }]);
        const session = await (await f.registry.get(f.type)).open({ cwd: f.cwd });
        await session.send({ messageId: 'm1', content: [{ type: 'text', text: '问' }] });
        await vi.waitFor(() => expect(session.state().status).toBe('idle'));
        const info = await session.info();
        const replayed = await eventsFromStart(session, info.lastSeq);
        expect(replayed.map((event) => event.kind)).toEqual([
          'queue', 'status', 'status', 'turn.start', 'queue', 'message', 'message', 'usage', 'turn.end',
        ]);
        expect(replayed.filter(event => event.kind === 'queue').map(event => event.data.items.map(item => item.messageId)))
          .toEqual([['m1'], []]);
        const history = await session.history({ turns: 'all' });
        expect(history.entries.map((entry) => (entry as { type?: string }).type)).toEqual(['user', 'assistant']);
        expect(history.turns?.[0]?.outcome).toBe('ok');
        await session.close();
      } finally {
        await f.dispose();
      }
    });
  });
});
