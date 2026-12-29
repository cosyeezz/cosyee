// 账号停用：存储清洗与读写、effectiveDefaultAccount 跳过停用、Claude 账号 list / validateTarget / switchTo / resolve 闸门、
// 全部用临时目录与假 claude 路径，不碰真实的 ~/.claude。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CodexAccounts } from './accounts/codex.js';
import { Accounts, DEFAULT_ID } from './accounts/index.js';
import { setActiveConfigDir } from './paths.js';
import { Mailbox } from './collab/mailbox.js';
import { CollabPeers } from './collab/peers.js';
import { ComponentUpdater } from './components/updater.js';
import { CodexCli } from './delegate/codexCli.js';
import { KiroCli } from './delegate/kirocliCli.js';
import * as proxyRuntime from './proxy/runtime.js';
import { ProxyService } from './proxy/service.js';
import { SessionStore } from './session/store.js';
import { startServer } from './server.js';
import { TransferService } from './tailnet/transfer.js';
import { NetworkService } from './tailnet/watch.js';
import { VaultService } from './vault/index.js';
import { effectiveDefaultAccount, sanitize, sanitizeDisabledAccounts, StateStore } from './workspaces.js';

let tmp: string;
let base: string;
let root: string;
const stores: StateStore[] = [];
let instance: Accounts | undefined;
async function openStore() {
  const store = new StateStore(path.join(tmp, 'state.json'));
  stores.push(store);
  await store.load();
  return store;
}

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-acc-disabled-'));
  base = path.join(tmp, 'claude');
  root = path.join(tmp, 'accounts');
  fs.mkdirSync(base, { recursive: true });
  for (const key of [
    'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'COSYEE_HOME', 'CLAUDE_SECURESTORAGE_CONFIG_DIR',
    'CODEX_HOME', 'DSH_HOME', 'AGY_HOME', 'GEMINI_CLI_HOME', 'ANTIGRAVITY_HOME', 'CODEBUDDY_HOME', 'CODEBUDDY_CONFIG_DIR',
    'KIRO_HOME', 'KIRO_CLI_HOME', 'AWS_CONFIG_FILE', 'AWS_SHARED_CREDENTIALS_FILE', 'PI_HOME', 'PI_CODING_AGENT_DIR',
    'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'XDG_STATE_HOME', 'XDG_RUNTIME_DIR',
    'COSYEE_SUBAGENT_ACCOUNTS_DIR', 'COSYEE_AGY_ACCOUNTS_DIR', 'COSYEE_CODEX_ACCOUNTS_DIR',
    'COSYEE_CODEBUDDY_ACCOUNTS_DIR', 'COSYEE_DSH_ACCOUNTS_DIR', 'COSYEE_PI_ACCOUNTS_DIR', 'COSYEE_KIROCLI_DIR',
  ]) vi.stubEnv(key, path.join(tmp, key));
  vi.stubEnv('CLAUDE_CONFIG_DIR', base);
  vi.stubEnv('COSYEE_ACCOUNTS_DIR', root);
  setActiveConfigDir(null);
});

afterEach(async () => {
  instance?.dispose();
  instance = undefined;
  for (const store of stores.splice(0)) {
    try { await store.idle(); } finally { store.closeAccounts(); }
  }
  setActiveConfigDir(null);
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
});

const writeJson = (f: string, j: unknown) => {
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, JSON.stringify(j));
};

function loginFiles(dir: string, uuid: string, name: string) {
  writeJson(path.join(dir, '.credentials.json'), { claudeAiOauth: { accessToken: 'a', refreshToken: 'r', subscriptionType: 'pro' } });
  writeJson(path.join(dir, '.claude.json'), { oauthAccount: { accountUuid: uuid, displayName: name, emailAddress: `${name}@x.test` } });
}

/** 默认账号 + 两个已登录的 Claude 订阅账号（w1 / w2） */
async function seedAccounts() {
  const store = await openStore();
  // 生产启动时先给已有账号填运行位置再建账号管理器；没有位置的账号不会成为当前账号。
  store.accountDb.setPlace({ family: 'claude', id: DEFAULT_ID }, 'host');
  loginFiles(base, 'u-default', 'Main');
  for (const [id, n] of [['work0001', 1], ['work0002', 2]] as const) {
    const dir = path.join(root, id);
    loginFiles(dir, `u-${id}`, `W${n}`);
    store.accountDb.write([{ op: 'add', family: 'claude', account: { id, label: '', dir, createdAt: n } }]);
  }
  await store.accountDb.directoriesReady();
  for (const id of [DEFAULT_ID, 'work0001', 'work0002']) {
    const key = { family: 'claude' as const, id };
    store.accountDb.write([{ op: 'observe', key, generation: store.accountDb.get(key)!.generation,
      value: { at: Date.now(), login: { status: 'loggedIn' } } }]);
  }
  return store;
}

