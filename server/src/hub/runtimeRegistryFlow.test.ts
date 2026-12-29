import { expect, it, onTestFinished } from 'vitest';
import { ClaudeSession } from '../engine/adapters/claude/session.js';
import type { DriverContext } from '../engine/contract.js';
import { testDriverStart } from '../engine/testing/specFixture.js';
import { createCallRegistry } from './callRegistry.js';
import { HubChannelRegistry } from './channelRegistry.js';
import { createVerifiedLetter } from './letterProof.js';
import { createLetterScope } from './letterScope.js';
import { createRoleChannel } from './roleChannel.js';
import { createHubRoleTools } from './roleTools.js';
import { createRuntimeLease, type RuntimeLeaseDeps } from './runtimeLease.js';
import { HubStore } from './store.js';

const signal = new AbortController().signal;
const args = { baseline: { goal: '修复显示', criteria: ['刷新后仍正确'], scope: ['列表'], simpleFix: true,
  singleModule: true, unchangedContract: true, rationale: '仅列表展示字段错误' } };

function fixture() {
  const store = new HubStore(':memory:');
  const registry = new HubChannelRegistry();
  const token = Symbol();
  const workspaceAllowed = () => true;
  const detach = registry.attachChannel(source => {
    const scope = createLetterScope(() => {
      const owner = source.current();
      if (owner?.turnId) return { sessionId: owner.sessionId, turnId: owner.turnId };
    });
    const verifiedLetter = createVerifiedLetter({ store, ...scope,
      entryAt: store.entryAt.bind(store), letterById: store.letterById.bind(store) });
    const tools = createHubRoleTools({ store, workspaceAllowed, verifiedLetter, artifacts: { snapshot: () => undefined },
      now: () => 2, notify: () => {}, readSnapshot: () => ({}) });
    return createRoleChannel({ ...source, store, workspaces: { workspaceAllowed, workspaceGrant: () => token }, tools, withLetter: scope.withLetter });
  });
  onTestFinished(() => { detach(); store.close(); });
  const task = store.create({ id: 'new', actor: { role: 'user' }, fingerprint: 'new', at: 1 }, 'local', '显示错误');
  const letterId = store.letters(task.id)[0].id;
  store.mark(letterId, 'pending', 'unknown');
  store.mark(letterId, 'unknown', 'accepted');
  const runner = {}, session = {};
  const sessionId = task.owners.analyst, accountId = 'synthetic';
  // 重启时故意让所有驱动可见编号碰撞，不能靠比对字符串区分两次主调用。
  const ref = { sessionId, accountId, turnId: 'turn', toolUseId: 'use', name: 'hub_baseline' };
  let live: ReturnType<RuntimeLeaseDeps['current']>;
  function start(driverGeneration: number, stale?: RuntimeLeaseDeps['registration']) {
    const original = { kind: 'owner', authorizedMain: true, role: 'analyst', generation: Symbol(),
      taskId: task.id, revision: task.revision, workspaceId: task.workspaceId, sessionId, accountId } as const;
    const turn = { ...original, turnId: ref.turnId, turnGeneration: Symbol(), messageIds: [letterId], letterId };
    const proof = { ...ref, source: 'main', generation: turn.generation, turnGeneration: turn.turnGeneration, instance: {} } as const;
    const calls = createCallRegistry({ current: () => turn, mainCall: () => proof });
    const state: NonNullable<typeof live> = { runner, session, driverGeneration, owner: turn };
    live = state;
    const lease = createRuntimeLease({ registry, runner, session, original, driverGeneration, current: () => live,
      signal: new AbortController().signal, registration: key => (stale ?? calls.registration)(key) });
    onTestFinished(() => { calls.close(); lease.close(); });
    // 只构造实际驱动对象，不 open、不创建 CLI。模拟宿主在提交后更新 live 和退出后回收原租约。
    const spec = testDriverStart('claude', { sessionId, cwd: '/synthetic', account: { accountId, home: '/synthetic', env: {} },
      resources: { revision: '1', tools: { disable: [], disableCategories: [] }, cosyeeTools: [...lease.tools.definitions(sessionId)], mcp: [], skills: [] },
      systemPrompt: '' });
    const driver = () => new ClaudeSession({ machine: 'local' } as DriverContext, spec, () => {});
    state.driver = driver();
    expect(lease.commit(state.driver)).toBe(true);
    const release = calls.register();
    if (!release) throw new Error('主调用登记失败');
    return { ...lease, calls, release, replaceDriver() { state.driver = driver(); }, useCurrent() { stale = undefined; } };
  }
  function unchanged() {
    expect(store.history(task.id)).toHaveLength(1);
    expect(store.letterById(letterId)?.state).toBe('accepted');
  }
  return { start, ref, unchanged, detach, store, task, letterId };
}

it('同一 Session 新驱动拒绝旧回合的同号有效登记，旧停止迟到也只允许新登记结信一次', async () => {
  const { start, ref, unchanged, store, task, letterId } = fixture();
  const old = start(1);
  const pending = old.tools.authorize(ref)!;
  const next = start(3, old.calls.registration);
  expect(old.calls.registration(ref)?.operationId).toBe(pending.operationId);
  expect(next.tools.authorize(ref)).toBeUndefined();
  next.useCurrent();
  const fresh = next.tools.authorize(ref)!;
  expect(fresh.operationId).toBe(pending.operationId);
  expect((await pending.execute(args, signal)).isError).toBe(true);
  unchanged();
  old.release();
  old.calls.close();
  old.close();
  expect((await fresh.execute(args, signal)).isError).not.toBe(true);
  expect(store.history(task.id)).toHaveLength(2);
  expect(store.entryAt(task.id, 2)?.operation.handledLetterId).toBe(letterId);
  expect(store.letterById(letterId)?.state).toBe('handled');
});

it.each(['驱动对象被换', '调用注销', '回合关闭', '租约关闭', '通道解绑'])('%s 后，待执行的真实基线操作不能落库或结信', async reason => {
  const { start, ref, unchanged, detach } = fixture();
  const active = start(1);
  const pending = active.tools.authorize(ref)!;
  switch (reason) {
    case '驱动对象被换': active.replaceDriver(); break;
    case '调用注销': active.release(); break;
    case '回合关闭': active.calls.close(); break;
    case '租约关闭': active.close(); break;
    case '通道解绑': detach(); break;
  }
  expect((await pending.execute(args, signal)).isError).toBe(true);
  unchanged();
});
