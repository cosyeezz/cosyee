import { strict as assert } from 'node:assert';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { assembleRuntimeHub, type HubRuntimeHost } from './assembly.js';

type Bind = Parameters<HubRuntimeHost['attachChannel']>[0];
const unavailable = expect.objectContaining({ status: 503 });

function fixture() {
  const temp = realpathSync(tmpdir());
  const dir = mkdtempSync(join(temp, 'cosyee-hub-runtime-entry-'));
  const entries: ReturnType<typeof assembleRuntimeHub>[] = [];
  onTestFinished(async () => {
    for (const entry of entries) await entry.close();
    assert(dirname(dir) === temp && basename(dir).startsWith('cosyee-hub-runtime-entry-') && realpathSync(dir) === dir);
    rmSync(dir, { recursive: true });
  });
  const detach = vi.fn();
  const attachChannel = vi.fn((_bind: Bind) => detach);
  const host = {
    databasePath: join(dir, 'hub.sqlite'), attachChannel, report: vi.fn(),
    authority: { grants: () => [], inspect: () => undefined, registered: () => undefined },
    gate: { authorize: () => undefined },
    runs: { current: () => undefined, consume: async () => undefined },
    proposals: { target: () => undefined, consume: async () => undefined },
    front: { answer: async () => 'unknown', inspect: async () => 'unknown' },
  } satisfies HubRuntimeHost;
  const owners = vi.fn(() => ({
    async ensureOwner() {},
    async inspectLetter() { return 'unknown' as const; },
    async deliverLetter() { return 'unknown' as const; },
  }));
  const env = { local: { list: () => ({ current: dir, list: [] }) }, owners };
  function open(candidate: Parameters<typeof assembleRuntimeHub>[0]) {
    const entry = assembleRuntimeHub(candidate, env);
    entries.push(entry);
    return entry;
  }
  return { host, open, owners, attachChannel, detach };
}

it('运行入口在装配前拒绝旧宿主、缺通道及夹带裸能力的变量', () => {
  const { host, open, owners, attachChannel } = fixture();
  const { attachChannel: channel, ...base } = host;
  const attach = vi.fn(() => () => {});
  const verifiedLetter = vi.fn(() => null);
  const legacy = { ...base, attach, verifiedLetter };
  const mixed = { ...legacy, attachChannel: channel };
  const raw = { ...host, attach };
  const override = { ...host, verifiedLetter };
  // @ts-expect-error 运行宿主必须提供实例通道
  expect(() => open(base)).toThrowError(unavailable);
  // @ts-expect-error 离线宿主不能作为运行入口
  expect(() => open(legacy)).toThrowError(unavailable);
  // @ts-expect-error 有通道也不能同时提供两种裸能力
  expect(() => open(mixed)).toThrowError(unavailable);
  // @ts-expect-error 结构赋值也必须拒绝裸工具挂接
  expect(() => open(raw)).toThrowError(unavailable);
  // @ts-expect-error 原信核验不可由宿主替换
  expect(() => open(override)).toThrowError(unavailable);
  const artifacts = { snapshot: vi.fn() };
  const mixedReader = { ...host, artifacts };
  // @ts-expect-error 即使有采集端口也不能用外部登记库覆盖权威读取端
  expect(() => open(mixedReader)).toThrowError(unavailable);
  const { runs, proposals, ...bare } = host;
  // @ts-expect-error 裸登记库不能替代采集端口
  expect(() => open({ ...bare, artifacts })).toThrowError(unavailable);
  // @ts-expect-error 两类采集端口缺一不可
  expect(() => open({ ...bare, runs })).toThrowError(unavailable);
  // @ts-expect-error 两类采集端口缺一不可
  expect(() => open({ ...bare, proposals })).toThrowError(unavailable);
  expect(artifacts.snapshot).not.toHaveBeenCalled();
  for (const extra of [{ artifacts }, { attach }, { verifiedLetter }, { attach, verifiedLetter }, { attach: undefined }, { verifiedLetter: undefined }]) {
    expect(() => open(Object.assign(Object.create(extra), host))).toThrowError(unavailable);
    expect(() => open(Object.assign({}, host, extra) as HubRuntimeHost)).toThrowError(unavailable);
  }
  for (const spy of [owners, attachChannel, attach, verifiedLetter]) expect(spy).not.toHaveBeenCalled();
});

it('挂接抛错或未返回解绑函数时，泄出的工厂始终失效；关闭后同库可重新挂接', async () => {
  const { host, open, attachChannel, detach } = fixture();
  const source: Parameters<Bind>[0] = {
    original: { kind: 'owner', authorizedMain: true, generation: Symbol(), role: 'analyst', accountId: 'synthetic',
      workspaceId: 'local', taskId: 1, sessionId: 'session', revision: 1 },
    current: () => undefined, registration: () => undefined,
  };
  const failed: Bind[] = [];
  const error = new Error('挂接失败');
  expect(() => open({ ...host, attachChannel(bind) { failed.push(bind); throw error; } })).toThrowError(error);
  // @ts-expect-error 缺少解绑函数不能完成挂接
  expect(() => open({ ...host, attachChannel(bind: Bind) { failed.push(bind); } })).toThrowError(unavailable);
  expect(failed).toHaveLength(2);
  for (const bind of failed) expect(() => bind(source)).toThrowError(unavailable);

  const first = open(host);
  const old = attachChannel.mock.calls[0][0];
  expect(old(source).definitions('session')).toEqual([]);
  expect(first.handle('GET', '/api/hub', undefined).status).toBe(200);
  await first.close();
  await first.close();
  expect(detach).toHaveBeenCalledTimes(1);
  const second = open(host);
  expect(attachChannel).toHaveBeenCalledTimes(2);
  expect(second.handle('GET', '/api/hub', undefined).status).toBe(200);
  expect(first.handle('GET', '/api/hub', undefined).status).toBe(503);
  for (const bind of [...failed, old]) expect(() => bind(source)).toThrowError(unavailable);
  await second.close();
  expect(detach).toHaveBeenCalledTimes(2);
});
