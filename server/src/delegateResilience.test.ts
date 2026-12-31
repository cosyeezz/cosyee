import type { DelegateNotification } from '@cosyee/shared';
// 委派失败分类、同账号退避重试、跨账号迁移续接、迁移失败兜底、AgentAppend 换号、重启扫描恢复与 forgetSession 钩子测试。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DotState } from './state.js';
import { StateStore } from './workspaces.js';
import { TestStores } from '../test-setup/state-stores.js';
import { DEFAULT_SUBAGENTS, type DelegateAccountGroup, type SubagentAvailability } from '@cosyee/shared';
import type { Json } from './engine/shared/jsonLines.js';
import { BackendError, type BackendResult, type BackendRunOptions, type DelegateBackend } from './delegate/backend.js';
import { isErrorReply } from './delegate/replyCheck.js';
import { SETUP_NEEDS } from '@cosyee/shared';
import { classifyFailure, parseRateLimitReset } from './delegate/failure.js';
import { DelegateJobs, type DelegateJobsOptions } from './delegate/jobs.js';
import type { DelegateCtx } from './delegate/jobTypes.js';
import type { MigrateOptions, MigrateResult } from './delegate/migrate/index.js';
import { QuotaMemory } from './delegate/quota.js';
import { DelegateRecorder, type DelegateIdRecord } from './delegate/recordFixture.js';
import type { RouteDeps } from './delegate/routes.js';
import { Manager } from './claude/manager.js';
import { fakeMainHost } from './engine/testing/fakeMain.js';
import { testSessionStore } from './engine/testing/testDual.js';

const temps: string[] = [];
function mkTmp(prefix = 'cosyee-resilience-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  temps.push(dir);
  return dir;
}
const stores = new TestStores();
const recoveryManagers = new Set<Manager>();
afterEach(async () => {
  for (const manager of recoveryManagers) await manager.shutdown();
  recoveryManagers.clear();
  await stores.close();
  await DelegateRecorder.closeAll();
  while (temps.length) fs.rmSync(temps.pop()!, { recursive: true, force: true });
});

const noGit = async () => {
  throw new Error('no git');
};

const textOf = (r: Json): string => r.content[0].text as string;
const cidOf = (r: Json): string => JSON.parse(textOf(r)).session_id;

type Script = (o: BackendRunOptions, n: number) => Promise<BackendResult>;

function fakeBackend(
  id: 'claude' | 'codex' | 'agy',
  script: Script,
  opts: { avail?: Record<string, SubagentAvailability>; models?: Record<string, string[]> } = {},
) {
  const runs: BackendRunOptions[] = [];
  const forgotten: Array<{ accountId: string; sessionId: string }> = [];
  const backend: DelegateBackend = {
    id,
    label: id,
    available: () => true,
    accountAvailability: (acc) => opts.avail?.[acc] ?? { ok: true },
    models: async () => ({ models: [], current: null, at: 0 }),
    cachedModels: (acc) => {
      const list = acc ? opts.models?.[acc] : undefined;
      if (!list) return null;
      return { models: list.map((v) => ({ value: v, displayName: v, efforts: [] })), current: list[0] ? { model: list[0], effort: null } : null, at: 1 };
    },
    run: async (o) => {
      runs.push(o);
      return script(o, runs.length);
    },
    forgetSession: (accountId, sessionId) => {
      forgotten.push({ accountId, sessionId });
    },
  };
  return { backend, runs, forgotten };
}

