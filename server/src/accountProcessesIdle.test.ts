import { testSessionStore } from './engine/testing/testDual.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Manager } from './claude/manager.js';
import { DotState } from './state.js';
import { StateStore } from './workspaces.js';
import { fakeMainHost } from './engine/testing/fakeMain.js';

const SID = '33333333-3333-4333-8333-333333333333';

describe('runner 退出 -> accounts.onProcessesIdle', () => {
  let dir: string;
  let store: StateStore;
  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-idle-'));
    for (const key of [
      'HOME', 'USERPROFILE', 'COSYEE_HOME', 'CLAUDE_CONFIG_DIR', 'COSYEE_ACCOUNTS_DIR', 'COSYEE_SUBAGENT_ACCOUNTS_DIR',
      'APPDATA', 'LOCALAPPDATA', 'CLAUDE_SECURESTORAGE_CONFIG_DIR', 'CODEX_HOME', 'DSH_HOME', 'PI_HOME', 'PI_CODING_AGENT_DIR',
      'AGY_HOME', 'GEMINI_CLI_HOME', 'ANTIGRAVITY_HOME', 'CODEBUDDY_HOME', 'CODEBUDDY_CONFIG_DIR', 'KIRO_HOME', 'KIRO_CLI_HOME',
      'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'XDG_STATE_HOME', 'XDG_RUNTIME_DIR',
      'COSYEE_AGY_ACCOUNTS_DIR', 'COSYEE_CODEX_ACCOUNTS_DIR', 'COSYEE_CODEBUDDY_ACCOUNTS_DIR',
      'COSYEE_DSH_ACCOUNTS_DIR', 'COSYEE_PI_ACCOUNTS_DIR', 'COSYEE_KIROCLI_DIR',
    ]) {
      vi.stubEnv(key, path.join(dir, key));
    }
    store = new StateStore(path.join(dir, 'state.json'));
    await store.load();
  });
  afterEach(async () => {
    try { await store.idle(); } finally { store.closeAccounts(); }
    vi.unstubAllEnvs();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  });

  function setup(onProcessesIdle: (id: string) => void, accountId = 'acc7') {
    const dots = new DotState(store);
    const m = new Manager({ sessionStore: testSessionStore(), dual: fakeMainHost().dual, dots, delegateBackends: {}, accounts: { onProcessesIdle, resolve: () => ({ id: accountId, dir: null }), prepare: () => {} } } as never) as any;
    m.cwdOf.set(SID, dir);
    const runner = m.createRunner(SID, dir, false, { model: 'sonnet', effort: 'medium' }, false);
    m.runners.set(SID, runner);
    return { m, runner };
  }

  it('退出后以该 runner 的 accountId 调用，且 runners 已先移除', () => {
    const calls: { id: string; stillRegistered: boolean }[] = [];
    const ref: { m?: any } = {};
    const { m, runner } = setup((id) => calls.push({ id, stillRegistered: ref.m.runners.has(SID) }));
    ref.m = m;
    runner.hooks.onExit();
    expect(calls).toEqual([{ id: 'acc7', stillRegistered: false }]);
  });

  it('已被同会话新进程替换的旧 runner 退出同样通知（账号进程数以进程为准）', () => {
    const calls: string[] = [];
    const { m, runner } = setup((id) => calls.push(id), 'old1');
    m.runners.set(SID, { accountId: 'new1', alive: false });
    runner.hooks.onExit();
    expect(calls).toEqual(['old1']);
    expect(m.runners.has(SID)).toBe(true);
  });

  it('shuttingDown 期间不通知；回调抛错被吞掉', () => {
    const calls: string[] = [];
    const a = setup((id) => calls.push(id));
    a.m.shuttingDown = true;
    a.runner.hooks.onExit();
    expect(calls).toEqual([]);

    const b = setup(() => { throw new Error('boom'); });
    expect(() => b.runner.hooks.onExit()).not.toThrow();
  });
});
