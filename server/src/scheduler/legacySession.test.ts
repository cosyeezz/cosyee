import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DelegateBackend } from '../delegate/backend.js';
import { createScheduledAgent } from '../engine/host/automation.js';
import { createKit } from '../engine/host/oneshotTestKit.js';
import { SqliteSchedulerPersist } from './db.js';
import { Scheduler } from './engine.js';
import type { AgentRun } from './executors/agent.js';
import { baseSpec, specInput } from './fixtures.js';
import { createLegacyAgent, type LegacySessionPort, type LegacyTurnRequest, type LegacyTurnResult } from './legacySession.js';
import { ScheduleService } from './tasks.js';

const options = { toolkitCommand: 'cosyee-toolkit' };
const dirs: string[] = [];
const services: ScheduleService[] = [];
const cleanups: (() => Promise<void> | void)[] = [];
const sqlite = () => createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');

type Reply = (request: LegacyTurnRequest) => LegacyTurnResult | Promise<LegacyTurnResult>;

/** 假会话层。按运行编号记账，账本可跨服务实例共用，模拟重启后仍在的消息记录。 */
function fakePort(reply: Reply = () => ({ state: 'done', text: '好的' }), ledger = new Map<string, LegacyTurnResult | undefined>()) {
  const requests: LegacyTurnRequest[] = [];
  const turns: string[] = [];
  const port: LegacySessionPort = {
    async run(request) {
      requests.push(request);
      const { runId } = request;
      if (ledger.has(runId)) return ledger.get(runId) ?? { state: 'unknown' };
      ledger.set(runId, undefined);
      turns.push(runId);
      const result = await reply(request);
      ledger.set(runId, result);
      return result;
    },
  };
  return { port, requests, turns, ledger };
}

function open(port: LegacySessionPort, db = new SqliteSchedulerPersist(':memory:')) {
  const engine = new Scheduler();
  const agent = createLegacyAgent(port, options);
  const service = new ScheduleService({
    db, engine,
    manager: { sendNotice: async () => true } as never,
    vault: { revealParam: () => null },
    workspaces: { list: () => ({ list: [] }) } as never,
    peers: { selfName: () => 'me' },
    backendFor: () => ({}) as DelegateBackend,
    defaultClaudeAccount: () => 'acc',
    ...options,
    broadcast: () => {},
    runAgent: agent as never,
  });
  services.push(service);
  service.start();
  const fire = (id: string) => engine.runNow('user:' + id);
  return { service, engine, db, fire };
}

const claude = { kind: 'agent', prompt: '检查', cwd: '/w', backend: 'claude', session: 'reuse', sessionId: 'old-1', account: 'acc-1' } as const;
const codex = { ...claude, backend: 'codex', sessionId: 'thread-1', model: 'gpt', effort: 'high', readOnly: true } as const;
const spec = (overrides: Record<string, unknown> = {}) => specInput({ payload: claude, backoff: true, ...overrides });

function runOf(extra: Partial<AgentRun> = {}): AgentRun {
  return { id: 'r1', taskName: '巡检', number: 3, signal: new AbortController().signal, onSession: vi.fn(), ...extra };
}

function tmpFile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-sched-legacy-'));
  dirs.push(dir);
  return path.join(dir, 'scheduler.sqlite');
}

