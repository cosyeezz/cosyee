import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import type { Worker } from 'node:worker_threads';
import { WebSocket } from 'ws';
import { afterEach, expect, it, vi } from 'vitest';
import { noop } from '../../../shared/src/observability/v1/index.ts';
import { startServer } from '../server.js';
import { beginSpan, cancelRequest, observe, openObservability, turnObserver } from './host.js';

const state = vi.hoisted(() => ({ loaded: false, fail: false, workers: [] as Worker[] }));
vi.mock('./service.ts', async importOriginal => {
  state.loaded = true;
  const service = await importOriginal<typeof import('./service.ts')>();
  return { createObservability: (options: Parameters<typeof service.createObservability>[0]) => {
    if (state.fail) throw Error('unavailable');
    return service.createObservability(options);
  } };
});
vi.mock('node:worker_threads', async importOriginal => {
  const threads = await importOriginal<typeof import('node:worker_threads')>();
  return { ...threads, Worker: class extends threads.Worker {
    constructor(...options: ConstructorParameters<typeof threads.Worker>) {
      super(...options);
      if (String(options[0]).includes('/observability/')) state.workers.push(this);
    }
  } };
});

afterEach(() => {
  vi.unstubAllEnvs();
  state.fail = false;
  expect(observe).toBe(noop);
  expect(state.workers.every(w => w.threadId === -1)).toBe(true);
});

async function start(observability?: boolean, port = 0) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-observability-'));
  vi.stubEnv('COSYEE_HOME', dir);
  vi.stubEnv('CLAUDE_CONFIG_DIR', path.join(dir, 'claude'));
  const server = await startServer({ port, observability, stateFile: path.join(dir, 'state.json') });
  const request = (op: string, body?: unknown, agent = false) => fetch(`http://127.0.0.1:${server.port}/api/observability/${op}`, {
    method: body === undefined ? 'GET' : 'POST', body: JSON.stringify(body),
    headers: agent ? { 'x-cosyee-agent-token': server.agentToken } : {},
  });
  return { ...server, request };
}

it('显式关闭优先，不加载服务、不创建线程', async () => {
  vi.stubEnv('COSYEE_OBSERVABILITY', '1');
  const server = await start(false);
  try {
    expect(await (await server.request('status')).json()).toEqual({ enabled: false });
    for (const op of ['overview', 'action']) expect((await server.request(op, {})).status).toBe(404);
    expect(beginSpan('session.switch')).toBeUndefined();
    expect(cancelRequest).toBeUndefined();
    expect(turnObserver()).toBeUndefined();
    expect((await server.request('overview')).status).toBe(404);
    expect(state.loaded).toBe(false);
    expect(state.workers).toHaveLength(0);
  } finally { await server.stop(); }
});

