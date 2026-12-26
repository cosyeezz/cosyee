import { tmpdir } from 'node:os';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { EngineUsage, LedgerAccountKind, LedgerBackend, SessionKind } from '@cosyee/shared';
import type { LedgerRequest } from '../../ledger/sink.js';
import type { DriverEvent, EngineAdapter, EngineDriver } from '../contract.js';
import { fakeAdapter } from '../runtime/fake-adapter.js';
import { createHostTestRegistry } from '../runtime/testing.js';
import { createUsageLedger } from './usageLedger.js';
import { UsageLedgerIndex } from './usageLedgerIndex.js';

const BACKENDS: readonly LedgerBackend[] = [
  'claude', 'codex', 'agy', 'pi', 'codebuddy', 'dsh', 'kirocli',
];

const ACCOUNT_KINDS: Record<LedgerBackend, LedgerAccountKind> = {
  claude: 'subscription',
  codex: 'api',
  agy: 'subscription',
  pi: 'api',
  codebuddy: 'subscription',
  dsh: 'api',
  kirocli: 'kiro',
};

const REQUEST_IDS: Record<LedgerBackend, string> = {
  claude: 'msg_acc_1',
  codex: 'codex:thread:turn:1',
  agy: 'agy:s:t:1',
  pi: 'pi:s:resp:1',
  codebuddy: 'codebuddy:s:m:1',
  dsh: 'dsh:m:1',
  kirocli: 'kirocli:s:t:1',
};

const disposers: (() => Promise<void>)[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const fn of disposers.splice(0)) await fn();
});

async function runUsageTurn(backend: LedgerBackend, kind: SessionKind) {
  const rows: LedgerRequest[] = [];
  const issues: string[] = [];
  const channels = new Map<string, (e: DriverEvent) => void>();

  const { adapter } = fakeAdapter();
  const wrapped: EngineAdapter = {
    ...adapter,
    type: backend,
    async accounts() {
      return (await adapter.accounts()).map(a => ({ ...a, ref: { ...a.ref, type: backend } }));
    },
  };

  let registry!: ReturnType<typeof createHostTestRegistry>;
  const ledger = createUsageLedger({
    index: new UsageLedgerIndex(':memory:'),
    registry: () => registry,
    isUnused: 'empty',
    accountKind: a => ACCOUNT_KINDS[a.type as LedgerBackend],
    record(req) {
      rows.push(req);
    },
    onIssue(code) {
      issues.push(code);
    },
  });

  registry = createHostTestRegistry([wrapped], {
    database: ':memory:',
    onEvent(...args) {
      ledger.onEvent(...args);
    },
  });

  disposers.push(async () => {
    ledger.dispose();
    await registry.dispose();
  });

  const inventory = async () => ({ tools: [], mcp: [] });
  const driver: EngineDriver = {
    async probe() { return { available: true }; },
    async models() { return [{ id: 'm1', label: 'm1', efforts: ['low', 'high'], isDefault: true }]; },
    inventory,
    async start(spec, emit) {
      channels.set(spec.sessionId, emit);
      return {
        native: null,
        inventory,
        async prompt(turn) {
          emit({
            kind: 'turn.start',
            data: {
              turnId: turn.turnId,
              startedBy: 'message',
              startedAt: Date.now(),
              messageIds: turn.messages.map(m => m.messageId),
            },
          });
        },
        async configure() { return { model: { effective: 'now' }, effort: { effective: 'now' } }; },
        async reply() { return { ok: false }; },
        async interrupt() { emit({ kind: 'turn.end', data: { outcome: 'interrupted' } }); },
        async close() { emit({ kind: 'exit', data: { reason: 'closed' } }); },
      };
    },
    async release() {},
    async dispose() {},
  };

  vi.spyOn(registry.placement, 'driver').mockImplementation(async account => ({
    driver,
    paths: undefined,
    account: { accountId: account.accountId, home: tmpdir(), env: {} },
  }));

  const engine = await registry.get(backend);
  const session = await engine.open({
    cwd: tmpdir(),
    kind,
    model: 'm1',
    ...(kind === 'delegate' ? { parent: { sessionId: 'parent-1', taskId: 'task-1' } } : {}),
  });
  await session.warm();
  await session.send({ messageId: 'm1', content: [{ type: 'text', text: 'hello' }] });

  const emit = channels.get(session.sessionId);
  expect(emit).toBeDefined();

  const usage: EngineUsage = {
    requestId: REQUEST_IDS[backend],
    at: 1_800_000_000_001,
    scope: 'main',
    input: 100,
    output: 50,
    cacheRead: 20,
    cacheWrite: 10,
  };
  emit!({ kind: 'usage', data: usage });
  emit!({ kind: 'turn.end', data: { outcome: 'ok' } });

  return { rows, issues };
}

describe('usageLedger 按 SessionSpec.origin.accounting 记账（七引擎 × 四模式）', () => {
  it('七引擎委派会话均由任务管理单独记账，usageLedger 记 0 次（不重记、不漏记）', async () => {
    for (const backend of BACKENDS) {
      const { rows, issues } = await runUsageTurn(backend, 'delegate');
      expect(issues, `${backend} delegate issues`).toEqual([]);
      expect(rows, `${backend} delegate ledger rows`).toHaveLength(0);
    }
  });

  it('七引擎主会话均由 usageLedger 记 1 次，layer 为 main', async () => {
    for (const backend of BACKENDS) {
      const { rows, issues } = await runUsageTurn(backend, 'chat');
      expect(issues, `${backend} chat issues`).toEqual([]);
      expect(rows, `${backend} chat ledger rows`).toHaveLength(1);
      expect(rows[0].layer, `${backend} chat layer`).toBe('main');
    }
  });

  it('七引擎定时任务由 usageLedger 记 1 次：Claude 为 main，其余六引擎为 delegate', async () => {
    for (const backend of BACKENDS) {
      const { rows, issues } = await runUsageTurn(backend, 'automation');
      expect(issues, `${backend} automation issues`).toEqual([]);
      expect(rows, `${backend} automation ledger rows`).toHaveLength(1);
      const expectedLayer = backend === 'claude' ? 'main' : 'delegate';
      expect(rows[0].layer, `${backend} automation layer`).toBe(expectedLayer);
    }
  });

  it('七引擎一次性会话不进入 usageLedger（记 0 次）', async () => {
    for (const backend of BACKENDS) {
      const { rows, issues } = await runUsageTurn(backend, 'oneshot');
      expect(issues, `${backend} oneshot issues`).toEqual([]);
      expect(rows, `${backend} oneshot ledger rows`).toHaveLength(0);
    }
  });
});
