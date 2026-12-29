import { strict as assert } from 'node:assert';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import { expect, it, onTestFinished, vi } from 'vitest';
import { createHandler, type HttpDeps } from '../http.js';
import { normalizeDir } from '../paths.js';
import type { RegisteredArtifact } from './artifacts.js';
import { assembleHub, type HubHost } from './assembly.js';
import type { Letter, TaskStore } from './contract.js';
import { canImplement } from './rules.js';
import type { HubSnapshot } from './view.js';

function fixture() {
  const temp = resolve(tmpdir());
  const dir = mkdtempSync(join(temp, 'cosyee-hub-review-'));
  const report = vi.fn();
  let hub: ReturnType<typeof assembleHub> | undefined;
  let tools: Parameters<HubHost['attach']>[0] | undefined;
  let store!: TaskStore;
  onTestFinished(async () => {
    try { await hub?.recover(); } finally {
      await hub?.close();
      assert(dirname(dir) === temp && basename(dir).startsWith('cosyee-hub-review-'));
      rmSync(dir, { recursive: true, force: true });
    }
    expect(report).not.toHaveBeenCalled();
  });
  const workspace = { id: 'local', path: normalizeDir(dir), identity: Symbol() };
  const sent: Letter[] = [];
  const records = new Map<string, RegisteredArtifact>();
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
    attach(attached) { tools = attached; return () => { tools = undefined; }; },
  }, {
    local: { list: () => ({ current: workspace.path, list: [{ name: '工程', path: workspace.path }] }) },
    owners(db) {
      store = db;
      return {
        async ensureOwner() {},
        async inspectLetter() { return 'unknown'; },
        async deliverLetter(letter) { sent.push(letter); return 'accepted'; },
      };
    },
  });
  const handler = createHandler({ port: () => 12345, authToken: 'ui', agentToken: 'agent', hubApi: hub } as unknown as HttpDeps);
  async function request(path = '', body?: unknown): Promise<HubSnapshot> {
    const req = Object.assign(new PassThrough(), {
      method: body ? 'POST' : 'GET', url: `/api/hub${path}`, socket: { remoteAddress: '127.0.0.1' },
      headers: { host: '127.0.0.1:12345', 'x-cosyee-token': 'ui' },
    });
    let status = 0, raw = '';
    const res = { req, writeHead(code: number) { status = code; }, end(data: string) { raw = data; } };
    req.end(JSON.stringify(body));
    await handler(req as unknown as IncomingMessage, res as unknown as ServerResponse);
    expect(status).toBe(200);
    await hub!.recover();
    return JSON.parse(raw);
  }
  return { request, hub, tools: tools!, store, sent, records };
}

it('跨模块需求由原架构师修订提审，只有原分析员复审当前工件后才可实施', async () => {
  const { request, hub, tools, store, sent, records } = fixture();
  async function create(clientId: string, text: string) {
    const snapshot = await request('/send', { clientId, text, target: { kind: 'new', workspaceId: 'local' } });
    return store.get(snapshot.items.find(item => item.title === text)!.id)!;
  }
  const task = await create('export', '导出全部筛选结果');
  const other = await create('other', '列表排序');
  const { id: taskId, owners, workspaceId } = task;
  const current = () => store.get(taskId)!;
  const architect = { role: 'architect', sessionId: owners.architect } as const;
  const call = (sessionId: string, operationId: string) => ({
    authorizedMain: true, taskId, sessionId, operationId, revision: current().revision,
  });
  const goal = task.original;
  tools.execute(call(owners.analyst, 'baseline'), 'hub_baseline', { baseline: {
    goal, scope: ['列表', '查询'], criteria: ['导出包含下一页匹配项'], simpleFix: false,
    singleModule: false, unchangedContract: false, rationale: '列表入口新增全量查询接口',
  } });
  const card = (await request()).flow.find(entry => entry.kind === 'intent' && entry.itemId === taskId)!;
  await request('/action', { clientId: 'confirm', action: { type: 'intent', op: 'confirm', key: card.key } });
  const { requirement } = current();
  expect(current().phase).toBe('design');
  expect(canImplement(current(), architect)).toBe(false);

  async function propose(contract: number, wiring: string[]) {
    const bytes = Buffer.from(wiring.join('\n'));
    const artifact = { ref: `design-${contract}`, digest: createHash('sha256').update(bytes).digest('hex') };
    records.set(artifact.ref, { ...artifact, bytes, kind: 'proposal', taskId, workspaceId, requirement, contract,
      architectSessionId: owners.architect, wiring });
    const args = { artifact, wiring };
    expect(() => tools.execute(call(other.owners.architect, `foreign-${contract}`), 'hub_propose', args))
      .toThrowError(expect.objectContaining({ status: 403 }));
    tools.execute(call(owners.architect, `propose-${contract}`), 'hub_propose', args);
    await hub.recover();
    const proposal = { version: contract, requirement, artifact, wiring };
    expect(current()).toMatchObject({ phase: 'review', proposal });
    expect(canImplement(current(), architect)).toBe(false);
    return proposal;
  }

  const first = await propose(1, ['列表 → 导出按钮']);
  const reason = '缺少跨页查询接线';
  tools.execute(call(owners.analyst, 'return'), 'hub_review', { proposal: first, pass: false, reason });
  await hub.recover();
  expect(current().phase).toBe('design');
  expect(canImplement(current(), architect)).toBe(false);
  expect(sent.at(-1)).toMatchObject({ sessionId: owners.architect, text: expect.stringContaining(reason) });

  const second = await propose(2, [...first.wiring, '导出按钮 → 全量筛选查询']);
  const pending = current();
  const approval = { proposal: second, pass: true, reason: '已覆盖全部匹配项' };
  for (const session of [other.owners.analyst, owners.architect]) {
    expect(() => tools.execute(call(session, 'unauthorized'), 'hub_review', approval))
      .toThrowError(expect.objectContaining({ status: 403 }));
  }
  expect(() => tools.execute(call(owners.analyst, 'stale'), 'hub_review', { ...approval, proposal: first }))
    .toThrowError(expect.objectContaining({ status: 409 }));
  expect(current()).toEqual(pending);
  expect(store.letters(taskId).at(-1)).toMatchObject({ sessionId: owners.analyst, state: 'accepted' });
  tools.execute(call(owners.analyst, 'approve'), 'hub_review', approval);
  await hub.recover();
  expect(current()).toMatchObject({ phase: 'build', reviewed: second });
  expect(canImplement(current(), architect)).toBe(true);
  expect(canImplement(current(), { ...architect, sessionId: other.owners.architect })).toBe(false);
  expect(store.get(other.id)).toEqual(other);
  const route = [owners.analyst, owners.architect, owners.analyst, owners.architect, owners.analyst, owners.architect];
  expect(sent.filter(m => m.taskId === taskId).map(m => m.sessionId)).toEqual(route);
  expect(store.letters(taskId).map(m => m.state)).toEqual(['handled', 'handled', 'handled', 'handled', 'handled', 'accepted']);
  const { flow } = await request();
  expect(flow).toEqual(expect.arrayContaining([
    expect.objectContaining({ kind: 'notice', itemId: taskId, tone: 'warn', text: `契约 v1 复审退回：${reason}` }),
    expect.objectContaining({ kind: 'notice', itemId: taskId, tone: 'ok', text: `契约 v2 复审通过：${approval.reason}` }),
  ]));
});
