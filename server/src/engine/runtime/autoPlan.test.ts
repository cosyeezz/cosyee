import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import type { EngineMessage } from '@cosyee/shared';
import { fakeAdapter } from './fake-adapter.js';
import { createHostTestRegistry } from './testing.js';

// test-setup 为每个测试文件分配并清理独立的 COSYEE_HOME。
const database = () => join(process.env.COSYEE_HOME!, `cosyee-auto-plan-${randomUUID()}.sqlite`);
const hosts: Array<{ dispose(): Promise<void> }> = [];
afterEach(async () => { for (const f of hosts.splice(0)) await f.dispose(); });

/** 假驱动的 plan() 按 Claude 适配器的样子发设置事件，并记下每次调用 */
function host(failAt = 0, type = 'claude') {
  const base = fakeAdapter('local', true);
  const calls: boolean[] = [];
  const adapter = {
    ...base.adapter,
    type,
    async accounts() {
      return (await base.adapter.accounts()).map(a => ({ ...a, ref: { ...a.ref, type } }));
    },
    async createDriver(ctx: Parameters<typeof base.adapter.createDriver>[0]) {
      const driver = await base.adapter.createDriver(ctx);
      const start = driver.start;
      driver.start = async (spec, emit) => {
        const live = await start(spec, emit);
        live.plan = async on => {
          calls.push(on);
          if (calls.length === failAt) throw new Error('mode request rejected');
          emit({ kind: 'settings', data: { permissionMode: on ? 'plan' : 'auto' } });
        };
        return live;
      };
      return driver;
    },
  };
  const registry = createHostTestRegistry([adapter], { database: database() });
  const f = { ...base, adapter, type, registry, dispose: () => registry.dispose() };
  hosts.push(f);
  return { f, calls };
}

const msg = (messageId: string, auto?: boolean): EngineMessage => ({
  messageId, content: [{ type: 'text', text: messageId }], ...(auto && { meta: { auto: true } }),
});

async function until(check: () => boolean) {
  for (let i = 0; i < 200 && !check(); i++) await new Promise(r => setTimeout(r, 5));
  expect(check()).toBe(true);
}

async function snapshotMode(s: { events(): AsyncIterable<{ kind: string; data: unknown }> }) {
  for await (const event of s.events()) {
    if (event.kind === 'snapshot') {
      return (event.data as { state: { settings: { permissionMode?: string } } }).state.settings.permissionMode;
    }
    break;
  }
  return undefined;
}

it('计划模式会话里的无人值守消息本轮公开临时自动，回合结束后恢复，刷新快照一致', async () => {
  const { f, calls } = host();
  const engine = await f.registry.get(f.type);
  const s = await engine.open({ sessionId: 's', cwd: f.cwd });
  await s.invoke('plan', 'set', { on: true });
  expect(s.state().settings.permissionMode).toBe('plan');
  f.script([{ kind: 'gate', id: 'g' }, { kind: 'text', text: '完成' }]);
  await s.send(msg('run-1', true));
  await until(() => !!s.state().turn);
  expect(calls).toEqual([true, false]);
  expect(s.state().settings.permissionMode).toBe('auto');
  expect(await snapshotMode(s)).toBe('auto');
  f.release('g');
  await until(() => s.state().lastTurn?.messageIds.includes('run-1') === true && calls.length === 3);
  expect(calls).toEqual([true, false, true]);
  expect(s.state().settings.permissionMode).toBe('plan');
  expect(await snapshotMode(s)).toBe('plan');

  // 普通消息不切换
  f.script([{ kind: 'text', text: '好' }]);
  await s.send(msg('user-1'));
  await until(() => s.state().lastTurn?.messageIds.includes('user-1') === true);
  expect(calls).toEqual([true, false, true]);
  expect(s.state().settings.permissionMode).toBe('plan');
});

