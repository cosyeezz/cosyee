import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { EngineId } from '../engine/types.js';
import { StateStore } from '../workspaces.js';
import {
  CORRUPT_BINDING_ERROR,
  MAX_SESSION_CONFIGS,
  REBUILT_META_KEY,
  SessionStore,
  requireKnownBinding,
  unavailableEngineReason,
} from './store.js';

const ALL_SEVEN_ENGINES: readonly EngineId[] = ['claude', 'agy', 'codex', 'pi', 'codebuddy', 'dsh', 'kirocli'];

const createdDirs: string[] = [];
const openedStates: StateStore[] = [];

function makeTempDir(prefix = 'cosyee-session-store-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  createdDirs.push(dir);
  return dir;
}

function openState(file: string): StateStore {
  const s = new StateStore(file);
  openedStates.push(s);
  return s;
}

function createEngineDb(dbFile: string, rows: Array<{ id: string; data: Record<string, unknown> }>): void {
  const sqlite: typeof import('node:sqlite') = createRequire(import.meta.url)('node:sqlite');
  const db = new sqlite.DatabaseSync(dbFile);
  try {
    db.exec('CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, data TEXT NOT NULL)');
    const stmt = db.prepare('INSERT INTO sessions (id, data) VALUES (?, ?)');
    for (const r of rows) {
      stmt.run(r.id, JSON.stringify(r.data));
    }
  } finally {
    db.close();
  }
}

