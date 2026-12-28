import { afterEach, describe, expect, it, vi } from 'vitest';
import { ledger } from '../../ledger/sink.js';
import {
  DELEGATE_COMPACT_SUBTYPE,
  isDelegateCompactEvent,
  type DelegateCompactEvent,
  type DelegateNotification,
} from '@cosyee/shared';
import type { GitRunner } from '../../delegate/context.js';
import { DelegateJobs, type DelegateJobsOptions } from '../../delegate/jobsFixture.js';
import type { DelegateCtx } from '../../delegate/jobTypes.js';
import { WorkspaceLimiter } from '../../delegate/limiter.js';
import { delegateQuota } from '../../delegate/quota.js';
import type { RouteDeps } from '../../delegate/routes.js';
import type { DriverEvent, DriverSession, DriverStart, EngineAdapter } from '../contract.js';
import { fakeAdapter } from '../runtime/fake-adapter.js';
import { createHostTestRegistry } from '../runtime/testing.js';
import { bindLocalDelegates } from './bindLocalDelegates.js';
import type { GenericDelegateBackend } from './delegateBackend.js';

type Json = Record<string, any>;

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  delegateQuota.reset();
});

const tick = (ms = 5) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitUntil(check: () => boolean | Promise<boolean>, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await tick();
  }
  throw new Error('waitUntil timeout');
}

const noGit: GitRunner = async () => {
  throw new Error('no git');
};

function sig() {
  return new AbortController().signal;
}

function extractConvId(res: Json): string {
  const text: string = res?.content?.[0]?.text ?? '';
  const match = /conversation_id:\s*(dlg_[0-9a-f]+)/.exec(text);
  if (!match) throw new Error(`未找到 conversation_id: ${text}`);
  return match[1]!;
}

function textOf(res: Json): string {
  return res?.content?.[0]?.text ?? '';
}

interface PromptHook {
  onPrompt?: (turn: { turnId: string; messages: unknown[] }, emit: (event: DriverEvent) => void, count: number) => void;
  compact?: (payload: { focus?: string }, emit: (event: DriverEvent) => void) => Promise<void> | void;
}

async function setupIntegration(opts: {
  hooks?: PromptHook;
  type?: 'claude' | 'codex' | 'pi';
  failMigration?: boolean;
} = {}) {
  const type = opts.type ?? 'codex';
  const base = fakeAdapter('local', true);
  const starts: DriverStart[] = [];
  const compactCalls: { focus?: string }[] = [];
  let promptCount = 0;

  const adapter: EngineAdapter = {
    ...base.adapter,
    type,
    ...(opts.failMigration && { async migrate() { throw Error('测试不支持迁移'); } }),
    async accounts() {
      return (await base.adapter.accounts()).map((account) => ({
        ...account,
        ref: { ...account.ref, type },
      }));
    },
    async createDriver(ctx) {
      const driver = await base.adapter.createDriver(ctx);
      return {
        ...driver,
        async start(spec: DriverStart, emit: (event: DriverEvent) => void) {
          starts.push(spec);
          const session = await driver.start(spec, emit);
          const wrapped: DriverSession = {
            ...session,
            async prompt(turn) {
              await session.prompt(turn);
              promptCount++;
              opts.hooks?.onPrompt?.(turn, emit, promptCount);
            },
            ...(opts.hooks?.compact
              ? {
                  async compact(payload: { focus?: string }) {
                    compactCalls.push(payload ?? {});
                    await opts.hooks!.compact!(payload ?? {}, emit);
                  },
                }
              : {}),
            async close(o) {
              await session.close(o);
            },
          };
          return wrapped;
        },
      };
    },
  };

  const registry = createHostTestRegistry([adapter]);
  const table = {} as Record<typeof type, GenericDelegateBackend>;
  const dir = { dispose: await bindLocalDelegates(registry, table, { owns: () => true }) };
  const backend = table[type];
  if (!backend) throw new Error('没有找到 codex 通用后端');
  const events: Json[] = [];
  const finished: DelegateNotification[] = [];

  const routeDeps: RouteDeps = {
    backendFor: (id) => (id === type ? backend : null),
    accountsForGroup: (group) => (group === type ? ['a', 'b'] : []),
    defaultAccountForGroup: (group) => (group === type ? 'a' : null),
    cachedModels: (_backend, accountId) => backend.cachedModels(accountId),
  };
  const jobs = new DelegateJobs({
    git: noGit,
    limiter: new WorkspaceLimiter(12),
    routeDeps,
    sessionId: 'caller',
    retryDelaysMs: [0, 0, 0],
    tailThrottleMs: 0,
    persistDebounceMs: 1,
    onEvents: (evs) => events.push(...evs),
    onFinish: (n) => finished.push(n),
  });

  const ctx: DelegateCtx = {
    cwd: base.cwd,
    backend,
    backendFor: routeDeps.backendFor,
    routeDeps,
    agents: { configDir: '', cwd: '', disabled: [] },
    route: () => ({
      backend,
      accountId: 'a',
      group: type,
      route: { backend: type, group: type, model: null, effort: null },
      defaults: { model: null, effort: null },
    }),
  };

  cleanups.push(async () => {
    jobs.forget?.();
    dir.dispose();
    await registry.dispose();
  });

  return {
    base,
    registry,
    dir,
    backend,
    jobs,
    events,
    finished,
    starts,
    compactCalls,
    routeDeps,
    ctx,
    async delegate(prompt: string, toolUseId: string, extra: Json = {}) {
      return jobs.callTool('delegate', {
        agent: 'general-purpose',
        description: prompt,
        prompt,
        ...extra,
      }, ctx, toolUseId, sig());
    },
  };
}

