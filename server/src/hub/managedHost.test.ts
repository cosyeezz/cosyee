import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { assembleRuntimeHub } from './assembly.js';
import { createManagedHost } from './managedHost.js';
import { pinManagedAccount } from './managedAccount.js';
import type { ManagerGate } from './managerOwner.js';
import type { RunnerExecutionHost } from '../engine/host/localTypes.js';
import { HubStore } from './store.js';
import { createEngineRunnerFactory } from '../engine/host/oneshotRunner.js';
import { createKit } from '../engine/host/oneshotTestKit.js';
import { frontTextSystemPrompt, type FrontTextBinding } from './frontText.js';

it('真实隔离树与双主登记贯通，冷开已受理原信只恢复，换版撤销原驱动', async () => {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'hub-managed-')));
  const databasePath = join(base, 'hub.db'), root = join(base, 'private'), workspace = join(base, 'project');
  const git = execFileSync(process.platform === 'win32' ? 'where.exe' : 'which', ['git'], { encoding: 'utf8' }).split(/\r?\n/)[0];
  const store = new HubStore(databasePath);
  const task = store.create({ id: 'first', fingerprint: 'first', at: 1, actor: { role: 'user' } }, 'local', '修改示例');
  const deliverLetter = vi.fn(async () => 'accepted' as const);
  const resumed = vi.fn();
  const kit = createKit([{ type: 'codex', accounts: [{ id: 'target' }] }]);
  const binding: FrontTextBinding = { backend: 'codex', group: 'codex', model: 'small', accountId: 'target', generation: 2,
    machine: 'local', placement: 'host', tools: false };
  kit.plan('codex', 'target', ctx => { ctx.assistant(JSON.stringify({ kind: 'supplement' })); ctx.ok(); });
  function open() {
    const pin = pinManagedAccount({ databasePath, workspace, workspaceId: 'local', generation: 'trusted', root, accountGeneration: 7,
      current: () => ({ isolated: true, accountId: 'fixed', generation: 'trusted' }), provesAbsent: () => false,
      accountId: 'fixed', config: { engine: 'claude', model: 'sonnet', effort: 'high' }, report: vi.fn(),
      evidence: { git, original: () => undefined, current: () => undefined, grant: () => undefined, child: () => undefined,
        resource: () => undefined, grantFor: () => undefined, probe: () => undefined },
    });
    const host = createManagedHost(pin.options, pin.live);
    expect(host.authority.grants()).toEqual([]);
    expect(pin.options.current(task.owners.analyst)).toBeUndefined();
    let generation: number | undefined;
    pin.bind(id => id === 'fixed' ? generation : undefined);
    expect(() => pin.bind(() => 7)).toThrow();
    expect(host.routeGeneration!('local')).toBeUndefined();
    generation = 7;
    expect(host.routeGeneration!('local')).toBe('trusted');
    host.bindFront!(() => ({ binding, systemPrompt: frontTextSystemPrompt, timeoutMs: 5000,
      signal: new AbortController().signal, onUsage: vi.fn(), authorize: () => binding,
      textFactory: pin => createEngineRunnerFactory({ registry: kit.registry, cwd: base, frontOnly: true,
        candidates: () => [pin], executionGeneration: () => 2 }) }));
    expect(() => host.bindFront!(() => undefined)).toThrow();
    const runner = { sessionId: task.owners.analyst, engine: 'claude', accountId: 'fixed', exited: false } as Parameters<RunnerExecutionHost['resolve']>[0];
    const instance = {};
    const hub = assembleRuntimeHub(host, { local: { list: () => ({ current: workspace, list: [{ path: workspace, name: 'project' }] }) },
      owners(tasks, gate: ManagerGate) {
        const manager = gate.openManager!(() => {});
        const existing = (id: string) => {
          const live = tasks.bySession(id);
          return live && manager.gate.authorize(live, 'analyst', 'existing');
        };
        gate.bindRunners!({ registered: r => r === runner, active: (_, s) => s === instance, existing, ordinary: () => false });
        gate.onRecovery!(async () => { if (existing(task.owners.analyst)) resumed(); });
        return { inspectLetter: async () => 'unknown', deliverLetter, async ensureOwner(t, role) {
          const permit = manager.gate.authorize(t, role, 'ensure');
          if (permit?.action !== 'create') throw Error('未取得建稿许可');
          await manager.create(permit, async () => {});
        } };
      } });
    return { hub, runner, instance, host, change: (next?: number) => { generation = next; }, pin };
  }
  try {
    mkdirSync(workspace); mkdirSync(root);
    const run = (...args: string[]) => execFileSync(git, args, { cwd: workspace, env: { SystemRoot: process.env.SystemRoot,
      GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null' } });
    run('init', '-q', '--template='); writeFileSync(join(workspace, 'sample'), 'base'); run('add', 'sample');
    run('-c', 'user.name=test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'base');
    const first = open();
    try { await first.hub.recover(); expect(deliverLetter).toHaveBeenCalledTimes(1); } finally { await first.hub.close(); }
    const { host, hub, runner, instance, change, pin } = open();
    try {
      await hub.recover();
      expect(resumed).toHaveBeenCalledTimes(1);
      expect(deliverLetter).toHaveBeenCalledTimes(1);
      const cwd = host.authority.registered(task.id)!.path;
      Object.assign(runner, { cwd });
      const identity = host.executionHost.resolve(runner, 'fixed', cwd);
      if (identity?.kind !== 'owner') throw Error('无法识别已恢复的登记');
      const call = identity.begin(instance, 1, new AbortController().signal);
      expect(call.letterById(store.unsettled()[0].id)?.text).toBe(store.unsettled()[0].text);
      const route = () => (hub.handle('GET', '/api/hub', {}).body as { flow: { kind: string; key: string }[] }).flow.find(e => e.kind === 'route');
      expect(hub.handle('POST', '/api/hub/send', { clientId: 'next', text: '补充', target: { kind: 'auto' } }).status).toBe(200);
      await vi.waitFor(() => expect(route()).toMatchObject({ signal: 'supplement', taskIds: [task.id] }));
      expect(kit.starts[0].spec.resources).toMatchObject({ tools: { only: [] }, skills: [], mcp: [], cosyeeTools: [] });
      const key = route()!.key;
      const pick = { clientId: 'pick', action: { type: 'route', key, op: 'pick', target: { kind: 'task', itemId: task.id } } };
      expect(hub.handle('POST', '/api/hub/action', pick).status).toBe(200);
      const reviewed = route()!.key;
      expect(hub.handle('POST', '/api/hub/action', pick).status).toBe(200);
      expect(route()!.key).toBe(reviewed);
      expect(hub.handle('POST', '/api/hub/action', { ...pick, action: { ...pick.action, target: { kind: 'new', workspaceId: 'local' } } }).status).toBe(409);
      expect(hub.handle('POST', '/api/hub/action', { clientId: 'stale', action: { type: 'route', key, op: 'confirm' } }).status).toBe(409);
      expect(store.get(task.id)?.revision).toBe(1);
      expect(route()!.key).not.toBe(key);
      const confirm = { clientId: 'confirm', action: { type: 'route', key: route()!.key, op: 'confirm' } };
      expect(hub.handle('POST', '/api/hub/action', confirm).status).toBe(200);
      expect(hub.handle('POST', '/api/hub/action', confirm).status).toBe(200);
      expect(route()).toBeUndefined();
      expect(store.get(task.id)?.revision).toBe(2);
      expect(identity.retired.aborted).toBe(true);
      expect(call.current()).toBeUndefined();
      expect(host.executionHost.resolve(runner, 'fixed', cwd)?.kind).toBe('denied');
      kit.plan('codex', 'target', ctx => { ctx.assistant(JSON.stringify({ kind: 'new' })); ctx.ok(); });
      expect(hub.handle('POST', '/api/hub/send', { clientId: 'new-auto', text: '新建功能', target: { kind: 'auto' } }).status).toBe(200);
      await vi.waitFor(() => expect(route()).toMatchObject({ signal: 'new', workspaceIds: ['local'] }));
      const newPick = { clientId: 'new-pick', action: { type: 'route', key: route()!.key, op: 'pick', target: { kind: 'new', workspaceId: 'local' } } };
      expect(hub.handle('POST', '/api/hub/action', newPick).status).toBe(200);
      const newConfirm = { clientId: 'new-confirm', action: { type: 'route', key: route()!.key, op: 'confirm' } };
      expect(store.snapshot().tasks).toHaveLength(1);
      change();
      expect(route()).toBeUndefined();
      expect(hub.handle('POST', '/api/hub/action', newConfirm).status).toBe(403);
      expect(store.snapshot().tasks).toHaveLength(1);
      change(7);
      expect(route()!.key).toBe(newConfirm.action.key);
      expect(hub.handle('POST', '/api/hub/action', newConfirm).status).toBe(200);
      expect(hub.handle('POST', '/api/hub/action', newConfirm).status).toBe(200);
      expect(store.snapshot().tasks).toHaveLength(2);
      expect(store.get(2)?.original).toBe('新建功能');
      change();
      expect(host.authority.grants()).toEqual([]);
      expect(pin.options.current(task.owners.analyst)).toBeUndefined();
      change(8);
      expect(pin.options.current(task.owners.analyst)).toBe('revoked');
      change(7);
      expect(host.authority.grants()).toEqual([]);
      expect(await host.prepareTask!(task)).toBe(false);
    } finally { await hub.close(); }
  } finally { store.close(); rmSync(base, { recursive: true, force: true }); }
}, 15000);
