import type { DelegateNotification } from '@cosyee/shared';
// 委派回退：新委派还没开始（没有模型输出 / 工具调用）就失败时换默认重跑一次；已经开始了就放弃。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_SUBAGENTS, DELEGATE_ROUTE_SUBTYPE, delegateRouteOf, type DelegateModelList, type SubagentAvailability, type SubagentConfig } from '@cosyee/shared';
import type { Json } from './engine/shared/jsonLines.js';
import { BackendError, type BackendResult, type BackendRunOptions, type DelegateBackend } from './delegate/backend.js';
import { DelegateJobs } from './delegate/jobs.js';
import type { DelegateCtx, DelegateRouteChoice } from './delegate/jobTypes.js';
import { DELEGATE_WARN_SUBTYPE } from './delegate/mcp.js';
import { type DelegateIdRecord, DelegateRecorder } from './delegate/recordFixture.js';
import { QuotaMemory } from './delegate/quota.js';
import { fallbackRoute } from './delegate/routes.js';

const temps: string[] = [];
function mkTmp(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-fallback-'));
  temps.push(dir);
  return dir;
}
afterEach(async () => {
  await DelegateRecorder.closeAll();
  while (temps.length) fs.rmSync(temps.pop()!, { recursive: true, force: true });
});

const noGit = async () => {
  throw new Error('no git');
};

type Script = (o: BackendRunOptions, n: number) => Promise<BackendResult>;

/** 按脚本运行的假后端：script(o, 第几次调用) */
function fake(id: 'claude' | 'agy', script: Script, avail: Record<string, SubagentAvailability> = {}) {
  const runs: BackendRunOptions[] = [];
  const backend: DelegateBackend = {
    id,
    label: id,
    available: () => true,
    accountAvailability: (acc) => avail[acc] ?? { ok: true },
    models: async () => ({ models: [], current: null, at: 0 }),
    run: async (o) => {
      runs.push(o);
      return script(o, runs.length);
    },
  };
  return { backend, runs };
}

const ok = (id: string): Script => async (o) => {
  const acc = o.accountId ?? o.routeAccountId ?? 'default';
  const sid = `${id}-${acc}-sid`;
  o.onSession?.(sid, acc);
  o.onUpdate?.({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `${id} 的回答` } });
  return { stopReason: 'end_turn', response: `${id}:${acc}`, sessionId: sid, accountId: acc, toolCalls: 0 };
};

/** 额度用完：流出一句额度提示后报 replyIsError 的错 */
const quota = (id: string): Script => async (o) => {
  const acc = o.routeAccountId ?? 'default';
  o.onSession?.(`${id}-${acc}-bad`, acc);
  o.onUpdate?.({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '⚠ Individual quota reached.' } });
  throw new BackendError('额度已用完', `${id}-${acc}-bad`, acc, { replyIsError: true });
};

function setup(
  route: (name: string) => DelegateRouteChoice | null,
  fb: (name: string, opts?: { onDefault?: boolean }) => DelegateRouteChoice | null,
  main: DelegateBackend,
) {
  const cwd = mkTmp();
  const events: Json[] = [];
  const ids = new Map<string, DelegateIdRecord>();
  const quota = new QuotaMemory();
  const notes: DelegateNotification[] = [];
  const jobs = new DelegateJobs({
    onFinish: n => notes.push(n),
    git: noGit,
    quota,
    retryDelaysMs: [0, 0, 0],
    onEvents: (evs) => events.push(...evs),
    ids: {
      saveId: async (id, rec) => {
        ids.set(id, { ...rec });
      },
      readId: async (id) => ids.get(id) ?? null,
    },
  });
  const ctx = (): DelegateCtx => ({
    cwd,
    backend: main,
    agents: { configDir: path.join(cwd, 'cfg'), cwd, disabled: [] },
    route,
    fallbackRoute: fb,
  });
  const call = (agent: string, tu: string, signal = new AbortController().signal) =>
    jobs.callTool('AgentStart', { description: 'd', prompt: 'p', type: agent }, ctx(), tu, signal);
  const routeEvents = (tu: string) => events.filter((e) => e.subtype === DELEGATE_ROUTE_SUBTYPE && e.tool_use_id === tu);
  return { jobs, ctx, notes, call, events, ids, routeEvents, quota };
}

const textOf = (r: Json): string => r.content[0].text as string;
const cidOf = (r: Json): string => JSON.parse(textOf(r)).session_id;