describe('failure.ts 失败分类', () => {
  const T0 = Date.UTC(2026, 10, 30, 12, 0, 0);

  it('仅 agy 配置未就绪优先于 model not found 判为 transient', () => {
    const message = 'failed to construct executor: unknown model key MODEL_PLACEHOLDER_M437: model not found';
    for (const text of [message, 'plan model not specified', 'Antigravity 模型配置未就绪']) {
      expect(classifyFailure({ backend: 'agy', message: text })).toMatchObject({ kind: 'transient', label: '模型配置未就绪' });
    }
    expect(classifyFailure({ backend: 'codex', message }).kind).toBe('fatal');
    expect(classifyFailure({ backend: 'agy', message: 'model not found' }).kind).toBe('fatal');
  });

  it('agy 模型未就绪要求每个非空行都是冷启动报错', () => {
    const check = (text: string) => isErrorReply('agy', text, null, T0);
    const missing = '⚠ failed to construct executor: unknown model key MODEL_PLACEHOLDER_M437: model not found';
    const unset = 'failed to construct executor: plan model not specified';
    const failed = 'failed to construct executor: permission denied';
    expect(check(`${missing}\r\n  \n ⚠️ ${unset}\nplan model not specified`)).toBe(true);
    expect(check(failed)).toBe(false);
    expect(check(`${missing}\n${failed}`)).toBe(false);
    expect(check(`${failed}\n${unset}`)).toBe(false);
  });

  it('模型短报错只认开头，排除解释、代码和长回答', () => {
    const check = (text: string) => isErrorReply('codex', text, null, T0);
    const warning = '⚠ failed to construct executor: unknown model key MODEL_PLACEHOLDER_M437: model not found';
    expect(check(warning)).toBe(true);
    expect(check(warning + '\n解释')).toBe(false);
    expect(check('Unknown model "gpt-123"')).toBe(true);
    for (const text of ['model not found', 'model_not_found', 'Unknown model: abc', 'Unknown model gpt-4', 'unknown model key MODEL_PLACEHOLDER_M437', '⚠ Unsupported model.', 'plan model not specified']) {
      expect(check(text), text).toBe(true);
    }
    for (const text of ['Unknown model handling', 'unsupported model names', '日志里有 model not found', 'model not found is a message',
      'unknown model: ' + 'a'.repeat(600), 'model not found:\na\nb\nc\nd', 'unsupported model: ```code```']) {
      expect(check(text), text).toBe(false);
    }
  });

  it('覆盖 quota / auth / rate_limit / transient / fatal / cancelled 六类判定', () => {
    // quota
    expect(classifyFailure({ backend: 'claude', message: "You've hit your 5-hour limit · resets 1:00pm (UTC)", now: T0 })).toMatchObject({
      kind: 'quota',
      pool: '*',
      resetsAt: T0 + 3_600_000,
    });
    expect(classifyFailure({ backend: 'agy', message: '⚠ Individual quota reached. Resets in 1h.', model: 'gemini-3-pro', now: T0 })).toMatchObject({
      kind: 'quota',
      pool: 'gemini',
      resetsAt: T0 + 3_600_000,
    });
    expect(classifyFailure({ backend: 'codex', message: 'Error: insufficient_quota', now: T0 }).kind).toBe('quota');

    // auth
    expect(classifyFailure({ backend: 'claude', message: 'API Error: 401 Unauthorized', now: T0 }).kind).toBe('auth');
    expect(classifyFailure({ backend: 'claude', message: 'Not logged in · Please run /login', now: T0 }).kind).toBe('auth');
    expect(classifyFailure({ backend: 'agy', message: '账号已移除', now: T0 }).kind).toBe('auth');
    expect(classifyFailure({ backend: 'agy', message: '⚠ Verification Required', now: T0 }).kind).toBe('auth');
    expect(classifyFailure({ backend: 'claude', message: 'Kiro 账号的请求被 kiro.rs 拒绝（401）：可能是登录已失效、额度已用完，或凭据被禁用', now: T0 }).kind).toBe('auth');

    // rate_limit（含 resetsAt 解析）
    const rl1 = classifyFailure({ backend: 'claude', message: 'API Error: 429 Too Many Requests, retry-after: 30s', now: T0 });
    expect(rl1.kind).toBe('rate_limit');
    expect(rl1.resetsAt).toBe(T0 + 30_000);
    const rl2 = classifyFailure({ backend: 'codex', message: 'rate_limit_exceeded: try again in 5 minutes', now: T0 });
    expect(rl2.kind).toBe('rate_limit');
    expect(rl2.resetsAt).toBe(T0 + 5 * 60_000);
    expect(parseRateLimitReset('Retry-After: 45', T0)).toBe(T0 + 45_000);

    // transient（网络、5xx、overloaded、进程崩溃、卡死超时）
    for (const msg of [
      'fetch failed: ECONNRESET',
      'Error: socket hang up',
      'getaddrinfo ENOTFOUND api.anthropic.com',
      '网络连接失败',
      'API Error: 529 overloaded_error',
      'HTTP 503 Service Unavailable',
      'HTTP 502 Bad Gateway',
      'child process exited unexpectedly with code 1',
      '请求超时：ETIMEDOUT',
      '响应卡死无响应',
      'Antigravity 上游接口报错：NOT_FOUND (code 404): Requested entity was not found.',
    ]) {
      expect(classifyFailure({ backend: 'claude', message: msg, now: T0 }).kind, msg).toBe('transient');
    }
    expect(
      classifyFailure({ backend: 'agy', message: 'Antigravity 上游接口报错：NOT_FOUND (code 404): Requested entity was not found.', model: 'gemini-3-pro', now: T0 }).kind,
    ).toBe('transient');

    // fatal（prompt 太长、违反政策、模型不存在等）
    for (const msg of [
      'prompt is too long: 250000 tokens > 200000 maximum',
      'request blocked by safeguards / usage policy',
      'Error: model_not_found',
      'HTTP 400 Bad Request: invalid_request_error',
    ]) {
      expect(classifyFailure({ backend: 'claude', message: msg, now: T0 }).kind, msg).toBe('fatal');
    }

    // cancelled（用户取消、整任务 2 小时超时）
    expect(classifyFailure({ backend: 'claude', message: 'anything', aborted: true, now: T0 }).kind).toBe('cancelled');
    expect(classifyFailure({ backend: 'claude', message: '超时', jobTimeout: true, now: T0 }).kind).toBe('cancelled');
    expect(classifyFailure({ backend: 'claude', message: '已取消', now: T0 }).kind).toBe('cancelled');
  });
});

