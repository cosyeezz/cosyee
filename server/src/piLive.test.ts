// 真实本机 Pi CLI 冒烟测试：默认跳过，仅在 COSYEE_PI_LIVE=1 时运行。
// 绝不碰 ~/.pi：账号目录全在临时目录。模型用测试里起的 OpenAI 兼容模拟接口（自定义接口账号），不花钱；
// 通过新引擎（createLocalDualRuntime + piPlacement + bindLocalDelegates）验证委派、续聊、取消与订阅登录。
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { loginFacade } from './accounts/managerLoginTestHelper.js';
import { CodexAccounts } from './accounts/codex.js';
import { Accounts } from './accounts/index.js';
import { PiAccounts } from './accounts/pi.js';
import { PiCli } from './delegate/piCli.js';
import { createAppTools } from './engine/host/appTools.js';
import { createLocalDualRuntime } from './engine/host/assemble.js';
import { bindLocalDelegates, holdLocalDelegates } from './engine/host/bindLocalDelegates.js';
import { piPlacement } from './engine/host/piPlacement.js';
import { StateStore } from './workspaces.js';

const live = process.env.COSYEE_PI_LIVE === '1';

interface MockReq {
  tools: string[];
  userText: string;
}

/** 最小 OpenAI chat-completions SSE 模拟：提到 read 先调一次 read 工具；SLOW 慢慢吐字（测取消） */
function startMock(): Promise<{ url: string; reqs: MockReq[]; close: () => Promise<void> }> {
  const reqs: MockReq[] = [];
  let n = 0;
  const srv = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      if (req.url?.endsWith('/models')) {
        res.end(JSON.stringify({ data: [{ id: 'mock-1' }] }));
        return;
      }
      const j = JSON.parse(body || '{}') as { messages?: { role: string; content: unknown }[]; tools?: { function?: { name?: string } }[] };
      const msgs = j.messages ?? [];
      const last = msgs.at(-1);
      const userText = JSON.stringify(msgs.filter((m) => m.role === 'user').map((m) => m.content));
      reqs.push({ tools: (j.tools ?? []).map((t) => t.function?.name ?? ''), userText });
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const send = (o: unknown) => res.write(`data: ${JSON.stringify(o)}\n\n`);
      const base = { id: `cmpl-${++n}`, object: 'chat.completion.chunk', model: 'mock-1' };
      if (last?.role !== 'tool' && userText.includes('read')) {
        send({ ...base, choices: [{ index: 0, delta: { role: 'assistant', content: null, tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'read', arguments: '{"path":"a.txt"}' } }] } }] });
        send({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 1000, completion_tokens: 20, total_tokens: 1020, prompt_tokens_details: { cached_tokens: 400 } } });
        res.end('data: [DONE]\n\n');
        return;
      }
      const slow = userText.includes('SLOW');
      const words = slow ? Array.from({ length: 60 }, (_, k) => `w${k} `) : ['banana', '42'];
      let i = 0;
      const tick = () => {
        if (res.destroyed) return;
        if (i < words.length) {
          send({ ...base, choices: [{ index: 0, delta: { content: words[i++] } }] });
          setTimeout(tick, slow ? 300 : 5);
          return;
        }
        send({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 1100, completion_tokens: 5, total_tokens: 1105, prompt_tokens_details: { cached_tokens: 1000 } } });
        res.end('data: [DONE]\n\n');
      };
      tick();
    });
  });
  return new Promise((resolve) =>
    srv.listen(0, '127.0.0.1', () => {
      const port = (srv.address() as AddressInfo).port;
      resolve({ url: `http://127.0.0.1:${port}/v1`, reqs, close: () => new Promise((r) => { srv.closeAllConnections(); srv.close(() => r()); }) });
    }),
  );
}

async function until(fn: () => boolean, ms: number): Promise<void> {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) throw new Error('timeout');
    await new Promise((r) => setTimeout(r, 100));
  }
}

