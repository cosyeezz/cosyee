import type { IncomingMessage, ServerResponse } from 'node:http';
import { PassThrough } from 'node:stream';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtempSync } from 'node:fs';
import { it, expect, vi } from 'vitest';
import { createHandler, type HttpDeps } from './http.js';
import { SessionChanges } from './session/changes.js';
import { StateStore } from './workspaces.js';
import { DotState } from './state.js';
import { Pins } from './pins.js';
import { Trash } from './trash.js';

it('直接请求：置顶、删除、恢复、永久删除分别通知实际目录与集合，含阶段和跨目录批量', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'cosyee-notify-'));
  const other = join(cwd, 'other');
  const store = new StateStore(join(cwd, 'state.json'));
  const a = '11111111-1111-4111-8111-111111111111', b = '22222222-2222-4222-8222-222222222222';
  const pins = new Pins(store);
  const trash = new Trash(store, new DotState(store), pins);
  const publish = vi.fn();
  const changes = new SessionChanges(() => null, publish);
  const get = (id: string, cwd: string) => ({ id, cwd, title: id });
  const handler = createHandler({ port: () => 12345, store, pins, trash, manager: { changes },
    sessions: { get, list: () => [get(a, cwd)], locate: () => null } } as unknown as HttpDeps);
  async function check(path: string, body: object, dirs: string[], scopes: string[], expectedStatus = 200) {
    const req = Object.assign(new PassThrough(), { method: 'POST', url: `/api/${path}`, headers: { host: '127.0.0.1:12345' } });
    let status = 0, result = '';
    const res = { req, writeHead(code: number) { status = code; }, end(data: string) { result = data; } };
    req.end(JSON.stringify(body));
    await handler(req as unknown as IncomingMessage, res as unknown as ServerResponse);
    expect(status, result).toBe(expectedStatus);
    changes.flush();
    expect(publish.mock.calls).toEqual([[expect.objectContaining({ items: [], dirs, scopes })]]);
    publish.mockClear();
    return JSON.parse(result);
  }
  try {
    for (const action of ['pin', 'unpin']) await check(`sessions/${a}/${action}`, { cwd }, [cwd], ['pins']);
    await check(`sessions/${a}/delete`, { cwd }, [cwd], ['deleted', 'pins']);
    await check(`sessions/${a}/restore`, {}, [cwd], ['deleted']);
    store.setSkillOptSession(b, { target: 'skill', stage: 'struct' });
    await check('sessions/delete-many', { cwd, ids: [a, b] }, [cwd], ['deleted', 'stage', 'pins']);
    store.state.deleted[b]!.cwd = other;
    await check('deleted/restore', { ids: [a, b] }, [cwd, other], ['deleted', 'stage']);
    await check(`sessions/${b}/delete`, { cwd: other }, [other], ['deleted', 'stage', 'pins']);
    expect(await check(`sessions/${b}/purge`, {}, [other], ['deleted', 'stage'])).toEqual({ ok: true, purgedIds: [b] });
    trash.softDelete(a, cwd, a); trash.softDelete(b, other, b);
    const active = '33333333-3333-4333-8333-333333333333';
    expect(await check('deleted/purge', { ids: [a, active, b] }, [cwd, other], ['deleted']))
      .toMatchObject({ purgedIds: [a, b], purged: 2, failed: 1 });
    trash.softDelete(a, cwd, a); trash.softDelete(b, other, b);
    vi.spyOn(store, 'sessionOriginOf').mockImplementation(id => id === b ? { sessionId: a, kind: 'handoff' } : undefined);
    const clear = store.clearSessionState.bind(store);
    vi.spyOn(store, 'clearSessionState').mockImplementation(id => {
      if (id === b) throw new Error('清理失败');
      return clear(id);
    });
    expect(await check(`sessions/${b}/purge`, {}, [cwd], ['deleted'], 500))
      .toEqual({ purgedIds: [a], error: '清理失败' });
  } finally { changes.dispose(); pins.dispose(); await store.idle(); }
});

it('自动置顶到期仅通知一次实际会话与目录', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'cosyee-notify-'));
  const store = new StateStore(join(cwd, 'state.json'));
  let now = 1;
  const onExpire = vi.fn();
  const pins = new Pins(store, { now: () => now, idleMs: 1000, onExpire });
  try {
    pins.autoPin('a', cwd); now += 1000; pins.sweep(); pins.sweep();
    expect(onExpire.mock.calls).toEqual([['a', cwd]]);
  } finally { pins.dispose(); await store.idle(); }
});
