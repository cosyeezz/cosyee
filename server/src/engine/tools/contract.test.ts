import { describe, expect, it, vi } from 'vitest';
import type { EngineToolActivity, ToolDriverCapabilities } from '@cosyee/shared';
import { EngineTools, definitionId, type ToolAccess, type ToolDefinition } from './session.js';

const pi: ToolDriverCapabilities = {
  registration: 'native', discovery: 'native', update: 'active-set', visibility: 'reported', callId: 'required',
};
const cli: ToolDriverCapabilities = {
  registration: 'sdk-mcp', discovery: 'driver', update: 'next-start', visibility: 'unknown', callId: 'optional',
};
const catalog = (): ToolDefinition[] => [
  { source: 'cosyee', name: 'record_decision', category: 'other', mode: 'resident', permission: 'control', mainOnly: true,
    description: 'Record a decision', inputSchema: { type: 'object' } },
  { source: 'cosyee', name: 'vault_get', category: 'read', mode: 'deferred', permission: 'read',
    description: 'Definition only on demand', inputSchema: { type: 'object', properties: { key: { type: 'string' } } } },
  { source: 'mcp', server: 'docs', name: 'lookup', category: 'read', mode: 'deferred', permission: 'read',
    description: 'Reference service', inputSchema: { type: 'object' } },
  { source: 'mcp', server: 'tasks', name: 'lookup', category: 'other', mode: 'deferred', permission: 'write',
    description: 'Submit a reference request', inputSchema: { type: 'object' } },
  { source: 'builtin', name: 'write', category: 'edit', mode: 'resident', permission: 'write',
    description: 'Write a file', inputSchema: { type: 'object' } },
  { source: 'cosyee', name: 'ExitPlanMode', category: 'plan', mode: 'resident', permission: 'control',
    description: 'Submit a plan', inputSchema: { type: 'object' } },
  { source: 'cosyee', name: 'never', category: 'other', mode: 'disabled', permission: 'read',
    description: 'Hidden secret marker', inputSchema: { type: 'object' } },
];
const record = 'mcp__cosyee__record_decision', vault = 'mcp__cosyee__vault_get';
const docs = 'mcp__docs__lookup', tasks = 'mcp__tasks__lookup';
const ok = async () => ({ isError: false });
function fixture(defs = catalog(), engine: ToolAccess['engine'] = 'pi') {
  const access: ToolAccess = { sessionId: 'session-one', accountId: 'owner', engine, cwd: 'work', policy: {} };
  const log: EngineToolActivity[] = [];
  const tools = new EngineTools({ scope: access, current: () => access, activity: e => log.push(e) }, defs);
  return { tools, access, log };
}