describe.skipIf(!live)('Pi 真实本机冒烟', () => {
  it('版本；自定义接口账号；委派 / 续聊 / 取消；订阅登录拿到链接后取消', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-pi-live-'));
    const cwd = path.join(tmp, 'ws');
    fs.mkdirSync(cwd);
    fs.writeFileSync(path.join(cwd, 'a.txt'), 'the secret fruit is banana');
    const mock = await startMock();
    const store = new StateStore(path.join(tmp, 'state.json'));
    const claudeAccounts = new Accounts({ store, running: () => 0, stop: async () => {}, onChanged: () => {} });
    claudeAccounts.init();
    const codexAccounts = new CodexAccounts({ store, resolveCodex: () => null });
    codexAccounts.init();
    const accounts = new PiAccounts({ store, accountsRoot: () => path.join(tmp, 'pi-accounts') });
    vi.stubEnv('COSYEE_PI_ACCOUNTS_DIR', path.join(tmp, 'pi-accounts'));
    const { start, facade } = loginFacade('pi', accounts, store.accountDb);
    const placed = piPlacement('local', () => accounts, async () => { throw Error('no guest'); });
    const runtime = createLocalDualRuntime({
      accounts: claudeAccounts,
      codexAccounts,
      createAppTools,
      piAdapter: placed.piAdapter,
      piLaunch: placed.piLaunch,
      database: path.join(tmp, 'engine.sqlite'),
    });
    const table = holdLocalDelegates({}, 'init');
    const unbind = await bindLocalDelegates(runtime.registry, table);
    const backend = table.pi;
    const cli = new PiCli({});
    try {
      const st = await cli.status();
      expect(st.installed).toBe(true);
      expect(st.version).toMatch(/^\d+\.\d+\.\d+/);

      // 没有账号：不可用，也没有默认账号
      expect(backend.available()).toBe(false);
      expect(accounts.list().list).toEqual([]);

      const login = start({ method: 'custom', baseUrl: mock.url, apiKey: 'sk-live-mock', label: 'mock' });
      await until(() => facade.getLogin(login)?.status === 'done', 15_000);
      expect(facade.getLogin(login)).toMatchObject({ status: 'done', error: null });
      placed.changed();
      await until(() => backend.available(), 5_000);
      expect(backend.available()).toBe(true);

      const models = await backend.models!({ cwd });
      expect(models.models.map((m) => m.value)).toContain('cosyee-custom/mock-1');

      // 委派一次：会调 read 工具读文件
      const updates: unknown[] = [];
      let session: string | null = null;
      let usage = 0;
      const r1 = await backend.run({
        cwd,
        prompt: 'please read a.txt and tell me the fruit',
        signal: new AbortController().signal,
        onUpdate: (u) => updates.push(u),
        onSession: (sid) => (session = sid),
        onUsage: () => usage++,
      });
      expect(r1.stopReason).toBe('end_turn');
      expect(r1.response).toContain('banana');
      expect(r1.toolCalls).toBe(1);
      expect(session).toBe(r1.sessionId);
      expect(usage).toBeGreaterThan(0);
      expect(updates.length).toBeGreaterThan(0);

      // 续聊：同一会话，历史里有第一轮
      const r2 = await backend.run({ cwd, prompt: 'and again?', sessionId: r1.sessionId, accountId: r1.accountId, signal: new AbortController().signal });
      expect(r2.sessionId).toBe(r1.sessionId);
      expect(mock.reqs.at(-1)!.userText).toContain('please read a.txt');

      // 取消：慢慢吐字的过程中停止
      const ac = new AbortController();
      const p = backend.run({ cwd, prompt: 'SLOW please', signal: ac.signal, onUpdate: () => ac.abort() });
      const t0 = Date.now();
      const r4 = await p.catch((e: unknown) => e);
      expect(Date.now() - t0).toBeLessThan(10_000);
      if (r4 && typeof r4 === 'object' && 'stopReason' in r4) expect((r4 as { stopReason: string }).stopReason).toBe('cancelled');
      expect(fs.readFileSync(path.join(cwd, 'a.txt'), 'utf8')).toBe('the secret fruit is banana');

      // 订阅登录：真实助手进程，拿到链接或第一个问题后取消
      const o = start({ method: 'oauth', provider: 'anthropic' });
      await until(() => {
        const s = facade.getLogin(o)?.waiting;
        return !!(s?.url || s?.prompt);
      }, 20_000);
      expect(facade.getLogin(o)?.status).toBe('waiting');
      const cur = facade.getLogin(o)!.waiting!;
      expect(cur.url !== null || cur.prompt !== null).toBe(true);
      if (cur.url) expect(cur.url).toMatch(/^https:\/\//);
      await facade.cancelLogin(o);
      await until(() => facade.getLogin(o)?.status === 'failed', 10_000);
      expect(accounts.list().list).toHaveLength(1);
    } finally {
      unbind();
      await runtime.dispose();
      await facade.dispose();
      accounts.dispose();
      vi.unstubAllEnvs();
      claudeAccounts.dispose();
      codexAccounts.dispose();
      await mock.close();
      store.closeAccounts();
      await store.idle();
      await new Promise((r) => setTimeout(r, 500));
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  }, 120_000);
});
