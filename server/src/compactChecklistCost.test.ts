// 压缩前清单、费用估算、PreCompact hook、手动 /compact 两段流程、发送前压缩卡分支、以及配置变更重建带回内容测试。
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BUILTIN_PRICES,
  type ContextUsage,
  type LedgerWindowList,
  type ServerMsg,
  type SessionConfig,
} from '@cosyee/shared';
import { cleanCompactFocus, precompactChecklist } from './claude/compactChecklist.js';
import { estimateCompactCosts, pickSubscriptionUsdPer100 } from './claude/compactCost.js';
import { Manager, type Client, type SessionAccounts } from './claude/manager.js';
import { QueueStore } from './claude/queueStore.js';
import { Runner } from './claude/runner.js';
import { captureInputs } from './claude/startInputs.js';
import { CosyeeMcp, REQUEST_COMPACTION_TOOL } from './delegate/mcp.js';
import { DotState } from './state.js';
import { StopStore } from './stops.js';
import { StateStore } from './workspaces.js';
import { TestStores } from '../test-setup/state-stores.js';

type Json = Record<string, any>;

const SID = '22222222-2222-4222-8222-222222222222';
const CFG: SessionConfig = { model: 'sonnet', effort: 'medium' };
const initFrame = { type: 'system', subtype: 'init', tools: ['Bash', 'Read', 'mcp__cosyee__request_compaction'] };
const resultOk = { type: 'result', subtype: 'success', is_error: false };
const resultErr = { type: 'result', subtype: 'error_during_execution', is_error: true, result: 'boom' };
const compactBoundary = { type: 'system', subtype: 'compact_boundary', compact_metadata: { trigger: 'manual', pre_tokens: 90_000, post_tokens: 12_000 } };

const stores = new TestStores();
let dir = '';
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-ccheck-'));
});
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await stores.close();
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

function userText(frame: Json): string {
  const c = frame?.message?.content;
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) return c.map((b: any) => b?.text ?? '').join('');
  return '';
}

function makeContextUsage(autoCompactThreshold = 100_000, totalTokens = 200_000): ContextUsage {
  return {
    usedTokens: 75_000,
    totalTokens,
    percent: 38,
    untilAutocompact: Math.max(0, autoCompactThreshold - 75_000),
    autoCompactThreshold,
    categories: [],
    deferred: [],
    mcpTools: [],
    skills: [],
    agents: [],
    mcpServers: [],
    at: 1,
  };
}

function makeAccounts(validIds = ['default', 'acc-b']) {
  const valid = new Set(validIds);
  const bindings = new Map<string, string>();
  const api: SessionAccounts & Required<Pick<SessionAccounts, 'boundAccount'>> & { valid: Set<string>; bindings: Map<string, string> } = {
    valid,
    bindings,
    resolve: (sid) => {
      const b = bindings.get(sid);
      if (b && valid.has(b)) return { id: b, dir: b === 'default' ? null : path.join(dir, b) };
      return { id: 'default', dir: null };
    },
    prepare: () => {},
    bind: (sid, account) => { bindings.set(sid, account); },
    unbind: (sid) => { bindings.delete(sid); },
    boundAccount: (sid) => {
      const b = bindings.get(sid);
      return b && valid.has(b) ? b : null;
    },
    validateTarget: (id) => {
      if (!valid.has(id)) return { ok: false, code: 404, error: '账号不存在' };
      return { ok: true, dir: id === 'default' ? null : path.join(dir, id) };
    },
  };
  return api;
}