describe('catalog and discovery', () => {
  it('publishes complete revisions, cancels removed calls and keeps unrelated in-flight identities', async () => {
    const { tools, log } = fixture();
    let finish!: () => void;
    const wait = new Promise<void>(resolve => { finish = resolve; });
    const calls = new Map<string, AbortSignal>();
    const start = (id: string) => tools.invoke({ id, toolUseId: id }, async signal => {
      calls.set(id, signal);
      await wait;
      return ok();
    });
    const a = start(vault), b = start(record);
    const next = catalog().filter(d => definitionId(d) !== vault);
    expect(() => tools.replaceDefinitions([...next, next[0]])).toThrow();
    expect(tools.definition(vault)).toBeDefined();
    expect(calls.get(vault)?.aborted).toBe(false);
    tools.replaceDefinitions(next);
    expect(tools.definition(vault)).toBeUndefined();
    expect(calls.get(vault)?.aborted).toBe(true);
    expect(calls.get(record)?.aborted).toBe(false);
    tools.replaceDefinitions(catalog());
    await expect(start(record)).rejects.toMatchObject({ code: 'CONFLICT' });
    finish();
    await expect(a).rejects.toMatchObject({ code: 'UNSUPPORTED' });
    await expect(b).resolves.toMatchObject({ isError: false });
    expect(log.map(e => e.phase)).toEqual(['running', 'running', 'denied', 'success']);
    tools.close();
    expect(() => tools.replaceDefinitions(next)).toThrow();
  });

  it('keeps the service namespace and never picks the first raw name', async () => {
    const { tools } = fixture();
    expect(tools.search('lookup').map(x => x.id)).toEqual([docs, tasks]);
    expect(tools.definition('lookup')).toBeUndefined();
    expect(tools.definition('record_decision')).toBeUndefined();
    const execute = vi.fn(ok);
    await expect(tools.invoke({ id: 'lookup' }, execute)).rejects.toMatchObject({ code: 'UNSUPPORTED' });
    expect(execute).not.toHaveBeenCalled();
  });

  it('rejects duplicate definitions, ambiguous prefixes and impersonation', () => {
    const defs = catalog();
    expect(() => fixture([...defs, defs[0]])).toThrow();
    for (const server of ['cosyee', 'COSYEE', 'cosyee_', 'a__b', 'a_', '', 'a/b']) {
      expect(() => definitionId({ source: 'mcp', server, name: 'record_decision' })).toThrow();
    }
    for (const name of ['mcp__cosyee__vault_get', 'mcp_cosyee_x', 'cosyee__x', 'a\nb', '--tool']) {
      expect(() => definitionId({ source: 'cosyee', name })).toThrow();
    }
    expect(() => definitionId({ source: 'builtin', name: 'vault_get' })).toThrow();
    expect(() => fixture([...defs, { ...defs[5], source: 'builtin' }])).toThrow();
  });

  it('does not publish schema, description or disabled names in search', async () => {
    const { tools } = fixture();
    expect(tools.search('')).toEqual([]);
    expect(tools.search('marker')).toEqual([]);
    expect(tools.search('only on demand')).toEqual([{ id: vault, name: 'vault_get' }]);
    expect(tools.search('lookup', 1)).toHaveLength(1);
    expect(tools.search('lookup', -1)).toHaveLength(0);
    expect(tools.search('decision', 5, true)).toEqual([]);
    expect(tools.definition(record, true)).toBeUndefined();
    expect(tools.definition('mcp__cosyee__never')).toBeUndefined();
    expect(tools.registrations(pi).some(t => t.id.endsWith('never'))).toBe(false);
    expect(JSON.stringify(tools.status())).not.toContain('marker');
  });

  it('copies definitions on input and on explicit materialization', () => {
    const defs = catalog(), { tools } = fixture(defs);
    defs[1].inputSchema.type = 'changed';
    const schema = tools.definition(vault)!.inputSchema;
    expect(schema.type).toBe('object');
    schema.properties = null;
    expect(tools.definition(vault)!.inputSchema.properties).toEqual({ key: { type: 'string' } });
  });

  it('separates intended exposure from the driver receipt and stale visibility', () => {
    const { tools, access } = fixture();
    expect(tools.registrations(pi)).toContainEqual({ id: vault, exposure: 'deferred' });
    expect(tools.registrations({ ...pi, discovery: 'none' })).toContainEqual({ id: vault, exposure: 'withheld' });
    expect(fixture(catalog(), 'claude').tools.registrations(cli)).toContainEqual({ id: vault, exposure: 'driver' });
    expect(tools.status().find(t => t.id === vault)).toMatchObject({ enabled: true, mode: 'deferred', visible: null, registered: null });
    const receipt = { registered: new Set([vault, record]), visible: new Set([record]) };
    expect(tools.status(receipt).find(t => t.id === vault)).toMatchObject({ visible: false, registered: true });
    access.policy.disable = ['record_decision'];
    expect(tools.status(receipt).find(t => t.id === record)).toMatchObject({ enabled: false, mode: 'disabled', visible: true, registered: true });
  });

  it('bounds discovery even with a larger caller supplied limit', () => {
    const base = catalog()[2];
    const { tools } = fixture(Array.from({ length: 47 }, (_, i) => ({ ...base, name: 'lookup_' + i })));
    expect(tools.search('lookup', 1000)).toHaveLength(20);
    expect(tools.search('lookup', Number.NaN)).toEqual([]);
  });
});