describe('委派回退', () => {
  it('类型自己的路线额度用完（回答就是报错本身）→ 改走显式备选重跑，结果和路线事件都注明回退', async () => {
    const agy = fake('agy', quota('agy'));
    const claude = fake('claude', ok('claude'));
    const { notes, call, ids, routeEvents } = setup(
      () => ({ backend: agy.backend, accountId: 'accA', defaults: { model: null, effort: null, agents: { Explore: { model: 'gemini-x', effort: null } } } }),
      () => ({ backend: claude.backend, accountId: 'accB', group: 'claude', fallbackKind: 'chain', defaults: { model: 'opus', effort: null } }),
      claude.backend,
    );
    const r = await call('Explore', 'tu1');
    expect(r.isError).toBeUndefined();
    await vi.waitFor(() => expect(notes[0]?.status).toBe('done'));
    expect(agy.runs).toHaveLength(1);
    expect(claude.runs).toHaveLength(1);
    expect(claude.runs[0]!.sessionId).toBeUndefined();
    expect(claude.runs[0]!.routeAccountId).toBe('accB');
    expect(claude.runs[0]!.defaults?.model).toBe('opus');
    expect(notes[0]!.result).toContain('claude:accB');
    expect(notes[0]!.result).toContain('fallback: agy/accA/gemini-x 没能开始（额度已用完），已改用备选账号类型 Claude claude/accB/opus 重新运行');
    // 续接用回退后的会话
    expect(ids.get(cidOf(r))).toMatchObject({ backend: 'claude', accountId: 'accB', sessionId: 'claude-accB-sid' });
    const last = delegateRouteOf(routeEvents('tu1').at(-1));
    expect(last).toMatchObject({
      backend: 'claude',
      accountId: 'accB',
      fallback: { reason: '额度已用完', to: 'chain', from: { backend: 'agy', accountId: 'accA', model: 'gemini-x' } },
    });
  });

  it('默认路线指定模型失败 → 禁止同账号改用账号默认模型', async () => {
    const agy = fake('agy', async (o, n) => {
      if (n === 1) throw new BackendError('model_not_found', undefined, o.routeAccountId);
      return ok('agy')(o, n);
    });
    const { notes, call } = setup(
      () => ({ backend: agy.backend, accountId: 'acc', defaults: { model: 'bad-model', effort: 'high' } }),
      () => ({ backend: agy.backend, accountId: 'acc', defaults: { model: null, effort: 'high' }, accountDefault: true }),
      agy.backend,
    );
    const r = await call('general-purpose', 'tu2');
    expect(r.isError).toBeUndefined();
    await vi.waitFor(() => expect(notes[0]?.status).toBe('error'));
    expect(agy.runs).toHaveLength(1);
    expect(agy.runs[0]!.defaults).toEqual({ model: 'bad-model', effort: 'high' });
    expect(notes[0]!.result).toContain('model_not_found');
  });

  it('Claude 后端指定模型失败不改用账号或主会话模型', async () => {
    const claude = fake('claude', async (o, n) => {
      if (n === 1) throw new Error('无法启动');
      return ok('claude')(o, n);
    });
    const { notes, call } = setup(
      () => ({ backend: claude.backend, accountId: 'c', defaults: { model: 'opus', effort: null, parentModel: 'sonnet' } }),
      () => ({ backend: claude.backend, accountId: 'c', defaults: { model: null, effort: null, parentModel: 'sonnet' }, accountDefault: true }),
      claude.backend,
    );
    const r = await call('general-purpose', 'tu3');
    expect(r.isError).toBeUndefined();
    await vi.waitFor(() => expect(notes[0]?.status).toBe('error'));
    expect(claude.runs).toHaveLength(1);
    expect(notes[0]!.result).toContain('无法启动');
  });

  it('已经调过工具后失败 → 不回退，直接报错', async () => {
    const agy = fake('agy', async (o) => {
      o.onUpdate?.({ sessionUpdate: 'tool_call', toolCallId: 't1', kind: 'read', status: 'pending' });
      throw new BackendError('网络断了', undefined, o.routeAccountId);
    });
    const claude = fake('claude', ok('claude'));
    const { notes, call } = setup(
      () => ({ backend: agy.backend, accountId: 'accA', defaults: { model: 'x', effort: null } }),
      () => ({ backend: claude.backend, accountId: 'accB', defaults: { model: null, effort: null } }),
      claude.backend,
    );
    const r = await call('Explore', 'tu4');
    expect(r.isError).toBeUndefined();
    await vi.waitFor(() => expect(notes[0]?.status).toBe('error'));
    expect(notes[0]!.result).toContain('网络断了');
    expect(claude.runs).toHaveLength(0);
  });

  it('已经有思考或正常回答文字后失败 → 不回退', async () => {
    for (const update of [
      { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '想一想' } },
      { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '我先看看目录' } },
    ]) {
      const agy = fake('agy', async (o) => {
        o.onUpdate?.(update);
        throw new BackendError('中途出错', undefined, o.routeAccountId);
      });
      const claude = fake('claude', ok('claude'));
      const { notes, call } = setup(
        () => ({ backend: agy.backend, accountId: 'accA', defaults: { model: 'x', effort: null } }),
        () => ({ backend: claude.backend, accountId: 'accB', defaults: { model: null, effort: null } }),
        claude.backend,
      );
      const r = await call('Explore', 'tu5');
      expect(r.isError).toBeUndefined();
      await vi.waitFor(() => expect(notes[0]?.status).toBe('error'));
      expect(claude.runs).toHaveLength(0);
    }
  });

  it('只有用量事件不算开始 → 仍回退', async () => {
    const agy = fake('agy', async (o) => {
      o.onUsage?.({ at: 0, input: 10, output: 0, cacheRead: 0, cacheWrite: 0 } as never, null);
      throw new BackendError('额度已用完', undefined, o.routeAccountId);
    });
    const claude = fake('claude', ok('claude'));
    const { notes, call } = setup(
      () => ({ backend: agy.backend, accountId: 'accA', defaults: { model: 'x', effort: null } }),
      () => ({ backend: claude.backend, accountId: 'accB', fallbackKind: 'chain', defaults: { model: null, effort: null } }),
      claude.backend,
    );
    const r = await call('Explore', 'tu6');
    expect(r.isError).toBeUndefined();
    await vi.waitFor(() => expect(notes[0]?.status).toBe('done'));
    expect(claude.runs).toHaveLength(1);
  });

  it('回退目标和失败的是同一后端同一账号同一模型 → 不回退', async () => {
    const agy = fake('agy', async (o) => {
      throw new BackendError('账号未登录', undefined, o.routeAccountId);
    });
    const { notes, call } = setup(
      () => ({ backend: agy.backend, accountId: 'acc', defaults: { model: null, effort: null } }),
      () => ({ backend: agy.backend, accountId: 'acc', defaults: { model: null, effort: null }, accountDefault: true }),
      agy.backend,
    );
    const r = await call('general-purpose', 'tu7');
    expect(r.isError).toBeUndefined();
    await vi.waitFor(() => expect(notes[0]?.status).toBe('error'));
    expect(agy.runs).toHaveLength(1);
    expect(notes[0]!.result).not.toContain('回退');
  });

  it('回退后再失败 → 报错，同时写明两次的原因；只回退一次', async () => {
    const agy = fake('agy', quota('agy'));
    const claude = fake('claude', async () => {
      throw new Error('Claude 账号未登录');
    });
    const { notes, call } = setup(
      () => ({ backend: agy.backend, accountId: 'accA', defaults: { model: 'x', effort: null } }),
      () => ({ backend: claude.backend, accountId: 'accB', fallbackKind: 'chain', defaults: { model: null, effort: null } }),
      claude.backend,
    );
    const r = await call('Explore', 'tu8');
    expect(r.isError).toBeUndefined();
    await vi.waitFor(() => expect(notes[0]?.status).toBe('error'));
    expect(agy.runs).toHaveLength(1);
    expect(claude.runs).toHaveLength(1);
    expect(notes[0]!.result).toContain('Claude 账号未登录（这是回退后的重跑；原来的 agy/accA/x 没能开始：额度已用完）');
  });

  it('续接已有会话时失败 → 不回退', async () => {
    const agy = fake('agy', async (o, n) => {
      if (n === 1) return ok('agy')(o, n);
      throw new BackendError('额度已用完', o.sessionId, o.accountId, { replyIsError: true });
    });
    const claude = fake('claude', ok('claude'));
    const { notes, call, jobs, ctx } = setup(
      () => ({ backend: agy.backend, accountId: 'accA', defaults: { model: 'x', effort: null } }),
      () => ({ backend: claude.backend, accountId: 'accB', defaults: { model: null, effort: null } }),
      agy.backend,
    );
    const r1 = await call('Explore', 'tu9');
    expect(r1.isError).toBeUndefined();
    await vi.waitFor(() => expect(notes[0]?.status).toBe('done'));
    const r2 = await jobs.callTool('AgentAppend', { session_id: cidOf(r1), message: 'again' }, ctx(), 'tu9b', new AbortController().signal);
    expect(r2.isError).toBeUndefined();
    await vi.waitFor(() => expect(notes[1]?.status).toBe('error'));
    for (let i = 0; i < 50 && agy.runs.length < 2; i++) await new Promise((r) => setTimeout(r, 10));
    await new Promise((r) => setTimeout(r, 30));
    expect(agy.runs).toHaveLength(2);
    expect(agy.runs[1]!.sessionId).toBe('agy-accA-sid');
    expect(claude.runs).toHaveLength(0);
  });

  it('续接重试用尽后才回退 → 按新会话用回退路线的模型；之后续聊也沿用回退路线', async () => {
    const agy = fake('agy', async (o) => {
      o.onSession?.('agy-accA-sid', 'accA');
      throw new BackendError('ECONNRESET', 'agy-accA-sid', 'accA');
    });
    const claude = fake('claude', ok('claude'));
    const { notes, call, jobs, ctx } = setup(
      () => ({
        backend: agy.backend, accountId: 'accA', defaults: { model: 'gemini-x', effort: null },
        route: { backend: 'agy', group: 'agy', model: 'gemini-x', effort: null },
      }),
      () => ({
        backend: claude.backend, accountId: 'accB', fallbackKind: 'chain', defaults: { model: 'opus', effort: 'high' },
        route: { backend: 'claude', group: 'claude', model: 'opus', effort: 'high' },
      }),
      agy.backend,
    );
    const r1 = await call('Explore', 'tu-late');
    expect(r1.isError).toBeUndefined();
    await vi.waitFor(() => expect(notes[0]?.status).toBe('done'));
    expect(agy.runs.map((o) => o.sessionId)).toEqual([undefined, 'agy-accA-sid', 'agy-accA-sid', 'agy-accA-sid']);
    expect(claude.runs).toHaveLength(1);
    expect(claude.runs[0]!.sessionId).toBeUndefined();
    expect(claude.runs[0]!.defaults).toMatchObject({ model: 'opus', effort: 'high' });

    const r2 = await jobs.callTool('AgentAppend', { session_id: cidOf(r1), message: 'again' }, { ...ctx(), backendFor: () => claude.backend }, 'tu-late-2', new AbortController().signal);
    expect(r2.isError).toBeUndefined();
    await vi.waitFor(() => expect(notes[1]?.status).toBe('done'));
    await expect.poll(() => claude.runs.length).toBe(2);
    expect(claude.runs[1]!.sessionId).toBe('claude-accB-sid');
    expect(claude.runs[1]!.resume).toEqual({ model: 'opus', effort: 'high' });
  });

  it('用户取消 → 不回退', async () => {
    const agy = fake('agy', (o) =>
      new Promise((_, reject) => {
        o.signal?.addEventListener('abort', () => reject(new Error('已取消')), { once: true });
      }),
    );
    const claude = fake('claude', ok('claude'));
    const { jobs, ctx, call } = setup(
      () => ({ backend: agy.backend, accountId: 'accA', defaults: { model: 'x', effort: null } }),
      () => ({ backend: claude.backend, accountId: 'accB', defaults: { model: null, effort: null } }),
      claude.backend,
    );
    const started = await call('Explore', 'tu10');
    const { session_id, task_id } = JSON.parse(textOf(started));
    await vi.waitFor(() => expect(agy.runs).toHaveLength(1));
    const cancel = await jobs.callTool('AgentCancel', { session_id, task_id }, ctx(), 'tu10-stop', new AbortController().signal);
    expect(JSON.parse(textOf(cancel))).toMatchObject({ status: 'cancel_requested', rollback: false });
    expect(agy.runs[0]!.signal.aborted).toBe(true);
    expect(jobs.list()[0]?.state).toBe('stopped');
    expect(claude.runs).toHaveLength(0);
  });

  it('不传 fallbackRoute → 和以前一样直接报错', async () => {
    const agy = fake('agy', quota('agy'));
    const { notes, call } = setup(
      () => ({ backend: agy.backend, accountId: 'accA', defaults: { model: 'x', effort: null } }),
      () => null,
      agy.backend,
    );
    const r = await call('Explore', 'tu11');
    expect(r.isError).toBeUndefined();
    await vi.waitFor(() => expect(notes[0]?.status).toBe('error'));
    expect(notes[0]!.result).toContain('额度已用完');
  });
});

