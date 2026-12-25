// Kiro CLI 真机冒烟（COSYEE_KIROCLI_LIVE=1 才跑）：不碰本机 ~/.kiro、不碰 Cosyee 正在用的 kiro.rs。
// - 在临时目录起一个独立的 kiro.rs（另开端口、另一份管理密钥），里面只放一条假凭据；
// - KiroTokenSource 走真的 Admin API（GET /credentials/export）取令牌；
// - 通过新引擎（createLocalDualRuntime + bindLocalDelegates）真的起 kiro-cli acp --auth-method client；
// - 验证：kiro-cli 来要令牌时由我们应答（拿到的就是 kiro.rs 导出的那份），假令牌被拒后委派按出错结束、不会挂住；取消能及时收尾。
// 有真实 Kiro 账号时，设 COSYEE_KIROCLI_LIVE_REAL=1 并在 Cosyee 里跑一次委派来验证回答 / 续聊 / credits（这里不读真实凭据）。
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Accounts } from './accounts/index.js';
import { CodexAccounts } from './accounts/codex.js';
import { KirocliAccountSource } from './accounts/kirocli-env.js';
import { resolveKiroCliInfo } from './delegate/kirocli.js';
import type { DelegateBackend } from './delegate/backend.js';
import { createAppTools } from './engine/host/appTools.js';
import { createLocalDualRuntime, type LocalDualRuntime } from './engine/host/assemble.js';
import { bindLocalDelegates, holdLocalDelegates } from './engine/host/bindLocalDelegates.js';
import { KiroTokenSource } from './kiro/accessToken.js';
import { StateStore } from './workspaces.js';

const live = process.env.COSYEE_KIROCLI_LIVE === '1';

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const port = (s.address() as net.AddressInfo).port;
      s.close(() => resolve(port));
    });
  });
}

function kiroRsBin(): string | null {
  const root = path.join(os.homedir(), '.cosyee', 'kiro-rs');
  try {
    const eng = JSON.parse(fs.readFileSync(path.join(root, 'engine.json'), 'utf8')) as { currentBinDir?: string };
    const p = path.join(root, 'bin', eng.currentBinDir ?? '', process.platform === 'win32' ? 'kiro-rs.exe' : 'kiro-rs');
    return fs.existsSync(p) ? p : null;
  } catch {
    return null;
  }
}