beforeEach(() => { vi.spyOn(console, 'warn').mockImplementation(() => {}); });
afterEach(async () => {
  for (const service of services.splice(0)) try { service.close(); } catch { /* 已关闭 */ }
  for (const cleanup of cleanups.splice(0)) await cleanup();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe('请求内容', () => {
  it('Claude 沿用会话自己的模型和强度，预期账号取任务指定的', async () => {
    const { port, requests } = fakePort();
    await createLegacyAgent(port, options)({ ...claude, model: 'opus', effort: 'high' } as never, runOf({ backendAccount: 'other' }));
    const { signal, onAccepted, ...request } = requests[0]!;
    expect(request).toEqual({
      sessionId: 'old-1', engine: 'claude', cwd: '/w', accountId: 'acc-1', runId: 'r1',
      prompt: '检查\n\n这是定时任务「巡检」第 3 次运行（runId=r1）。完成后执行 cosyee-toolkit schedule report --run r1' +
        ' --status ok|fail|attention --summary "<一句话结果>" 汇报。',
    });
    expect(signal.aborted).toBe(false);
    expect(onAccepted).toBeTypeOf('function');
  });

  it('其他引擎传模型、强度和只读，预期账号优先取上次实际使用的', async () => {
    const { port, requests } = fakePort();
    const agent = createLegacyAgent(port, options);
    await agent(codex, runOf({ backendAccount: 'used' }));
    await agent({ ...codex, account: '' }, runOf({ id: 'r2' }));
    expect(requests[0]).toMatchObject({ engine: 'codex', sessionId: 'thread-1', accountId: 'used', model: 'gpt', effort: 'high', readOnly: true });
    expect(requests[1]!.accountId).toBeUndefined();
  });

  it('没有绑定会话时不调用接口', async () => {
    const { port, requests } = fakePort();
    const agent = createLegacyAgent(port, options);
    for (const payload of [{ ...claude, sessionId: undefined }, { ...claude, session: 'new' as const }]) {
      expect(await agent(payload, runOf())).toEqual({ status: 'fail', summary: '该引擎暂不支持定时任务' });
    }
    expect(requests).toEqual([]);
  });

  it('开始前已取消时不调用接口；返回后发现已取消时不采用结果', async () => {
    const controller = new AbortController();
    const { port, requests } = fakePort(() => { controller.abort(new Error('停')); return { state: 'done' }; });
    const agent = createLegacyAgent(port, options);
    await expect(agent(claude, runOf({ signal: controller.signal }))).rejects.toThrow('停');
    expect(requests).toHaveLength(1);
    await expect(agent(claude, runOf({ id: 'r2', signal: controller.signal }))).rejects.toThrow('停');
    expect(requests).toHaveLength(1);
  });
});

describe('结果写回任务', () => {
  const reason = '不可用原因';
  const cases: [string, Reply, string, string, boolean][] = [
    ['完成', () => ({ state: 'done', text: '一切正常' }), 'ok', '一切正常', false],
    ['失败', () => ({ state: 'failed', reason: '额度用完' }), 'fail', '额度用完', true],
    ['已取消', () => ({ state: 'cancelled' }), 'fail', '任务被中断', true],
    ['找不到会话', () => ({ state: 'unavailable', cause: 'not-found' }), 'fail', '找不到任务绑定的会话。任务已保留', true],
    ['账号不可用', () => ({ state: 'unavailable', cause: 'account' }), 'fail', '任务绑定会话的账号不可用，或与任务指定的账号不一致。任务已保留', true],
    ['正在交接', () => ({ state: 'unavailable', cause: 'handoff' }), 'fail', '任务绑定的会话正在交接。任务已保留', true],
    ['正在换号', () => ({ state: 'unavailable', cause: 'switching' }), 'fail', '任务绑定的会话正在切换账号。任务已保留', true],
    ['有未核对的投递', () => ({ state: 'unavailable', cause: 'unsettled' }), 'fail',
      '任务绑定的会话里有一条消息尚未确认是否送达，请先到会话里核对。任务已保留', true],
    ['不可用并带原因', () => ({ state: 'unavailable', cause: 'account', reason }), 'fail', reason + '。任务已保留', true],
    ['投递不明', () => ({ state: 'unknown' }), 'attention', '无法确认任务消息是否已送达，未自动补发，请到原会话核对', false],
    ['接口抛错', () => { throw new Error('连接断开'); }, 'attention',
      '无法确认任务消息是否已送达，未自动补发，请到原会话核对：连接断开', false],
  ];

  it.each(cases)('%s：状态、摘要、重试时间正确，绑定不变', async (_name, reply, status, summary, retries) => {
    for (const [payload, accepted] of [[claude, true], [claude, false], [codex, true], [codex, false]] as const) {
      const { port, turns } = fakePort((request) => { if (accepted) request.onAccepted(); return reply(request); });
      const h = open(port);
      const { id } = h.service.create(spec({ payload, trigger: { type: 'interval', everyMs: 3_600_000 } }));
      const stored = h.db.task(id)!;
      stored.state.backendAccount = 'used';
      h.db.saveTask(stored);
      const before = h.db.task(id)!;

      const at = Date.now();
      await h.fire(id);

      const after = h.db.task(id)!;
      expect(h.service.runs(id, 10)).toEqual([expect.objectContaining({ status, summary })]);
      expect(after.spec).toEqual(before.spec);
      expect(after.state.backendAccount).toBe('used');
      expect(after.state.consecutiveFailures).toBe(retries ? 1 : 0);
      // 失败按退避 30 秒后重试；其余等到下个周期，不提前补发。
      const wait = after.state.nextAt! - at;
      if (retries) expect(wait).toBeLessThan(60_000);
      else expect(wait).toBeGreaterThan(3_000_000);
      expect(turns).toHaveLength(1);
    }
  });

  it('长正文只取前 500 字作摘要，完整正文留在输出里；实际账号会记下', async () => {
    const text = '长'.repeat(900);
    const { port } = fakePort(() => ({ state: 'done', text, accountId: 'real' }));
    const h = open(port);
    const { id } = h.service.create(spec({ payload: codex }));
    await h.fire(id);
    const [run] = h.db.runs(id);
    expect(run).toMatchObject({ summary: text.slice(0, 500), output: text, sessionId: 'thread-1' });
    expect(h.db.task(id)!.state.backendAccount).toBe('real');
  });

  it('一直接不上时连续 5 次后暂停，任务和绑定保留，恢复后仍用原会话', async () => {
    let ready = false;
    const { port, requests } = fakePort(() => ready ? { state: 'done' } : { state: 'unavailable', cause: 'not-found' });
    const h = open(port);
    const { id } = h.service.create(spec());
    for (let i = 0; i < 5; i++) await h.fire(id);
    expect(h.service.get(id)).toMatchObject({ spec: { enabled: false, payload: claude }, state: { stoppedReason: '连续失败达到上限，已自动暂停' } });
    ready = true;
    h.service.toggle(id, true);
    await h.fire(id);
    expect(h.service.runs(id, 1)[0]).toMatchObject({ status: 'ok', sessionId: 'old-1' });
    expect(new Set(requests.map((request) => request.sessionId))).toEqual(new Set(['old-1']));
  });

  it('单次任务投递不明时停下，不再触发', async () => {
    const { port, turns } = fakePort(() => ({ state: 'unknown' }));
    const h = open(port);
    const { id } = h.service.create(spec({ trigger: { type: 'once', at: Date.now() + 3_600_000 } }));
    await h.fire(id);
    expect(h.service.get(id)).toMatchObject({ spec: { enabled: false }, state: { nextAt: null } });
    expect(turns).toHaveLength(1);
  });
});

describe('取消、超时与重启', () => {
  /** 会话一直在忙，直到收到中止 */
  const busy: Reply = ({ signal }) => new Promise((resolve) => {
    signal.addEventListener('abort', () => resolve({ state: 'cancelled' }), { once: true });
  });

  it('原会话一直忙到任务超时：记为超时，并通知接口撤回', async () => {
    const { port, requests } = fakePort((request) => { request.onAccepted(); return busy(request); });
    const h = open(port);
    const { id } = h.service.create(spec({ timeoutMs: 50 }));
    await h.fire(id);
    expect(requests[0]!.signal.aborted).toBe(true);
    expect(h.service.runs(id, 10)).toEqual([expect.objectContaining({ status: 'timeout', summary: '定时任务执行超时', sessionId: 'old-1' })]);
    expect(h.service.get(id).spec.payload).toEqual(claude);
  });

  it('同一运行编号重复调用只跑一轮，换服务实例也一样；查不到原结果时记投递不明', async () => {
    const first = fakePort();
    const agent = createLegacyAgent(first.port, options);
    const result = await agent(claude, runOf());
    expect(await agent(claude, runOf())).toEqual(result);
    const second = fakePort(undefined, first.ledger);
    expect(await createLegacyAgent(second.port, options)(claude, runOf())).toEqual(result);
    first.ledger.set('r2', undefined);
    expect(await createLegacyAgent(second.port, options)(claude, runOf({ id: 'r2' }))).toMatchObject({ status: 'attention' });
    expect([...first.turns, ...second.turns]).toEqual(['r1']);
  });

  it('执行途中重启：遗留运行记为已取消，周期任务不自动重跑，迟到的结果不写入', async () => {
    const file = tmpFile();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const first = fakePort(async (request) => { request.onAccepted(); await gate; return { state: 'done', text: '迟到' }; });
    const before = open(first.port, new SqliteSchedulerPersist(file));
    const { id } = before.service.create(spec());
    const running = before.fire(id).catch(() => {});
    await vi.waitFor(() => expect(first.turns).toHaveLength(1));
    before.service.close();

    const second = fakePort(undefined, first.ledger);
    const after = open(second.port, new SqliteSchedulerPersist(file));
    release();
    await running;
    expect(after.service.runs(id, 10)).toEqual([expect.objectContaining({ status: 'cancelled', summary: '服务重启，执行中断' })]);
    expect(after.service.get(id).spec.payload).toEqual(claude);
    expect(second.requests).toEqual([]);

    // 下一次触发是新的一次运行，仍发到原会话。
    await after.fire(id);
    expect(second.turns).toHaveLength(1);
    expect(second.turns).not.toEqual(first.turns);
    expect(second.requests[0]!.sessionId).toBe('old-1');
  });
});

it('main 写下的任务：执行前后 spec 列逐字不变，main 的读取代码仍能读出', async () => {
  const file = tmpFile();
  new SqliteSchedulerPersist(file).close();
  const old = JSON.stringify(baseSpec({ name: '旧任务', payload: claude as never }));
  const raw = () => {
    const db = new (sqlite().DatabaseSync)(file);
    try { return String(db.prepare('SELECT spec FROM schedule_task WHERE id = ?').get('t1')!.spec); } finally { db.close(); }
  };
  const seed = new (sqlite().DatabaseSync)(file);
  seed.prepare('INSERT INTO schedule_task (id,name,kind,enabled,spec,state,next_at,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)')
    .run('t1', '旧任务', 'agent', 1, old, JSON.stringify({ nextAt: null, runCount: 4, consecutiveFailures: 0 }), null, 1, 1);
  seed.close();

  const first = open(fakePort(() => ({ state: 'unavailable', cause: 'not-found' })).port, new SqliteSchedulerPersist(file));
  expect(raw()).toBe(old);
  await first.fire('t1');
  first.service.close();
  expect(raw()).toBe(old);

  const second = open(fakePort().port, new SqliteSchedulerPersist(file));
  await second.fire('t1');
  second.service.close();
  expect(raw()).toBe(old);
  const db = new SqliteSchedulerPersist(file);
  try {
    expect(db.task('t1')).toMatchObject({ spec: JSON.parse(old), state: { runCount: 6 } });
    expect(db.runs('t1').map((run) => run.status).sort()).toEqual(['fail', 'ok']);
  } finally { db.close(); }
});

it('接在 createScheduledAgent 后面：旧会话走本执行器，失败不改走新执行器', async () => {
  const kit = createKit([{ type: 'claude', accounts: [{ id: 'c1' }], capabilities: ['effort', 'model', 'resume'] }]);
  cleanups.push(() => kit.dispose());
  let result: LegacyTurnResult = { state: 'done', text: '旧会话' };
  const { port, turns } = fakePort(() => result);
  const agent = createScheduledAgent({
    engine: { registry: kit.registry, toolkitCommand: options.toolkitCommand },
    supports: () => true, owns: () => false, legacy: createLegacyAgent(port, options) as never,
  });
  expect(await agent(claude, runOf())).toMatchObject({ status: 'ok', summary: '旧会话', sessionId: 'old-1' });
  result = { state: 'unavailable', cause: 'not-found' };
  expect(await agent(claude, runOf({ id: 'r2' }))).toMatchObject({ status: 'fail' });
  expect(turns).toEqual(['r1', 'r2']);
  expect(kit.counts).toMatchObject({ open: 0, start: 0, prompt: 0 });
});