describe('live permissions', () => {
  it.each(['pi', 'claude'] as const)('revokes both a cached hit and a direct call on %s', async engine => {
    const { tools, access, log } = fixture(catalog(), engine);
    const hit = tools.search('vault_get')[0], execute = vi.fn(ok);
    expect(tools.definition(hit.id)).toBeDefined();
    access.policy.disable = ['cosyee:vault_get'];
    expect(tools.search('vault_get')).toEqual([]);
    expect(tools.definition(hit.id)).toBeUndefined();
    await expect(tools.invoke(hit, execute)).rejects.toMatchObject({ code: 'UNSUPPORTED' });
    expect(log).toEqual([{ callId: expect.any(String), phase: 'denied', started: false }]);
    expect(execute).not.toHaveBeenCalled();
    access.policy.disable = [];
    await tools.invoke(hit, execute);
    expect(execute).toHaveBeenCalledOnce();
  });

  it('respects only and unattended before locks and categories', () => {
    const { tools, access } = fixture();
    access.policy = { disable: ['write', 'ExitPlanMode'], disableCategories: ['read'] };
    expect(tools.definition('write')).toBeDefined();
    expect(tools.definition(vault)).toBeUndefined();
    expect(tools.definition('ExitPlanMode')).toBeDefined();
    access.policy.unattended = true;
    expect(tools.definition('ExitPlanMode')).toBeUndefined();
    access.policy = { only: ['vault_get'] };
    expect(tools.registrations(pi).map(t => t.id)).toEqual([vault]);
    access.policy.only = [];
    expect(tools.registrations(pi)).toEqual([]);
  });

  it('reports plan as the reason only when leaving plan mode would restore access', () => {
    const { tools, access } = fixture();
    const write = () => tools.status().find(t => t.id === tasks);
    access.permissionMode = 'plan';
    expect(write()?.blockedByPlan).toBe(true);
    for (const policy of [{ disable: [tasks] }, { only: [vault] }]) {
      access.policy = policy;
      expect(write()?.enabled).toBe(false);
      expect(write()?.blockedByPlan).toBeUndefined();
    }
    access.policy = {};
    access.removedServers = ['tasks'];
    expect(write()?.blockedByPlan).toBeUndefined();
    access.removedServers = [];
    expect(write()?.blockedByPlan).toBe(true);
    access.permissionMode = 'auto';
    expect(write()?.enabled).toBe(true);
  });

  it('enforces plan mode, main-only and removed servers before execution', async () => {
    const { tools, access } = fixture(), work = vi.fn(ok);
    access.permissionMode = 'plan';
    access.removedServers = ['docs'];
    for (const id of [tasks, 'write', docs]) {
      expect(tools.definition(id)).toBeUndefined();
      await expect(tools.invoke({ id }, work)).rejects.toMatchObject({ code: 'UNSUPPORTED' });
    }
    await expect(tools.invoke({ id: record, subagent: true }, work)).rejects.toMatchObject({ code: 'UNSUPPORTED' });
    expect(tools.search('lookup')).toEqual([]);
    expect(work).not.toHaveBeenCalled();
    await tools.invoke({ id: vault }, work);
    expect(work).toHaveBeenCalledOnce();
  });

  it.each(['accountId', 'cwd', 'sessionId', 'engine'] as const)('rejects stale ownership for %s', async field => {
    const { tools, access } = fixture();
    Object.assign(access, { [field]: 'changed' });
    expect(() => tools.status()).toThrow();
    expect(() => tools.search('vault')).toThrow();
    expect(() => tools.definition(record)).toThrow();
    await expect(tools.invoke({ id: record }, ok)).rejects.toMatchObject({ code: 'SESSION_CLOSED' });
  });

  it('rechecks just before the side effect and never exposes arguments in activity', async () => {
    const { access } = fixture(), execute = vi.fn(ok);
    const tools = new EngineTools({ scope: access, current: () => access, activity: e => {
      if (e.phase === 'running') access.policy.disable = ['vault_get'];
    } }, catalog());
    await expect(tools.invoke({ id: vault }, execute)).rejects.toMatchObject({ code: 'UNSUPPORTED' });
    expect(execute).not.toHaveBeenCalled();
  });
});