async function makeAccounts() {
  const store = await seedAccounts();
  const sessionStore = new SessionStore({ state: store, enginesFile: path.join(tmp, 'session-engines.json') });
  const accounts = new Accounts({
    store,
    running: () => 0,
    processes: () => 0,
    stop: async () => {},
    onChanged: () => {},
    spawnLogin: () => {
      throw new Error('不应登录');
    },
    boundAccount: (id) => sessionStore.boundClaudeAccount(id),
    boundClaudeAccountIds: () => sessionStore.boundClaudeAccountIds(),
  });
  sessionStore.setClaudeAccountChecker((id) => accounts.isAccountAvailable(id));
  instance = accounts;
  accounts.init();
  return { store, accounts, sessionStore };
}

describe('存储：disabledAccounts 清洗与读写', () => {
  it('sanitize 只留合法族与合法 id 并去重；setAccountDisabled 落盘，clearAccountDisabled 幂等', async () => {
    const legacy = sanitize({
      disabledAccounts: {
        claude: ['default', 'abcd1234', 'abcd1234', 'BAD!', 3],
        agy: 'abcd1234',
        bogus: ['abcd1234'],
        codex: [],
        pi: ['pppp1111'],
      },
    });
    expect(legacy.disabledAccounts).toEqual({ claude: ['default', 'abcd1234'], pi: ['pppp1111'] });
    expect(sanitizeDisabledAccounts(null)).toEqual({});
    const store = await openStore();
    expect(store.accountDb.legacyFields().disabledAccounts).toEqual({});
    store.accountDb.write([
      { op: 'add', family: 'claude', account: { id: 'abcd1234', label: '', dir: path.join(root, 'abcd1234'), createdAt: 1 } },
      { op: 'add', family: 'agy', account: { id: 'gggg1111', label: '', dir: path.join(tmp, 'gggg1111'), createdAt: 2 } },
      { op: 'add', family: 'pi', account: { id: 'pppp1111', label: '', dir: path.join(tmp, 'pppp1111'), createdAt: 3, provider: 'test', authType: 'oauth' } },
      { op: 'patch', key: { family: 'claude', id: DEFAULT_ID }, patch: { disabled: true } },
      { op: 'patch', key: { family: 'claude', id: 'abcd1234' }, patch: { disabled: true } },
      { op: 'patch', key: { family: 'pi', id: 'pppp1111' }, patch: { disabled: true } },
    ]);

    expect(store.isAccountDisabled('claude', 'abcd1234')).toBe(true);
    expect(store.isAccountDisabled('agy', 'abcd1234')).toBe(false);
    expect(store.setAccountDisabled('agy', 'gggg1111', true)).toBe(true);
    expect(store.setAccountDisabled('agy', 'gggg1111', true)).toBe(false);
    expect(store.setAccountDisabled('pi', 'pppp1111', false)).toBe(true);
    expect(store.accountDb.legacyFields().disabledAccounts.pi).toBeUndefined();
    await store.idle();
    store.closeAccounts();
    const reloaded = await openStore();
    expect(reloaded.accountDb.legacyFields().disabledAccounts).toEqual({ claude: ['default', 'abcd1234'].sort(), agy: ['gggg1111'] });

    expect(reloaded.clearAccountDisabled('agy', 'gggg1111')).toBe(true);
    expect(reloaded.clearAccountDisabled('agy', 'gggg1111')).toBe(false);
    expect(reloaded.accountDb.legacyFields().disabledAccounts.agy).toBeUndefined();
  });

  it('effectiveDefaultAccount：配置的默认停用了不认，回退跳过停用账号，全停用返回 null', () => {
    const items = [
      { id: 'a', loggedIn: true, disabled: true },
      { id: 'b', loggedIn: false },
      { id: 'c', loggedIn: true },
    ];
    expect(effectiveDefaultAccount('a', items)).toBe('c');
    expect(effectiveDefaultAccount(undefined, items)).toBe('c');
    expect(effectiveDefaultAccount('b', items)).toBe('b');
    expect(effectiveDefaultAccount('a', [{ id: 'a', disabled: true }])).toBeNull();
  });
});

