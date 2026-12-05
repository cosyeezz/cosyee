import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { ServerMsg } from '@cosyee/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createHandler, type HttpDeps } from '../http.js';
import { setApprovalHook } from './apply.js';
import { ProposalStore, decisionMsgId, renderDecisionMessage } from './proposals.js';
import { EvolveService } from './service.js';

let tmp: string;
let file: string;
let now: number;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'evolve-proposals-'));
  file = path.join(tmp, 'evolve', 'proposals.json');
  now = 1_700_000_000_000;
});

afterEach(() => {
  setApprovalHook(null);
  fs.rmSync(tmp, { recursive: true, force: true });
});

const SID = '11111111-1111-4111-8111-111111111111';
const card = (over: Record<string, unknown> = {}) => ({
  sessionId: SID,
  target: 'skill:user:mytool',
  summary: ['第一行', '第二行', '第三行'],
  items: [
    { id: 'a', title: '改 A', evidence: { diff: '-x\n+y', rules: '3 条' } },
    { id: 'b', title: '改 B' },
  ],
  issueIds: ['iss-1'],
  ...over,
});

describe('ProposalStore', () => {
  it('创建后落盘（带 version），重新加载可读回', () => {
    const s = new ProposalStore(file, () => now);
    const p = s.create(card());
    expect(p).toMatchObject({ status: 'pending', sessionId: SID, target: 'skill:user:mytool', decisions: [], createdAt: now });
    expect(p.items[1]!.evidence).toEqual({});
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).version).toBe(1);
    const again = new ProposalStore(file, () => now);
    expect(again.get(p.id)).toEqual(p);
    expect(again.list('pending')).toHaveLength(1);
    expect(again.list('resolved')).toHaveLength(0);
  });

  it('校验：摘要行数与长度、条目、证据字段、sessionId、重复条目 id', () => {
    const s = new ProposalStore(file, () => now);
    const bad = (over: Record<string, unknown>) => expect(() => s.create(card(over))).toThrow('待审批卡片不合法');
    bad({ summary: ['1', '2', '3', '4'] });
    bad({ summary: [] });
    bad({ summary: ['x'.repeat(201)] });
    bad({ sessionId: '' });
    bad({ target: undefined });
    bad({ items: [] });
    bad({ items: [{ id: 'a', title: 't' }, { id: 'a', title: 'u' }] });
    bad({ items: [{ id: 'a', title: 't', evidence: { bogus: 'x' } }] });
    bad({ items: [{ id: 'a', title: 't', evidence: { diff: 5 } }] });
    bad({ issueIds: 'iss-1' });
    expect(s.list()).toHaveLength(0);
  });

  it('decide：需覆盖全部条目、verdict 合法、只能处理一次', () => {
    const s = new ProposalStore(file, () => now);
    const p = s.create(card());
    expect(() => s.decide('nope', [])).toThrow('不存在');
    expect(() => s.decide(p.id, [{ itemId: 'a', verdict: 'adopt' }])).toThrow('处理结论不合法');
    expect(() => s.decide(p.id, [{ itemId: 'a', verdict: 'adopt' }, { itemId: 'zz', verdict: 'adopt' }])).toThrow();
    expect(() => s.decide(p.id, [{ itemId: 'a', verdict: 'maybe' }, { itemId: 'b', verdict: 'reject' }])).toThrow();
    expect(s.get(p.id)!.status).toBe('pending');
    now += 5;
    const r = s.decide(p.id, [
      { itemId: 'a', verdict: 'adopt_modified', note: '改成小写' },
      { itemId: 'b', verdict: 'watch' },
    ]);
    expect(r.status).toBe('resolved');
    expect(r.resolvedAt).toBe(now);
    expect(r.items[0]!.verdict).toBe('adopt_modified');
    expect(r.decisions[0]).toEqual({ itemId: 'a', verdict: 'adopt_modified', note: '改成小写' });
    expect(() => s.decide(p.id, [])).toThrow('已处理');
  });

  it('钩子语义：未处理 / target 不一致 / 全未采纳 = 否；有采纳或修改后采纳 = 是', () => {
    const s = new ProposalStore(file, () => now);
    const p = s.create(card());
    expect(s.isApproved(p.id, 'skill:user:mytool')).toBe(false);
    s.decide(p.id, [{ itemId: 'a', verdict: 'reject' }, { itemId: 'b', verdict: 'to_code' }]);
    expect(s.isApproved(p.id, 'skill:user:mytool')).toBe(false);
    const q = s.create(card());
    s.decide(q.id, [{ itemId: 'a', verdict: 'watch' }, { itemId: 'b', verdict: 'adopt' }]);
    expect(s.isApproved(q.id, 'skill:user:mytool')).toBe(true);
    expect(s.isApproved(q.id, 'skill:user:other')).toBe(false);
    expect(s.isApproved('missing', 'skill:user:mytool')).toBe(false);
  });

  it('结论消息：固定模板，备注原样附在条目后', () => {
    const s = new ProposalStore(file, () => now);
    const p = s.create(card());
    const r = s.decide(p.id, [{ itemId: 'a', verdict: 'adopt' }, { itemId: 'b', verdict: 'reject', note: '先别动 {x}' }]);
    expect(renderDecisionMessage(r)).toBe(
      `待审批卡片 ${p.id} 已处理：#1 采纳；#2 拒绝（备注：先别动 {x}）。采纳的条目请执行 apply，changes.json 里带 proposalId: ${p.id}。`,
    );
    expect(decisionMsgId(p.id)).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  });
});

