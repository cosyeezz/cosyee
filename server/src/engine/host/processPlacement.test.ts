import { mkdtemp, rmdir, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import type { Configuration } from '../../egress/store.js';
import { openProcessPlacement, parsePlacement, processBindings } from './processPlacement.js';

const account = { machine: 'local', type: 'codex', accountId: 'a' };
function topology(): Configuration {
  return { version: 1, nodes: [], subscriptions: [],
    namespaces: [{ id: 'n', nodeId: 'node', name: 'first' }],
    bindings: [{ kind: 'account', type: 'codex', accountId: 'a', namespaceId: 'n' }] };
}

it('accepts only explicit process modes and pinned versions', () => {
  expect(parsePlacement('direct').mode).toBe('direct');
  expect(parsePlacement('wsl2:1.2.3:4.5.6')).toEqual({ mode: 'wsl2', codex: '1.2.3', pi: '4.5.6' });
  for (const invalid of ['', 'direct ', 'wsl2', 'wsl2:1.2.3:latest', 'wsl2:0.1.2:4.5.6;echo']) {
    expect(() => parsePlacement(invalid)).toThrow();
  }
});
it('never treats an existing binding as direct', () => {
  const config = topology();
  expect(() => processBindings(config)).toThrow();
  config.bindings = [];
  const b = processBindings(config);
  expect(b.namespaceOf(account)).toBeNull();
  expect(b.info(account)).toEqual({ mode: 'direct', state: 'ok' });
  expect(() => b.namespaceOf({ ...account, machine: 'peer' })).toThrow();
});
it('requires a matching local account and reflects gateway failure', () => {
  const config = topology();
  const onState = vi.fn(() => vi.fn());
  const bindings = processBindings(config, { state: () => 'fault', onState });
  expect(bindings.namespaceOf(account)).toBe('n');
  expect(bindings.info(account)).toEqual({ mode: 'proxy', label: 'first', state: 'fault' });
  for (const mismatch of [{ type: 'pi' }, { accountId: 'b' }, { machine: 'peer' }]) {
    expect(() => bindings.namespaceOf({ ...account, ...mismatch })).toThrow();
  }
  config.namespaces[0].nodeId = null;
  expect(() => processBindings(config, { state: () => 'ok', onState })).toThrow();
  config.bindings = [];
  expect(() => processBindings(config, { state: () => 'ok', onState })).toThrow();
});

it('holds the topology lock until close and releases it on read failure', async () => {
  const root = await mkdtemp(join(tmpdir(), 'cosyee-process-placement-'));
  const topologyFile = join(root, 'network-topology.json');
  const first = await openProcessPlacement(root, 'direct');
  try {
    expect(first.routing.bindings.namespaceOf(account)).toBeNull();
    await expect(first.piGuest()).rejects.toBeDefined();
    await expect(openProcessPlacement(root, 'direct')).rejects.toMatchObject({ reason: 'held' });
  } finally {
    await Promise.all([first.close(), first.close()]);
  }
  await writeFile(topologyFile, '{', { flag: 'wx' });
  await expect(openProcessPlacement(root, 'direct')).rejects.toMatchObject({ code: 'EGRESS_BLOCKED' });
  await unlink(topologyFile);
  const next = await openProcessPlacement(root, 'direct');
  await next.close();
  await rmdir(root);
});

it('isolates gateway state notifications by engine and namespace for the same account id', () => {
  const config = topology();
  config.namespaces.push({ id: 'second', name: 'second', nodeId: 'other' });
  config.bindings.push({ kind: 'account', type: 'pi', accountId: 'a', namespaceId: 'second' });
  let notify!: (id: string) => void;
  const detach = vi.fn();
  const bindings = processBindings(config, {
    state: () => 'ok',
    onState: cb => { notify = id => cb(id, 'fault'); return detach; },
  });
  const pi = { ...account, type: 'pi' };
  expect(bindings.namespaceOf(pi)).toBe('second');
  const changed = vi.fn();
  const off = bindings.onChange(changed);
  notify('second');
  expect(changed).toHaveBeenCalledWith([pi]);
  off();
  expect(detach).toHaveBeenCalledOnce();
});
