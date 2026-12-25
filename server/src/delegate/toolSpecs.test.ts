import { canonicalCosyeeToolName, filterDisabledToolsForEngine } from '@cosyee/shared';
import { expect, it, vi } from 'vitest';
import { eagerBridgeTool } from '../engine/kit/catalog.js';
import { toolAllowed } from '../engine/resources/tools.js';
import { EngineTools } from '../engine/tools/session.js';
import { claudeSdk, hostedDefinition, hostedName } from '../engine/tools/hosted.js';
import { adaptLegacyAgentCall, createAgentTools } from './toolSpecs.js';
import { agentNames, type AgentAccess, type AgentPorts, type AgentRender } from './toolSpecs.contract.js';

const start = { description: 'Check', message: 'Check fixture' };
const target = { sessionId: 'D', relation: 'delegate' as const, version: 'T1', running: true };
function fixture(render?: AgentRender) {
  const route = { type: 'verify', detail: 'Review files', machine: 'local', engine: 'e', model: 'm', effort: 'high',
    account: 'a', quota: '50%', active: 1, capacity: 3, modes: ['delegate'] as const, skills: ['test'] };
  const access: AgentAccess = { sessionId: 'S', accountId: 'A', projectId: 'P', role: 'main', revision: '1',
    subagent: false, plan: false, enabled: agentNames, local: 'local', cwd: '/app', defaultType: 'verify',
    routes: [route, { ...route, machine: 'remote', engine: 'x', model: 'n', type: 'build', modes: ['independent'] }] };
  const ports = {
    current: () => access, authorize: vi.fn(() => true), start: vi.fn(async () => ({ sessionId: 'D' })),
    target: vi.fn((id: string) => id === 'D' ? { ...target } : undefined),
    append: vi.fn(async () => ({ messageId: 'M' })), cancel: vi.fn<AgentPorts['cancel']>(async () => true),
    read: vi.fn(async (id: string) => id === 'R' ? { resultId: id, terminal: true as const, text: 'partial' } : undefined),
  } satisfies AgentPorts;
  const tools = createAgentTools(access, ports, render);
  const invocation = { toolUseId: 'U', signal: new AbortController().signal };
  const call = (name: string, data: unknown) => tools.callTool(name, data, invocation);
  return { access, tools, ports, call, invocation, route };
}

it('publishes a full stable isolated set, with injectable parameter text and no subagent discovery', () => {
  const { tools, access } = fixture((name, key, text) => key === 'type' ? 'Custom type' : text);
  const defs = tools.definitions();
  expect(defs.map(d => d.name)).toEqual(agentNames);
  expect(defs[1].inputSchema).toMatchObject({ additionalProperties: false, properties: {
    type: { enum: ['build', 'verify'], description: 'Custom type' }, machine: { type: 'string' },
  } });
  access.routes = [...access.routes].reverse().map(r => ({ ...r, account: 'different', machine: 'other',
    model: 'other', engine: 'other', effort: 'other', quota: '0%', active: 3, modes: ['delegate'], skills: [] }));
  expect(tools.definitions()).toEqual(defs);
  const scope = { engine: 'claude' as const, accountId: 'A', sessionId: 'S', cwd: '/app' };
  const engine = new EngineTools({ scope, driver: claudeSdk, current: () => ({ ...scope, policy: {}, subagent: access.subagent }) }, []);
  try {
    engine.replaceDefinitions(defs);
    expect(engine.registrations()).toHaveLength(5);
    access.subagent = true;
    expect(engine.registrations()).toEqual([]);
    expect(tools.definitions()).toEqual([]);
  } finally { engine.close(); }
});

it('filters route combinations by detail and machine, including quota and capacity', async () => {
  const { call } = fixture();
  const reply = await call('AgentList', { query: 'REVIEW', machine: 'local' });
  expect(reply.content[0]).toMatchObject({ text: expect.stringContaining('50%') });
  expect(JSON.stringify(reply)).toContain('capacity');
  expect(JSON.stringify(reply)).not.toContain('remote');
});

it('starts once with role defaults and first-turn skills; remote has no caller cwd', async () => {
  const { call, ports, invocation, route } = fixture();
  expect((await call('AgentStart', { ...start, skills: ['test'] })).isError).toBeFalsy();
  expect(ports.start).toHaveBeenCalledWith({ ...start, route, cwd: '/app', mode: 'delegate', skills: ['test'] }, expect.objectContaining(invocation));
  await call('AgentStart', { ...start, machine: 'remote', type: 'build', mode: 'independent' });
  expect(ports.start).toHaveBeenLastCalledWith(expect.not.objectContaining({ cwd: expect.anything() }), expect.anything());
  expect(ports.start).toHaveBeenCalledTimes(2);
});

