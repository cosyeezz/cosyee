import { strict as assert } from 'node:assert';
import { createHash } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { PassThrough } from 'node:stream';
import { expect, it, onTestFinished, vi } from 'vitest';
import { createHandler, type HttpDeps } from '../http.js';
import { normalizeDir } from '../paths.js';
import { artifactSemantics } from './artifactSemantics.js';
import type { ProposalObservation, ProposalTarget } from './proposalCollector.js';
import type { RunGrant, RunObservation } from './runCollector.js';
import { assembleRuntimeHub, type HubRuntimeHost } from './assembly.js';
import { createCallRegistry } from './callRegistry.js';
import { HubChannelRegistry } from './channelRegistry.js';
import type { Delivery, Letter, Role, TaskStore } from './contract.js';
import type { HubSnapshot } from './view.js';

function runtime() {
  const temp = realpathSync(tmpdir());
  const dir = mkdtempSync(join(temp, 'cosyee-hub-runtime-flow-'));
  const workspace = { id: 'local', path: normalizeDir(dir), identity: Symbol() };
  const channels = new HubChannelRegistry();
  let collect!: Parameters<HubRuntimeHost['attachChannel']>[1];
  let grant: RunGrant | undefined;
  let design: ProposalTarget | undefined;
  const designs = new Map<symbol, ProposalObservation>();
  const runs = new Map<symbol, RunObservation>();
  function consume<T>(records: Map<symbol, T>, key: symbol) {
    const record = records.get(key);
    records.delete(key);
    return record;
  }
  const target = { commit: 'tip', base: 'base', environment: 'local' };
  const sent: Letter[] = [];
  const report = vi.fn();
  let store!: TaskStore;
  let hub: ReturnType<typeof assembleRuntimeHub> | undefined;
  onTestFinished(async () => {
    if (hub) await hub.close();
    assert(dirname(dir) === temp && basename(dir).startsWith('cosyee-hub-runtime-flow-') && realpathSync(dir) === dir);
    rmSync(dir, { recursive: true });
    expect(report).not.toHaveBeenCalled();
  });
  const host: HubRuntimeHost = {
    databasePath: join(dir, 'hub.sqlite'), report,
    attachChannel(bind, register) { collect = register; return channels.attachChannel(bind); },
    authority: { grants: () => [workspace], inspect: p => p === workspace.path ? workspace : undefined,
      registered: () => undefined },
    gate: { authorize: () => undefined },
    front: { answer: async () => 'unknown', inspect: async () => 'unknown' },
    runs: { current: () => grant, consume: async key => consume(runs, key) },
    proposals: { target: () => design, consume: async key => consume(designs, key) },
  };
  hub = assembleRuntimeHub(host, {
    local: { list: () => ({ current: workspace.path, list: [{ path: workspace.path, name: '工程' }] }) },
    owners(db) {
      store = db;
      return { async ensureOwner() {}, async inspectLetter() { return 'unknown'; },
        async deliverLetter(letter) { sent.push(letter); return 'accepted'; } };
    },
  });
  const handler = createHandler({ port: () => 12345, authToken: 'ui', agentToken: 'agent', hubApi: hub } as unknown as HttpDeps);
  async function http(path = '', body?: unknown, expected = 200): Promise<HubSnapshot> {
    const req = Object.assign(new PassThrough(), { method: body ? 'POST' : 'GET', url: `/api/hub${path}`,
      socket: { remoteAddress: '127.0.0.1' }, headers: { host: '127.0.0.1:12345', 'x-cosyee-token': 'ui' } });
    let status = 0, raw = '';
    const res = { req, writeHead(code: number) { status = code; }, end(data: string) { raw = data; } };
    req.end(JSON.stringify(body));
    await handler(req as unknown as IncomingMessage, res as unknown as ServerResponse);
    expect(status).toBe(expected);
    await hub!.recover();
    return JSON.parse(raw);
  }
  return { channels, target, sent, store, hub, http, collect, designs, runs,
    authorize(value: RunGrant, proposal?: ProposalTarget) { grant = value; design = proposal; } };
}

