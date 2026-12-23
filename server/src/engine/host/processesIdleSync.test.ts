// 验证新引擎 RuntimeRegistry.onProcessesIdle 接入 Accounts.onProcessesIdle 后，
// 默认账号所有进程空闲时会补做被推迟的 MCP 同步。全部使用临时目录，不触碰真实配置。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AccountRef } from '@cosyee/shared';
import { Accounts, DEFAULT_ID } from '../../accounts/index.js';
import { setActiveConfigDir } from '../../paths.js';
import { StateStore } from '../../workspaces.js';
import { fakeAdapter } from '../runtime/fake-adapter.js';
import type { RuntimeRegistry } from '../runtime/index.js';
import { createHostTestRegistry } from '../runtime/testing.js';

let tmp: string;
let base: string;
let root: string;
const saved: Record<string, string | undefined> = {};
const cleanups: Array<() => Promise<void> | void> = [];

function writeJson(file: string, data: unknown) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data));
}

function readJson(file: string) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function writeLogin(dir: string, uuid: string, name: string, mcpServers?: Record<string, unknown>) {
  writeJson(path.join(dir, '.credentials.json'), {
    claudeAiOauth: { accessToken: 'tok', refreshToken: 'ref', subscriptionType: 'pro' },
  });
  writeJson(path.join(dir, '.claude.json'), {
    oauthAccount: { accountUuid: uuid, displayName: name, emailAddress: `${name}@x.test` },
    ...(mcpServers ? { mcpServers } : {}),
  });
}

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-idle-sync-'));
  base = path.join(tmp, 'claude');
  root = path.join(tmp, 'accounts');
  fs.mkdirSync(base, { recursive: true });
  for (const k of ['CLAUDE_CONFIG_DIR', 'COSYEE_ACCOUNTS_DIR', 'COSYEE_SUBAGENT_ACCOUNTS_DIR']) {
    saved[k] = process.env[k];
  }
  process.env.CLAUDE_CONFIG_DIR = base;
  process.env.COSYEE_ACCOUNTS_DIR = root;
  process.env.COSYEE_SUBAGENT_ACCOUNTS_DIR = path.join(tmp, 'subagents');
  setActiveConfigDir(null);
});

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    await fn();
  }
  setActiveConfigDir(null);
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  expect(path.dirname(tmp)).toBe(os.tmpdir());
  expect(path.basename(tmp)).toMatch(/^cosyee-idle-sync-/);
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
});

describe('RuntimeRegistry.onProcessesIdle -> Accounts 延迟 MCP 同步', () => {
  it('默认账号最后一个新引擎会话释放后，自动补做被推迟的 MCP 同步', async () => {
    const cwd = path.join(tmp, 'work');
    fs.mkdirSync(cwd, { recursive: true });
    writeLogin(base, 'u-default', 'Main', { alpha: { command: 'node', args: ['alpha.js'] } });

    const wDir = path.join(root, 'ww01');
    writeLogin(wDir, 'u-w', 'Worker');

    const stateFile = path.join(tmp, 'state.json');
    writeJson(stateFile, {
      accounts: {
        list: [{ id: 'ww01', dir: wDir, label: 'Worker', createdAt: 1 }],
        active: null,
        sessions: {},
      },
    });
    const store = new StateStore(stateFile, { file: stateFile + '.sqlite' });
    cleanups.push(async () => {
      try { await store.idle(); } finally { store.closeAccounts(); }
    });

    let registry!: RuntimeRegistry;
    const claudeRef = (accountId: string): AccountRef => ({ machine: 'local', type: 'claude', accountId });
    const countProcesses = (id: string) =>
      registry ? registry.gate.holders(claudeRef(id)).filter(h => h.sessionId !== undefined).length : 0;

    const accounts = new Accounts({
      store,
      running: (id?: string) => id ? countProcesses(id) : countProcesses(DEFAULT_ID) + countProcesses('ww01'),
      processes: (id: string) => countProcesses(id),
      stop: async () => {},
      onChanged: () => {},
    });
    cleanups.push(() => accounts.dispose());

    const fake = fakeAdapter('local');
    const idleCalls: AccountRef[] = [];
    const adapter = {
      ...fake.adapter,
      type: 'claude' as const,
      async accounts() {
        return [
          { ref: claudeRef(DEFAULT_ID), label: 'Main', state: 'ready' as const, isDefault: true, disabled: false },
          { ref: claudeRef('ww01'), label: 'Worker', state: 'ready' as const, isDefault: false, disabled: false },
        ];
      },
    };
    registry = createHostTestRegistry([adapter], {
      database: ':memory:',
      onProcessesIdle: (ref) => {
        idleCalls.push(ref);
        if (ref.type === 'claude') accounts.onProcessesIdle(ref.accountId);
      },
    });
    cleanups.push(() => registry.dispose());

    expect(accounts.dirFor('ww01')).toBe(wDir);
    const engine = await registry.get('claude');
    const mainSession = await engine.open({ cwd, account: claudeRef(DEFAULT_ID) });
    const delegateSession = await engine.open({ cwd, account: claudeRef(DEFAULT_ID), kind: 'delegate' });
    await Promise.all([mainSession.warm(), delegateSession.warm()]);
    expect(countProcesses(DEFAULT_ID)).toBe(2);

    // 默认账号仍有进程在跑：prepare 触发的同步被推迟到 pendingSync
    accounts.prepare('ww01');
    expect(readJson(path.join(wDir, '.claude.json')).mcpServers).toBeUndefined();

    // 仅关闭第一个会话：仍有委派会话进程，不触发补同步
    await mainSession.close();
    expect(countProcesses(DEFAULT_ID)).toBe(1);
    expect(idleCalls).toEqual([]);
    expect(readJson(path.join(wDir, '.claude.json')).mcpServers).toBeUndefined();

    // 关闭最后一个默认账号会话：onProcessesIdle 触发，延迟的 MCP 同步立即补做
    await delegateSession.close();
    expect(countProcesses(DEFAULT_ID)).toBe(0);
    expect(idleCalls).toEqual([claudeRef(DEFAULT_ID)]);
    expect(readJson(path.join(wDir, '.claude.json')).mcpServers).toEqual({
      alpha: { command: 'node', args: ['alpha.js'] },
    });

    // 非默认账号运行期间主文件更新 MCP，该账号最后一个进程归零时同步回自己
    const workerSession = await engine.open({ cwd, account: claudeRef('ww01') });
    await workerSession.warm();
    const masterFile = path.join(base, '.claude.json');
    writeJson(masterFile, {
      ...readJson(masterFile),
      mcpServers: { alpha: { command: 'node', args: ['alpha.js'] }, beta: { command: 'node', args: ['beta.js'] } },
    });
    expect(readJson(path.join(wDir, '.claude.json')).mcpServers.beta).toBeUndefined();

    await workerSession.close();
    expect(readJson(path.join(wDir, '.claude.json')).mcpServers.beta).toEqual({
      command: 'node',
      args: ['beta.js'],
    });
  });
});
