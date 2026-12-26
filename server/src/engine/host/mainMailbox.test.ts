import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { getProxyReadiness, setProxyReadiness } from '../../proxy/runtime.js';
import { CONFIG, crashFixture, SID, until, type CrashFixtureOptions } from './crashFixture.js';
import type { MainMailboxHost } from './localTypes.js';

const key = '11111111-1111-4111-8111-111111111111';
const original = getProxyReadiness();
let fixture: ReturnType<typeof crashFixture>;
afterEach(async () => {
  setProxyReadiness(original);
  await fixture.dispose();
  vi.unstubAllEnvs();
});

function setup(options?: CrashFixtureOptions) {
  const f = fixture = crashFixture('claude', undefined, options);
  const h = f.boot();
  const accountId = options?.accounts?.[0]?.id ?? 'a';
  h.bindAccount(SID, accountId);
  const host: MainMailboxHost = {
    matches: (id, target) => h.sessionStore.boundClaudeAccount(id) === target.accountId && target.cwd === h.cwd,
    create: (id, target, next) => h.manager['createEngine'](id, target.cwd, target.isNew, next ?? CONFIG, false),
    onQueueChange: vi.fn(), onQueueEmpty: vi.fn(), onDeliveryDeferred: vi.fn(), onDeliveryUnknown: vi.fn(),
  };
  h.dual.connectMailbox(host);
  const box = h.dual.local.mailbox;
  const accept = (text = '首条', messageId = key) => box.accept({ sessionId: SID, messageId, text, mode: 'later',
    config: CONFIG, opening: { engine: 'claude', machine: 'local', accountId, cwd: h.cwd, isNew: true } });
  const start = () => box.startup(path.join(f.root, 'queues'), () => new Map([[SID, 'ready']]));
  return { f, h, box, host, accept, start };
}

it('关闸时首条已落库，开闸后走正常登记、配置和同一批次的开轮确认', async () => {
  const { f, h, box, host, accept, start } = setup();
  expect(box.gateClosed).toBe(true);
  await accept();
  expect(box.queue(SID)).toMatchObject([{ text: '首条' }]);
  expect(h.store.get(SID)).toBeUndefined();
  expect(h.dual.hasOwner(SID)).toBe(false);
  const reserve = vi.spyOn(h.store.receipts, 'reserve');
  await start();
  await box.whenIdle(SID);
  expect(host.onDeliveryDeferred).not.toHaveBeenCalled();
  await until(() => f.received().length > 0);
  expect(f.received()).toEqual(['首条']);
  expect(f.starts()).toMatchObject([{ resume: false, model: CONFIG.model }]);
  expect(reserve).toHaveBeenCalledTimes(1);
  expect(h.store.receipts.settledBy(SID, key, reserve.mock.calls[0]![1])).toBe(true);
  expect(box.opening(SID)).toBeUndefined();
  expect(box.queue(SID)).toEqual([]);
  expect(host.onQueueChange).toHaveBeenCalledWith(SID);
  expect(host.onDeliveryUnknown).not.toHaveBeenCalled();
});

it.each(['撤回', '换号'])('等代理时%s，原件没有预留，也不会交给新账号', async action => {
  const { f, h, box, host, accept, start } = setup();
  await start();
  setProxyReadiness({ state: 'connecting', since: Date.now() });
  await accept();
  expect(box.queue(SID)).toHaveLength(1);
  expect(h.store.receipts.hasPending(SID)).toBe(false);
  if (action === '撤回') {
    expect(await box.cancel(SID, key)).toEqual({ ok: true, text: '首条' });
    expect(host.onQueueEmpty).toHaveBeenCalledWith(SID);
  } else h.bindAccount(SID, 'b');
  setProxyReadiness(original);
  await box.whenIdle(SID);
  expect(f.starts()).toEqual([]);
  expect(h.dual.hasOwner(SID)).toBe(false);
  expect(f.received()).toEqual([]);
  if (action === '换号') {
    expect(host.onDeliveryDeferred).toHaveBeenCalledOnce();
    expect(box.queue(SID)).toHaveLength(1);
    expect(box.sessionError(SID)).toContain('已变更');
  }
});

it('等待旧实例退出时仍可撤回，不重新启动', async () => {
  const { f, h, host, box, accept, start } = setup();
  await start();
  const old = host.create(SID, { engine: 'claude', accountId: 'a', machine: 'local', cwd: h.cwd, isNew: true }, CONFIG);
  const closed = old.whenClosed();
  const wait = vi.spyOn(old, 'whenClosed');
  old.shutdown();
  await accept();
  expect(wait).toHaveBeenCalled();
  expect(await box.cancel(SID, key)).toMatchObject({ ok: true });
  await closed;
  await box.whenIdle(SID);
  expect(f.starts()).toEqual([]);
  expect(f.received()).toEqual([]);
});

it('撤回冷会话的暂扣队首，后面的普通消息不靠预热即可发送', async () => {
  const { f, h, box, accept, start } = setup();
  await accept();
  const head = h.store.pending(SID)[0]!;
  h.store.updatePending(SID, head, { ...head, heldReason: 'restart', state: 'held', meta: { ...head.meta, holdReasons: ['imported'] } });
  await box.accept({ sessionId: SID, messageId: '33333333-3333-4333-8333-333333333333', text: '后续', mode: 'later', source: 'peer', config: CONFIG });
  await start();
  expect(h.dual.hasOwner(SID)).toBe(false);
  expect(await box.cancel(SID, key)).toMatchObject({ ok: true });
  await box.whenIdle(SID);
  await until(() => f.received().length > 0);
  expect(f.received()).toEqual(['后续']);
});

it('虚拟机启动失败不遗留占用，不吞掉原件', async () => {
  const { f, h, box, host, accept, start } = setup({ accounts: [{ id: 'vm-a', label: 'VM', placement: 'vm', namespaceId: 'ns-a' }] });
  f.vm!.failNext();
  await start();
  await accept();
  await box.whenIdle(SID);
  expect(f.vm!.startCount).toBe(1);
  await until(() => !h.dual.hasOwner(SID));
  expect(f.vm!.lifecycle.activeUses()).toBe(0);
  expect(h.store.receipts.hasPending(SID)).toBe(false);
  expect(box.queue(SID)).toMatchObject([{ text: '首条' }]);
  expect(host.onDeliveryDeferred).toHaveBeenCalledOnce();
  expect(f.received()).toEqual([]);
});

it('等待虚拟机期间撤回，释放启动门后不投递', async () => {
  const { f, h, box, accept, start } = setup({ accounts: [{ id: 'vm-a', label: 'VM', placement: 'vm', namespaceId: 'ns-a' }] });
  const gate = f.vm!.block();
  try {
    await start();
    await accept();
    await until(() => gate.waiting);
    expect(box.queue(SID)).toMatchObject([{ held: 'env' }]);
    expect(h.store.receipts.hasPending(SID)).toBe(false);
    expect(await box.cancel(SID, key)).toEqual({ ok: true, text: '首条' });
  } finally { gate.resolve(); }
  await box.whenIdle(SID);
  await until(() => !h.dual.hasOwner(SID));
  expect(f.vm!.lifecycle.activeUses()).toBe(0);
  expect(f.received()).toEqual([]);
  expect(box.queue(SID)).toEqual([]);
});
