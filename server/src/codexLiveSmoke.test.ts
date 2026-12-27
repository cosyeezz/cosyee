// 真实本机 Codex CLI 冒烟测试：默认跳过，仅在 COSYEE_CODEX_LIVE=1 时运行。
// 绝不修改 ~/.codex；deviceAuth 登录使用临时目录并在解析出链接与验证码后立刻取消。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { loginFacade } from './accounts/managerLoginTestHelper.js';
import { CodexAccounts } from './accounts/codex.js';
import { Accounts } from './accounts/index.js';
import { CodexCli } from './delegate/codexCli.js';
import { createAppTools } from './engine/host/appTools.js';
import { createLocalDualRuntime, type LocalDualRuntime } from './engine/host/assemble.js';
import { engineCliPool } from './engine/host/cliPool.js';
import { StateStore } from './workspaces.js';

const live = process.env.COSYEE_CODEX_LIVE === '1';

describe.skipIf(!live)('Codex 真实本机冒烟', () => {
  it('CodexCli 读到版本；CodexAccounts.list() 返回默认账号信息与额度；deviceAuth 解析出链接和验证码后取消', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-codex-live-'));
    const store = new StateStore(path.join(tmp, 'state.json'));
    const claudeAccounts = new Accounts({ store, running: () => 0, stop: async () => {}, onChanged: () => {} });
    claudeAccounts.init();
    let runtime: LocalDualRuntime | undefined;
    const cli = new CodexCli({ pool: engineCliPool(() => runtime, 'codex') });
    const accounts = new CodexAccounts({
      store,
      accountsRoot: () => path.join(tmp, 'codex-accounts'),
      readAccount: (o) => runtime!.codexAccount(o.account.id, o.signal),
      readRateLimits: (o) => runtime!.codexRateLimits(o.account.id, o.signal),
    });
    accounts.init();
    vi.stubEnv('COSYEE_CODEX_ACCOUNTS_DIR', path.join(tmp, 'codex-accounts'));
    const { start, facade } = loginFacade('codex', accounts, store.accountDb);
    runtime = createLocalDualRuntime({
      database: path.join(tmp, 'engine.sqlite'),
      accounts: claudeAccounts,
      codexAccounts: accounts,
      createAppTools: (o) => createAppTools(o),
    });
    accounts.bindQuotaRunner((_id, _generation, _manual, run) => run(new AbortController().signal));
    try {
      const cliStatus = await cli.status();
      expect(cliStatus.installed).toBe(true);
      expect(cliStatus.version).toMatch(/^\d+\.\d+\.\d+/);

      accounts.list({ refresh: true });
      await accounts.waitForProbes();
      const list = accounts.list();
      expect(list.installed).toBe(true);
      const def = list.list.find((a) => a.isDefault);
      expect(def).toBeTruthy();
      expect(def?.loggedIn).toBe(true);

      // deviceAuth 临时目录登录，拿到链接与 userCode 后立刻取消
      const login = start({ method: 'deviceAuth' });
      const deadline = Date.now() + 15_000;
      let cur = facade.getLogin(login)!;
      while (!cur.waiting?.userCode && cur.status !== 'failed' && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 200));
        cur = facade.getLogin(login)!;
      }
      await facade.cancelLogin(login);
      expect(cur.status).toBe('waiting');
      expect(cur.waiting?.url).toMatch(/^https:\/\//);
      expect(cur.waiting?.userCode).toMatch(/^[A-Z0-9]{4,6}-[A-Z0-9]{4,6}$/);
    } finally {
      await runtime?.dispose();
      await facade.dispose();
      accounts.dispose();
      vi.unstubAllEnvs();
      claudeAccounts.dispose();
      cli.dispose();
      store.closeAccounts();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }, 30_000);
});
