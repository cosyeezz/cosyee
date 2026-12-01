import http from 'node:http';
import { describe, expect, it, vi } from 'vitest';
import { HttpError } from '../workspaces.js';
import { packAgentRoutes } from './api.js';
import type { PackJob, PackManager } from './manager.js';

const JOB: PackJob = { id: 'toolkit-abc123', target: 'rtk', state: 'running', error: null, startedAt: 1 };

function setup(over: Record<string, unknown> = {}) {
  const m = {
    def: { id: 'toolkit' },
    doctor: vi.fn(() => ({ pack: 'toolkit' })),
    runEnv: vi.fn(() => ({ PATH: '/x' })),
    install: vi.fn((target: string) => {
      if (target === 'nope') throw new HttpError(404, '未知的安装目标：nope');
      return JOB;
    }),
    wait: vi.fn(async (id: string) => (id === JOB.id ? JOB : null)),
    jobDetail: vi.fn(() => '下载中'),
    prepare: vi.fn((cmd: string) => (cmd === 'rtk' ? JOB : null)),
    ...over,
  };
  const handle = packAgentRoutes(new Map([['toolkit', m as unknown as PackManager]]));
  const call = (method: string, url: string, body: Record<string, unknown> | (() => never) = {}) => {
    const u = new URL(url, 'http://localhost');
    return handle({
      method,
      pathname: u.pathname,
      query: u.searchParams,
      body: async () => (typeof body === 'function' ? body() : body),
    });
  };
  return { m, call };
}

const code = (r: Awaited<ReturnType<ReturnType<typeof setup>['call']>>) => (r && !r.body.ok && 'error' in r.body ? `${r.status} ${r.body.error.code}` : null);

describe('packAgentRoutes', () => {
  it('其它路径返回 null；没启用的包给 503', async () => {
    const { call } = setup();
    expect(await call('GET', '/api/video/agent')).toBeNull();
    expect(await call('GET', '/api/components')).toBeNull();
    expect(code(await call('GET', '/api/offices/agent/doctor'))).toBe('503 INTERNAL');
  });

  it('doctor 与 env', async () => {
    const { call } = setup();
    expect(await call('GET', '/api/toolkit/agent/doctor')).toEqual({ status: 200, body: { ok: true, data: { pack: 'toolkit' } } });
    expect(await call('GET', '/api/toolkit/agent/env')).toEqual({ status: 200, body: { ok: true, data: { PATH: '/x' } } });
  });

  it('install：校验目标字符，未知目标给提示', async () => {
    const { m, call } = setup();
    expect(await call('POST', '/api/toolkit/agent/install', { target: 'rtk' })).toEqual({ status: 200, body: { ok: true, data: { job: JOB } } });
    for (const target of [undefined, 1, '', 'A', '../x', 'a b', 'a;b', 'x'.repeat(42)]) {
      expect(code(await call('POST', '/api/toolkit/agent/install', { target }))).toBe('400 BAD_REQUEST');
    }
    expect(m.install).toHaveBeenCalledTimes(1);
    const unknown = await call('POST', '/api/toolkit/agent/install', { target: 'nope' });
    expect(code(unknown)).toBe('404 UNKNOWN_TARGET');
    expect(unknown!.body).toMatchObject({ error: { hint: '用 cosyee-toolkit doctor 查看可用目标' } });
  });

  it('job：wait 限制在 0..30000，带进度行', async () => {
    const { m, call } = setup();
    expect(await call('GET', `/api/toolkit/agent/job?id=${JOB.id}&wait=999999`)).toEqual({
      status: 200,
      body: { ok: true, data: { job: JOB, detail: '下载中' } },
    });
    expect(m.wait).toHaveBeenLastCalledWith(JOB.id, 30_000);
    await call('GET', `/api/toolkit/agent/job?id=${JOB.id}&wait=-5`);
    expect(m.wait).toHaveBeenLastCalledWith(JOB.id, 0);
    await call('GET', `/api/toolkit/agent/job?id=${JOB.id}&wait=abc`);
    expect(m.wait).toHaveBeenLastCalledWith(JOB.id, 0);
    expect(code(await call('GET', '/api/toolkit/agent/job'))).toBe('400 BAD_REQUEST');
    expect(code(await call('GET', '/api/toolkit/agent/job?id=a%2Fb'))).toBe('400 BAD_REQUEST');
    expect(code(await call('GET', '/api/toolkit/agent/job?id=toolkit-gone'))).toBe('404 NOT_FOUND');
  });

  it('prepare：只收单纯的命令名', async () => {
    const { m, call } = setup();
    expect(await call('POST', '/api/toolkit/agent/prepare', { cmd: 'rtk' })).toEqual({ status: 200, body: { ok: true, data: { job: JOB } } });
    expect(await call('POST', '/api/toolkit/agent/prepare', { cmd: 'ls' })).toEqual({ status: 200, body: { ok: true, data: { job: null } } });
    for (const cmd of [undefined, '', '/bin/sh', 'a b', 'a&b', '-rf', 'x'.repeat(82)]) {
      expect(code(await call('POST', '/api/toolkit/agent/prepare', { cmd }))).toBe('400 BAD_REQUEST');
    }
    expect(m.prepare).toHaveBeenCalledTimes(2);
  });

  it('方法或动作不对给 404；请求体错误与内部异常按信封返回', async () => {
    const { call } = setup({
      doctor: () => {
        throw new Error('炸了');
      },
    });
    expect(code(await call('GET', '/api/toolkit/agent/install'))).toBe('404 NOT_FOUND');
    expect(code(await call('POST', '/api/toolkit/agent/env'))).toBe('404 NOT_FOUND');
    expect(code(await call('GET', '/api/toolkit/agent/'))).toBe('404 NOT_FOUND');
    expect(await call('GET', '/api/toolkit/agent/doctor')).toEqual({
      status: 500,
      body: { ok: false, error: { code: 'INTERNAL', message: '炸了' } },
    });
    const badBody = await call('POST', '/api/toolkit/agent/install', () => {
      throw new HttpError(413, '请求体过大');
    });
    expect(code(badBody)).toBe('413 BAD_REQUEST');
  });
});

