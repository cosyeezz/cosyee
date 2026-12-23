import { randomUUID } from 'node:crypto';
import { statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BUILTIN_PRICES, requestCost, type AccountRef, type EngineEvent, type EngineUsage,
  type LedgerAccountKind, type LedgerBackend, type OpenSession,
} from '@cosyee/shared';
import type { LedgerRequest } from '../../ledger/sink.js';
import { RETENTION_MS } from '../../ledger/store.js';
import { LegacyFixture } from '../../usageService/legacy.fixture.js';
import type { DriverEvent, EngineAdapter, EngineDriver } from '../contract.js';
import { fakeAdapter } from '../runtime/fake-adapter.js';
import type { RegistryOptions } from '../runtime/index.js';
import type { Session } from '../runtime/session.js';
import { createHostTestRegistry } from '../runtime/testing.js';
import { createUsageLedger, type UsageIssue, type UsageLedgerOptions } from './usageLedger.js';
import { openOfficialUsageHost } from '../../usageService/host.js';
import { usageDirectory } from '../../usageService/directory.fixture.js';
import { shareDatabase } from '../../usageService/outbox.js';
import { UsageLedgerIndex } from './usageLedgerIndex.js';

const kinds: Record<LedgerBackend, LedgerAccountKind> = {
  claude: 'subscription', codex: 'api', agy: 'subscription', codebuddy: 'subscription',
  pi: 'api', dsh: 'api', kirocli: 'kiro',
};
const ids: Record<LedgerBackend, string> = {
  claude: 'msg_1', codex: 'codex:thread:turn:345', agy: 'agy:s:t:1', codebuddy: 'codebuddy:s:m',
  pi: 'pi:s:response', dsh: 'dsh:m', kirocli: 'kirocli:s:t',
};
const backends = Object.keys(ids) as LedgerBackend[];
const at = 1_800_000_000_001;
const databaseFile = () => join(tmpdir(), 'cosyee-usage-' + randomUUID() + '.sqlite');
const { DatabaseSync }: typeof import('node:sqlite') = createRequire(import.meta.url)('node:sqlite');
const ref = (type: string, accountId: string): AccountRef => ({ machine: 'local', type, accountId });
type Emit = (event: DriverEvent) => void;

function point(requestId: string, patch: Partial<EngineUsage> = {}): EngineUsage {
  return { requestId, at, scope: 'main', input: 13, cacheRead: 19, cacheWrite: 23, cacheWrite1h: 7,
    output: 11, reasoning: 3, ...patch };
}

const dispose: (() => Promise<void>)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const release of dispose.splice(0)) await release();
});

type Listener = NonNullable<RegistryOptions['onEvent']>;

/** also：同一条事件流再交给另一个消费者。 */
function setup(types: string[], hooks: Partial<UsageLedgerOptions> = {}, also?: (registry: UsageLedgerOptions['registry']) => Listener) {
  const channels = new Map<string, Emit>();
  const rows: LedgerRequest[] = [];
  const sources: Parameters<UsageLedgerOptions['record']>[1][] = [];
  const issues: UsageIssue[] = [];
  const store = new LegacyFixture({ path: ':memory:' });
  const adapters = types.map((type): EngineAdapter => {
    const { adapter } = fakeAdapter();
    return { ...adapter, type, async accounts() {
      return (await adapter.accounts()).map(a => ({ ...a, ref: { ...a.ref, type } }));
    } };
  });
  let registry: ReturnType<typeof createHostTestRegistry>;
  const index = hooks.index ?? new UsageLedgerIndex(':memory:');
  const ledger = createUsageLedger({
    index,
    registry: () => registry,
    isUnused: 'empty',
    accountKind: a => a.accountId === 'b' ? 'api' : kinds[a.type as LedgerBackend],
    record(request, source) {
      rows.push(request);
      sources.push(source);
      store.record(request);
    },
    onIssue(code) { issues.push(code); },
    ...hooks,
  });
  const extra = also?.(() => registry);
  registry = createHostTestRegistry(adapters, {
    onEvent(...input) { ledger.onEvent(...input); extra?.(...input); }, database: ':memory:',
  });
  dispose.push(async () => {
    ledger.dispose();
    try { await registry.dispose(); } finally { store.close(); }
  });

  // 只替代会创建工作目录的驱动站点。开户、热切换、事件投递与回滚均走真实 Registry / Session / Store。
  const inventory = async () => ({ tools: [], mcp: [] });
  const driver: EngineDriver = {
    async probe() { return { available: true }; },
    async models() { return ['one', 'two'].map(id => ({ id, label: id, efforts: ['low', 'high'] })); },
    inventory,
    async start(spec, emit) {
      channels.set(spec.sessionId, emit);
      return {
        native: null, inventory,
        async prompt(turn) {
          emit({ kind: 'turn.start', data: { turnId: turn.turnId, startedBy: 'message', startedAt: Date.now(),
            messageIds: turn.messages.map(m => m.messageId) } });
        },
        async configure() { return { model: { effective: 'now' }, effort: { effective: 'now' } }; },
        async reply() { return { ok: false }; },
        async interrupt() { emit({ kind: 'turn.end', data: { outcome: 'interrupted' } }); },
        async close() { emit({ kind: 'exit', data: { reason: 'closed' } }); },
      };
    },
    async release() {},
    async dispose() {},
  };
  vi.spyOn(registry.placement, 'driver').mockImplementation(async account => ({
    driver, paths: undefined, account: { accountId: account.accountId, home: tmpdir(), env: {} },
  }));

  async function open(id = 's', options: Partial<OpenSession> = {}, type = types[0]) {
    const session = await (await registry.get(type)).open({
      sessionId: id, cwd: tmpdir(), model: 'one', effort: 'low', ...options,
    });
    await session.warm();
    return control(session);
  }

  function control(session: Session) {
    const emit: Emit = event => channels.get(session.sessionId)!(event);
    return {
      session, emit,
      async send(messageId = 'm') {
        await session.send({ messageId, content: [{ type: 'text', text: '正文不进账本' }] });
        return session.current.turn!.turnId;
      },
      autonomous(turnId: string) {
        emit({ kind: 'turn.start', data: { turnId, startedAt: at, startedBy: 'engine', messageIds: [] } });
      },
      usage(requestId: string, patch?: Partial<EngineUsage>) {
        emit({ kind: 'usage', data: point(requestId, patch) });
      },
      end() { emit({ kind: 'turn.end', data: { outcome: 'ok' } }); },
    };
  }

  return { adapters, registry, ledger, index, store, rows, sources, issues, channels, open, control };
}

describe('主会话与自动化的账本入口', () => {
  it.each(backends)('%s 标准输入保留后端主键、token 拆分与计费单位', async backend => {
    const f = setup([backend]);
    const c = await f.open();
    const turnId = await c.send();
    const creditOnly = backend === 'kirocli';
    const credit = creditOnly || backend === 'codebuddy';
    const amounts = credit ? [{ unit: 'credit', value: 0.125 }]
      : backend === 'pi' ? [{ unit: 'usd', value: 1.75, estimated: true }] : undefined;
    c.usage(ids[backend], {
      turnId, model: 'measured', amounts,
      ...(creditOnly && { input: null, output: null, reasoning: null, cacheRead: null, cacheWrite: null, cacheWrite1h: null }),
    });
    c.end();
    expect(f.issues).toEqual([]);
    expect(f.store.enabled()).toBe(true);
    expect(f.store.queryRequests()).toEqual([{
      backend, id: ids[backend], at, account: 'a', accountKind: kinds[backend], session: 's',
      layer: 'main', agent: null, toolUseId: null, model: 'measured', effort: 'low',
      input: creditOnly ? 0 : 13, output: creditOnly ? 0 : 11, reasoning: creditOnly ? 0 : 3,
      create5m: creditOnly ? 0 : 16, create1h: creditOnly ? 0 : 7, read: creditOnly ? 0 : 19,
      fast: false, usGeo: false, estimated: false, allocated: false, ...(credit && { credits: 0.125 }),
    }]);
    expect(f.sources).toEqual([{
      sessionId: 's', epoch: c.session.stream.epoch, seq: expect.any(Number), turnId, scope: 'main',
      requestId: ids[backend], amounts,
      ...(creditOnly && { unknown: ['input', 'write', 'read', 'output', 'reasoning'] }),
    }]);
  });

  it.each(backends)('%s 自动化只交付一次，沿用原后端分类和委派短 id 规则', async backend => {
    const f = setup([backend]);
    const c = await f.open('job', { kind: 'automation' });
    await c.send();
    c.usage('short');
    c.usage('prefix:long');
    c.end();
    const layer = backend === 'claude' ? 'main' : 'delegate';
    expect(f.rows.map(r => [r.layer, r.session, r.id])).toEqual([
      [layer, 'job', backend === 'claude' ? 'short' : backend + ':job:short'],
      [layer, 'job', 'prefix:long'],
    ]);
  });

  it.each([
    ['delegate', false], ['oneshot', false], ['oneshot', true], ['chat', true],
    ['automation', true], ['future', false],
  ] as const)('%s ephemeral=%s 不抢其他来源的账', async (kind, ephemeral) => {
    const accountKind = vi.fn(() => 'api' as const);
    const f = setup(['claude'], { accountKind });
    const c = await f.open('skip', { kind, ephemeral });
    c.emit({ kind: 'compaction', data: { phase: 'running', trigger: 'manual' } });
    c.usage('idle-compact', { scope: 'compaction' });
    c.emit({ kind: 'compaction', data: { phase: 'done', trigger: 'manual' } });
    await c.send();
    c.usage('main');
    c.usage('child', { scope: 'subagent', toolUseId: 'tool' });
    c.usage('compact', { scope: 'compaction' });
    c.end();
    expect(f.rows).toEqual([]);
    expect(accountKind).not.toHaveBeenCalled();
    expect(f.issues).toEqual([]);
    expect(f.ledger.sizes()).toEqual({ turns: 0, keys: 0 });
  });

  it('未登记的账本后端不回退、不读取计费账号', async () => {
    const accountKind = vi.fn(() => 'subscription' as const);
    const f = setup(['other'], { accountKind });
    const c = await f.open();
    await c.send();
    c.usage('msg');
    expect(f.issues).toContain('unknown-backend');
    expect(accountKind).not.toHaveBeenCalled();
    expect(f.rows).toEqual([]);
  });

  it('忽略原始消息、委派合成帧和合成用量，绝不从事件扩展读取账号及价格字段', async () => {
    const f = setup(['claude'], { metadata: s => s.requestId === 'hidden' ? { synthetic: true } : undefined });
    const c = await f.open();
    await c.send();
    for (const data of [
      { type: 'assistant', message: { id: 'msg', usage: { input_tokens: 10 } } },
      { type: 'system', subtype: 'cosyee_usage', parent_tool_use_id: 'd', usage: point('fake') },
      { type: 'result', model_usage_since_last_result: { one: { inputTokens: 100 } } },
      { type: 'rate_limit_event' },
    ]) c.emit({ kind: 'message', data });
    for (const scope of ['main', 'subagent', 'compaction'] as const) {
      c.usage(scope, { scope, model: '<synthetic>' });
    }
    c.usage('hidden');
    c.emit({ kind: 'usage', data: Object.assign(point('real', { estimated: true }), {
      accountId: 'b', account: ref('claude', 'b'), accountKind: 'api', effort: 'high',
      fast: true, allocated: true, usGeo: true, ledgerId: 'msg', agent: 'injected', body: '正文不进账本',
    }) });
    expect(f.rows).toHaveLength(1);
    expect(f.rows[0]).toMatchObject({ id: 'real', account: 'a', accountKind: 'subscription', effort: 'low',
      fast: false, usGeo: false, agent: null, estimated: true });
    expect(f.rows[0].allocated).toBeUndefined();
    expect(JSON.stringify([f.rows, f.sources])).not.toContain('正文不进账本');
  });
});