describe('Claude 账号：停用闸门', () => {
  it('list 带 disabled 且不当委派默认；validateTarget / setDefaultAccount / setSubagentClaude 拒绝；失效绑定拒绝执行，未绑定会话跟随 active；移除清停用记录', async () => {
    const { store, accounts, sessionStore } = await makeAccounts();
    sessionStore.bind('s-bound', { engine: 'claude', accountId: 'work0001' });
    expect(accounts.resolve('s-bound').id).toBe('work0001');
    store.accountDb.write([
      { op: 'delegate', group: 'claude', id: 'work0001' },
      { op: 'patch', key: { family: 'claude', id: 'work0001' }, patch: { disabled: true } },
    ]);

    const l = accounts.list().list;
    expect(l.map((a) => a.id)).toEqual([DEFAULT_ID, 'work0001', 'work0002']);
    expect(l.find((a) => a.id === 'work0001')).toMatchObject({ disabled: true, loggedIn: true });
    expect(l.find((a) => a.id === 'work0001')!.delegateDefault).toBeUndefined();
    expect(l.find((a) => a.id === DEFAULT_ID)!.delegateDefault).toBe(true);
    expect((await accounts.listAsync()).list.find((a) => a.id === 'work0001')!.disabled).toBe(true);

    expect(accounts.validateTarget('work0001')).toEqual({ ok: false, code: 400, error: '该账号已停用' });
    expect(accounts.validateTarget('work0002').ok).toBe(true);
    expect(() => accounts.setDefaultAccount('work0001')).toThrow('该账号已停用');
    expect(accounts.activeId()).toBe(DEFAULT_ID);
    expect(() => accounts.setSubagentClaude('work0001')).toThrow('账号已停用');

    // 只有未绑定会话可跟随 active；停用不能悄悄把已有绑定切到其他身份。
    expect(() => sessionStore.bind('s-bound', { engine: 'claude', accountId: 'work0001' })).toThrow('会话账号不可用，请重新选择账号');
    expect(() => accounts.resolve('s-bound')).toThrow('会话账号不可用，请重新选择账号');
    expect(accounts.sessionAccountState('s-bound')).toEqual({ id: 'work0001', missing: true });
    expect(accounts.resolve('s-free').id).toBe(DEFAULT_ID);
    sessionStore.bind('s-ok', { engine: 'claude', accountId: 'work0002' });
    expect(accounts.resolve('s-ok').id).toBe('work0002');

    await accounts.remove('work0001');
    expect(accounts.boundAccount('s-bound')).toBe('work0001');
    expect(() => accounts.resolve('s-bound')).toThrow('会话账号不可用，请重新选择账号');
    expect(store.isAccountDisabled('claude', 'work0001')).toBe(false);
  });
});

describe('停用账号的委派候选池', () => {
  it('GET /api/subagents 的 accounts 里没有停用的 Claude 账号', async () => {
    const store = await seedAccounts();
    store.accountDb.write([{ op: 'patch', key: { family: 'claude', id: 'work0001' }, patch: { disabled: true } }]);
    await store.idle();
    store.closeAccounts();

    // 保留真实候选池与 HTTP 组装，不启动网关、自动任务、跨机同步或 CLI 版本探测。
    vi.stubEnv('PATH', tmp);
    vi.spyOn(Accounts.prototype, 'observeStatus').mockResolvedValue(false);
    vi.spyOn(CodexAccounts.prototype, 'observeLocalLogin').mockResolvedValue(undefined);
    vi.spyOn(ProxyService.prototype, 'start').mockResolvedValue(undefined);
    vi.spyOn(ProxyService.prototype, 'stop').mockResolvedValue(undefined);
    vi.spyOn(proxyRuntime, 'waitProxyReady').mockReturnValue(new Promise<void>(() => {}));
    vi.spyOn(VaultService.prototype, 'start').mockResolvedValue(undefined);
    vi.spyOn(NetworkService.prototype, 'start').mockImplementation(() => {});
    vi.spyOn(TransferService.prototype, 'start').mockImplementation(() => {});
    vi.spyOn(CollabPeers.prototype, 'start').mockImplementation(() => {});
    vi.spyOn(Mailbox.prototype, 'start').mockImplementation(() => {});
    vi.spyOn(CodexCli.prototype, 'prefetchVersion').mockImplementation(() => {});
    vi.spyOn(KiroCli.prototype, 'prefetchVersion').mockImplementation(() => {});
    vi.spyOn(ComponentUpdater.prototype, 'list').mockResolvedValue({ list: [] });
    const srv = await startServer({
      host: '127.0.0.1', port: 0, webDist: null, stateFile: path.join(tmp, 'state.json'),
      claudePath: path.join(tmp, 'no-such-claude'), cliModels: false, fetchCliModels: async () => null,
    });
    try {
      const r = await fetch(`http://127.0.0.1:${srv.port}/api/subagents`);
      expect(r.status).toBe(200);
      const st = (await r.json()) as { accounts: { id: string; group?: string }[] };
      const claudeIds = st.accounts.filter((a) => a.group === 'claude').map((a) => a.id);
      expect(claudeIds).toContain('work0002');
      expect(claudeIds).not.toContain('work0001');
    } finally {
      await srv.stop();
    }
  }, 30_000);
});