function makeHarness(opts: {
  now?: () => number;
  withAccounts?: boolean;
  validAccounts?: string[];
  compactSeconds?: number;
  cavemanLevel?: () => 'lite' | 'full' | null;
} = {}) {
  const store = stores.track(new StateStore(path.join(dir, 'state.json')));
  const dots = new DotState(store);
  const queues = new QueueStore(dir);
  const stops = new StopStore(store, opts.now ? { now: opts.now } : undefined);
  const accounts = opts.withAccounts === false ? undefined : makeAccounts(opts.validAccounts);
  const cfgMap = new Map<string, SessionConfig>();
  const configs = {
    get: (id: string) => cfgMap.get(id) ?? null,
    set: (id: string, c: SessionConfig) => { cfgMap.set(id, { ...c }); },
  };
  const sessions = { findCwd: async (id: string) => (id === SID ? dir : null), locate: async () => null, scan: async () => null } as any;
  const writesBySession = new Map<string, Json[]>();
  const runnersBySession = new Map<string, Runner>();
  const spawnCount = new Map<string, number>();

  vi.spyOn(Runner.prototype, 'start').mockImplementation(function (this: any) {
    if (this.proc) return;
    const writes: Json[] = [];
    writesBySession.set(this.sessionId, writes);
    runnersBySession.set(this.sessionId, this);
    spawnCount.set(this.sessionId, (spawnCount.get(this.sessionId) ?? 0) + 1);
    this.proc = {
      pid: spawnCount.get(this.sessionId),
      stdin: {
        writable: true,
        destroyed: false,
        write: (s: string) => writes.push(JSON.parse(s)),
        end: () => {
          queueMicrotask(() => {
            if (!this.closed) this.onClose(0);
          });
        },
      },
    };
    this.closed = false;
    this.intentional = false;
    this.mcp = new CosyeeMcp({
      jobs: this.delegateJobs ?? this.localJobs,
      ctx: () => ({} as any),
      extra: [
        {
          def: REQUEST_COMPACTION_TOOL,
          call: async (args: Record<string, unknown>, meta: { toolUseId?: string }) => this.handleRequestCompaction(args ?? {}, meta),
        },
      ],
    });
    this.startBaseDeny = [];
    this._startSnapshot = { profileId: '', inputs: captureInputs(this.startInputSources()) };
    if (this.probeMode) this._status = 'idle';
    else this.setStatus('starting');
  });

  const msgs: ServerMsg[] = [];
  const client: Client = { send: (m) => msgs.push(m) };

  const manager = new Manager({
    dots,
    sessions,
    configs,
    queues,
    stops,
    ...(accounts ? { accounts } : {}),
    plans: { upsert: () => {}, get: () => undefined, setOrigin: () => {}, setHandoffOrigin: () => {}, setSendOrigin: () => {}, forget: () => {} },
    ...(opts.now ? { now: opts.now } : {}),
    ...(opts.cavemanLevel ? { cavemanLevel: opts.cavemanLevel } : {}),
    sessionDefaults: () => ({ model: 'sonnet', effort: 'medium' }),
    accountModels: { remembered: () => null, defaults: () => ({ model: 'sonnet', effort: 'medium' }) },
    promptCountdown: () => ({ planSeconds: 60, intentSeconds: opts.compactSeconds ?? 30 }),
    priceTable: () => BUILTIN_PRICES,
    timings: { idleMs: 60_000, probeIdleMs: 60_000, interruptKillMs: 2000 },
  });
  manager.addClient(client);

  const startIdle = async (sid = SID, text = 'hello') => {
    manager.handle(client, { t: 'send', sessionId: sid, cwd: dir, isNew: true, text, config: CFG, id: randomUUID() });
    const r = runnersBySession.get(sid)!;
    r.handleMessage(initFrame);
    await Promise.resolve();
    r.handleMessage({ type: 'assistant', message: { content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 1000, output_tokens: 100 } } });
    r.handleMessage(resultOk);
    return r;
  };

  return { manager, client, msgs, queues, accounts, writesBySession, runnersBySession, spawnCount, startIdle };
}

function sendMcpRequestCompaction(r: Runner, focus: string, reqId: string, rpcId: number): void {
  r.handleMessage({
    type: 'control_request',
    request_id: reqId,
    request: {
      subtype: 'mcp_message',
      server_name: 'cosyee',
      message: {
        jsonrpc: '2.0',
        id: rpcId,
        method: 'tools/call',
        params: { name: 'request_compaction', arguments: { focus }, _meta: { toolUseId: `tu_${rpcId}` } },
      },
    },
  });
}

function lastMcpReplyText(writes: Json[], reqId: string): string {
  const f = writes.find((w) => w.type === 'control_response' && w.response?.request_id === reqId);
  const content = f?.response?.response?.mcp_response?.result?.content;
  return Array.isArray(content) ? content.map((c: any) => c.text ?? '').join('') : '';
}

function lastHookReply(writes: Json[], reqId: string): Json | undefined {
  const f = writes.find((w) => w.type === 'control_response' && w.response?.request_id === reqId);
  return f?.response?.response;
}

