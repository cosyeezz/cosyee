// GET /api/usage?engine=：支持显式指定主代理引擎（用于未落盘的新会话草稿与跨引擎账号联动）
import dgram from 'node:dgram';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { UsageInfo } from '@cosyee/shared';
import type { RunningServer } from './server.js';

const agyCalls: Array<string | null> = [];
const claudeCalls: Array<string | null> = [];
const codexCalls: string[] = [];

const blocked = vi.hoisted(() => vi.fn((operation: string): never => {
  throw new Error(`用量测试禁止${operation}`);
}));

vi.mock('node:child_process', async importOriginal => {
  const original = await importOriginal<typeof import('node:child_process')>();
  const reject = () => blocked('启动外部命令');
  // Windows 浏览器模块导入时会查询系统语言，模拟注册表无结果。
  const execFileSync = (cmd: string, args?: string[]) => {
    if (cmd === 'reg' && args?.[0]?.toLowerCase() === 'query') return '';
    return reject();
  };
  const methods = { spawn: reject, exec: reject, execFile: reject, spawnSync: reject, execSync: reject, execFileSync, fork: reject };
  return { ...original, ...methods, default: { ...original, ...methods } };
});

vi.mock('./usage.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./usage.js')>();
  return {
    ...actual,
    fetchUsage: vi.fn(async (dir: string | null): Promise<UsageInfo | null> => {
      claudeCalls.push(dir);
      const percent = dir && path.basename(dir) === 'work1' ? 42 : 7;
      return { at: Date.now(), limits: [{ kind: 'session', percent, severity: 'normal', resetsAt: Date.now() + 3_600_000 }] };
    }),
    fetchAgyUsage: vi.fn(async (dir: string | null): Promise<UsageInfo | null> => {
      agyCalls.push(dir);
      const base = dir ? path.basename(dir) : '';
      const percent = base === 'agy2' ? 80 : 30;
      return { at: Date.now(), limits: [{ kind: 'session', model: 'Gemini', percent, severity: 'normal', resetsAt: Date.now() + 3_600_000 }] };
    }),
  };
});

vi.mock('./delegate/codex.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./delegate/codex.js')>();
  return {
    ...actual,
    resolveCodexInfo: vi.fn(() => ({
      execPath: 'fake-codex',
      rawPath: 'fake-codex',
      installKind: 'custom' as const,
    })),
  };
});

let tmp: string;
let srv: RunningServer;

