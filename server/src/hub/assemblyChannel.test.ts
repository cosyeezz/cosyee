import { strict as assert } from 'node:assert';
import { hubRoute } from './routes.js';
import { HubChannelRegistry } from './channelRegistry.js';
import type { HubSnapshot } from './view.js';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { normalizeDir } from '../paths.js';
import { artifactSemantics } from './artifactSemantics.js';
import { transition } from './rules.js';
import type { RunGrant, RunObservation } from './runCollector.js';
import { assembleRuntimeHub, type HubRuntimeHost } from './assembly.js';
import type { Letter, TaskStore } from './contract.js';
import type { RoleChannelDeps, RoleRegistration } from './roleChannel.js';

function fixture(front?: HubRuntimeHost['front'], channels?: HubChannelRegistry) {
  const temp = realpathSync(tmpdir());
  const dir = mkdtempSync(join(temp, 'cosyee-hub-channel-'));
  const workspace = { id: 'local', path: normalizeDir(dir), identity: Symbol() };
  const sent: Letter[] = [];
  const report = vi.fn();
  const detach = vi.fn();
  let hub: ReturnType<typeof assembleRuntimeHub> | undefined;
  let collect!: Parameters<HubRuntimeHost['attachChannel']>[1];
  let grant: RunGrant | undefined;
  const observations = new Map<symbol, RunObservation>();
  let store!: TaskStore;
  let bind!: Parameters<HubRuntimeHost['attachChannel']>[0];
  onTestFinished(async () => {
    if (hub) await hub.close();
    assert(dirname(dir) === temp && basename(dir).startsWith('cosyee-hub-channel-') && realpathSync(dir) === dir);
    rmSync(dir, { recursive: true });
    expect(report).not.toHaveBeenCalled();
  });
  const host: HubRuntimeHost = {
    databasePath: join(dir, 'hub.sqlite'), report,
    authority: { grants: () => [workspace], inspect: p => p === workspace.path ? workspace : undefined,
      registered: () => undefined },
    gate: { authorize: () => undefined },
    front: { answer: async () => 'unknown', inspect: async () => 'unknown' },
    proposals: { target: () => undefined, consume: async () => undefined },
    runs: { current: () => grant, async consume(key) {
      const record = observations.get(key);
      observations.delete(key);
      return record;
    } },
    attachChannel(factory, register) { bind = factory; collect = register; return detach; },
  };
  hub = assembleRuntimeHub(host, {
    local: { list: () => ({ current: workspace.path, list: [{ name: '工程', path: workspace.path }] }) },
    owners(db) {
      store = db;
      // 宿主校验后、组装收件箱与通道前，替换本用例的两个端口。
      if (front) host.front = front;
      if (channels) host.attachChannel = factory => channels.attachChannel(factory);
      return {
        async ensureOwner() {},
        async inspectLetter() { return 'unknown'; },
        async deliverLetter(letter) { sent.push(letter); return 'accepted'; },
      };
    },
  });
  async function create(clientId: string, text: string) {
    const result = hub!.handle('POST', '/api/hub/send', { clientId, text, target: { kind: 'new', workspaceId: workspace.id } });
    expect(result.status).toBe(200);
    await hub!.recover();
    const letter = sent.at(-1)!;
    expect(letter).toMatchObject({ text, to: 'analyst' });
    const { taskId, sessionId, revision } = letter;
    expect(store.letters(taskId)).toMatchObject([{ id: letter.id, state: 'accepted' }]);
    const original: RoleChannelDeps['original'] = { kind: 'owner', generation: Symbol(), authorizedMain: true,
      role: 'analyst', accountId: 'synthetic', workspaceId: workspace.id, taskId, sessionId, revision };
    const turnId = `turn-${clientId}`;
    let liveTurn = turnId;
    const calls = new Map<string, RoleRegistration>();
    const channel = bind({ original, current: () => ({ ...original, turnId: liveTurn }),
      registration: ref => calls.get(ref.toolUseId) });
    function register(name: string, letterId = letter.id) {
      const toolUseId = `${clientId}-${calls.size}`;
      const ref = { sessionId, accountId: original.accountId, turnId, name, toolUseId };
      calls.set(toolUseId, { ...original, ...ref, letterId, operationId: `op-${toolUseId}`, callGeneration: Symbol() });
      return ref;
    }
    return { channel, letter, register, setTurn(value: string) { liveTurn = value; } };
  }
  return { hub, store, workspace, create, detach, bind, collect, observations, authorize(value: RunGrant) { grant = value; } };
}

