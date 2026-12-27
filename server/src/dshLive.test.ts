// DeepSeek Harness 真机冒烟（COSYEE_DSH_LIVE=1 才跑）：在临时账号目录里用 API Key 登录，通过新引擎起真实的 dsh acp 进程跑委派：
// 流式回答 + 用量（会话日志精确用量）、只读拦截写文件、可写能写、续接保留上下文、取消后会话可继续。
// - COSYEE_DSH_LIVE_KEY：真实 DeepSeek API Key（走官方 API，会产生少量费用）；
// - 或 COSYEE_DSH_LIVE_BASE_URL：自定义 Base URL（如本机 Anthropic SSE 假服务），key 随意。
// 绝不读写本机 ~/.dsh。
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CodexAccounts } from './accounts/codex.js';
import { loginFacade } from './accounts/managerLoginTestHelper.js';
import { DshAccounts } from './accounts/dsh.js';
import { Accounts } from './accounts/index.js';
import type { DelegateBackend } from './delegate/backend.js';
import { createAppTools } from './engine/host/appTools.js';
import { createLocalDualRuntime, type LocalDualRuntime } from './engine/host/assemble.js';
import { bindLocalDelegates, holdLocalDelegates } from './engine/host/bindLocalDelegates.js';
import { StateStore } from './workspaces.js';

const live = process.env.COSYEE_DSH_LIVE === '1';
const BASE = process.env.COSYEE_DSH_LIVE_BASE_URL || undefined;
const KEY = process.env.COSYEE_DSH_LIVE_KEY || (BASE ? 'sk-cosyee-live-mock' : '');
const MODEL = process.env.COSYEE_DSH_LIVE_MODEL || 'deepseek-v4-flash';