describe('routes.ts fallbackRoute', () => {
  const agy = fake('agy', ok('agy'), { gone: { ok: false, reason: '账号已移除' } }).backend;
  const claude = fake('claude', ok('claude'), { off: { ok: false, reason: '未登录' } }).backend;
  const deps = {
    backendFor: (id: string) => (id === 'agy' ? agy : id === 'claude' ? claude : null),
    accountsForGroup: (g: string) => (g === 'agy' ? ['a'] : g === 'claude' ? ['b'] : []),
  };
  const cfg = (def: SubagentConfig['delegate']['default'], agents: SubagentConfig['delegate']['agents'] = {}): SubagentConfig => ({
    ...structuredClone(DEFAULT_SUBAGENTS),
    delegate: { default: def, agents },
  });

  it('指定模型的类型路线与默认路线均不隐式回退', () => {
    const c = cfg({ backend: 'claude', group: 'claude', model: 'opus', effort: 'high' }, { Explore: { backend: 'agy', group: 'agy', model: 'g', effort: null } });
    expect(fallbackRoute(c, 'Explore', deps)).toBeNull();
    expect(fallbackRoute(c, 'Plan', deps)).toBeNull();
  });

  it('自己的路线可用但默认路线不可用 → null；都不可用 → null', () => {
    const offDeps = { ...deps, accountsForGroup: (g: string) => (g === 'agy' ? ['a'] : ['off']) };
    const c = cfg({ backend: 'claude', group: 'claude', model: null, effort: null }, { Explore: { backend: 'agy', group: 'agy', model: 'g', effort: null } });
    expect(fallbackRoute(c, 'Explore', offDeps)).toBeNull();
    expect(fallbackRoute(c, 'Plan', offDeps)).toBeNull();
  });

  it('指定模型的路线没有可用账号也不改用默认模型', () => {
    const goneDeps = { ...deps, accountsForGroup: (g: string) => (g === 'agy' ? ['gone'] : ['b']) };
    const c = cfg({ backend: 'claude', group: 'claude', model: 'opus', effort: null }, { Explore: { backend: 'agy', group: 'agy', model: 'g', effort: null } });
    expect(fallbackRoute(c, 'Explore', goneDeps)).toBeNull();
  });
});

