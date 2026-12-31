import { expect, it } from 'vitest';
import { createRunnerBridge, type RunnerChecks } from './runnerBridge.js';
import { HubChannelRegistry } from './channelRegistry.js';
import type { OwnerGrant } from './owner.js';

function setup() {
  const bridge = createRunnerBridge();
  const { resolve } = bridge.runners(new HubChannelRegistry());
  const runner = { sessionId: 'x', engine: 'claude', cwd: 'root', accountId: 'account', exited: false } as Parameters<typeof resolve>[0];
  const grant = { sessionId: 'x', accountId: 'account', taskId: 1, revision: 1, workspaceId: 'ws', cwd: 'root',
    role: 'analyst', generation: Symbol(), tree: Symbol(), action: 'resume' } as OwnerGrant;
  const instance = {}, source: RunnerChecks = { registered: r => r === runner, active: (_, obj) => obj === instance,
    existing: () => grant, ordinary: () => false, letter: () => undefined };
  const lookup = () => resolve(runner, 'account', 'root');
  return { bridge, source, lookup, instance, grant, runner };
}

it('未挂接、未登记和缺少普通身份均不可用，普通身份失效不能复活', () => {
  const { bridge, source, lookup } = setup();
  expect(lookup()?.kind).toBe('denied');
  bridge.bind(source);
  expect(() => bridge.bind(source)).toThrow();
  source.existing = () => undefined;
  expect(lookup()?.kind).toBe('denied');
  source.ordinary = () => true;
  const ordinary = lookup();
  if (ordinary?.kind !== 'ordinary') throw Error();
  source.ordinary = () => false;
  expect(ordinary.current()).toBe(false);
  source.ordinary = () => true;
  expect(lookup()?.kind).toBe('denied');
});

it('只接受原实例和递增代次，换树会撤销已缓存授权', () => {
  const { bridge, source, lookup, instance, grant } = setup();
  bridge.bind(source);
  const identity = lookup();
  if (identity?.kind !== 'owner') throw Error();
  const { signal } = new AbortController();
  const first = identity.begin(instance, 1, signal);
  expect(() => identity.begin(instance, 1, signal)).toThrow();
  const second = identity.begin(instance, 2, signal);
  expect(first.current()).toBeUndefined();
  expect(second.current()?.sessionId).toBe('x');
  source.existing = () => ({ ...grant, tree: Symbol() });
  expect(lookup()?.kind).toBe('denied');
  expect(identity.retired.aborted).toBe(true);
  expect(second.current()).toBeUndefined();
});

it.each(['移除登记', '原对象换版'])('%s 被观察后，恢复旧值也不能复活实例', reason => {
  const { bridge, source, lookup, grant } = setup();
  bridge.bind(source);
  const identity = lookup();
  if (identity?.kind !== 'owner') throw Error();
  const registered = source.registered;
  if (reason === '移除登记') source.registered = () => false;
  else Object.assign(grant, { revision: 2 });
  expect(lookup()?.kind).toBe('denied');
  expect(identity.retired.aborted).toBe(true);
  source.registered = registered;
  Object.assign(grant, { revision: 1 });
  expect(lookup()?.kind).toBe('denied');
});

it('冒名实例不能启动，关闭后无权重绑', () => {
  const { bridge, source, lookup } = setup();
  bridge.bind(source);
  const identity = lookup();
  if (identity?.kind !== 'owner') throw Error();
  expect(() => identity.begin({}, 1, new AbortController().signal)).toThrow();
  expect(identity.retired.aborted).toBe(true);
  bridge.close();
  expect(() => bridge.bind(source)).toThrow();
});