describe('precompactChecklist 与 cleanCompactFocus', () => {
  it('无纪要写「无」，有纪要按列表渲染；cleanCompactFocus 折叠空白与换行', () => {
    const empty = precompactChecklist([]);
    expect(empty).toContain('【压缩前清单】');
    expect(empty).toContain('当前纪要：无');
    expect(empty).toContain('用户的要求和选择');
    expect(empty).toContain('否决的方案及理由');
    expect(empty).toContain('拿到的 id');
    expect(empty).toContain('实测结论');
    expect(empty).toContain('仍未解决的问题');
    expect(empty).toContain('进度类（某步完成、某任务在跑）');
    expect(empty).toContain('已结束任务的中间状态');
    expect(empty).toContain('被后来决定取代的旧条目（合并为最新一条）');
    expect(empty).toContain('一条只讲一件事，脱离对话也能看懂');
    expect(empty).not.toContain('归档');

    const withItems = precompactChecklist([
      { text: '用 npm 不用 pnpm', at: 1 },
      { text: '文案统一叫纪要', at: 2 },
    ]);
    expect(withItems).toContain('当前纪要：\n- 用 npm 不用 pnpm\n- 文案统一叫纪要');

    expect(cleanCompactFocus('  keep   plan\n\tnext:\r\nstep B  ')).toBe('keep plan next: step B');
    expect(cleanCompactFocus('   \n\t  ')).toBe('');
  });
});

describe('estimateCompactCosts 与 pickSubscriptionUsdPer100', () => {
  it('API 计费返回美元且 percent 为 null', () => {
    const est = estimateCompactCosts({
      table: BUILTIN_PRICES,
      model: 'claude-sonnet-4-6',
      usedTokens: 100_000,
      ttlMs: 5 * 60 * 1000,
      accountKind: 'api',
      allowHandoff: true,
    });
    expect(est.billing).toBe('api');
    expect(est.options.check.usd).toBeGreaterThan(est.options.direct.usd!);
    expect(est.options.direct.usd).toBeGreaterThan(0);
    expect(est.options.handoff?.usd).toBeGreaterThan(0);
    expect(est.options.check.percent).toBeNull();
    expect(est.options.direct.percent).toBeNull();
  });

  it('订阅账号有 usdPer100 时返回百分比（session 优先，其次 weekly）；无 usdPer100 时回落美元', () => {
    const sessionList = {
      windows: [{ current: true, estimate: { usdPer100: 10 } }],
    } as unknown as LedgerWindowList;
    const weeklyList = {
      windows: [{ current: true, estimate: { usdPer100: 100 } }],
    } as unknown as LedgerWindowList;

    expect(pickSubscriptionUsdPer100(sessionList, weeklyList)).toEqual({ value: 10, window: 'session' });
    expect(pickSubscriptionUsdPer100({ windows: [] } as unknown as LedgerWindowList, weeklyList)).toEqual({ value: 100, window: 'weekly' });
    expect(pickSubscriptionUsdPer100(null, null)).toBeNull();

    const withSub = estimateCompactCosts({
      table: BUILTIN_PRICES,
      model: 'claude-sonnet-4-6',
      usedTokens: 100_000,
      ttlMs: 5 * 60 * 1000,
      accountKind: 'subscription',
      usdPer100: { value: 10, window: 'session' },
      allowHandoff: true,
    });
    expect(withSub.billing).toBe('subscription');
    expect(withSub.options.check.percent).toBeGreaterThan(0);
    expect(withSub.options.check.window).toBe('session');
    expect(withSub.options.direct.percent).toBeGreaterThan(0);

    const noSub = estimateCompactCosts({
      table: BUILTIN_PRICES,
      model: 'claude-sonnet-4-6',
      usedTokens: 100_000,
      ttlMs: 5 * 60 * 1000,
      accountKind: 'subscription',
      usdPer100: null,
      allowHandoff: false,
    });
    expect(noSub.billing).toBe('subscription');
    expect(noSub.options.check.percent).toBeNull();
    expect(noSub.options.check.usd).toBeGreaterThan(0);
    expect(noSub.options.handoff).toBeUndefined();
  });

  it('kiro 与第三方未知模型返回 billing=other 且 usd/percent 均为 null', () => {
    const kiro = estimateCompactCosts({
      table: BUILTIN_PRICES,
      model: 'claude-sonnet-4-6',
      usedTokens: 100_000,
      ttlMs: 5 * 60 * 1000,
      accountKind: 'kiro',
      allowHandoff: true,
    });
    expect(kiro.billing).toBe('other');
    expect(kiro.options.check).toEqual({ usd: null, percent: null });
    expect(kiro.options.direct).toEqual({ usd: null, percent: null });
    expect(kiro.options.handoff).toEqual({ usd: null, percent: null });

    const unknown = estimateCompactCosts({
      table: BUILTIN_PRICES,
      model: 'third-party-unknown-xyz',
      usedTokens: 100_000,
      ttlMs: 5 * 60 * 1000,
      accountKind: 'api',
      allowHandoff: false,
    });
    expect(unknown.billing).toBe('other');
    expect(unknown.options.check).toEqual({ usd: null, percent: null });
    expect(unknown.options.handoff).toBeUndefined();
  });
});

