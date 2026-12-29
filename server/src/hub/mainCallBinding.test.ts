import { expect, it, vi } from 'vitest';
import { createMainCallBinding, type MainCallBindingDeps } from './mainCallBinding.js';
import type { Letter } from './contract.js';

function setup(revision = 3) {
  const original: MainCallBindingDeps['original'] = { kind: 'owner', authorizedMain: true, generation: Symbol(),
    sessionId: 'session', accountId: 'account', taskId: 4, revision, workspaceId: 'local', role: 'analyst' };
  const event = { startedBy: 'message' as const, turnId: 'turn', startedAt: 1, messageIds: ['second'] };
  const letter: Letter = { id: 'second', taskId: 4, revision: 3, sessionId: 'session', to: 'analyst', text: '补充', state: 'accepted' };
  const deps: MainCallBindingDeps = { original, current: () => ({ ...original, start: event }),
    letterById: id => id === letter.id ? letter : undefined };
  const binding = createMainCallBinding(deps);
  return { binding, deps, event, letter, original };
}
function call(id = 'use') {
  const ref = { sessionId: 'session', accountId: 'account', turnId: 'turn', toolUseId: id, name: 'hub_baseline' };
  const msg = { type: 'assistant', parent_tool_use_id: null,
    message: { content: [{ type: 'tool_use', id, name: 'mcp__cosyee__hub_baseline' }] } };
  const req = { server_name: 'cosyee', tool_use_id: id, subagent: false,
    message: { method: 'tools/call', id: 1, params: { name: ref.name } } };
  return { ref, msg, req, signal: new AbortController().signal };
}

it('从真实开轮点查非首信；并发作用域不串号，完成后无登记', async () => {
  const { binding, event } = setup();
  const turn = binding.start(event)!;
  const calls = [call('one'), call('two')];
  for (const c of calls) turn.observe(c.msg);
  await Promise.all(calls.map(async (c, index) => {
    const entry = await turn.run(c.req, c.signal, async () => {
      await Promise.resolve();
      expect(binding.registration(calls[1 - index].ref)).toBeUndefined();
      return binding.registration(c.ref);
    });
    expect(entry).toMatchObject({ letterId: 'second', toolUseId: c.ref.toolUseId });
    expect(binding.registration(c.ref)).toBeUndefined();
  }));
});

it('缺失、空、多信、非消息开轮及伪造副本均拒绝，不取首信', () => {
  for (const patch of [{ messageIds: undefined }, { messageIds: [] }, { messageIds: ['second', 'first'] },
    { messageIds: ['first'] }, { startedBy: 'engine' }]) {
    const { binding, event } = setup();
    Object.assign(event, patch);
    expect(binding.start(event)).toBeUndefined();
  }
  const { binding, event } = setup();
  expect(binding.start({ ...event })).toBeUndefined();
  expect(binding.start(event)).toBeDefined();
  expect(binding.start(event)).toBeUndefined();
});

it('v2 新实例按单信开轮，登记保留 v1 原信编号与 v2 调用版本', async () => {
  const { binding, event, letter } = setup(2);
  letter.revision = 1;
  const turn = binding.start(event)!;
  const { ref, msg, req, signal } = call();
  turn.observe(msg);
  const ran = await turn.run(req, signal, () => {
    expect(binding.registration(ref)).toMatchObject({ letterId: letter.id, revision: 2 });
    letter.state = 'handled';
    expect(binding.registration(ref)).toBeUndefined();
    return true;
  });
  expect(ran).toBe(true);
  binding.close();
});

it('信号、任务、版本、收件人或实时受理状态不符均拒绝', () => {
  for (const patch of [{ id: 'first' }, { taskId: 2 }, { revision: 4 }, { revision: 0 }, { revision: 1.5 },
    { sessionId: 'another' }, { to: 'architect' },
    { state: 'pending' }, { state: 'unknown' }, { state: 'handled' }, { state: 'cancelled' }]) {
    const { binding, deps, event, letter } = setup();
    deps.letterById = () => Object.assign(letter, patch);
    expect(binding.start(event)).toBeUndefined();
  }
});

it('MCP 先到、仅 subagent=false 或子调用不执行；业务抛错也释放', async () => {
  const { binding, event } = setup();
  const turn = binding.start(event)!;
  const { req, msg, signal } = call();
  const invoke = vi.fn();
  await turn.run(req, signal, invoke);
  turn.observe(msg);
  await turn.run(req, signal, invoke);
  await expect(turn.run(req, call().signal, () => { throw new Error('failed'); })).rejects.toThrow('failed');
  turn.observe({ ...msg, parent_tool_use_id: 'parent' });
  await turn.run(req, call().signal, invoke);
  expect(invoke).not.toHaveBeenCalled();
});

it('执行中撤权、换代、原信变化、关表后，不能再查到旧登记', async () => {
  for (const revoke of ['owner', 'generation', 'letter', 'ids', 'close']) {
    const { binding, event, deps, letter, original } = setup();
    const turn = binding.start(event)!;
    const { ref, msg, req, signal } = call();
    turn.observe(msg);
    const ran = await turn.run(req, signal, () => {
      expect(binding.registration(ref)).toBeDefined();
      if (revoke === 'owner') deps.current = () => undefined;
      if (revoke === 'generation') deps.current = () => ({ ...original, generation: Symbol(), start: event });
      if (revoke === 'letter') letter.state = 'handled';
      if (revoke === 'ids') event.messageIds.push('other');
      if (revoke === 'close') binding.close();
      expect(binding.registration(ref)).toBeUndefined();
      return true;
    });
    expect(ran).toBe(true);
  }
});

it('换轮后同号不继承正证，迟到关闭不影响新轮；实例关闭不可重开', async () => {
  const { binding, event, original, deps } = setup();
  const first = binding.start(event)!;
  const { req, msg, ref } = call();
  first.observe(msg);
  const next = { ...event, turnId: 'next' };
  deps.current = () => ({ ...original, start: next });
  const second = binding.start(next)!;
  first.close();
  const invoke = vi.fn();
  await first.run(req, call().signal, invoke);
  await second.run(req, call().signal, invoke);
  expect(invoke).not.toHaveBeenCalled();
  second.observe(msg);
  expect(await second.run(req, call().signal, () => binding.registration({ ...ref, turnId: 'next' }))).toBeDefined();
  binding.close();
  const last = { ...event, turnId: 'last' };
  deps.current = () => ({ ...original, start: last });
  expect(binding.start(last)).toBeUndefined();
});