describe('同主键的账本修正', () => {
  it('Agy 仅可信分摊可替换临时估算，迟到临时估算不能盖回，最终精确值优先', async () => {
    let allocated = false;
    const f = setup(['agy'], { metadata: () => ({ allocated }) });
    const c = await f.open();
    const turnId = await c.send();
    const id = ids.agy;
    c.usage(id, { turnId, input: 900, estimated: true });
    allocated = true;
    c.usage(id, { turnId, input: 25, estimated: true, cacheWrite: 3, cacheWrite1h: 8 });
    allocated = false;
    c.usage(id, { turnId, input: 998, estimated: true });
    expect(f.rows.map(r => r.allocated)).toEqual([undefined, true, undefined]);
    expect(f.store.queryRequests()).toMatchObject([{ input: 25, estimated: true, allocated: true, create5m: 0, create1h: 3 }]);
    c.usage(id, { turnId, input: 4, estimated: false });
    expect(f.store.queryRequests()).toMatchObject([{ input: 4, estimated: false }]);
  });

  it('Dsh settle 与迟到估算共用旧 id，精确值和后续最大输出生效', async () => {
    const f = setup(['dsh']);
    const c = await f.open();
    const turnId = await c.send();
    c.usage(ids.dsh, { input: 901, output: null, estimated: true });
    c.end();
    c.usage(ids.dsh, { turnId, input: 4, output: 5, estimated: false });
    c.usage(ids.dsh, { turnId, input: 2, output: 9 });
    c.usage(ids.dsh, { turnId, input: 999, output: 100, estimated: true });
    expect(f.store.queryRequests()).toMatchObject([{ id: 'dsh:m', input: 4, output: 9, estimated: false }]);
  });

  it('Claude 可信 message.id、fast 与美国地域留在后续修正，按原价格表核算', async () => {
    let initial = true;
    const f = setup(['claude'], { metadata: () =>
      initial ? { ledgerId: 'msg_1', fast: true, usGeo: true } : undefined });
    const c = await f.open();
    await c.send();
    c.usage('req_1', { model: 'claude-opus-5' });
    initial = false;
    c.usage('req_1', { output: 14, model: 'other', at: at + 42 });
    expect(f.rows.map(r => [r.id, r.at, r.fast, r.usGeo])).toEqual([
      ['msg_1', at, true, true], ['msg_1', at, true, true],
    ]);
    const rows = f.store.queryRequests();
    expect(rows).toHaveLength(1);
    const r = rows[0];
    const cost = requestCost(BUILTIN_PRICES, { ...r, model: r.model!, create: r.create5m + r.create1h });
    expect(cost?.input).toBeCloseTo(13 * 10 * 1.1 / 1e6, 12);
    expect(cost?.write).toBeCloseTo((16 * 12.5 + 7 * 20) * 1.1 / 1e6, 12);
    expect(cost?.read).toBeCloseTo(19 * 1.1 / 1e6, 12);
    expect(cost?.output).toBeCloseTo(14 * 50 * 1.1 / 1e6, 12);
  });
});

describe('开轮快照与请求归属', () => {
  it('换号和热改模型后，迟到首点用开轮快照，无轮号同 id 修正用首次归属', async () => {
    const calls: AccountRef[] = [];
    const f = setup(['codex'], { accountKind(a) {
      calls.push(a);
      return a.accountId === 'a' ? 'subscription' : 'api';
    } });
    const c = await f.open();
    const first = await c.send();
    c.usage('known', { model: 'measured', turnId: first });
    await c.session.configure({ model: 'two', effort: 'high' });
    c.usage('during', { turnId: first });
    const old = f.channels.get('s')!;
    const changed = await c.session.configure({ account: ref('codex', 'b') });
    expect(changed.fields.account?.actual).toBe('b');
    old({ kind: 'usage', data: point('old-driver') });
    c.usage('ambiguous');
    const next = await c.send('new');
    c.usage('known', { at: at + 1, model: 'two', output: 45 });
    c.usage('late-first', { turnId: first });
    c.usage('new', { turnId: next });
    expect(calls).toEqual([ref('codex', 'a'), ref('codex', 'b')]);
    expect(f.issues).toEqual(['missing-turn']);
    expect(f.rows.map((r, i) =>
      [r.id, r.account, r.accountKind, r.model, r.effort, r.output, f.sources[i].turnId])).toEqual([
      ['known', 'a', 'subscription', 'measured', 'low', 11, first],
      ['during', 'a', 'subscription', 'one', 'low', 11, first],
      ['known', 'a', 'subscription', 'measured', 'low', 45, first],
      ['late-first', 'a', 'subscription', 'one', 'low', 11, first],
      ['new', 'b', 'api', 'two', 'high', 11, next],
    ]);
    expect(f.store.queryRequests({ account: 'b' }).map(r => r.id)).toEqual(['new']);
  });

  it('自主轮保留原生子调用身份和强度，不下推主模型，拒绝换父工具、换 scope 或换显式回合', async () => {
    const f = setup(['claude'], { metadata: src =>
      src.toolUseId === 'child-1' ? { agent: 'review', effort: 'high' } : undefined });
    const c = await f.open();
    c.autonomous('first');
    c.usage('child', { scope: 'subagent', toolUseId: 'child-1', model: 'small' });
    c.usage('anonymous', { scope: 'subagent', toolUseId: 'child-2' });
    c.end();
    c.autonomous('second');
    c.usage('child', { scope: 'subagent', turnId: 'first', model: 'wrong', output: 42 });
    c.usage('child', { scope: 'subagent', toolUseId: 'other', output: 99 });
    c.usage('child', { scope: 'main', output: 99 });
    c.usage('child', { scope: 'subagent', turnId: 'second', output: 99 });
    c.usage('main');
    expect(f.rows.map(r => [r.id, r.layer, r.agent, r.toolUseId, r.model, r.effort, r.output])).toEqual([
      ['child', 'native', 'review', 'child-1', 'small', 'high', 11],
      ['anonymous', 'native', null, 'child-2', null, null, 11],
      ['child', 'native', 'review', 'child-1', 'small', 'high', 42],
      ['main', 'main', null, null, 'one', 'low', 11],
    ]);
    expect(f.issues).toEqual(['key-conflict', 'key-conflict', 'key-conflict']);
    expect(f.sources[2]).toMatchObject({ turnId: 'first', toolUseId: 'child-1' });
  });

  it('Pi 轮内压缩、空闲压缩和换号后手动压缩分开归属，终态与关闭撤销无轮号快照', async () => {
    const f = setup(['pi']);
    const c = await f.open();
    function compact(phase: 'running' | 'done' | 'failed') {
      c.emit({ kind: 'compaction', data: { phase, trigger: 'manual' } });
    }
    compact('running');
    c.usage('idle', { scope: 'compaction' });
    compact('done');
    c.usage('orphan', { scope: 'compaction' });
    const turnId = await c.send();
    c.usage('inside', { scope: 'compaction', turnId });
    c.end();
    await c.session.configure({ account: ref('pi', 'b'), model: 'two', effort: 'high' });
    compact('running');
    await c.session.configure({ model: 'one', effort: 'low' });
    compact('running');
    c.usage('manual', { scope: 'compaction', amounts: [{ unit: 'usd', value: 0.42 }] });
    compact('failed');
    c.usage('after-failed', { scope: 'compaction' });
    compact('running');
    await c.session.close();
    await c.session.warm();
    c.usage('after-close', { scope: 'compaction' });
    c.usage('manual', { scope: 'compaction', output: 21 });
    expect(f.rows.map((r, i) => [r.id, r.layer, r.account, r.model, r.effort, f.sources[i].turnId])).toEqual([
      ['idle', 'main', 'a', 'one', 'low', undefined],
      ['inside', 'main', 'a', 'one', 'low', turnId],
      ['manual', 'main', 'b', 'two', 'high', undefined],
      ['manual', 'main', 'b', 'two', 'high', undefined],
    ]);
    expect(f.sources.map(s => s.scope)).toEqual(Array(4).fill('compaction'));
    expect(f.issues).toEqual(['missing-turn', 'missing-turn', 'missing-turn']);
  });

  it('缺少已核验的计费类型时拒写，同绑定可修复，跨关闭不按当前目录重算', async () => {
    let available = false;
    const f = setup(['claude'], { accountKind() {
      if (!available) throw new Error('不可暴露的异常');
      return 'kiro';
    } });
    const c = await f.open();
    const first = await c.send();
    c.usage('fix');
    expect(f.rows).toHaveLength(0);
    available = true;
    c.usage('fix', { turnId: first, at: at + 1, output: 20 });
    c.end();
    available = false;
    const missing = await c.send('lost');
    c.usage('unresolved');
    await c.session.configure({ account: ref('claude', 'b') });
    available = true;
    c.usage('unresolved', { turnId: missing, output: 30 });
    await c.send('ok');
    c.usage('fresh');
    expect(f.rows.map(r => [r.id, r.at, r.account, r.accountKind])).toEqual([
      ['fix', at, 'a', 'kiro'], ['fresh', at, 'b', 'kiro'],
    ]);
    expect(f.issues).toEqual(Array(5).fill('missing-account'));
  });

  it('账号查无记录不能默认按订阅记账，失败期间的可信价格标志保留到修复帧', async () => {
    let enabled = false;
    const f = setup(['claude'], {
      accountKind: () => enabled ? 'api' : undefined,
      metadata: () => enabled ? undefined : { fast: true, usGeo: true },
    });
    const c = await f.open();
    await c.send();
    c.usage('delayed');
    expect(f.rows).toEqual([]);
    enabled = true;
    c.usage('delayed');
    expect(f.rows).toMatchObject([{ accountKind: 'api', fast: true, usGeo: true }]);
  });

  it('无轮号且无开轮记录的输入不套用后续账号，已存在但未完成的持久轮也不猜', async () => {
    const f = setup(['claude']);
    const c = await f.open();
    f.registry.store.start('s', { turnId: 'unfinished', startedBy: 'engine', startedAt: at, messageIds: [] });
    c.usage('orphan');
    c.usage('old', { turnId: 'unfinished' });
    expect(f.registry.store.hasInflight('s', 'unfinished')).toBe(true);
    await c.send();
    c.usage('orphan');
    c.usage('old');
    c.usage('new');
    expect(f.rows.map(r => r.id)).toEqual(['new']);
    expect(f.issues).toEqual(['missing-turn', 'missing-turn', 'expired-key', 'expired-key']);
  });
});

