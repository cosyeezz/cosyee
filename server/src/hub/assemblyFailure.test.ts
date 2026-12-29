import { strict as assert } from 'node:assert';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { normalizeDir } from '../paths.js';
import type { RegisteredArtifact } from './artifacts.js';
import { assembleHub, type HubHost } from './assembly.js';
import type { Delivery, Letter, Role, TaskStore } from './contract.js';
import type { HubSnapshot } from './view.js';

function fixture() {
  const temp = resolve(tmpdir());
  const dir = mkdtempSync(join(temp, 'cosyee-hub-failure-'));
  const workspace = { id: 'local', path: normalizeDir(dir), identity: Symbol() };
  const records = new Map<string, RegisteredArtifact>();
  const sent: Letter[] = [];
  const report = vi.fn();
  let tools!: Parameters<HubHost['attach']>[0];
  let store!: TaskStore;
  let hub: ReturnType<typeof assembleHub>;
  onTestFinished(async () => {
    await hub?.close();
    assert(dirname(dir) === temp && basename(dir).startsWith('cosyee-hub-failure-'));
    rmSync(dir, { recursive: true, force: true });
    expect(report).not.toHaveBeenCalled();
  });
  hub = assembleHub({
    databasePath: join(dir, 'hub.sqlite'), report,
    authority: { grants: () => [workspace], inspect: p => p === workspace.path ? workspace : undefined,
      registered: () => undefined },
    gate: { authorize: () => undefined },
    front: { answer: async () => 'unknown', inspect: async () => 'unknown' },
    artifacts: { snapshot: () => ({ commit: 'tip', base: 'main', environment: 'local', lookup: ref => records.get(ref) }) },
    verifiedLetter(call, role) {
      return sent.find(m => m.taskId === call.taskId && m.sessionId === call.sessionId && m.to === role
        && m.revision === call.revision)?.id ?? null;
    },
    attach(attached) { tools = attached; return () => {}; },
  }, {
    local: { list: () => ({ current: workspace.path, list: [{ path: workspace.path, name: '工程' }] }) },
    owners(db) {
      store = db;
      return {
        async ensureOwner() {},
        async inspectLetter() { return 'unknown'; },
        async deliverLetter(letter) { sent.push(letter); return 'accepted'; },
      };
    },
  });
  async function request(path = '', body?: unknown) {
    const response = hub.handle(body ? 'POST' : 'GET', `/api/hub${path}`, body);
    expect(response.status).toBe(200);
    await hub.recover();
    return response.body as HubSnapshot;
  }
  return { hub, request, store, tools, records, sent };
}

it.each(['fail', 'untested'] as const)('如实交回 %s 可登记但不能验收，退修后不能沿用旧版记录', async result => {
  const { hub, request, store, tools, records, sent } = fixture();
  const goal = '修复列表刷新后名称消失';
  const criterion = '刷新后保留名称';
  const created = await request('/send', { clientId: 'new', text: goal, target: { kind: 'new', workspaceId: 'local' } });
  const taskId = created.items[0].id;
  const current = () => store.get(taskId)!;
  const { owners, workspaceId } = current();
  const call = (role: Role, operationId: string) => ({
    authorizedMain: true, taskId, sessionId: owners[role], operationId, revision: current().revision,
  });
  tools.execute(call('analyst', 'baseline'), 'hub_baseline', { baseline: {
    goal, scope: ['列表'], criteria: [criterion], simpleFix: true, singleModule: true,
    unchangedContract: true, rationale: '仅修正列表展示字段',
  } });
  const card = (await request()).flow.find(entry => entry.kind === 'intent' && entry.itemId === taskId)!;
  await request('/action', { clientId: 'confirm', action: { type: 'intent', op: 'confirm', key: card.key } });
  const { requirement, contract } = current();
  const reason = result === 'fail' ? '刷新后名称仍为空，需修正展示字段' : '缺少列表样本，需补测刷新场景';
  function register(version: number): Delivery {
    const bytes = Buffer.from(`v${version}: ${reason}`);
    const log = { ref: `run-${version}`, digest: createHash('sha256').update(bytes).digest('hex') };
    const evidence = { criterion, wiring: '列表刷新 → 名称列', environment: 'local', result,
      method: result === 'fail' ? '刷新列表并读取名称列' : '缺少列表样本，无法执行', log };
    const binding = { version, requirement, contract, commit: 'tip', base: 'main' };
    records.set(log.ref, { ...binding, ...log, bytes, kind: 'run', taskId, workspaceId,
      architectSessionId: owners.architect, criterion, wiring: evidence.wiring, environment: evidence.environment,
      method: evidence.method, result, entryObserved: result === 'fail', covers: [] });
    return { ...binding, summary: reason, evidence: [evidence], risks: [reason], choices: [] };
  }

  const delivery = register(1);
  tools.execute(call('architect', 'submit'), 'hub_submit', { delivery });
  await hub.recover();
  const pending = current();
  expect(pending).toMatchObject({ phase: 'acceptance', submission: 1, delivery });
  const incoming = store.letters(taskId).at(-1)!;
  expect(incoming).toMatchObject({ sessionId: owners.analyst, state: 'accepted' });
  expect(() => tools.execute(call('analyst', 'approve'), 'hub_accept', { version: 1, pass: true, reason: '通过' }))
    .toThrowError(expect.objectContaining({ status: 409 }));
  expect(current()).toEqual(pending);
  expect(current().deliveryKey).toBeUndefined();
  expect(store.letters(taskId).at(-1)).toEqual(incoming);

  tools.execute(call('analyst', 'return'), 'hub_accept', { version: 1, pass: false, reason });
  await hub.recover();
  const returned = current();
  expect(returned).toMatchObject({ phase: 'build', submission: 1, owners });
  expect(returned.delivery).toBeUndefined();
  const letters = store.letters(taskId);
  expect(letters.at(-2)).toMatchObject({ id: incoming.id, state: 'handled' });
  expect(letters.at(-1)).toMatchObject({ sessionId: owners.architect, state: 'accepted', text: expect.stringContaining(reason) });
  expect(sent.map(m => m.sessionId)).toEqual([owners.analyst, owners.architect, owners.analyst, owners.architect]);

  // 固定提交、基线和结果，只改交付版本，隔离旧证据的版本校验。
  expect(() => tools.execute(call('architect', 'reuse'), 'hub_submit', { delivery: { ...delivery, version: 2 } }))
    .toThrowError(expect.objectContaining({ status: 409 }));
  expect(current()).toEqual(returned);
  expect(store.letters(taskId)).toEqual(letters);
  const second = register(2);
  tools.execute(call('architect', 'resubmit'), 'hub_submit', { delivery: second });
  await hub.recover();
  expect(current()).toMatchObject({ phase: 'acceptance', submission: 2, delivery: second });
  expect(store.letters(taskId).at(-1)).toMatchObject({ sessionId: owners.analyst, state: 'accepted' });
});