describe('Runner：压缩前清单单周期一次 + PreCompact hook', () => {
  it('request_compaction 每周期只发一次清单、后一次 focus 覆盖前一次、compact_boundary 与 interrupt 重置', async () => {
    const h = makeHarness();
    const r = await h.startIdle();
    const writes = h.writesBySession.get(SID)!;
    const mgr = h.manager as any;
    const advisor = mgr.advisorFor(SID);

    // 首次调用返回完整清单 + 结尾提示
    sendMcpRequestCompaction(r, 'first focus', 'rc_1', 1);
    await new Promise((res) => setTimeout(res, 10));
    const reply1 = lastMcpReplyText(writes, 'rc_1');
    expect(reply1).toContain('【压缩前清单】');
    expect(reply1).toContain('完成后以一行状态结束本轮');

    // 同周期第二次调用返回短文案，且以最后一次 focus 为准（空白已折成单空格）
    sendMcpRequestCompaction(r, 'second   focus\nline2', 'rc_2', 2);
    await new Promise((res) => setTimeout(res, 10));
    const reply2 = lastMcpReplyText(writes, 'rc_2');
    expect(reply2).not.toContain('【压缩前清单】');
    expect(reply2).toContain('Compaction scheduled');
    expect(advisor.takeRequest()).toBe('second focus line2');

    // compact_boundary 重置 checklistIssued → 再次调用又下发清单
    r.handleMessage(compactBoundary);
    sendMcpRequestCompaction(r, 'after boundary', 'rc_3', 3);
    await new Promise((res) => setTimeout(res, 10));
    expect(lastMcpReplyText(writes, 'rc_3')).toContain('【压缩前清单】');

    // 运行中被 interrupt 重置 checklistIssued → 再次调用又下发清单
    h.manager.handle(h.client, { t: 'send', sessionId: SID, cwd: dir, isNew: false, text: 'running turn', config: CFG, id: randomUUID() });
    r.interrupt();
    sendMcpRequestCompaction(r, 'after interrupt', 'rc_4', 4);
    await new Promise((res) => setTimeout(res, 10));
    expect(lastMcpReplyText(writes, 'rc_4')).toContain('【压缩前清单】');
  });

  it('PreCompact(auto)：用量无进展时有界拦截、清单 note 只写一次，到放行线后放行，compact_boundary 清标记并移除未送达 note', async () => {
    const h = makeHarness();
    const r = await h.startIdle();
    const writes = h.writesBySession.get(SID)!;
    const mgr = h.manager as any;
    mgr.contextCache.set(SID, makeContextUsage(100_000, 200_000));
    mgr.advisorFor(SID).observeAssistant({ input_tokens: 105_000 }); // < 100_000 + 18_000

    // 首次拦截
    r.handleMessage({
      type: 'control_request',
      request_id: 'pc_1',
      request: { subtype: 'hook_callback', callback_id: 'pre-compact', input: {} },
    });
    const resp1 = lastHookReply(writes, 'pc_1');
    expect(resp1).toEqual({ decision: 'block', reason: 'host will compact after checklist' });
    expect(resp1?.hookSpecificOutput).toBeUndefined();
    const notes1 = mgr.promptStore.read(SID).notes as string[];
    expect(notes1.some((n) => n.includes('【压缩前清单】') && n.includes('上下文已到压缩线'))).toBe(true);

    // CLI 没有产生新用量时只再拦一次，随后放行原生压缩，避免 hook 无限重试
    r.handleMessage({
      type: 'control_request',
      request_id: 'pc_2',
      request: { subtype: 'hook_callback', callback_id: 'pre-compact', input: {} },
    });
    expect(lastHookReply(writes, 'pc_2')).toEqual({});
    expect((mgr.promptStore.read(SID).notes as string[]).filter((n) => n.includes('上下文已到压缩线'))).toHaveLength(1);

    // 同周期涨过放行线：放行，由 CLI 自动压缩
    mgr.advisorFor(SID).observeAssistant({ input_tokens: 118_000 });
    r.handleMessage({
      type: 'control_request',
      request_id: 'pc_2b',
      request: { subtype: 'hook_callback', callback_id: 'pre-compact', input: {} },
    });
    expect(lastHookReply(writes, 'pc_2b')).toEqual({});

    // compact_boundary 清理标记并移除未送达的 preCompactNote
    r.handleMessage(compactBoundary);
    const notesAfterBoundary = mgr.promptStore.read(SID).notes as string[];
    expect(notesAfterBoundary.some((n) => n.includes('上下文已到压缩线'))).toBe(false);

    // 超过 autoAt + 18_000 时直接放行且不加 note
    mgr.contextCache.set(SID, makeContextUsage(100_000, 200_000));
    mgr.advisorFor(SID).observeAssistant({ input_tokens: 120_000 });
    r.handleMessage({
      type: 'control_request',
      request_id: 'pc_3',
      request: { subtype: 'hook_callback', callback_id: 'pre-compact', input: {} },
    });
    expect(lastHookReply(writes, 'pc_3')).toEqual({});
    expect((mgr.promptStore.read(SID).notes as string[]).some((n) => n.includes('上下文已到压缩线'))).toBe(false);
  });
});

