import { testSessionStore } from '../testing/testDual.js';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, expect, it, vi } from 'vitest';
import type { EngineUsage } from '@cosyee/shared';
import { ClaudeSessionCollector } from '../../ledger/collect/claudeSession.js';
import { testSessions } from '../../session/sessionFixture.js';
import { SessionActivityService } from '../../activity.js';
import { DotState } from '../../state.js';
import { StateStore } from '../../workspaces.js';
import { fault, type EngineSession } from '../contract.js';
import { engineRoute } from '../consumers/routes.js';
import { SessionEvents } from '../runtime/events.js';
import { createV2MainEngine } from './mainEngine.js';
import { createUsageLedger } from './usageLedger.js';
import { UsageLedgerIndex } from './usageLedgerIndex.js';
import * as bin from '../../cli/process.js';
import { Manager } from '../../claude/manager.js';
import type { RunnerInit } from '../../claude/runnerTypes.js';
import * as codex from '../../delegate/codex.js';
import { ledger, type LedgerRequest } from '../../ledger/sink.js';
import { LegacyFixture } from '../../usageService/legacy.fixture.js';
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
  const fake = fileURLToPath(new URL('../testing/fake-app-server.mjs', import.meta.url));
  vi.spyOn(codex, 'resolveCodexInfo').mockReturnValue({ execPath: fake, rawPath: fake, installKind: 'custom' });
  const spec = bin.spawnSpec;
  vi.spyOn(bin, 'spawnSpec').mockImplementation((path, args) => path === fake
    ? spec(process.execPath, [fake, ...args]) : spec(path, args));
  const cli = { command: process.execPath, args: [fileURLToPath(new URL('../testing/fake-pi.mjs', import.meta.url))] };
  const piAdapter = createPiAdapter({ machine: 'local', locate: async () => cli,
    accounts: async () => [{ id: 'worker', home: dir, label: 'temporary', state: 'ready' }],
    install: async () => { throw Error('no VM'); } });
  const config = { model: engine === 'pi' ? 'test/one' : 'gpt-5.5', effort: 'low' } as const;
  const account = { id: 'worker', dir };
  const path = join(dir, 'ledger.sqlite');
  for (const isNew of [true, false]) {
    const store = new LegacyFixture({ path });
    const record = vi.fn((r: LedgerRequest) => store.record(r));
    const books = createUsageLedger({ index: new UsageLedgerIndex(join(dir, 'index.sqlite')), registry: () => dual.local.registry,
      isUnused: () => 'fresh', accountKind: () => engine === 'pi' ? 'api' : 'subscription', record, onIssue: issue => { throw new Error(String(issue)); } });
    const dual: DualApplication = new DualApplication(() => ({ onEvent: books.onEvent, database: join(dir, 'runtime.sqlite'), accounts: {},
      codexAccounts: { list: () => ({ list: [{ ...account, label: 'test', loggedIn: true, active: true }] }), accountFor: () => account },
      piAdapter, piLaunch: () => ({ ...cli, dir }) } as unknown as LocalDualOptions));
    const dots = new DotState(new StateStore(join(dir, 'state.json')));
    const sessions = testSessions(dots, { isDeleted: () => false, pinKind: () => null, engineUsage: id => dual.mainUsage(id) });
    const manager = new Manager({ sessionStore: testSessionStore(), dual, dots, sessions, transcriptWrites: sessions.transcripts, deferRecover: true, retryPollMs: 0,
      codexAccountKind: () => 'subscription', piAccountKind: () => 'api' });
    manager['sessionStore'].bind(sessionId, { engine, accountId: account.id });
    manager['cwdOf'].set(sessionId, cwd);
    await manager.coordinator.recovery.openMailbox();
    const end = vi.fn(), status = vi.fn();
    const init = { drainGate: manager.coordinator.openGate(sessionId), sessionId, account, cwd, isNew, config, hooks: { onStatus: status, onEvent() {}, onExit() {},
      onSettings() {}, onTurnEnd: end } } as unknown as RunnerInit;
    const runner = manager['buildDual'](init, engine, account.id, undefined, () => {});
    const { registry } = dual.local;
    const mcp = () => engineRoute({ registry }, 'GET', new URL(`http://localhost/api/engines/${engine}/mcp?sessionId=${sessionId}`));
    try {
      if (isNew) {
        const resolve = registry.resources.resolve.bind(registry.resources);
        const boot = vi.spyOn(registry.resources, 'resolve').mockImplementationOnce(async r => {
          const pending = resolve(r);
          const result = await Promise.allSettled([pending, mcp(), sessions.historyVersioned(sessionId, cwd)]);
          expect.soft(result[2]).toMatchObject({ status: 'fulfilled', value: { entries: [] } });
          expect.soft(result[1]).toMatchObject({ status: 'fulfilled', value: { status: 200 } });
          return pending;
        });
        runner.start();
        runner.send('ping', config);
        await expect.poll(() => end.mock.calls[0]?.[0] ?? status.mock.calls, { timeout: 5000 }).toMatchObject({ ok: true });
        expect(boot).toHaveBeenCalledTimes(1);
        expect(record).toHaveBeenCalledTimes(1);
        expect(await sessions.subagentCosts(sessionId, cwd, {} as never)).toEqual([]);
      } else {
        manager.coordinator.setHoldForRestart(true);
        runner.start();
        await expect.poll(() => runner.status).toBe('idle');
        expect(record).not.toHaveBeenCalled();
      }
      expect.soft(await manager['fetchContext'](runner)).toMatchObject(engine === 'pi'
        ? { usedTokens: 12, totalTokens: 10000 } : { usedTokens: 120, totalTokens: 400000 });
      expect.soft(await mcp()).toMatchObject({ status: 200, body: expect.any(Array) });
      expect(await new SessionActivityService({ sessions }).get(sessionId, cwd)).toBeDefined();
      expect.soft((await sessions.usage(sessionId, cwd)).main.total).toMatchObject(engine === 'pi'
        ? { input: 8, output: 4, requests: 1 } : { input: 70, read: 30, output: 20, requests: 1 });
      expect((await sessions.historyVersioned(sessionId, cwd)).entries?.length).toBeGreaterThan(1);
      const session = dual.local.registry.peekLocal(sessionId)!;
      const [usage] = ((await session.history()).turns![0] as unknown as { usage: EngineUsage[] }).usage;
      expect(usage.requestId).toMatch(engine === 'pi' ? new RegExp(`^pi-anon:${sessionId}:`) : /^codex:thread-test:turn-1:240$/);
      const expected = { backend: engine, id: usage.requestId, account: 'worker', session: sessionId, at: usage.at,
        layer: 'main', agent: null, toolUseId: null, effort: 'low', create5m: 0, create1h: 0,
        ...(engine === 'pi' ? { model: 'one', accountKind: 'api', input: 8, output: 4, read: 0 }
          : { model: 'gpt-5.5', accountKind: 'subscription', input: 70, read: 30, output: 20, reasoning: 5 }) };
      const rows = () => store.queryRequests().filter(r => r.layer === 'main');
      expect(rows()).toMatchObject([expected]);
      session.stream.publish('usage', usage, usage.at, usage.turnId);
      expect(rows()).toMatchObject([expected]);
      if (isNew) {
        session.stream.publish('usage', { ...usage, scope: 'subagent', toolUseId: 'child', requestId: usage.requestId + ':child' }, usage.at, usage.turnId);
        await expect.poll(() => store.queryRequests().filter(r => r.layer !== 'main'))
          .toMatchObject([{ layer: 'native', toolUseId: 'child', session: sessionId }]);
      } else {
        manager.coordinator.setHoldForRestart(false);
        runner.send('again', config);
        await expect.poll(() => end.mock.calls[0]?.[0] ?? status.mock.calls, { timeout: 5000 }).toMatchObject({ ok: true });
        expect((await sessions.historyVersioned(sessionId, cwd)).entries?.length).toBeGreaterThan(3);
      }
    } finally {
      runner.shutdown();
      await manager.shutdown();
      await dual.dispose();
      await books.dispose();
      store.close();
    }
  }
}, 20000);