describe('本机身份与代次', () => {
  it('按后端隔离相同 id，同后端跨会话、旧消息别名和宿主已占主键一律拒写', async () => {
    const checked: string[] = [];
    const f = setup(['claude', 'pi'], {
      isUnused(backend, id) { checked.push(backend + ':' + id); return id !== 'occupied'; },
      metadata: src => src.requestId.startsWith('alias') ? { ledgerId: 'message' } : undefined,
    });
    const a = await f.open('a');
    const b = await f.open('b', { account: ref('claude', 'b') });
    const p = await f.open('other', {}, 'pi');
    await a.send();
    await b.send();
    await p.send();
    a.usage('same');
    b.usage('same');
    p.usage('same');
    b.usage('occupied');
    a.usage('alias1');
    b.usage('alias2');
    b.usage('message');
    a.usage('alias1', { output: 22 });
    expect(checked).toEqual(['claude:same', 'pi:same', 'claude:occupied', 'claude:alias1', 'claude:message']);
    expect(f.rows.map(r => [r.backend, r.session, r.id])).toEqual([
      ['claude', 'a', 'same'], ['pi', 'other', 'same'], ['claude', 'a', 'message'], ['claude', 'a', 'message'],
    ]);
    expect(f.issues).toEqual(Array(4).fill('key-conflict'));
  });

  it('重开后旧 epoch 的回调和历史回合均无权写入，删除后同名会话不能重占旧主键', async () => {
    const f = setup(['claude']);
    const a = await f.open();
    const turnId = await a.send();
    a.usage('original');
    const oldEvent = await lastEvent(a.session);
    a.end();
    await f.registry.unregister('claude');
    f.registry.register(f.adapters[0]);
    const reopened = await f.registry.session('s');
    expect(reopened.stream.epoch).not.toBe(oldEvent.epoch);
    const b = f.control(reopened);
    await b.send('next');
    f.ledger.onEvent('s', { ...oldEvent, seq: reopened.stream.seq });
    b.usage('original');
    b.usage('first-seen-late', { turnId });
    b.usage('resumed');
    const beforeDelete = await lastEvent(reopened);
    await reopened.remove();
    f.ledger.onEvent('s', beforeDelete);
    expect(f.registry.peekLocal('s')).toBeUndefined();
    const c = await f.open('s', { account: ref('claude', 'b') });
    await c.send();
    f.ledger.onEvent('s', { ...beforeDelete, seq: c.session.stream.seq });
    c.usage('resumed');
    c.usage('new-owner');
    expect(f.rows.map(r => [r.id, r.account])).toEqual([['original', 'a'], ['resumed', 'a'], ['new-owner', 'b']]);
    expect(f.issues).toEqual(['invalid-session', 'key-conflict', 'missing-turn', 'invalid-session',
      'invalid-session', 'key-conflict']);
  });

  it('拒绝异机、会话号不一致、未发布序号和已释放句柄，不污染合法游标', async () => {
    const f = setup(['pi']);
    const c = await f.open();
    const turnId = await c.send();
    const session = c.session;
    c.emit({ kind: 'phase', data: { phase: 'tool-running' } });
    const fake: EngineEvent = {
      sessionId: 's', seq: session.stream.seq, epoch: session.stream.epoch, kind: 'usage',
      data: point('fabricated'), ts: at, v: 1, turnId,
    };
    f.ledger.onEvent('s', { ...fake, sessionId: 'wrong' });
    f.ledger.onEvent('s', { ...fake, epoch: 'wrong' });
    f.ledger.onEvent('s', { ...fake, v: 2 as 1 });
    f.ledger.onEvent('s', { ...fake, seq: 0 });
    f.ledger.onEvent('s', { ...fake, seq: session.stream.seq + 30 });
    f.ledger.onEvent('s', { ...fake, seq: 2.5 });
    const original = session.record.account;
    session.record.account = { ...original, machine: 'remote' };
    try { c.usage('remote'); } finally { session.record.account = original; }
    session.record.account = { ...original, type: 'claude' };
    try { c.usage('mismatched'); } finally { session.record.account = original; }
    session.record.account = { ...original, accountId: ' ' };
    try { c.usage('missing'); } finally { session.record.account = original; }
    c.usage('good');
    await session.close();
    session.egress({ state: 'ok', mode: 'direct' });
    f.ledger.onEvent('s', { ...fake, seq: session.stream.seq });
    expect(f.rows.map(r => r.id)).toEqual(['good']);
    expect(f.issues).toEqual(Array(10).fill('invalid-session'));
  });

  it('异常元数据和主键查询拒写，诊断只含游标，后续新请求仍可写', async () => {
    const faults: unknown[] = [];
    const f = setup(['claude'], {
      metadata(src) {
        if (src.requestId === 'unreadable') throw new Error('不外传');
        if (src.requestId === 'invalid') return { ledgerId: '' };
      },
      isUnused(_, id) {
        if (id === 'conflict') throw new Error('不外传');
        return true;
      },
      onIssue(issue, cursor) { faults.push([issue, cursor]); throw new Error('不外传'); },
    });
    const c = await f.open();
    await c.send();
    const seq = c.session.stream.seq;
    const log = vi.fn();
    f.registry.options.log = log;
    c.usage('unreadable');
    c.usage('invalid');
    c.usage('conflict');
    c.usage('ok');
    expect(f.rows.map(r => r.id)).toEqual(['ok']);
    expect(faults).toEqual(['metadata-error', 'key-conflict', 'metadata-error'].map((code, i) => [
      code, { sessionId: 's', epoch: c.session.stream.epoch, seq: seq + 1 + i },
    ]));
    expect(log).not.toHaveBeenCalled();
  });

  it('无效数值、错误层级、空主键和异常金额不产生坏账', async () => {
    const f = setup(['codebuddy']);
    const c = await f.open();
    await c.send();
    const patches: Partial<EngineUsage>[] = [
      { requestId: '  ' }, { at: NaN }, { input: -1 }, { cacheWrite: 2.5 }, { reasoning: Infinity },
      { amounts: [{ unit: 'credit', value: -1 }] }, { scope: 'fake' as EngineUsage['scope'] },
    ];
    for (const [i, patch] of patches.entries()) c.usage('r' + i, patch);
    c.usage('empty', { input: null, output: null, reasoning: null, cacheRead: null, cacheWrite: null, cacheWrite1h: null });
    c.usage('valid', { cacheWrite: null, cacheWrite1h: null });
    expect(f.issues).toEqual(Array(patches.length).fill('invalid-usage'));
    expect(f.rows.map(r => r.id)).toEqual(['valid']);
  });

  it('损坏首点换号后不按新账号接收，无效修正也不能覆盖已有归属', async () => {
    const f = setup(['codex']);
    const c = await f.open();
    await c.send();
    c.usage('broken', { output: -5 });
    c.usage('known');
    c.usage('known', { cacheWrite: -1 });
    await c.session.configure({ account: ref('codex', 'b') });
    await c.send('again');
    c.usage('broken');
    c.usage('known', { output: 16 });
    expect(f.rows.map(r => [r.id, r.account, r.output])).toEqual([['known', 'a', 11], ['known', 'a', 16]]);
    expect(f.issues).toEqual(['invalid-usage', 'invalid-usage', 'expired-key']);
  });

  it('冷启动宿主核对既有主键，拒绝覆盖旧账本或复用其他来源的 id', async () => {
    const f = setup(['claude'], {
      isUnused: (backend, id) => backend === 'claude' && id !== 'legacy' && id !== 'title:old',
    });
    const c = await f.open();
    await c.send();
    c.usage('legacy');
    c.usage('title:old');
    c.usage('fresh');
    expect(f.issues).toEqual(['key-conflict', 'key-conflict']);
    expect(f.rows.map(r => r.id)).toEqual(['fresh']);
  });
});

