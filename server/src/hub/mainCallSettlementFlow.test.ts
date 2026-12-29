import { mkdtempSync, rmdirSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import * as calls from './callRegistry.js';
import type { CosyeeToolResult } from '../engine/contract.js';
import { HubChannelRegistry } from './channelRegistry.js';
import { createVerifiedLetter } from './letterProof.js';
import { createLetterScope } from './letterScope.js';
import { createMainCallBinding } from './mainCallBinding.js';
import { createRoleChannel } from './roleChannel.js';
import { createRoleReader } from './roleReader.js';
import { createHubRoleTools } from './roleTools.js';
import { createRuntimeLease } from './runtimeLease.js';
import { HubStore } from './store.js';

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const dispose of cleanup.splice(0).reverse()) dispose();
});

function baseline(goal: string) {
  return { baseline: { goal, criteria: ['刷新后仍正确'], scope: ['列表'], simpleFix: true,
    singleModule: true, unchangedContract: true, rationale: '仅列表展示字段错误' } };
}
const failed = { isError: true, content: [{ type: 'text', text: '未能确认管家操作结果，请由宿主按原操作号核对' }] };
function result(value: CosyeeToolResult | undefined) {
  expect(value?.isError).not.toBe(true);
  const part = value?.content[0];
  if (part?.type !== 'text') throw new Error('缺少工具结果');
  return JSON.parse(part.text);
}

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'cosyee-main-call-'));
  const file = join(dir, 'hub.sqlite');
  cleanup.push(() => {
    for (const suffix of ['', '-wal', '-shm', '-journal']) rmSync(file + suffix, { force: true });
    rmdirSync(dir);
  });
  const store = new HubStore(file);
  cleanup.push(() => store.close());
  const task = store.create({ id: 'new', actor: { role: 'user' }, fingerprint: 'new', at: 1 }, 'local', '列表显示错误');
  const letters = store.letters(task.id);
  expect(letters).toHaveLength(1);
  const letterId = letters[0].id;
  store.mark(letterId, 'pending', 'unknown');
  store.mark(letterId, 'unknown', 'accepted');
  const sessionId = task.owners.analyst, accountId = 'synthetic', turnId = 'turn';
  const original = { kind: 'owner', authorizedMain: true, role: 'analyst', generation: Symbol(),
    taskId: task.id, revision: task.revision, workspaceId: task.workspaceId, sessionId, accountId } as const;
  const start = { turnId, startedBy: 'message' as const, messageIds: [letterId], startedAt: 2 };
  const letterById = store.letterById.bind(store), entryAt = store.entryAt.bind(store);
  const binding = createMainCallBinding({ original, current: () => ({ ...original, start }), letterById });
  cleanup.push(binding.close);
  const registry = new HubChannelRegistry();
  let scope!: ReturnType<typeof createLetterScope>;
  const token = Symbol();
  const workspaceGrant = () => token;
  const workspaceAllowed = (id: string) => id === task.workspaceId;
  cleanup.push(registry.attachChannel(source => {
    scope = createLetterScope(() => {
      const owner = source.current();
      if (owner?.turnId) return { sessionId: owner.sessionId, turnId: owner.turnId };
    });
    const verifiedLetter = createVerifiedLetter({ ...scope, store, entryAt, letterById });
    const reader = createRoleReader({ store, workspaceAllowed, workspaceGrant, entryAt });
    const tools = createHubRoleTools({ store, workspaceAllowed, verifiedLetter, artifacts: { snapshot: () => undefined },
      now: () => 3, notify: () => {}, readSnapshot: () => ({}) }, reader);
    return createRoleChannel({ ...source, tools, store, workspaces: { workspaceAllowed, workspaceGrant }, withLetter: scope.withLetter });
  }));
  const attempt = { runner: {}, session: {}, driverGeneration: 1 };
  const startup = new AbortController();
  let driver: object | undefined;
  const lease = createRuntimeLease({ ...attempt, registry, original, registration: binding.registration,
    signal: startup.signal, current: () => ({ ...attempt, driver, owner: { ...original, turnId } }) });
  cleanup.push(lease.close);
  driver = {};
  expect(lease.commit(driver)).toBe(true);
  const turn = binding.start(start)!;
  function request(toolUseId: string, name = 'hub_baseline') {
    const ref = { sessionId, accountId, turnId, toolUseId, name };
    const controller = new AbortController();
    const req = { server_name: 'cosyee', tool_use_id: toolUseId,
      message: { id: toolUseId, method: 'tools/call', params: { name } } };
    const block = { type: 'tool_use', id: toolUseId, name: `mcp__cosyee__${name}` };
    function observe(parent: string | null = null) {
      turn.observe({ type: 'stream_event', parent_tool_use_id: parent,
        event: { type: 'content_block_start', content_block: block } });
      turn.observe({ type: 'assistant', parent_tool_use_id: parent, message: { content: [block] } });
    }
    const authorize = () => lease.tools.authorize(ref);
    function run<T>(invoke: () => Promise<T>) { return turn.run(req, controller.signal, invoke); }
    function execute(args: Record<string, unknown>, beforeExecute: () => Promise<void> = async () => {}) {
      observe();
      return run(async () => {
        const grant = authorize();
        if (!grant) throw new Error('未获得主调用授权');
        await beforeExecute();
        return { operationId: grant.operationId, value: await grant.execute(args, controller.signal) };
      });
    }
    return { controller, observe, authorize, run, execute };
  }
  function idle() {
    expect(scope.execution()).toBeUndefined();
    const probe = { ...original, turnId, letterId, operationId: 'probe' };
    if (startup.signal.aborted) {
      expect(scope.currentTurn()).toBeUndefined();
      expect(() => scope.withLetter(probe, () => { throw new Error('撤权后不应进入探测'); }))
        .toThrowError(expect.objectContaining({ status: 403, message: '当前回合不能使用该来信登记' }));
    } else {
      // execution 为空不足以证明 busy 已释放；同步再入一次，不触发业务。
      scope.withLetter(probe, () => {
        expect(scope.execution()?.operationId).toBe('probe');
      });
    }
    expect(scope.execution()).toBeUndefined();
  }
  function unchanged() {
    expect(store.bySession(sessionId)).toEqual(task);
    expect(store.history(task.id)).toHaveLength(1);
    expect(letterById(letterId)?.state).toBe('accepted');
    idle();
  }
  function settled(write: { operationId: string; value: CosyeeToolResult } | undefined, goal: string) {
    expect(result(write?.value)).toEqual({ status: 'recorded', taskId: task.id, revision: task.revision + 1 });
    expect(store.history(task.id)).toHaveLength(2);
    expect(entryAt(task.id, task.revision + 1)?.operation).toMatchObject({
      id: JSON.stringify(['session', sessionId, write!.operationId]), handledLetterId: letterId,
      actor: { role: 'analyst', sessionId },
    });
    expect(store.bySession(sessionId)).toMatchObject({ revision: task.revision + 1, ...baseline(goal) });
    expect(letterById(letterId)?.state).toBe('handled');
    idle();
  }
  unchanged();
  return { request, task, startup, unchanged, settled, file };
}

