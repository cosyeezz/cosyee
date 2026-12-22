import { describe, expect, it, vi } from 'vitest';
import { NativeHostTools } from './native.js';
import type { ToolAccess } from './session.js';

const id = (name: string) => 'mcp__cosyee__' + name;
const decision = id('record_decision'), vault = id('vault_get'), send = id('session_send');
const inputSchema = { type: 'object', properties: { query: { type: 'string' } } };
const specs = [decision, vault, send, 'EnterPlanMode'].map(name => ({ name, description: name + ' description', inputSchema }));
const native = { search: true, update: true, visibility: true };
function fixture(capabilities = native, defs = specs) {
  const access: ToolAccess = { engine: 'pi', accountId: 'account', cwd: 'test', sessionId: 's', policy: {} };
  const activity = vi.fn();
  const catalog = new NativeHostTools({ scope: access, current: () => access, activity }, capabilities, defs);
  return { access, activity, catalog };
}

describe('native registration and live authorization', () => {
  it('retains canonical names and registers only the approved capabilities', () => {
    const { catalog } = fixture();
    expect(catalog.definitions.map(t => [t.name, t.exposure])).toEqual([
      [decision, 'direct'], [vault, 'deferred'], [send, 'direct'], ['EnterPlanMode', 'direct'],
    ]);
    expect(catalog.status().tools.every(t => t.registered === null && t.visible === null)).toBe(true);
    expect(catalog.permits(decision)).toBe(false);
    catalog.receipt([decision, vault, send], [decision, send]);
    expect(catalog.permits(decision)).toBe(true);
    expect(catalog.permits('EnterPlanMode')).toBe(false);
    expect(catalog.status().tools.find(t => t.id === vault)).toMatchObject({
      enabled: true, registered: true, mode: 'deferred', visible: false,
    });
    catalog.visible([vault]);
    expect(catalog.status().tools.find(t => t.id === vault)?.visible).toBe(true);
    expect(JSON.stringify(catalog.status())).not.toMatch(/description|inputSchema/);
    catalog.close();
  });
  it.each(['search', 'update', 'visibility'] as const)('withholds low-frequency definitions without %s', async missing => {
    const { catalog } = fixture({ ...native, [missing]: false });
    expect(catalog.definitions.some(t => t.name === vault)).toBe(false);
    expect(catalog.withheld).toEqual([vault]);
    expect(catalog.capabilities.discovery).toBe('none');
    catalog.receipt([decision, vault], [vault]);
    expect(catalog.permits(vault)).toBe(false);
    expect(catalog.status().tools.find(t => t.id === vault)?.registered).toBe(false);
    const run = vi.fn(async () => ({ isError: false }));
    await expect(catalog.invoke({ id: vault, toolUseId: 'a' }, run)).rejects.toMatchObject({ code: 'UNSUPPORTED' });
    expect(run).not.toHaveBeenCalled();
    if (missing === 'visibility') expect(catalog.status().tools.find(t => t.id === vault)?.visible).toBeNull();
  });
  it('rejects aliases and duplicate host tools at registration', () => {
    expect(() => fixture(native, [...specs, { ...specs[0], name: 'record_decision' }])).toThrow();
    expect(() => fixture(native, [...specs, specs[1]])).toThrow();
    expect(() => fixture(native, [{ ...specs[0], name: 'cosyee.record_decision' }])).toThrow();
  });
  it('requires a native call id, real registration, the current scope and permission', async () => {
    const { catalog, access, activity } = fixture();
    const run = vi.fn(async () => ({ isError: false }));
    const call = { id: send, toolUseId: 'id' };
    await expect(catalog.invoke(call, run)).rejects.toMatchObject({ code: 'UNSUPPORTED' });
    catalog.receipt([send], [send]);
    await expect(catalog.invoke({ id: send }, run)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    access.permissionMode = 'plan';
    expect(catalog.blocked()).toContain(send);
    await expect(catalog.invoke(call, run)).rejects.toMatchObject({ code: 'UNSUPPORTED' });
    access.permissionMode = 'auto';
    await catalog.invoke(call, run);
    expect(activity.mock.calls.at(-1)?.[0]).toMatchObject({ phase: 'success', toolUseId: 'id', toolId: send });
    access.accountId = 'other';
    await expect(catalog.invoke(call, run)).rejects.toMatchObject({ code: 'SESSION_CLOSED' });
    expect(run).toHaveBeenCalledOnce();
  });
  it('cancels an in-flight native call only once on withdrawal and rejects the late result after restore', async () => {
    const { catalog, access, activity } = fixture();
    catalog.receipt([vault], [vault]);
    let finish!: () => void;
    const wait = new Promise<void>(resolve => { finish = resolve; });
    const stop = vi.fn();
    const pending = catalog.invoke({ id: vault, toolUseId: 'one' }, async signal => {
      signal.addEventListener('abort', stop);
      await wait;
      return { isError: false };
    });
    expect(catalog.status().running).toMatchObject([{ callId: 'one' }]);
    access.policy = { disable: ['vault_get'] };
    catalog.refresh();
    expect(catalog.status().tools.find(t => t.id === vault)).toMatchObject({ inactive: true });
    access.policy = {};
    catalog.refresh();
    finish();
    await expect(pending).rejects.toMatchObject({ code: 'UNSUPPORTED' });
    expect(stop).toHaveBeenCalledOnce();
    expect(activity.mock.calls.map(([a]) => a.phase)).toEqual(['running', 'denied']);
  });
});