describe('proposals HTTP', () => {
  const AUTH = 'user-token';
  const AGENT = 'agent-token';
  let service: EvolveService;
  let srv: http.Server;
  let port: number;
  let broadcasts: ServerMsg[];
  let delivered: Parameters<HttpDeps['manager']['deliverSessionMessage']>[0][];

  beforeEach(async () => {
    broadcasts = [];
    delivered = [];
    service = new EvolveService({ dataHome: path.join(tmp, 'data'), sourceMode: () => false, broadcast: (m) => broadcasts.push(m) });
    const handler = createHandler({
      port: () => port,
      version: 'test',
      webDist: null,
      workspaces: {} as HttpDeps['workspaces'],
      sessions: {} as HttpDeps['sessions'],
      manager: {
        deliverSessionMessage: async (p: (typeof delivered)[number]) => {
          delivered.push(p);
          return 'ok';
        },
      } as unknown as HttpDeps['manager'],
      account: { get: async () => null },
      usage: { get: async () => null },
      store: { state: {} } as HttpDeps['store'],
      previews: {} as HttpDeps['previews'],
      pins: {} as HttpDeps['pins'],
      trash: {} as HttpDeps['trash'],
      pricing: { table: () => ({ models: {}, fetchedAt: 0 }) as never },
      authToken: AUTH,
      agentToken: AGENT,
      evolve: service,
    });
    srv = http.createServer((req, res) => void handler(req, res));
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
    port = (srv.address() as AddressInfo).port;
  });

  afterEach(async () => {
    await new Promise<void>((r) => srv.close(() => r()));
    await service.close();
  });

  const api = async (method: string, p: string, auth: 'user' | 'agent', body?: unknown) => {
    const headers: Record<string, string> = auth === 'user' ? { 'x-cosyee-token': AUTH } : { 'x-cosyee-agent-token': AGENT };
    if (body !== undefined) headers['content-type'] = 'application/json';
    const res = await fetch(`http://127.0.0.1:${port}${p}`, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
    return { status: res.status, json: (await res.json()) as any };
  };

  it('创建 -> 列表 -> decide：状态变更、结论发回原会话、钩子接通；decide 不对 agent 开放', async () => {
    const bad = await api('POST', '/api/evolve/proposals', 'agent', card({ summary: [] }));
    expect(bad.status).toBe(400);
    const made = await api('POST', '/api/evolve/proposals', 'agent', card());
    expect(made.status).toBe(200);
    const id = made.json.proposal.id as string;
    const before = broadcasts.length;
    expect(before).toBeGreaterThan(0);

    const list = await api('GET', '/api/evolve/proposals?status=pending', 'user');
    expect(list.json.proposals.map((p: { id: string }) => p.id)).toEqual([id]);
    expect((await api('GET', '/api/evolve/proposals?status=zzz', 'user')).status).toBe(400);

    const decisions = [{ itemId: 'a', verdict: 'adopt' }, { itemId: 'b', verdict: 'reject', note: '太激进' }];
    expect((await api('POST', `/api/evolve/proposals/${id}/decide`, 'agent', { decisions })).status).toBe(403);
    expect(delivered).toHaveLength(0);
    expect((await api('POST', `/api/evolve/proposals/${id}/decide`, 'user', { decisions: [decisions[0]] })).status).toBe(400);

    const res = await api('POST', `/api/evolve/proposals/${id}/decide`, 'user', { decisions });
    expect(res.status).toBe(200);
    expect(res.json.delivered).toBe('ok');
    expect(res.json.proposal.status).toBe('resolved');
    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toMatchObject({ toId: SID, mode: 'next', source: 'system', msgId: decisionMsgId(id) });
    expect(delivered[0]!.text).toContain(`待审批卡片 ${id} 已处理`);
    expect(delivered[0]!.text).toContain('#1 采纳');
    expect(delivered[0]!.text).toContain('#2 拒绝（备注：太激进）');
    expect(delivered[0]!.text).toContain(`proposalId: ${id}`);
    expect(broadcasts.length).toBeGreaterThan(before);
    expect((await api('POST', `/api/evolve/proposals/${id}/decide`, 'user', { decisions })).status).toBe(400);
    expect(delivered).toHaveLength(1);

    // 服务启动时接上的审批钩子
    expect(service.proposals.isApproved(id, 'skill:user:mytool')).toBe(true);
  });
});