it('同轮真实上下文读取不结信，随后仅基线操作入账并结信', async () => {
  const { request, task, unchanged, settled } = fixture();
  const read = await request('read', 'hub_context').execute({});
  expect(result(read?.value)).toMatchObject({ taskId: task.id, revision: task.revision, original: task.original,
    phase: task.phase, role: 'analyst', decisions: [], nextOffset: null });
  unchanged();
  const write = await request('write').execute(baseline('修复显示'));
  expect(write?.operationId).not.toBe(read?.operationId);
  settled(write, '修复显示');
});

it.each([0, 1])('同轮两笔均已授权，第 %i 笔先执行时仅该笔提交', async winner => {
  const { request, unchanged, settled } = fixture();
  // 两次 run 都同步完成登记及授权才越过各自的闸门，不靠计时器猜测顺序。
  const entered: string[] = [];
  const writes = ['先登记', '后登记'].map(goal => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const pending = request(goal).execute(baseline(goal), () => { entered.push(goal); return gate; });
    return { goal, release, pending };
  });
  expect(entered).toEqual(['先登记', '后登记']);
  unchanged();
  const first = writes[winner], second = writes[1 - winner];
  first.release();
  const saved = await first.pending;
  second.release();
  const rejected = await second.pending;
  expect(rejected?.operationId).not.toBe(saved?.operationId);
  expect(rejected?.value).toEqual(failed);
  settled(saved, first.goal);
});