it('HTTP 读取正文期间重授，旧请求不能以新代次创建任务', async () => {
  const { hub, workspace, store } = fixture();
  const body = { clientId: 'ws34', text: '排序', target: { kind: 'new', workspaceId: workspace.id } };
  const response = await hubRoute(hub, 'POST', '/api/hub/send', async () => {
    await Promise.resolve();
    workspace.identity = Symbol();
    return body;
  });
  expect(response.status).toBe(403);
  expect(store.snapshot().tasks).toEqual([]);
  expect((await hubRoute(hub, 'POST', '/api/hub/send', async () => body)).status).toBe(200);
  await hub.recover();
});

it.each(['submit', 'accept'])('决定改变但授权号和版次未变时，运行通道拒绝旧实测：%s', async stage => {
  const { hub, store, create, bind, collect, observations, authorize } = fixture();
  const { letter } = await create('evidence', '修复列表显示');
  const { taskId } = letter;
  const current = () => store.get(taskId)!;
  const { workspaceId, owners } = current();
  let sequence = 0;
  async function call(role: 'analyst' | 'architect', name: string, args: Record<string, unknown>, reject = false) {
    const before = current();
    const sessionId = owners[role];
    const original = { kind: 'owner', generation: Symbol(), authorizedMain: true, role, accountId: 'synthetic',
      workspaceId, taskId, sessionId, revision: before.revision } as const;
    const ref = { sessionId, accountId: original.accountId, turnId: `turn-${++sequence}`, name, toolUseId: 'tool' };
    const registration = { ...original, ...ref, letterId: null, operationId: `op-${sequence}`, callGeneration: Symbol() };
    const channel = bind({ original, current: () => ({ ...original, turnId: ref.turnId }), registration: () => registration });
    const result = await channel.authorize(ref)!.execute(args, new AbortController().signal);
    expect(result.isError === true).toBe(reject);
    if (reject) expect(current()).toEqual(before);
    else expect(current().revision).toBe(before.revision + 1);
    await hub.recover();
  }
  async function action(body: object) {
    expect(hub.handle('POST', '/api/hub/action', { clientId: `user-${++sequence}`, action: body }).status).toBe(200);
    await hub.recover();
  }
  const criterion = '刷新后仍正确';
  await call('analyst', 'hub_baseline', { baseline: { goal: letter.text, criteria: [criterion], scope: ['列表'],
    simpleFix: true, singleModule: true, unchangedContract: true, rationale: '仅修正展示字段' } });
  await action({ type: 'intent', key: current().intentKey, op: 'confirm' });
  const { requirement, contract } = current();
  const old = { taskId, workspaceId, requirement, contract, version: 1, architectSessionId: owners.architect,
    sourceId: 'runner', instanceId: 'instance', grantId: 'same', commit: 'tip', base: 'base', environment: 'local',
    semantics: artifactSemantics(current()) };
  const observed = { criterion, wiring: '列表 → 名称', method: '刷新页面' };
  async function measure(actual: RunGrant, ref: string) {
    const key = Symbol();
    observations.set(key, { actual, ref, ...observed, bytes: Buffer.from(ref), assertions: [true], exitCode: 0,
      entryObserved: true, missed: [], covers: [] });
    return collect('run', taskId, workspaceId, key);
  }
  authorize(old);
  const log = await measure(old, 'old');
  const delivery = { requirement, contract, version: 1, commit: old.commit, base: old.base, summary: criterion,
    choices: [], risks: [], evidence: [{ ...observed, environment: old.environment, result: 'pass' as const, log }] };
  await call('architect', 'hub_ask', { decision: { kind: 'behavior', question: '空值如何展示？', options: [
    { id: 'dash', label: '横线', effect: '显示横线' }, { id: 'blank', label: '留空', effect: '不显示' }] } });
  await action({ type: 'decide', key: current().decisions[0].key, optionId: 'dash' });
  expect(current()).toMatchObject({ phase: 'build', requirement, contract });
  await expect(measure(old, 'late')).rejects.toMatchObject({ status: 403 });
  const accept = { version: 1, pass: true, reason: '已复核刷新结果' };
  if (stage === 'accept') {
    // 验收阶段禁止 ask。模拟旧版仅走业务规则、漏核工件而持久化的交付。
    const actor = { role: 'architect', sessionId: owners.architect } as const;
    const command = { type: 'submit', delivery } as const;
    const at = Date.now();
    store.commit({ actor, at, id: 'legacy', fingerprint: 'legacy' }, current().revision, command,
      transition(current(), actor, command, at));
    expect(current().phase).toBe('acceptance');
    await call('analyst', 'hub_accept', accept, true);
    authorize({ ...old, semantics: artifactSemantics(current()) });
    await call('analyst', 'hub_accept', accept, true);
    return;
  }
  await call('architect', 'hub_submit', { delivery }, true);
  const fresh = { ...old, semantics: artifactSemantics(current()) };
  authorize(fresh);
  await call('architect', 'hub_submit', { delivery }, true);
  delivery.evidence[0].log = await measure(fresh, 'fresh');
  await call('architect', 'hub_submit', { delivery });
  await call('analyst', 'hub_accept', accept);
  expect(current().phase).toBe('delivery');
  authorize(old);
  const merge = { type: 'deliver', op: 'merge', key: current().deliveryKey };
  expect(hub.handle('POST', '/api/hub/action', { clientId: 'stale', action: merge }).status).toBe(503);
  authorize(fresh);
  const pending = current();
  expect(hub.handle('POST', '/api/hub/action', { clientId: 'fresh', action: merge }).status).toBe(503);
  expect(current()).toEqual(pending);
});

