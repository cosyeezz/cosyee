import { describe, expect, it } from 'vitest';
import type { EngineType, SessionKind } from '@cosyee/shared';
import { browserCallerOf, sessionCallerOf } from '../browser/caller.js';
import { buildSessionSpec, ENGINE_SPEC_PROFILES, resolveDriverSpec, resolveResourceSpec } from './spec.js';

const ENGINES: readonly EngineType[] = ['claude', 'codex', 'agy', 'pi', 'codebuddy', 'dsh', 'kirocli'];
const MODES: readonly SessionKind[] = ['chat', 'delegate', 'automation', 'oneshot'];

function makeSpec(engine: EngineType, mode: SessionKind, overrides: Partial<Parameters<typeof buildSessionSpec>[0]> = {}) {
  return buildSessionSpec({
    engine,
    mode,
    sessionId: 'sess-0123456789abcdef0123456789abcdef',
    cwd: '/work/demo',
    account: { type: engine, machine: 'local', accountId: 'acc-1' },
    parent: mode === 'delegate' ? { sessionId: 'parent-1', taskId: 'task-1' } : undefined,
    ...overrides,
  });
}

describe('SessionSpec mapping (7 engines × 4 modes)', () => {
  it('covers every engine and mode in ENGINE_SPEC_PROFILES', () => {
    expect(Object.keys(ENGINE_SPEC_PROFILES).sort()).toEqual([...ENGINES].sort());
    for (const engine of ENGINES) {
      expect(Object.keys(ENGINE_SPEC_PROFILES[engine]).sort()).toEqual([...MODES].sort());
    }
  });

  it('maps core mode attributes identically across all 7 engines', () => {
    for (const engine of ENGINES) {
      const chat = makeSpec(engine, 'chat');
      const delegate = makeSpec(engine, 'delegate');
      const automation = makeSpec(engine, 'automation');
      const oneshot = makeSpec(engine, 'oneshot');

      expect(chat.persistence).toBe('durable');
      expect(delegate.persistence).toBe('durable');
      expect(automation.persistence).toBe('durable');
      expect(oneshot.persistence).toBe('ephemeral');

      expect(chat.visibility).toBe('sidebar');
      expect(delegate.visibility).toBe('hidden');
      expect(automation.visibility).toBe('hidden');
      expect(oneshot.visibility).toBe('hidden');

      expect(chat.policy.interactive).toBe(true);
      expect(delegate.policy.interactive).toBe(false);
      expect(automation.policy.interactive).toBe(false);
      expect(oneshot.policy.interactive).toBe(false);

      expect(chat.launch.pool).toBe('main');
      expect(delegate.launch.pool).toBe('task');
      expect(automation.launch.pool).toBe('main');
      expect(oneshot.launch.pool).toBe('text');

      expect(chat.launch.textOnly).toBeUndefined();
      expect(delegate.launch.textOnly).toBeUndefined();
      expect(automation.launch.textOnly).toBeUndefined();
      expect(oneshot.launch.textOnly).toBe(true);

      expect(chat.origin.source).toBe('user');
      expect(delegate.origin.source).toBe('peer');
      expect(automation.origin.source).toBe('host');
      expect(oneshot.origin.source).toBe('host');
    }
  });

  it('maps discovery policy per engine and mode', () => {
    for (const engine of ENGINES) {
      expect(makeSpec(engine, 'chat').policy.discovery).toEqual({
        externalMcp: true, accountConfig: true, skills: true,
      });
      expect(makeSpec(engine, 'delegate').policy.discovery).toEqual({
        externalMcp: engine !== 'claude', accountConfig: false, skills: false,
      });
      expect(makeSpec(engine, 'automation').policy.discovery).toEqual({
        externalMcp: false, accountConfig: false, skills: false,
      });
      expect(makeSpec(engine, 'oneshot').policy.discovery).toEqual({
        externalMcp: false, accountConfig: false, skills: false,
      });
    }
  });

  it('maps accounting per engine and mode', () => {
    for (const engine of ENGINES) {
      expect(makeSpec(engine, 'chat').origin.accounting).toBe('main');
      expect(makeSpec(engine, 'delegate').origin.accounting).toBe('skip');
      expect(makeSpec(engine, 'automation').origin.accounting).toBe(engine === 'claude' ? 'main' : 'delegate');
      expect(makeSpec(engine, 'oneshot').origin.accounting).toBe('skip');
    }
  });

  it('maps engine-specific launch properties accurately', () => {
    // Claude
    expect(makeSpec('claude', 'chat').launch).toMatchObject({ modelCheck: 'strict' });
    expect(makeSpec('claude', 'chat').launch.settingSources).toBeUndefined();
    expect(makeSpec('claude', 'delegate').launch).toMatchObject({
      settingSources: ['project', 'local'], modelCheck: 'skip', pool: 'task',
    });
    expect(makeSpec('claude', 'automation').launch).toMatchObject({ modelCheck: 'strict', pool: 'main' });
    expect(makeSpec('claude', 'oneshot').launch).toMatchObject({
      settingSources: ['local'], modelCheck: 'alias', textOnly: true, pool: 'text',
    });

    // Agy delegate-only launch flags
    expect(makeSpec('agy', 'delegate').launch).toMatchObject({
      skipPermissions: true, idleTimeoutMs: 300_000, retryReopen: true, restartOnNewTools: true,
    });
    for (const mode of ['chat', 'automation', 'oneshot'] as const) {
      const launch = makeSpec('agy', mode).launch;
      expect(launch.skipPermissions).toBeUndefined();
      expect(launch.idleTimeoutMs).toBeUndefined();
      expect(launch.retryReopen).toBeUndefined();
      expect(launch.restartOnNewTools).toBe(mode === 'automation' ? true : undefined);
    }

    // Codex restartOnNewTools
    expect(makeSpec('codex', 'chat').launch.restartOnNewTools).toBeUndefined();
    expect(makeSpec('codex', 'delegate').launch.restartOnNewTools).toBe(true);
    expect(makeSpec('codex', 'automation').launch.restartOnNewTools).toBe(true);
    expect(makeSpec('codex', 'oneshot').launch.restartOnNewTools).toBeUndefined();

    // Pi & Agy nativeToolSet
    expect(makeSpec('pi', 'chat').launch.nativeToolSet).toBe('main');
    expect(makeSpec('pi', 'delegate').launch.nativeToolSet).toBe('task');
    expect(makeSpec('pi', 'automation').launch.nativeToolSet).toBe('main');
    expect(makeSpec('pi', 'oneshot').launch.nativeToolSet).toBe('none');
    expect(makeSpec('agy', 'chat').launch.nativeToolSet).toBe('main');
    expect(makeSpec('agy', 'delegate').launch.nativeToolSet).toBe('task');
    expect(makeSpec('agy', 'automation').launch.nativeToolSet).toBe('main');
    expect(makeSpec('agy', 'oneshot').launch.nativeToolSet).toBe('none');

    // Non-Claude engines always use strict modelCheck and no settingSources
    for (const engine of ENGINES.filter(e => e !== 'claude')) {
      for (const mode of MODES) {
        const launch = makeSpec(engine, mode).launch;
        expect(launch.modelCheck).toBe('strict');
        expect(launch.settingSources).toBeUndefined();
        if (engine !== 'agy') {
          expect(launch.skipPermissions).toBeUndefined();
          expect(launch.idleTimeoutMs).toBeUndefined();
          expect(launch.retryReopen).toBeUndefined();
          expect(launch.taskDirective).toBeUndefined();
        }
        if (engine !== 'pi' && engine !== 'agy') {
          expect(launch.nativeToolSet).toBeUndefined();
        }
      }
    }

    // 细粒度行为属性：不再用 pool/visibility 代替身份判断
    expect(makeSpec('agy', 'delegate').launch.taskDirective).toBe(true);
    expect(makeSpec('codex', 'delegate').launch.inlineImages).toBe(true);
    expect(makeSpec('codex', 'chat').launch.inlineImages).toBeUndefined();
    expect(makeSpec('codex', 'delegate').launch.fastCancel).toBe(true);
    expect(makeSpec('pi', 'delegate').launch.fastCancel).toBe(true);
    expect(makeSpec('codex', 'delegate').policy.approveLegacyPatch).toBe(true);
    expect(makeSpec('kirocli', 'chat').launch.promptSkills).toBe(false);
    expect(makeSpec('kirocli', 'delegate').launch.promptSkills).toBe(true);
    expect(makeSpec('claude', 'delegate').policy.lockCoreTools).toBe(false);
    expect(makeSpec('claude', 'chat').policy.lockCoreTools).toBe(true);
    expect(makeSpec('claude', 'delegate').policy.hostReadOnlyGuard).toBe(false);
    expect(makeSpec('codex', 'delegate').policy.hostReadOnlyGuard).toBe(true);
    expect(makeSpec('codebuddy', 'chat').policy.sandboxResources).toBe(false);
    expect(makeSpec('dsh', 'chat').policy.sandboxResources).toBe(false);
    expect(makeSpec('codex', 'chat').policy.sandboxResources).toBe(true);
    expect(makeSpec('codebuddy', 'delegate').policy.sandboxResources).toBe(true);
    for (const engine of ENGINES) {
      expect(makeSpec(engine, 'chat').policy.hostReminders).toBe(true);
      expect(makeSpec(engine, 'delegate').policy.hostReminders).toBe(false);
      expect(makeSpec(engine, 'delegate').policy.hostTools).toBe(false);
      expect(makeSpec(engine, 'chat').policy.hostTools).toBe(true);
      expect(makeSpec(engine, 'delegate').launch.defaultAccount).toBe('delegate');
      expect(makeSpec(engine, 'chat').launch.defaultAccount).toBe('main');
      expect(makeSpec(engine, 'delegate').launch.tuning).toBeDefined();
      expect(makeSpec(engine, 'delegate', { ephemeral: true }).launch.tuning).toBeUndefined();
      expect(makeSpec(engine, 'chat').launch.tuning).toBeUndefined();
    }
  });

  it('computes origin.identity identically to browser/caller.ts', () => {
    const sid = 'sess-0123456789abcdef0123456789abcdef';
    for (const mode of MODES) {
      expect(makeSpec('claude', mode).origin.identity).toBeUndefined();
    }

    for (const engine of ['codex', 'agy', 'pi'] as const) {
      expect(makeSpec(engine, 'chat').origin.identity).toEqual({
        sessionId: sid, browserCaller: sessionCallerOf(sid),
      });
      expect(makeSpec(engine, 'oneshot').origin.identity).toEqual({
        sessionId: sid, browserCaller: sessionCallerOf(sid),
      });
      expect(makeSpec(engine, 'automation').origin.identity).toEqual({
        sessionId: sid, browserCaller: browserCallerOf(sid),
      });
      expect(makeSpec(engine, 'delegate').origin.identity).toEqual({
        sessionId: 'parent-1', browserCaller: browserCallerOf('task-1'),
      });
    }

    for (const engine of ['codebuddy', 'dsh', 'kirocli'] as const) {
      expect(makeSpec(engine, 'chat').origin.identity).toBeUndefined();
      expect(makeSpec(engine, 'oneshot').origin.identity).toBeUndefined();
      expect(makeSpec(engine, 'automation').origin.identity).toEqual({
        sessionId: sid, browserCaller: browserCallerOf(sid),
      });
      expect(makeSpec(engine, 'delegate').origin.identity).toEqual({
        sessionId: 'parent-1', browserCaller: browserCallerOf('task-1'),
      });
    }
  });

  it('handles edge cases: Claude probe (oneshot + unattended=false) and delegate without parent/taskId', () => {
    const probe = makeSpec('claude', 'oneshot', { unattended: false, ephemeral: true });
    expect(probe.policy.interactive).toBe(true);
    expect(probe.persistence).toBe('ephemeral');
    expect(probe.launch.textOnly).toBeUndefined();
    expect(probe.launch.settingSources).toBeUndefined();
    expect(probe.launch.modelCheck).toBe('strict');

    const orphanDelegate = makeSpec('codex', 'delegate', { parent: undefined });
    expect(orphanDelegate.origin.parent).toBeUndefined();
    expect(orphanDelegate.origin.task).toBeUndefined();
    expect(orphanDelegate.origin.identity).toEqual({
      browserCaller: browserCallerOf('sess-0123456789abcdef0123456789abcdef'),
    });
  });

  it('resolves DriverStart and ResourceRequest specs with and without explicit spec', () => {
    const explicit = makeSpec('agy', 'delegate');
    const fromDriver = resolveDriverSpec('agy', {
      sessionId: 's1',
      account: { accountId: 'acc-1', home: '/h', env: {} },
      cwd: '/w',
      systemPrompt: '',
      resources: { revision: '1', tools: {}, skills: [], mcp: [], cosyeeTools: [] },
      kind: 'delegate',
      unattended: true,
      ephemeral: false,
      parent: { sessionId: 'p1', taskId: 't1' },
    });
    expect(fromDriver.launch.skipPermissions).toBe(true);
    expect(fromDriver.launch.idleTimeoutMs).toBe(300_000);
    expect(fromDriver.origin.identity).toEqual({ sessionId: 'p1', browserCaller: browserCallerOf('t1') });

    expect(resolveDriverSpec('agy', {
      sessionId: 's1',
      account: { accountId: 'acc-1', home: '/h', env: {} },
      cwd: '/w',
      systemPrompt: '',
      resources: { revision: '1', tools: {}, skills: [], mcp: [], cosyeeTools: [] },
      kind: 'chat',
      unattended: false,
      ephemeral: false,
      spec: explicit,
    })).toBe(explicit);

    const fromResource = resolveResourceSpec({
      type: 'claude',
      accountId: 'acc-1',
      cwd: '/w',
      kind: 'delegate',
      unattended: true,
      ephemeral: false,
    });
    expect(fromResource.policy.discovery.externalMcp).toBe(false);
    expect(fromResource.launch.pool).toBe('task');
  });
});