describe('Manager：手动 /compact、清单轮失败恢复 held、presend 卡分支、Part D 重建带回', () => {
  it('手动 /compact [focus]：空闲走两段并拼接模型与用户 focus；运行中先排队出队后再走两段', async () => {
    const h = makeHarness();
    const r = await h.startIdle();
    const writes = h.writesBySession.get(SID)!;
    const flush = () => new Promise((res) => setTimeout(res, 10));

    // 1) 空闲时手动 /compact user-focus
    h.manager.handle(h.client, { t: 'send', sessionId: SID, cwd: dir, isNew: false, text: '/compact keep UI', config: CFG, id: randomUUID() });
    await flush();
    let uTexts = writes.filter((w) => w.type === 'user').map(userText);
    expect(uTexts.at(-1)).toMatch(/^【压缩前清单】/);

    // 清单轮里模型调用 request_compaction
    sendMcpRequestCompaction(r, 'model\nfocus', 'rc_m1', 10);
    await flush();
    r.handleMessage(resultOk);
    await flush();

    uTexts = writes.filter((w) => w.type === 'user').map(userText);
    expect(uTexts.at(-1)).toBe('/compact model focus keep UI');
    r.handleMessage(compactBoundary);
    r.handleMessage(resultOk);
    await flush();

    // 2) 运行中手动 /compact：先排队，等当前轮结束后出队走两段
    h.manager.handle(h.client, { t: 'send', sessionId: SID, cwd: dir, isNew: false, text: 'busy turn', config: CFG, id: randomUUID() });
    h.manager.handle(h.client, { t: 'send', sessionId: SID, cwd: dir, isNew: false, text: '/compact after busy', config: CFG, id: randomUUID() });
    await flush();
    // 此时尚未发清单
    uTexts = writes.filter((w) => w.type === 'user').map(userText);
    expect(uTexts.filter((t) => t.startsWith('【压缩前清单】')).length).toBe(1);

    // 当前轮结束 → 出队发清单
    r.handleMessage(resultOk);
    await flush();
    uTexts = writes.filter((w) => w.type === 'user').map(userText);
    expect(uTexts.filter((t) => t.startsWith('【压缩前清单】')).length).toBe(2);
    // 清单轮未调 request_compaction 直接结束 → 用用户 focus 发 /compact
    r.handleMessage(resultOk);
    await flush();
    uTexts = writes.filter((w) => w.type === 'user').map(userText);
    expect(uTexts.at(-1)).toBe('/compact after busy');
  });

  it('清单轮出错时不能卡住：held 消息必须照常投递', async () => {
    let now = 10_000;
    const h = makeHarness({ now: () => now });
    const r = await h.startIdle();
    const writes = h.writesBySession.get(SID)!;
    const flush = () => new Promise((res) => setTimeout(res, 10));
    const mgr = h.manager as any;
    mgr.contextCache.set(SID, makeContextUsage(100_000, 200_000));
    mgr.advisorFor(SID).observeAssistant({ input_tokens: 75_000 });
    now += 6 * 60 * 1000;

    h.manager.handle(h.client, { t: 'send', sessionId: SID, cwd: dir, isNew: false, text: '别把我弄丢', config: CFG, id: randomUUID() });
    const promptMsg = [...h.msgs].reverse().find((m): m is Extract<ServerMsg, { t: 'prompts' }> => m.t === 'prompts' && m.sessionId === SID);
    const card = promptMsg!.items.find((it) => it.kind === 'compact')!;
    h.manager.handle(h.client, { t: 'prompt.reply', sessionId: SID, id: card.id, reply: { kind: 'compactChoice', choice: 'check' } });
    await flush();

    expect(writes.filter((w) => w.type === 'user').map(userText).at(-1)).toMatch(/^【压缩前清单】/);
    // 清单轮报错结束 → 不发 /compact，直接释放并投递 held 消息
    r.handleMessage(resultErr);
    await flush();
    expect(writes.filter((w) => w.type === 'user').map(userText).at(-1)).toBe('别把我弄丢');
  });

  it.each(['待答', '已处理', '读取失败'])('压缩卡先扣住消息，异步补百分比：%s', async state => {
    vi.useFakeTimers();
    const { manager } = makeHarness({ compactSeconds: 5 });
    const mgr = manager as any;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    manager.setCompactPricing({ ledgerWindows: async () => {
      await gate;
      if (state === '读取失败') throw new Error('offline');
      return { windows: [{ current: true, estimate: { usdPer100: 10 } }] } as unknown as LedgerWindowList;
    } });
    const emit = vi.spyOn(mgr, 'emitPrompts');
    const message = { text: '等我选择', id: randomUUID() };
    mgr.openCompactPrompt(SID, dir, { ...CFG, model: 'claude-sonnet-4-6' }, message, { used: 75000, ttlMs: 300000 });
    const entry = mgr.compactPrompts.get(SID);
    expect(entry.held).toEqual([message]);
    expect(entry.prompt.options.check.usd).toBeGreaterThan(0);
    expect(entry.prompt.options.check.percent).toBeNull();
    expect(emit).toHaveBeenCalledOnce();
    if (state === '已处理') mgr.dismissCompactPrompt(SID, false);
    release();
    await vi.advanceTimersByTimeAsync(0);
    if (state === '待答') {
      expect(entry.prompt.options.check.percent).toBeGreaterThan(0);
      expect(emit).toHaveBeenCalledTimes(2);
    } else {
      expect(entry.prompt.options.check.percent).toBeNull();
      expect(emit).toHaveBeenCalledOnce();
    }
    mgr.dismissCompactPrompt(SID, false);
  });

  it('presend 卡片：到点默认执行 check；direct 直接压缩；handoff 携带 held 且启动失败时恢复正常发送并报错', async () => {
    vi.useFakeTimers();
    let now = 10_000;
    const h = makeHarness({ now: () => now, compactSeconds: 5 });
    const r = await h.startIdle();
    await vi.advanceTimersByTimeAsync(10);
    const writes = h.writesBySession.get(SID)!;
    const mgr = h.manager as any;

    // 1) 到点默认执行 check（整理 → 压缩 → 投递 held）
    const beforeCount = writes.filter((w) => w.type === 'user').length;
    mgr.contextCache.set(SID, makeContextUsage(100_000, 200_000));
    mgr.advisorFor(SID).observeAssistant({ input_tokens: 75_000 });
    now += 6 * 60 * 1000;
    h.manager.handle(h.client, { t: 'send', sessionId: SID, cwd: dir, isNew: false, text: '超时默认整理', config: CFG, id: randomUUID() });
    await vi.advanceTimersByTimeAsync(10);
    expect(writes.filter((w) => w.type === 'user').length).toBe(beforeCount);

    await vi.advanceTimersByTimeAsync(5_100);
    expect(writes.filter((w) => w.type === 'user').map(userText).at(-1)).toMatch(/^【压缩前清单】/);
    r.handleMessage(resultOk);
    await vi.advanceTimersByTimeAsync(10);
    expect(writes.filter((w) => w.type === 'user').map(userText).at(-1)).toBe('/compact');
    r.handleMessage(compactBoundary);
    r.handleMessage(resultOk);
    await vi.advanceTimersByTimeAsync(10);
    expect(writes.filter((w) => w.type === 'user').map(userText).at(-1)).toBe('超时默认整理');
    r.handleMessage(resultOk);
    await vi.advanceTimersByTimeAsync(10);

    // 2) handoff 分支：把 held 原文拼进交接指令；当交接失败时恢复为正常发送并给出错误提示
    mgr.contextCache.set(SID, makeContextUsage(100_000, 200_000));
    mgr.advisorFor(SID).observeAssistant({ input_tokens: 75_000 });
    now += 6 * 60 * 1000;
    h.manager.handle(h.client, { t: 'send', sessionId: SID, cwd: dir, isNew: false, text: '交给新会话的消息', config: CFG, id: randomUUID() });
    const promptMsg = [...h.msgs].reverse().find((m): m is Extract<ServerMsg, { t: 'prompts' }> => m.t === 'prompts' && m.sessionId === SID);
    const card = promptMsg!.items.find((it) => it.kind === 'compact')!;

    // 让目标账号失效以触发交接启动失败
    h.accounts!.valid.clear();
    h.manager.handle(h.client, { t: 'prompt.reply', sessionId: SID, id: card.id, reply: { kind: 'compactChoice', choice: 'handoff' } });
    await vi.advanceTimersByTimeAsync(20);

    expect(h.msgs.some((m) => m.t === 'error' && m.message.includes('新会话交接启动失败'))).toBe(true);
    expect(writes.filter((w) => w.type === 'user').map(userText).at(-1)).toBe('交给新会话的消息');
    r.handleMessage(resultOk);
    await vi.advanceTimersByTimeAsync(10);

    // 3) handoff 成功路径：交接指令末尾包含 held 原文，且 held 从队列移除
    h.accounts!.valid.add('default');
    mgr.contextCache.set(SID, makeContextUsage(100_000, 200_000));
    mgr.advisorFor(SID).observeAssistant({ input_tokens: 75_000 });
    now += 6 * 60 * 1000;
    h.manager.handle(h.client, { t: 'send', sessionId: SID, cwd: dir, isNew: false, text: '首条交接消息', config: CFG, id: randomUUID() });
    const promptMsg2 = [...h.msgs].reverse().find((m): m is Extract<ServerMsg, { t: 'prompts' }> => m.t === 'prompts' && m.sessionId === SID);
    const card2 = promptMsg2!.items.find((it) => it.kind === 'compact')!;
    h.manager.handle(h.client, { t: 'prompt.reply', sessionId: SID, id: card2.id, reply: { kind: 'compactChoice', choice: 'handoff' } });
    await vi.advanceTimersByTimeAsync(20);
    const r2 = h.runnersBySession.get(SID)!;
    r2.handleMessage(initFrame);
    await vi.advanceTimersByTimeAsync(20);
    const r2Texts = h.writesBySession.get(SID)!.filter((w) => w.type === 'user').map(userText);
    expect(r2Texts.some((t) => t.includes('新会话首先处理用户这条消息：') && t.includes('首条交接消息'))).toBe(true);
    expect(h.queues.read(SID).filter((q) => q.heldReason === 'compact')).toEqual([]);
  });

  it('Part D：压缩刚结束就配置变更重建（--resume）时，不再补发压缩后带回内容（避免与 SessionStart 的重复）', async () => {
    let now = 10_000;
    let level: 'lite' | 'full' | null = null;
    const h = makeHarness({ now: () => now, cavemanLevel: () => level });
    const r = await h.startIdle();
    const mgr = h.manager as any;

    // 记录一条纪要
    mgr.decisionStore.append(SID, '重建后也不能丢这条纪要');

    // 模拟配置变更 → resetPending = true
    now += 1000;
    (r as any).desiredBaseDeny = ['NotebookEdit'];
    r.markInputsChanged();
    expect(r.resetPending).toBe(true);

    // 模拟 /compact 完成（尚无 post-compact assistant 轮）
    now += 1000;
    r.handleMessage(compactBoundary);
    expect(r.hasPostCompactAssistant).toBe(false);

    // 触发重建
    const rebuilt = mgr.maybeResetRunner(SID, r, dir);
    expect(rebuilt).toBe(true);

    // 不补发：带回内容已由 SessionStart(compact) hook 写进会话记录，--resume 后仍在上下文里
    const notes = (mgr.promptStore.read(SID).notes ?? []) as string[];
    expect(notes.some((n) => n.includes('重建后也不能丢这条纪要'))).toBe(false);
    expect(mgr.pendingInitNotes.get(SID)).toBeUndefined();
  });
});