async function lastEvent(session: Session) {
  const events = session.events({ epoch: session.stream.epoch, seq: session.stream.seq - 1 });
  try {
    const item = await events.next();
    if (item.done) throw new Error('事件缺失');
    return item.value;
  } finally { await events.return(undefined); }
}

describe('提交、重放与错误隔离', () => {
  it('提交后同步可读，记录器重入并抛错仍保持顺序，同序号重放不重投', async () => {
    const order: string[] = [];
    let reentered = false;
    let reenter!: () => void;
    let current!: EngineEvent;
    const trace: EngineEvent[] = [];
    const f = setup(['claude'], {
      record(r) {
        const page = f.registry.store.page('s', { turns: 1 });
        const turns = page.turns as { usage?: EngineUsage[] }[] | undefined;
        order.push('record:' + r.id + ':' + turns?.[0]?.usage?.at(-1)?.requestId);
        if (r.id === 'outer' && !reentered) {
          reentered = true;
          f.ledger.onEvent('s', structuredClone(current));
          reenter();
          order.push('outer-done');
          throw new Error('写后故障');
        }
      },
      onIssue(code) { order.push(code); throw new Error('诊断故障'); },
    });
    f.registry.options.onEvent = (id, event) => {
      current = event;
      trace.push(event);
      f.ledger.onEvent(id, event);
    };
    const c = await f.open();
    await c.send();
    reenter = () => c.usage('inner');
    c.usage('outer');
    expect(order).toEqual(['record:outer:outer', 'outer-done', 'record-error', 'record:inner:inner']);
    c.end();
    for (const event of trace) f.ledger.onEvent('s', structuredClone(event));
    f.ledger.onEvent('s', await lastEvent(c.session));
    await c.send('again');
    c.usage('third');
    expect(order).toEqual(['record:outer:outer', 'outer-done', 'record-error', 'record:inner:inner',
      'record:third:third']);
  });

  it('旧窗口重放未落库的开轮和用量不能入账', async () => {
    const f = setup(['codex']);
    const c = await f.open();
    c.emit({ kind: 'phase', data: { phase: 'tool-running' } });
    c.emit({ kind: 'phase', data: { phase: 'tool-running' } });
    const seq = c.session.stream.seq;
    const common = { v: 1 as const, sessionId: 's', epoch: c.session.stream.epoch, ts: at, turnId: 'aborted' };
    f.ledger.onEvent('s', { ...common, seq: seq - 1, kind: 'turn.start',
      data: { turnId: 'aborted', startedAt: at, startedBy: 'engine', messageIds: [] } });
    f.ledger.onEvent('s', { ...common, seq, kind: 'usage', data: point('uncommitted') });
    expect(f.issues).toEqual(['missing-turn', 'missing-turn']);
    expect(f.rows).toEqual([]);
    // 缺轮的请求键保留空归属，不能由后续轮次认领。
    expect(f.ledger.sizes()).toEqual({ keys: 1, turns: 0 });
  });

  it('开轮事务内嵌用量后回滚，不发布开轮且重放窗口中的用量不能入账', async () => {
    const f = setup(['codex']);
    const c = await f.open();
    const { store } = f.registry;
    const before = c.session.stream.seq;
    const original = store.transaction.bind(store);
    const spy = vi.spyOn(store, 'transaction').mockImplementationOnce(work => original(() => {
      work();
      c.usage('uncommitted');
      throw new Error('rollback');
    }));
    try { expect(() => c.autonomous('aborted')).toThrow('rollback'); }
    finally { spy.mockRestore(); }
    try {
      expect(store.hasTurn('s', 'aborted')).toBe(false);
      expect(f.ledger.sizes()).toEqual({ keys: 0, turns: 0 });
      expect(f.rows).toEqual([]);
      const events = c.session.events({ epoch: c.session.stream.epoch, seq: before });
      const seen: string[] = [];
      for await (const event of events) {
        seen.push(event.kind);
        f.ledger.onEvent('s', event);
        if (event.seq === c.session.stream.seq) break;
      }
      expect(seen).toEqual(['usage']);
      expect(f.rows).toEqual([]);
      expect(f.issues).toEqual(['missing-turn']);
    } finally {
      // 注入的外层回滚留下内存中的活动轮。仅在验证后补回测试库轮记录，供 Store.end 正常收尾。
      const turn = c.session.current.turn;
      if (turn?.turnId === 'aborted' && !store.hasTurn('s', turn.turnId)) store.start('s', turn);
    }
    c.end();
    await c.send();
    c.usage('ok');
    expect(f.rows.map(r => r.id)).toEqual(['ok']);
  });

  it('用量事务本身失败不投递，重报在成功提交后交付一次', async () => {
    const f = setup(['codex']);
    const c = await f.open();
    await c.send();
    const { store } = f.registry;
    const original = store.transaction.bind(store);
    const spy = vi.spyOn(store, 'transaction').mockImplementationOnce(work => original(() => {
      work();
      throw new Error('rollback');
    }));
    try { expect(() => c.usage('retry')).toThrow('rollback'); }
    finally { spy.mockRestore(); }
    expect(store.page('s', {}).turns?.[0]).not.toHaveProperty('usage');
    expect(f.rows).toEqual([]);
    c.usage('retry');
    expect(f.rows.map(r => r.id)).toEqual(['retry']);
  });

  it('宿主同步读取元数据时跨会话重入，相同主键只能由先到的请求占用', async () => {
    let nested!: () => void;
    const f = setup(['claude'], {
      metadata(src) {
        if (src.sessionId === 'first') nested();
        return {};
      },
    });
    const a = await f.open('first');
    const b = await f.open('second', { account: ref('claude', 'b') });
    await a.send();
    await b.send();
    nested = () => b.usage('same');
    a.usage('same');
    expect(f.rows.map(r => [r.id, r.session, r.account])).toEqual([['same', 'first', 'a']]);
    expect(f.issues).toHaveLength(1);
  });
});

