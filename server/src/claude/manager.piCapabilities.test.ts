import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { Manager } from './manager.js';
import type { RunnerInit } from './runnerTypes.js';
import { CapabilityService } from '../capabilities/service.js';
import { SessionStore } from '../session/store.js';
import type { V2MainEngine } from '../engine/host/mainEngine.js';
import { Sessions } from '../sessions.js';
import { DotState } from '../state.js';
import { StateStore } from '../workspaces.js';
import { StopStore } from '../stops.js';
import { QueueStore } from './queueStore.js';
import { testDual } from '../engine/testing/testDual.js';

const id = '22222222-2222-4222-8222-222222222222';
const config = { model: 'local', effort: 'medium', permissionMode: 'auto' } as const;
afterEach(() => vi.unstubAllEnvs());

function fixture(hasGeneration = true) {
  const dir = mkdtempSync(join(tmpdir(), 'cosyee-pi-scope-'));
  vi.stubEnv('COSYEE_HOME', dir);
  const state = new StateStore(join(dir, 'state.json'));
  const sessionStore = new SessionStore({ state, enginesFile: join(dir, 'bindings.json') });
  const dots = new DotState(state);
  const account = { id: 'a', dir };
  const live = { ...account, generation: 1, enabled: true };
  const capabilities = new CapabilityService({ state: dir, generation: hasGeneration ? () => live.generation : undefined });
  const manager = new Manager({
    dual: testDual(),
    capabilities, sessionStore, dots, sessions: new Sessions(dots), queues: new QueueStore(dir),
    stops: new StopStore(state), engineAccount: () => live, engineLoggedIn: () => live.enabled, deferRecover: true, retryPollMs: 0,
  });
  sessionStore.bind(id, { engine: 'pi', accountId: account.id });
  const build = (fail = false) => {
    const runner = { sessionId: id, engine: 'pi', accountId: account.id, cwd: dir, alive: true, config };
    let seen!: RunnerInit;
    const exit = vi.fn();
    const init = { sessionId: id, account, cwd: dir, config, hooks: { onExit: exit } } as unknown as RunnerInit;
    const result = manager['createManagedRunner']((options: RunnerInit) => {
      seen = options;
      if (fail) throw Error('factory failed');
      return runner as unknown as V2MainEngine;
    }, init);
    manager['runners'].set(id, result);
    return { runner, seen, exit };
  };
  return { build, sessionStore, live, capabilities, manager, dir, account };
}

it('keeps the replacement bound when the previous Pi process exits', () => {
  const { build, capabilities } = fixture();
  const first = build();
  expect(first.seen.capabilities?.binding.account).toBe('a');
  const next = build();
  first.seen.hooks.onExit();
  expect(first.exit).toHaveBeenCalledOnce();
  expect(() => first.seen.capabilities!.assertCurrent()).toThrow();
  expect(capabilities.get(id)).toBe(next.seen.capabilities);
  next.seen.capabilities!.assertCurrent();
  next.seen.hooks.onExit();
  expect(capabilities.get(id)).toBeUndefined();
});

it.each(['project', 'generation', 'account', 'directory', 'engine', 'exited'])(
  'refuses stale Pi capabilities after changing %s', reason => {
    const { build, sessionStore, live } = fixture();
    const { runner, seen } = build();
    seen.capabilities!.assertCurrent();
    if (reason === 'project') runner.cwd += '-other';
    if (reason === 'generation') live.generation++;
    if (reason === 'account') sessionStore.bind(id, { engine: 'pi', accountId: 'b' });
    if (reason === 'directory') live.dir += '-other';
    if (reason === 'engine') sessionStore.bind(id, { engine: 'codex', accountId: 'a' });
    if (reason === 'exited') runner.alive = false;
    expect(() => seen.capabilities!.assertCurrent()).toThrow();
  });

it('does not retain a grant after failed construction or use a fallback identity', () => {
  const { build, capabilities, live } = fixture();
  expect(() => build(true)).toThrow('factory failed');
  expect(capabilities.get(id)).toBeUndefined();
  live.id = 'other';
  expect(() => build()).toThrow();
  expect(capabilities.get(id)).toBeUndefined();
});

it('requires live account permission and a host generation for Pi', () => {
  const { live, build } = fixture();
  const first = build();
  live.enabled = false;
  expect(() => first.seen.capabilities!.assertCurrent()).toThrow();
  expect(() => build()).toThrow();
  expect(() => fixture(false).build()).toThrow();
});

it('allows only the newly bound target in the switching stage', () => {
  const { manager, build } = fixture();
  const switches = manager['activeAccountSwitches'];
  switches.set(id, { stage: 'switching', to: 'other' } as never);
  expect(() => build()).toThrow();
  switches.set(id, { stage: 'switching', to: 'a', from: 'other' } as never);
  build().seen.capabilities!.assertCurrent();
});

it('passes a session bound to the current engine through the actual Manager runner builder', () => {
  const { manager, sessionStore, account, dir } = fixture();
  let seen: RunnerInit | undefined;
  const create = (init: RunnerInit) => {
    seen = init;
    return { sessionId: id, accountId: account.id, engine: 'pi', config, cwd: dir, alive: true } as unknown as V2MainEngine;
  };
  const runner = manager['buildRunner'](id, dir, true, config, false, create, account);
  manager['runners'].set(id, runner);
  seen!.capabilities!.assertCurrent();
  sessionStore.bind(id, { engine: 'codex', accountId: 'a' });
  const previous = seen!.capabilities!;
  expect(previous.binding.engine).toBe('pi');
  expect(() => previous.assertCurrent()).toThrow();
  manager['buildRunner'](id, dir, true, config, false, create, account);
  expect(seen!.capabilities).not.toBe(previous);
  expect(seen!.capabilities!.binding.engine).toBe('codex');
});