it.each([{ run_in_background: false }, { no_auto_skills: true }, { role: 'main' }, { account: 'other' },
  { machine: 'remote' }, { model: 'n' }, { engine: 'x' }, { effort: 'low' }, { cwd: '../x' }, { message: ' ' },
  { skills: ['hidden'] }, { skills: ['test', 'test'] }, { mode: 'independent' }, { type: 'unknown' }])('rejects %j', async extra => {
  const { call, ports } = fixture();
  expect((await call('AgentStart', { ...start, ...extra })).isError).toBe(true);
  expect(ports.start).not.toHaveBeenCalled();
});

it('pins relation and execution for append and cancellation, never claims completion', async () => {
  const { call, ports } = fixture();
  for (const mode of [undefined, 'queue']) {
    await call('AgentAppend', { sessionId: 'D', message: 'more', ...(mode && { mode }) });
    expect(ports.append).toHaveBeenLastCalledWith(target, 'more', mode ?? 'steer', expect.anything());
  }
  expect(JSON.stringify(await call('AgentCancel', { sessionId: 'D' }))).toContain('requested');
  expect(ports.cancel).toHaveBeenCalledWith(target, expect.anything());
  ports.target.mockReturnValue({ ...target, running: false });
  expect((await call('AgentCancel', { sessionId: 'D' })).isError).toBe(true);
  expect((await call('AgentAppend', { sessionId: 'X', message: 'more' })).isError).toBe(true);
  expect(ports.cancel).toHaveBeenCalledTimes(1);
});

it('reads terminal partial pages by resultId only, no status or client page size', async () => {
  const { call, ports } = fixture();
  for (const data of [{ sessionId: 'D' }, { resultId: 'R', limit: 1 }, ...[-1, 0.5, Infinity, '0'].map(offset => ({ resultId: 'R', offset }))]) {
    expect((await call('AgentResult', data)).isError).toBe(true);
  }
  expect(ports.read).not.toHaveBeenCalled();
  expect((await call('AgentResult', { resultId: 'pending' })).isError).toBe(true);
  expect(JSON.stringify(await call('AgentResult', { resultId: 'R', offset: 3 }))).toContain('partial');
  expect(ports.read).toHaveBeenLastCalledWith('R', 3, expect.anything());
});

it.each([{ subagent: true }, { role: 'child' }, { revision: '2' }, { accountId: 'B' }, { projectId: 'Q' },
  { sessionId: 'T' }, { enabled: [] }, { plan: true }])('rechecks live access %j', async change => {
  const { access, call, ports } = fixture();
  Object.assign(access, change);
  expect((await call('AgentStart', start)).isError).toBe(true);
  expect((await call('AgentStart', { ...start, mode: 'independent', machine: 'remote', type: 'build' })).isError).toBe(true);
  expect(ports.start).not.toHaveBeenCalled();
});

it('enumerates only authorized types even when temporarily full or exhausted', () => {
  const { tools, access, route } = fixture();
  access.routes = [
    { ...route, type: 'hidden', disabled: true }, { ...route, type: 'no-mode', modes: [] },
    { ...route, type: 'full', capacity: 0 }, { ...route, type: 'empty', quotaExhausted: true },
    { ...route, type: 'full', disabled: true },
  ];
  expect(tools.definitions().find(d => d.name === 'AgentStart')?.inputSchema)
    .toMatchObject({ properties: { type: { enum: ['empty', 'full'] } } });
});

it('withdraws AgentStart and explicitly denies direct calls when no route is authorized', async () => {
  const { tools, access, route, call, ports } = fixture();
  access.routes = [{ ...route, disabled: true }, { ...route, type: 'other', modes: [] }];
  expect(tools.definitions().map(d => d.name)).toEqual(agentNames.filter(n => n !== 'AgentStart'));
  const denied = await call('AgentStart', { ...start, type: 'other', mode: 'independent' });
  expect(denied.isError).toBe(true);
  expect(denied.content[0]).toMatchObject({ text: expect.stringContaining('AgentStart disabled') });
  expect(ports.start).not.toHaveBeenCalled();
});