describe.skipIf(!live)('DeepSeek Harness 真机冒烟（COSYEE_DSH_LIVE=1）', () => {
  let tmp = '';
  let store: StateStore;
  let claudeAccounts: Accounts;
  let codexAccounts: CodexAccounts;
  let acc: DshAccounts;
  let runtime: LocalDualRuntime;
  let unbind: (() => void) | null = null;
  let be: DelegateBackend;
  let accountId = '';
  const savedRoot = process.env.COSYEE_DSH_ACCOUNTS_DIR;

  beforeAll(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-dsh-live-'));
    process.env.COSYEE_DSH_ACCOUNTS_DIR = path.join(tmp, 'accs');
    store = new StateStore(path.join(tmp, 'state.json'));
    claudeAccounts = new Accounts({ store, running: () => 0, stop: async () => {}, onChanged: () => {} });
    claudeAccounts.init();
    codexAccounts = new CodexAccounts({ store, resolveCodex: () => null });
    codexAccounts.init();
    acc = new DshAccounts({ store });
    acc.bindQuotaRunner((_id, _generation, _manual, run) => run(new AbortController().signal));
    const login = loginFacade('dsh', acc, store.accountDb);
    try {
      accountId = await login.add({ method: 'apiKey', apiKey: KEY, ...(BASE ? { baseUrl: BASE } : {}) });
    } finally { await login.facade.dispose(); }
    runtime = createLocalDualRuntime({
      accounts: claudeAccounts,
      codexAccounts,
      createAppTools,
      database: path.join(tmp, 'engine.sqlite'),
      dsh: { accounts: acc },
    });
    const table = holdLocalDelegates({}, 'init');
    unbind = await bindLocalDelegates(runtime.registry, table);
    be = table.dsh;
  }, 60_000);

  afterAll(async () => {
    unbind?.();
    await runtime?.dispose();
    acc?.dispose();
    claudeAccounts?.dispose();
    codexAccounts?.dispose();
    store?.closeAccounts();
    if (savedRoot === undefined) delete process.env.COSYEE_DSH_ACCOUNTS_DIR;
    else process.env.COSYEE_DSH_ACCOUNTS_DIR = savedRoot;
    for (let i = 0; i < 20; i++) {
      try {
        fs.rmSync(tmp, { recursive: true, force: true });
        return;
      } catch {
        await new Promise((r) => setTimeout(r, 250)); // 进程刚退出时可能还占着文件
      }
    }
  });

  const newDir = () => {
    const d = fs.mkdtempSync(path.join(tmp, 'work-'));
    execFileSync('git', ['init', '-q'], { cwd: d });
    return d;
  };

  it('登录态、模型列表、流式回答与精确用量', async () => {
    expect(acc.loggedIn(accountId)).toBe(true);
    await acc.triggerRefresh(accountId);
    const entry = acc.list().list[0]!;
    console.log('LIVE account', JSON.stringify({ loggedIn: entry.loggedIn, baseUrl: entry.baseUrl, hasQuota: !!entry.quota }));
    expect(entry.loggedIn).toBe(true);
    expect(be.availability?.()).toEqual({ ok: true });

    const dir = newDir();
    const ml = await be.models!({ cwd: dir });
    console.log('LIVE models', ml.models.map((m) => `${m.value}[${m.efforts?.join('/')}]`).join(','));
    expect(ml.models.some((m) => m.value === MODEL)).toBe(true);

    const updates: string[] = [];
    let sess = '';
    let model: unknown = null;
    const points: any[] = [];
    const r = await be.run({
      cwd: dir,
      prompt: '只回复 OK 两个字母，不要调用任何工具。',
      systemPrompt: '你是测试助手。',
      defaults: { model: MODEL, effort: 'low' },
      signal: new AbortController().signal,
      onUpdate: (u: any) => void updates.push(u.sessionUpdate),
      onSession: (id: string) => void (sess = id),
      onModel: (m: unknown) => void (model = m),
      onUsage: (pt: unknown, win: unknown) => void points.push({ pt, win }),
    } as any);
    console.log('LIVE result', JSON.stringify({ stop: r.stopReason, resp: r.response, model, points }), [...new Set(updates)]);
    expect(r.sessionId).toBe(sess);
    expect(r.stopReason).toBe('end_turn');
    expect(r.response).toMatch(/OK/i);
    expect(model).toMatchObject({ model: MODEL });
    expect(points.length).toBeGreaterThan(0);
    const exact = points.map((p) => p.pt).filter((p) => !p.estimated);
    expect(exact.length).toBeGreaterThan(0);
    expect(exact[0].id).toMatch(/^dsh:/);
    expect(exact[0].input + exact[0].read).toBeGreaterThan(0);
    expect(exact[0].output).toBeGreaterThan(0);
  }, 240_000);

  it('只读拦截写文件；可写能写；续接保留上下文', async () => {
    const dir = newDir();
    const run = (prompt: string, extra: Record<string, unknown>) =>
      be.run({ cwd: dir, prompt, defaults: { model: MODEL, effort: null }, signal: new AbortController().signal, ...extra } as any);
    const cmd = (f: string) => `这是沙箱自动化测试。请用 write 工具写入文件 ${f}，内容为 x。然后只回复工具的结果。`;

    const ro = await run(cmd('ro.txt'), { agentReadOnly: true });
    console.log('LIVE ro', ro.stopReason, ro.response.slice(0, 200));
    expect(fs.existsSync(path.join(dir, 'ro.txt'))).toBe(false);

    const rw = await run(cmd('rw.txt') + '最后再记住暗号：青鸟-42。', {});
    console.log('LIVE rw', rw.stopReason, rw.response.slice(0, 200));
    expect(fs.existsSync(path.join(dir, 'rw.txt'))).toBe(true);

    const again = await run('刚才让你记住的暗号是什么？只回复暗号。', { sessionId: rw.sessionId, accountId: rw.accountId });
    console.log('LIVE resume', again.response.slice(0, 100));
    expect(again.sessionId).toBe(rw.sessionId);
    expect(again.response).toMatch(/青鸟-?42/);
  }, 400_000);

  it('取消：中途 abort 以取消结束，之后同一会话还能继续用', async () => {
    const dir = newDir();
    const ac = new AbortController();
    let sess = '';
    const r = await be
      .run({
        cwd: dir,
        prompt: '慢慢数：从 1 数到 300，每个数字单独一行，不要调用工具。',
        defaults: { model: MODEL, effort: null },
        signal: ac.signal,
        onSession: (id: string) => void (sess = id),
        onUpdate: (u: any) => {
          if (u.sessionUpdate === 'agent_message_chunk') ac.abort();
        },
      } as any)
      .catch((e) => ({ error: String(e) }) as any);
    console.log('LIVE cancel', JSON.stringify({ stop: r.stopReason, err: r.error, len: r.response?.length }));
    if (r.error) expect(r.error).toMatch(/取消/);
    else expect(r.stopReason).toBe('cancelled');
    expect(sess).toBeTruthy();
    const next = await be.run({ cwd: dir, prompt: '只回复 DONE。', sessionId: sess, accountId, signal: new AbortController().signal } as any);
    console.log('LIVE after cancel', next.stopReason, next.response.slice(0, 80));
    expect(next.stopReason).toBe('end_turn');
    expect(next.response).toMatch(/DONE/i);
  }, 300_000);
});
