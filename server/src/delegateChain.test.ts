import type { DelegateNotification } from '@cosyee/shared';
// 子代理账号类型链式回退：配置校验、链选择、启动失败换下一个类型、中途失效不跨类型、续接前检查、旧配置兼容。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_SUBAGENTS, type DelegateAccountGroup, type SubagentAvailability, type SubagentConfig, type SubagentRoute } from '@cosyee/shared';
import type { Json } from './engine/shared/jsonLines.js';
import { BackendError, type BackendResult, type BackendRunOptions, type DelegateBackend } from './delegate/backend.js';
import { DelegateJobs } from './delegate/jobs.js';
import type { DelegateCtx, DelegateRouteChoice } from './delegate/jobTypes.js';
import { type DelegateIdRecord } from './delegate/record.js';
import { QuotaMemory } from './delegate/quota.js';
import { fallbackRoute, nextChainGroup, resolveRoute, routeBackendIds, routeChain, routeStatus, type RouteDeps } from './delegate/routes.js';
import { parseSubagents, sanitizeRoute, sanitizeSubagents } from './workspaces.js';

const temps: string[] = [];
afterEach(() => {
  while (temps.length) fs.rmSync(temps.pop()!, { recursive: true, force: true });
});
const noGit = async () => {
  throw new Error('no git');
};

type Script = (o: BackendRunOptions, n: number) => Promise<BackendResult>;
function fake(id: 'claude' | 'codebuddy' | 'agy' | 'pi', script: Script, avail: Record<string, SubagentAvailability> = {}) {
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
  o.onSession?.(`${id}-${acc}-sid`, acc);
  o.onUpdate?.({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `${id} 的回答` } });
  return { stopReason: 'end_turn', response: `${id}:${acc}`, sessionId: `${id}-${acc}-sid`, accountId: acc, toolCalls: 0 };
};
/** 还没开始就额度用完 */
const startQuota = (id: string): Script => async (o) => {
  const acc = o.routeAccountId ?? 'default';
  o.onSession?.(`${id}-${acc}-bad`, acc);
  o.onUpdate?.({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '⚠ Individual quota reached.' } });
  throw new BackendError('额度已用完', `${id}-${acc}-bad`, acc, { replyIsError: true });
};
/** 已经有输出和工具调用后断掉（额度用完） */
const midQuota = (id: string): Script => async (o) => {
  const acc = o.routeAccountId ?? 'default';
  o.onSession?.(`${id}-${acc}-mid`, acc);
  o.onUpdate?.({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '已经写了一半的方案' } });
  o.onUpdate?.({ sessionUpdate: 'tool_call', toolCallId: 't1', title: 'Edit', kind: 'edit', status: 'in_progress' });
  throw new BackendError("You've hit your 5-hour limit · resets 4:40am (UTC)", `${id}-${acc}-mid`, acc);
};

const R = (group: DelegateAccountGroup, model: string | null = null, fallbacks?: SubagentRoute['fallbacks']): SubagentRoute => ({
  backend: group === 'codebuddy' ? 'codebuddy' : group === 'agy' ? 'agy' : 'claude',
  group,
  model,
  effort: null,
  ...(fallbacks ? { fallbacks } : {}),
});
const cfgOf = (def: SubagentRoute | null, agents: Record<string, SubagentRoute> = {}): SubagentConfig => ({
  ...structuredClone(DEFAULT_SUBAGENTS),
  delegate: { default: def, agents },
});

