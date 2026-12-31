import { expect, it } from 'vitest';
import { createMainCallProof, type MainCallTurn } from './mainCallProof.js';

const block = { type: 'tool_use', id: 'use', name: 'mcp__cosyee__hub_baseline' };
const stream = { type: 'stream_event', parent_tool_use_id: null,
  event: { type: 'content_block_start', content_block: block } };
const assistant = { type: 'assistant', parent_tool_use_id: null, message: { content: [{ type: 'text' }, block] } };
const req = { server_name: 'cosyee', tool_use_id: 'use',
  message: { method: 'tools/call', id: 1, params: { name: 'hub_baseline' } } };
function setup() {
  const turn = { sessionId: 'session', accountId: 'account', turnId: 'turn', generation: Symbol(), turnGeneration: Symbol() };
  let live: MainCallTurn | undefined = turn;
  const table = createMainCallProof(() => live);
  return { ...table, turn, change(next?: MainCallTurn) { live = next; } };
}

it('流式开块或完整助手消息可独立作证；重复一致，实例按请求隔离，取消只撤本次', () => {
  for (const msg of [stream, assistant]) {
    const { observe, bind, turn } = setup();
    observe(msg);
    const controller = new AbortController();
    const read = bind(req, controller.signal)!;
    const proof = read()!;
    expect(proof).toMatchObject({ ...turn, source: 'main', name: 'hub_baseline', toolUseId: 'use' });
    expect(Object.isFrozen(proof)).toBe(true);
    observe(stream);
    observe(assistant);
    expect(read()).toBe(proof);
    expect(bind(req, controller.signal)).toBeUndefined();
    const retry = bind(req, new AbortController().signal)!;
    expect(retry()!.instance).not.toBe(proof.instance);
    controller.abort();
    expect(read()).toBeUndefined();
    expect(retry()).toBeDefined();
  }
});

it('先到的 MCP 不等待补证，也不能用原实例重查；拒绝错误服务、方法、名称和编号', () => {
  const { observe, bind } = setup();
  const { signal } = new AbortController();
  expect(bind({ ...req, subagent: false }, signal)).toBeUndefined();
  observe(stream);
  expect(bind(req, signal)).toBeUndefined();
  for (const patch of [{ server_name: 'external' }, { tool_use_id: 'other' }, { tool_use_id: undefined },
    { message: { ...req.message, method: 'tools/list' } }, { message: { ...req.message, params: { name: 'hub_ask' } } }]) {
    expect(bind({ ...req, ...patch }, new AbortController().signal)).toBeUndefined();
  }
});

it('两种消息均要求显式主来源；子调用、缺父字段及同号异名冲突不可洗白', () => {
  for (const msg of [stream, assistant]) {
    const { parent_tool_use_id, ...missing } = msg;
    expect(parent_tool_use_id).toBeNull();
    for (const conflict of [missing, { ...msg, parent_tool_use_id: '' }, { ...msg, parent_tool_use_id: 'parent' },
      { ...assistant, message: { content: [{ ...block, name: 'mcp__cosyee__hub_ask' }] } }]) {
      const { observe, bind } = setup();
      observe(msg);
      const read = bind(req, new AbortController().signal)!;
      observe(conflict);
      observe(msg);
      expect(read()).toBeUndefined();
      expect(bind(req, new AbortController().signal)).toBeUndefined();
    }
  }
});

it('拒绝非工具块、缺号、缺名、外部同名、非开块事件和子调用先到', () => {
  for (const patch of [{ type: 'text' }, { id: undefined }, { name: undefined }, { name: 'hub_baseline' },
    { name: 'mcp__other__hub_baseline' }]) {
    const { observe, bind } = setup();
    observe({ ...assistant, message: { content: [{ ...block, ...patch }] } });
    observe({ ...stream, event: { ...stream.event, type: 'content_block_delta' } });
    expect(bind(req, new AbortController().signal)).toBeUndefined();
  }
  const { observe, bind } = setup();
  observe({ ...stream, parent_tool_use_id: 'child' });
  observe(assistant);
  expect(bind(req, new AbortController().signal)).toBeUndefined();
});

it('撤权、换实例、换轮、关表后旧读取器失效，重开不继承', () => {
  for (const patch of [undefined, { generation: Symbol() }, { turnGeneration: Symbol() }, { sessionId: 'other' },
    { turnId: 'other' }, { accountId: 'other' }]) {
    const { observe, bind, turn, change } = setup();
    observe(stream);
    const read = bind(req, new AbortController().signal)!;
    change(patch && { ...turn, ...patch });
    expect(read()).toBeUndefined();
    change(turn);
    observe(assistant);
    expect(read()).toBeUndefined();
    expect(bind(req, new AbortController().signal)).toBeUndefined();
  }
  const table = setup();
  table.observe(stream);
  const read = table.bind(req, new AbortController().signal)!;
  table.close();
  expect(read()).toBeUndefined();
  expect(setup().bind(req, new AbortController().signal)).toBeUndefined();
});

it('超限整轮关闭，不通过淘汰早期冲突重新登记', () => {
  const { observe, bind } = setup();
  observe(stream);
  const read = bind(req, new AbortController().signal)!;
  observe({ ...assistant, message: { content: Array.from({ length: 1024 }, (_, i) => ({ ...block, id: String(i) })) } });
  expect(read()).toBeUndefined();
  observe(stream);
  expect(bind(req, new AbortController().signal)).toBeUndefined();
});

it('主回合证明只接纳五个代理工具名且随回合关闭', () => {
  for (const name of ['AgentList', 'AgentStart', 'AgentAppend', 'AgentCancel', 'AgentResult', 'CapabilitySearch', 'AgentUnknown']) {
    const { observe, bind, change } = setup();
    observe({ ...assistant, message: { content: [{ ...block, name: 'mcp__cosyee__' + name }] } });
    const read = bind({ ...req, message: { ...req.message, params: { name } } }, new AbortController().signal);
    if (name === 'CapabilitySearch' || name === 'AgentUnknown') expect(read).toBeUndefined();
    else expect(read?.()?.name).toBe(name);
    change();
    expect(read?.()).toBeUndefined();
  }
});