it('临时自动期间用户退出计划模式，回合结束后不再切回', async () => {
  const { f, calls } = host();
  const engine = await f.registry.get(f.type);
  const s = await engine.open({ sessionId: 's', cwd: f.cwd });
  await s.invoke('plan', 'set', { on: true });
  f.script([{ kind: 'gate', id: 'g' }, { kind: 'text', text: '完成' }]);
  await s.send(msg('run-1', true));
  await until(() => !!s.state().turn);
  // 期间再要求进入计划模式不切驱动，退出则生效
  await s.invoke('plan', 'set', { on: true });
  expect(calls).toEqual([true, false]);
  await s.invoke('plan', 'set', { on: false });
  expect(calls).toEqual([true, false, false]);
  expect(s.state().settings.permissionMode).toBe('auto');
  f.release('g');
  await until(() => s.state().lastTurn?.messageIds.includes('run-1') === true);
  await new Promise(r => setTimeout(r, 30));
  expect(calls).toEqual([true, false, false]);
  expect(s.state().settings.permissionMode).toBe('auto');
});

it('非计划模式会话的无人值守消息不切换', async () => {
  const { f, calls } = host();
  const engine = await f.registry.get(f.type);
  const s = await engine.open({ sessionId: 's', cwd: f.cwd });
  f.script([{ kind: 'text', text: '完成' }]);
  await s.send(msg('run-1', true));
  await until(() => s.state().lastTurn?.messageIds.includes('run-1') === true);
  expect(calls).toEqual([]);
});

it('临时自动期间用户退出计划模式失败，保留标志并在下条普通消息前恢复计划模式', async () => {
  const { f, calls } = host(3);
  const engine = await f.registry.get(f.type);
  const s = await engine.open({ sessionId: 's', cwd: f.cwd });
  await s.invoke('plan', 'set', { on: true });
  f.script([{ kind: 'gate', id: 'g' }, { kind: 'text', text: 'ok' }]);
  await s.send(msg('run-1', true));
  await until(() => !!s.state().turn);
  await expect(s.invoke('plan', 'set', { on: false })).rejects.toThrow();
  f.release('g');
  await until(() => !!s.state().lastTurn);
  f.script([{ kind: 'text', text: 'user' }]);
  await s.send(msg('user-1'));
  await until(() => !!s.state().lastTurn?.messageIds.includes('user-1'));
  expect(s.state().settings.permissionMode).toBe('plan');
  expect(calls).toEqual([true, false, false, true]);
});

it.each(['codex', 'pi', 'agy'] as const)('非 Claude 会话（%s）收到 meta.auto 不退出计划模式', async type => {
  const { f, calls } = host(0, type);
  const engine = await f.registry.get(f.type);
  const s = await engine.open({ sessionId: `s-${type}`, cwd: f.cwd });
  await s.invoke('plan', 'set', { on: true });
  expect(s.state().settings.permissionMode).toBe('plan');
  f.script([{ kind: 'text', text: '完成' }]);
  await s.send(msg('run-1', true));
  await until(() => s.state().lastTurn?.messageIds.includes('run-1') === true);
  expect(calls).toEqual([true]);
  expect(s.state().settings.permissionMode).toBe('plan');
});

it('临时自动本轮中途驱动崩溃退出，公开状态和刷新快照回到计划模式', async () => {
  const { f, calls } = host();
  const engine = await f.registry.get(f.type);
  const s = await engine.open({ sessionId: 's', cwd: f.cwd });
  await s.invoke('plan', 'set', { on: true });
  f.script([{ kind: 'gate', id: 'g' }, { kind: 'crash' }]);
  await s.send(msg('run-1', true));
  await until(() => !!s.state().turn);
  expect(calls).toEqual([true, false]);
  expect(s.state().settings.permissionMode).toBe('auto');
  expect(await snapshotMode(s)).toBe('auto');

  f.release('g');
  await until(() => s.state().status === 'exited');
  expect(s.state().settings.permissionMode).toBe('plan');
  expect(await snapshotMode(s)).toBe('plan');
});