describe('委派任务与额度记忆', () => {
  it('明确的额度报错 → 记进额度记忆（agy 按所用模型归池）；之后正常跑完 → 清掉', async () => {
    const agy = fake('agy', async (o) => {
      throw new BackendError('Antigravity 账号 accA 的 Claude 等第三方模型额度已用完，约 2h 后重置：请改用 Gemini 模型', undefined, o.routeAccountId, { replyIsError: true });
    });
    const claude = fake('claude', ok('claude'));
    const { notes, call, quota } = setup(
      () => ({ backend: agy.backend, accountId: 'accA', defaults: { model: 'claude-sonnet-4-5', effort: null } }),
      () => ({ backend: claude.backend, accountId: 'accB', defaults: { model: null, effort: null } }),
      claude.backend,
    );
    const r = await call('Explore', 'tq1');
    expect(r.isError).toBeUndefined();
    await vi.waitFor(() => expect(notes[0]?.status).toBe('error'));
    expect(claude.runs).toHaveLength(0);
    expect(quota.list()).toMatchObject([{ backend: 'agy', accountId: 'accA', pool: 'third-party', source: 'error' }]);
    expect(quota.check({ backend: 'agy', accountId: 'accA', model: 'claude-opus-4-5' })?.reason).toMatch(/^Claude 等第三方模型额度已用完，约 (2h|1h59m) 后重置$/);
    expect(quota.check({ backend: 'agy', accountId: 'accA', model: 'gemini-3-pro' })).toBeNull();

    // 同池后来跑成功 → 记录作废
    const agy2 = fake('agy', ok('agy'));
    const s2 = setup(() => ({ backend: agy2.backend, accountId: 'accA', defaults: { model: 'claude-opus-4-5', effort: null } }), () => null, agy2.backend);
    s2.quota.record({ backend: 'agy', accountId: 'accA', pool: 'third-party' });
    const retry = await s2.call('Explore', 'tq2');
    expect(retry.isError).toBeUndefined();
    await vi.waitFor(() => expect(s2.notes[0]?.status).toBe('done'));
    expect(s2.quota.list()).toEqual([]);
  });

  it('认不出是额度的报错不记', async () => {
    const agy = fake('agy', async (o) => {
      throw new BackendError('账号未登录', undefined, o.routeAccountId);
    });
    const { notes, call, quota } = setup(() => ({ backend: agy.backend, accountId: 'accA', defaults: { model: 'x', effort: null } }), () => null, agy.backend);
    const r = await call('Explore', 'tq3');
    expect(r.isError).toBeUndefined();
    await vi.waitFor(() => expect(notes[0]?.status).toBe('error'));
    expect(quota.list()).toEqual([]);
  });

  it('异常结束（非 end_turn）且回答是额度提示 → 也记', async () => {
    const codexLike = fake('claude', async (o) => {
      const acc = o.routeAccountId ?? 'default';
      o.onSession?.('s', acc);
      return { stopReason: 'refusal', response: "You've hit your 5-hour limit · resets 4:40am (UTC)", sessionId: 's', accountId: acc, toolCalls: 0 };
    });
    const { notes, call, quota } = setup(() => ({ backend: codexLike.backend, accountId: 'sub', defaults: { model: 'opus', effort: null } }), () => null, codexLike.backend);
    const r = await call('general-purpose', 'tq4');
    expect(r.isError).toBeUndefined();
    await vi.waitFor(() => expect(notes[0]?.status).toBe('error'));
    expect(quota.list()).toMatchObject([{ backend: 'claude', accountId: 'sub', pool: '*' }]);
  });

  it('路线一开始就因额度跳过了自己的路线 → 路线事件带 skipped 回退、结果注明；失败时按「跑的是默认路线」要回退', async () => {
    const claude = fake('claude', ok('claude'));
    const { notes, call, routeEvents } = setup(
      () => ({
        backend: claude.backend,
        accountId: 'accB',
        defaults: { model: 'opus', effort: null },
        skipped: { reason: '额度已用完，约 4h32m 后重置', from: { backend: 'agy', accountId: 'accA', model: 'gemini-x' } },
      }),
      () => null,
      claude.backend,
    );
    const r = await call('Explore', 'tq5');
    expect(r.isError).toBeUndefined();
    await vi.waitFor(() => expect(notes[0]?.status).toBe('done'));
    expect(claude.runs).toHaveLength(1);
    expect(notes[0]!.result).toContain('fallback: agy/accA/gemini-x 暂不可用（额度已用完，约 4h32m 后重置），已改用默认路线 claude/accB/opus');
    expect(delegateRouteOf(routeEvents('tq5').at(-1))).toMatchObject({
      backend: 'claude',
      accountId: 'accB',
      fallback: { reason: '额度已用完，约 4h32m 后重置', to: 'default', skipped: true, from: { backend: 'agy', accountId: 'accA', model: 'gemini-x' } },
    });

    // 告诉 fallbackRoute 这次跑的是默认路线，但拒绝其隐式账号默认模型。
    const seen: Array<{ onDefault?: boolean } | undefined> = [];
    const bad = fake('claude', async (o, n) => {
      if (n === 1) throw new Error('无法启动');
      return ok('claude')(o, n);
    });
    const s2 = setup(
      () => ({
        backend: bad.backend,
        accountId: 'accB',
        defaults: { model: 'opus', effort: null },
        skipped: { reason: '额度已用完', from: { backend: 'agy', accountId: 'accA', model: null } },
      }),
      (_name, opts) => {
        seen.push(opts);
        return { backend: bad.backend, accountId: 'accB', defaults: { model: null, effort: null }, accountDefault: true };
      },
      bad.backend,
    );
    const r2 = await s2.call('Explore', 'tq6');
    expect(r2.isError).toBeUndefined();
    await vi.waitFor(() => expect(s2.notes[0]?.status).toBe('error'));
    expect(bad.runs).toHaveLength(1);
    expect(seen).toEqual([{ onDefault: true }]);
    expect(s2.notes[0]!.result).toContain('无法启动');
  });
});