describe.skipIf(!live)('Kiro CLI 真机冒烟（COSYEE_KIROCLI_LIVE=1）', () => {
  let tmp = '';
  let rs: ChildProcess | null = null;
  let port = 0;
  let store: StateStore;
  let claudeAccounts: Accounts;
  let codexAccounts: CodexAccounts;
  let runtime: LocalDualRuntime;
  let unbind: (() => void) | null = null;
  let be: DelegateBackend;
  const ADMIN = 'live-admin-key';
  const tokenCalls: string[] = [];
  const savedRoot = process.env.COSYEE_KIROCLI_DIR;

  beforeAll(async () => {
    expect(resolveKiroCliInfo()?.execPath, '本机没装 kiro-cli').toBeTruthy();
    const bin = kiroRsBin();
    expect(bin, '本机没装 kiro.rs').toBeTruthy();
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-kirocli-live-'));
    process.env.COSYEE_KIROCLI_DIR = path.join(tmp, 'homes');

    // 独立 kiro.rs：假凭据，过期时间在一小时后（不会触发刷新，也就不会碰任何真实令牌）
    port = await freePort();
    const data = path.join(tmp, 'kiro-rs');
    fs.mkdirSync(data, { recursive: true });
    fs.writeFileSync(path.join(data, 'config.json'), JSON.stringify({ host: '127.0.0.1', port, apiKey: 'live-client-key', adminApiKey: ADMIN }));
    fs.writeFileSync(
      path.join(data, 'credentials.json'),
      JSON.stringify([{ authMethod: 'idc', refreshToken: 'FAKE-REFRESH', accessToken: 'FAKE-ACCESS-LIVE', expiresAt: new Date(Date.now() + 3_600_000).toISOString(), clientId: 'FAKE', clientSecret: 'FAKE', authRegion: 'us-east-1', apiRegion: 'us-east-1' }]),
    );
    rs = spawn(bin!, ['--config', path.join(data, 'config.json'), '--credentials', path.join(data, 'credentials.json')], { stdio: 'ignore', windowsHide: true });
    const base = `http://127.0.0.1:${port}/api/admin`;
    for (let i = 0; i < 60; i++) {
      try {
        if ((await fetch(`${base}/credentials`, { headers: { 'x-api-key': ADMIN } })).ok) break;
      } catch { /* 还没起来 */ }
      await new Promise((r) => setTimeout(r, 250));
    }

    // 假 Kiro 账号：cosyee-api.json 指到 kiro.rs 里的 1 号凭据
    const acctDir = path.join(tmp, 'accounts', 'kiro-live');
    fs.mkdirSync(acctDir, { recursive: true });
    fs.writeFileSync(path.join(acctDir, 'cosyee-api.json'), JSON.stringify({ baseUrl: `http://127.0.0.1:${port}`, apiKey: 'live-client-key', authType: 'apiKey', kiro: { method: 'builderId', credentialId: 1, keyId: 1 } }));
    const list = () => [{ id: 'kiro-live', dir: acctDir, label: 'Kiro 冒烟' }];

    const tokens = new KiroTokenSource({
      request: async (method, pathname) => {
        const r = await fetch(`${base}${pathname}`, { method, headers: { 'x-api-key': ADMIN, accept: 'application/json' } });
        const text = await r.text();
        let json: unknown = null;
        try { json = JSON.parse(text); } catch { /* 非 JSON */ }
        return { ok: r.ok, status: r.status, json, text } as never;
      },
      dataDir: () => data,
      accountDir: (id) => (id === 'kiro-live' ? acctDir : null),
    });
    store = new StateStore(path.join(tmp, 'state.json'));
    claudeAccounts = new Accounts({ store, running: () => 0, stop: async () => {}, onChanged: () => {} });
    claudeAccounts.init();
    codexAccounts = new CodexAccounts({ store, resolveCodex: () => null });
    codexAccounts.init();
    const kiroAccounts = new KirocliAccountSource({ listKiroAccounts: list, credentialState: () => 'ok' });
    runtime = createLocalDualRuntime({
      accounts: claudeAccounts,
      codexAccounts,
      createAppTools,
      database: path.join(tmp, 'engine.sqlite'),
      kirocli: {
        listKiroAccounts: list,
        accountSource: kiroAccounts,
        pool: { resolve: async () => ({ namespaceId: null, baseUrl: `http://127.0.0.1:${port}`, group: 'live', credentialId: 1 }) },
        tokens: {
          accessToken: async (id) => {
            const t = await tokens.accessToken(id);
            tokenCalls.push(t.accessToken === 'FAKE-ACCESS-LIVE' ? `ok:${t.authMethod}:${t.provider}` : 'wrong-token');
            return t;
          },
          apiKey: (id) => tokens.apiKey(id),
        },
        service: {
          balance: async () => ({ used: 0, limit: 100, resetsAt: null } as never),
          cachedBalance: () => null,
        },
      },
    });
    const table = holdLocalDelegates({}, 'init');
    unbind = await bindLocalDelegates(runtime.registry, table);
    be = table.kirocli;
  }, 60_000);

  afterAll(async () => {
    unbind?.();
    await runtime?.dispose();
    claudeAccounts?.dispose();
    codexAccounts?.dispose();
    store?.closeAccounts();
    if (rs?.pid) {
      try { process.kill(rs.pid); } catch { /* 已经退出 */ }
    }
    if (savedRoot === undefined) delete process.env.COSYEE_KIROCLI_DIR;
    else process.env.COSYEE_KIROCLI_DIR = savedRoot;
    try {
      fs.rmSync(tmp, { recursive: true, force: true });
    } catch { /* 进程刚退出时可能还占着文件 */ }
  });

  const newDir = () => {
    const d = path.join(tmp, `ws-${Math.random().toString(36).slice(2, 8)}`);
    fs.mkdirSync(d, { recursive: true });
    return d;
  };

  it('kiro-cli 要令牌时由 kiro.rs 导出的凭据应答；假令牌被拒后按出错结束，不挂住', async () => {
    expect(be.availability?.()).toEqual({ ok: true });
    const started = Date.now();
    let err: unknown = null;
    let text = '';
    try {
      const r = await be.run({
        cwd: newDir(),
        prompt: '只回复 OK 两个字母，不要调用任何工具。',
        systemPrompt: '你是测试助手。',
        defaults: { model: null, effort: null },
        signal: new AbortController().signal,
        onUpdate: () => undefined,
        onSession: () => undefined,
      } as never);
      text = JSON.stringify(r).slice(0, 300);
    } catch (e) {
      err = e;
    }
    const ms = Date.now() - started;
    console.log('LIVE tokenCalls', tokenCalls.join(','), 'ms', ms, 'err', err instanceof Error ? err.message.slice(0, 300) : String(err), text);
    expect(tokenCalls.length).toBeGreaterThan(0);
    expect(tokenCalls.every((c) => c === 'ok:IdC:BuilderId')).toBe(true);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toMatch(/^Kiro 账号「Kiro 冒烟」的凭据不可用/);
    expect(ms).toBeLessThan(120_000);
  }, 180_000);

  it('取消：发出 abort 后及时收尾', async () => {
    const ac = new AbortController();
    const p = be.run({
      cwd: newDir(),
      prompt: '数到 100。',
      systemPrompt: '你是测试助手。',
      defaults: { model: null, effort: null },
      signal: ac.signal,
      onUpdate: () => undefined,
      onSession: () => undefined,
    } as never);
    setTimeout(() => ac.abort(), 1500);
    const started = Date.now();
    await p.then(() => undefined, () => undefined);
    console.log('LIVE cancel settled ms', Date.now() - started);
    expect(Date.now() - started).toBeLessThan(30_000);
  }, 60_000);
});