it('总装主通道只读上下文不结信，按原回合与原信提交，换版和关闭均撤销已发授权', async () => {
  const { hub, store, create, detach } = fixture();
  const first = await create('list', '修复列表显示');
  const other = await create('sort', '修复排序');
  const { channel, letter, register } = first;
  const { taskId, sessionId, revision } = letter;
  const signal = new AbortController().signal;
  const baseline = { goal: '修复列表显示', criteria: ['刷新后仍正确'], scope: ['列表'], simpleFix: true,
    singleModule: true, unchangedContract: true, rationale: '仅修正展示字段' };
  expect(channel.definitions(sessionId).map(spec => spec.name)).toEqual(expect.arrayContaining(['hub_context', 'hub_baseline']));
  expect(channel.definitions(other.letter.sessionId)).toEqual([]);
  const read = register('hub_context');
  const context = channel.authorize(read)!;
  const result = await context.execute({}, signal);
  expect(result.isError).not.toBe(true);
  expect(result.content).toMatchObject([{ type: 'text', text: expect.stringContaining(letter.text) }]);
  expect(store.history(taskId)).toHaveLength(1);
  expect(store.letters(taskId)[0].state).toBe('accepted');

  const ref = register('hub_baseline');
  expect(channel.authorize({ ...ref, turnId: 'wrong' })).toBeUndefined();
  expect(channel.authorize({ ...ref, sessionId: other.letter.sessionId })).toBeUndefined();
  expect(channel.authorize({ ...ref, toolUseId: read.toolUseId })).toBeUndefined();
  const late = channel.authorize(ref)!;
  first.setTurn('next-turn');
  expect(channel.authorize(ref)).toBeUndefined();
  expect((await late.execute({ baseline }, signal)).isError).toBe(true);
  first.setTurn(ref.turnId);
  // 登记本身匹配，但关联了另一个任务确已受理的首信，必须由同库原信核验拒绝。
  const crossed = channel.authorize(register('hub_baseline', other.letter.id))!;
  expect((await crossed.execute({ baseline }, signal)).isError).toBe(true);
  for (const m of [letter, other.letter]) {
    expect(store.history(m.taskId)).toHaveLength(1);
    expect(store.letters(m.taskId)).toMatchObject([{ id: m.id, state: 'accepted' }]);
  }

  const write = channel.authorize(register('hub_baseline'))!;
  expect((await write.execute({ baseline }, signal)).isError).not.toBe(true);
  await hub.recover();
  expect(store.get(taskId)).toMatchObject({ phase: 'intent', revision: revision + 1, baseline });
  expect(store.history(taskId).at(-1)!.operation.handledLetterId).toBe(letter.id);
  expect(store.letters(taskId)).toMatchObject([{ id: letter.id, state: 'handled' }]);
  expect(store.letters(other.letter.taskId)[0].state).toBe('accepted');
  expect(channel.definitions(sessionId)).toEqual([]);
  expect(channel.authorize(read)).toBeUndefined();
  expect((await context.execute({}, signal)).isError).toBe(true);
  expect((await write.execute({ baseline }, signal)).isError).toBe(true);

  // 用未换版的另一个通道区分关闭撤权和版本过期。
  const active = other.register('hub_context');
  expect(other.channel.definitions(active.sessionId).map(spec => spec.name)).toContain(active.name);
  const held = other.channel.authorize(active)!;
  expect(held.authorizedMain).toBe(true);
  await hub.close();
  expect(detach).toHaveBeenCalledTimes(1);
  expect(other.channel.definitions(active.sessionId)).toEqual([]);
  expect(other.channel.authorize(active)).toBeUndefined();
  expect((await held.execute({}, signal)).isError).toBe(true);
});