describe('有界缓存与补充元数据', () => {
  const bufferPrototype: Buffer = Buffer.prototype;

  it('六位全命中时新键仍须核对精确占用，忙会话不能使其他会话的新键饱和拒写', async () => {
    const f = setup(['pi'], { cacheLimit: 2 });
    const busy = await f.open('busy');
    const fresh = await f.open('fresh');
    await busy.send();
    await fresh.send();
    // 仅在同步发点窗口让旧位图的六次读数相同，确定性模拟所有候选均命中。
    const bits = vi.spyOn(bufferPrototype, 'readUInt32LE').mockImplementation((offset = 0) => offset);
    try {
      for (let i = 0; i < 24; i++) busy.usage('seed-' + i);
      fresh.usage('new');
    } finally { bits.mockRestore(); }
    expect(f.issues).toEqual([]);
    expect(f.rows).toHaveLength(25);
    expect(f.rows.at(-1)).toMatchObject({ session: 'fresh', id: 'new' });
    expect(f.ledger.sizes().keys).toBeLessThanOrEqual(2);
  });

  it('旧消息别名六位命中已淘汰键时仍允许未占用的真实目标', async () => {
    let offsetBase = 0;
    const f = setup(['claude'], {
      cacheLimit: 2,
      metadata(source) {
        if (source.requestId === 'raw') {
          offsetBase = 0;
          return { ledgerId: 'new-alias' };
        }
      },
    });
    const c = await f.open();
    await c.send();
    const bits = vi.spyOn(bufferPrototype, 'readUInt32LE').mockImplementation((offset = 0) => offsetBase + offset);
    try {
      c.usage('seed');
      c.usage('b');
      c.usage('c');
      offsetBase = 128; // 让 raw 本身不命中，单独验证目标键。
      c.usage('raw');
    } finally { bits.mockRestore(); }
    expect(f.issues).toEqual([]);
    expect(f.rows.map(r => r.id)).toEqual(['seed', 'b', 'c', 'new-alias']);
  });

  it('热点键与开轮快照均被淘汰后，同代旧轮的迟到精确结算仍沿用首次归属', async () => {
    const f = setup(['dsh'], { cacheLimit: 2 });
    const c = await f.open();
    const first = await c.send();
    c.usage('late', { turnId: first, input: 901, estimated: true });
    c.usage('a1');
    c.usage('late', { turnId: first, input: 999, estimated: true });
    c.end();
    await c.session.configure({ account: ref('dsh', 'b'), model: 'two', effort: 'high' });
    for (let i = 0; i < 3; i++) {
      c.autonomous('next-' + i);
      c.usage('b' + i);
      c.end();
    }
    c.usage('late', { turnId: first, at: at + 1, input: 4, model: 'two' });
    expect(f.store.queryRequests().find(r => r.id === 'late')).toMatchObject({
      at, account: 'a', effort: 'low', model: 'one', input: 4, estimated: false,
    });
    expect(f.issues).toEqual([]);
    expect(f.rows.filter(r => r.id === 'late')).toHaveLength(3);
  });

  it('其他会话占满历史缓存时，未完成回合仍保留开轮绑定，结束后不再接纳无凭据的首点', async () => {
    const f = setup(['pi'], { cacheLimit: 2 });
    const a = await f.open('a');
    const b = await f.open('b');
    const turnId = await a.send();
    await a.session.configure({ model: 'two', effort: 'high' });
    b.autonomous('b1');
    b.end();
    b.autonomous('b2');
    a.usage('active', { turnId });
    a.end();
    a.usage('after', { turnId });
    expect(f.rows.map(r => [r.id, r.model, r.effort])).toEqual([['active', 'one', 'low']]);
    expect(f.issues).toEqual(['missing-turn']);
  });

  it('主键查重回调跨会话重入时旧 message.id 已占位，后续不能改绑别名', async () => {
    let nested!: () => void;
    let change = false;
    const f = setup(['claude'], {
      metadata: src => src.requestId === 'raw' ? { ledgerId: change ? 'changed' : 'alias' } : undefined,
      isUnused(backend, id) {
        if (backend === 'claude' && id === 'alias') nested();
        return true;
      },
    });
    const a = await f.open('a');
    const b = await f.open('b');
    await a.send();
    await b.send();
    nested = () => b.usage('alias');
    a.usage('raw');
    change = true;
    a.usage('raw', { output: 14 });
    expect(f.rows.map(r => [r.session, r.id])).toEqual([['a', 'alias']]);
    expect(f.issues).toEqual(['expired-key', 'key-conflict']);
  });

  it('过期轮不能接纳迟到首点，仍在请求缓存的同 id 可修正，淘汰后不能按新绑定覆盖', async () => {
    const f = setup(['dsh'], { cacheLimit: 3 });
    const c = await f.open();
    const first = await c.send();
    c.usage('old', { estimated: true });
    c.end();
    for (let i = 0; i < 3; i++) {
      c.autonomous('turn-' + i);
      c.end();
    }
    expect(f.ledger.sizes()).toEqual({ turns: 3, keys: 1 });
    c.usage('too-late', { turnId: first });
    c.usage('old', { turnId: first, input: 1 });
    await c.session.configure({ account: ref('dsh', 'b') });
    await c.send('next');
    c.usage('new-1');
    c.usage('new-2');
    c.usage('old', { input: 91 });
    c.usage('new-3');
    expect(f.issues).toEqual(['missing-turn']);
    expect(f.rows.map(r => [r.id, r.account])).toEqual([
      ['old', 'a'], ['old', 'a'], ['new-1', 'b'], ['new-2', 'b'], ['old', 'a'], ['new-3', 'b'],
    ]);
    expect(f.store.queryRequests({ account: 'a' })).toMatchObject([{ id: 'old', input: 91, estimated: false }]);
    expect(f.ledger.sizes()).toEqual({ turns: 3, keys: 3 });
    f.ledger.dispose();
    f.ledger.dispose();
    c.usage('disposed');
    expect(f.ledger.sizes()).toEqual({ turns: 0, keys: 0 });
    expect(f.rows).toHaveLength(6);
  });

  it('晚到的子调用明细只补空值，修正不能清除已有价格标志或替换首次身份', async () => {
    let phase = 0;
    const f = setup(['claude'], {
      metadata: () => phase === 0 ? { fast: true }
        : phase === 1 ? { usGeo: true, effort: 'medium', agent: 'review' }
        : { fast: false, usGeo: false, effort: 'low', agent: 'other' },
    });
    const c = await f.open();
    const turnId = await c.send();
    const child = { turnId, scope: 'subagent' as const, toolUseId: 'native' };
    c.usage('sub', child);
    phase++;
    c.usage('sub', { ...child, model: 'small', output: 30 });
    phase++;
    c.usage('sub', { ...child, model: 'big', output: 42 });
    expect(f.store.queryRequests()).toMatchObject([{
      layer: 'native', effort: 'medium', agent: 'review', toolUseId: 'native',
      model: 'small', fast: true, usGeo: true, output: 42,
    }]);
  });

  it('重复空点不新建请求，估算归零的确值仍替换旧记录，积分修正取最大值', async () => {
    const f = setup(['codebuddy']);
    const c = await f.open();
    await c.send();
    const empty = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, reasoning: 0 };
    c.usage('empty', empty);
    c.usage('empty', empty);
    c.usage('zero', { estimated: true });
    c.usage('zero', { input: null, output: null, reasoning: null, cacheWrite: null, cacheWrite1h: null, cacheRead: null });
    expect(f.store.queryRequests()).toMatchObject([{ id: 'zero', input: 13, estimated: true }]);
    c.usage('zero', empty);
    c.usage('credits', { amounts: [{ unit: 'credit', value: 2.375 }] });
    c.usage('credits', { amounts: [{ unit: 'credit', value: 0.3 }] });
    expect(f.rows.map(r => r.id)).toEqual(['zero', 'zero', 'credits', 'credits']);
    const rows = f.store.queryRequests();
    expect(rows.find(r => r.id === 'zero')).toMatchObject({ estimated: false, input: 0, output: 0, read: 0 });
    expect(rows.find(r => r.id === 'credits')?.credits).toBe(2.375);
  });

  it('同账号轮后未见压缩开始时不沿用末轮，当前轮隐式压缩有开轮快照', async () => {
    const f = setup(['pi']);
    const c = await f.open();
    const turnId = await c.send();
    c.usage('in-turn', { scope: 'compaction' });
    c.end();
    c.usage('without-start', { scope: 'compaction' });
    c.usage('explicit', { scope: 'compaction', turnId });
    expect(f.rows.map(r => r.id)).toEqual(['in-turn', 'explicit']);
    expect(f.issues).toEqual(['missing-turn']);
  });
});

describe('精确归属索引', () => {
  it('旧库已有请求与排队请求都能挡住原键及映射键，重建消费者不触发 flush 或全表读取', async () => {
    const file = databaseFile();
    const store = new LegacyFixture({ path: file, now: () => at });
    const db = new DatabaseSync(file);
    const committed = db.prepare('SELECT 1 FROM requests WHERE backend=? AND id=?');
    const queued = new Set<string>();
    const check = (backend: LedgerBackend, id: string) => !queued.has(backend + ':' + id) && !committed.get(backend, id);
    try {
      const first = setup(['claude'], {
        isUnused: check,
        record(r) { queued.add(r.backend + ':' + r.id); store.record(r); },
      });
      const c = await first.open('first');
      await c.send();
      c.usage('disk');
      c.usage('disk-raw');
      store.flush();
      queued.clear();
      expect(committed.get('claude', 'disk')).toBeDefined();
      const flush = vi.spyOn(store, 'flush');
      const query = vi.spyOn(store, 'queryRequests');
      c.usage('pending');
      c.usage('pending-raw');
      expect(committed.get('claude', 'pending')).toBeUndefined();
      first.ledger.dispose();

      // 另一个全新索引，必须依靠宿主核对旧账本的 pending 和已提交键。
      const second = setup(['claude'], {
        isUnused: check,
        metadata({ requestId }) {
          if (requestId.endsWith('-raw')) return { ledgerId: requestId + '-free' };
          if (requestId.startsWith('alias-')) return { ledgerId: requestId.slice(6) };
        },
      });
      const b = await second.open('second');
      await b.send();
      // 先试别名，防止原键的拒写占位掩盖对待写队列和旧库的漏查。
      for (const id of ['alias-disk', 'alias-pending', 'pending', 'disk', 'pending-raw', 'disk-raw', 'new']) b.usage(id);
      expect(second.rows.map(r => r.id)).toEqual(['new']);
      expect(second.issues).toEqual(Array(6).fill('key-conflict'));
      expect(flush).not.toHaveBeenCalled();
      expect(query).not.toHaveBeenCalled();
    } finally { db.close(); store.close(); }
  });

  it('文件索引重开仍拒同名新会话、已拒键和别名冲突，淘汰后的原请求保留旧价', async () => {
    const file = databaseFile();
    let initial = true;
    const f = setup(['claude'], {
      index: new UsageLedgerIndex(file), cacheLimit: 2,
      metadata: s => initial && s.requestId === 'raw' ? { ledgerId: 'message', fast: true, usGeo: true } : undefined,
    });
    const a = await f.open();
    const turnId = await a.send();
    a.usage('raw', { turnId, estimated: true, input: 500 });
    initial = false;
    a.usage('invalid', { input: -1 });
    a.usage('first');
    a.usage('second');
    a.usage('raw', { turnId, input: 3, at: at + 10 });
    expect(f.store.queryRequests().find(r => r.id === 'message')).toMatchObject({
      account: 'a', input: 3, fast: true, usGeo: true, estimated: false, at,
    });
    const data = f.index.read('claude', 'raw')!.data;
    expect(JSON.parse(data)).toMatchObject({ id: 'message', requestId: 'raw', start: { turnId } });
    expect(data).not.toMatch(/正文|credential|input|output|amounts|cacheRead|cacheWrite|reasoning|credits|env|cwd/);
    expect(JSON.parse(f.index.read('claude', 'message')!.data)).toEqual({ aliasOf: 'raw' });
    f.ledger.dispose();
    expect(f.ledger.sizes()).toEqual({ keys: 0, turns: 0 });
    expect(() => f.index.read('claude', 'raw')).toThrow();
    const reopened = setup(['claude', 'pi'], {
      index: new UsageLedgerIndex(file), isUnused: () => true,
      metadata: s => s.requestId === 'other' ? { ledgerId: 'message' } : undefined,
    });
    const b = await reopened.open('s', { account: ref('claude', 'b') });
    await b.send();
    for (const id of ['raw', 'message', 'other', 'invalid', 'new']) b.usage(id);
    const p = await reopened.open('new', {}, 'pi');
    await p.send();
    p.usage('raw');
    expect(reopened.rows.map(r => [r.backend, r.id, r.account])).toEqual([['claude', 'new', 'b'], ['pi', 'raw', 'a']]);
    expect(reopened.issues).toEqual(['key-conflict', 'key-conflict', 'key-conflict', 'expired-key']);
  });

  it('错误首点只接受同代同显式轮修复，元数据和占用查询故障不能把旧请求改绑', async () => {
    let fail = true;
    const f = setup(['claude'], {
      cacheLimit: 2,
      metadata({ requestId }) {
        if (fail && requestId === 'unreadable') throw new Error('不可外传');
        if (requestId === 'alias') return { ledgerId: 'message', fast: fail };
      },
      isUnused(_, id) {
        if (fail && id === 'message') throw new Error('查询中断');
        return true;
      },
    });
    const c = await f.open();
    const first = await c.send();
    c.usage('broken', { turnId: first, input: -2 });
    c.usage('unreadable', { turnId: first });
    c.usage('alias', { turnId: first });
    expect(f.rows).toEqual([]);
    await c.session.configure({ account: ref('claude', 'b'), model: 'two', effort: 'high' });
    const next = await c.send('new');
    fail = false;
    c.usage('message');
    c.usage('broken');
    c.usage('unreadable', { turnId: next });
    c.usage('alias', { turnId: next });
    for (const id of ['broken', 'unreadable', 'alias']) c.usage(id, { turnId: first, at: at + 10, model: 'two' });
    expect(f.issues).toEqual(['invalid-usage', 'metadata-error', 'metadata-error', 'key-conflict',
      'expired-key', 'key-conflict', 'key-conflict']);
    expect(f.rows.map(r => [r.id, r.at, r.account, r.model, r.effort, r.fast])).toEqual([
      ['broken', at, 'a', 'one', 'low', false], ['unreadable', at, 'a', 'one', 'low', false],
      ['message', at, 'a', 'one', 'low', true],
    ]);
  });

  it('写别名时另一个连接已占用则事务回滚，故障期间不能靠缓存继续写', async () => {
    const file = databaseFile();
    const index = new UsageLedgerIndex(file);
    const other = new UsageLedgerIndex(file);
    try {
      const f = setup(['claude'], {
        index,
        metadata: s => s.requestId === 'race' ? { ledgerId: 'alias' } : undefined,
        isUnused(backend, id) {
          if (id === 'alias') other.save(backend, id, 'null', undefined);
          return true;
        },
      });
      const c = await f.open();
      await c.send();
      c.usage('before');
      c.usage('race');
      c.usage('before', { output: 100 });
      c.usage('after');
      expect(other.read('claude', 'race')).toBeUndefined();
      expect(other.read('claude', 'alias')?.data).toBe('null');
      expect(f.rows.map(r => r.id)).toEqual(['before']);
      expect(f.issues).toEqual(['index-error', 'index-error', 'index-error']);
      f.ledger.dispose();
      const recovered = setup(['claude'], {
        index: new UsageLedgerIndex(file), isUnused: (_, id) => id === 'verified' ? 'fresh' : true,
      });
      const resumed = await recovered.open('replacement');
      await resumed.send();
      resumed.usage('race');
      resumed.usage('verified');
      expect(recovered.issues).toEqual(['unverified-key']);
      expect(recovered.rows.map(r => r.id)).toEqual(['verified']);
    } finally { other.close(); }
  });

  it('拒绝被调换的持久别名，索引失效不能按现账号新建', async () => {
    const file = databaseFile();
    const f = setup(['claude'], {
      cacheLimit: 2, index: new UsageLedgerIndex(file),
      metadata: s => s.requestId === 'raw' ? { ledgerId: 'alias' } : undefined,
    });
    const c = await f.open();
    await c.send();
    c.usage('raw');
    c.usage('evict');
    c.usage('more');
    const db = new DatabaseSync(file);
    try {
      db.prepare('UPDATE usage_keys SET data=? WHERE backend=? AND id=?')
        .run(JSON.stringify({ aliasOf: 'elsewhere' }), 'claude', 'alias');
    } finally { db.close(); }
    c.usage('raw', { output: 100 });
    expect(f.issues).toEqual(['index-error']);
    expect(f.rows.map(r => r.output)).toEqual([11, 11, 11]);
  });

  it('拒绝回执和写后抛错只诊断，不自动重投，原键占用在重开后仍有效', async () => {
    const file = databaseFile();
    const posted: string[] = [];
    const f = setup(['pi'], { index: new UsageLedgerIndex(file), record(r) {
      posted.push(r.id);
      if (r.id === 'unknown') throw new Error('无法确认提交');
      return false;
    } });
    const a = await f.open();
    await a.send();
    a.usage('unknown');
    f.ledger.onEvent('s', await lastEvent(a.session));
    a.usage('refused');
    f.ledger.onEvent('s', await lastEvent(a.session));
    expect(f.issues).toEqual(['record-error', 'record-error']);
    expect(posted).toEqual(['unknown', 'refused']);
    f.ledger.dispose();
    const b = setup(['pi'], { index: new UsageLedgerIndex(file), isUnused: () => true });
    const c = await b.open('other');
    await c.send();
    c.usage('unknown');
    c.usage('refused');
    expect(b.issues).toEqual(['key-conflict', 'key-conflict']);
    expect(b.rows).toEqual([]);
  });
});