describe('invocation identity and lifetime', () => {
  it('correlates one running event with one terminal and preserves the native id', async () => {
    const { tools, log } = fixture();
    await tools.invoke({ id: docs, toolUseId: 'call-7' }, async () => {
      expect(tools.running()).toEqual([expect.objectContaining({ toolId: docs, callId: 'call-7', name: 'lookup' })]);
      return { isError: true, privateContent: 'secret' };
    });
    expect(log.map(e => e.phase)).toEqual(['running', 'error']);
    expect(log.every(e => e.callId === 'call-7' && e.toolUseId === 'call-7' && e.toolId === docs)).toBe(true);
    expect(JSON.stringify(log)).not.toContain('secret');
    expect(tools.running()).toEqual([]);
  });

  it('keeps failures single-shot even when the observer throws', async () => {
    const { access } = fixture();
    const tools = new EngineTools({ scope: access, current: () => access, activity: () => { throw Error('offline'); } }, catalog());
    const work = vi.fn(async () => { throw Error('failed'); });
    await expect(tools.invoke({ id: docs }, work)).rejects.toThrow('failed');
    expect(work).toHaveBeenCalledOnce();
    expect(tools.running()).toEqual([]);
  });

  it('refuses duplicate active ids and cancels only the addressed call', async () => {
    const { tools, log } = fixture(), stop = new AbortController();
    const running = tools.invoke({ id: docs, toolUseId: 'one', signal: stop.signal }, signal =>
      new Promise<{ isError: boolean }>(resolve => signal.addEventListener('abort', () => resolve({ isError: false }))));
    await expect(tools.invoke({ id: vault, toolUseId: 'one' }, ok)).rejects.toMatchObject({ code: 'CONFLICT' });
    await tools.invoke({ id: docs, toolUseId: 'two' }, ok);
    stop.abort();
    await expect(running).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(log.map(e => [e.callId, e.phase])).toEqual([['one', 'running'], ['two', 'running'], ['two', 'success'], ['one', 'cancelled']]);
  });

  it('prevents cross-session cancellation and blocks stale generations', async () => {
    const a = fixture(), b = fixture(), work = vi.fn(ok);
    const pending = a.tools.invoke({ id: docs }, signal =>
      new Promise<{ isError: boolean }>(resolve => signal.addEventListener('abort', () => resolve({ isError: false }))));
    a.tools.close();
    await expect(pending).rejects.toMatchObject({ code: 'CANCELLED' });
    await expect(a.tools.invoke({ id: docs }, work)).rejects.toMatchObject({ code: 'SESSION_CLOSED' });
    await expect(b.tools.invoke({ id: docs, signal: AbortSignal.abort() }, work)).rejects.toMatchObject({ code: 'CANCELLED' });
    await b.tools.invoke({ id: docs }, work);
    expect(work).toHaveBeenCalledOnce();
    expect(b.log.map(e => e.phase)).toEqual(['cancelled', 'running', 'success']);
    expect(b.log.map(e => e.started)).toEqual([false, true, true]);
  });
});

describe('permission changes during a call', () => {
  it('withholds a late result after revocation even when the handler ignored abort', async () => {
    const { tools, access, log } = fixture();
    let executions = 0;
    const pending = tools.invoke({ id: docs }, async () => {
      executions++;
      access.policy.disable = [docs];
      return { isError: false, data: 'not for delivery' };
    });
    await expect(pending).rejects.toMatchObject({ code: 'UNSUPPORTED', error: { retryable: false } });
    expect(executions).toBe(1);
    expect(log.map(e => e.phase)).toEqual(['running', 'denied']);
    expect(log.every(e => e.server === 'docs')).toBe(true);
    expect(tools.search('lookup')).toEqual([{ id: tasks, name: 'lookup', server: 'tasks' }]);
    expect(JSON.stringify(log)).not.toContain('not for delivery');
  });

  it('sends abort only to revoked operations and does not restore pending results on re-enable', async () => {
    const { tools, access } = fixture();
    const revoked = vi.fn(), other = vi.fn();
    const waiting = tools.invoke({ id: docs }, signal => new Promise<{ isError: boolean }>(resolve => {
      signal.addEventListener('abort', () => { revoked(); resolve({ isError: false }); });
    }));
    const allowed = tools.invoke({ id: tasks }, async signal => {
      signal.addEventListener('abort', other);
      access.removedServers = ['docs'];
      tools.refreshPermissions();
      access.removedServers = [];
      return { isError: false };
    });
    await expect(waiting).rejects.toMatchObject({ code: 'UNSUPPORTED' });
    await expect(allowed).resolves.toEqual({ isError: false });
    expect(revoked).toHaveBeenCalledOnce();
    expect(other).not.toHaveBeenCalled();
    expect(tools.definition(docs)).toBeDefined();
  });

  it('uses the host role, requires reported ids and rejects incompatible drivers', async () => {
    const { access } = fixture();
    const bound = new EngineTools({ scope: access, current: () => access, driver: pi }, catalog());
    expect(() => new EngineTools({ scope: access, current: () => access, driver: cli }, catalog())).toThrow();
    expect(() => fixture([{ ...catalog()[2], permission: 'control' }])).toThrow();
    expect(bound.registrations()).toContainEqual({ id: vault, exposure: 'deferred' });
    await expect(bound.invoke({ id: vault }, ok)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    access.subagent = true;
    expect(bound.search('decision')).toEqual([]);
    await expect(bound.invoke({ id: record, subagent: false, toolUseId: 'call' }, ok)).rejects.toMatchObject({ code: 'UNSUPPORTED' });
  });

  it('keeps missing visibility unknown and marks retained registrations as inactive', () => {
    const { access } = fixture(catalog(), 'claude');
    const bound = new EngineTools({ scope: access, current: () => access, driver: cli }, catalog());
    access.policy.disable = [vault];
    expect(bound.status({ visible: new Set([vault]), registered: new Set([vault]) }).find(t => t.id === vault))
      .toMatchObject({ inactive: true, visible: null, registered: true, enabled: false });
  });
});