describe('GenericDelegateBackend + 真实 DelegateJobs 集成', () => {
  it('从 delegate 调用到结果、事件、用量与续接同一会话', async () => {
    const s = await setupIntegration();
    s.base.script([
      { kind: 'text', text: '开始处理' },
      { kind: 'tool', name: 'Edit', input: { file_path: '/proj/a.ts' }, result: '已修改' },
      { kind: 'text', text: '完成处理' },
      { kind: 'end' },
    ]);
    const res = await s.delegate('实现功能', 'tu-ok', { run_in_background: true });
    const cid = extractConvId(res);
    await waitUntil(() => s.finished.length === 1);

    expect(s.finished[0]!.status).toBe('done');
    const result = s.finished[0]!.result;
    expect(result).toContain('完成处理');
    expect(result).toContain(cid);
    expect(result).toContain('/proj/a.ts');
    expect(result).toContain('input_tokens: 2');
    expect(result).toContain('output_tokens: 1');

    const routes = s.events.filter((e) => e.subtype === 'cosyee_delegate_route');
    expect(routes.some((e) =>
      e.tool_use_id === 'tu-ok' && e.backend === 'codex' && e.account_id === 'a')).toBe(true);
    expect(s.events.some((e) =>
      e.type === 'stream_event' && e.parent_tool_use_id === 'tu-ok')).toBe(true);
    expect(s.events.some((e) => {
      const content = e.type === 'assistant' && e.parent_tool_use_id === 'tu-ok' && e.message?.content?.[0];
      return content?.type === 'tool_use' && content.name === 'Edit' && content.input?.file_path === '/proj/a.ts';
    })).toBe(true);
    expect(s.events.some((e) => {
      const content = e.type === 'user' && e.parent_tool_use_id === 'tu-ok' && e.message?.content?.[0];
      return content?.type === 'tool_result';
    })).toBe(true);

    // 续接同一会话：仍只有一条引擎会话记录，再次启动驱动时带原 native
    s.base.script([{ kind: 'text', text: '续接完成' }, { kind: 'end' }]);
    const continued = await s.jobs.callTool('delegate', {
      conversation_id: cid, prompt: '继续', run_in_background: false,
    }, s.ctx, 'tu-continue', sig());
    expect(textOf(continued)).toContain('续接完成');
    const sessions = await s.registry.sessions({ type: 'codex' });
    expect(sessions).toHaveLength(1);
    expect(sessions[0]!.account.accountId).toBe('a');
    expect(s.starts.length).toBeGreaterThanOrEqual(2);
    expect(s.starts[1]!.native).toBeTruthy();
  });

  it.each(['claude', 'codex', 'pi'] as const)('%s 额度换号保留会话，重复确认不迁移第二次', async type => {
    const s = await setupIntegration({ type });
    s.base.script([{ kind: 'fail', code: 'QUOTA_EXCEEDED' }]);
    s.base.script([{ kind: 'text', text: '换号完成' }, { kind: 'end' }]);
    await s.delegate('换号', 'tu-move', { run_in_background: true });
    await waitUntil(() => s.finished.length === 1);
    expect(s.finished[0].result).toContain('换号完成');
    const rows = await s.registry.sessions({ type });
    expect(rows).toHaveLength(1);
    const { sessionId, cwd, account } = rows[0];
    expect(account.accountId).toBe('b');
    expect(s.starts.at(-1)?.native).toBeTruthy();
    expect(await s.backend.migrate({ sessionId, cwd, fromAccountId: 'a', toAccountId: 'b' })).toMatchObject({ ok: false });
    expect(await s.backend.migrate({ sessionId, cwd, fromAccountId: 'a', toAccountId: 'b',
      parentSessionId: rows[0].parent?.sessionId, taskId: rows[0].parent?.taskId })).toEqual({ ok: true, sessionId });
  });

  it('quota / auth 失败映射后换账号并走迁移失败兜底新开会话', async () => {
    for (const code of ['QUOTA_EXCEEDED', 'AUTH_REQUIRED'] as const) {
      delegateQuota.reset();
      const s = await setupIntegration({ failMigration: true });
      s.base.script([{ kind: 'fail', code }]);
      s.base.script([{ kind: 'text', text: '换号后完成' }, { kind: 'end' }]);
      await s.delegate(`失败映射 ${code}`, `tu-${code}`, { run_in_background: true });
      await waitUntil(() => s.finished.length === 1);

      expect(s.finished[0]!.status).toBe('done');
      const result = s.finished[0]!.result;
      expect(result).toContain('换号后完成');
      expect(result).toContain('账号 a');
      expect(result).toContain('账号 b');
      expect(result).toContain('会话迁移失败');
      const sessions = await s.registry.sessions({ type: 'codex' });
      expect(sessions).toHaveLength(2);
      expect(sessions.map((x) => x.account.accountId).sort()).toEqual(['a', 'b']);
      if (code === 'QUOTA_EXCEEDED') {
        expect(delegateQuota.check({ backend: 'codex', accountId: 'a', model: null })).not.toBeNull();
      }
      await waitUntil(() => s.jobs.list()[0]?.state === 'done');
      s.jobs.forget?.();
    }
  });

  it('rate_limit / transient 同账号退避重试，fatal 不重试', async () => {
    for (const code of ['RATE_LIMITED', 'ENGINE_UNAVAILABLE'] as const) {
      delegateQuota.reset();
      const s = await setupIntegration();
      s.base.script([{ kind: 'fail', code }]);
      s.base.script([{ kind: 'text', text: '重试后完成' }, { kind: 'end' }]);
      await s.delegate(`重试 ${code}`, `tu-${code}`, { run_in_background: true });
      await waitUntil(() => s.finished.length === 1);
      expect(s.finished[0]!.status).toBe('done');
      const result = s.finished[0]!.result;
      expect(result).toContain('重试后完成');
      expect(result).toContain('第 1 次重试');
      const sessions = await s.registry.sessions({ type: 'codex' });
      expect(sessions).toHaveLength(1);
      expect(sessions[0]!.account.accountId).toBe('a');
      s.jobs.forget?.();
    }

    for (const code of ['MODEL_UNAVAILABLE', 'INVALID_ARGUMENT'] as const) {
      const s = await setupIntegration();
      s.base.script([{ kind: 'fail', code }]);
      await s.delegate(`致命 ${code}`, `tu-${code}`, { run_in_background: true });
      await waitUntil(() => s.finished.length === 1);
      expect(s.finished[0]!.status).toBe('error');
      expect(s.finished[0]!.error).toContain('模拟失败');
      expect(s.starts).toHaveLength(1);
      const sessions = await s.registry.sessions({ type: 'codex' });
      expect(sessions).toHaveLength(1);
      s.jobs.forget?.();
    }
  });

  it('前台调用取消映射为已取消，会话回合中断且可续接', async () => {
    const s = await setupIntegration();
    s.base.script([{ kind: 'gate', id: 'cancel-gate' }, { kind: 'text', text: '迟到文字' }, { kind: 'end' }]);
    const ac = new AbortController();
    const pending = s.jobs.callTool('delegate', {
      agent: 'general-purpose', description: '取消', prompt: '取消测试', run_in_background: false,
    }, s.ctx, 'tu-cancel', ac.signal);
    await waitUntil(() => s.base.lastRequest()?.messages.some((m) =>
      m.content.some((c) => c.type === 'text' && c.text.includes('取消测试'))) === true);
    ac.abort();
    const res = await pending;
    expect(res.isError).toBe(true);
    expect(textOf(res)).toBe('已取消');
    await waitUntil(() => s.jobs.list()[0]?.state === 'stopped');
    const sessions = await s.registry.sessions({ type: 'codex' });
    expect(sessions).toHaveLength(1);
    const session = await s.registry.session(sessions[0]!.sessionId);
    await waitUntil(() => session.state().lastTurn?.outcome === 'interrupted');
    expect(s.finished).toHaveLength(0);

    s.base.release('cancel-gate');
    s.base.script([{ kind: 'text', text: '取消后续接' }, { kind: 'end' }]);
    const continued = await s.jobs.callTool('delegate', {
      conversation_id: s.jobs.list()[0]!.conversationId, prompt: '继续', run_in_background: false,
    }, s.ctx, 'tu-cancel-continue', sig());
    expect(textOf(continued)).toContain('取消后续接');
    expect(await s.registry.sessions({ type: 'codex' })).toHaveLength(1);
  });

  it('Codex 委派用量只由 Jobs 记一条 delegate，不进 main', async () => {
    const record = vi.spyOn(ledger, 'record').mockImplementation(() => {});
    cleanups.push(() => { record.mockRestore(); });
    const s = await setupIntegration();
    s.base.script([{ kind: 'text', text: '完成' }, { kind: 'end' }]);
    await s.delegate('子任务', 'tu-ledger', { run_in_background: false });
    expect(record).toHaveBeenCalledTimes(1);
    expect(record.mock.calls[0][0]).toMatchObject({ backend: 'codex', layer: 'delegate', toolUseId: 'tu-ledger', input: 2, output: 1 });
  });

  it('宿主自动压缩链路：交接轮 → runner.compact → 压缩后继续', async () => {
    const savedEnv = process.env.COSYEE_DELEGATE_COMPACT_TOKENS;
    process.env.COSYEE_DELEGATE_COMPACT_TOKENS = '1000';
    cleanups.push(() => {
      if (savedEnv === undefined) delete process.env.COSYEE_DELEGATE_COMPACT_TOKENS;
      else process.env.COSYEE_DELEGATE_COMPACT_TOKENS = savedEnv;
    });

    const s = await setupIntegration({
      hooks: {
        onPrompt: (_turn, emit, count) => {
          if (count === 1) {
            emit({ kind: 'usage', data: {
              requestId: 'high-usage', at: Date.now(), scope: 'main',
              input: 5000, output: 10, cacheRead: null, cacheWrite: null,
            } });
          }
        },
        compact: (_payload, emit) => {
          emit({ kind: 'compaction', data: { phase: 'running', trigger: 'manual', beforeTokens: 5000 } });
          emit({ kind: 'compaction', data: {
            phase: 'done', trigger: 'manual', beforeTokens: 5000, afterTokens: 500,
          } });
        },
      },
    });
    s.base.script([{ kind: 'gate', id: 'compact-gate' }, { kind: 'end' }]);
    s.base.script([{ kind: 'text', text: '交接笔记内容' }, { kind: 'end' }]);
    s.base.script([{ kind: 'text', text: '续接完成' }, { kind: 'end' }]);

    await s.delegate('大任务', 'tu-compact', { run_in_background: true });
    await waitUntil(() => s.finished.length === 1, 8000);
    expect(s.finished[0]!.status).toBe('done');
    const result = s.finished[0]!.result;
    expect(result).toContain('续接完成');
    expect(result).not.toContain('交接笔记内容');

    expect(s.compactCalls).toHaveLength(1);
    expect(s.compactCalls[0]!.focus).toContain('Preserve the key goals');
    const compactEvents = s.events.filter(isDelegateCompactEvent) as DelegateCompactEvent[];
    const phases = compactEvents.map((e) => e.phase);
    expect(phases).toEqual(expect.arrayContaining(['triggered', 'handoff', 'compacting', 'compacted', 'resumed']));
    expect(compactEvents.find((e) => e.phase === 'compacted')).toMatchObject({ before: 5000, after: 500 });
    expect(s.events.filter((e) => e.subtype === DELEGATE_COMPACT_SUBTYPE).length)
      .toBe(compactEvents.length);
    expect(await s.registry.sessions({ type: 'codex' })).toHaveLength(1);
    s.base.release('compact-gate');
  });
});