function isolate() {
  for (const key of Object.keys(process.env)) {
    if (/^(COSYEE|CLAUDE|ANTHROPIC|CODEX|OPENAI|AGY|GEMINI|GOOGLE|AWS|KIRO|CODEBUDDY|PI|DSH|XDG)_|^(HTTPS?|ALL)_PROXY$/i.test(key)) {
      vi.stubEnv(key, undefined);
    }
  }
  for (const key of [
    'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'TMP', 'TEMP', 'TMPDIR', 'PATH', 'COSYEE_HOME',
    'CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'DSH_HOME', 'PI_HOME', 'PI_CODING_AGENT_DIR', 'AGY_HOME', 'ANTIGRAVITY_HOME',
    'GEMINI_HOME', 'GEMINI_CLI_HOME', 'KIRO_HOME', 'KIROCLI_HOME', 'KIRO_CLI_HOME', 'WORKBUDDY_HOME',
    'CODEBUDDY_HOME', 'CODEBUDDY_CONFIG_DIR', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'XDG_STATE_HOME', 'XDG_RUNTIME_DIR',
    'COSYEE_SUBAGENT_ACCOUNTS_DIR', 'COSYEE_CODEBUDDY_ACCOUNTS_DIR', 'COSYEE_DSH_ACCOUNTS_DIR', 'COSYEE_PI_ACCOUNTS_DIR', 'COSYEE_KIROCLI_DIR',
  ]) {
    const dir = path.join(tmp, key);
    fs.mkdirSync(dir);
    vi.stubEnv(key, dir);
  }
  vi.stubEnv('CLAUDE_SECURESTORAGE_CONFIG_DIR', process.env.CLAUDE_CONFIG_DIR);
  vi.stubEnv('COSYEE_ACCOUNTS_DIR', path.join(tmp, 'accounts'));
  vi.stubEnv('COSYEE_AGY_ACCOUNTS_DIR', path.join(tmp, 'agy-accounts'));
  vi.stubEnv('COSYEE_CODEX_ACCOUNTS_DIR', path.join(tmp, 'codex-accounts'));
  vi.stubEnv('COSYEE_NO_PRICING_FETCH', '1');
  vi.stubEnv('COSYEE_NO_UPSTREAM_FETCH', '1');

  // 只放行本夹具启动后分配的端口；不跟随重定向，也不允许其他回环服务。
  const localFetch = globalThis.fetch;
  vi.stubGlobal('fetch', (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    if (!srv || typeof input !== 'string' || !input.startsWith(`http://127.0.0.1:${srv.port}/api/usage?`)) {
      return blocked('其他 HTTP 请求');
    }
    return localFetch(input, { ...init, redirect: 'error' });
  });
  const connect = net.Socket.prototype.connect;
  vi.spyOn(net.Socket.prototype, 'connect').mockImplementation(function (this: net.Socket, ...args: unknown[]) {
    const options: unknown = Array.isArray(args[0]) ? args[0][0] : args[0];
    if (!srv || !options || typeof options !== 'object' || ('path' in options && options.path != null) ||
        !('host' in options) || options.host !== '127.0.0.1' || !('port' in options) || Number(options.port) !== srv.port) {
      return blocked('其他连接');
    }
    return Reflect.apply(connect, this, args);
  });
  vi.spyOn(dgram, 'createSocket').mockImplementation(() => blocked('UDP'));
  vi.spyOn(process, 'kill').mockImplementation(() => blocked('操作进程'));
}

async function mockStartup() {
  const { KiroEngine, KiroService } = await import('./kiro/index.js');
  const { ComponentUpdater } = await import('./components/updater.js');
  const { ProxyService } = await import('./proxy/service.js');
  const { CheckinService } = await import('./checkin/service.js');
  const { Manager } = await import('./claude/manager.js');
  vi.spyOn(KiroEngine.prototype, 'maybeAutoInstall').mockImplementation(() => {});
  vi.spyOn(KiroService.prototype, 'init').mockImplementation(() => {});
  vi.spyOn(ComponentUpdater.prototype, 'list').mockResolvedValue({ list: [] });
  vi.spyOn(ComponentUpdater.prototype, 'status').mockRejectedValue(new Error('无测试组件'));
  vi.spyOn(ComponentUpdater.prototype, 'start').mockImplementation(() => {});
  vi.spyOn((await import('./delegate/codexCli.js')).CodexCli.prototype, 'prefetchVersion').mockImplementation(() => {});
  vi.spyOn((await import('./delegate/kirocliCli.js')).KiroCli.prototype, 'prefetchVersion').mockImplementation(() => {});
  vi.spyOn(ProxyService.prototype, 'start').mockResolvedValue(undefined);
  vi.spyOn(ProxyService.prototype, 'stop').mockResolvedValue(undefined);
  // 不放行代理就绪后的自动任务；账号服务本地登录播种不依赖全局调度器。
  vi.spyOn(await import('./proxy/runtime.js'), 'waitProxyReady').mockReturnValue(new Promise<void>(() => {}));
  vi.spyOn((await import('./vault/index.js')).VaultService.prototype, 'start').mockResolvedValue(undefined);
  vi.spyOn((await import('./tailnet/watch.js')).NetworkService.prototype, 'start').mockImplementation(() => {});
  vi.spyOn((await import('./tailnet/transfer.js')).TransferService.prototype, 'start').mockImplementation(() => {});
  vi.spyOn((await import('./collab/peers.js')).CollabPeers.prototype, 'start').mockImplementation(() => {});
  vi.spyOn((await import('./collab/mailbox.js')).Mailbox.prototype, 'start').mockImplementation(() => {});
  vi.spyOn(await import('./evolve/userAssets.js'), 'syncUserAssets').mockReturnValue({ copied: [], updated: [], pending: [], removed: [] });
  vi.spyOn(await import('./evolve/skill.js'), 'watchSkillAssets').mockReturnValue(() => {});
  vi.spyOn((await import('./evolve/service.js')).EvolveService.prototype, 'startUpstreamCheck').mockImplementation(() => {});
  vi.spyOn(Manager.prototype, 'startRecovery').mockImplementation(() => {});
  vi.spyOn(Manager.prototype, 'recoverInterruptedDelegates').mockImplementation(() => {});
  vi.spyOn((await import('./pricing.js')).PricingService.prototype, 'start').mockImplementation(() => {});
  vi.spyOn(CheckinService.prototype, 'start').mockImplementation(() => {});
  vi.spyOn(CheckinService.prototype, 'onAccountsChanged').mockImplementation(() => {});
  vi.spyOn((await import('./scheduler/index.js')).scheduler, 'start').mockImplementation(() => {});
  vi.spyOn((await import('./accounts/account-collector.js')).AccountCollector.prototype, 'start').mockImplementation(() => {});
}

