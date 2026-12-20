// GET /api/usage?account=：按账号取额度，各账号各自缓存；未知账号 404。用假 claude 按 CLAUDE_CONFIG_DIR 区分账号。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { stubFixtureHome } from '../test-setup/fixture-home.js';
import type { RunningServer } from './server.js';

let tmp: string;
let srv: RunningServer;
let counter: string;

const FAKE = String.raw`
const fs = require('fs');
const path = require('path');
let buf = '';
process.stdin.on('data', (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i); buf = buf.slice(i + 1);
    let m; try { m = JSON.parse(line); } catch { continue; }
    if (m.type !== 'control_request' || m.request.subtype !== 'get_usage') continue;
    const dir = process.env.CLAUDE_CONFIG_DIR || 'default';
    fs.appendFileSync(process.env.FAKE_COUNTER, path.basename(dir) + '\n');
    const percent = path.basename(dir) === 'work1' ? 42 : 7;
    const out = { type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: { rate_limits_available: true, rate_limits: { limits: [{ kind: 'session', percent, resets_at: '2030-01-01T00:00:00Z' }] } } } };
    process.stdout.write(JSON.stringify(out) + '\n');
  }
});
`;

beforeAll(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-usage-'));
  for (const key of Object.keys(process.env)) {
    if (/^(COSYEE|CLAUDE|ANTHROPIC|CODEX|OPENAI|AGY|GEMINI|GOOGLE|AWS|KIRO|CODEBUDDY|PI|DSH|XDG)_|^(HTTPS?|ALL)_PROXY$/i.test(key)) {
      vi.stubEnv(key, undefined);
    }
  }
  stubFixtureHome(tmp);
  // fetchUsage 以 os.homedir() 为假 CLI 的 cwd，目录也必须存在。
  for (const key of ['HOME', 'USERPROFILE', 'TMP', 'TEMP', 'TMPDIR', 'PATH', 'ANTIGRAVITY_HOME', 'KIROCLI_HOME', 'WORKBUDDY_HOME']) {
    const dir = path.join(tmp, key);
    fs.mkdirSync(dir);
    vi.stubEnv(key, dir);
  }
  const claude = process.env.CLAUDE_CONFIG_DIR!;
  const accounts = path.join(tmp, 'accounts');
  vi.stubEnv('CLAUDE_SECURESTORAGE_CONFIG_DIR', claude);
  vi.stubEnv('COSYEE_ACCOUNTS_DIR', accounts);
  vi.stubEnv('COSYEE_NO_PRICING_FETCH', '1');
  vi.stubEnv('COSYEE_NO_UPSTREAM_FETCH', '1');
  counter = path.join(tmp, 'counter.txt');
  vi.stubEnv('FAKE_COUNTER', counter);
  const js = path.join(tmp, 'fake.cjs');
  fs.writeFileSync(js, FAKE);
  if (process.platform === 'win32') {
    const cmd = path.join(tmp, 'fake.cmd');
    fs.writeFileSync(cmd, `@"${process.execPath}" "${js}"\r\n`);
    vi.stubEnv('COSYEE_CLAUDE', cmd);
  } else {
    const sh = path.join(tmp, 'fake.sh');
    fs.writeFileSync(sh, `#!/bin/sh\nexec "${process.execPath}" "${js}"\n`, { mode: 0o755 });
    vi.stubEnv('COSYEE_CLAUDE', sh);
  }
  const work = path.join(accounts, 'work1');
  const loggedOut = path.join(accounts, 'loggedout');
  fs.mkdirSync(loggedOut, { recursive: true });
  // 旧状态只登记账号，登录观测与身份由启动采集从各自目录读取。
  for (const [dir, id] of [[claude, 'default'], [work, 'work1']] as const) {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, '.credentials.json'), JSON.stringify({
      claudeAiOauth: { accessToken: `synthetic-access-${id}`, refreshToken: `synthetic-refresh-${id}`, subscriptionType: 'pro' },
    }));
    fs.writeFileSync(path.join(dir, '.claude.json'), JSON.stringify({
      oauthAccount: { accountUuid: `synthetic-${id}`, displayName: id, emailAddress: `${id}@example.invalid` },
    }));
  }
  const stateFile = path.join(tmp, 'state.json');
  fs.writeFileSync(stateFile, JSON.stringify({ accounts: {
    list: [
      { id: 'work1', label: '工作', dir: work, createdAt: 1 },
      { id: 'loggedout', label: '未登录', dir: loggedOut, createdAt: 2 },
    ],
    active: null, mode: 'switch', sessions: {},
  } }));

  // 隔离后再导入服务；保留本地登录播种，不启动代理、后台定时任务或其他 CLI。
  const { startServer } = await import('./server.js');
  const { accountUseCount } = await import('./accounts/account-purge.js');
  const { ProxyService } = await import('./proxy/service.js');
  vi.spyOn(ProxyService.prototype, 'start').mockResolvedValue(undefined);
  vi.spyOn(ProxyService.prototype, 'stop').mockResolvedValue(undefined);
  vi.spyOn(await import('./proxy/runtime.js'), 'waitProxyReady').mockReturnValue(new Promise<void>(() => {}));
  vi.spyOn((await import('./vault/index.js')).VaultService.prototype, 'start').mockResolvedValue(undefined);
  vi.spyOn((await import('./tailnet/watch.js')).NetworkService.prototype, 'start').mockImplementation(() => {});
  vi.spyOn((await import('./tailnet/transfer.js')).TransferService.prototype, 'start').mockImplementation(() => {});
  vi.spyOn((await import('./collab/peers.js')).CollabPeers.prototype, 'start').mockImplementation(() => {});
  vi.spyOn((await import('./collab/mailbox.js')).Mailbox.prototype, 'start').mockImplementation(() => {});
  vi.spyOn((await import('./delegate/codexCli.js')).CodexCli.prototype, 'prefetchVersion').mockImplementation(() => {});
  vi.spyOn((await import('./delegate/kirocliCli.js')).KiroCli.prototype, 'prefetchVersion').mockImplementation(() => {});
  vi.spyOn((await import('./components/updater.js')).ComponentUpdater.prototype, 'list').mockResolvedValue({ list: [] });
  const { KiroEngine, KiroService } = await import('./kiro/index.js');
  vi.spyOn(KiroEngine.prototype, 'maybeAutoInstall').mockImplementation(() => {});
  vi.spyOn(KiroService.prototype, 'init').mockImplementation(() => {});
  vi.spyOn(await import('./evolve/userAssets.js'), 'syncUserAssets').mockReturnValue({ copied: [], updated: [], pending: [], removed: [] });
  vi.spyOn(await import('./evolve/skill.js'), 'watchSkillAssets').mockReturnValue(() => {});
  srv = await startServer({ host: '127.0.0.1', port: 0, webDist: null, stateFile, cliModels: false, fetchCliModels: async () => null });
  const db = srv.store.accountDb;
  await vi.waitFor(() => {
    for (const id of ['default', 'work1', 'loggedout']) {
      const key = { family: 'claude', id } as const;
      expect(db.get(key)?.observation?.login.status).toBe(id === 'loggedout' ? 'loggedOut' : 'loggedIn');
      expect(accountUseCount(db, key, 'collection')).toBe(0);
    }
  });
});