describe('sanitizeRoute 备选链', () => {
  it('按 group 去重（主类型也算），claude / api / kiro 同 backend 但不是同一 group', () => {
    const r = sanitizeRoute({
      group: 'kiro',
      model: 'sonnet',
      effort: null,
      fallbacks: [
        { group: 'kiro', model: 'x', effort: null },
        { group: 'api', model: 'opus', effort: 'high' },
        { group: 'codebuddy', model: 'm', effort: null },
        { group: 'codebuddy', model: 'dup', effort: null },
        { group: 'api', model: 'dup', effort: null },
      ],
    })!;
    expect(r.fallbacks).toEqual([
      { group: 'api', model: 'opus', effort: 'high' },
      { group: 'codebuddy', model: 'm', effort: null },
    ]);
  });

  it('丢弃非法项；非法 model / effort 落回 null；claude 类只允许 Effort；备选项不能再嵌套备选', () => {
    const r = sanitizeRoute({
      group: 'codebuddy',
      model: null,
      effort: null,
      fallbacks: [
        'x',
        { group: 'nope' },
        { group: 'claude', model: 'bad model!', effort: 'ultra', fallbacks: [{ group: 'dsh', model: null, effort: null }] },
        { group: 'agy', model: 'g', effort: 'ultra' },
      ],
    })!;
    expect(r.fallbacks).toEqual([
      { group: 'claude', model: null, effort: null },
      { group: 'agy', model: 'g', effort: 'ultra' },
    ]);
  });

  it('没有 / 非数组 / 全部非法 → 不带 fallbacks 字段（旧配置原样）', () => {
    expect(sanitizeRoute({ group: 'claude', model: 'opus', effort: null })).toEqual({ backend: 'claude', group: 'claude', model: 'opus', effort: null });
    expect('fallbacks' in sanitizeRoute({ group: 'claude', model: null, effort: null, fallbacks: 'x' })!).toBe(false);
    expect('fallbacks' in sanitizeRoute({ group: 'claude', model: null, effort: null, fallbacks: [{ group: 'claude' }] })!).toBe(false);
  });

  it('sanitizeSubagents / parseSubagents 保留默认路线与类型路线的备选', () => {
    const raw = { delegate: { default: R('kiro', null, [{ group: 'codebuddy', model: 'm', effort: null }]), agents: { Explore: R('agy', 'g', [{ group: 'dsh', model: null, effort: null }]) } } };
    const c = sanitizeSubagents(raw);
    expect(c.delegate.default?.fallbacks).toEqual([{ group: 'codebuddy', model: 'm', effort: null }]);
    expect(c.delegate.agents?.Explore?.fallbacks).toEqual([{ group: 'dsh', model: null, effort: null }]);
    expect(parseSubagents(raw)?.delegate.default?.fallbacks).toHaveLength(1);
  });
});