describe('DelegateJobs 重试、换账号迁移与兜底', () => {
  function harness(
    backend: DelegateBackend,
    opts: {
      accounts: string[];
      group?: DelegateAccountGroup;
      model?: string | null;
      migrate?: (b: string, o: MigrateOptions) => Promise<MigrateResult>;
      jobsExtra?: Partial<DelegateJobsOptions>;
      recorder?: DelegateRecorder;
      sessionId?: string;
    },
  ) {
    const cwd = mkTmp();
    const group: DelegateAccountGroup = opts.group ?? (backend.id as DelegateAccountGroup);
    const ids = new Map<string, DelegateIdRecord>();
    const quota = new QuotaMemory();
    const migrateCalls: Array<{ backend: string; opts: MigrateOptions }> = [];
    const routeDeps: RouteDeps = {
      backendFor: (id) => (id === backend.id ? backend : null),
      accountsForGroup: (g) => (g === group ? opts.accounts : []),
      defaultAccountForGroup: () => opts.accounts[0] ?? null,
    };
    const notes: DelegateNotification[] = [];
    const jobs = new DelegateJobs({
      onFinish: n => notes.push(n),
      git: noGit,
      quota,
      routeDeps,
      retryDelaysMs: [0, 0, 0],
      migrate: async (b, o) => {
        migrateCalls.push({ backend: b, opts: o });
        return opts.migrate ? opts.migrate(b, o) : { ok: true, sessionId: o.sessionId };
      },
      ids: {
        saveId: async (id, rec) => {
          ids.set(id, { ...rec });
        },
        readId: async (id) => ids.get(id) ?? null,
      },
      ...(opts.recorder && opts.sessionId
        ? {
            onEvents: (evs) => opts.recorder!.write(opts.sessionId!, evs),
            readRecord: (tu) => opts.recorder!.read(opts.sessionId!, tu),
          }
        : {}),
      ...opts.jobsExtra,
    });
    const routeObj = { backend: backend.id as 'claude', group, model: opts.model ?? null, effort: null };
    const ctx = (): DelegateCtx => ({
      cwd,
      backend,
      backendFor: (id) => (id === backend.id ? backend : null),
      routeDeps,
      route: () => ({
        backend,
        accountId: opts.accounts[0]!,
        group,
        route: routeObj,
        defaults: { model: opts.model ?? null, effort: null },
      }),
      agents: { configDir: path.join(cwd, 'cfg'), cwd, disabled: [] },
    });
    return { cwd, jobs, ctx, notes, ids, quota, migrateCalls };
  }

  it('transient 失败 3 次同账号同会话重试，第 4 次失败后换账号并迁移原 sessionId + 发续接提示', async () => {
    const fake = fakeBackend('claude', async (o, n) => {
      const acc = o.accountId ?? o.routeAccountId ?? 'acc1';
      if (acc === 'acc1') {
        o.onSession?.('sess-1', 'acc1');
        if (n === 1) {
          o.onUpdate?.({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '正在分析...' } });
        }
        throw new BackendError('fetch failed: ECONNRESET', 'sess-1', 'acc1');
      }
      o.onSession?.(o.sessionId ?? 'new-sess', acc);
      return { stopReason: 'end_turn', response: 'acc2 完成', sessionId: o.sessionId ?? 'new-sess', accountId: acc, toolCalls: 0 };
    });

    const { notes, jobs, ctx, ids, migrateCalls } = harness(fake.backend, { accounts: ['acc1', 'acc2'], group: 'claude' });
    const r = await jobs.callTool('AgentStart', { type: 'general-purpose', description: 't', prompt: '完成任务 X' }, ctx(), 'tu1', new AbortController().signal);
    expect(r.isError).toBeUndefined();
    await vi.waitFor(() => expect(notes[0]?.status).toBe('done'));
    expect(notes[0]!.result).toContain('acc2 完成');

    // acc1 运行 4 次（首跑 + 3 次重试），之后切换到 acc2 运行 1 次
    expect(fake.runs).toHaveLength(5);
    expect(fake.runs.slice(0, 4).every((x) => (x.accountId ?? x.routeAccountId) === 'acc1')).toBe(true);
    expect(fake.runs[1]!.sessionId).toBe('sess-1');
    expect(fake.runs[4]!.accountId).toBe('acc2');
    expect(fake.runs[4]!.sessionId).toBe('sess-1');
    // 换账号后发续接提示，而非原任务
    expect(fake.runs[4]!.prompt).toContain('中断');
    expect(fake.runs[4]!.prompt).not.toContain('完成任务 X');

    expect(migrateCalls).toHaveLength(1);
    expect(migrateCalls[0]).toMatchObject({ backend: 'claude', opts: { sessionId: 'sess-1', fromAccountId: 'acc1', toAccountId: 'acc2' } });
    // 迁移成功后调用了 forgetSession
    expect(fake.forgotten).toEqual([{ accountId: 'acc2', sessionId: 'sess-1' }]);
    // DelegateIdRecord 已更新为 acc2 与 group
    expect(ids.get(cidOf(r))).toMatchObject({ backend: 'claude', group: 'claude', accountId: 'acc2', sessionId: 'sess-1' });
  });

  it('agy 回答只有「⚠ Verification Required」：按认证失效处理并换下一个账号，不当作完成交回', async () => {
    const fake = fakeBackend('agy', async (o) => {
      const acc = o.accountId ?? o.routeAccountId ?? 'acc1';
      if (acc === 'acc1') {
        o.onSession?.('sess-v', 'acc1');
        o.onUpdate?.({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '⚠ Verification Required' } });
        return { stopReason: 'end_turn', response: '⚠ Verification Required', sessionId: 'sess-v', accountId: acc, toolCalls: 0 };
      }
      return { stopReason: 'end_turn', response: 'acc2 完成', sessionId: o.sessionId ?? 'sess-2', accountId: acc, toolCalls: 0 };
    });

    const { notes, jobs, ctx } = harness(fake.backend, { accounts: ['acc1', 'acc2'], group: 'agy' });
    const r = await jobs.callTool('AgentStart', { type: 'general-purpose', description: 'v', prompt: '原任务' }, ctx(), 'tu-verify', new AbortController().signal);
    expect(r.isError).toBeUndefined();
    await vi.waitFor(() => expect(notes[0]?.status).toBe('done'));
    expect(fake.runs).toHaveLength(2);
    expect(fake.runs[1]!.accountId ?? fake.runs[1]!.routeAccountId).toBe('acc2');
    expect(notes[0]!.result).toContain('acc2 完成');
    expect(notes[0]!.result).toContain('账号 acc1 认证失效');
    expect(notes[0]!.result).not.toMatch(/^⚠ Verification Required/);
  });

  it('quota 立即换账号（不重试同账号）并调用迁移，DelegateIdRecord 与 fallbackNote 已更新', async () => {
    const fake = fakeBackend('claude', async (o) => {
      const acc = o.accountId ?? o.routeAccountId ?? 'acc1';
      if (acc === 'acc1') {
        o.onSession?.('sess-q', 'acc1');
        o.onUpdate?.({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '第一步完成' } });
        throw new BackendError("You've hit your 5-hour limit · resets 5:00pm (UTC)", 'sess-q', 'acc1');
      }
      return { stopReason: 'end_turn', response: 'acc2 续接完成', sessionId: o.sessionId!, accountId: acc, toolCalls: 0 };
    });

    const { notes, jobs, ctx, ids, quota, migrateCalls } = harness(fake.backend, { accounts: ['acc1', 'acc2'], group: 'claude' });
    const r = await jobs.callTool('AgentStart', { type: 'general-purpose', description: 'q', prompt: '原任务' }, ctx(), 'tu2', new AbortController().signal);
    expect(r.isError).toBeUndefined();
    await vi.waitFor(() => expect(notes[0]?.status).toBe('done'));
    expect(fake.runs).toHaveLength(2); // acc1 1 次 + acc2 1 次，无同账号重试
    expect(migrateCalls).toHaveLength(1);
    expect(fake.runs[1]!.sessionId).toBe('sess-q');
    expect(fake.runs[1]!.accountId).toBe('acc2');
    expect(notes[0]!.result).toContain('acc2 续接完成');
    expect(notes[0]!.result).toContain('账号 acc1 额度已用完，已切换到账号 acc2 续接');
    expect(quota.check({ backend: 'claude', accountId: 'acc1', model: null })).not.toBeNull();
    expect(ids.get(cidOf(r))).toMatchObject({ accountId: 'acc2', sessionId: 'sess-q', group: 'claude' });
  });

  it('rate_limit resetsAt 超过 2 分钟按 quota 立即换账号；2 分钟内原地等待重试', async () => {
    const now = Date.UTC(2026, 10, 30, 12, 0, 0);
    // 超过 2 分钟 → 立即换账号
    const f1 = fakeBackend('claude', async (o) => {
      const acc = o.accountId ?? o.routeAccountId ?? 'acc1';
      if (acc === 'acc1') throw new BackendError('429 Too Many Requests: try again in 10 minutes', undefined, 'acc1');
      return { stopReason: 'end_turn', response: 'switched', sessionId: 's2', accountId: acc, toolCalls: 0 };
    });
    const h1 = harness(f1.backend, { accounts: ['acc1', 'acc2'], group: 'claude', jobsExtra: { now: () => now } });
    const r1 = await h1.jobs.callTool('AgentStart', { type: 'general-purpose', description: 'rl', prompt: 'p' }, h1.ctx(), 'tu3a', new AbortController().signal);
    expect(r1.isError).toBeUndefined();
    await vi.waitFor(() => expect(h1.notes[0]?.status).toBe('done'));
    expect(f1.runs).toHaveLength(2);
    expect(f1.runs[1]!.routeAccountId).toBe('acc2');
    expect(h1.quota.check({ backend: 'claude', accountId: 'acc1', model: null })).not.toBeNull();

    // 2 分钟内 → 同账号重试
    let calls = 0;
    const f2 = fakeBackend('claude', async (o) => {
      calls++;
      if (calls === 1) throw new BackendError('429 Too Many Requests: retry-after: 10ms', undefined, 'acc1');
      return { stopReason: 'end_turn', response: 'retried-ok', sessionId: 's1', accountId: 'acc1', toolCalls: 0 };
    });
    const h2 = harness(f2.backend, { accounts: ['acc1', 'acc2'], group: 'claude', jobsExtra: { now: () => now } });
    const r2 = await h2.jobs.callTool('AgentStart', { type: 'general-purpose', description: 'rl2', prompt: 'p' }, h2.ctx(), 'tu3b', new AbortController().signal);
    expect(r2.isError).toBeUndefined();
    await vi.waitFor(() => expect(h2.notes[0]?.status).toBe('done'));
    expect(f2.runs).toHaveLength(2);
    expect(f2.runs[1]!.routeAccountId).toBe('acc1');
  });

  it('迁移失败兜底：在新账号新开会话，提示词包含原任务 + jsonl 摘要与改过的文件，并在结果中注明兜底', async () => {
    const recDir = mkTmp('cosyee-rec-');
    const recorder = new DelegateRecorder(recDir);
    const sid = '11111111-1111-4111-8111-111111111111';

    const fake = fakeBackend('claude', async (o) => {
      const acc = o.accountId ?? o.routeAccountId ?? 'acc1';
      if (acc === 'acc1') {
        o.onSession?.('sess-old', 'acc1');
        o.onUpdate?.({
          sessionUpdate: 'tool_call',
          toolCallId: 'tc1',
          kind: 'edit',
          title: 'Edit',
          status: 'completed',
          locations: [{ path: 'src/foo.ts' }],
        });
        o.onUpdate?.({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '已经改完 src/foo.ts 的第一处逻辑' } });
        throw new BackendError('API Error: 401 Unauthorized', 'sess-old', 'acc1');
      }
      return { stopReason: 'end_turn', response: '兜底完成', sessionId: 'sess-fresh', accountId: acc, toolCalls: 0 };
    });

    const { notes, jobs, ctx, ids } = harness(fake.backend, {
      accounts: ['acc1', 'acc2'],
      group: 'claude',
      recorder,
      sessionId: sid,
      migrate: async () => ({ ok: false, reason: '源文件不存在' }),
    });
    const r = await jobs.callTool('AgentStart', { type: 'general-purpose', description: 'fb', prompt: '重构 foo 模块' }, ctx(), 'tu4', new AbortController().signal);
    expect(r.isError).toBeUndefined();
    await vi.waitFor(() => expect(notes[0]?.status).toBe('done'));
    expect(fake.runs).toHaveLength(2);
    // 兜底新开会话：不带旧 sessionId
    expect(fake.runs[1]!.sessionId).toBeUndefined();
    expect(fake.runs[1]!.routeAccountId).toBe('acc2');
    // 提示词包含原任务 + 改过的文件 + 之前的回答摘要
    expect(fake.runs[1]!.prompt).toContain('重构 foo 模块');
    expect(fake.runs[1]!.prompt).toContain('src/foo.ts');
    expect(fake.runs[1]!.prompt).toContain('已经改完 src/foo.ts 的第一处逻辑');
    // fallbackNote 注明兜底
    expect(notes[0]!.result).toContain('兜底');
    expect(notes[0]!.result).toContain('源文件不存在');
    expect(ids.get(cidOf(r))).toMatchObject({ accountId: 'acc2', sessionId: 'sess-fresh' });
  });

  it('全部账号失败：错误信息列出每个账号的失败原因；fatal 不重试直接失败', async () => {
    const fake = fakeBackend('claude', async (o) => {
      const acc = o.accountId ?? o.routeAccountId ?? 'acc1';
      if (acc === 'acc1') throw new BackendError("You've hit your 5-hour limit", undefined, 'acc1');
      throw new BackendError('API Error: 401 token expired', undefined, 'acc2');
    });
    const { notes, jobs, ctx } = harness(fake.backend, { accounts: ['acc1', 'acc2'], group: 'claude' });
    const r = await jobs.callTool('AgentStart', { type: 'general-purpose', description: 'all', prompt: 'p' }, ctx(), 'tu5', new AbortController().signal);
    expect(r.isError).toBeUndefined();
    await vi.waitFor(() => expect(notes[0]?.status).toBe('error'));
    expect(fake.runs).toHaveLength(2);
    expect(notes[0]!.result).toContain('所有候选账号均失败');
    expect(notes[0]!.result).toContain('acc1');
    expect(notes[0]!.result).toContain('5-hour limit');
    expect(notes[0]!.result).toContain('acc2');
    expect(notes[0]!.result).toContain('401 token expired');

    // fatal 不重试也不换账号
    const fatalFake = fakeBackend('claude', async () => {
      throw new BackendError('prompt is too long: 300000 tokens');
    });
    const h2 = harness(fatalFake.backend, { accounts: ['acc1', 'acc2'], group: 'claude' });
    const r2 = await h2.jobs.callTool('AgentStart', { type: 'general-purpose', description: 'f', prompt: 'p' }, h2.ctx(), 'tu5b', new AbortController().signal);
    expect(r2.isError).toBeUndefined();
    await vi.waitFor(() => expect(h2.notes[0]?.status).toBe('error'));
    expect(fatalFake.runs).toHaveLength(1);
  });

  it('AgentAppend 时原账号额度用完自动换号并迁移后续接，保留追问内容', async () => {
    const fake = fakeBackend('claude', async (o) => {
      const acc = o.accountId ?? o.routeAccountId ?? 'acc1';
      const sid = o.sessionId ?? 'sess-init';
      o.onSession?.(sid, acc);
      return { stopReason: 'end_turn', response: `${acc}:${o.prompt}`, sessionId: sid, accountId: acc, toolCalls: 0 };
    });

    const { notes, jobs, ctx, ids, quota, migrateCalls } = harness(fake.backend, { accounts: ['acc1', 'acc2'], group: 'claude' });
    const r1 = await jobs.callTool('AgentStart', { type: 'general-purpose', description: 's', prompt: '第一轮' }, ctx(), 'tu6', new AbortController().signal);
    expect(r1.isError).toBeUndefined();
    await vi.waitFor(() => expect(notes[0]?.status).toBe('done'));
    const cid = cidOf(r1);
    expect(ids.get(cid)).toMatchObject({ accountId: 'acc1', sessionId: 'sess-init' });

    // 模拟 acc1 额度用完后再 AgentAppend
    quota.record({ backend: 'claude', accountId: 'acc1', pool: '*' });
    const r2 = await jobs.callTool('AgentAppend', { session_id: cid, message: '请继续第二步' }, ctx(), 'tu6b', new AbortController().signal);
    expect(r2.isError).toBeUndefined();
    await vi.waitFor(() => expect(notes[1]?.status).toBe('done'));
    for (let i = 0; i < 50 && fake.runs.length < 2; i++) await new Promise((r) => setTimeout(r, 10));
    await new Promise((r) => setTimeout(r, 20));

    expect(fake.runs).toHaveLength(2);
    expect(migrateCalls).toHaveLength(1);
    expect(migrateCalls[0]!.opts).toMatchObject({ sessionId: 'sess-init', fromAccountId: 'acc1', toAccountId: 'acc2' });
    expect(fake.runs[1]!.accountId).toBe('acc2');
    expect(fake.runs[1]!.sessionId).toBe('sess-init');
    expect(fake.runs[1]!.prompt).toBe('请继续第二步');
    expect(ids.get(cid)).toMatchObject({ accountId: 'acc2', sessionId: 'sess-init' });
  });
});

