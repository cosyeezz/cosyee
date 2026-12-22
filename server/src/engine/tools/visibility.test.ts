import { expect, it, vi } from 'vitest';
import type { Json } from '../../transcript.js';

const direct = 'mcp__cosyee__record_decision', deferred = 'mcp__cosyee__vault_get';
const specs = [direct, deferred].map((name, index) => ({
  name, exposure: index ? 'deferred' : 'direct', managed: true, description: 'private definition ' + index,
  inputSchema: { type: 'object', properties: { tokenPlaceholder: { type: 'string' } } },
}));

async function driver(search = true) {
  const { nativeVisibility } = await import(new URL('../pi/ext/cosyee-pi.mjs', import.meta.url).href);
  const tools = new Map<string, Json>(['read', 'ls', ...(search ? ['tool_search'] : [])].map(name => [name, { name }]));
  let active = ['read', 'ls', deferred];
  const register = vi.fn((tool: Json) => { tools.set(tool.name, tool); });
  const pi = {
    registerTool: register, getAllTools: () => [...tools.values()], getActiveTools: () => [...active],
    setActiveTools(list: string[]) { active = list.filter(n => tools.has(n)); },
  };
  const state = nativeVisibility(pi, () => ['read', 'ls', direct, deferred], register);
  return { state, pi, register, tools };
}

it('does not activate deferred tools carried by an old active set, and does not silently promote them', async () => {
  const { state, pi, tools } = await driver();
  expect(state.install(specs, ['read']).activeTools).toEqual(expect.arrayContaining([direct, 'tool_search']));
  expect(pi.getActiveTools()).not.toContain(deferred);
  expect(tools.get(deferred)?.exposure).toBe('deferred');
  const other = await driver(false);
  expect(other.state.capabilities.search).toBe(false);
  expect(() => other.state.install(specs, [])).toThrow('Deferred');
  expect(other.register).not.toHaveBeenCalled();
});

it('replaces withdrawn definitions with inaccessible placeholders, restores only original modes and ignores older revisions', async () => {
  const { state, pi, tools } = await driver();
  state.install(specs, []);
  pi.setActiveTools([...pi.getActiveTools(), deferred]);
  state.apply({ revision: 1, disabled: [direct, deferred, 'ls'] });
  for (const name of [direct, deferred]) {
    const tool = tools.get(name)!;
    expect(tool).toMatchObject({ exposure: 'hidden', defaultActive: false });
    expect(JSON.stringify(tool)).not.toMatch(/private definition|tokenPlaceholder/);
    await expect(tool.execute()).rejects.toThrow('disabled');
  }
  expect(pi.getActiveTools()).toEqual(['read', 'tool_search']);
  state.apply({ revision: 3, disabled: [] });
  state.apply({ revision: 2, disabled: [direct] });
  expect(state.receipt().revision).toBe(3);
  expect(pi.getActiveTools()).toEqual(expect.arrayContaining(['read', 'ls', direct, 'tool_search']));
  expect(pi.getActiveTools()).not.toContain(deferred);
  expect(tools.get(direct)?.exposure).toBe('direct');
  expect(tools.get(deferred)?.exposure).toBe('deferred');
});

it('rejects an extension collision before installing any host definition', async () => {
  const { state, register } = await driver();
  expect(() => state.install([...specs, { ...specs[0], name: 'read' }], [])).toThrow('Duplicate');
  expect(register).not.toHaveBeenCalled();
});

it('never accepts a withdrawal receipt while an active tool is still exposed', async () => {
  const { state, pi } = await driver();
  state.install(specs, []);
  vi.spyOn(pi, 'getActiveTools').mockReturnValue([direct]);
  expect(() => state.apply({ revision: 1, disabled: [direct] })).toThrow('still exposes');
});