describe('归属索引的保留与故障边界', () => {
  it('跨后端同号同步重入各有独立预占，停用后的回调不触碰已关闭索引', async () => {
    let nested!: () => void;
    const f = setup(['claude', 'pi'], { metadata(s) {
      if (s.sessionId === 'claude') nested();
      return undefined;
    } });
    const a = await f.open('claude');
    const b = await f.open('pi', {}, 'pi');
    await a.send();
    await b.send();
    nested = () => b.usage('same');
    a.usage('same');
    expect(f.rows.map(r => [r.backend, r.id])).toEqual([['pi', 'same'], ['claude', 'same']]);
    expect(f.issues).toEqual([]);
    const read = vi.spyOn(f.index, 'read');
    f.ledger.dispose();
    a.usage('closed');
    expect(read).not.toHaveBeenCalled();
    expect(f.issues).toEqual([]);
  });

  it('缺轮拒写占位在淘汰后仍生效，明确冲突的原键不抢其他合法别名', async () => {
    const f = setup(['claude'], {
      cacheLimit: 2,
      metadata: s => s.requestId === 'occupied' ? { ledgerId: 'not-owned' } : undefined,
      isUnused: (_, id) => id !== 'occupied',
    });
    const a = await f.open('a');
    a.usage('orphan');
    await a.send();
    a.usage('occupied');
    a.usage('evict-1');
    a.usage('evict-2');
    const b = await f.open('b');
    await b.send();
    b.usage('orphan');
    b.usage('occupied');
    b.usage('not-owned');
    expect(f.issues).toEqual(['missing-turn', 'key-conflict', 'expired-key', 'expired-key']);
    expect(f.rows.map(r => r.id)).toEqual(['evict-1', 'evict-2', 'not-owned']);
  });

  it('索引并发占用原键时不投递未提交身份，后续其他键正常', async () => {
    const index = new UsageLedgerIndex(':memory:');
    const f = setup(['pi'], {
      index,
      isUnused(backend, id) {
        if (id === 'race') index.save(backend, id, 'null', undefined);
        return true;
      },
    });
    const a = await f.open();
    await a.send();
    a.usage('race');
    a.usage('race');
    a.usage('good');
    expect(f.issues).toEqual(['key-conflict', 'expired-key']);
    expect(f.rows.map(r => r.id)).toEqual(['good']);
  });

  it('同键冷读身份缺失时不重建，不使用热缓存中的当前账号', async () => {
    const index = new UsageLedgerIndex(':memory:');
    const f = setup(['pi'], { index, cacheLimit: 2 });
    const a = await f.open();
    await a.send();
    a.usage('first');
    const stored = index.read('pi', 'first')!;
    const changed = JSON.parse(stored.data);
    changed.start.account.accountId = '';
    index.save('pi', 'first', JSON.stringify(changed), stored);
    a.usage('evict-1');
    a.usage('evict-2');
    a.usage('first');
    expect(f.issues).toEqual(['index-error']);
    expect(f.rows.map(r => r.id)).toEqual(['first', 'evict-1', 'evict-2']);
  });

  it('宿主查不到占用状态时不猜，同一显式轮补齐后可以安全提交', async () => {
    let ready = false;
    const isUnused = vi.fn(() => ready ? true : undefined);
    const f = setup(['pi'], { isUnused });
    const c = await f.open();
    const turnId = await c.send();
    c.usage('unknown', { turnId });
    expect(f.rows).toEqual([]);
    ready = true;
    c.usage('unknown');
    c.usage('unknown', { turnId, at: at + 8 });
    c.usage('unknown', { output: 20 });
    expect(f.rows).toMatchObject([{ id: 'unknown', at }, { id: 'unknown', at, output: 20 }]);
    expect(isUnused).toHaveBeenCalledTimes(2);
    expect(f.issues).toEqual(['metadata-error', 'expired-key']);
  });

  it('到期的热键不能自动换号，清理后须有原键及别名的新发起证明，重开仍有效', async () => {
    let now = at;
    const clock = () => now;
    const file = databaseFile();
    const confirmed = new Set<string>();
    const options: Partial<UsageLedgerOptions> = {
      isUnused: (_, id) => confirmed.has(id) ? 'fresh' : true,
      metadata: s => s.requestId === 'raw' ? { ledgerId: 'alias' } : undefined,
    };
    const f = setup(['pi'], { ...options, index: new UsageLedgerIndex(file, { now: clock }) });
    const a = await f.open();
    await a.send();
    a.usage('old', { estimated: true });
    now += RETENTION_MS - 1;
    a.usage('old', { input: 3 });
    await a.session.configure({ account: ref('pi', 'b') });
    await a.send('next');
    now++;
    a.usage('old', { input: 55 });
    a.usage('raw');
    confirmed.add('alias');
    a.usage('raw');
    confirmed.clear();
    confirmed.add('raw');
    a.usage('raw');
    confirmed.add('alias');
    a.usage('raw', { at: now });
    expect(f.rows.map(r => [r.id, r.account, r.input])).toEqual([
      ['old', 'a', 13], ['old', 'a', 3], ['alias', 'b', 13],
    ]);
    expect(f.issues).toEqual(Array(4).fill('unverified-key'));
    expect(f.index.read('pi', 'old')).toBeUndefined();
    f.ledger.dispose();
    const g = setup(['pi'], { ...options, index: new UsageLedgerIndex(file, { now: clock }) });
    const b = await g.open('other');
    await b.send();
    b.usage('old');
    b.usage('raw');
    confirmed.add('legitimate');
    b.usage('legitimate');
    expect(g.issues).toEqual(['unverified-key', 'key-conflict']);
    expect(g.rows.map(r => r.id)).toEqual(['legitimate']);
  });

  it('索引分批清除，跨批遗留的过期键按主键精确移除，未过期行保留', () => {
    let now = at;
    const index = new UsageLedgerIndex(':memory:', { now: () => now, maxKeys: 260 });
    try {
      for (let n = 0; n < 259; n++) index.save('agy', 'k' + n, 'null', undefined);
      now += 3600_000;
      index.save('agy', 'newer', 'null', undefined);
      now = at + RETENTION_MS;
      expect(index.prune()).toBe(256);
      expect(index.prune()).toBe(3);
      expect(index.read('agy', 'newer')?.data).toBe('null');
      // 下次定时清理前该键单独到期。
      now += 3600_000;
      expect(index.read('agy', 'newer')).toBeUndefined();
      expect(index.prune()).toBe(0);
      expect(index.save('agy', 'future', 'null', undefined, undefined, false)).toBe('unverified');
      expect(index.save('agy', 'future', 'null', undefined, undefined, true)).toMatchObject({ data: 'null' });
    } finally { index.close(); }
  });

  it('原键和别名共用硬上限，空间不足时不能留下半条，清理过期记录后容量归还', () => {
    let now = at;
    const index = new UsageLedgerIndex(':memory:', { now: () => now, maxKeys: 2 });
    try {
      index.save('pi', 'one', 'null', undefined);
      expect(() => index.save('pi', 'raw', 'null', undefined, 'alias')).toThrow('不可分配');
      expect(index.read('pi', 'raw')).toBeUndefined();
      expect(index.read('pi', 'alias')).toBeUndefined();
      now += RETENTION_MS;
      expect(index.prune()).toBe(1);
      expect(() => index.save('pi', 'raw', 'null', undefined, 'alias', true)).not.toThrow();
      expect(index.read('pi', 'alias')?.data).toBe(JSON.stringify({ aliasOf: 'raw' }));
      expect(() => index.save('dsh', 'overflow', 'null', undefined)).toThrow('不可分配');
    } finally { index.close(); }
  });

  it('新旧写入必须精确匹配当前记录和期限，冲突不覆盖或创建新别名', () => {
    let now = at;
    const index = new UsageLedgerIndex(':memory:', { now: () => now });
    try {
      index.save('pi', 'raw', 'null', undefined);
      const before = index.read('pi', 'raw')!;
      expect(index.save('pi', 'raw', 'changed', undefined)).toBe('conflict');
      expect(index.save('pi', 'raw', 'bad', { ...before, expires: before.expires + 1 })).toBe('conflict');
      expect(index.save('pi', 'raw', 'updated', before)).toMatchObject({ data: 'updated' });
      expect(index.save('pi', 'raw', 'stale', before, 'alias')).toBe('conflict');
      expect(index.read('pi', 'alias')).toBeUndefined();
      const latest = index.read('pi', 'raw')!;
      expect(latest.data).toBe('updated');
      now += RETENTION_MS;
      expect(index.save('pi', 'raw', 'stale', latest)).toBe('conflict');
    } finally { index.close(); }
  });

  it('同键热修正不访问 SQL，淘汰后回查一次，首次补价格标志才更新归属', async () => {
    const index = new UsageLedgerIndex(':memory:');
    const read = vi.spyOn(index, 'read');
    const save = vi.spyOn(index, 'save');
    let fast = false;
    const f = setup(['claude'], { cacheLimit: 2, index, metadata: () => ({ fast }) });
    const c = await f.open();
    await c.send();
    c.usage('one');
    c.usage('one', { output: 23 });
    expect(read).toHaveBeenCalledTimes(1);
    expect(save).toHaveBeenCalledTimes(1);
    c.usage('two');
    c.usage('three');
    c.usage('one', { output: 24 });
    expect(read).toHaveBeenCalledTimes(4);
    expect(save).toHaveBeenCalledTimes(3);
    fast = true;
    c.usage('one', { output: 25 });
    expect(save).toHaveBeenCalledTimes(4);
    fast = false;
    c.usage('two');
    c.usage('three');
    c.usage('one', { output: 26 });
    expect(f.rows.at(-1)).toMatchObject({ output: 26, fast: true });
    expect(f.issues).toEqual([]);
    expect(f.ledger.sizes().keys).toBe(2);
  });

  it('重入时挤满缓存也不能挤掉正在查验的请求与别名', async () => {
    let nested!: (id: string) => void;
    const f = setup(['claude'], {
      cacheLimit: 2,
      metadata(s) {
        if (s.sessionId === 'outer') {
          nested('a'); nested('b'); nested('raw');
          return { ledgerId: 'alias' };
        }
      },
      isUnused(_, id) {
        if (id === 'alias') { nested('c'); nested('d'); nested('alias'); }
        return true;
      },
    });
    const a = await f.open('outer');
    const b = await f.open('nested');
    await a.send();
    await b.send();
    nested = id => b.usage(id);
    a.usage('raw');
    expect(f.rows.map(r => [r.session, r.id])).toEqual([
      ['nested', 'a'], ['nested', 'b'], ['nested', 'c'], ['nested', 'd'], ['outer', 'alias'],
    ]);
    expect(f.issues).toEqual(['expired-key', 'expired-key']);
  });

  it('索引读故障不能当作未占用，停止后续投递且不外传异常正文', async () => {
    const index = new UsageLedgerIndex(':memory:');
    const read = vi.spyOn(index, 'read').mockImplementationOnce(() => { throw new Error('不可外传'); });
    const metadata = vi.fn(() => undefined);
    const f = setup(['codex'], { index, metadata });
    const c = await f.open();
    await c.send();
    c.usage('one');
    c.usage('two');
    expect(f.issues).toEqual(['index-error', 'index-error']);
    expect(read).toHaveBeenCalledTimes(1);
    expect(metadata).not.toHaveBeenCalled();
    expect(f.rows).toEqual([]);
  });
});