it('验收条件为空被规则拒绝后原信和任务未变，同轮新调用可结信', async () => {
  const { request, unchanged, settled } = fixture();
  const invalid = baseline('无效');
  invalid.baseline.criteria = [];
  const bad = await request('bad').execute(invalid);
  expect(bad?.value).toEqual(failed);
  unchanged();
  settled(await request('retry').execute(baseline('修复显示')), '修复显示');
});

it('原信已更新但追加日志失败时 SQLite 回滚整笔，解除故障后同轮仍可写', async () => {
  const { file, request, unchanged, settled } = fixture();
  const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
  const db = new DatabaseSync(file);
  try {
    db.exec(`CREATE TRIGGER reject_append BEFORE INSERT ON hub_journal
      WHEN EXISTS (SELECT 1 FROM hub_letters WHERE state='handled')
      BEGIN SELECT RAISE(ABORT, 'synthetic append failure'); END`);
    expect((await request('rollback').execute(baseline('回滚')))?.value).toEqual(failed);
    unchanged();
    db.exec('DROP TRIGGER reject_append');
  } finally { db.close(); }
  settled(await request('recover').execute(baseline('恢复')), '恢复');
});

it('单次 MCP 取消只撤本次授权，另一笔在途调用仍能结信', async () => {
  const { request, startup, unchanged, settled } = fixture();
  const aborted = request('cancel');
  const pending = aborted.execute(baseline('取消'));
  const other = request('keep').execute(baseline('保留'), async () => {
    aborted.controller.abort();
    expect((await pending)?.value).toEqual(failed);
    expect(startup.signal.aborted).toBe(false);
    unchanged();
  });
  settled(await other, '保留');
});

it('撤销运行租约后在途和新调用都不能写，独立的 MCP 信号未取消', async () => {
  // 离开 run 后直接查 binding 会因异步作用域已清空而假绿。仅在检查释放时重放原正证，
  // 让真实登记表必须按实例查 active；保留的工具名不是在途项。
  type Proof = NonNullable<ReturnType<calls.CallRegistryDeps['mainCall']>>;
  const captured: Proof[] = [];
  let inspect: Proof | undefined;
  let table!: ReturnType<typeof calls.createCallRegistry>;
  const create = calls.createCallRegistry;
  const spy = vi.spyOn(calls, 'createCallRegistry').mockImplementationOnce(deps => {
    table = create({ ...deps, mainCall: () => inspect ?? deps.mainCall() });
    return { ...table, register() {
      const release = table.register();
      const proof = deps.mainCall();
      if (release && proof && table.registration(proof)) captured.push(proof);
      return release;
    } };
  });
  const { request, startup, unchanged } = (() => {
    try { return fixture(); } finally { spy.mockRestore(); }
  })();
  const old = request('old');
  const pending = old.execute(baseline('撤销'));
  startup.abort();
  expect(old.controller.signal.aborted).toBe(false);
  expect((await pending)?.value).toEqual({ isError: true, content: [{ type: 'text', text: '管家运行实例已失效' }] });
  const next = request('next');
  next.observe();
  expect(await next.run(async () => {
    expect(next.authorize()).toBeUndefined();
    return 'checked';
  })).toBe('checked');
  expect(captured.map(call => call.toolUseId)).toEqual(['old', 'next']);
  for (const proof of captured) {
    inspect = proof;
    expect(table.registration(proof)).toBeUndefined();
  }
  inspect = undefined;
  unchanged();
});

it('父请求异步作用域不能给子调用或未观察的调用授权；退出后不继承登记', async () => {
  const { request, unchanged, settled } = fixture();
  const parent = request('parent');
  const saved = await parent.execute(baseline('主调用'), async () => {
    await Promise.resolve();
    const child = request('child');
    child.observe('parent');
    for (const other of [child, request('unseen')]) {
      expect(other.authorize()).toBeUndefined();
      expect(await other.run(async () => { throw new Error('无正证不应进入执行作用域'); })).toBeUndefined();
      expect(parent.authorize()).toBeDefined();
    }
    unchanged();
  });
  expect(parent.authorize()).toBeUndefined();
  settled(saved, '主调用');
});