it('开启后订阅产生切换指标，事件不携带会话号；仅界面可查和处理告警', async () => {
  vi.stubEnv('COSYEE_OBSERVABILITY', ' On ');
  const server = await start();
  const { request } = server;
  try {
    expect(await (await request('status')).json()).toEqual({ enabled: true });
    for (const op of ['status', 'overview', 'action']) {
      expect((await request(op, op === 'status' ? undefined : {}, true)).status).toBe(403);
    }
    const sessionId = randomUUID();
    const ws = new WebSocket(`ws://127.0.0.1:${server.port}/ws`);
    try {
      await once(ws, 'message');
      ws.send(JSON.stringify({ t: 'subscribe', sessionId }));
      await once(ws, 'message');
      await vi.waitFor(async () => {
        const page = await (await request('overview')).json();
        expect(page.rows).toContainEqual(expect.objectContaining({ metric: 'push.queue', unit: 'ms', name: '推送写回' }));
        const started = page.rows.find((r: { metric: string }) => r.metric === 'runtime.start');
        expect(started).toMatchObject({ n: 1, unit: 'count' });
        expect(started).not.toHaveProperty('p95');
        expect(page.rows).toContainEqual(expect.objectContaining({ metric: 'switch', n: 1 }));
        expect(JSON.stringify(page)).not.toContain(sessionId);
      }, { timeout: 5000 });
    } finally { ws.close(); }
    expect(observe.tryRecord({ kind: 'span', name: 'delegate.queue', durationMs: 9, at: Date.now(), ids: { sessionId } })).toBe(false);
    const at = Date.now();
    expect(observe.tryRecord({ kind: 'metric', name: 'resource.diskFreePercent', value: 1, at })).toBe(true);
    expect(observe.tryRecord({ kind: 'metric', name: 'storage.write', value: 100, status: 'error', at })).toBe(true);
    const action = (action: unknown) => request('action', { action });
    const list = async () => (await (await action({ op: 'list' })).json()).rows;
    const incidents = await list();
    expect(incidents).toMatchObject([{ rule: 'disk' }]);
    // 健康页每次同时查概览和告警。
    const both = await Promise.all(Array.from({ length: 4 }, () => [request('overview', {}), action({ op: 'list' })]).flat());
    expect(both.map(r => r.status)).toEqual(Array(8).fill(200));
    const [{ id }] = incidents;
    expect((await action({ op: 'ack', id })).status).toBe(200);
    expect((await action({ op: 'mute', id, period: 'hour' })).status).toBe(200);
    expect((await list())[0]).toMatchObject({ acknowledged: true, silentUntil: expect.any(Number) });
    for (const bad of [null, {}, { op: 'x' }, { op: 'list', cursor: 0 }, { op: 'ack', id: '' }, { op: 'mute', id },
      { op: 'mute', id, period: 'day' }, { op: 'ack', id, subject: 'other' }, { op: 'export', id, selection: [-1] }, { op: 'preview', id, selection: [128] },
      { op: 'diagnose', id, confirmed: false }, { op: 'preview', id, selection: Array(129).fill(0) }]) {
      expect((await action(bad)).status).toBe(400);
    }
    for (const bad of [null, [], { cursor: -1 }, { cursor: 0.5 }, { account: 'x' }]) expect((await request('overview', bad)).status).toBe(400);
    // 格式正确但与当前告警对不上：编号不存在、游标过期、证据序号越界。
    for (const stale of [{ op: 'ack', id: 'D999' }, { op: 'mute', id: 'D999', period: 'hour' }, { op: 'preview', id: 'D999' },
      { op: 'list', cursor: 'D999' }, { op: 'export', id, selection: [127] }]) {
      expect((await action(stale)).status).toBe(400);
    }
    expect(state.workers).toHaveLength(1);
    await state.workers[0].terminate();
    expect((await action({ op: 'list' })).status).toBe(503);
    expect((await request('status')).status).toBe(200);
  } finally { await server.stop(); }
});

it('监听失败回滚时关闭已装配的观测实例', async () => {
  const before = state.workers.length;
  await expect(start(true, -1)).rejects.toMatchObject({ code: 'ERR_SOCKET_BAD_PORT' });
  expect(state.workers).toHaveLength(before + 1);
});

it('初始化失败不阻断应用启动和关闭', async () => {
  state.fail = true;
  const server = await start(true);
  try { expect(await (await server.request('status')).json()).toEqual({ enabled: false }); }
  finally { await server.stop(); }
});

it('首个输出每轮只记一次，结束区分成功、中断和异常；正常关闭退出工作线程', async () => {
  const host = await openObservability();
  try {
    const recorded = vi.spyOn(host.sink, 'tryRecord');
    const turn = turnObserver()!;
    for (const info of [{ ok: true, interrupted: false }, { ok: false, interrupted: true }, undefined]) {
      turn.start();
      turn.event({ type: 'stream_event', event: { type: 'content_block_delta' } });
      turn.event({ type: 'assistant', text: 'private' });
      turn.end(info);
      turn.end();
    }
    const records = recorded.mock.calls.map(([r]) => r);
    expect(records.filter(r => r.name === 'experience.firstOutput')).toHaveLength(3);
    expect(records.filter(r => r.name === 'runtime.terminated').map(r => r.status)).toEqual(['ok', 'cancelled', 'error']);
    expect(JSON.stringify(records)).not.toContain('private');
    const page = await host.overview();
    expect(page.stats.confirmed).toBe(9);
    for (const metric of ['runtime.accept', 'runtime.terminated', 'experience.firstOutput']) {
      expect(page.rows).toContainEqual(expect.objectContaining({ metric, n: 3 }));
    }
    expect(state.workers.at(-1)!.threadId).toBeGreaterThan(0);
  } finally { await host.close(); }
});

it('宿主按时上报心跳，服务状态与可用率有真实样本', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'], now: 1_800_000_000_000 });
  const host = await openObservability();
  try {
    expect((await host.overview()).health).toMatchObject({ status: 'healthy', rows: [{ service: 'Runtime', samples: 1 }] });
    vi.advanceTimersByTime(60_000);
    expect((await host.overview()).health).toMatchObject({
      status: 'healthy', rows: [{ samples: 3 }], availability: { value: 1 }, coverage: { value: 1 },
    });
  } finally {
    await host.close();
    vi.useRealTimers();
  }
});
