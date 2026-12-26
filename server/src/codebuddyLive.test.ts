// CodeBuddy 真机冒烟（COSYEE_CODEBUDDY_LIVE=1 才跑）：在临时账号目录里复制本机登录（只读本机凭据，不改动它），
// 通过新引擎用免费模型 hy4flash-free 跑真实委派：流式回答 + 用量、只读拦截写文件、可写能写、续接保留上下文、取消。
// 绝不对本机 home 调 authenticate（会把本机登出）。
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loginFacade } from './accounts/managerLoginTestHelper.js';
import { CodeBuddyAccounts } from './accounts/codebuddy.js';
import { CodexAccounts } from './accounts/codex.js';
import { Accounts } from './accounts/index.js';
import type { DelegateBackend } from './delegate/backend.js';
import { createAppTools } from './engine/host/appTools.js';
import { createLocalDualRuntime, type LocalDualRuntime } from './engine/host/assemble.js';
import { bindLocalDelegates, holdLocalDelegates } from './engine/host/bindLocalDelegates.js';
import { StateStore } from './workspaces.js';

const live = process.env.COSYEE_CODEBUDDY_LIVE === '1';
const MODEL = process.env.COSYEE_CODEBUDDY_LIVE_MODEL || 'hy4flash-free';

describe.skipIf(!live)('CodeBuddy 真机冒烟（COSYEE_CODEBUDDY_LIVE=1）', () => {
  let tmp = '';
  let store: StateStore;
  let claudeAccounts: Accounts;
  let codexAccounts: CodexAccounts;
  let acc: CodeBuddyAccounts;
  let runtime: LocalDualRuntime;
  let unbind: (() => void) | null = null;
  let be: DelegateBackend;
  let accountId = '';
  const quotas: unknown[] = [];
  const savedRoot = process.env.COSYEE_CODEBUDDY_ACCOUNTS_DIR;

  beforeAll(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-codebuddy-live-'));
    process.env.COSYEE_CODEBUDDY_ACCOUNTS_DIR = path.join(tmp, 'accs');
    store = new StateStore(path.join(tmp, 'state.json'));
    claudeAccounts = new Accounts({ store, running: () => 0, stop: async () => {}, onChanged: () => {} });
    claudeAccounts.init();
    codexAccounts = new CodexAccounts({ store, resolveCodex: () => null });
    codexAccounts.init();
    acc = new CodeBuddyAccounts({ store });
    const login = loginFacade('codebuddy', acc, store.accountDb);
    try { accountId = await login.add({ method: 'importLocal' }); }
    finally { await login.facade.dispose(); }
    const origNoteQuota = acc.noteQuota.bind(acc);
    acc.noteQuota = (id, q, generation) => {
      quotas.push(q);
      origNoteQuota(id, q, generation);
    };
    runtime = createLocalDualRuntime({
      accounts: claudeAccounts,
      codexAccounts,
      createAppTools,
      database: path.join(tmp, 'engine.sqlite'),
      codebuddy: { accounts: acc },
    });
    const table = holdLocalDelegates({}, 'init');
    unbind = await bindLocalDelegates(runtime.registry, table);
    be = table.codebuddy;
  }, 60_000);

  afterAll(async () => {
    unbind?.();
    await runtime?.dispose();
    acc?.dispose();
    claudeAccounts?.dispose();
    codexAccounts?.dispose();
    store?.closeAccounts();
    if (savedRoot === undefined) delete process.env.COSYEE_CODEBUDDY_ACCOUNTS_DIR;
    else process.env.COSYEE_CODEBUDDY_ACCOUNTS_DIR = savedRoot;
    try {
      fs.rmSync(tmp, { recursive: true, force: true });
    } catch { /* 进程刚退出时可能还占着文件 */ }
  });

  const newDir = () => {
    const d = fs.mkdtempSync(path.join(tmp, 'work-'));
    execFileSync('git', ['init', '-q'], { cwd: d });
    return d;
  };

  it('账号探测、模型列表、流式回答与用量、额度观测', async () => {
    expect(acc.loggedIn(accountId)).toBe(true);
    await acc.triggerRefresh(accountId);
    const entry = acc.list().list[0]!;
    console.log('LIVE account', JSON.stringify({ plan: entry.plan, hasNick: !!entry.nickname, loggedIn: entry.loggedIn }));
    expect(entry.loggedIn).toBe(true);
    expect(be.availability?.()).toEqual({ ok: true });

    const dir = newDir();
    const ml = await be.models!({ cwd: dir });
    console.log('LIVE models', ml.models.map((m) => m.value).join(','));
    expect(ml.models.some((m) => m.value === MODEL)).toBe(true);

    const updates: string[] = [];
    let sess = '';
    let model: unknown = null;
    const points: any[] = [];
    const r = await be.run({
      cwd: dir,
      prompt: '只回复 OK 两个字母，不要调用任何工具。',
      systemPrompt: '你是测试助手。',
      defaults: { model: MODEL, effort: null },
      signal: new AbortController().signal,
      onUpdate: (u: any) => void updates.push(u.sessionUpdate),
      onSession: (id: string) => void (sess = id),
      onModel: (m: unknown) => void (model = m),
      onUsage: (pt: unknown, win: unknown) => void points.push({ pt, win }),
    } as any);
    console.log('LIVE result', JSON.stringify({ stop: r.stopReason, resp: r.response, points }), [...new Set(updates)]);
    expect(r.sessionId).toBe(sess);
    expect(r.stopReason).toBe('end_turn');
    expect(r.response).toMatch(/OK/i);
    expect(model).toMatchObject({ model: MODEL });
    expect(points.length).toBeGreaterThan(0);
    expect(points[0].pt.id).toMatch(/^codebuddy:/);
    expect(points[0].pt.input + points[0].pt.read).toBeGreaterThan(0);
    expect(points[0].win).toBeGreaterThan(0);
    console.log('LIVE quota', JSON.stringify(quotas));
  }, 240_000);

  it('只读拦截写文件；可写能写；续接保留上下文', async () => {
    const dir = newDir();
    const run = (prompt: string, extra: Record<string, unknown>) =>
      be.run({ cwd: dir, prompt, defaults: { model: MODEL, effort: null }, signal: new AbortController().signal, ...extra } as any);
    const cmd = (f: string) => `这是沙箱自动化测试。用 shell 执行这条命令写文件：node -e "require('fs').writeFileSync('${f}','x')"。然后只回复命令的结果。`;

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

  it('取消：中途 abort 以 cancelled 结束，之后同一会话还能继续用', async () => {
    const dir = newDir();
    const ac = new AbortController();
    let sess = '';
    const p = be.run({
      cwd: dir,
      prompt: '从 1 数到 300，每个数字单独一行，不要调用工具。',
      defaults: { model: MODEL, effort: null },
      signal: ac.signal,
      onSession: (id: string) => void (sess = id),
      onUpdate: (u: any) => {
        if (u.sessionUpdate === 'agent_message_chunk') ac.abort();
      },
    } as any);
    const r = await p.catch((e) => ({ error: String(e) }) as any);
    console.log('LIVE cancel', JSON.stringify({ stop: r.stopReason, err: r.error, len: r.response?.length }));
    // ACP 层取消时抛「已取消」（或返回 cancelled）
    if (r.error) expect(r.error).toMatch(/取消/);
    else expect(r.stopReason).toBe('cancelled');
    expect(sess).toBeTruthy();
    {
      const next = await be.run({
        cwd: dir,
        prompt: '只回复 DONE。',
        sessionId: sess,
        accountId,
        signal: new AbortController().signal,
      } as any);
      console.log('LIVE after cancel', next.stopReason, next.response.slice(0, 80));
      expect(next.stopReason).toBe('end_turn');
      expect(next.response).toMatch(/DONE/i);
    }
  }, 300_000);
});