it('启动期间排队的首发收到原始故障', async () => {
  const error = fault('ENGINE_UNAVAILABLE', '启动探测失败');
  const onSendFailed = vi.fn();
  const runner = createV2MainEngine({ engine: 'codex', accountId: 'worker', onSendFailed,
    init: { sessionId, cwd: tmpdir(), config: {}, hooks: { onStatus() {}, onExit() {} } } as unknown as RunnerInit,
    nativeId: () => undefined, open: async () => { throw error; } });
  runner.start();
  runner.send('ping', { model: 'test', effort: 'default' }, 'first');
  await runner.whenClosed();
  expect(onSendFailed).toHaveBeenCalledWith('first', error);
});

it('Claude 同时发布帧和 usage 时仅帧采集器记账', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'cosyee-claude-usage-'));
  vi.stubEnv('COSYEE_HOME', cwd);
  const record = vi.spyOn(ledger, 'record').mockImplementation(() => {});
  const collector = new ClaudeSessionCollector({ sessionId, cwd, account: 'worker', accountKind: 'api' });
  const stream = new SessionEvents(sessionId, {}, {});
  const runner = createV2MainEngine({ engine: 'claude', accountId: 'worker', nativeId: () => undefined,
    init: { cwd, sessionId, config: {}, hooks: { onStatus() {}, onSettings() {}, onExit() {},
      onEvent: (frame: unknown) => collector.onEvent(frame) } } as unknown as RunnerInit,
    open: async () => ({ sessionId, state: () => stream.state, close() {},
      info: () => ({ cwd, kind: 'chat', account: { type: 'claude', accountId: 'worker' }, lastSeq: stream.seq }),
      events: (_: unknown, o: { signal: AbortSignal }) => stream.events(undefined, o.signal),
    } as unknown as EngineSession),
  });
  try {
    runner.start();
    await expect.poll(() => runner.status).toBe('idle');
    stream.publish('usage', { requestId: 'msg_a', at: Date.now(), scope: 'main', input: 8, output: 4, cacheWrite: null, cacheRead: null });
    stream.publish('message', { type: 'assistant', message: { id: 'msg_a', model: 'sonnet', role: 'assistant', content: [],
      usage: { input_tokens: 8, output_tokens: 4 } } });
    await expect.poll(() => record.mock.calls.length).toBe(1);
    expect(record.mock.calls[0][0]).toMatchObject({ backend: 'claude', id: 'msg_a', layer: 'main' });
  } finally { runner.shutdown(); await runner.whenClosed(); }
});

it.each([['claude', false], ['codex', true], ['agy', true], ['pi', true]] as const)('%s 的列表用量是否取自引擎库：%s', (type, fromStore) => {
  // Claude 的用量由原生历史统计，引擎库再给一份会重复计入。
  const store = { get: () => ({ kind: 'chat', account: { type } }), usages: () => [], usageVersion: () => 1 };
  const usage = DualApplication.prototype.mainUsage.call({ local: { store } } as unknown as DualApplication, 'session');
  expect(!!usage).toBe(fromStore);
});
