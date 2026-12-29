import { strict as assert } from 'node:assert';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { PassThrough } from 'node:stream';
import { expect, it, onTestFinished, vi } from 'vitest';
import { createHandler, type HttpDeps } from '../http.js';
import { normalizeDir } from '../paths.js';
import { LocalArtifactRegistry, type ArtifactGrant, type Measurement } from './artifactRegistry.js';
import { artifactSemantics } from './artifactSemantics.js';
import { assembleHub, type HubHost } from './assembly.js';
import type { Delivery, Letter, Role, TaskStore } from './contract.js';
import type { HubSnapshot } from './view.js';

function fixture() {
  const temp = realpathSync(tmpdir());
  const dir = mkdtempSync(join(temp, 'cosyee-hub-delivery-'));
  const databasePath = join(dir, 'hub.sqlite');
  const workspace = { id: 'local', path: normalizeDir(dir), identity: Symbol() };
  const tickets = new Map<symbol, Measurement>();
  const sent: Letter[] = [];
  const report = vi.fn();
  let grant: ArtifactGrant | undefined;
  let registry: LocalArtifactRegistry | undefined;
  let hub: ReturnType<typeof assembleHub> | undefined;
  let tools: Parameters<HubHost['attach']>[0] | undefined;
  let store!: TaskStore;
  onTestFinished(async () => {
    if (hub) await hub.close();
    registry?.close();
    assert(dirname(dir) === temp && basename(dir).startsWith('cosyee-hub-delivery-') && realpathSync(dir) === dir);
    rmSync(dir, { recursive: true });
    expect(report).not.toHaveBeenCalled();
  });
  function openRegistry() {
    return new LocalArtifactRegistry(databasePath, {
      current: () => grant,
      take(ticket) {
        const record = tickets.get(ticket);
        tickets.delete(ticket);
        return record;
      },
    }, id => store.get(id));
  }
  registry = openRegistry();
  hub = assembleHub({
    databasePath, report,
    authority: { grants: () => [workspace], inspect: p => p === workspace.path ? workspace : undefined,
      registered: () => undefined },
    gate: { authorize: () => undefined },
    front: { answer: async () => 'unknown', inspect: async () => 'unknown' },
    artifacts: { snapshot: (id, ws) => registry!.reader.snapshot(id, ws) },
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
  async function request(path = '', body?: unknown, expected = 200): Promise<HubSnapshot> {
    const req = Object.assign(new PassThrough(), {
      method: body ? 'POST' : 'GET', url: `/api/hub${path}`, socket: { remoteAddress: '127.0.0.1' },
      headers: { host: '127.0.0.1:12345', 'x-cosyee-token': 'ui' },
    });
    let status = 0, raw = '';
    const res = { req, writeHead(code: number) { status = code; }, end(data: string) { raw = data; } };
    req.end(JSON.stringify(body));
    await handler(req as unknown as IncomingMessage, res as unknown as ServerResponse);
    expect(status).toBe(expected);
    await hub!.recover();
    return JSON.parse(raw);
  }
  function register(record: Measurement) {
    const ticket = Symbol();
    tickets.set(ticket, record);
    return registry!.register(ticket);
  }
  return { request, hub, tools: tools!, store, sent, register,
    target(value: ArtifactGrant) { grant = value; },
    reopenRegistry() { registry!.close(); registry = openRegistry(); },
  };
}

it('简单修复经退修、重验与用户改版，拒绝旧卡和漂移证据，明确批准仅进入合并中', async () => {
  const f = fixture();
  const { request, store } = f;
  const created = await request('/send', { clientId: 'create', text: '修复列表空名称显示',
    target: { kind: 'new', workspaceId: 'local' } });
  const taskId = created.items[0].id;
  const current = () => store.get(taskId)!;
  const { workspaceId, owners } = current();
  async function execute(role: Role, name: string, args: unknown) {
    const { revision } = current();
    const letter = f.sent.at(-1)!;
    expect(letter).toMatchObject({ taskId, revision, sessionId: owners[role], to: role });
    f.tools.execute({ taskId, revision, sessionId: owners[role], authorizedMain: true,
      operationId: `${name}-${revision}` }, name, args);
    await f.hub.recover();
    expect(store.letters(taskId).find(m => m.id === letter.id)?.state).toBe('handled');
  }
  async function confirm(criterion: string) {
    await execute('analyst', 'hub_baseline', { baseline: { goal: criterion, scope: ['列表'], criteria: [criterion],
      simpleFix: true, singleModule: true, unchangedContract: true, rationale: '仅修正现有展示字段' } });
    const card = (await request()).flow.find(e => e.kind === 'intent' && !e.settled)!;
    await request('/action', { clientId: `confirm-${current().requirement}`,
      action: { type: 'intent', op: 'confirm', key: card.key } });
    expect(current()).toMatchObject({ phase: 'build', contract: 0 });
  }
  async function submit(version: number, criterion: string, method: string) {
    const task = current();
    const { requirement, contract } = task;
    const target: ArtifactGrant = { taskId, workspaceId, architectSessionId: owners.architect, requirement, contract,
      version, semantics: artifactSemantics(task), sourceId: 'runner', grantId: `grant-${version}`, commit: `tip-${version}`, base: 'base', environment: 'local' };
    f.target(target);
    const observed = { criterion, wiring: '列表 → 名称列', method, result: 'pass' } as const;
    const log = f.register({ ...target, ...observed, kind: 'run', ref: `log-${version}`, entryObserved: true,
      covers: [], bytes: Buffer.from(`${method}：${criterion}`) });
    const delivery: Delivery = { version, requirement, contract, commit: target.commit, base: target.base,
      summary: criterion, choices: [], risks: [], evidence: [{ ...observed, environment: target.environment, log }] };
    await execute('architect', 'hub_submit', { delivery });
    expect(current().phase).toBe('acceptance');
    return { delivery, target };
  }
  async function accept(version: number) {
    await execute('analyst', 'hub_accept', { version, pass: true, reason: '已覆盖空值与刷新场景' });
    expect(current().phase).toBe('delivery');
    expect(current().approved).toBeUndefined();
    return (await request()).flow.find(e => e.kind === 'deliver' && !e.settled)!.key;
  }

  const initial = '刷新后空名称显示短横线';
  await confirm(initial);
  await submit(1, initial, '只打开列表');
  const reason = '缺少刷新后空值的验证';
  await execute('analyst', 'hub_accept', { version: 1, pass: false, reason });
  expect(current().phase).toBe('build');
  expect(f.sent.at(-1)).toMatchObject({ sessionId: owners.architect, text: expect.stringContaining(reason) });
  expect((await request()).flow.some(e => e.kind === 'deliver')).toBe(false);
  await submit(2, initial, '打开空名称列表后刷新');
  const oldKey = await accept(2);

  // 退修不生成交付卡。用用户真实修改请求使已验收的第二版卡失效。
  const revised = '刷新后空名称显示长横线';
  await request('/action', { clientId: 'revise', action: { type: 'deliver', key: oldKey, op: 'revise', text: revised } });
  await confirm(revised);
  const { delivery, target } = await submit(3, revised, '刷新空名称列表后检查长横线');
  f.reopenRegistry();
  const key = await accept(3);
  expect(key).not.toBe(oldKey);
  const pending = current();
  const merge = (clientId: string, card: string, status: number) => request('/action', {
    clientId, action: { type: 'deliver', key: card, op: 'merge' },
  }, status);
  await merge('stale', oldKey, 409);
  f.target({ ...target, commit: 'different-tip' });
  await merge('changed', key, 409);
  // 当前环境已不匹配，持久登记不再提供旧实测记录，不能以缺证据放行。
  f.target({ ...target, environment: 'other' });
  await merge('missing', key, 503);
  expect(current()).toEqual(pending);
  f.target(target);
  await merge('approve', key, 200);
  expect(current()).toMatchObject({ phase: 'merging', approved: delivery, revision: pending.revision + 1 });
  expect(current().deliveryKey).toBeUndefined();
});