describe('HTTP 接线', () => {
  it('agent 令牌只能走 /api/<包>/agent/*', async () => {
    const { createHandler } = await import('../http.js');
    const { m } = setup();
    let port = 0;
    const handler = createHandler({
      port: () => port,
      version: '0.0.0',
      webDist: null,
      authToken: 'main-token',
      agentToken: 'agent-token',
      packs: new Map([['toolkit', m as unknown as PackManager]]),
    } as unknown as Parameters<typeof createHandler>[0]);
    const server = http.createServer((req, res) => void handler(req, res));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as { port: number }).port;
    const base = `http://127.0.0.1:${port}`;
    const headers = { 'x-cosyee-agent-token': 'agent-token', 'content-type': 'application/json' };
    try {
      const doctor = await fetch(`${base}/api/toolkit/agent/doctor`, { headers });
      expect(doctor.status).toBe(200);
      expect(await doctor.json()).toEqual({ ok: true, data: { pack: 'toolkit' } });
      const install = await fetch(`${base}/api/toolkit/agent/install`, { method: 'POST', headers, body: JSON.stringify({ target: 'rtk' }) });
      expect(await install.json()).toEqual({ ok: true, data: { job: JOB } });
      expect((await fetch(`${base}/api/offices/agent/doctor`, { headers })).status).toBe(503);
      expect((await fetch(`${base}/api/toolkit/agent/doctor`, { headers: { 'x-cosyee-agent-token': 'bad' } })).status).toBeGreaterThanOrEqual(401);
      expect((await fetch(`${base}/api/components`, { headers })).status).toBeGreaterThanOrEqual(401);
      expect(m.doctor).toHaveBeenCalledTimes(1);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });
});