it('跨模块重审、退修与重验按原信重签主回合，无合并器时可修改或放弃但不能批准', async () => {
  const { channels, target, sent, store, hub, http, collect, designs, runs, authorize } = runtime();
  const goal = '导出全部筛选结果';
  const created = await http('/send', { clientId: 'create', text: goal, target: { kind: 'new', workspaceId: 'local' } });
  const taskId = created.items[0].id;
  const current = () => store.get(taskId)!;
  const { owners, workspaceId } = current();
  const signal = new AbortController().signal;
  let consumed = 0;
  async function turn(role: Role, name: string, args: Record<string, unknown>) {
    const { revision } = current();
    const sessionId = owners[role];
    const letter = sent[consumed];
    expect(letter).toMatchObject({ taskId, revision, sessionId, to: role });
    expect(store.letters(taskId)[consumed]).toMatchObject({ id: letter.id, state: 'accepted' });
    const original = { kind: 'owner', authorizedMain: true, role, sessionId, taskId, workspaceId, revision,
      generation: Symbol(), accountId: 'synthetic' } as const;
    const live = { ...original, turnId: `turn-${letter.id}`, turnGeneration: Symbol(), messageIds: [letter.id], letterId: letter.id };
    const ref = { sessionId, accountId: live.accountId, turnId: live.turnId, toolUseId: 'call-1', name };
    const proof = { ...ref, source: 'main', generation: live.generation, turnGeneration: live.turnGeneration, instance: {} } as const;
    const calls = createCallRegistry({ current: () => live, mainCall: () => proof });
    const { tools, detach } = channels.register({ original, current: () => live, registration: calls.registration });
    try {
      expect(tools.definitions(sessionId).map(spec => spec.name)).toContain(name);
      expect(tools.authorize(ref)).toBeUndefined();
      const release = calls.register();
      assert(release);
      try {
        const grant = tools.authorize(ref)!;
        expect((await grant.execute(args, signal)).isError).not.toBe(true);
        expect(current().revision).toBe(revision + 1);
        expect(store.history(taskId).at(-1)!.operation.handledLetterId).toBe(letter.id);
        expect(store.letters(taskId)[consumed++].state).toBe('handled');
        // 旧授权尚未释放，但业务已经换版，重复回调不得再写。
        expect((await grant.execute(args, signal)).isError).toBe(true);
        expect(current().revision).toBe(revision + 1);
      } finally { release(); }
    } finally { calls.close(); detach(); }
    await hub.recover();
  }

  async function confirm(criterion: string) {
    await turn('analyst', 'hub_baseline', { baseline: { goal, scope: ['列表', '查询'], criteria: [criterion],
      simpleFix: false, singleModule: false, unchangedContract: false, rationale: '新增跨模块全量查询接口' } });
    const intent = (await http()).flow.find(e => e.kind === 'intent' && !e.settled)!;
    await http('/action', { clientId: `confirm-${current().requirement}`, action: { type: 'intent', key: intent.key, op: 'confirm' } });
    expect(current().phase).toBe('design');
  }
  function binding(contract: number, version: number): RunGrant {
    return { ...target, taskId, workspaceId, architectSessionId: owners.architect, requirement: current().requirement,
      contract, version, sourceId: 'runner', instanceId: 'instance', grantId: 'grant', semantics: artifactSemantics(current()) };
  }
  async function review(contract: number, pass: boolean) {
    const wiring = pass ? ['列表 → 导出', '导出 → 全量查询'] : ['列表 → 导出'];
    const bytes = Buffer.from(wiring.join('\n'));
    const artifact = { ref: `design-${contract}`, digest: createHash('sha256').update(bytes).digest('hex') };
    const { requirement } = current();
    const actual = binding(contract, current().submission + 1);
    authorize(actual, { grant: actual, ...artifact, wiring });
    const key = Symbol();
    designs.set(key, { actual, ref: artifact.ref, bytes });
    expect(await collect('proposal', taskId, workspaceId, key)).toEqual(artifact);
    await turn('architect', 'hub_propose', { artifact, wiring });
    const proposal = { version: contract, requirement, artifact, wiring };
    expect(current()).toMatchObject({ phase: 'review', proposal });
    await turn('analyst', 'hub_review', { proposal, pass, reason: pass ? '已覆盖跨页结果' : '缺少全量查询接线' });
    expect(current().phase).toBe(pass ? 'build' : 'design');
    if (pass) expect(current().reviewed).toEqual(proposal);
  }
  async function submit(version: number, result: 'fail' | 'pass') {
    const { requirement, contract, reviewed, baseline } = current();
    const [criterion] = baseline!.criteria;
    target.commit = `tip-${version}`;
    const observed = { criterion, wiring: '列表 → 导出 → 全量查询', environment: target.environment,
      method: '筛选两页数据，从第一页导出并核对第二页记录', result };
    const bytes = Buffer.from(`${target.commit}：${criterion}：${result}`);
    const log = { ref: `run-${version}`, digest: createHash('sha256').update(bytes).digest('hex') };
    const actual = binding(contract, version);
    authorize(actual);
    const key = Symbol();
    runs.set(key, { actual, ref: log.ref, bytes, criterion, wiring: observed.wiring, method: observed.method,
      assertions: [result === 'pass'], exitCode: 0, missed: [], covers: reviewed!.wiring, entryObserved: true, reason: result });
    expect(await collect('run', taskId, workspaceId, key)).toEqual(log);
    const delivery: Delivery = { version, requirement, contract, commit: target.commit, base: target.base,
      summary: criterion, choices: [], risks: [], evidence: [{ ...observed, log }] };
    await turn('architect', 'hub_submit', { delivery });
    expect(current().phase).toBe('acceptance');
    return delivery;
  }
  async function accept(version: number) {
    await turn('analyst', 'hub_accept', { version, pass: true, reason: '已核对跨页导出实测' });
    expect(current().phase).toBe('delivery');
    expect(current().approved).toBeUndefined();
    const key = current().deliveryKey!;
    const { flow } = await http();
    expect(flow.filter(e => e.kind === 'deliver' && !e.settled)).toMatchObject([{ key, mergeAvailable: false }]);
    return key;
  }

  await confirm('包含下一页匹配项');
  await review(1, false);
  await review(2, true);
  expect(sent[5]).toMatchObject({ sessionId: owners.architect, text: expect.stringContaining('通过') });
  await submit(1, 'fail');
  const reason = '漏掉第二页匹配项';
  await turn('analyst', 'hub_accept', { version: 1, pass: false, reason });
  expect(current().phase).toBe('build');
  expect(sent.at(-1)).toMatchObject({ sessionId: owners.architect, text: expect.stringContaining(reason) });
  expect((await http()).flow.some(e => e.kind === 'deliver')).toBe(false);
  await submit(2, 'pass');
  const oldKey = await accept(2);

  // 退修不产生交付卡；用户要求改版后，再用真实的旧卡尝试批准新交付。
  const revised = '包含下一页匹配项且保留原排序';
  await http('/action', { clientId: 'revise', action: { type: 'deliver', key: oldKey, op: 'revise', text: revised } });
  await confirm(revised);
  await review(3, true);
  const delivery = await submit(3, 'pass');
  const key = await accept(3);
  expect(key).not.toBe(oldKey);
  const pending = current();
  await http('/action', { clientId: 'stale', action: { type: 'deliver', key: oldKey, op: 'merge' } }, 409);
  expect(current()).toEqual(pending);
  const approve = { clientId: 'approve', action: { type: 'deliver', key, op: 'merge' } };
  await http('/action', approve, 503);
  await http('/action', approve, 503);
  expect(current()).toEqual(pending);
  expect(current()).toMatchObject({ phase: 'delivery', delivery, deliveryKey: key });
  const letters = store.letters(taskId);
  expect(letters).toHaveLength(14);
  expect(sent.map(m => m.id)).toEqual(letters.map(m => m.id));
  expect(letters.every(m => m.state === 'handled')).toBe(true);
  expect(store.history(taskId).flatMap(e => e.operation.handledLetterId ? [e.operation.handledLetterId] : []))
    .toEqual(letters.map(m => m.id));
  const abandoned = await http('/action', { clientId: 'abandon', action: { type: 'deliver', key, op: 'abandon' } });
  expect(current().phase).toBe('abandoned');
  expect(abandoned.flow.find(e => e.key === key)).toMatchObject({ settled: expect.stringContaining('已放弃') });
  expect(abandoned.flow.find(e => e.key === key)).not.toHaveProperty('mergeAvailable');
});

it('总装仅认可自身实际挂接的注册表，关闭后立即失效', async () => {
  const { hub, channels } = runtime();
  const other = new HubChannelRegistry();
  const detach = other.attachChannel(() => ({ definitions: () => [], authorize: () => undefined }));
  try {
    expect(hub.ownsRegistry(channels)).toBe(true);
    expect(hub.ownsRegistry(other)).toBe(false);
    const closed = hub.close();
    expect(hub.ownsRegistry(channels)).toBe(false);
    await closed;
  } finally { detach(); }
});