function delta(text: string): DriverEvent {
  return { kind: 'message', data: { type: 'stream_event', event: {
    type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text },
  } } };
}

it('普通帧不查账号、会话或历史，开轮只做一次按主键的存在性查询', async () => {
  const accountKind = vi.fn(() => 'subscription' as const);
  const metadata = vi.fn(() => undefined);
  const f = setup(['claude'], { accountKind, metadata });
  const c = await f.open();
  const store = f.registry.store;
  const peek = vi.spyOn(f.registry, 'peekLocal');
  const indexRead = vi.spyOn(f.index, 'read');
  const indexSave = vi.spyOn(f.index, 'save');
  const hasTurn = vi.spyOn(store, 'hasTurn');
  const get = vi.spyOn(store, 'get');
  const page = vi.spyOn(store, 'page');
  const records = vi.spyOn(store, 'records');
  const state = vi.spyOn(c.session, 'state');
  const turnId = await c.send();
  expect(peek.mock.calls.length).toBe(1);
  expect(hasTurn).toHaveBeenCalledWith('s', turnId);
  peek.mockClear();
  for (let i = 0; i < 64; i++) {
    c.emit(delta('x'.repeat(1024)));
    c.emit({ kind: 'phase', data: { phase: 'text' } });
  }
  expect(peek).not.toHaveBeenCalled();
  expect(indexRead).not.toHaveBeenCalled();
  expect(indexSave).not.toHaveBeenCalled();
  expect(metadata).not.toHaveBeenCalled();
  c.usage('req', { turnId });
  c.usage('req', { turnId, output: 28 });
  c.end();
  expect(metadata).toHaveBeenCalledTimes(2);
  expect(indexRead).toHaveBeenCalledTimes(1);
  expect(indexSave).toHaveBeenCalledTimes(1);
  expect(accountKind).toHaveBeenCalledTimes(1);
  expect(hasTurn).toHaveBeenCalledTimes(1);
  for (const query of [get, page, records, state]) expect(query).not.toHaveBeenCalled();
  expect(f.ledger.sizes()).toEqual({ turns: 1, keys: 1 });
  f.ledger.dispose();
  expect(f.ledger.sizes()).toEqual({ turns: 0, keys: 0 });
});