describe('routes.ts 链选择', () => {
  const cc = fake('claude', ok('claude'), { kiroOff: { ok: false, reason: '未登录' } });
  const cb = fake('codebuddy', ok('codebuddy'));
  const mk = (accounts: Record<string, string[]>, quota?: RouteDeps['quota']): RouteDeps => ({
    backendFor: (id) => (id === 'claude' ? cc.backend : id === 'codebuddy' ? cb.backend : null),
    accountsForGroup: (g) => accounts[g] ?? [],
    ...(quota ? { quota } : {}),
  });

  it('routeStatus 按实际生效项报告七家 MCP 能力，包括原生读取和双向备选', () => {
    for (const group of ['claude', 'agy', 'codex', 'pi', 'codebuddy', 'dsh', 'kirocli'] as const) {
      const deps: RouteDeps = { ...mk({ [group]: ['a'] }), backendFor: () => cc.backend };
      const capability = group === 'agy' || group === 'pi' ? { mcp: false } : {};
      const route = { ...R(group), backend: group };
      expect(routeStatus(cfgOf(route), deps).default).toEqual({ ok: true, ...capability });
      const chain = { ...R(group === 'claude' ? 'agy' : 'claude'), fallbacks: [route] };
      expect(routeStatus(cfgOf(chain), deps).default).toEqual({ ok: true, chainIndex: 1, ...capability });
    }
  });

  it('routeChain：主类型去掉 fallbacks，备选展开出 backend', () => {
    const chain = routeChain(R('kiro', 'sonnet', [{ group: 'codebuddy', model: 'm', effort: 'high' }]));
    expect(chain).toEqual([
      { backend: 'claude', group: 'kiro', model: 'sonnet', effort: null },
      { backend: 'codebuddy', group: 'codebuddy', model: 'm', effort: 'high' },
    ]);
  });

  it('主类型可用 → 用主类型；没有账号 → 备选，并带跳过原因', () => {
    const c = cfgOf(null, { Explore: R('kiro', 'sonnet', [{ group: 'codebuddy', model: 'm', effort: null }]) });
    const a = resolveRoute(c, 'Explore', mk({ kiro: ['k1'], codebuddy: ['b1'] }))!;
    expect(a).toMatchObject({ own: true, accountId: 'k1', route: { group: 'kiro' } });
    expect(a.chainIndex).toBeUndefined();
    expect('fallbacks' in a.route).toBe(false);
    const b = resolveRoute(c, 'Explore', mk({ codebuddy: ['b1'] }))!;
    expect(b).toMatchObject({ own: true, accountId: 'b1', chainIndex: 1, route: { backend: 'codebuddy', group: 'codebuddy', model: 'm' } });
    expect(b.chainSkipped).toEqual([{ group: 'kiro', reason: expect.stringContaining('没有已登录账号') }]);
  });

  it('额度被回避的类型被跳过；类型自己的链全部不可用 → 默认路线（默认路线自己的备选链也生效）', () => {
    const quota: RouteDeps['quota'] = (ref) => (ref.backend === 'claude' ? { pool: '*', reason: '额度已用完', resetsAt: null } : null);
    const c = cfgOf(R('claude', null, [{ group: 'codebuddy', model: null, effort: null }]), { Explore: R('kiro', null, [{ group: 'api', model: null, effort: null }]) });
    const r = resolveRoute(c, 'Explore', mk({ kiro: ['k'], api: ['a'], claude: ['c'], codebuddy: ['b'] }, quota))!;
    expect(r).toMatchObject({ own: false, accountId: 'b', chainIndex: 1, route: { group: 'codebuddy' } });
    expect(r.fallbackReason).toContain('额度已用完');
  });

  it('默认路线全部额度用完 → 仍取第一个有账号的（和以前一样照样跑）', () => {
    const quota: RouteDeps['quota'] = () => ({ pool: '*', reason: '额度已用完', resetsAt: null });
    const c = cfgOf(R('claude', null, [{ group: 'codebuddy', model: null, effort: null }]));
    expect(resolveRoute(c, 'Plan', mk({ claude: ['c'], codebuddy: ['b'] }, quota))).toMatchObject({ accountId: 'c', route: { group: 'claude' } });
  });

  it('旧配置（无备选）行为不变：自有路线不可用 → 默认路线；默认不可用 → null', () => {
    const c = cfgOf(R('claude'), { Explore: R('kiro') });
    expect(resolveRoute(c, 'Explore', mk({ claude: ['c'] }))).toMatchObject({ own: false, accountId: 'c', fallbackFrom: { group: 'kiro' } });
    expect(resolveRoute(c, 'Explore', mk({}))).toBeNull();
  });

  it('routeStatus：任一类型可用就算可用，并报告生效的是第几项；routeBackendIds 含备选后端', () => {
    const c = cfgOf(R('kiro', null, [{ group: 'codebuddy', model: null, effort: null }]));
    expect(routeStatus(c, mk({ codebuddy: ['b'] })).default).toMatchObject({ ok: true, chainIndex: 1 });
    expect(routeStatus(c, mk({})).default.ok).toBe(false);
    expect(routeBackendIds(c)).toEqual(['claude', 'codebuddy']);
  });

  it('nextChainGroup：返回链里排在后面且可用的类型；没有 = null；没配备选 hasChain = false', () => {
    const c = cfgOf(null, {
      Explore: R('kiro', null, [
        { group: 'agy', model: null, effort: null },
        { group: 'codebuddy', model: null, effort: null },
      ]),
      Plan: R('claude'),
    });
    const deps = mk({ kiro: ['k'], codebuddy: ['b'] });
    expect(nextChainGroup(c, 'Explore', 'kiro', deps)).toEqual({ hasChain: true, next: { group: 'codebuddy', label: 'CodeBuddy' } });
    expect(nextChainGroup(c, 'Explore', 'codebuddy', deps)).toEqual({ hasChain: true, next: null });
    expect(nextChainGroup(c, 'Plan', 'claude', deps)).toEqual({ hasChain: false, next: null });
  });

  it('fallbackRoute：无模型的自有链用完走默认链，默认链用完停止', () => {
    const c = cfgOf(R('claude', 'opus', [{ group: 'codebuddy', model: 'd', effort: null }]), { Explore: R('kiro', null, [{ group: 'api', model: null, effort: null }]) });
    const deps = mk({ kiro: ['k'], api: ['a'], claude: ['c'], codebuddy: ['b'] });
    const f1 = fallbackRoute(c, 'Explore', deps, { failed: [{ group: 'kiro', own: true }] })!;
    expect(f1).toMatchObject({ kind: 'chain', own: true, route: { group: 'api' } });
    const f2 = fallbackRoute(c, 'Explore', deps, { failed: [{ group: 'kiro', own: true }, { group: 'api', own: true }] })!;
    expect(f2).toMatchObject({ kind: 'default', own: false, route: { group: 'claude', model: 'opus' } });
    const f3 = fallbackRoute(c, 'Explore', deps, { onDefault: true, afterDefault: true, failed: [{ group: 'kiro', own: true }, { group: 'api', own: true }, { group: 'claude', own: false }] })!;
    expect(f3).toMatchObject({ kind: 'chain', own: false, route: { group: 'codebuddy', model: 'd' } });
    // 默认链用完且已经改走过默认路线 → 不再有账号默认模型
    expect(fallbackRoute(c, 'Explore', deps, { onDefault: true, afterDefault: true, failed: [{ group: 'claude', own: false }, { group: 'codebuddy', own: false }] })).toBeNull();
    // 本来就跑在默认路线、整条默认链都没能开始 → 停止
    expect(fallbackRoute(c, 'Plan', deps, { onDefault: true, failed: [{ group: 'claude', own: false }, { group: 'codebuddy', own: false }] })).toBeNull();
  });
});