it('真实前台收件正在等待答复时撤销单角色通道，不停止前台且答复仍能落盘', async () => {
  const channels = new HubChannelRegistry();
  let enter!: () => void, release!: () => void;
  const waiting = new Promise<void>(resolve => { enter = resolve; });
  const barrier = new Promise<void>(resolve => { release = resolve; });
  const stop = vi.fn(async () => {});
  const answer = vi.fn(async ({ id }: { id: string }) => {
    enter(); await barrier;
    return { id, kind: 'answer' as const, text: '在设置中查看' };
  });
  const { hub, store } = fixture({ answer, inspect: async () => 'unknown', stop }, channels);
  const send = (body: unknown) => hub.handle('POST', '/api/hub/send', body).body as HubSnapshot;
  const task = store.get(send({ clientId: 'new', text: '修复列表', target: { kind: 'new', workspaceId: 'local' } }).items[0].id)!;
  const original = { kind: 'owner', authorizedMain: true, role: 'analyst', sessionId: task.owners.analyst,
    generation: Symbol(), taskId: task.id, revision: task.revision, workspaceId: task.workspaceId, accountId: 'synthetic' } as const;
  const channel = channels.register({ original, current: () => original, registration: () => undefined });
  const question = { clientId: 'auto', text: '在哪里查看？', target: { kind: 'auto' } };
  try {
    send(question);
    await waiting;
    expect(answer).toHaveBeenCalledOnce();
    expect(channel.tools.definitions(original.sessionId).length).toBeGreaterThan(0);
    channel.detach();
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(channel.tools.definitions(original.sessionId)).toEqual([]);
    expect(stop).not.toHaveBeenCalled();
  } finally { release(); }
  await hub.recover();
  expect(send(question).flow.filter(row => row.kind === 'front' && row.text === '在设置中查看')).toHaveLength(1);
  await hub.close();
  expect(stop).toHaveBeenCalledOnce();
});
