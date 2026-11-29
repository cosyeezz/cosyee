// 委派回退：新委派还没开始（没有模型输出 / 工具调用）就失败时换默认重跑一次；已经开始了就放弃。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_SUBAGENTS, DELEGATE_ROUTE_SUBTYPE, delegateRouteOf, type SubagentAvailability, type SubagentConfig } from '@cosyee/shared';
import type { Json } from './transcript.js';
import { BackendError, type BackendResult, type BackendRunOptions, type DelegateBackend } from './delegate/backend.js';
import { type DelegateCtx, DelegateJobs, type DelegateRouteChoice } from './delegate/jobs.js';
import type { DelegateIdRecord } from './delegate/record.js';
import { fallbackRoute } from './delegate/routes.js';

const temps: string[] = [];
function mkTmp(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-fallback-'));
  temps.push(dir);
  return dir;
}
afterEach(() => {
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

function setup(route: (name: string) => DelegateRouteChoice | null, fb: (name: string) => DelegateRouteChoice | null, main: DelegateBackend) {
  const cwd = mkTmp();
  const events: Json[] = [];
  const ids = new Map<string, DelegateIdRecord>();
  const jobs = new DelegateJobs({
    git: noGit,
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
    jobs.callTool('delegate', { description: 'd', prompt: 'p', agent, run_in_background: false }, ctx(), tu, signal);
  const routeEvents = (tu: string) => events.filter((e) => e.subtype === DELEGATE_ROUTE_SUBTYPE && e.tool_use_id === tu);
  return { jobs, ctx, call, events, ids, routeEvents };
}

const textOf = (r: Json): string => r.content[0].text as string;
const cidOf = (r: Json): string => /conversation_id: (dlg_[0-9a-f]{24})/.exec(textOf(r))![1]!;

describe('委派回退', () => {
  it('类型自己的路线额度用完（回答就是报错本身）→ 改走默认路线重跑，结果和路线事件都注明回退', async () => {
    const agy = fake('agy', quota('agy'));
    const claude = fake('claude', ok('claude'));
    const { call, ids, routeEvents } = setup(
      () => ({ backend: agy.backend, accountId: 'accA', defaults: { model: null, effort: null, agents: { Explore: { model: 'gemini-x', effort: null } } } }),
      () => ({ backend: claude.backend, accountId: 'accB', defaults: { model: 'opus', effort: null } }),
      claude.backend,
    );
    const r = await call('Explore', 'tu1');
    expect(r.isError).toBeUndefined();
    expect(agy.runs).toHaveLength(1);
    expect(claude.runs).toHaveLength(1);
    expect(claude.runs[0]!.sessionId).toBeUndefined();
    expect(claude.runs[0]!.routeAccountId).toBe('accB');
    expect(claude.runs[0]!.defaults?.model).toBe('opus');
    expect(textOf(r)).toContain('claude:accB');
    expect(textOf(r)).toContain('fallback: agy/accA/gemini-x 没能开始（额度已用完），已改用默认路线 claude/accB/opus 重新运行');
    // 续接用回退后的会话
    expect(ids.get(cidOf(r))).toMatchObject({ backend: 'claude', accountId: 'accB', sessionId: 'claude-accB-sid' });
    const last = delegateRouteOf(routeEvents('tu1').at(-1));
    expect(last).toMatchObject({
      backend: 'claude',
      accountId: 'accB',
      fallback: { reason: '额度已用完', to: 'default', from: { backend: 'agy', accountId: 'accA', model: 'gemini-x' } },
    });
  });

  it('默认路线没输出就失败 → 同账号改用账号默认模型（不传模型）', async () => {
    const agy = fake('agy', async (o, n) => {
      if (n === 1) throw new BackendError('model_not_found', undefined, o.routeAccountId);
      return ok('agy')(o, n);
    });
    const { call } = setup(
      () => ({ backend: agy.backend, accountId: 'acc', defaults: { model: 'bad-model', effort: 'high' } }),
      () => ({ backend: agy.backend, accountId: 'acc', defaults: { model: null, effort: 'high' }, accountDefault: true }),
      agy.backend,
    );
    const r = await call('general-purpose', 'tu2');
    expect(r.isError).toBeUndefined();
    expect(agy.runs).toHaveLength(2);
    expect(agy.runs[0]!.defaults).toEqual({ model: 'bad-model', effort: 'high' });
    expect(agy.runs[1]!.defaults).toEqual({ model: null, effort: 'high' });
    expect(textOf(r)).toContain('已改用同账号的默认模型 agy/acc 重新运行');
  });

  it('Claude 后端回退到账号默认模型时，智能体定义里的 model 和主会话模型都不再传', async () => {
    const claude = fake('claude', async (o, n) => {
      if (n === 1) throw new Error('无法启动');
      return ok('claude')(o, n);
    });
    const { call } = setup(
      () => ({ backend: claude.backend, accountId: 'c', defaults: { model: 'opus', effort: null, parentModel: 'sonnet' } }),
      () => ({ backend: claude.backend, accountId: 'c', defaults: { model: null, effort: null, parentModel: 'sonnet' }, accountDefault: true }),
      claude.backend,
    );
    const r = await call('general-purpose', 'tu3');
    expect(r.isError).toBeUndefined();
    expect(claude.runs).toHaveLength(2);
    expect(claude.runs[1]!.defaults?.model ?? null).toBeNull();
  });

  it('已经调过工具后失败 → 不回退，直接报错', async () => {
    const agy = fake('agy', async (o) => {
      o.onUpdate?.({ sessionUpdate: 'tool_call', toolCallId: 't1', kind: 'read', status: 'pending' });
      throw new BackendError('网络断了', undefined, o.routeAccountId);
    });
    const claude = fake('claude', ok('claude'));
    const { call } = setup(
      () => ({ backend: agy.backend, accountId: 'accA', defaults: { model: 'x', effort: null } }),
      () => ({ backend: claude.backend, accountId: 'accB', defaults: { model: null, effort: null } }),
      claude.backend,
    );
    const r = await call('Explore', 'tu4');
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain('网络断了');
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
      const { call } = setup(
        () => ({ backend: agy.backend, accountId: 'accA', defaults: { model: 'x', effort: null } }),
        () => ({ backend: claude.backend, accountId: 'accB', defaults: { model: null, effort: null } }),
        claude.backend,
      );
      const r = await call('Explore', 'tu5');
      expect(r.isError).toBe(true);
      expect(claude.runs).toHaveLength(0);
    }
  });

  it('只有用量事件不算开始 → 仍回退', async () => {
    const agy = fake('agy', async (o) => {
      o.onUsage?.({ at: 0, input: 10, output: 0, cacheRead: 0, cacheWrite: 0 } as never, null);
      throw new BackendError('额度已用完', undefined, o.routeAccountId);
    });
    const claude = fake('claude', ok('claude'));
    const { call } = setup(
      () => ({ backend: agy.backend, accountId: 'accA', defaults: { model: 'x', effort: null } }),
      () => ({ backend: claude.backend, accountId: 'accB', defaults: { model: null, effort: null } }),
      claude.backend,
    );
    const r = await call('Explore', 'tu6');
    expect(r.isError).toBeUndefined();
    expect(claude.runs).toHaveLength(1);
  });

  it('回退目标和失败的是同一后端同一账号同一模型 → 不回退', async () => {
    const agy = fake('agy', async (o) => {
      throw new BackendError('账号未登录', undefined, o.routeAccountId);
    });
    const { call } = setup(
      () => ({ backend: agy.backend, accountId: 'acc', defaults: { model: null, effort: null } }),
      () => ({ backend: agy.backend, accountId: 'acc', defaults: { model: null, effort: null }, accountDefault: true }),
      agy.backend,
    );
    const r = await call('general-purpose', 'tu7');
    expect(r.isError).toBe(true);
    expect(agy.runs).toHaveLength(1);
    expect(textOf(r)).not.toContain('回退');
  });

  it('回退后再失败 → 报错，同时写明两次的原因；只回退一次', async () => {
    const agy = fake('agy', quota('agy'));
    const claude = fake('claude', async () => {
      throw new Error('Claude 账号未登录');
    });
    const { call } = setup(
      () => ({ backend: agy.backend, accountId: 'accA', defaults: { model: 'x', effort: null } }),
      () => ({ backend: claude.backend, accountId: 'accB', defaults: { model: null, effort: null } }),
      claude.backend,
    );
    const r = await call('Explore', 'tu8');
    expect(r.isError).toBe(true);
    expect(agy.runs).toHaveLength(1);
    expect(claude.runs).toHaveLength(1);
    expect(textOf(r)).toContain('Claude 账号未登录（这是回退后的重跑；原来的 agy/accA/x 也没能开始：额度已用完）');
  });

  it('续接已有会话时失败 → 不回退', async () => {
    const agy = fake('agy', async (o, n) => {
      if (n === 1) return ok('agy')(o, n);
      throw new BackendError('额度已用完', o.sessionId, o.accountId, { replyIsError: true });
    });
    const claude = fake('claude', ok('claude'));
    const { call, jobs, ctx } = setup(
      () => ({ backend: agy.backend, accountId: 'accA', defaults: { model: 'x', effort: null } }),
      () => ({ backend: claude.backend, accountId: 'accB', defaults: { model: null, effort: null } }),
      agy.backend,
    );
    const r1 = await call('Explore', 'tu9');
    expect(r1.isError).toBeUndefined();
    const r2 = await jobs.callTool('delegate_send', { conversation_id: cidOf(r1), message: 'again' }, ctx(), 'tu9b', new AbortController().signal);
    expect(r2.isError).toBeUndefined();
    for (let i = 0; i < 50 && agy.runs.length < 2; i++) await new Promise((r) => setTimeout(r, 10));
    await new Promise((r) => setTimeout(r, 30));
    expect(agy.runs).toHaveLength(2);
    expect(agy.runs[1]!.sessionId).toBe('agy-accA-sid');
    expect(claude.runs).toHaveLength(0);
  });

  it('用户取消 → 不回退', async () => {
    const agy = fake('agy', (o) =>
      new Promise((_, reject) => {
        o.signal?.addEventListener('abort', () => reject(new Error('已取消')), { once: true });
      }),
    );
    const claude = fake('claude', ok('claude'));
    const { call } = setup(
      () => ({ backend: agy.backend, accountId: 'accA', defaults: { model: 'x', effort: null } }),
      () => ({ backend: claude.backend, accountId: 'accB', defaults: { model: null, effort: null } }),
      claude.backend,
    );
    const ac = new AbortController();
    const p = call('Explore', 'tu10', ac.signal);
    for (let i = 0; i < 50 && agy.runs.length === 0; i++) await new Promise((r) => setTimeout(r, 5));
    ac.abort();
    await p;
    await new Promise((r) => setTimeout(r, 20));
    expect(claude.runs).toHaveLength(0);
  });

  it('不传 fallbackRoute → 和以前一样直接报错', async () => {
    const agy = fake('agy', quota('agy'));
    const { call } = setup(
      () => ({ backend: agy.backend, accountId: 'accA', defaults: { model: 'x', effort: null } }),
      () => null,
      agy.backend,
    );
    const r = await call('Explore', 'tu11');
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain('额度已用完');
  });
});

describe('routes.ts fallbackRoute', () => {
  const agy = fake('agy', ok('agy'), { gone: { ok: false, reason: '账号已移除' } }).backend;
  const claude = fake('claude', ok('claude'), { off: { ok: false, reason: '未登录' } }).backend;
  const deps = { backendFor: (id: string) => (id === 'agy' ? agy : id === 'claude' ? claude : null) };
  const cfg = (def: SubagentConfig['delegate']['default'], agents: SubagentConfig['delegate']['agents'] = {}): SubagentConfig => ({
    ...structuredClone(DEFAULT_SUBAGENTS),
    mode: 'delegate',
    delegate: { default: def, agents },
  });

  it('类型自己的路线 → 默认路线；默认路线 → 同账号账号默认模型', () => {
    const c = cfg({ backend: 'claude', accountId: 'b', model: 'opus', effort: 'high' }, { Explore: { backend: 'agy', accountId: 'a', model: 'g', effort: null } });
    expect(fallbackRoute(c, 'Explore', deps)).toMatchObject({ backend: claude, route: { backend: 'claude', accountId: 'b', model: 'opus' }, own: false, accountDefault: false });
    expect(fallbackRoute(c, 'Plan', deps)).toMatchObject({ backend: claude, route: { backend: 'claude', accountId: 'b', model: null, effort: 'high' }, accountDefault: true });
  });

  it('自己的路线可用但默认路线不可用 → null；都不可用 → null', () => {
    const c = cfg({ backend: 'claude', accountId: 'off', model: null, effort: null }, { Explore: { backend: 'agy', accountId: 'a', model: 'g', effort: null } });
    expect(fallbackRoute(c, 'Explore', deps)).toBeNull();
    expect(fallbackRoute(c, 'Plan', deps)).toBeNull();
  });

  it('自己的路线本来就不可用（已经走了默认路线）→ 按默认路线算：同账号默认模型', () => {
    const c = cfg({ backend: 'claude', accountId: 'b', model: 'opus', effort: null }, { Explore: { backend: 'agy', accountId: 'gone', model: 'g', effort: null } });
    expect(fallbackRoute(c, 'Explore', deps)).toMatchObject({ route: { backend: 'claude', accountId: 'b', model: null }, accountDefault: true });
  });
});