describe('委派续接恢复路线与换号模型过滤', () => {
  function modelList(values: string[]): DelegateModelList {
    return {
      models: values.map((v) => ({ value: v, displayName: v, efforts: ['medium'] })),
      current: values[0] ? { model: values[0], effort: null } : null,
      at: 100,
    };
  }

  it('续接时后端收到 opts.resume（模型与强度来自 persistedRoute），路线事件也带模型和强度', async () => {
    const agy = fake('agy', ok('agy'));
    const { notes, call, jobs, ctx, routeEvents } = setup(
      () => ({
        backend: agy.backend,
        group: 'agy',
        accountId: 'accA',
        defaults: { model: 'gemini-4-neon', effort: 'medium' },
        route: { backend: 'agy', group: 'agy', model: 'gemini-4-neon', effort: 'medium' },
      }),
      () => null,
      agy.backend,
    );
    const r1 = await call('Explore', 'tr1');
    expect(r1.isError).toBeUndefined();
    await vi.waitFor(() => expect(notes[0]?.status).toBe('done'));
    expect(agy.runs[0]!.resume).toBeUndefined();

    const r2 = await jobs.callTool(
      'AgentAppend',
      { session_id: cidOf(r1), message: '继续' },
      ctx(),
      'tr1b',
      new AbortController().signal,
    );
    expect(r2.isError).toBeUndefined();
    await vi.waitFor(() => expect(notes[1]?.status).toBe('done'));
    for (let i = 0; i < 50 && agy.runs.length < 2; i++) await new Promise((r) => setTimeout(r, 10));
    expect(agy.runs).toHaveLength(2);
    expect(agy.runs[1]!.sessionId).toBe('agy-accA-sid');
    expect(agy.runs[1]!.resume).toEqual({ model: 'gemini-4-neon', effort: 'medium' });

    const lastRoute = delegateRouteOf(routeEvents('tr1').at(-1));
    expect(lastRoute).toMatchObject({
      backend: 'agy',
      accountId: 'accA',
      model: 'gemini-4-neon',
      effort: 'medium',
    });
  });

  it('续接前换号时跳过不支持路线模型的账号，换到支持的账号', async () => {
    const avail: Record<string, SubagentAvailability> = {
      accA: { ok: true },
      accNoModel: { ok: true },
      accGood: { ok: true },
    };
    const agy = fake('agy', ok('agy'), avail);
    const modelsByAcc: Record<string, DelegateModelList> = {
      accA: modelList(['gemini-4-neon']),
      accNoModel: modelList(['other-model']),
      accGood: modelList(['gemini-4-neon']),
    };
    const routeDeps = {
      backendFor: (id: string) => (id === 'agy' ? agy.backend : null),
      accountsForGroup: (g: string) => (g === 'agy' ? ['accA', 'accNoModel', 'accGood'] : []),
      cachedModels: (_backend: string, accId: string) => modelsByAcc[accId] ?? null,
    };
    const { notes, jobs, ctx } = setup(
      () => ({
        backend: agy.backend,
        group: 'agy',
        accountId: 'accA',
        defaults: { model: 'gemini-4-neon', effort: 'medium' },
        route: { backend: 'agy', group: 'agy', model: 'gemini-4-neon', effort: 'medium' },
      }),
      () => null,
      agy.backend,
    );
    const ctxWithDeps = (): DelegateCtx => ({ ...ctx(), backendFor: routeDeps.backendFor, routeDeps });
    const r1 = await jobs.callTool(
      'AgentStart',
      { description: 'd', prompt: 'p', type: 'Explore' },
      ctxWithDeps(),
      'tr2',
      new AbortController().signal,
    );
    expect(r1.isError).toBeUndefined();
    await vi.waitFor(() => expect(notes[0]?.status).toBe('done'));
    expect(agy.runs[0]!.routeAccountId).toBe('accA');

    // accA 失效后触发续接前换号：accNoModel 不支持 gemini-4-neon 应被跳过，换到 accGood
    avail.accA = { ok: false, reason: '未登录' };
    const r2 = await jobs.callTool(
      'AgentAppend',
      { session_id: cidOf(r1), message: '继续' },
      ctxWithDeps(),
      'tr2b',
      new AbortController().signal,
    );
    expect(r2.isError).toBeUndefined();
    await vi.waitFor(() => expect(notes[1]?.status).toBe('done'));
    for (let i = 0; i < 50 && agy.runs.length < 2; i++) await new Promise((r) => setTimeout(r, 10));
    expect(agy.runs).toHaveLength(2);
    expect(agy.runs[1]!.routeAccountId ?? agy.runs[1]!.accountId).toBe('accGood');
  });

  it('失败换号时跳过不支持路线模型的账号；全部不支持时不静默换号', async () => {
    const agy = fake('agy', async (o) => {
      const acc = o.routeAccountId ?? o.accountId ?? 'default';
      if (acc === 'accA') {
        throw new BackendError('额度已用完', undefined, acc, { replyIsError: true });
      }
      return ok('agy')(o, 1);
    });
    const modelsByAcc: Record<string, DelegateModelList> = {
      accA: modelList(['gemini-4-neon']),
      accNoModel: modelList(['other-model']),
    };
    const routeDeps = {
      backendFor: (id: string) => (id === 'agy' ? agy.backend : null),
      accountsForGroup: (g: string) => (g === 'agy' ? ['accA', 'accNoModel'] : []),
      cachedModels: (_backend: string, accId: string) => modelsByAcc[accId] ?? null,
    };
    const { notes, jobs, ctx } = setup(
      () => ({
        backend: agy.backend,
        group: 'agy',
        accountId: 'accA',
        defaults: { model: 'gemini-4-neon', effort: 'medium' },
        route: { backend: 'agy', group: 'agy', model: 'gemini-4-neon', effort: 'medium' },
      }),
      () => null,
      agy.backend,
    );
    const r = await jobs.callTool(
      'AgentStart',
      { description: 'd', prompt: 'p', type: 'Explore' },
      { ...ctx(), backendFor: routeDeps.backendFor, routeDeps },
      'tr3',
      new AbortController().signal,
    );
    expect(r.isError).toBeUndefined();
    await vi.waitFor(() => expect(notes[0]?.status).toBe('error'));
    // 不能静默切到不支持 gemini-4-neon 的 accNoModel
    expect(agy.runs.map((run) => run.routeAccountId ?? run.accountId)).toEqual(['accA']);
  });

  it('persistedRoute.backend 与实际后端不同时不传 opts.resume', async () => {
    const claude = fake('claude', ok('claude'));
    const { notes, call, jobs, ctx } = setup(
      () => ({
        backend: claude.backend,
        group: 'claude',
        accountId: 'accB',
        defaults: { model: 'opus', effort: 'high' },
        route: { backend: 'agy', group: 'agy', model: 'gemini-4-neon', effort: 'medium' },
      }),
      () => null,
      claude.backend,
    );
    const r1 = await call('Explore', 'tr4');
    expect(r1.isError).toBeUndefined();
    await vi.waitFor(() => expect(notes[0]?.status).toBe('done'));

    const r2 = await jobs.callTool(
      'AgentAppend',
      { session_id: cidOf(r1), message: '继续' },
      ctx(),
      'tr4b',
      new AbortController().signal,
    );
    expect(r2.isError).toBeUndefined();
    await vi.waitFor(() => expect(notes[1]?.status).toBe('done'));
    for (let i = 0; i < 50 && claude.runs.length < 2; i++) await new Promise((r) => setTimeout(r, 10));
    expect(claude.runs).toHaveLength(2);
    expect(claude.runs[1]!.sessionId).toBe('claude-accB-sid');
    expect(claude.runs[1]!.resume).toBeUndefined();
  });

  it('同账号 transient 重试续接后仍带 resume.model 与 resume.effort', async () => {
    const agy = fake('agy', async (o, n) => {
      const acc = o.accountId ?? o.routeAccountId ?? 'default';
      if (n === 1) {
        o.onSession?.('agy-accA-sid', acc);
        o.onUpdate?.({ sessionUpdate: 'tool_call', toolCallId: 't1', kind: 'read', status: 'completed' });
        throw new BackendError('503 Service Unavailable', 'agy-accA-sid', acc);
      }
      return ok('agy')(o, n);
    });
    const { notes, call } = setup(
      () => ({
        backend: agy.backend,
        group: 'agy',
        accountId: 'accA',
        defaults: { model: 'gemini-4-neon', effort: 'high' },
        route: { backend: 'agy', group: 'agy', model: 'gemini-4-neon', effort: 'high' },
      }),
      () => null,
      agy.backend,
    );
    const r = await call('Explore', 'tr5');
    expect(r.isError).toBeUndefined();
    await vi.waitFor(() => expect(notes[0]?.status).toBe('done'));
    expect(agy.runs).toHaveLength(2);
    expect(agy.runs[0]!.sessionId).toBeUndefined();
    expect(agy.runs[0]!.resume).toBeUndefined();
    expect(agy.runs[1]!.sessionId).toBe('agy-accA-sid');
    expect(agy.runs[1]!.resume).toEqual({ model: 'gemini-4-neon', effort: 'high' });
  });

  it('轮末兜底：有模型输出或工具调用但零用量点时写告警进过程记录；有用量点时不告警', async () => {
    const recDir = mkTmp();
    const recorder = new DelegateRecorder(recDir);

    const silent = fake('agy', async (o) => {
      o.onSession?.('agy-silent-sid', 'accA');
      o.onUpdate?.({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '完成' } });
      return { stopReason: 'end_turn', response: '完成', sessionId: 'agy-silent-sid', accountId: 'accA', toolCalls: 0 };
    });
    const loud = fake('agy', async (o) => {
      o.onSession?.('agy-loud-sid', 'accA');
      o.onUpdate?.({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '完成' } });
      o.onUsage?.({ id: 'agy:p1', turn: 0, input: 100, create: 0, read: 0, rate: 0, output: 20 }, 1_000_000);
      return { stopReason: 'end_turn', response: '完成', sessionId: 'agy-loud-sid', accountId: 'accA', toolCalls: 0 };
    });

    const cwd = mkTmp();
    const evs1: Json[] = [];
    const jobs1Notes: DelegateNotification[] = [];
    const jobs1 = new DelegateJobs({
      onFinish: n => jobs1Notes.push(n),
      git: noGit,
      onEvents: (evs) => {
        evs1.push(...evs);
        recorder.write('sess-warn', evs);
      },
    });
    const r1 = await jobs1.callTool(
      'AgentStart',
      { description: 'd', prompt: 'p', type: 'Explore' },
      { cwd, backend: silent.backend, agents: { configDir: path.join(cwd, 'cfg'), cwd, disabled: [] } },
      'tu-silent',
      new AbortController().signal,
    );
    expect(r1.isError).toBeUndefined();
    await vi.waitFor(() => expect(jobs1Notes[0]?.status).toBe('done'));
    const warns1 = evs1.filter((e) => e.type === 'system' && e.subtype === DELEGATE_WARN_SUBTYPE);
    expect(warns1).toHaveLength(1);
    expect(warns1[0]!.message).toContain('零用量点');
    const persisted = await recorder.read('sess-warn', 'tu-silent');
    expect(persisted?.some((e) => e.type === 'system' && e.subtype === DELEGATE_WARN_SUBTYPE && String(e.message).includes('零用量点'))).toBe(true);

    const evs2: Json[] = [];
    const jobs2Notes: DelegateNotification[] = [];
    const jobs2 = new DelegateJobs({
      onFinish: n => jobs2Notes.push(n), git: noGit, onEvents: (evs) => evs2.push(...evs) });
    const r2 = await jobs2.callTool(
      'AgentStart',
      { description: 'd', prompt: 'p', type: 'Explore' },
      { cwd, backend: loud.backend, agents: { configDir: path.join(cwd, 'cfg'), cwd, disabled: [] } },
      'tu-loud',
      new AbortController().signal,
    );
    expect(r2.isError).toBeUndefined();
    await vi.waitFor(() => expect(jobs2Notes[0]?.status).toBe('done'));
    expect(evs2.filter((e) => e.type === 'system' && e.subtype === DELEGATE_WARN_SUBTYPE)).toEqual([]);
  });
});