afterEach(async () => {
  for (const s of openedStates.splice(0)) {
    await s.idle().catch(() => {});
    s.closeAccounts();
  }
  for (const dir of createdDirs.splice(0)) {
    if (path.resolve(dir).startsWith(path.resolve(os.tmpdir())) && path.basename(dir).includes('cosyee-')) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('SessionStore', () => {
  it('supports all seven engines binding read/write and restart persistence', async () => {
    const dir = makeTempDir();
    const stateFile = path.join(dir, 'state.json');
    const enginesFile = path.join(dir, 'session-engines.json');
    const state = openState(stateFile);
    const store = new SessionStore({ state, enginesFile });

    for (const engine of ALL_SEVEN_ENGINES) {
      const sid = `sess-${engine}`;
      if (engine === 'claude') {
        store.bind(sid, { engine: 'claude', accountId: 'acc1' });
      } else {
        store.bind(sid, { engine, accountId: `acc-${engine}`, nativeId: `nat-${engine}` });
      }
    }
    await store.idle();

    // Claude goes to state.json accounts.sessions, never session-engines.json
    const diskEngines = JSON.parse(fs.readFileSync(enginesFile, 'utf8')) as Record<string, unknown>;
    expect(diskEngines['sess-claude']).toBeUndefined();
    expect(state.state.accounts.sessions['sess-claude']).toBe('acc1');
    expect(store.boundClaudeAccount('sess-claude')).toBe('acc1');
    expect(store.boundClaudeAccountIds().has('acc1')).toBe(true);

    // Reload from disk
    const state2 = openState(stateFile);
    const store2 = new SessionStore({ state: state2, enginesFile });
    for (const engine of ALL_SEVEN_ENGINES) {
      const sid = `sess-${engine}`;
      const b = store2.binding(sid);
      expect(b.engine).toBe(engine);
      expect(b.accountId).toBe(engine === 'claude' ? 'acc1' : `acc-${engine}`);
      if (engine !== 'claude') {
        expect(b.nativeId).toBe(`nat-${engine}`);
        expect(store2.hasEngineBinding(sid)).toBe(true);
      } else {
        expect(store2.hasEngineBinding(sid)).toBe(false);
      }
      expect(store2.knownEngineId(sid)).toBe(engine);
    }

    // Switching a Claude session to non-Claude removes stale Claude binding
    store2.bind('sess-claude', { engine: 'codex', accountId: 'acc-codex-2', nativeId: 'th-2' });
    expect(store2.boundClaudeAccount('sess-claude')).toBeNull();
    expect(store2.binding('sess-claude')).toEqual({ engine: 'codex', accountId: 'acc-codex-2', nativeId: 'th-2' });

    // Switching back to Claude removes non-Claude entry
    store2.bind('sess-claude', { engine: 'claude', accountId: 'acc2' });
    expect(store2.hasEngineBinding('sess-claude')).toBe(false);
    expect(store2.binding('sess-claude')).toEqual({ engine: 'claude', accountId: 'acc2' });
  });

  it('preserves unknown engine bindings and rejects them in requireKnownBinding', () => {
    const dir = makeTempDir();
    const state = openState(path.join(dir, 'state.json'));
    const enginesFile = path.join(dir, 'session-engines.json');
    fs.writeFileSync(enginesFile, JSON.stringify({
      legacy: { engine: 'future-engine', accountId: 'a1', nativeId: 'n1' },
    }));
    const store = new SessionStore({ state, enginesFile });

    expect(store.hasEngineBinding('legacy')).toBe(true);
    expect(store.binding('legacy')).toEqual({ engine: 'future-engine', accountId: 'a1', nativeId: 'n1' });
    expect(store.knownEngineId('legacy')).toBeUndefined();
    expect(() => requireKnownBinding(store.binding('legacy'))).toThrow(unavailableEngineReason('future-engine'));

    // setConfig ignores unknown engine binding
    store.setConfig('legacy', { model: 'sonnet', effort: 'medium' });
    expect(store.configOf('legacy')).toBeNull();

    // Writing another session preserves the unknown entry on disk
    store.bind('other', { engine: 'agy', accountId: 'a2' });
    const reloaded = new SessionStore({ state, enginesFile });
    expect(reloaded.binding('legacy')).toEqual({ engine: 'future-engine', accountId: 'a1', nativeId: 'n1' });
  });

  it('validates Claude account availability via injected checker', () => {
    const dir = makeTempDir();
    const state = openState(path.join(dir, 'state.json'));
    const enginesFile = path.join(dir, 'session-engines.json');
    const store = new SessionStore({
      state,
      enginesFile,
      checkClaudeAccount: (id) => id === 'ok-acc',
    });

    expect(() => store.bind('s1', { engine: 'claude', accountId: 'bad-acc' })).toThrow('会话账号不可用');
    expect(store.boundClaudeAccount('s1')).toBeNull();

    store.bind('s1', { engine: 'claude', accountId: 'ok-acc' });
    expect(store.boundClaudeAccount('s1')).toBe('ok-acc');
  });

  it('does not write to disk when writing identical content', () => {
    const dir = makeTempDir();
    const state = openState(path.join(dir, 'state.json'));
    const enginesFile = path.join(dir, 'session-engines.json');
    const store = new SessionStore({ state, enginesFile });

    const saveSpy = vi.spyOn(state, 'save');
    const renameSpy = vi.spyOn(fs, 'renameSync');

    // Non-Claude binding: first write writes enginesFile once; identical write does not
    store.bind('s-codex', { engine: 'codex', accountId: 'c1', nativeId: 'th1' });
    expect(renameSpy).toHaveBeenCalledTimes(1);
    expect(saveSpy).toHaveBeenCalledTimes(0);

    store.bind('s-codex', { engine: 'codex', accountId: 'c1', nativeId: 'th1' });
    expect(renameSpy).toHaveBeenCalledTimes(1);
    expect(saveSpy).toHaveBeenCalledTimes(0);

    // Claude binding: first write saves state once; identical write does not
    store.bind('s-claude', { engine: 'claude', accountId: 'a1' });
    expect(saveSpy).toHaveBeenCalledTimes(1);
    store.bind('s-claude', { engine: 'claude', accountId: 'a1' });
    expect(saveSpy).toHaveBeenCalledTimes(1);

    // Config: identical write (including omitted permissionMode === 'auto') does not save
    store.setConfig('s-claude', { model: 'sonnet', effort: 'medium' });
    expect(saveSpy).toHaveBeenCalledTimes(2);
    store.setConfig('s-claude', { model: 'sonnet', effort: 'medium', permissionMode: 'auto' });
    expect(saveSpy).toHaveBeenCalledTimes(2);

    // Peer & createdBy: identical write does not save
    expect(store.setPeer('s-claude', { machine: 'm1', sessionId: 'r1', title: 't1' })).toBe(true);
    expect(saveSpy).toHaveBeenCalledTimes(3);
    expect(store.setPeer('s-claude', { machine: 'm1', sessionId: 'r1', title: 't1' })).toBe(false);
    expect(saveSpy).toHaveBeenCalledTimes(3);

    expect(store.setCreatedBy('s-claude', 'm1')).toBe(true);
    expect(saveSpy).toHaveBeenCalledTimes(4);
    expect(store.setCreatedBy('s-claude', 'm1')).toBe(false);
    expect(saveSpy).toHaveBeenCalledTimes(4);

    // No-op deletes do not save
    expect(store.remove('nonexistent')).toBe(false);
    expect(saveSpy).toHaveBeenCalledTimes(4);
    expect(renameSpy).toHaveBeenCalledTimes(1);

    saveSpy.mockRestore();
    renameSpy.mockRestore();
  });

  it('evicts oldest sessionConfigs beyond MAX_SESSION_CONFIGS while exempting permissionMode', () => {
    const dir = makeTempDir();
    const state = openState(path.join(dir, 'state.json'));
    const enginesFile = path.join(dir, 'session-engines.json');
    const store = new SessionStore({ state, enginesFile });

    // Seed oldest as plan mode, second oldest as normal
    store.setConfig('plan-old', { model: 'sonnet', effort: 'medium', permissionMode: 'plan' });
    store.setConfig('auto-old', { model: 'sonnet', effort: 'medium' });

    // Fill remaining up to MAX_SESSION_CONFIGS directly on state to keep test fast, then trigger eviction via setConfig
    for (let i = 0; i < MAX_SESSION_CONFIGS - 2; i++) {
      state.state.sessionConfigs[`s-${i}`] = { model: 'sonnet', effort: 'medium' };
    }
    expect(Object.keys(state.state.sessionConfigs).length).toBe(MAX_SESSION_CONFIGS);

    // Adding one more must evict 'auto-old' and preserve 'plan-old'
    store.setConfig('newest', { model: 'opus', effort: 'high' });
    expect(store.configOf('plan-old')).toEqual({ model: 'sonnet', effort: 'medium', permissionMode: 'plan' });
    expect(store.configOf('auto-old')).toBeNull();
    expect(store.configOf('newest')).toEqual({ model: 'opus', effort: 'high' });
    expect(Object.keys(state.state.sessionConfigs).length).toBe(MAX_SESSION_CONFIGS);
  });

  it('remove(id) clears every binding, config, fork, origin, peer and createdBy slot', async () => {
    const dir = makeTempDir();
    const stateFile = path.join(dir, 'state.json');
    const enginesFile = path.join(dir, 'session-engines.json');
    const state = openState(stateFile);
    const store = new SessionStore({ state, enginesFile });

    const sid = 'sess-full-cleanup';
    // Populate all 10 slots
    store.bind(sid, { engine: 'codex', accountId: 'c1', nativeId: 'th1' });
    state.state.accounts.sessions[sid] = 'acc-stale';
    store.setConfig(sid, { engine: 'codex', model: 'gpt-5', effort: 'medium' });
    state.state.unknownSessionConfigs = { [sid]: { engine: 'legacy-x', model: 'm', effort: 'medium' } };
    store.setFork(sid, dir, 'parent-1');
    store.setOrigin('plan', sid, { sessionId: 'plan-src', toolUseId: 'tu-1' });
    store.setOrigin('handoff', sid, 'handoff-src');
    store.setOrigin('send', sid, 'send-src');
    store.setPeer(sid, { machine: 'peer-a', sessionId: 'peer-s', title: 'hi' });
    store.setCreatedBy(sid, 'peer-a');

    expect(store.has(sid)).toBe(true);
    expect(store.remove(sid)).toBe(true);
    expect(store.has(sid)).toBe(false);

    // Verify every single slot is cleared
    expect(store.hasEngineBinding(sid)).toBe(false);
    expect(state.state.accounts.sessions[sid]).toBeUndefined();
    expect(state.state.sessionConfigs[sid]).toBeUndefined();
    expect(state.state.unknownSessionConfigs?.[sid]).toBeUndefined();
    expect(state.state.forks[sid]).toBeUndefined();
    expect(state.state.planOrigins[sid]).toBeUndefined();
    expect(state.state.handoffOrigins[sid]).toBeUndefined();
    expect(state.state.sendOrigins[sid]).toBeUndefined();
    expect(state.state.sessionPeers?.[sid]).toBeUndefined();
    expect(state.state.sessionCreatedBy?.[sid]).toBeUndefined();

    // Verify persistence across reload
    await store.idle();
    const reloaded = new SessionStore({ state: openState(stateFile), enginesFile });
    expect(reloaded.has(sid)).toBe(false);
    expect(reloaded.hasEngineBinding(sid)).toBe(false);
  });

  it('handles missing session-engines.json as empty table without writing', () => {
    const dir = makeTempDir();
    const state = openState(path.join(dir, 'state.json'));
    const enginesFile = path.join(dir, 'session-engines.json');
    const store = new SessionStore({ state, enginesFile });

    expect(store.isRebuilt()).toBe(false);
    expect(fs.existsSync(enginesFile)).toBe(false);
    expect(store.binding('any')).toEqual({ engine: 'claude' });
    expect(store.resolveExistingBinding('any')).toEqual({ engine: 'claude' });
  });

  it('recovers corrupt session-engines.json: keeps backup, rebuilds from engine DB, distinguishes Claude transcript vs unconfirmable', () => {
    const dir = makeTempDir();
    const state = openState(path.join(dir, 'state.json'));
    const enginesFile = path.join(dir, 'session-engines.json');
    const engineDbFile = path.join(dir, 'engine-v2.sqlite');

    const corruptPayload = '{ broken json with secret-token-xyz';
    fs.writeFileSync(enginesFile, corruptPayload, 'utf8');

    createEngineDb(engineDbFile, [
      {
        id: 'codex-main',
        data: {
          sessionId: 'codex-main',
          kind: 'chat',
          account: { machine: 'local', type: 'codex', accountId: 'cx-1' },
          native: { kind: 'codex', id: 'thread-42' },
        },
      },
      {
        id: 'claude-in-db',
        data: {
          sessionId: 'claude-in-db',
          kind: 'chat',
          account: { machine: 'local', type: 'claude', accountId: 'cl-1' },
        },
      },
      {
        id: 'delegate-skip',
        data: {
          sessionId: 'delegate-skip',
          kind: 'delegate',
          account: { machine: 'local', type: 'agy', accountId: 'ag-1' },
          native: { kind: 'agy', id: 'ag-nat' },
        },
      },
      {
        id: 'ephemeral-skip',
        data: {
          sessionId: 'ephemeral-skip',
          kind: 'chat',
          ephemeral: true,
          account: { machine: 'local', type: 'pi', accountId: 'pi-1' },
        },
      },
    ]);

    const logs: string[] = [];
    const store = new SessionStore({
      state,
      enginesFile,
      engineDbFile,
      now: () => 1700000000000,
      log: (m) => logs.push(m),
      hasClaudeTranscript: (id) => id === 'claude-transcript-only',
    });

    // 1. Original corrupt file preserved as .corrupt-<ts>
    const backupFile = `${enginesFile}.corrupt-1700000000000`;
    expect(fs.existsSync(backupFile)).toBe(true);
    expect(fs.readFileSync(backupFile, 'utf8')).toBe(corruptPayload);

    // 2. Log written without leaking raw corrupt payload or file path
    expect(logs.length).toBe(1);
    expect(logs[0]).not.toContain('secret-token-xyz');
    expect(logs[0]).not.toContain(dir);

    // 3. Rebuilt mark set, written to disk, and hidden from all lists/lookups
    expect(store.isRebuilt()).toBe(true);
    const disk = JSON.parse(fs.readFileSync(enginesFile, 'utf8')) as Record<string, Record<string, unknown>>;
    expect(disk[REBUILT_META_KEY]).toEqual({ at: 1700000000000 });
    expect(disk[REBUILT_META_KEY]?.engine).toBeUndefined(); // old code ignores entries without engine
    expect(store.hasEngineBinding(REBUILT_META_KEY)).toBe(false);
    expect(store.has(REBUILT_META_KEY)).toBe(false);
    expect(store.listEngineBindings().map(e => e.sessionId)).toEqual(['codex-main']);

    // 4. Outcome A: Rebuilt from engine DB (non-Claude chat rebuilt; delegate & ephemeral skipped)
    expect(store.resolveExistingBinding('codex-main')).toEqual({
      engine: 'codex',
      accountId: 'cx-1',
      nativeId: 'thread-42',
    });
    expect(store.hasEngineBinding('delegate-skip')).toBe(false);
    expect(store.hasEngineBinding('ephemeral-skip')).toBe(false);
    expect(store.resolveExistingBinding('claude-in-db')).toEqual({ engine: 'claude' });

    // 5. Outcome B: Missing from file & engine DB, but has Claude transcript -> Claude
    expect(store.resolveExistingBinding('claude-transcript-only')).toEqual({ engine: 'claude' });

    // 6. Outcome C: Missing from file & engine DB, no Claude transcript -> explicit error, NEVER Claude
    expect(() => store.resolveExistingBinding('unknown-existing')).toThrow(CORRUPT_BINDING_ERROR);

    // 7. New sessions are unaffected after corrupt recovery
    store.bind('brand-new', { engine: 'pi', accountId: 'pi-acc', nativeId: 'pi.jsonl' });
    expect(store.binding('brand-new')).toEqual({ engine: 'pi', accountId: 'pi-acc', nativeId: 'pi.jsonl' });

    // 8. Rebuilt mark survives restart
    const reloaded = new SessionStore({
      state,
      enginesFile,
      engineDbFile,
      hasClaudeTranscript: (id) => id === 'claude-transcript-only',
    });
    expect(reloaded.isRebuilt()).toBe(true);
    expect(reloaded.resolveExistingBinding('codex-main')).toEqual({
      engine: 'codex',
      accountId: 'cx-1',
      nativeId: 'thread-42',
    });
    expect(reloaded.resolveExistingBinding('claude-in-db')).toEqual({
      engine: 'claude',
      accountId: 'cl-1',
    });
    expect(reloaded.resolveExistingBinding('claude-transcript-only')).toEqual({ engine: 'claude' });
    expect(() => reloaded.resolveExistingBinding('unknown-existing')).toThrow(CORRUPT_BINDING_ERROR);
  });
});
