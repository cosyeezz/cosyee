import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, expect, it, vi } from 'vitest';
import * as bin from '../../claude/bin.js';
import { Manager } from '../../claude/manager.js';
import type { RunnerInit } from '../../claude/runner.js';
import * as codex from '../../delegate/codex.js';
import { ledger } from '../../ledger/sink.js';
import { LedgerStore } from '../../ledger/store.js';
import { createPiAdapter } from '../adapters/pi/index.js';
import { DualApplication } from './application.js';
import type { LocalDualOptions } from './assemble.js';

const sessionId = '22222222-2222-4222-8222-222222222222';
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

it.each(['codex', 'pi'] as const)('%s direct 主会话按请求入账，重放和重启恢复不增加用量', async engine => {
  const cwd = mkdtempSync(join(tmpdir(), 'cosyee-main-usage-'));
  const dir = mkdtempSync(join(tmpdir(), 'cosyee-main-account-'));
  vi.stubEnv('COSYEE_HOME', cwd);
  vi.stubEnv('CLAUDE_CONFIG_DIR', join(cwd, 'claude'));
  const fake = fileURLToPath(new URL('../codex/fake-app-server.mjs', import.meta.url));
  vi.spyOn(codex, 'resolveCodexInfo').mockReturnValue({ execPath: fake, rawPath: fake, installKind: 'custom' });
  const spec = bin.spawnSpec;
  vi.spyOn(bin, 'spawnSpec').mockImplementation((path, args) => path === fake
    ? spec(process.execPath, [fake, ...args]) : spec(path, args));
  const cli = { command: process.execPath, args: [fileURLToPath(new URL('../pi/fake-pi.mjs', import.meta.url))] };
  const piAdapter = createPiAdapter({ machine: 'local', locate: async () => cli,
    accounts: async () => [{ id: 'worker', home: dir, label: 'temporary', state: 'ready' }],
    install: async () => { throw Error('no VM'); } });
  const config = { model: engine === 'pi' ? 'test/one' : 'gpt-5.5', effort: 'low' } as const;
  const account = { id: 'worker', dir };
  const path = join(dir, 'ledger.sqlite');
  const record = vi.spyOn(ledger, 'record');
  for (const isNew of [true, false]) {
    const store = new LedgerStore({ path });
    record.mockClear().mockImplementation(r => store.record(r));
    const dual = new DualApplication(() => ({ database: join(dir, 'runtime.sqlite'), accounts: {},
      codexAccounts: { list: () => ({ list: [{ ...account, label: 'test', loggedIn: true, active: true }] }), accountFor: () => account },
      piAdapter, piLaunch: () => ({ ...cli, dir }) } as unknown as LocalDualOptions));
    const manager = new Manager({ dual, piV2: true, deferRecover: true, retryPollMs: 0,
      codexAccountKind: () => 'subscription', piAccountKind: () => 'api' } as ConstructorParameters<typeof Manager>[0]);
    const end = vi.fn(), status = vi.fn();
    const init = { sessionId, account, cwd, isNew, config, hooks: { onStatus: status, onEvent() {}, onExit() {},
      onSettings() {}, onTurnEnd: end } } as unknown as RunnerInit;
    const runner = manager['buildDual'](init, engine, account.id, undefined, () => {});
    try {
      if (isNew) {
        runner.send('ping', config);
        await expect.poll(() => end.mock.calls[0]?.[0] ?? status.mock.calls, { timeout: 5000 }).toMatchObject({ ok: true });
        expect(record).toHaveBeenCalledTimes(1);
      } else {
        runner.setHoldForRestart(true);
        runner.start();
        await expect.poll(() => runner.status).toBe('idle');
        expect(record).not.toHaveBeenCalled();
      }
      const session = dual.local.registry.peekLocal(sessionId)!;
      const usage = (await session.history()).turns![0].usage![0];
      expect(usage.requestId).toMatch(engine === 'pi' ? new RegExp(`^pi:${sessionId}:`) : /^codex:thread-test:turn-1:240$/);
      const expected = { backend: engine, id: usage.requestId, account: 'worker', session: sessionId, at: usage.at,
        layer: 'main', agent: null, toolUseId: null, effort: 'low', create5m: 0, create1h: 0,
        ...(engine === 'pi' ? { model: 'one', accountKind: 'api', input: 8, output: 4, read: 0 }
          : { model: 'gpt-5.5', accountKind: 'subscription', input: 70, read: 30, output: 20, reasoning: 5 }) };
      expect(store.queryRequests()).toMatchObject([expected]);
      session.stream.publish('usage', usage, usage.at, usage.turnId);
      await expect.poll(() => record.mock.calls.length).toBe(isNew ? 2 : 1);
      expect(store.queryRequests()).toMatchObject([expected]);
    } finally {
      runner.shutdown();
      await manager.shutdown();
      await dual.dispose();
      store.close();
    }
  }
}, 20000);