beforeAll(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-usage-engine-'));
  isolate();
  // 服务模块可能在导入时读取 HOME，必须晚于隔离。
  const { startServer } = await import('./server.js');
  const { CodexPool } = await import('./delegate/codexAppServer.js');
  const { readAuthJsonMeta } = await import('./accounts/codex-status.js');
  const { accountUseCount } = await import('./accounts/account-purge.js');
  await mockStartup();

  const work1Dir = path.join(tmp, 'accounts', 'work1');
  const agy1Dir = path.join(tmp, 'agy-accounts', 'agy1');
  const agy2Dir = path.join(tmp, 'agy-accounts', 'agy2');
  const cdx1Dir = path.join(tmp, 'codex-accounts', 'cdx1');
  const cdx2Dir = path.join(tmp, 'codex-accounts', 'cdx2');
  const cdxApiDir = path.join(tmp, 'codex-accounts', 'cdxapi');
  for (const d of [work1Dir, agy1Dir, agy2Dir, cdx1Dir, cdx2Dir, cdxApiDir]) {
    fs.mkdirSync(d, { recursive: true });
  }
  // 旧状态只描述账号；启动时由各族真实登录读取器从临时文件捕获不同身份。
  for (const [dir, id] of [[process.env.CLAUDE_CONFIG_DIR!, 'default'], [work1Dir, 'work1']] as const) {
    fs.writeFileSync(path.join(dir, '.credentials.json'), JSON.stringify({
      claudeAiOauth: { accessToken: 'synthetic-access', refreshToken: 'synthetic-refresh', subscriptionType: 'pro' },
    }));
    fs.writeFileSync(path.join(dir, '.claude.json'), JSON.stringify({
      oauthAccount: { accountUuid: `synthetic-${id}`, displayName: id, emailAddress: `${id}@example.invalid` },
    }));
  }
  for (const dir of [agy1Dir, agy2Dir]) {
    fs.writeFileSync(path.join(dir, 'antigravity-oauth-token'), JSON.stringify({
      token: { access_token: 'synthetic-access', refresh_token: 'synthetic-refresh', token_type: 'Bearer' },
      auth_method: 'oauth', id_token_email: `${path.basename(dir)}@example.invalid`,
    }));
  }
  for (const dir of [cdx1Dir, cdx2Dir]) {
    const id = path.basename(dir);
    const claims = Buffer.from(JSON.stringify({
      email: `${id}@example.invalid`,
      'https://api.openai.com/auth': { chatgpt_account_id: `synthetic-${id}`, chatgpt_plan_type: 'plus' },
    })).toString('base64url');
    fs.writeFileSync(path.join(dir, 'auth.json'), JSON.stringify({
      auth_mode: 'chatgpt', tokens: { id_token: `e30.${claims}.sig`, access_token: 'synthetic-access', refresh_token: 'synthetic-refresh' },
    }));
  }
  // Codex API 账号（auth_mode = apikey -> accountKind === 'api'）
  fs.writeFileSync(path.join(cdxApiDir, 'auth.json'), JSON.stringify({ auth_mode: 'apikey', OPENAI_API_KEY: 'sk-test' }));
  // 预设一条绑定到 agy/agy2 的已有会话，验证跨引擎传 engineHint 时不串用旧引擎的 binding.accountId
  fs.writeFileSync(
    path.join(process.env.COSYEE_HOME!, 'session-engines.json'),
    JSON.stringify({
      'sess-agy-bound': { engine: 'agy', accountId: 'agy2' },
      'sess-retired': { engine: 'retired', accountId: 'work1', nativeId: 'native' },
    }),
  );

  vi.spyOn(CodexPool.prototype, 'readAccount').mockImplementation(async ({ account }) => {
    const meta = account?.dir && readAuthJsonMeta(account.dir);
    if (!meta || (meta.authMode !== 'apiKey' && meta.authMode !== 'chatgpt')) throw new Error('缺少合成 Codex 凭据');
    return {
      requiresOpenaiAuth: false,
      account: { type: meta.authMode, email: meta.email, planType: meta.planType },
    };
  });
  vi.spyOn(CodexPool.prototype, 'readRateLimitsRaw').mockImplementation(async (o) => {
    const id = o.account?.id ?? 'default';
    codexCalls.push(id);
    const usedPercent = id === 'cdx2' ? 65 : 15;
    return {
      rateLimits: {
        limitId: 'codex',
        primary: { usedPercent, windowDurationMins: 300, resetsAt: 1893456000 },
        planType: 'plus',
      },
    };
  });

  const stateFile = path.join(tmp, 'state.json');
  fs.writeFileSync(stateFile, JSON.stringify({
    accounts: { list: [{ id: 'work1', label: '工作', dir: work1Dir, createdAt: 1 }], active: null, sessions: {} },
    agyAccounts: {
      list: [
        { id: 'agy1', label: 'Agy1', dir: agy1Dir, createdAt: 1 },
        { id: 'agy2', label: 'Agy2', dir: agy2Dir, createdAt: 2 },
      ],
      active: 'agy1',
    },
    codexAccounts: {
      list: [
        { id: 'cdx1', label: 'Cdx1', dir: cdx1Dir, createdAt: 1 },
        { id: 'cdx2', label: 'Cdx2', dir: cdx2Dir, createdAt: 2 },
        { id: 'cdxapi', label: 'CdxAPI', dir: cdxApiDir, createdAt: 3 },
      ],
      active: 'cdx1',
    },
  }));
  srv = await startServer({
    host: '127.0.0.1', port: 0, webDist: null, stateFile,
    claudePath: path.join(tmp, 'absent-claude'), cliModels: false, fetchCliModels: async () => null,
  });
  const db = srv.store.accountDb;
  await vi.waitFor(() => {
    for (const [family, ids] of [
      ['claude', ['default', 'work1']], ['agy', ['agy1', 'agy2']], ['codex', ['cdx1', 'cdx2', 'cdxapi']],
    ] as const) {
      for (const id of ids) {
        const key = { family, id };
        expect(db.get(key)?.observation?.login?.status).toBe('loggedIn');
        expect(accountUseCount(db, key, 'collection')).toBe(0);
      }
    }
  });
});