describe('重启扫描恢复委派与补投通知', () => {
  async function settle(manager: Manager, sid: string) {
    await vi.waitFor(() => expect(manager['flushing'].has(sid)).toBe(false));
    await manager.assignmentJobs(sid)?.flushPersist();
  }

  async function startupDots(dir: string) {
    const stateFile = path.join(dir, 'state.json');
    fs.writeFileSync(stateFile, '{}');
    const state = stores.track(new StateStore(stateFile, { groupsFile: null }));
    await state.load();
    return new DotState(state);
  }

  it.each(['running', 'paused', 'resuming'] as const)('主动扫描 %s：有无后端会话均自动恢复一次；stopped 不续接', async stateAtRestart => {
    const dir = mkTmp('cosyee-recover-');
    const cwd = mkTmp('cosyee-cwd-');
    const rec = new DelegateRecorder(dir);
    const sid = '22222222-2222-4222-8222-222222222222';
    const runningCid = `dlg_${'a'.repeat(24)}`;
    const noSessCid = `dlg_${'b'.repeat(24)}`;
    const stoppedCid = `dlg_${'c'.repeat(24)}`;

    await rec.saveId(runningCid, {
      backend: 'claude',
      group: 'claude',
      accountId: 'acc1',
      sessionId: 'sess-running-1',
      agent: 'general-purpose',
      cwd,
      createdAt: 100,
    }, sid);
    await rec.saveId(noSessCid, {
      backend: 'claude',
      group: 'claude',
      accountId: 'acc1',
      agent: 'general-purpose',
      cwd,
      createdAt: 100,
    }, sid);
    await rec.saveJobs(sid, {
      jobs: [
        {
          conversationId: runningCid,
          taskId: `task_${'a'.repeat(32)}`,
          toolUseId: 'tu_run_1',
          description: '有会话的未完成任务',
          agent: 'general-purpose',
          background: true,
          state: stateAtRestart,
          startedAt: 100,
          prompt: '原任务1',
          cwd,
          route: { backend: 'claude', group: 'claude', model: null, effort: null },
        },
        {
          conversationId: noSessCid,
          taskId: `task_${'b'.repeat(32)}`,
          toolUseId: 'tu_run_2',
          description: '无会话的未完成任务',
          agent: 'general-purpose',
          background: true,
          state: stateAtRestart,
          startedAt: 101,
          prompt: '重发原任务2',
          cwd,
          route: { backend: 'claude', group: 'claude', model: null, effort: null },
        },
        {
          conversationId: stoppedCid,
          taskId: `task_${'c'.repeat(32)}`,
          toolUseId: 'tu_stop_1',
          description: '用户取消的任务',
          agent: 'general-purpose',
          background: true,
          state: 'stopped',
          startedAt: 102,
          endedAt: 105,
          prompt: '不要续接我',
          cwd,
        },
      ],
      pendingNotifications: [],
    });

    const fake = fakeBackend('claude', async (o) => {
      const acc = o.accountId ?? o.routeAccountId ?? 'acc1';
      return {
        stopReason: 'end_turn',
        response: `resumed:${o.sessionId ?? 'new'}`,
        sessionId: o.sessionId ?? 'sess-new-2',
        accountId: acc,
        toolCalls: 0,
      };
    });

    const host = fakeMainHost();
    const manager = new Manager({ sessionStore: testSessionStore(),
      dual: host.dual,
      dots: await startupDots(dir),
      sessions: { findCwd: async () => cwd } as any,
      delegateRecord: rec,
      delegateBackends: { claude: fake.backend },
      delegateAccounts: () => [{ backend: 'claude', id: 'acc1', label: 'acc1', group: 'claude' }],
      delegateDefaultAccounts: () => ({ claude: 'acc1' }),
      subagents: {
        get: () => ({
          ...structuredClone(DEFAULT_SUBAGENTS),
          delegate: { default: { backend: 'claude', group: 'claude', model: null, effort: null } },
        }),
        set: () => {},
      },
    });
    recoveryManagers.add(manager);
    await manager.coordinator.recovery.startRecovery();

    manager.recoverInterruptedDelegates();
    manager.recoverInterruptedDelegates();

    // 父会话未打开、没订阅；即使重复扫描也只续接每项工作一次。
    await vi.waitFor(() => expect(host.runners[0]?.sends).toHaveLength(1));
    // 首轮开始不代表另一项已落盘入箱；等两项都完成并投递后，再释放主会话。
    await vi.waitFor(() => {
      const table = manager.assignmentJobs(sid)!;
      expect(table.list().filter(j => j.state === 'done')).toHaveLength(2);
      expect(table.pendingNotifications()).toHaveLength(0);
      expect(host.runners[0]!.queueItems()).toHaveLength(1);
    });
    host.runners[0]!.finish();
    await vi.waitFor(() => expect(host.runners[0]?.sends).toHaveLength(2));
    await settle(manager, sid);
    const injected = host.runners[0]!.sends.map(item => item.text);

    // 只续接了 2 个未完成任务，stopped 任务未运行
    expect(fake.runs).toHaveLength(2);
    const withSess = fake.runs.find((r) => r.sessionId === 'sess-running-1');
    const withoutSess = fake.runs.find((r) => !r.sessionId);
    expect(withSess).toBeDefined();
    expect(withSess!.prompt).toContain('服务重启打断了执行');
    expect(withoutSess).toBeDefined();
    expect(withoutSess!.prompt).toContain('重发原任务2');

    // 任务完成后自动拉起主会话 runner 并投递两条通知，pending 清空
    expect(host.runners).toHaveLength(1);
    expect(injected).toHaveLength(2);
    expect(injected.some((t) => t.includes(runningCid))).toBe(true);
    expect(injected.some((t) => t.includes(noSessCid))).toBe(true);
    const jobs = (manager as any).delegateJobs.get(sid) as DelegateJobs;
    expect(jobs.list().find((j) => j.conversationId === runningCid)?.state).toBe('done');
    expect(jobs.list().find((j) => j.conversationId === noSessCid)?.state).toBe('done');
    expect(jobs.list().find((j) => j.conversationId === stoppedCid)?.state).toBe('stopped');
    expect(jobs.pendingNotifications()).toHaveLength(0);
  });

  it.each(['冷启动', '已加载', '恢复失败', '管家接管', '独立保护', '已签收', '缺正文', '续跑并补投'] as const)('%s：只补投普通会话未签收的结果，正文可读', async mode => {
    const dir = mkTmp();
    const rec = new DelegateRecorder(dir);
    const sid = '33333333-3333-4333-8333-333333333333';
    const n: DelegateNotification = {
      conversationId: `dlg_${'a'.repeat(24)}`, taskId: `task_${'b'.repeat(32)}`, toolUseId: 'tool',
      status: 'done', resultId: `res_${'c'.repeat(32)}`, description: '委派', result: '结果摘要',
    };
    const failed = mode === '恢复失败';
    const controlled = mode === '管家接管';
    const protectedByHub = mode === '独立保护';
    const acknowledged = mode === '已签收';
    const mixed = mode === '续跑并补投';
    const missing = mode === '缺正文';
    const running = mixed || protectedByHub || controlled;
    const taskId = running ? `task_${'d'.repeat(32)}` : n.taskId;
    if (running) await rec.saveId(n.conversationId, {
      backend: 'claude', group: 'claude', accountId: 'acc1', sessionId: 'resume-me',
      agent: 'general-purpose', cwd: dir, createdAt: 1,
    }, sid);
    // 缺少后端会话和原任务时，恢复上下文完成后才会生成中断通知。
    await rec.saveJobs(sid, {
      ...(controlled && { controlled: true }),
      jobs: [{ conversationId: n.conversationId, taskId, toolUseId: running ? 'new-tool' : n.toolUseId, description: n.description,
        agent: 'general-purpose', background: true, startedAt: 1, state: failed || running ? 'running' : 'done', cwd: dir,
        ...(running && { prompt: '继续任务', route: { backend: 'claude', group: 'claude', model: null, effort: null } }) }],
      pendingNotifications: failed || acknowledged ? [] : [n],
      ...(acknowledged && { unreadNotifications: [n] }),
    }, { results: failed || missing ? [] : [{ id: n.resultId, conversationId: n.conversationId, text: '结果全文' }] });
    const host = fakeMainHost();
    let complete!: () => void;
    const gate = new Promise<void>(resolve => { complete = resolve; });
    const fake = fakeBackend('claude', async () => {
      if (!mixed) throw new Error('不应重跑');
      await gate;
      return { stopReason: 'end_turn', response: '续跑结果', sessionId: 'resume-me', accountId: 'acc1', toolCalls: 0 };
    });
    const dots = await startupDots(dir);
    const open = (record: DelegateRecorder, main: ReturnType<typeof fakeMainHost>) => new Manager({
      sessionStore: testSessionStore(), dual: main.dual, delegateRecord: record, dots,
      isHubProtected: id => protectedByHub && id === sid,
      delegateAccounts: () => [{ backend: 'claude', id: 'acc1', label: 'acc1', group: 'claude' }],
      delegateDefaultAccounts: () => ({ claude: 'acc1' }),
      sessions: { findCwd: async () => dir } as any, delegateBackends: { claude: fake.backend },
    });
    const manager = open(rec, host);
    await manager.coordinator.recovery.startRecovery();
    if (mode === '已加载') manager['jobsFor'](sid);
    manager.recoverInterruptedDelegates();
    manager.recoverInterruptedDelegates();
    if (controlled || protectedByHub) {
      expect(manager.assignmentJobs(sid)).toBeUndefined();
      expect(host.runners).toHaveLength(0);
      expect(rec.readJobs(sid)).toMatchObject({ jobs: [{ state: 'running', taskId }], pendingNotifications: [n] });
    } else if (acknowledged) {
      expect(manager.assignmentJobs(sid)).toBeUndefined();
      expect(host.runners).toHaveLength(0);
      const jobs = manager['jobsFor'](sid);
      expect(jobs.unreadResultIds(sid)).toEqual([n.resultId]);
      const result = await jobs.callTool('AgentResult', { result_id: n.resultId }, {
        cwd: dir, backend: fake.backend, agents: { cwd: dir, configDir: dir, disabled: [] },
      }, 'read', new AbortController().signal);
      expect(JSON.parse(textOf(result))).toMatchObject({ eof: true, body: '结果全文' });
      jobs.ackNotification({ ...n });
      expect(jobs.unreadResultIds(sid)).toEqual([]);
      await jobs.flushPersist();
      await manager.shutdown();
      await rec.close();
      const reopened = new DelegateRecorder(dir);
      const nextHost = fakeMainHost();
      const next = open(reopened, nextHost);
      await next.coordinator.recovery.startRecovery();
      next.recoverInterruptedDelegates();
      expect(next.assignmentJobs(sid)).toBeUndefined();
      expect(nextHost.runners).toHaveLength(0);
      expect(reopened.readJobs(sid)!.pendingNotifications).toEqual([]);
      expect(next['jobsFor'](sid).unreadResultIds(sid)).toEqual([]);
      expect(await reopened.ports(sid).results.readResult(n.resultId!)).toBe('结果全文');
      await next.shutdown();
    } else if (missing) {
      await settle(manager, sid);
      expect(manager.assignmentJobs(sid)!.pendingNotifications()).toEqual([{ n, fromRestart: true }]);
      expect(rec.readJobs(sid)!.pendingNotifications).toEqual([n]);
      expect(host.runners).toHaveLength(0);
    } else {
      await vi.waitFor(() => expect(host.runners[0]?.sends).toHaveLength(1));
      await settle(manager, sid);
      const snapshot = rec.readJobs(sid)!;
      expect(snapshot.pendingNotifications).toEqual([]);
      const [delivered] = snapshot.unreadNotifications!;
      expect(delivered).toMatchObject({ taskId: n.taskId, status: failed ? 'error' : 'done' });
      expect(host.runners[0]!.sends[0]!.text).toContain(delivered!.resultId);
      if (!failed) expect(delivered!.resultId).toBe(n.resultId);
      expect(await rec.ports(sid).results.readResult(delivered!.resultId)).toEqual(failed ? expect.stringContaining(n.taskId) : '结果全文');
      if (mixed) {
        await vi.waitFor(() => expect(fake.runs).toHaveLength(1));
        expect(fake.runs[0]!.sessionId).toBe('resume-me');
        manager.recoverInterruptedDelegates();
        complete();
        host.runners[0]!.finish();
        await vi.waitFor(() => expect(host.runners[0]!.sends).toHaveLength(2));
        await settle(manager, sid);
        const saved = rec.readJobs(sid)!;
        expect(saved.pendingNotifications).toEqual([]);
        expect(saved.unreadNotifications?.map(item => item.taskId)).toEqual([n.taskId, taskId]);
        const id = saved.unreadNotifications![1]!.resultId!;
        expect(id).not.toBe(n.resultId);
        expect(host.runners[0]!.sends[1]!.text).toContain(id);
        expect(await rec.ports(sid).results.readResult(id)).toContain('续跑结果');
        expect(host.runners).toHaveLength(1);
      }
    }
    if (!acknowledged) await manager.shutdown();
    expect(fake.runs).toHaveLength(mixed ? 1 : 0);
  });
});

it.each(SETUP_NEEDS)('缺配置 %s：不按文案重试，账号和登录问题可以换号', setup => {
  const { kind } = classifyFailure({ backend: 'codex', message: '虚拟机启动失败：fetch failed，连接超时', setup });
  expect(kind).toBe(setup === 'account' || setup === 'login' ? 'auth' : 'fatal');
});
