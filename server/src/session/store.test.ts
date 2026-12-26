import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { EngineId } from '../engine/types.js';
import { StateStore } from '../workspaces.js';
import {
  BACKUP_FAILED_ERROR,
  CORRUPT_BINDING_ERROR,
  MAX_SESSION_CONFIGS,
  REBUILT_META_KEY,
  SessionStore,
  UNREADABLE_BINDING_ERROR,
  requireKnownBinding,
  unavailableEngineReason,
} from './store.js';
import { DotState } from '../state.js';
import { Sessions } from '../sessions.js';
import { StopStore } from '../stops.js';
import { Manager } from '../claude/manager.js';
import { testDual } from '../engine/testing/testDual.js';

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
    expect(store.hasEngineBinding(REBUILT_META_KEY)).toBe(false);
    expect(store.hasEngineBinding('codex-main')).toBe(true);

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
    });
    expect(reloaded.knownEngineId('claude-in-db')).toBe('claude');
    expect(reloaded.knownEngineId('unknown-existing')).toBeUndefined();
    expect(reloaded.resolveExistingBinding('claude-transcript-only')).toEqual({ engine: 'claude' });
    expect(() => reloaded.resolveExistingBinding('unknown-existing')).toThrow(CORRUPT_BINDING_ERROR);
  });

  it('treats unreadable session-engines.json as temporary (never overwrites) and recovers when readable with file priority', () => {
    const dir = makeTempDir();
    const state = openState(path.join(dir, 'state.json'));
    const enginesFile = path.join(dir, 'session-engines.json');
    const engineDbFile = path.join(dir, 'engine-v2.sqlite');

    const originalContent = JSON.stringify({
      'file-codex': { engine: 'codex', accountId: 'cx-file', nativeId: 'nat-file' },
    });
    fs.writeFileSync(enginesFile, originalContent, 'utf8');

    createEngineDb(engineDbFile, [
      {
        id: 'file-codex',
        data: {
          sessionId: 'file-codex',
          kind: 'chat',
          account: { machine: 'local', type: 'codex', accountId: 'cx-db' },
          native: { kind: 'codex', id: 'nat-db' },
        },
      },
      {
        id: 'db-pi',
        data: {
          sessionId: 'db-pi',
          kind: 'chat',
          account: { machine: 'local', type: 'pi', accountId: 'pi-db' },
          native: { kind: 'pi', id: 'pi.jsonl' },
        },
      },
    ]);

    let locked = true;
    let readCalls = 0;
    const store = new SessionStore({
      state,
      enginesFile,
      engineDbFile,
      readRetries: 2,
      retryDelayMs: 0,
      log: () => {},
      fsOps: {
        readFileSync: (f) => {
          if (f === enginesFile) {
            readCalls++;
            if (locked) {
              const err = new Error('EBUSY') as NodeJS.ErrnoException;
              err.code = 'EBUSY';
              throw err;
            }
          }
          return fs.readFileSync(f);
        },
      },
    });

    // Tried initial + 2 retries, entered unreadable state without throwing or touching original file
    expect(readCalls).toBe(3);
    expect(store.isUnreadable()).toBe(true);
    expect(fs.readFileSync(enginesFile, 'utf8')).toBe(originalContent);
    expect(fs.readdirSync(dir).some(f => f.includes('.corrupt-'))).toBe(false);

    // In-memory read-only lookup falls back to engine DB; unknown is NOT claude
    expect(store.binding('db-pi')).toEqual({ engine: 'pi', accountId: 'pi-db', nativeId: 'pi.jsonl' });
    expect(store.knownEngineId('unknown-sid')).toBeUndefined();

    // Any write or existing-session resume re-reads and throws explicit unreadable error while still locked
    expect(() => store.resolveExistingBinding('unknown-sid')).toThrow(UNREADABLE_BINDING_ERROR);
    expect(() => store.bind('new-sid', { engine: 'codex', accountId: 'cx-1' })).toThrow(UNREADABLE_BINDING_ERROR);
    expect(fs.readFileSync(enginesFile, 'utf8')).toBe(originalContent);

    // Once file becomes readable again, file contents take priority over engine DB
    locked = false;
    expect(store.resolveExistingBinding('file-codex')).toEqual({
      engine: 'codex',
      accountId: 'cx-file',
      nativeId: 'nat-file',
    });
    expect(store.isUnreadable()).toBe(false);
    expect(store.knownEngineId('unknown-sid')).toBe('claude');
    store.bind('after-unlock', { engine: 'agy', accountId: 'ag-1' });
    expect(JSON.parse(fs.readFileSync(enginesFile, 'utf8'))['after-unlock']).toEqual({ engine: 'agy', accountId: 'ag-1' });
  });

  it('refuses to overwrite corrupt session-engines.json when backup copy fails or collides, then retries before writing', () => {
    const dir = makeTempDir();
    const state = openState(path.join(dir, 'state.json'));
    const enginesFile = path.join(dir, 'session-engines.json');
    const corruptPayload = '{ corrupt-keep-me';
    fs.writeFileSync(enginesFile, corruptPayload, 'utf8');

    let denyCopy = true;
    let clock = 1700000001000;
    const store = new SessionStore({
      state,
      enginesFile,
      now: () => clock,
      log: () => {},
      fsOps: {
        copyFileSync: (src, dest, mode) => {
          if (denyCopy) {
            const err = new Error('EACCES') as NodeJS.ErrnoException;
            err.code = 'EACCES';
            throw err;
          }
          fs.copyFileSync(src, dest, mode);
        },
      },
    });

    // Original file MUST NOT be overwritten when backup fails
    expect(fs.readFileSync(enginesFile, 'utf8')).toBe(corruptPayload);
    expect(fs.readdirSync(dir).some(f => f.includes('.corrupt-'))).toBe(false);
    expect(() => store.bind('new-codex', { engine: 'codex', accountId: 'a' })).toThrow(BACKUP_FAILED_ERROR);
    expect(fs.readFileSync(enginesFile, 'utf8')).toBe(corruptPayload);

    // Also verify 10-collision exhaustion refuses to overwrite
    denyCopy = false;
    const base = `${enginesFile}.corrupt-${clock}`;
    fs.writeFileSync(base, 'occupied', 'utf8');
    for (let i = 1; i <= 10; i++) fs.writeFileSync(`${base}-${i}`, 'occupied', 'utf8');
    expect(() => store.bind('new-codex', { engine: 'codex', accountId: 'a' })).toThrow(BACKUP_FAILED_ERROR);
    expect(fs.readFileSync(enginesFile, 'utf8')).toBe(corruptPayload);

    // Advance clock so a fresh backup name succeeds -> verified copy created and write proceeds
    clock += 1000;
    store.bind('new-codex', { engine: 'codex', accountId: 'a' });
    const backup = `${enginesFile}.corrupt-${clock}`;
    expect(fs.existsSync(backup)).toBe(true);
    expect(fs.readFileSync(backup, 'utf8')).toBe(corruptPayload);
    const written = JSON.parse(fs.readFileSync(enginesFile, 'utf8')) as Record<string, unknown>;
    expect(written['new-codex']).toEqual({ engine: 'codex', accountId: 'a' });
    expect(written[REBUILT_META_KEY]).toBeTruthy();
  });

  it('treats single malformed entry as corrupt while preserving good entries and supplementing only bad entries from engine DB', () => {
    const dir = makeTempDir();
    const state = openState(path.join(dir, 'state.json'));
    const enginesFile = path.join(dir, 'session-engines.json');
    const engineDbFile = path.join(dir, 'engine-v2.sqlite');

    const mixedRaw = JSON.stringify({
      [REBUILT_META_KEY]: { at: 1699999999000 },
      'good-codex': { engine: 'codex', accountId: 'cx-good' },
      'bad-in-db': 'not-an-object',
      'bad-no-engine': { accountId: 'orphan' },
    });
    fs.writeFileSync(enginesFile, mixedRaw, 'utf8');

    createEngineDb(engineDbFile, [
      {
        id: 'bad-in-db',
        data: {
          sessionId: 'bad-in-db',
          kind: 'chat',
          account: { machine: 'local', type: 'pi', accountId: 'pi-1' },
          native: { kind: 'pi', id: 'pi.jsonl' },
        },
      },
      {
        id: 'unrelated-db',
        data: {
          sessionId: 'unrelated-db',
          kind: 'chat',
          account: { machine: 'local', type: 'agy', accountId: 'ag-1' },
        },
      },
    ]);

    const store = new SessionStore({
      state,
      enginesFile,
      engineDbFile,
      now: () => 1700000002000,
      log: () => {},
      hasClaudeTranscript: () => false,
    });

    // Backup preserved with exact original mixed content
    const backup = `${enginesFile}.corrupt-1700000002000`;
    expect(fs.existsSync(backup)).toBe(true);
    expect(fs.readFileSync(backup, 'utf8')).toBe(mixedRaw);

    // Good entry kept, bad entry supplemented from engine DB, unrecoverable bad entry NOT treated as Claude
    expect(store.binding('good-codex')).toEqual({ engine: 'codex', accountId: 'cx-good' });
    expect(store.binding('bad-in-db')).toEqual({ engine: 'pi', accountId: 'pi-1', nativeId: 'pi.jsonl' });
    expect(store.hasEngineBinding('unrelated-db')).toBe(false);
    expect(store.knownEngineId('bad-no-engine')).toBeUndefined();
    expect(() => store.resolveExistingBinding('bad-no-engine')).toThrow(CORRUPT_BINDING_ERROR);
  });

  it('records incomplete rebuild when engine DB is unreadable, then backfills and persists binding when DB recovers', () => {
    const dir = makeTempDir();
    const state = openState(path.join(dir, 'state.json'));
    const enginesFile = path.join(dir, 'session-engines.json');
    const engineDbFile = path.join(dir, 'engine-v2.sqlite');

    fs.writeFileSync(enginesFile, '{ broken-json', 'utf8');
    fs.writeFileSync(engineDbFile, 'not-a-valid-sqlite-database', 'utf8');

    const store = new SessionStore({
      state,
      enginesFile,
      engineDbFile,
      now: () => 1700000003000,
      log: () => {},
      hasClaudeTranscript: () => false,
    });

    const diskBefore = JSON.parse(fs.readFileSync(enginesFile, 'utf8')) as Record<string, Record<string, unknown>>;
    expect(diskBefore[REBUILT_META_KEY]).toEqual({ at: 1700000003000, dbIncomplete: true });
    expect(store.knownEngineId('late-codex')).toBeUndefined();
    expect(() => store.resolveExistingBinding('late-codex')).toThrow(CORRUPT_BINDING_ERROR);

    // Engine DB becomes readable again with the session record
    fs.unlinkSync(engineDbFile);
    createEngineDb(engineDbFile, [
      {
        id: 'late-codex',
        data: {
          sessionId: 'late-codex',
          kind: 'chat',
          account: { machine: 'local', type: 'codex', accountId: 'cx-late' },
          native: { kind: 'codex', id: 'thr-late' },
        },
      },
    ]);

    // Resolving backfills memory AND persists to session-engines.json so subsequent calls see codex (not claude)
    expect(store.resolveExistingBinding('late-codex')).toEqual({
      engine: 'codex',
      accountId: 'cx-late',
      nativeId: 'thr-late',
    });
    expect(store.binding('late-codex')).toEqual({
      engine: 'codex',
      accountId: 'cx-late',
      nativeId: 'thr-late',
    });
    expect(store.knownEngineId('late-codex')).toBe('codex');
    const diskAfter = JSON.parse(fs.readFileSync(enginesFile, 'utf8')) as Record<string, unknown>;
    expect(diskAfter['late-codex']).toEqual({ engine: 'codex', accountId: 'cx-late', nativeId: 'thr-late' });

    // setConfig after backfill stores codex, not claude
    store.setConfig('late-codex', { model: 'o3', effort: 'high' });
    expect(store.configOf('late-codex')).toEqual({ engine: 'codex', model: 'o3', effort: 'high' });
  });

  it('backfills missing bindings on the next start once the engine DB is readable, without touching existing or Claude-bound sessions', () => {
    const dir = makeTempDir();
    const state = openState(path.join(dir, 'state.json'));
    const enginesFile = path.join(dir, 'session-engines.json');
    const engineDbFile = path.join(dir, 'engine-v2.sqlite');
    const row = (id: string, accountId: string) => ({
      id,
      data: { sessionId: id, kind: 'chat', account: { machine: 'local', type: 'codex', accountId }, native: { kind: 'codex', id: `thr-${id}` } },
    });
    fs.writeFileSync(enginesFile, '{ broken-json', 'utf8');
    fs.writeFileSync(engineDbFile, 'not-a-valid-sqlite-database', 'utf8');
    const open = () => new SessionStore({ state, enginesFile, engineDbFile, now: () => 1700000003500, log: () => {}, hasClaudeTranscript: () => false });

    const first = open();
    first.bind('kept', { engine: 'pi', accountId: 'pi-1' });
    first.bind('moved', { engine: 'claude', accountId: 'cl-1' });

    fs.unlinkSync(engineDbFile);
    createEngineDb(engineDbFile, [row('late', 'cx-1'), row('kept', 'cx-2'), row('moved', 'cx-3')]);

    const second = open();
    const late = { engine: 'codex', accountId: 'cx-1', nativeId: 'thr-late' };
    expect(second.binding('late')).toEqual(late);
    expect(second.binding('kept')).toEqual({ engine: 'pi', accountId: 'pi-1' });
    expect(second.hasEngineBinding('moved')).toBe(false);
    expect(JSON.parse(fs.readFileSync(enginesFile, 'utf8'))).toEqual({
      [REBUILT_META_KEY]: { at: 1700000003500 },
      kept: { engine: 'pi', accountId: 'pi-1' },
      late,
    });
  });

  it('starts and keeps the original when the rebuilt file cannot be written, then persists on the next write', () => {
    const dir = makeTempDir();
    const state = openState(path.join(dir, 'state.json'));
    const enginesFile = path.join(dir, 'session-engines.json');
    fs.writeFileSync(enginesFile, '{ broken-json', 'utf8');
    let blocked = true;
    const logs: string[] = [];
    const store = new SessionStore({
      state,
      enginesFile,
      now: () => 1700000003600,
      log: (m) => logs.push(m),
      fsOps: {
        writeJsonAtomicSync: (file, data) => {
          if (blocked) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
          fs.writeFileSync(file, JSON.stringify(data));
        },
      },
    });
    expect(store.isRebuilt()).toBe(true);
    expect(fs.readFileSync(enginesFile, 'utf8')).toBe('{ broken-json');
    expect(logs.some((m) => m.includes('EBUSY'))).toBe(true);

    blocked = false;
    store.bind('next', { engine: 'pi', accountId: 'pi-1' });
    expect(JSON.parse(fs.readFileSync(enginesFile, 'utf8'))).toEqual({
      [REBUILT_META_KEY]: { at: 1700000003600 },
      next: { engine: 'pi', accountId: 'pi-1' },
    });
  });

  it('rejects unconfirmable rebuilt sessions across real Manager execution entry points while allowing new drafts', async () => {
    const dir = makeTempDir();
    const state = openState(path.join(dir, 'state.json'));
    const enginesFile = path.join(dir, 'session-engines.json');
    fs.writeFileSync(enginesFile, '{ broken-json', 'utf8');

    const sessionStore = new SessionStore({
      state,
      enginesFile,
      now: () => 1700000004000,
      log: () => {},
      hasClaudeTranscript: () => false,
    });
    const dots = new DotState(state);
    const sessions = new Sessions(dots);
    const stops = new StopStore(state);
    const manager = new Manager({
      dual: testDual(),
      dots,
      sessions,
      stops,
      store: state,
      sessionStore,
      deferRecover: true,
    });

    const unknownId = '11111111-1111-4111-8111-111111111111';
    const cwd = dir;

    // List display treats unconfirmable session as unknown (not claude)
    expect(sessionStore.knownEngineId(unknownId)).toBeUndefined();
    expect(sessionStore.binding(unknownId).engine).not.toBe('claude');

    // Execution entry points must go through resolveExistingBinding and refuse to run as claude
    expect(() => manager.engineIdOf(unknownId, cwd)).toThrow(CORRUPT_BINDING_ERROR);
    expect(() => manager.validateSessionConfig(unknownId, { model: 'sonnet', effort: 'medium' }, false)).toThrow(CORRUPT_BINDING_ERROR);
    await expect(manager.fork(unknownId, cwd)).rejects.toThrow(CORRUPT_BINDING_ERROR);
    await expect(manager.rewindSession(unknownId, cwd, 'msg-1', { model: 'sonnet', effort: 'medium' })).rejects.toThrow(CORRUPT_BINDING_ERROR);
    expect(() => manager.validateAccountSwitch(unknownId, 'acc1')).toThrow(CORRUPT_BINDING_ERROR);

    // Restart recovery marks stop reason instead of resuming as claude
    expect(manager['stopUnavailableEngine'](unknownId)).toBe(true);
    expect(stops.get(unknownId)?.reason).toBe(CORRUPT_BINDING_ERROR);

    // New draft session is unaffected
    const draftId = '22222222-2222-4222-8222-222222222222';
    expect(() => manager.createDraft(draftId, cwd, { model: 'sonnet', effort: 'medium' })).not.toThrow();
    expect(sessionStore.knownEngineId(draftId)).toBe('claude');
  });
});