if (process.env.COSYEE_USAGE_LEDGER_PERF === '1') {
  it('冷热索引小样本，区分新请求、热修正和已淘汰的迟到修正', async () => {
    const sets = [];
    for (const mode of ['memory', 'file']) {
      const file = mode === 'memory' ? ':memory:' : databaseFile();
      const index = new UsageLedgerIndex(file);
      let delivered = 0;
      const f = setup(['codex'], { index, cacheLimit: 8, record() { delivered++; } });
      const c = await f.open();
      const turnId = await c.send();
      const warm = 6, samples = 36;
      const fresh: number[] = [], hot: number[] = [], cold: number[] = [];
      const observe = () => {
        global.gc?.();
        const { heapUsed, arrayBuffers } = process.memoryUsage();
        return { heapUsed, arrayBuffers };
      };
      const base = observe();
      for (let i = 0; i < 8; i++) c.usage('p' + i, { turnId, estimated: true });
      for (let i = 8; i < 8 + warm + samples; i++) {
        const start = performance.now();
        c.usage('p' + i, { turnId, estimated: true });
        const first = performance.now();
        c.usage('p' + i, { turnId, output: 15, estimated: true });
        const second = performance.now();
        c.usage('p' + (i - 8), { turnId, input: 4 });
        const end = performance.now();
        if (i >= 8 + warm) {
          fresh.push(first - start);
          hot.push(second - first);
          cold.push(end - second);
        }
      }
      const used = observe();
      const sizes = f.ledger.sizes();
      f.ledger.dispose();
      const released = observe();
      const stats = (values: number[]) => {
        const sorted = values.sort((a, b) => a - b);
        return [0.5, 0.95].map(p => Number(sorted[Math.ceil(samples * p) - 1].toFixed(6)));
      };
      sets.push({ mode, delivered, failures: f.issues.length, sizes, fresh: stats(fresh), hot: stats(hot), cold: stats(cold),
        heapDelta: used.heapUsed - base.heapUsed, disposeDelta: released.heapUsed - used.heapUsed,
        bufferDelta: used.arrayBuffers - base.arrayBuffers, bufferRelease: released.arrayBuffers - used.arrayBuffers,
        fileBytes: mode === 'file' ? statSync(file).size : undefined });
      expect(f.ledger.sizes()).toEqual({ keys: 0, turns: 0 });
    }
    console.log('[usage-index]', JSON.stringify(sets));
    for (const item of sets) {
      expect(item.delivered).toBe(134);
      expect(item.failures).toBe(0);
      expect(item.sizes.keys).toBe(8);
    }
  });

  it('首增量与常规帧小样本，同机轮换无监听、空监听和宿主账本', async () => {
    const cases: {
      name: string; f: ReturnType<typeof setup>; c: ReturnType<ReturnType<typeof setup>['control']>;
      first: number[]; frame: number[]; usage: number[];
    }[] = [];
    for (const name of ['off', 'noop', 'ledger']) {
      const f = setup(['codex'], { record: r => f.store.record(r) });
      if (name !== 'ledger') f.registry.options.onEvent = name === 'off' ? undefined : () => {};
      const c = await f.open();
      cases.push({ name, f, c, first: [], frame: [], usage: [] });
    }
    const payload = 'x'.repeat(1024);
    const orders = [[0, 1, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0], [1, 0, 2], [0, 2, 1]];
    const warm = 6;
    const samples = 36;
    async function round(item: typeof cases[number], i: number) {
      const { c } = item;
      const started = performance.now();
      const turnId = await c.send('m' + i);
      c.emit(delta(payload));
      const first = performance.now() - started;
      const batch = performance.now();
      for (let j = 0; j < 16; j++) c.emit(delta(payload));
      const frame = (performance.now() - batch) / 16;
      const before = performance.now();
      c.usage('p' + i, { turnId });
      const usage = performance.now() - before;
      c.end();
      if (i >= warm) {
        item.first.push(first);
        item.frame.push(frame);
        item.usage.push(usage);
      }
    }
    for (let i = 0; i < warm + samples; i++) {
      for (const index of orders[i % orders.length]) await round(cases[index], i);
    }
    const stats = (values: number[]) => {
      const sorted = values.slice().sort((a, b) => a - b);
      return [0.5, 0.95].map(p => Number(sorted[Math.ceil(values.length * p) - 1].toFixed(6)));
    };
    const result = cases.map(item => ({
      name: item.name, first: stats(item.first), frame: stats(item.frame), usage: stats(item.usage),
    }));
    const overhead = cases.slice(0, 2).map(baseline => ({
      over: baseline.name,
      first: stats(cases[2].first.map((x, i) => x - baseline.first[i])),
      frame: stats(cases[2].frame.map((x, i) => x - baseline.frame[i])),
      usage: stats(cases[2].usage.map((x, i) => x - baseline.usage[i])),
    }));
    const memory = [];
    for (const item of cases) {
      const { f, name } = item;
      expect(f.issues).toEqual([]);
      expect(f.store.queryRequests()).toHaveLength(name === 'ledger' ? warm + samples : 0);
      global.gc?.();
      const before = process.memoryUsage().heapUsed;
      for (let i = 100; i < 124; i++) await round(item, i);
      f.store.flush();
      global.gc?.();
      const after = process.memoryUsage().heapUsed;
      const sizes = f.ledger.sizes();
      f.ledger.dispose();
      global.gc?.();
      const released = process.memoryUsage().heapUsed;
      memory.push({ name, heapDelta: after - before, disposeDelta: released - after, sizes });
      expect(f.ledger.sizes()).toEqual({ turns: 0, keys: 0 });
    }
    expect(memory[2].sizes).toEqual({ turns: 66, keys: 66 });
    console.log('[usage-ledger]', JSON.stringify({ result, overhead, memory, gc: !!global.gc }));
  });
}

describe('以新账本为准', () => {
  it('七引擎同一条事件流进新旧两本账，逐笔相同', async ({ onTestFinished }) => {
    const host = await openOfficialUsageHost({ dir: join(usageDirectory(onTestFinished), 'usage-v2'), price: () => BUILTIN_PRICES });
    try {
      const f = setup(backends, {}, registry => host.engine({ registry, accountKind: a => kinds[a.type as LedgerBackend] }).onEvent);
      for (const [n, backend] of backends.entries()) {
        const c = await f.open('s-' + backend, {}, backend);
        await c.send();
        const time = at + n * 1000;
        c.usage(ids[backend], { at: time, output: 4, final: false });
        c.usage(ids[backend], { at: time, final: true, amounts: [{ unit: 'credit', value: 0.5 }, { unit: 'usd', value: 1 }] });
        c.usage(ids[backend] + ':child', { at: time + 1, scope: 'subagent', toolUseId: 'tool', final: false });
        c.usage(ids[backend] + ':part', { at: time + 2, reasoning: null, cacheWrite: null, cacheWrite1h: null });
        c.usage(ids[backend] + ':guess', { at: time + 3, estimated: true });
        c.end();
      }
      expect(f.issues).toEqual([]);
      f.store.flush();
      for (const backend of backends) {
        const expected = f.store.queryRequests({ session: 's-' + backend });
        expect(expected).toHaveLength(4);
        await vi.waitFor(async () => expect(await host.reader.sessionRequests('s-' + backend)).toEqual(expected), 10_000);
      }
      expect(host.status()).toMatchObject({ issues: {}, intake: { pending: 0, dead: {}, lost: 0 } });
      const query = { filter: { machine: 'local', account: 'a', session: 's-codex', days: 7 as const }, page: 1 };
      expect((await host.request('query', query, '', AbortSignal.timeout(5000))).code).toBe(200);
    } finally { await host.stop(); }
  }, 30_000);

  it('引擎事件与已有回调上报同一请求，停服排空后重开只计一笔', async ({ onTestFinished }) => {
    const opts = { dir: join(usageDirectory(onTestFinished), 'usage-v2'), price: () => BUILTIN_PRICES };
    const host = await openOfficialUsageHost(opts);
    const f = setup(['codex'], {}, registry => host.engine({ registry, accountKind: () => kinds.codex }).onEvent);
    try {
      const c = await f.open('same-request', {}, 'codex');
      await c.send();
      c.usage(ids.codex, { final: true, output: 17 });
      c.end();
      expect(f.rows).toHaveLength(1);
      host.sink.record(f.rows[0]!);
      f.store.flush();
    } finally { await host.stop(); }
    const reopened = await openOfficialUsageHost(opts);
    try {
      const expected = f.store.queryRequests({ session: 'same-request' });
      expect(expected).toHaveLength(1);
      await vi.waitFor(async () => expect(await reopened.reader.sessionRequests('same-request')).toEqual(expected), 10_000);
      expect(reopened.status().intake).toMatchObject({ pending: 0, lost: 0, dead: {} });
    } finally { await reopened.stop(); }
  }, 30_000);

  it('由别处记账的会话整个跳过，同引擎的自动化照常入账；Pi 模型名去掉供应商前缀', async () => {
    const f = setup(['claude', 'pi'], { skip: s => s.type === 'claude' && s.kind === 'chat' });
    for (const [id, type, kind] of [['main', 'claude', 'chat'], ['auto', 'claude', 'automation'], ['pi', 'pi', 'chat']] as const) {
      const c = await f.open(id, { kind }, type);
      await c.send();
      c.usage('m-' + id, { model: type === 'pi' ? 'openai/gpt-5.4' : 'claude-opus-5-5' });
      c.end();
    }
    expect(f.issues).toEqual([]);
    expect(f.rows.map(r => [r.session, r.layer, r.model])).toEqual([['auto', 'main', 'claude-opus-5-5'], ['pi', 'main', 'gpt-5.4']]);
  });

  it('归属与投递同一事务：投递失败整体撤销，恢复后同一请求和后面的请求都能入账', async () => {
    const shared = shareDatabase(new DatabaseSync(':memory:'));
    shared.db.exec('CREATE TABLE sent(id TEXT)');
    const put = shared.db.prepare('INSERT INTO sent VALUES(?)');
    let broken = true;
    const f = setup(['claude'], {
      index: new UsageLedgerIndex(shared), atomic: shared.atomic,
      metadata: s => s.requestId === 'mapped' ? { ledgerId: 'other' } : undefined,
      record(request) {
        put.run(request.id);
        if (broken) throw new Error('disk full');
      },
    });
    const c = await f.open();
    await c.send();
    c.usage('m1');
    c.usage('mapped');
    expect(f.issues).toEqual(['record-error', 'record-error']);
    const count = (table: string) => shared.db.prepare(`SELECT count(*) n FROM ${table}`).get()!.n;
    expect([count('sent'), count('usage_keys')]).toEqual([0, 0]);
    broken = false;
    c.usage('m1');
    c.usage('mapped');
    c.usage('m2');
    expect(f.issues).toHaveLength(2);
    expect(shared.db.prepare('SELECT id FROM sent').all().map(r => r.id)).toEqual(['m1', 'other', 'm2']);
    expect(count('usage_keys')).toBe(4);
    // 共用的连接由宿主关闭。
    f.ledger.dispose();
    expect(shared.db.isOpen).toBe(true);
  });

  it('索引库一时故障只影响当次，不停用后面的记账', async () => {
    const shared = shareDatabase(new DatabaseSync(':memory:'));
    const rows: string[] = [];
    const f = setup(['claude'], { index: new UsageLedgerIndex(shared), atomic: shared.atomic, record(r) { rows.push(r.id); } });
    const c = await f.open();
    await c.send();
    shared.db.exec('PRAGMA query_only=1');
    c.usage('m1');
    expect(f.issues).toEqual(['index-error']);
    shared.db.exec('PRAGMA query_only=0');
    c.usage('m2');
    c.usage('m1');
    expect(rows).toEqual(['m2', 'm1']);
    expect(f.issues).toHaveLength(1);
  });
});
