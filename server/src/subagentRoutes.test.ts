// 子代理委派路线、旧配置迁移、DelegateJobs 按类型路由、/api/delegate/models 校验与后端 accountAvailability 测试。
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { backendForGroup, DEFAULT_SUBAGENTS, type DelegateAccountGroup, type SubagentAvailability, type SubagentConfig, type SubagentRoute } from '@cosyee/shared';
import { writeApiConfig } from './accounts/api-config.js';
import { AgyBackend } from './delegate/acp.js';
import type { BackendResult, BackendRunOptions, DelegateBackend } from './delegate/backend.js';
import { ClaudeBackend } from './delegate/claudeBackend.js';
import { DelegateJobs } from './delegate/jobs.js';
import type { DelegateIdRecord } from './delegate/record.js';
import { QuotaMemory } from './delegate/quota.js';
import { accountCandidates, delegateAvailability, modelForAccount, resolveRoute, routeAvailability, routeBackendIds, routeDefaults, routeFallbacks, routeStatus, type RouteDeps } from './delegate/routes.js';
import { createHandler, type HttpDeps } from './http.js';
import { Manager } from './claude/manager.js';
import { migrateSubagents, parseSubagents, sanitizeRoute, StateStore, Workspaces } from './workspaces.js';

const temps: string[] = [];
function mkTmp(prefix = 'cosyee-routes-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

afterEach(() => {
  while (temps.length) {
    fs.rmSync(temps.pop()!, { recursive: true, force: true });
  }
});

const noGit = async () => {
  throw new Error('no git');
};

function makeFakeBackend(
  id: 'claude' | 'agy',
  opts: {
    avail?: Record<string, SubagentAvailability>;
    defaultAvail?: SubagentAvailability;
    runs?: BackendRunOptions[];
  } = {},
): DelegateBackend {
  return {
    id,
    label: id === 'claude' ? 'Claude' : 'Antigravity',
    available: () => opts.defaultAvail?.ok ?? true,
    accountAvailability: (accountId) => opts.avail?.[accountId] ?? opts.defaultAvail ?? { ok: true },
    models: async () => ({ models: [], current: null, at: 0 }),
    run: async (o): Promise<BackendResult> => {
      opts.runs?.push(o);
      const accId = o.accountId ?? o.routeAccountId ?? 'default';
      const sid = o.sessionId ?? `${id}-${accId}-sid`;
      o.onSession?.(sid, accId);
      return { stopReason: 'end_turn', response: `${id}:${accId}`, sessionId: sid, accountId: accId, toolCalls: 0 };
    },
  };
}

describe('delegate/routes.ts 路线计算', () => {
  it('resolveRoute：类型自有路线可用时用自有路线；不可用时回落默认并带 fallbackReason；默认也不可用返回 null', () => {
    const claude = makeFakeBackend('claude', {
      avail: {
        accOk: { ok: true },
        accBad: { ok: false, reason: 'Claude 账号未登录' },
      },
    });
    const agy = makeFakeBackend('agy', {
      avail: {
        agyOk: { ok: true },
        agyDead: { ok: false, reason: 'Antigravity 账号已移除' },
      },
    });
    const deps: RouteDeps = {
      backendFor: (id: string) => (id === 'claude' ? claude : id === 'agy' ? agy : null),
      accountsForGroup: (g) => (g === 'claude' ? ['accOk'] : g === 'agy' ? ['agyOk'] : g === 'api' ? ['accBad'] : []),
    };

    const cfg: SubagentConfig = {
      mode: 'delegate',
      native: { model: 'sonnet', effort: 'medium' },
      delegate: {
        default: { backend: 'claude', group: 'claude', model: 'sonnet', effort: 'medium' },
        agents: {
          Explore: { backend: 'agy', group: 'agy', model: 'gemini-4-neon', effort: 'low' },
          Plan: { backend: 'claude', group: 'api', model: 'opus', effort: 'high' },
        },
      },
    };

    // 1. 类型自有路线可用 -> own: true，并给出首选 accountId
    const rExplore = resolveRoute(cfg, 'Explore', deps);
    expect(rExplore).toMatchObject({
      backend: agy,
      accountId: 'agyOk',
      route: cfg.delegate.agents!.Explore,
      own: true,
    });
    expect(rExplore?.fallbackReason).toBeUndefined();

    // 2. 类型自有路线不可用 -> 回落默认并带 fallbackReason
    const rPlan = resolveRoute(cfg, 'Plan', deps);
    expect(rPlan).toMatchObject({
      backend: claude,
      accountId: 'accOk',
      route: cfg.delegate.default,
      own: false,
      fallbackReason: 'API 没有已登录账号',
    });

    // 3. 未单独配置的类型 -> 跟随默认路线，无 fallbackReason
    const rGeneral = resolveRoute(cfg, 'general-purpose', deps);
    expect(rGeneral).toMatchObject({
      backend: claude,
      accountId: 'accOk',
      route: cfg.delegate.default,
      own: false,
    });
    expect(rGeneral?.fallbackReason).toBeUndefined();

    // 4. routeFallbacks 只包含不可用的自有路线
    expect(routeFallbacks(cfg, deps)).toEqual({ Plan: 'API 没有已登录账号' });

    // 5. 默认路线也不可用 -> resolveRoute 返回 null，delegateAvailability 返回 ok: false
    const brokenDeps: RouteDeps = {
      backendFor: (id: string) => (id === 'claude' ? claude : id === 'agy' ? agy : null),
      accountsForGroup: (g) => (g === 'claude' ? ['accBad'] : g === 'agy' ? ['agyDead'] : []),
    };
    const brokenCfg: SubagentConfig = {
      ...cfg,
      delegate: {
        default: { backend: 'claude', group: 'claude', model: null, effort: null },
        agents: { Plan: { backend: 'agy', group: 'agy', model: null, effort: null } },
      },
    };
    expect(delegateAvailability(brokenCfg, brokenDeps)).toEqual({ ok: false, reason: 'Claude 没有已登录账号' });
    expect(resolveRoute(brokenCfg, 'Plan', brokenDeps)).toBeNull();
    expect(resolveRoute(brokenCfg, 'general-purpose', brokenDeps)).toBeNull();

    // 6. routeAvailability / routeBackendIds 边界
    expect(routeAvailability(null, deps)).toEqual({ ok: false, reason: '还没有选择委派账号' });
    expect(routeAvailability({ backend: 'claude', group: 'claude', model: null, effort: null }, { backendFor: () => null })).toEqual({
      ok: false,
      reason: 'Claude 委派不可用',
    });
    expect(routeBackendIds(cfg)).toEqual(['claude', 'agy']);
  });

  it('routeStatus：默认路线与类型路线分别标出正常 / 无已登录账号 / 全部额度耗尽；agy 带 mcp: false', () => {
    const claude = makeFakeBackend('claude', { avail: { accOk: { ok: true }, accOut: { ok: false, reason: 'Claude 账号未登录' } } });
    const agy = makeFakeBackend('agy');
    const memory = new QuotaMemory({ now: () => 1_000_000 });
    memory.record({ backend: 'agy', accountId: 'agy1', pool: 'gemini', resetsAt: 1_000_000 + 3_600_000 });
    const deps: RouteDeps = {
      backendFor: (id: string) => (id === 'claude' ? claude : id === 'agy' ? agy : null),
      accountsForGroup: (g) => (g === 'claude' ? ['accOk'] : g === 'api' ? ['accOut'] : g === 'agy' ? ['agy1'] : []),
      quota: (r) => memory.check(r),
    };
    const route = (group: DelegateAccountGroup, model: string | null = null): SubagentRoute =>
      ({ backend: backendForGroup(group), group, model, effort: null });
    const cfg: SubagentConfig = {
      mode: 'delegate',
      native: { model: 'sonnet', effort: 'medium' },
      delegate: {
        default: route('claude'),
        agents: {
          Plan: route('api'),
          Explore: route('agy', 'gemini-4-pro'),
          // 同一账号、另一个额度池：不受影响
          other: route('agy', 'claude-opus'),
          gone: route('codex'),
        },
      },
    };

    expect(routeStatus(cfg, deps)).toEqual({
      default: { ok: true },
      'agent:Plan': { ok: false, reason: 'API 没有已登录账号' },
      'agent:Explore': { ok: false, reason: 'Gemini 模型额度已用完，约 1h 后重置', mcp: false },
      'agent:other': { ok: true, mcp: false },
      'agent:gone': { ok: false, reason: 'Codex 委派不可用' },
    });

    // 同类型还有另一个没用完额度的账号时：整条路线仍算可用
    const twoAgyDeps: RouteDeps = { ...deps, accountsForGroup: (g) => (g === 'agy' ? ['agy1', 'agy2'] : deps.accountsForGroup!(g)) };
    expect(routeStatus(cfg, twoAgyDeps)['agent:Explore']).toEqual({ ok: true, mcp: false });

    // 默认路线也看额度（delegateAvailability 不看）
    const onQuota: SubagentConfig = { ...cfg, delegate: { default: route('agy', 'gemini-4-pro') } };
    expect(routeStatus(onQuota, deps).default).toMatchObject({ ok: false, mcp: false });
    expect(delegateAvailability(onQuota, deps)).toEqual({ ok: true });

    // 还没选默认路线
    expect(routeStatus({ mode: 'native', native: { model: 'sonnet', effort: 'medium' }, delegate: { default: null } }, deps)).toEqual({
      default: { ok: false, reason: '还没有选择委派账号' },
    });
  });

  it('routeStatus 的 group:dsh：只有合格 dsh 候选全因 Node 版本被筛掉时才给版本原因；无账号、其它原因或组内仍可用时不给', () => {
    const nodeReason = 'DeepSeek Harness 需要 Node.js ^24.22.3 || >=26.13.1 以上，本机是 v22.23.2';
    const dshRoute: SubagentRoute = { backend: 'dsh', group: 'dsh', model: null, effort: null };
    const cfg: SubagentConfig = {
      mode: 'delegate',
      native: { model: 'sonnet', effort: 'medium' },
      delegate: {
        default: { backend: 'claude', group: 'claude', model: null, effort: null },
        agents: { verify: dshRoute },
      },
    };
    const dshBackend = (avail: Record<string, SubagentAvailability>, calls: string[]): DelegateBackend => ({
      id: 'dsh',
      label: 'DeepSeek',
      available: () => false,
      accountAvailability: (id) => {
        calls.push(id);
        return avail[id] ?? { ok: false, reason: 'DeepSeek 账号已移除' };
      },
      models: async () => ({ models: [], current: null, at: 0 }),
      run: async () => ({ stopReason: 'end_turn', response: '', sessionId: 's', accountId: 'd1', toolCalls: 0 }),
    });
    const claude = makeFakeBackend('claude');

    // 1. 3 条合格 dsh 账号全部因 Node 版本不可用：只给版本原因，key 与其它路线并存
    const calls: string[] = [];
    const deps: RouteDeps = {
      backendFor: (id) => (id === 'claude' ? claude : id === 'dsh' ? dshBackend({ d1: { ok: false, reason: nodeReason }, d2: { ok: false, reason: nodeReason }, d3: { ok: false, reason: nodeReason } }, calls) : null),
      accountsForGroup: (g) => (g === 'claude' ? ['default'] : g === 'dsh' ? ['d1', 'd2', 'd3'] : []),
    };
    const s1 = routeStatus(cfg, deps);
    expect(s1['group:dsh']).toEqual({ ok: false, reason: nodeReason });
    expect(s1['agent:verify']).toMatchObject({ ok: false });
    expect(s1.default).toEqual({ ok: true });
    // 只做逐账号可用性检查（每个合格候选各一次），不额外探测
    expect(calls.slice(0, 3)).toEqual(['d1', 'd2', 'd3']);
    expect(calls.length).toBeLessThanOrEqual(6);

    // 2. 组内有可用账号：不给 group:dsh
    const okCalls: string[] = [];
    const okDeps: RouteDeps = {
      ...deps,
      backendFor: (id) => (id === 'claude' ? claude : id === 'dsh' ? dshBackend({ d1: { ok: false, reason: nodeReason }, d2: { ok: true }, d3: { ok: false, reason: nodeReason } }, okCalls) : null),
    };
    expect(routeStatus(cfg, okDeps)['group:dsh']).toBeUndefined();
    expect(okCalls.slice(0, 2)).toEqual(['d1', 'd2']);

    // 3. 没有合格 dsh 账号（未登录 / 停用已被筛掉）：不给 group:dsh
    const noAccDeps: RouteDeps = { ...deps, accountsForGroup: (g) => (g === 'claude' ? ['default'] : []) };
    expect(routeStatus(cfg, noAccDeps)['group:dsh']).toBeUndefined();

    // 4. 后端给的其它原因（未登录、已移除）不透传
    const otherDeps: RouteDeps = {
      ...deps,
      backendFor: (id) => (id === 'claude' ? claude : id === 'dsh' ? dshBackend({ d1: { ok: false, reason: 'DeepSeek 账号未登录' } }, []) : null),
      accountsForGroup: (g) => (g === 'claude' ? ['default'] : g === 'dsh' ? ['d1'] : []),
    };
    expect(routeStatus(cfg, otherDeps)).toEqual({
      default: { ok: true },
      'agent:verify': { ok: false, reason: 'DeepSeek 不可用' },
    });
  });

  it('verify 主备组合（Codex 主、CodeBuddy deepseek-v4.1-flash 备选 1、API 备选 2）解析与调度：DeepSeek 版本不可用时仍按主备顺序选中可用类型和账号', async () => {
    const nodeReason = 'DeepSeek Harness 需要 Node.js ^24.22.3 || >=26.13.1 以上，本机是 v22.23.2';
    const runs: Record<string, BackendRunOptions[]> = { codex: [], codebuddy: [], claude: [] };
    const backend = (id: 'codex' | 'codebuddy' | 'claude', label: string, avail: (accountId: string) => SubagentAvailability): DelegateBackend => ({
      id,
      label,
      available: () => true,
      accountAvailability: avail,
      models: async () => ({ models: [], current: null, at: 0 }),
      run: async (o): Promise<BackendResult> => {
        runs[id]!.push(o);
        const accId = o.accountId ?? o.routeAccountId ?? 'default';
        const sid = `${id}-${accId}-sid`;
        o.onSession?.(sid, accId);
        return { stopReason: 'end_turn', response: `${id}:${accId}`, sessionId: sid, accountId: accId, toolCalls: 0 };
      },
    });
    let dshNodeProblem = true;
    const backends: Record<string, DelegateBackend> = {
      codex: backend('codex', 'Codex', (id) => (id === 'codex1' ? { ok: true } : { ok: false, reason: 'Codex 账号未登录' })),
      codebuddy: backend('codebuddy', 'CodeBuddy', (id) => (id === 'cb1' ? { ok: true } : { ok: false, reason: 'CodeBuddy 账号未登录' })),
      claude: backend('claude', 'Claude', (id) => (id === 'api1' || id === 'default' ? { ok: true } : { ok: false, reason: 'API 账号未登录' })),
      dsh: {
        id: 'dsh',
        label: 'DeepSeek',
        available: () => !dshNodeProblem,
        availability: () => (dshNodeProblem ? { ok: false, reason: nodeReason } : { ok: true }),
        accountAvailability: () => (dshNodeProblem ? { ok: false, reason: nodeReason } : { ok: true }),
        models: async () => ({ models: [], current: null, at: 0 }),
        run: async () => ({ stopReason: 'end_turn', response: '', sessionId: 's', accountId: 'dsh1', toolCalls: 0 }),
      },
    };
    const accounts: Record<string, string[]> = {
      claude: ['default'],
      codex: ['codex1'],
      codebuddy: ['cb1'],
      api: ['api1'],
      dsh: ['dsh1', 'dsh2', 'dsh3'],
    };
    const deps: RouteDeps = {
      backendFor: (id) => backends[id] ?? null,
      accountsForGroup: (g) => accounts[g] ?? [],
    };
    const verifyRoute: SubagentRoute = {
      backend: 'codex',
      group: 'codex',
      model: null,
      effort: null,
      fallbacks: [
        { group: 'codebuddy', model: 'deepseek-v4.1-flash', effort: null },
        { group: 'api', model: null, effort: null },
      ],
    };
    const cfg: SubagentConfig = {
      ...structuredClone(DEFAULT_SUBAGENTS),
      mode: 'delegate',
      delegate: {
        default: { backend: 'claude', group: 'claude', model: null, effort: null },
        agents: { verify: verifyRoute, implement: { backend: 'dsh', group: 'dsh', model: null, effort: null } },
      },
    };

    // sanitize / 保存后重新打开：主备链与 CodeBuddy 的 deepseek 模型保留，不归入 DeepSeek
    const saved = parseSubagents(structuredClone(cfg));
    expect(saved?.delegate.agents?.verify).toEqual(verifyRoute);
    expect(saved?.delegate.agents?.verify?.fallbacks?.map((f) => f.group)).toEqual(['codebuddy', 'api']);
    expect(sanitizeRoute(verifyRoute)).toEqual(verifyRoute);

    // 路线状态：verify 用主类型 Codex 可用；DeepSeek 路线不可用且给出 group:dsh 原因；CodeBuddy 仍可用
    const st = routeStatus(cfg, deps);
    expect(st.default).toEqual({ ok: true });
    expect(st['agent:verify']).toEqual({ ok: true });
    expect(st['group:dsh']).toEqual({ ok: false, reason: nodeReason });
    expect(st['agent:implement']).toMatchObject({ ok: false, reason: nodeReason });

    // 调度匹配主类型 Codex 与账号 codex1
    const r0 = resolveRoute(cfg, 'verify', deps);
    expect(r0).toMatchObject({ accountId: 'codex1', own: true, route: { backend: 'codex', group: 'codex' } });
    expect(r0?.chainIndex).toBeUndefined();

    // 主类型不可用 -> 备选 1 CodeBuddy 的 deepseek-v4.1-flash 用 CodeBuddy 账号 cb1
    const r1 = resolveRoute(cfg, 'verify', { ...deps, accountsForGroup: (g) => (g === 'codex' ? [] : deps.accountsForGroup!(g)) });
    expect(r1?.own).toBe(true);
    expect(r1?.chainIndex).toBe(1);
    expect(r1?.accountId).toBe('cb1');
    expect(r1?.route).toMatchObject({ backend: 'codebuddy', group: 'codebuddy', model: 'deepseek-v4.1-flash' });

    // CodeBuddy 也不可用 -> 备选 2 API 用 Claude 后端账号 api1
    const r2 = resolveRoute(cfg, 'verify', {
      ...deps,
      accountsForGroup: (g) => (g === 'codex' || g === 'codebuddy' ? [] : deps.accountsForGroup!(g)),
    });
    expect(r2?.chainIndex).toBe(2);
    expect(r2?.accountId).toBe('api1');
    expect(r2?.route).toMatchObject({ backend: 'claude', group: 'api', model: null });

    // DeepSeek 路线在当前 Node 版本下解析为 null（退回默认也不可用时），Node 可用后选中 dsh1
    const dshOnly: SubagentConfig = {
      ...structuredClone(cfg),
      delegate: { default: { backend: 'dsh', group: 'dsh', model: null, effort: null } },
    };
    expect(resolveRoute(dshOnly, 'verify', { ...deps, accountsForGroup: (g) => (g === 'dsh' ? ['dsh1', 'dsh2', 'dsh3'] : []) })).toBeNull();
    dshNodeProblem = false;
    const rDsh = resolveRoute(dshOnly, 'verify', deps);
    expect(rDsh?.accountId).toBe('dsh1');
    expect(rDsh?.route).toMatchObject({ backend: 'dsh', group: 'dsh' });
    expect(routeStatus(dshOnly, deps)['group:dsh']).toBeUndefined();

    // DelegateJobs 实际派发 verify：运行的是 Codex 账号 codex1，不因 DeepSeek 备选存在而改走 DeepSeek
    const cwd = mkTmp('cosyee-verify-route-');
    const savedIds = new Map<string, DelegateIdRecord>();
    const jobs = new DelegateJobs({
      git: noGit,
      ids: {
        saveId: async (id, rec) => { savedIds.set(id, { ...rec }); },
        readId: async (id) => savedIds.get(id) ?? null,
      },
    });
    const scope = { configDir: path.join(cwd, 'cfg'), cwd, disabled: [] as string[] };
    const ctx = {
      cwd,
      backend: backends.codex!,
      backendFor: (id: string) => backends[id] ?? null,
      agents: scope,
      route: (agentName: string) => {
        if (agentName !== 'verify') return null;
        const r = resolveRoute(saved!, 'verify', deps);
        return r ? { backend: r.backend, accountId: r.accountId, defaults: routeDefaults(r, 'verify', {}, deps) } : null;
      },
    };
    const out = await jobs.callTool(
      'delegate',
      { description: 'verify', prompt: 'check tests', agent: 'verify', run_in_background: false },
      ctx,
      'tu-verify',
      new AbortController().signal,
    );
    expect(out.isError).toBeUndefined();
    expect(runs.codex).toHaveLength(1);
    expect(runs.codex[0]!.routeAccountId).toBe('codex1');
    expect(runs.codebuddy).toHaveLength(0);
    const cid = /conversation_id: (dlg_[0-9a-f]{24})/.exec(out.content[0].text)![1]!;
    expect(savedIds.get(cid)).toMatchObject({ backend: 'codex', accountId: 'codex1' });
  });

  it('routeDefaults：自有路线放 agents[name]，默认路线放顶层，Claude 附带 parentModel/parentEffort', () => {
    const claude = makeFakeBackend('claude');
    const agy = makeFakeBackend('agy');

    const ownClaude = routeDefaults(
      { backend: claude, accountId: 'default', route: { backend: 'claude', group: 'claude', model: 'opus', effort: null }, own: true },
      'Plan',
      { model: 'sonnet', effort: 'high' },
    );
    expect(ownClaude).toEqual({
      model: null,
      effort: null,
      agents: { Plan: { model: 'opus', effort: null } },
      parentModel: 'sonnet',
      parentEffort: 'high',
    });

    const defClaude = routeDefaults(
      { backend: claude, accountId: 'default', route: { backend: 'claude', group: 'claude', model: null, effort: 'low' }, own: false },
      'general-purpose',
      { model: 'opus', effort: 'max' },
    );
    expect(defClaude).toEqual({
      model: null,
      effort: 'low',
      parentModel: 'opus',
      parentEffort: 'max',
    });

    const ownAgy = routeDefaults(
      { backend: agy, accountId: 'agy1', route: { backend: 'agy', group: 'agy', model: 'gemini-4-neon', effort: 'low' }, own: true },
      'Explore',
      { model: 'opus', effort: 'max' },
    );
    expect(ownAgy).toEqual({
      model: null,
      effort: null,
      agents: { Explore: { model: 'gemini-4-neon', effort: 'low' } },
    });
    expect(ownAgy.parentModel).toBeUndefined();
    expect(ownAgy.parentEffort).toBeUndefined();

    const defAgy = routeDefaults(
      { backend: agy, accountId: 'agy1', route: { backend: 'agy', group: 'agy', model: 'gemini-4-pro', effort: null }, own: false },
      'general-purpose',
      { model: 'opus', effort: 'max' },
    );
    expect(defAgy).toEqual({ model: 'gemini-4-pro', effort: null });
  });

  it('accountCandidates：默认账号优先、未设默认取列表第一个、额度用完的挪到末尾（不剔除）', () => {
    const agy = makeFakeBackend('agy', {
      avail: {
        a1: { ok: true },
        a2: { ok: true },
        a3: { ok: true },
        off: { ok: false, reason: '未登录' },
      },
    });
    const memory = new QuotaMemory({ now: () => 1_000_000 });
    let def: string | null = null;
    const deps: RouteDeps = {
      backendFor: (id) => (id === 'agy' ? agy : null),
      accountsForGroup: () => ['a1', 'off', 'a2', 'a3'],
      defaultAccountForGroup: () => def,
      quota: (r) => memory.check(r),
    };

    // 1. 没设默认 -> 列表顺序（过滤掉未登录的 off）
    expect(accountCandidates('agy', { deps })).toEqual(['a1', 'a2', 'a3']);

    // 2. 设 a2 为默认 -> a2 排第一，其余保持原顺序
    def = 'a2';
    expect(accountCandidates('agy', { deps })).toEqual(['a2', 'a1', 'a3']);

    // 3. a2 的 gemini 池额度用完 -> 指定 pool='gemini' 时 a2 挪到末尾；指定 pool='third-party' 时不受影响
    memory.record({ backend: 'agy', accountId: 'a2', pool: 'gemini', resetsAt: 1_000_000 + 3_600_000 });
    expect(accountCandidates('agy', { pool: 'gemini', deps })).toEqual(['a1', 'a3', 'a2']);
    expect(accountCandidates('agy', { pool: 'third-party', deps })).toEqual(['a2', 'a1', 'a3']);

    // 4. a1 整账号额度用完 -> a1 也挪到末尾，且 a2 与 a1 都保留在列表末尾不剔除
    memory.record({ backend: 'agy', accountId: 'a1', resetsAt: 1_000_000 + 3_600_000 });
    expect(accountCandidates('agy', { pool: 'gemini', deps })).toEqual(['a3', 'a2', 'a1']);

    // 5. 全部都额度用完 -> 按原默认优先顺序返回（全部不剔除）
    memory.record({ backend: 'agy', accountId: 'a3', pool: 'gemini', resetsAt: 1_000_000 + 3_600_000 });
    expect(accountCandidates('agy', { pool: 'gemini', deps })).toEqual(['a2', 'a1', 'a3']);
  });

  it('modelForAccount：拿不到列表原样返回，模型在列表中原样返回，不在列表中返回 null', () => {
    const deps: RouteDeps = {
      backendFor: () => null,
      cachedModels: (_backend, accountId) => {
        if (accountId === 'pi-openai') {
          return { models: [{ value: 'gpt-5', displayName: 'GPT-5', efforts: [] }], current: null, at: 1 };
        }
        if (accountId === 'pi-anthropic') {
          return { models: [{ value: 'claude-sonnet-4-6', displayName: 'Sonnet', efforts: [] }], current: null, at: 1 };
        }
        return null;
      },
    };
    const piRoute: SubagentRoute = { backend: 'pi', group: 'pi', model: 'gpt-5', effort: null };
    expect(modelForAccount(piRoute, 'pi-openai', deps)).toBe('gpt-5');
    expect(modelForAccount(piRoute, 'pi-anthropic', deps)).toBeNull();
    expect(modelForAccount(piRoute, 'pi-uncached', deps)).toBe('gpt-5');
    expect(modelForAccount({ ...piRoute, model: null }, 'pi-anthropic', deps)).toBeNull();
  });
});

describe('workspaces 旧版 subagents 迁移与校验', () => {
  it('migrateSubagents：旧 kind=claude / agy / codex / native 及 agents 覆写迁移', () => {
    // 1. kind=claude：转成 group='claude'，agents 覆盖搬成自有路线且缺省字段跟随默认
    expect(
      migrateSubagents({
        accounts: { subagent: { claude: 'subAcc1' } },
        subagents: {
          kind: 'claude',
          native: { model: 'opus', effort: 'high' },
          claude: {
            model: 'sonnet',
            effort: 'medium',
            agents: {
              Explore: { model: 'haiku', effort: null },
              Plan: { model: null, effort: 'max' },
            },
          },
        },
      }),
    ).toEqual({
      mode: 'delegate',
      native: { model: 'opus', effort: 'high' },
      delegate: {
        default: { backend: 'claude', group: 'claude', model: 'sonnet', effort: 'medium' },
        agents: {
          Explore: { backend: 'claude', group: 'claude', model: 'haiku', effort: 'medium' },
          Plan: { backend: 'claude', group: 'claude', model: 'sonnet', effort: 'max' },
        },
      },
    });

    // kind=claude 无 accounts.subagent.claude 时同样转成 group='claude'
    expect(
      migrateSubagents({
        subagents: { kind: 'claude', claude: { model: null, effort: null } },
      }).delegate.default,
    ).toEqual({ backend: 'claude', group: 'claude', model: null, effort: null });

    // 2. kind=agy：agents 覆盖搬成自有路线，转为 group='agy'
    expect(
      migrateSubagents({
        agyAccounts: {
          active: 'agy2',
          list: [
            { id: 'agy1', label: 'A', dir: '/tmp/a', createdAt: 1 },
            { id: 'agy2', label: 'B', dir: '/tmp/b', createdAt: 2 },
          ],
        },
        subagents: {
          kind: 'agy',
          native: { model: 'sonnet', effort: 'medium' },
          agy: {
            model: 'gemini-4-pro',
            effort: 'high',
            agents: {
              Explore: { model: 'gemini-4-flash', effort: 'low' },
            },
          },
        },
      }),
    ).toEqual({
      mode: 'delegate',
      native: { model: 'sonnet', effort: 'medium' },
      delegate: {
        default: { backend: 'agy', group: 'agy', model: 'gemini-4-pro', effort: 'high' },
        agents: {
          Explore: { backend: 'agy', group: 'agy', model: 'gemini-4-flash', effort: 'low' },
        },
      },
    });

    // kind=agy 无 active 时取 list 第一个
    expect(
      migrateSubagents({
        agyAccounts: {
          active: null,
          list: [{ id: 'agyFirst', label: 'A', dir: '/tmp/a', createdAt: 1 }],
        },
        subagents: { kind: 'agy', agy: { model: 'm1', effort: null } },
      }),
    ).toEqual({
      mode: 'delegate',
      native: { model: 'sonnet', effort: 'medium' },
      delegate: { default: { backend: 'agy', group: 'agy', model: 'm1', effort: null } },
    });

    // 3. kind=codex -> 退回原生模式，保留 native 配置
    expect(
      migrateSubagents({
        subagents: {
          kind: 'codex',
          native: { model: 'haiku', effort: 'low' },
          codex: { model: 'gpt-5', effort: 'high' },
        },
      }),
    ).toEqual({
      mode: 'native',
      native: { model: 'haiku', effort: 'low' },
      delegate: { default: null },
    });

    // 4. kind=native -> 原生模式，保留 native 与 native.agents
    expect(
      migrateSubagents({
        subagents: {
          kind: 'native',
          native: { model: 'opus', effort: 'max', agents: { Explore: { model: 'haiku', effort: 'low' } } },
        },
      }),
    ).toEqual({
      mode: 'native',
      native: { model: 'opus', effort: 'max', agents: { Explore: { model: 'haiku', effort: 'low' } } },
      delegate: { default: null },
    });
  });

  it('StateStore 迁移：旧路线 accountId 按实际类型转成 group、写入 delegateDefaultAccounts、toolProfiles 与 accounts.subagent.claude 一起迁移', () => {
    const dir = mkTmp('cosyee-migrate-groups-');
    const apiDir = path.join(dir, 'api1');
    const kiroDir = path.join(dir, 'kiro1');
    const subDir = path.join(dir, 'sub1');
    fs.mkdirSync(apiDir, { recursive: true });
    fs.mkdirSync(kiroDir, { recursive: true });
    fs.mkdirSync(subDir, { recursive: true });
    writeApiConfig(apiDir, { baseUrl: 'https://api.example.com', authType: 'apiKey', apiKey: 'sk-test-1234' });
    writeApiConfig(kiroDir, {
      baseUrl: 'http://127.0.0.1:18080',
      authType: 'authToken',
      apiKey: 'kiro-key',
      kiro: { method: 'builderId', credentialId: 1, keyId: 2 },
    });

    const stateFile = path.join(dir, 'state.json');
    fs.writeFileSync(
      stateFile,
      JSON.stringify({
        accounts: {
          list: [
            { id: 'api1', label: 'API', dir: apiDir, createdAt: 1 },
            { id: 'kiro1', label: 'Kiro', dir: kiroDir, createdAt: 2 },
            { id: 'sub1', label: 'Sub', dir: subDir, createdAt: 3 },
          ],
          active: null,
          mode: 'switch',
          sessions: {},
          subagent: { claude: 'sub1' },
        },
        currentProfile: 'p2',
        toolProfiles: {
          p1: {
            disabledTools: [],
            disabledAgents: [],
            subagents: {
              mode: 'delegate',
              native: { model: 'sonnet', effort: 'medium' },
              delegate: {
                default: { backend: 'claude', accountId: 'kiro1', model: 'sonnet', effort: null },
              },
            },
          },
          p2: {
            disabledTools: [],
            disabledAgents: [],
            subagents: {
              mode: 'delegate',
              native: { model: 'sonnet', effort: 'medium' },
              delegate: {
                default: { backend: 'claude', accountId: 'api1', model: 'opus', effort: 'high' },
                agents: {
                  Explore: { backend: 'agy', accountId: 'agy1', model: 'gemini-4-pro', effort: 'low' },
                },
              },
            },
          },
        },
      }),
    );

    const store = new StateStore(stateFile);
    // 当前快照 p2 的路线已迁移为 group，不再保留 accountId
    expect(store.state.subagents.delegate.default).toEqual({
      backend: 'claude',
      group: 'api',
      model: 'opus',
      effort: 'high',
    });
    expect(store.state.subagents.delegate.agents?.Explore).toEqual({
      backend: 'agy',
      group: 'agy',
      model: 'gemini-4-pro',
      effort: 'low',
    });
    // 历史快照 p1 也一起迁移
    expect(store.state.toolProfiles.p1?.subagents.delegate.default).toEqual({
      backend: 'claude',
      group: 'kiro',
      model: 'sonnet',
      effort: null,
    });
    // 各类型默认账号：p2 的 api1 / agy1、p1 的 kiro1、兜底 subagent.claude 的 sub1 均已迁移
    expect(store.state.delegateDefaultAccounts).toEqual({
      api: 'api1',
      agy: 'agy1',
      kiro: 'kiro1',
      claude: 'sub1',
    });
  });

  it('sanitizeRoute 与 parseSubagents 校验非法输入并忽略废弃的 accountId', () => {
    expect(sanitizeRoute(null)).toBeNull();
    expect(sanitizeRoute([])).toBeNull();
    expect(sanitizeRoute({ backend: 'unknown', group: 'unknown', model: null, effort: null })).toBeNull();
    // 缺少 group（不传 migrate）返回 null
    expect(sanitizeRoute({ backend: 'claude', accountId: 'default', model: null, effort: null })).toBeNull();
    // backend 与 group 不匹配返回 null
    expect(sanitizeRoute({ backend: 'agy', group: 'claude', model: null, effort: null })).toBeNull();
    // 合法 group 忽略 accountId，非法 model/effort 落回 null
    expect(sanitizeRoute({ backend: 'agy', group: 'agy', accountId: 'ignored', model: 'bad model!', effort: 'bogus-effort' })).toEqual({
      backend: 'agy',
      group: 'agy',
      model: null,
      effort: null,
    });

    const valid: SubagentConfig = {
      ...structuredClone(DEFAULT_SUBAGENTS),
      mode: 'delegate',
      delegate: { default: { backend: 'claude', group: 'claude', model: null, effort: null } },
    };
    expect(parseSubagents(valid)).toEqual(valid);
    expect(parseSubagents({ ...valid, mode: 'claude' })).toBeNull();
    expect(parseSubagents({ ...valid, native: { model: 'bad', effort: 'medium' } })).toBeNull();
    expect(parseSubagents({ ...valid, delegate: { default: { backend: 'unknown', group: 'unknown', model: null, effort: null } } })).toBeNull();
    expect(parseSubagents({ ...valid, delegate: { default: { backend: 'agy', group: 'claude', model: null, effort: null } } })).toBeNull();
  });
});

describe('DelegateJobs 按类型路由与续聊隔离', () => {
  it('Explore 路由到 agy 账号 A、Plan 路由到 claude 账号 B；续聊沿用原后端与原账号，不受后续路由变化影响', async () => {
    const cwd = mkTmp('cosyee-jobs-route-');
    const agyRuns: BackendRunOptions[] = [];
    const claudeRuns: BackendRunOptions[] = [];
    const agy = makeFakeBackend('agy', { runs: agyRuns });
    const claude = makeFakeBackend('claude', { runs: claudeRuns });
    const backendFor = (id: string) => (id === 'claude' ? claude : id === 'agy' ? agy : null);
    const savedIds = new Map<string, DelegateIdRecord>();
    const jobs = new DelegateJobs({
      git: noGit,
      ids: {
        saveId: async (id, rec) => { savedIds.set(id, { ...rec }); },
        readId: async (id) => savedIds.get(id) ?? null,
      },
    });
    const scope = { configDir: path.join(cwd, 'cfg'), cwd, disabled: [] as string[] };

    let routes: Record<string, { backend: DelegateBackend; accountId: string; defaults: { model: string | null; effort: 'low' | 'high' | null } }> = {
      Explore: { backend: agy, accountId: 'accA', defaults: { model: 'gemini-4-flash', effort: 'low' } },
      Plan: { backend: claude, accountId: 'accB', defaults: { model: 'opus', effort: 'high' } },
    };

    const ctx = () => ({
      cwd,
      backend: claude,
      backendFor,
      agents: scope,
      route: (agentName: string) => routes[agentName] ?? null,
    });

    // 1. Explore -> agy + routeAccountId=accA
    const rExp = await jobs.callTool(
      'delegate',
      { description: 'explore', prompt: 'find files', agent: 'Explore', run_in_background: false },
      ctx(),
      'tu-exp',
      new AbortController().signal,
    );
    expect(rExp.isError).toBeUndefined();
    expect(agyRuns).toHaveLength(1);
    expect(agyRuns[0]!.routeAccountId).toBe('accA');
    expect(agyRuns[0]!.defaults).toEqual({ model: 'gemini-4-flash', effort: 'low' });
    const expCid = /conversation_id: (dlg_[0-9a-f]{24})/.exec(rExp.content[0].text)![1]!;
    expect(savedIds.get(expCid)).toMatchObject({ backend: 'agy', accountId: 'accA' });

    // 2. Plan -> claude + routeAccountId=accB
    const rPlan = await jobs.callTool(
      'delegate',
      { description: 'plan', prompt: 'make plan', agent: 'Plan', run_in_background: false },
      ctx(),
      'tu-plan',
      new AbortController().signal,
    );
    expect(rPlan.isError).toBeUndefined();
    expect(claudeRuns).toHaveLength(1);
    expect(claudeRuns[0]!.routeAccountId).toBe('accB');
    expect(claudeRuns[0]!.defaults).toEqual({ model: 'opus', effort: 'high' });
    const planCid = /conversation_id: (dlg_[0-9a-f]{24})/.exec(rPlan.content[0].text)![1]!;
    expect(savedIds.get(planCid)).toMatchObject({ backend: 'claude', accountId: 'accB' });

    // 3. 修改路由配置（Explore 改走 claude accC，Plan 改走 agy accD）后，续聊仍沿用原后端与原账号
    routes = {
      Explore: { backend: claude, accountId: 'accC', defaults: { model: 'haiku', effort: 'low' } },
      Plan: { backend: agy, accountId: 'accD', defaults: { model: 'gemini-4-pro', effort: 'high' } },
    };

    await jobs.callTool(
      'delegate_send',
      { conversation_id: expCid, message: 'more explore' },
      ctx(),
      'tu-exp-2',
      new AbortController().signal,
    );
    for (let i = 0; i < 50 && agyRuns.length < 2; i++) await new Promise((r) => setTimeout(r, 10));
    expect(agyRuns).toHaveLength(2);
    expect(agyRuns[1]!.sessionId).toBe('agy-accA-sid');
    expect(agyRuns[1]!.accountId).toBe('accA');
    expect(agyRuns[1]!.routeAccountId).toBeUndefined();
    expect(claudeRuns).toHaveLength(1);

    await jobs.callTool(
      'delegate_send',
      { conversation_id: planCid, message: 'more plan' },
      ctx(),
      'tu-plan-2',
      new AbortController().signal,
    );
    for (let i = 0; i < 50 && claudeRuns.length < 2; i++) await new Promise((r) => setTimeout(r, 10));
    expect(claudeRuns).toHaveLength(2);
    expect(claudeRuns[1]!.sessionId).toBe('claude-accB-sid');
    expect(claudeRuns[1]!.accountId).toBe('accB');
    expect(claudeRuns[1]!.routeAccountId).toBeUndefined();
  });
});

describe('HTTP GET /api/delegate/models 参数透传与校验', () => {
  it('透传 backend / account / refresh / cwd；非法 backend 或 account 返回 400；底层抛错返回 503', async () => {
    const dir = mkTmp('cosyee-http-models-');
    const ws = path.join(dir, 'ws');
    fs.mkdirSync(ws, { recursive: true });
    const store = new StateStore(path.join(dir, 'state.json'));
    const workspaces = new Workspaces(store);
    workspaces.add(ws);

    const calls: { cwd: string; refresh: boolean; backend: string; account: string | null }[] = [];
    let shouldFail = false;

    let port = 0;
    const handler = createHandler({
      port: () => port,
      version: '0.0.0-test',
      webDist: null,
      workspaces,
      sessions: {} as HttpDeps['sessions'],
      manager: {} as HttpDeps['manager'],
      account: { get: async () => null },
      usage: { get: async () => null },
      store,
      previews: {} as HttpDeps['previews'],
      pins: {} as HttpDeps['pins'],
      trash: {} as HttpDeps['trash'],
      pricing: { table: () => ({ source: 'builtin', updatedAt: '', fetchedAt: 0, models: [] }) },
      delegateModels: async (cwd, refresh, backend, account) => {
        calls.push({ cwd, refresh, backend, account });
        if (shouldFail) throw new Error('backend down');
        return { models: [{ value: `${backend}-m1`, displayName: 'M1', efforts: ['low', 'high'] }], current: null, at: 123 };
      },
    });

    const server = http.createServer((req, res) => void handler(req, res));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;
    const base = `http://127.0.0.1:${port}`;

    try {
      // 1. 缺省 backend=agy, account=null, refresh=false
      const r1 = await fetch(`${base}/api/delegate/models?cwd=${encodeURIComponent(ws)}`);
      expect(r1.status).toBe(200);
      expect(await r1.json()).toMatchObject({ models: [{ value: 'agy-m1' }] });
      expect(calls[0]).toEqual({ cwd: path.resolve(ws), refresh: false, backend: 'agy', account: null });

      // 2. 显式 backend=claude, account=acc_1, refresh=1
      const r2 = await fetch(`${base}/api/delegate/models?backend=claude&account=acc_1&refresh=1&cwd=${encodeURIComponent(ws)}`);
      expect(r2.status).toBe(200);
      expect(await r2.json()).toMatchObject({ models: [{ value: 'claude-m1' }] });
      expect(calls[1]).toEqual({ cwd: path.resolve(ws), refresh: true, backend: 'claude', account: 'acc_1' });

      // 3. 非法 backend -> 400
      expect((await fetch(`${base}/api/delegate/models?backend=unknown`)).status).toBe(400);

      // 4. 非法 account -> 400
      expect((await fetch(`${base}/api/delegate/models?backend=agy&account=`)).status).toBe(400);
      expect((await fetch(`${base}/api/delegate/models?backend=agy&account=${encodeURIComponent('bad id')}`)).status).toBe(400);
      expect((await fetch(`${base}/api/delegate/models?backend=agy&account=${encodeURIComponent('../etc')}`)).status).toBe(400);
      expect((await fetch(`${base}/api/delegate/models?backend=agy&account=${'a'.repeat(81)}`)).status).toBe(400);

      // 5. delegateModels 抛错 -> 503
      shouldFail = true;
      const r503 = await fetch(`${base}/api/delegate/models?backend=claude&account=default`);
      expect(r503.status).toBe(503);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await store.idle();
    }
  });
});

describe('AgyBackend / ClaudeBackend accountAvailability', () => {
  it('AgyBackend.accountAvailability：未装 CLI / 账号不存在 / 未登录 / 正常', () => {
    // 1. 未装 CLI
    const noCli = new AgyBackend({ resolve: () => null });
    expect(noCli.accountAvailability('agy1')).toEqual({ ok: false, reason: '未安装 Antigravity CLI' });

    // 2. 无 accounts 注入时只认 default
    const noAccStore = new AgyBackend({ resolve: () => 'fake-agy' });
    expect(noAccStore.accountAvailability('default')).toEqual({ ok: true });
    expect(noAccStore.accountAvailability('agy1')).toEqual({ ok: false, reason: 'Antigravity 账号不存在' });

    // 3. 有 accounts 注入：账号已移除 / 未登录 / 已登录 / 探测中(null)
    const statusMap: Record<string, { exists: boolean; loggedIn: boolean | null }> = {
      okAcc: { exists: true, loggedIn: true },
      probingAcc: { exists: true, loggedIn: null },
      outAcc: { exists: true, loggedIn: false },
    };
    const agy = new AgyBackend({
      resolve: () => 'fake-agy',
      accounts: {
        activeAccount: () => ({ id: 'okAcc', dir: '/tmp/ok' }),
        accountFor: (id) => (statusMap[id]?.exists ? { id, dir: `/tmp/${id}` } : null),
        isAccountLoggedIn: (id) => statusMap[id]?.loggedIn ?? null,
      },
    });
    expect(agy.accountAvailability('missing')).toEqual({ ok: false, reason: 'Antigravity 账号已移除' });
    expect(agy.accountAvailability('outAcc')).toEqual({ ok: false, reason: 'Antigravity 账号未登录' });
    expect(agy.accountAvailability('okAcc')).toEqual({ ok: true });
    expect(agy.accountAvailability('probingAcc')).toEqual({ ok: true });
  });

  it('ClaudeBackend.accountAvailability：未装 CLI / 账号不存在 / 未登录 / 正常', () => {
    const noCli = new ClaudeBackend({ resolve: () => null });
    expect(noCli.accountAvailability('default')).toEqual({ ok: false, reason: '未安装 Claude CLI' });

    const loggedMap: Record<string, boolean | null> = {
      default: true,
      unlogged: false,
      removed: null,
    };
    const claude = new ClaudeBackend({
      resolve: () => 'fake-claude',
      isAccountLoggedIn: (id) => (id in loggedMap ? loggedMap[id]! : null),
    });
    expect(claude.accountAvailability('removed')).toEqual({ ok: false, reason: 'Claude 账号已移除' });
    expect(claude.accountAvailability('unknown')).toEqual({ ok: false, reason: 'Claude 账号已移除' });
    expect(claude.accountAvailability('unlogged')).toEqual({ ok: false, reason: 'Claude 账号未登录' });
    expect(claude.accountAvailability('default')).toEqual({ ok: true });
  });
});

describe('POST /api/delegate-default-account 与默认账号删除回落', () => {
  it('POST 设置默认账号：校验 group/accountId/存在性、落盘、广播、反映在 GET /api/subagents 与账号列表', async () => {
    const dir = mkTmp('cosyee-def-acc-');
    const store = new StateStore(path.join(dir, 'state.json'));
    const workspaces = new Workspaces(store);
    const agyBackend = makeFakeBackend('agy');
    const agyList = [
      { id: 'agy1', label: 'A1', plan: null, loggedIn: true, active: true, isDefault: false, running: 0 },
      { id: 'agy2', label: 'A2', plan: null, loggedIn: true, active: false, isDefault: false, running: 0 },
    ];
    const manager = new Manager({
      dots: {} as never,
      sessions: {} as never,
      delegateBackends: { agy: agyBackend },
      delegateAccounts: () => agyList.map((a) => ({ backend: 'agy' as const, id: a.id, label: a.label, group: 'agy' as const })),
      delegateDefaultAccounts: () => store.state.delegateDefaultAccounts,
      subagents: {
        get: () => store.state.subagents,
        set: (c) => {
          store.state.subagents = structuredClone(c);
          store.save();
        },
      },
    });
    const broadcasts: DelegateAccountGroup[] = [];
    let port = 0;
    const handler = createHandler({
      port: () => port,
      version: '0.0.0-test',
      webDist: null,
      workspaces,
      sessions: {} as HttpDeps['sessions'],
      manager,
      account: { get: async () => null },
      agyAccounts: { list: () => ({ installed: true, list: agyList, login: null }) } as unknown as HttpDeps['agyAccounts'],
      usage: { get: async () => null },
      store,
      previews: {} as HttpDeps['previews'],
      pins: {} as HttpDeps['pins'],
      trash: {} as HttpDeps['trash'],
      pricing: { table: () => ({ source: 'builtin', updatedAt: '', fetchedAt: 0, models: [] }) },
      onDelegateDefaultChanged: (g) => {
        broadcasts.push(g);
        manager.notifySubagents();
      },
    });

    const server = http.createServer((req, res) => void handler(req, res));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;
    const base = `http://127.0.0.1:${port}`;
    const post = (body: unknown) =>
      fetch(`${base}/api/delegate-default-account`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: base },
        body: JSON.stringify(body),
      });

    try {
      // 1. 未设置默认时，GET /api/subagents 列表第一个为默认
      const st0 = (await (await fetch(`${base}/api/subagents`)).json()) as {
        defaultAccounts?: Record<string, string>;
        accounts: { id: string; delegateDefault?: boolean }[];
      };
      expect(st0.defaultAccounts).toEqual({ agy: 'agy1' });
      expect(st0.accounts.find((a) => a.id === 'agy1')?.delegateDefault).toBe(true);
      expect(st0.accounts.find((a) => a.id === 'agy2')?.delegateDefault).toBeUndefined();

      // 2. 设置 agy2 为默认 -> 200，落盘，广播，GET /api/subagents 反映新默认
      const ok = await post({ group: 'agy', accountId: 'agy2' });
      expect(ok.status).toBe(200);
      expect(await ok.json()).toEqual({ ok: true, group: 'agy', accountId: 'agy2', defaultAccounts: { agy: 'agy2' } });
      expect(store.state.delegateDefaultAccounts.agy).toBe('agy2');
      expect(broadcasts).toEqual(['agy']);

      const st1 = (await (await fetch(`${base}/api/subagents`)).json()) as {
        defaultAccounts?: Record<string, string>;
        accounts: { id: string; delegateDefault?: boolean }[];
      };
      expect(st1.defaultAccounts).toEqual({ agy: 'agy2' });
      expect(st1.accounts.find((a) => a.id === 'agy2')?.delegateDefault).toBe(true);
      expect(st1.accounts.find((a) => a.id === 'agy1')?.delegateDefault).toBeUndefined();

      // 3. 删除默认账号 agy2 后清掉默认 -> 回落为列表第一个 agy1
      agyList.splice(1, 1);
      expect(store.clearDelegateDefaultAccount('agy', 'agy2')).toBe(true);
      expect(store.state.delegateDefaultAccounts.agy).toBeUndefined();
      const st2 = (await (await fetch(`${base}/api/subagents`)).json()) as {
        defaultAccounts?: Record<string, string>;
        accounts: { id: string; delegateDefault?: boolean }[];
      };
      expect(st2.defaultAccounts).toEqual({ agy: 'agy1' });
      expect(st2.accounts.find((a) => a.id === 'agy1')?.delegateDefault).toBe(true);

      // 4. 非法参数 -> 400；不存在账号 -> 404
      expect((await post({ group: 'invalid', accountId: 'agy1' })).status).toBe(400);
      expect((await post({ group: 'agy', accountId: 'bad id!' })).status).toBe(400);
      expect((await post({ group: 'agy', accountId: 'missing99' })).status).toBe(404);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await store.idle();
    }
  });

  it('GET /api/subagents/agent-prompt：返回内置代理与磁盘自定义代理正文，无正文代理返回 404', async () => {
    const dir = mkTmp('cosyee-agent-prompt-');
    const projDir = path.join(dir, 'project');
    const customFile = path.join(projDir, '.claude', 'agents', 'my-reviewer.md');
    fs.mkdirSync(path.dirname(customFile), { recursive: true });
    fs.writeFileSync(
      customFile,
      '---\nname: my-reviewer\ndescription: Custom code reviewer\n---\n\nAlways check edge cases carefully.\n',
      'utf8',
    );

    const store = new StateStore(path.join(dir, 'state.json'));
    const workspaces = new Workspaces(store);
    const manager = new Manager({
      dots: {} as never,
      sessions: {} as never,
      subagents: {
        get: () => store.state.subagents,
        set: (c) => {
          store.state.subagents = structuredClone(c);
          store.save();
        },
      },
      accounts: { activeDir: () => path.join(dir, 'claude-home') } as unknown as ConstructorParameters<typeof Manager>[0]['accounts'],
    });
    let port = 0;
    const handler = createHandler({
      port: () => port,
      version: '0.0.0-test',
      webDist: null,
      workspaces,
      sessions: {} as HttpDeps['sessions'],
      manager,
      account: { get: async () => null },
      usage: { get: async () => null },
      store,
      previews: {} as HttpDeps['previews'],
      pins: {} as HttpDeps['pins'],
      trash: {} as HttpDeps['trash'],
      pricing: { table: () => ({ source: 'builtin', updatedAt: '', fetchedAt: 0, models: [] }) },
    });

    const server = http.createServer((req, res) => void handler(req, res));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;
    const base = `http://127.0.0.1:${port}`;

    try {
      // 1. 内置代理（Explore）：200，source 为 builtin，无 path，prompt 非空
      const rBuiltin = await fetch(`${base}/api/subagents/agent-prompt?name=Explore`);
      expect(rBuiltin.status).toBe(200);
      const builtinBody = (await rBuiltin.json()) as { name: string; source: string; path?: string; prompt: string };
      expect(builtinBody.name).toBe('Explore');
      expect(builtinBody.source).toBe('builtin');
      expect(builtinBody.path).toBeUndefined();
      expect(builtinBody.prompt.length).toBeGreaterThan(20);

      // 2. 项目级磁盘自定义代理：200，source 为 projectSettings，path 为定义文件路径，prompt 为正文
      const rCustom = await fetch(
        `${base}/api/subagents/agent-prompt?name=my-reviewer&cwd=${encodeURIComponent(projDir)}`,
      );
      expect(rCustom.status).toBe(200);
      const customBody = (await rCustom.json()) as { name: string; source: string; path?: string; prompt: string };
      expect(customBody.name).toBe('my-reviewer');
      expect(customBody.source).toBe('projectSettings');
      expect(path.resolve(customBody.path!)).toBe(path.resolve(customFile));
      expect(customBody.prompt.trim()).toBe('Always check edge cases carefully.');

      // 3. 原生无正文代理（如 statusline-setup）-> 404
      const rMissing = await fetch(`${base}/api/subagents/agent-prompt?name=statusline-setup`);
      expect(rMissing.status).toBe(404);
      expect(await rMissing.json()).toEqual({ error: '没有可查看的定义正文' });

      // 4. 缺少 name -> 400
      const rBad = await fetch(`${base}/api/subagents/agent-prompt`);
      expect(rBad.status).toBe(400);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await store.idle();
    }
  });
});