afterAll(async () => {
  try {
    await srv?.stop();
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
  }
});

const get = (q: string) => fetch(`http://127.0.0.1:${srv.port}/api/usage${q}`);
const runs = () => (fs.existsSync(counter) ? fs.readFileSync(counter, 'utf8').split('\n').filter(Boolean) : []);

describe('GET /api/usage?account=', () => {
  it('未知账号 404', async () => {
    const r = await get('?account=nope1234');
    expect(r.status).toBe(404);
  });

  it('已登记但未登录的账号返回 null，不调用额度 CLI', async () => {
    const before = runs();
    const r = await get('?account=loggedout');
    expect(r.status).toBe(200);
    expect(await r.json()).toBeNull();
    expect(runs()).toEqual(before);
  });

  it('各账号分别取额度并各自缓存', async () => {
    const w = (await (await get('?account=work1')).json()) as { limits: Array<{ percent: number }> };
    expect(w.limits[0]!.percent).toBe(42);
    const d = (await (await get('?account=default')).json()) as { limits: Array<{ percent: number }> };
    expect(d.limits[0]!.percent).toBe(7);
    // 再取一次都走缓存，不再起进程
    await get('?account=work1');
    await get('?account=default');
    expect(runs().sort()).toEqual(['claude', 'work1']);
  }, 30_000);
});