it('refreshes route enums and rejects a stale selection, aborted call or invalid append mode', async () => {
  const { access, tools, invocation, call, ports } = fixture();
  access.routes = access.routes.slice(1);
  expect(tools.definitions()[1].inputSchema).toMatchObject({ properties: { type: { enum: ['build'] } } });
  expect((await call('AgentStart', start)).isError).toBe(true);
  expect((await tools.callTool('AgentList', {}, { ...invocation, signal: AbortSignal.abort() })).isError).toBe(true);
  expect((await call('AgentAppend', { sessionId: 'D', message: 'more', mode: 'now' })).isError).toBe(true);
  expect(ports.append).not.toHaveBeenCalled();
  expect(ports.start).not.toHaveBeenCalled();
});

it.each([
  [{ active: 3 }, 'capacity'], [{ capacity: 0 }, 'capacity'], [{ disabled: true }, 'disabled'],
  [{ quota: '0%' }, 'quota'], [{ quotaExhausted: true }, 'quota'],
] as const)('excludes unavailable combinations %j and only falls back when unpinned', async (change, reason) => {
  const { call, access, route, ports } = fixture();
  access.routes = [{ ...route, ...change }, { ...route, account: 'b' }];
  const blocked = await call('AgentStart', { ...start, account: 'a' });
  expect(blocked.isError).toBe(true);
  expect(blocked.content[0]).toMatchObject({ text: expect.stringContaining(reason) });
  expect(ports.start).not.toHaveBeenCalled();
  expect((await call('AgentList', {})).content[0]).toMatchObject({ text: JSON.stringify([access.routes[1]]) });
  expect((await call('AgentStart', start)).isError).toBeFalsy();
  expect(ports.start).toHaveBeenCalledWith(expect.objectContaining({ route: access.routes[1] }), expect.anything());
});

it('returns only business identifiers and a cancellation partial reference', async () => {
  const { ports, call } = fixture();
  const receipt = { sessionId: 'D', taskId: 'T', attemptId: 'A', messageId: 'M' };
  ports.start.mockResolvedValueOnce(receipt);
  expect((await call('AgentStart', start)).content[0]).toMatchObject({ text: JSON.stringify(receipt) });
  ports.cancel.mockResolvedValueOnce({ requested: true, partialResultId: 'R' });
  expect((await call('AgentCancel', { sessionId: 'D' })).content[0]).toMatchObject({ text: JSON.stringify({ sessionId: 'D', requested: true, partialResultId: 'R' }) });
});

it('maps only trusted legacy calls, resolves old IDs and rechecks current access', async () => {
  const { call, ports } = fixture();
  const ids = { session: (id: string) => id === 'old' ? 'D' : undefined, result: () => 'R' };
  const cases = [
    ['delegate_agents', { query: 'review' }, 'AgentList', { query: 'review' }],
    ['delegate', { description: 'Check', prompt: start.message, agent: 'verify', account_id: 'a' }, 'AgentStart', { ...start, type: 'verify', account: 'a' }],
    ['delegate_send', { conversation_id: 'old', message: 'more' }, 'AgentAppend', { sessionId: 'D', message: 'more' }],
    ['delegate_stop', { conversation_id: 'old' }, 'AgentCancel', { sessionId: 'D' }],
    ['delegate_result', { result_id: 'old', offset: 2 }, 'AgentResult', { resultId: 'R', offset: 2 }],
    ['session_send', { session_id: 'D', message: 'more' }, 'AgentAppend', { sessionId: 'D', message: 'more' }],
    ['session_send', { message: 'more' }, 'AgentStart', { description: 'Independent session', message: 'more', mode: 'independent' }],
  ] as const;
  for (const [legacy, data, name, mapped] of cases) {
    expect((await call(legacy, data)).isError).toBe(true);
    expect(adaptLegacyAgentCall(legacy, data, ids)).toEqual({ name, data: mapped });
  }
  expect(adaptLegacyAgentCall('delegate_stop', { conversation_id: 'unknown' }, ids)).toBeUndefined();
  expect(adaptLegacyAgentCall('delegate', { description: 'x', prompt: 'y', run_in_background: false }, ids)).toBeUndefined();
  for (const extra of [{agent:'other'}, {no_auto_skills:true}, {run_in_background:true}, {skills:['x']}]) {
    expect(adaptLegacyAgentCall('delegate',{conversation_id:'C',prompt:'continue',...extra},ids)).toBeUndefined();
  }
  const mapped = adaptLegacyAgentCall('delegate', cases[1][1], ids)!
  ports.authorize.mockReturnValue(false);
  expect((await call(mapped.name, mapped.data)).isError).toBe(true);
  expect(ports.start).not.toHaveBeenCalled();
});

