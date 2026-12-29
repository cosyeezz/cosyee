import { strict as assert } from 'node:assert';
import { mkdtempSync, rmSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import { expect, it, onTestFinished, vi } from 'vitest';
import { createHandler, type HttpDeps } from '../http.js';
import { normalizeDir } from '../paths.js';
import { assembleHub, type HubHost } from './assembly.js';
import type { TaskStore } from './contract.js';
import { createOwnerPort, type OwnerGrant } from './owner.js';
import type { HubSnapshot } from './view.js';

function fixture() {
  const temp = resolve(tmpdir());
  const dir = mkdtempSync(join(temp, 'cosyee-hub-assembly-'));
  let hub: ReturnType<typeof assembleHub> | undefined;
  let tools: Parameters<HubHost['attach']>[0] | undefined;
  let store: TaskStore;
  const report = vi.fn();
  onTestFinished(async () => {
    try { await hub?.recover(); } finally {
      await hub?.close();
      assert(dirname(dir) === temp && basename(dir).startsWith('cosyee-hub-assembly-'));
      rmSync(dir, { recursive: true, force: true });
    }
    expect(tools).toBeUndefined();
    expect(report).not.toHaveBeenCalled();
  });

  const workspace = { id: 'local', path: normalizeDir(dir), identity: Symbol() };
  let allowed = true;
  const sessions = new Set<string>();
  const sent: { grant: OwnerGrant; id: string; text: string }[] = [];
  const mailbox = {
    ensure(grant: OwnerGrant) { sessions.add(grant.sessionId); },
    async submit(grant: OwnerGrant, id: string, text: string) { sent.push({ grant, id, text }); },
    state(sessionId: string, id: string) {
      return sent.some(m => m.grant.sessionId === sessionId && m.id === id) ? 'confirmed' : 'absent';
    },
  };
  const answer = vi.fn(async ({ id }: { id: string }) => ({ id, kind: 'answer' as const, text: '在设置中查看' }));
  const host: HubHost = {
    databasePath: join(dir, 'hub.sqlite'), report,
    authority: { grants: () => allowed ? [workspace] : [], inspect: p => p === workspace.path ? workspace : undefined,
      registered: () => undefined },
    gate: { authorize(task, role) {
      if (!allowed || task.workspaceId !== workspace.id) return;
      const sessionId = task.owners[role];
      return { taskId: task.id, revision: task.revision, workspaceId: workspace.id, sessionId, role,
        cwd: workspace.path, accountId: 'synthetic', engine: 'claude', placement: 'local',
        config: { model: 'test', effort: 'medium' }, action: sessions.has(sessionId) ? 'resume' : 'create' };
    } },
    front: { answer, inspect: async () => 'unknown' },
    artifacts: { snapshot: () => undefined },
    verifiedLetter(call, role) {
      return sent.find(({ grant }) => grant.sessionId === call.sessionId && grant.taskId === call.taskId
        && grant.revision === call.revision && grant.role === role)?.id ?? null;
    },
    attach(attached) { tools = attached; return () => { tools = undefined; }; },
  };
  function open() {
    hub = assembleHub(host, {
      local: { list: () => ({ current: workspace.path, list: [{ path: workspace.path, name: '工程' }] }) },
      owners(db, gate) { store = db; return createOwnerPort(db, mailbox, gate); },
    });
    return createHandler({ port: () => 12345, authToken: 'ui', agentToken: 'agent', hubApi: hub } as unknown as HttpDeps);
  }
  let handler = open();
  async function request(path = '', data?: unknown, expected = 200): Promise<HubSnapshot> {
    const req = Object.assign(new PassThrough(), {
      method: data === undefined ? 'GET' : 'POST', url: `/api/hub${path}`, socket: { remoteAddress: '127.0.0.1' },
      headers: { host: '127.0.0.1:12345', 'x-cosyee-token': 'ui' },
    });
    let status = 0, body: string = '';
    const res = { req, writeHead(code: number) { status = code; }, end(data: string) { body = data; } };
    req.end(JSON.stringify(data));
    await handler(req as unknown as IncomingMessage, res as unknown as ServerResponse);
    expect(status).toBe(expected);
    return JSON.parse(body);
  }
  return { request, sent, sessions, answer, store: () => store, tools: () => tools!,
    allow(value: boolean) { allowed = value; },
    recover: () => hub!.recover(),
    async reopen() {
      await hub!.recover();
      await hub!.close();
      expect(tools).toBeUndefined();
      handler = open();
      await hub!.recover();
    },
  };
}

const create = { clientId: 'new', text: '修复列表显示错误', target: { kind: 'new', workspaceId: 'local' } };

it('经 HTTP 建单、原分析员结首信、用户确认后才交原架构师；重开和重放不重投', async () => {
  const f = fixture();
  const initial = await f.request();
  const created = await f.request('/send', create);
  expect(created.revision).toBeGreaterThan(initial.revision);
  expect(created.items).toHaveLength(1);
  const taskId = created.items[0].id;
  const { owners, revision } = f.store().get(taskId)!;
  expect(owners.analyst).not.toBe(owners.architect);
  await f.recover();
  const [first] = f.store().letters(taskId);
  expect(first).toMatchObject({ to: 'analyst', state: 'accepted', sessionId: owners.analyst });
  expect(f.sent).toMatchObject([{ id: first.id, text: create.text, grant: { taskId, sessionId: owners.analyst } }]);
  await f.reopen();
  expect(f.sent).toHaveLength(1);
  const call = { authorizedMain: true, taskId, sessionId: owners.analyst, revision, operationId: 'analysis' };
  const baseline = { goal: '列表刷新后显示正确', scope: ['列表'], criteria: ['刷新后保留名称'],
    simpleFix: true, singleModule: true, unchangedContract: true, rationale: '仅展示字段错误' };
  expect(f.tools().execute(call, 'hub_baseline', { baseline })).toMatchObject({ status: 'recorded', taskId });
  await f.recover();
  expect(f.store().letters(taskId)).toMatchObject([{ id: first.id, state: 'handled' }]);
  expect(f.sessions).toEqual(new Set([owners.analyst]));
  const pending = await f.request();
  expect(pending.revision).toBeGreaterThan(created.revision);
  const card = pending.flow.find(entry => entry.kind === 'intent');
  expect(card).toMatchObject({ itemId: taskId, goal: baseline.goal });
  const confirm = { clientId: 'confirm', action: { type: 'intent', key: card!.key, op: 'confirm' } };
  const confirmed = await f.request('/action', confirm);
  expect(confirmed.revision).toBeGreaterThan(pending.revision);
  await f.recover();
  const [, second] = f.store().letters(taskId);
  expect(second).toMatchObject({ to: 'architect', state: 'accepted', sessionId: owners.architect });
  expect(f.sent[1]).toMatchObject({ id: second.id, grant: { taskId, sessionId: owners.architect } });
  await f.reopen();
  expect((await f.request()).revision).toBe(confirmed.revision);
  expect((await f.request('/send', create)).revision).toBe(confirmed.revision);
  expect((await f.request('/action', confirm)).revision).toBe(confirmed.revision);
  await f.recover();
  expect(f.store().get(taskId)!.owners).toEqual(owners);
  expect(f.store().letters(taskId)).toMatchObject([{ id: first.id, state: 'handled' }, { id: second.id, state: 'accepted' }]);
  expect(f.sent).toHaveLength(2);
});

it('前台收信与答复分别升版，不建单；同库操作号双向冲突均返回 409', async () => {
  const f = fixture();
  const question = { clientId: 'auto', text: '在哪里查看？', target: { kind: 'auto' } };
  const initial = await f.request();
  const received = await f.request('/send', question);
  expect(received.revision).toBeGreaterThan(initial.revision);
  await f.recover();
  const answered = await f.request();
  expect(answered.revision).toBeGreaterThan(received.revision);
  expect(answered.flow).toContainEqual(expect.objectContaining({ kind: 'front', text: '在设置中查看' }));
  expect(answered.items).toEqual([]);
  await f.reopen();
  expect(await f.request('/send', question)).toEqual(answered);
  await f.request('/send', { ...create, clientId: question.clientId }, 409);
  expect(f.store().snapshot().tasks).toEqual([]);
  expect(f.sessions.size).toBe(0);
  const created = await f.request('/send', create);
  expect(created.revision).toBeGreaterThan(answered.revision);
  await f.request('/send', { ...question, clientId: create.clientId }, 409);
  await f.recover();
  expect(f.answer).toHaveBeenCalledTimes(1);
  expect((await f.request()).revision).toBe(created.revision);
});

it('回收授权后读快照和原号重放不泄露任务或历史，恢复授权继续升版', async () => {
  const f = fixture();
  const visible = await f.request('/send', create);
  await f.recover();
  expect(visible.flow.length).toBeGreaterThan(0);
  f.allow(false);
  const hidden = await f.request();
  expect(hidden.revision).toBeGreaterThan(visible.revision);
  expect(hidden).toEqual({ revision: hidden.revision, workspaces: [], items: [], flow: [] });
  expect(await f.request('/send', create)).toEqual(hidden);
  await f.request('/send', { clientId: 'more', text: '补充', target: { kind: 'task', itemId: visible.items[0].id } }, 403);
  await f.reopen();
  expect(await f.request()).toEqual(hidden);
  f.allow(true);
  const restored = await f.request();
  expect(restored.revision).toBeGreaterThan(hidden.revision);
  expect(restored.items.map(item => item.id)).toEqual([visible.items[0].id]);
  expect(f.sent).toHaveLength(1);
});
