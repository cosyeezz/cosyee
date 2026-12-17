// GET /api/usage?engine=：支持显式指定主代理引擎（用于未落盘的新会话草稿与跨引擎账号联动）
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { UsageInfo } from '@cosyee/shared';

const agyCalls: Array<string | null> = [];
const claudeCalls: Array<string | null> = [];
const codexCalls: string[] = [];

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

import { CodexPool } from './delegate/codexAppServer.js';
import { type RunningServer, startServer } from './server.js';

let tmp: string;
let srv: RunningServer;
const saved: Record<string, string | undefined> = {};

beforeAll(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-usage-engine-'));
  for (const k of ['CLAUDE_CONFIG_DIR', 'COSYEE_HOME']) saved[k] = process.env[k];
  process.env.CLAUDE_CONFIG_DIR = path.join(tmp, 'claude');
  process.env.COSYEE_HOME = path.join(tmp, 'home');
  fs.mkdirSync(process.env.CLAUDE_CONFIG_DIR, { recursive: true });
  fs.mkdirSync(process.env.COSYEE_HOME, { recursive: true });

  const work1Dir = path.join(tmp, 'accounts', 'work1');
  const agy1Dir = path.join(tmp, 'agy-accounts', 'agy1');
  const agy2Dir = path.join(tmp, 'agy-accounts', 'agy2');
  const cdx1Dir = path.join(tmp, 'codex-accounts', 'cdx1');
  const cdx2Dir = path.join(tmp, 'codex-accounts', 'cdx2');
  const cdxApiDir = path.join(tmp, 'codex-accounts', 'cdxapi');
  for (const d of [work1Dir, agy1Dir, agy2Dir, cdx1Dir, cdx2Dir, cdxApiDir]) {
    fs.mkdirSync(d, { recursive: true });
  }
  // Codex API 账号（auth_mode = apikey -> accountKind === 'api'）
  fs.writeFileSync(path.join(cdxApiDir, 'auth.json'), JSON.stringify({ auth_mode: 'apikey', OPENAI_API_KEY: 'sk-test' }));
  // 预设一条绑定到 agy/agy2 的已有会话，验证跨引擎传 engineHint 时不串用旧引擎的 binding.accountId
  fs.writeFileSync(
    path.join(process.env.COSYEE_HOME, 'session-engines.json'),
    JSON.stringify({
      'sess-agy-bound': { engine: 'agy', accountId: 'agy2' },
      'sess-retired': { engine: 'retired', accountId: 'work1', nativeId: 'native' },
    }),
  );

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
  srv = await startServer({ port: 0, webDist: null, stateFile });
});

beforeEach(() => {
  agyCalls.length = 0;
  claudeCalls.length = 0;
  codexCalls.length = 0;
});

afterAll(async () => {
  vi.restoreAllMocks();
  await srv.stop();
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  fs.rmSync(tmp, { recursive: true, force: true });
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