it('keeps legacy first delivery mode outside the public start schema', async () => {
  const { access, call, ports, route } = fixture();
  access.routes = [{ ...route, modes: ['independent'] }];
  const ids = { session: () => undefined, result: () => undefined };
  for (const mode of ['steer', 'queue'] as const) {
    const mapped = adaptLegacyAgentCall('session_send', { message: 'first', mode, machine: 'LOCAL', cwd: '/tmp' }, ids)!;
    expect(mapped.data).not.toHaveProperty('firstMessageMode');
    expect((await call(mapped.name, mapped.data)).isError).toBeFalsy();
    expect(ports.start).toHaveBeenLastCalledWith(expect.objectContaining({ mode: 'independent', firstMessageMode: mode,
      cwd: '/tmp', route: access.routes[0] }), expect.anything());
  }
  expect((await call('AgentStart', { ...start, mode: 'independent', firstMessageMode: 'queue' })).isError).toBe(true);
  expect(ports.start).toHaveBeenCalledTimes(2);
  for (const extra of [{ mode: 'now' }, { session_id: '../D' }, { run_in_background: true }, { no_auto_skills: false }]) {
    expect(adaptLegacyAgentCall('session_send', { message: 'first', ...extra }, ids)).toBeUndefined();
  }
});

it('pins legacy append to the actual machine and ignores cwd only for an existing target', async () => {
  const { call, ports } = fixture();
  const ids = { session: () => undefined, result: () => undefined };
  const remote = { ...target, machine: 'remote' };
  ports.target.mockReturnValue(remote);
  const data = { session_id: 'D', machine: 'Remote', cwd: '/ignored', message: 'more', mode: 'queue' };
  const mapped = adaptLegacyAgentCall('session_send', data, ids)!;
  expect(mapped.data).toEqual({ sessionId: 'D', message: 'more', mode: 'queue' });
  expect((await call(mapped.name, mapped.data)).isError).toBeFalsy();
  expect(ports.target).toHaveBeenCalledWith('D', expect.anything(), 'Remote');
  expect(ports.append).toHaveBeenCalledWith(remote, 'more', 'queue', expect.anything());
  ports.target.mockReturnValue(target);
  expect((await call(mapped.name, mapped.data)).isError).toBe(true);
  expect((await call('AgentAppend', { ...mapped.data, machine: 'remote' })).isError).toBe(true);
  const local = adaptLegacyAgentCall('session_send', { ...data, machine: 'LOCAL', session_id: 'S' }, ids)!;
  ports.target.mockReturnValue({ ...target, sessionId: 'S' });
  expect((await call(local.name, local.data)).isError).toBe(true);
  expect(ports.append).toHaveBeenCalledTimes(1);
});

it('blocks aliases, child calls and revoked turn grants; masks port exceptions', async () => {
  const { tools, invocation, call, ports } = fixture();
  for (const name of ['delegate', 'session_send', 'mcp__cosyee__AgentStart', 'constructor']) {
    expect((await call(name, start)).isError).toBe(true);
  }
  expect((await tools.callTool('AgentStart', start, { ...invocation, subagent: true })).isError).toBe(true);
  ports.authorize.mockReturnValueOnce(false);
  expect((await call('AgentStart', start)).isError).toBe(true);
  expect(ports.start).not.toHaveBeenCalled();
  ports.start.mockRejectedValueOnce(new Error('SECRET'));
  const error = await call('AgentStart', start);
  expect(error.isError).toBe(true);
  expect(JSON.stringify(error)).not.toContain('SECRET');
});

it.each(agentNames)('enforces both spellings of %s without claiming a foreign MCP', name => {
  const canonical = 'mcp__cosyee__' + name;
  const foreign = 'mcp__external__' + name;
  expect(canonicalCosyeeToolName(name)).toBe(canonical);
  expect(hostedName(foreign)).toBeUndefined();
  expect(toolAllowed({ disable: [name] }, foreign)).toBe(true);
  for (const engine of ['pi', 'codex']) {
    expect(filterDisabledToolsForEngine([name, canonical], engine)).toEqual([canonical]);
    expect(toolAllowed({ disable: [canonical] }, name)).toBe(false);
    expect(toolAllowed({ disable: [name] }, canonical)).toBe(false);
  }
  expect(eagerBridgeTool(name)).toBe(true);
  expect(hostedDefinition({ name: canonical, category: 'agent', description: 'agent', inputSchema: { type: 'object' } })).toMatchObject({
    name, mainOnly: true, permission: ['AgentList', 'AgentResult'].includes(name) ? 'read' : 'write',
  });
});