it('leaves a failed change unacknowledged and repairs partially replaced definitions on the next policy', async () => {
  const { state, register, pi, tools } = await driver();
  state.install(specs, []);
  state.apply({ revision: 1, disabled: [] });
  register.mockImplementationOnce(tool => { tools.set(tool.name, tool); })
    .mockImplementationOnce(() => { throw new Error('partial write'); });
  expect(() => state.apply({ revision: 2, disabled: [direct, deferred, 'ls'] })).toThrow('partial write');
  expect(state.receipt().revision).toBe(1);
  expect(tools.get(direct)?.exposure).toBe('hidden');
  state.apply({ revision: 3, disabled: [] });
  expect(tools.get(direct)?.exposure).toBe('direct');
  expect(tools.get(deferred)?.exposure).toBe('deferred');
  expect(pi.getActiveTools()).toEqual(expect.arrayContaining([direct, 'ls']));
  expect(pi.getActiveTools()).not.toContain(deferred);
});

it('does not promote a restored low-frequency definition or advance a failed revision', async () => {
  const { state, pi } = await driver();
  state.install(specs, []);
  state.apply({ revision: 1, disabled: [deferred] });
  const spy = vi.spyOn(pi, 'getActiveTools').mockReturnValue([deferred]);
  expect(() => state.apply({ revision: 2, disabled: [] })).toThrow();
  expect(state.receipt().revision).toBe(1);
  spy.mockRestore();
  state.apply({ revision: 2, disabled: [] });
  expect(pi.getActiveTools()).not.toContain(deferred);
  expect(state.receipt().revision).toBe(2);
  expect(() => state.apply({ revision: 3, disabled: [null] })).toThrow('Invalid');
  expect(state.receipt().revision).toBe(2);
});

async function connect(offer: Json, ready?: Json) {
  const { default: extension } = await import(new URL('../pi/ext/cosyee-pi.mjs', import.meta.url).href);
  const { pi, tools } = await driver();
  const hooks = new Map<string, () => Promise<void>>();
  const requests: Json[] = [];
  class Link {
    readyState = 1;
    onopen!: () => void;
    onmessage!: (event: { data: string }) => void;
    constructor() { queueMicrotask(() => this.onopen()); }
    send(raw: string) {
      const req = JSON.parse(raw);
      requests.push(req);
      const result = req.method === 'tools/list' ? offer : req.method === 'ready' ? ready : {};
      queueMicrotask(() => this.onmessage({ data: JSON.stringify({ id: req.id, result }) }));
    }
    close() {}
  }
  vi.stubGlobal('WebSocket', Link);
  try {
    extension({ ...pi, on: (name: string, handler: () => Promise<void>) => hooks.set(name, handler) });
    await hooks.get('session_start')!();
    return { requests, tools, pi };
  } finally {
    hooks.get('session_shutdown')?.();
    vi.unstubAllGlobals();
  }
}

it('keeps unversioned host startup compatible without reporting a policy receipt', async () => {
  const { requests, tools } = await connect({ tools: [{ ...specs[0], managed: undefined }] });
  expect(requests.map(r => r.method)).toEqual(['tools/list', 'ready']);
  expect(tools.has(direct)).toBe(true);
});

it('never accepts an unversioned ready for managed tools or an explicit policy offer', async () => {
  await expect(connect({ tools: specs })).rejects.toThrow('Invalid tool policy');
  await expect(connect({ tools: [], policyVersion: 1 })).rejects.toThrow('Invalid tool policy');
  await expect(connect({ tools: [], policyVersion: 2 })).rejects.toThrow('Unsupported');
});

it('reports the revision and actually active names after the initial withdrawal', async () => {
  const { requests, pi } = await connect({ tools: specs, policyVersion: 1 }, { revision: 9, disabled: [direct] });
  expect(requests.map(r => r.method)).toEqual(['tools/list', 'ready', 'activeTools']);
  expect(requests[2].params).toEqual({ revision: 9, names: pi.getActiveTools() });
  expect(pi.getActiveTools()).not.toContain(direct);
  expect(pi.getActiveTools()).not.toContain(deferred);
});
