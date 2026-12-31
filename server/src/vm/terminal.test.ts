import { Readable } from 'node:stream';
import { expect, it, vi } from 'vitest';
import { createHandler } from '../http.js';
import { openTerminal } from './terminal.js';

function setup() {
  const run = vi.fn(async (_program: string, _argv: string[]) => {});
  const release = vi.fn();
  const vm = { status: vi.fn(async () => ({ state: 'running' as const, kind: 'wsl2' as const })) };
  const lifecycle = { manuallyStopped: vi.fn(() => false), acquire: vi.fn(async () => ({ release })) };
  return { run, release, vm, lifecycle };
}

it('终端只借用运行中实例，按参数传 WSL 名称；wt 不存在时改用 conhost', async () => {
  const { vm, lifecycle, run, release } = setup();
  run.mockRejectedValueOnce(Object.assign(Error(), { code: 'ENOENT' }));
  await openTerminal('test-instance', vm, lifecycle, 'win32', run);
  expect(lifecycle.acquire).toHaveBeenCalledWith({ kind: 'background', id: 'terminal' }, { start: false });
  const argv = ['wsl.exe', '--distribution', 'test-instance'];
  expect(run.mock.calls).toEqual([['wt.exe', argv], ['conhost.exe', argv]]);
  expect(release).toHaveBeenCalledOnce();
});

it('停机、手动阻止唤醒、macOS 都不启动终端', async () => {
  const { lifecycle, run, release, vm } = setup();
  await expect(openTerminal('test', { status: async () => ({ state: 'stopped', kind: 'wsl2' }) }, lifecycle, 'win32', run))
    .rejects.toMatchObject({ code: 'vm_not_running' });
  expect(release).toHaveBeenCalledOnce();
  lifecycle.manuallyStopped.mockReturnValue(true);
  await expect(openTerminal('test', vm, lifecycle, 'win32', run)).rejects.toMatchObject({ code: 'vm_not_running' });
  await expect(openTerminal('test', vm, lifecycle, 'darwin', run)).rejects.toMatchObject({ code: 'UNSUPPORTED' });
  expect(run).not.toHaveBeenCalled();
});

// 直接投递给 handler，不监听端口，也不创建真实实例或账号服务。
async function post(url: string, body: object, headers: Record<string, string>, action: ReturnType<typeof vi.fn>) {
  const handler = createHandler({ port: () => 12345, topology: { fleet: { action } }, github: { login: action } } as never);
  const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), {
    method: 'POST', url, headers: { host: '127.0.0.1:12345', ...headers }, socket: { remoteAddress: '127.0.0.1' },
  });
  let status = 0, data = '';
  const res = { setHeader() {}, writeHead(code: number) { status = code; }, end(s: string) { data = s; } };
  await handler(req as never, res as never);
  return { status, body: JSON.parse(data) };
}

it('远程转发的终端请求在进入 fleet 之前被拒绝', async () => {
  const action = vi.fn();
  const body = { action: 'terminal', id: 'test' };
  const result = await post('/api/engine/instances', body, { 'x-forwarded-for': '192.0.2.1' }, action);
  expect(result.body.error.code).toBe('UNSUPPORTED');
  expect(action).not.toHaveBeenCalled();
  expect((await post('/api/engine/instances', body, {}, action)).status).toBe(200);
  expect(action).toHaveBeenCalledWith(body);
});

it('GitHub 写入只允许界面客户端，拒绝代理头与跨站请求', async () => {
  const action = vi.fn(async () => ({ id: 'test' }));
  const client = { 'x-cosyee-ui-client': 'z'.repeat(32) };
  for (const headers of [{}, { ...client, 'x-cosyee-agent-token': 'agent' }, { ...client, origin: 'https://example.invalid' }]) {
    expect((await post('/api/github/login', {}, headers, action)).status).toBe(403);
  }
  expect(action).not.toHaveBeenCalled();
  expect((await post('/api/github/login', {}, client, action)).status).toBe(200);
});