beforeEach(() => {
  agyCalls.length = 0;
  claudeCalls.length = 0;
  codexCalls.length = 0;
});

afterAll(async () => {
  try {
    await srv?.stop();
    // 后台任务即使自行捕获错误，也不能掩盖越界尝试。
    expect(blocked).not.toHaveBeenCalled();
  } finally {
    srv?.store.closeAccounts();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    if (tmp) fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
});

const getJson = async (q: string) => {
  const r = await fetch(`http://127.0.0.1:${srv.port}/api/usage${q}`);
  return { status: r.status, body: (await r.json()) as UsageInfo | null };
};

describe('GET /api/usage?engine=', () => {
  it.each(['', '&engine=claude&account=work1', '&engine=agy', '&engine=codex', '&engine=pi'])(
    '未知绑定不使用提示或默认账号查询额度 %s', async hint => {
      expect(await getJson(`?session=sess-retired&refresh=1${hint}`)).toEqual({ status: 200, body: null });
      expect(claudeCalls).toEqual([]);
      expect(agyCalls).toEqual([]);
      expect(codexCalls).toEqual([]);
    },
  );

  it('草稿未绑定 session + engine=agy：不传 account 走默认 Agy 账号，传 account 走指定 Agy 账号', async () => {
    const def = await getJson('?session=draft-agy-1&engine=agy');
    expect(def.status).toBe(200);
    expect(def.body?.limits[0]?.percent).toBe(30);

    const picked = await getJson('?session=draft-agy-1&engine=agy&account=agy2');
    expect(picked.status).toBe(200);
    expect(picked.body?.limits[0]?.percent).toBe(80);
    expect(claudeCalls).toHaveLength(0);
  });

  it('草稿未绑定 session + engine=codex：走默认/指定订阅账号，API 账号返回 null 且不调 rateLimits', async () => {
    const def = await getJson('?session=draft-cdx-1&engine=codex');
    expect(def.status).toBe(200);
    expect(def.body?.limits[0]?.percent).toBe(15);

    const picked = await getJson('?session=draft-cdx-1&engine=codex&account=cdx2');
    expect(picked.status).toBe(200);
    expect(picked.body?.limits[0]?.percent).toBe(65);

    codexCalls.length = 0;
    const apiAcc = await getJson('?session=draft-cdx-1&engine=codex&account=cdxapi');
    expect(apiAcc.status).toBe(200);
    expect(apiAcc.body).toBeNull();
    expect(codexCalls).toHaveLength(0);
  });

  it('草稿未绑定 session + engine=pi：直接返回 null，不落入 Claude 默认账号', async () => {
    const res = await getJson('?session=draft-pi-1&engine=pi');
    expect(res.status).toBe(200);
    expect(res.body).toBeNull();
    expect(claudeCalls).toHaveLength(0);
  });

  it('草稿未绑定 session + engine=claude：传指定 account 走指定账号，不传走默认账号', async () => {
    const picked = await getJson('?session=draft-claude-1&engine=claude&account=work1');
    expect(picked.status).toBe(200);
    expect(picked.body?.limits[0]?.percent).toBe(42);

    const def = await getJson('?session=draft-claude-1&engine=claude');
    expect(def.status).toBe(200);
    expect(def.body?.limits[0]?.percent).toBe(7);
  });

  it('非法 engine 参数会被忽略，回退按会话绑定/Claude 解析', async () => {
    const bound = await getJson('?session=sess-agy-bound&engine=invalid-engine');
    expect(bound.status).toBe(200);
    expect(bound.body?.limits[0]?.percent).toBe(80);
  });

  it('显式 engine 与已有会话绑定引擎不一致时，不串用旧引擎的 binding.accountId', async () => {
    const res = await getJson('?session=sess-agy-bound&engine=codex');
    expect(res.status).toBe(200);
    expect(res.body?.limits[0]?.percent).toBe(15);
  });
});