describe('DelegateJobs 链式回退', () => {
  /** 一条链 kiro(claude 后端) → codebuddy；fb 按真实 fallbackRoute 逻辑给下一个类型 */
  function setup(opts: { kiro: Script; cb: Script; hasChain?: boolean }) {
    const kiro = fake('claude', opts.kiro);
    const cb = fake('codebuddy', opts.cb);
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-chain-'));
    temps.push(cwd);
    const ids = new Map<string, DelegateIdRecord>();
    const notes: DelegateNotification[] = [];
    const jobs = new DelegateJobs({
      git: noGit,
      quota: new QuotaMemory(),
      retryDelaysMs: [0, 0, 0],
      onFinish: (n) => notes.push(n),
      ids: { saveId: async (id, rec) => void ids.set(id, { ...rec }), readId: async (id) => ids.get(id) ?? null },
    });
    const choiceKiro: DelegateRouteChoice = { backend: kiro.backend, accountId: 'k1', group: 'kiro', own: true, defaults: { model: null, effort: null, agents: { Explore: { model: 'sonnet', effort: null } } }, route: { backend: 'claude', group: 'kiro', model: 'sonnet', effort: null } };
    const choiceCb: DelegateRouteChoice = { backend: cb.backend, accountId: 'b1', group: 'codebuddy', own: true, defaults: { model: null, effort: null, agents: { Explore: { model: 'deepseek', effort: null } } }, route: { backend: 'codebuddy', group: 'codebuddy', model: 'deepseek', effort: null }, fallbackKind: 'chain' };
    const seen: unknown[] = [];
    const ctx = (): DelegateCtx => ({
      cwd,
      backend: kiro.backend,
      backendFor: (id) => (id === 'claude' ? kiro.backend : id === 'codebuddy' ? cb.backend : null),
      agents: { configDir: path.join(cwd, 'cfg'), cwd, disabled: [] },
      route: () => choiceKiro,
      fallbackRoute: (_n, o) => {
        seen.push(o);
        return o?.failed?.some((f) => f.group === 'codebuddy') ? null : choiceCb;
      },
      ...(opts.hasChain === false ? {} : { chainInfo: (_n: string, g: string) => ({ hasChain: true, next: g === 'kiro' ? { group: 'codebuddy' as const, label: 'CodeBuddy' } : null }) }),
    });
    const call = (tu: string) => jobs.callTool('AgentStart', { description: 'd', prompt: 'p', type: 'Explore' }, ctx(), tu, new AbortController().signal);
    return { jobs, ctx, call, kiro, cb, seen, ids, notes };
  }
  const textOf = (r: Json): string => r.content[0].text as string;

  it('Pi 缓存不含指定模型时不可发现或新建，不静默运行账号默认模型', async () => {
    const s = setup({ kiro: ok('unused'), cb: ok('cb') });
    const pi = fake('pi', ok('unexpected'));
    const ctx = s.ctx();
    ctx.route = () => ({ backend: pi.backend, accountId: 'p1', group: 'pi', own: true,
      defaults: { model: null, effort: null }, route: { backend: 'pi', group: 'pi', model: 'missing', effort: null } });
    ctx.routeDeps = {
      backendFor: () => pi.backend,
      accountsForGroup: () => ['p1'],
      cachedModels: () => ({ models: [], current: null, at: 1 }),
    };
    const list = await s.jobs.callTool('AgentList', {}, ctx, 'pi-list', new AbortController().signal);
    expect(JSON.parse(textOf(list)).roles).toEqual([]);
    const r = await s.jobs.callTool('AgentStart', { description: 'd', prompt: 'p', type: 'Explore' }, ctx, 'pi-missing', new AbortController().signal);
    expect(r.isError).toBe(true);
    expect(pi.runs).toHaveLength(0);
    expect(s.jobs.list()).toHaveLength(0);
  });

  it('启动失败：同类型没能开始 → 换链里的下一个类型重跑，并告知 failed 列表', async () => {
    const s = setup({ kiro: startQuota('kiro'), cb: ok('cb') });
    const r = await s.call('c1');
    expect(r.isError).toBeUndefined();
    await vi.waitFor(() => expect(s.notes[0]?.status).toBe('done'));
    expect(s.kiro.runs).toHaveLength(1);
    expect(s.cb.runs).toHaveLength(1);
    expect(s.cb.runs[0]!.sessionId).toBeUndefined();
    expect(s.seen).toEqual([{ failed: [{ group: 'kiro', own: true }] }]);
    expect(s.notes[0]!.result).toContain('fallback: claude/k1/sonnet 没能开始（额度已用完），已改用备选账号类型 CodeBuddy');
  });

  it('3 候选链 A -> B -> C：A 和 B 启动连续失败后按配置顺序切换到 C 成功', async () => {
    const kiro = fake('claude', startQuota('kiro'));
    const cb = fake('codebuddy', startQuota('cb'));
    const agy = fake('agy', ok('agy'));
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-chain3-'));
    temps.push(cwd);
    const ids = new Map<string, DelegateIdRecord>();
    const notes: DelegateNotification[] = [];
    const jobs = new DelegateJobs({
      onFinish: n => notes.push(n),
      git: noGit,
      quota: new QuotaMemory(),
      retryDelaysMs: [0, 0, 0],
      ids: { saveId: async (id, rec) => void ids.set(id, { ...rec }), readId: async (id) => ids.get(id) ?? null },
    });
    const choiceKiro: DelegateRouteChoice = {
      backend: kiro.backend, accountId: 'k1', group: 'kiro', own: true,
      defaults: { model: null, effort: null, agents: { Explore: { model: 'sonnet', effort: null } } },
      route: { backend: 'claude', group: 'kiro', model: 'sonnet', effort: null },
    };
    const choiceCb: DelegateRouteChoice = {
      backend: cb.backend, accountId: 'b1', group: 'codebuddy', own: true,
      defaults: { model: null, effort: null, agents: { Explore: { model: 'deepseek', effort: null } } },
      route: { backend: 'codebuddy', group: 'codebuddy', model: 'deepseek', effort: null },
      fallbackKind: 'chain',
    };
    const choiceAgy: DelegateRouteChoice = {
      backend: agy.backend, accountId: 'g1', group: 'agy', own: true,
      defaults: { model: null, effort: null, agents: { Explore: { model: 'gemini', effort: null } } },
      route: { backend: 'agy', group: 'agy', model: 'gemini', effort: null },
      fallbackKind: 'chain',
    };
    const seen: unknown[] = [];
    const ctx: DelegateCtx = {
      cwd,
      backend: kiro.backend,
      backendFor: (id) => (id === 'claude' ? kiro.backend : id === 'codebuddy' ? cb.backend : id === 'agy' ? agy.backend : null),
      agents: { configDir: path.join(cwd, 'cfg'), cwd, disabled: [] },
      route: () => choiceKiro,
      fallbackRoute: (_n, o) => {
        seen.push(o);
        const failed = new Set((o?.failed ?? []).map((f) => f.group));
        if (!failed.has('codebuddy')) return choiceCb;
        if (!failed.has('agy')) return choiceAgy;
        return null;
      },
      chainInfo: (_n, g) => ({
        hasChain: true,
        next: g === 'kiro' ? { group: 'codebuddy', label: 'CodeBuddy' } : g === 'codebuddy' ? { group: 'agy', label: 'Agy' } : null,
      }),
    };
    const r = await jobs.callTool('AgentStart', { description: 'd', prompt: 'p', type: 'Explore' }, ctx, 'c3chain', new AbortController().signal);
    expect(r.isError).toBeUndefined();
    await vi.waitFor(() => expect(notes[0]?.status).toBe('done'));
    expect(kiro.runs).toHaveLength(1);
    expect(cb.runs).toHaveLength(1);
    expect(agy.runs).toHaveLength(1);
    expect(seen).toEqual([
      { failed: [{ group: 'kiro', own: true }] },
      { failed: [{ group: 'kiro', own: true }, { group: 'codebuddy', own: true }] },
    ]);
    expect(notes[0]!.result).toContain('agy:g1');
    expect(notes[0]!.result).toContain('claude/k1/sonnet 没能开始');
    expect(notes[0]!.result).toContain('codebuddy/b1/deepseek 没能开始');
  });

  it('启动失败：链里的类型也没能开始 → 再问一次（带上两个失败类型），没有下一个就报错', async () => {
    const s = setup({ kiro: startQuota('kiro'), cb: startQuota('cb') });
    const r = await s.call('c2');
    expect(r.isError).toBeUndefined();
    await vi.waitFor(() => expect(s.notes[0]?.status).toBe('error'));
    expect(s.seen).toHaveLength(2);
    expect(s.seen[1]).toMatchObject({ failed: [{ group: 'kiro', own: true }, { group: 'codebuddy', own: true }] });
    expect(s.cb.runs).toHaveLength(1);
  });

  it('中途失败：同类型全部失效 → 不切换类型，结果正文写全，error 只放摘要', async () => {
    const s = setup({ kiro: midQuota('kiro'), cb: ok('cb') });
    const r = await s.call('c3');
    expect(r.isError).toBeUndefined();
    await vi.waitFor(() => expect(s.notes[0]?.status).toBe('error'));
    expect(s.cb.runs).toHaveLength(0);
    expect(s.kiro.runs).toHaveLength(1);
    const t = s.notes[0]!.result;
    expect(t).toContain('账号中途失效：Kiro 全部账号不可用（额度已用完）；链里下一个可用类型：CodeBuddy');
    expect(t).toContain('失效的账号类型：Kiro');
    expect(t).toContain('各账号报错：');
    expect(t).toContain('已有部分输出：');
    expect(t).toContain('已经写了一半的方案');
    expect(t).toContain('已改文件：');
    expect(t).toContain('链里下一个可用类型：CodeBuddy');
    expect(t).toContain('请核实工作区和部分输出，再决定把剩余工作交给下一个类型（新派发时写清已完成部分）、自己完成或先修正');
    expect(s.seen).toEqual([]);
  });

  it('后台任务：通知 error 字段是摘要，result 正文是全文', async () => {
    const s = setup({ kiro: midQuota('kiro'), cb: ok('cb') });
    const notes = s.notes;
    await s.jobs.callTool('AgentStart', { description: 'd', prompt: 'p', type: 'Explore' }, s.ctx(), 'c4', new AbortController().signal);
    for (let i = 0; i < 100 && !notes.length; i++) await new Promise((r) => setTimeout(r, 10));
    expect(notes[0]).toMatchObject({ status: 'error', error: '账号中途失效：Kiro 全部账号不可用（额度已用完）；链里下一个可用类型：CodeBuddy。详情见 result_id' });
    expect(notes[0]!.error!.length).toBeLessThanOrEqual(200);
    expect(notes[0]!.result).toContain('各账号报错：');
    expect(notes[0]!.result).toContain('已有部分输出：');
  });

  it('旧配置（没有 chainInfo / 没有备选）：中途失败的报错与以前一样，不出现「账号中途失效」', async () => {
    const s = setup({ kiro: midQuota('kiro'), cb: ok('cb'), hasChain: false });
    const r = await s.call('c5');
    expect(r.isError).toBeUndefined();
    await vi.waitFor(() => expect(s.notes[0]?.status).toBe('error'));
    expect(s.notes[0]!.result).not.toContain('账号中途失效');
    expect(s.cb.runs).toHaveLength(0);
  });

  it('AgentAppend 续接前：同类型账号全部不可用 → 不跨类型迁移，按「账号中途失效」结束并给出下一个类型', async () => {
    const avail: Record<string, SubagentAvailability> = {};
    const s = setup({ kiro: ok('kiro'), cb: ok('cb') });
    // 先正常跑完一轮，拿到会话
    const first = await s.call('c6');
    expect(first.isError).toBeUndefined();
    await vi.waitFor(() => expect(s.notes[0]?.status).toBe('done'));
    const cid = JSON.parse(textOf(first)).session_id;
    // 账号变成未登录
    s.kiro.backend.accountAvailability = (acc) => avail[acc] ?? { ok: false, reason: '未登录' };
    const r = await s.jobs.callTool('AgentAppend', { session_id: cid, message: '继续' }, s.ctx(), 'c7', new AbortController().signal);
    expect(r.isError).toBeUndefined();
    await vi.waitFor(() => expect(s.notes[1]?.status).toBe('error'));
    expect(s.notes[1]).toMatchObject({ status: 'error', error: '账号中途失效：Kiro 全部账号不可用（未登录或不可用）；链里下一个可用类型：CodeBuddy。详情见 result_id' });
    expect(s.notes[1]!.result).toContain('请核实工作区和部分输出');
    expect(s.kiro.runs).toHaveLength(1);
    expect(s.cb.runs).toHaveLength(0);
  });
});
