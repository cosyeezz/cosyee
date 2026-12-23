import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import type { BackendResult, BackendRunOptions } from '../../delegate/backend.js';
import type { LegacyTurnRequest } from '../../scheduler/legacySession.js';
import { Store } from '../runtime/store.js';
import { createLegacySessionPort, type LegacySessionDeps } from './legacySession.js';

const stores: Store[] = [];
afterEach(() => { for (const s of stores.splice(0)) s.close(); });

it.each(['codex', 'pi', 'agy'] as const)(
  '定时任务对非 Claude 引擎（%s）走委派后端并透传 readOnly，不经主会话投递 meta.auto',
  async engine => {
    const store = new Store(join(process.env.COSYEE_HOME!, `cosyee-auto-routing-${randomUUID()}.sqlite`));
    stores.push(store);
    const manager: LegacySessionDeps['manager'] = {
      deliverScheduledTurn: vi.fn(async () => ({ state: 'unavailable' as const, cause: 'not-found' as const })),
      scheduledTurnHeld: vi.fn(() => false),
      cancelScheduledMessage: vi.fn(async () => {}),
      onTurnEnd: vi.fn(() => () => {}),
    };
    const runs: BackendRunOptions[] = [];
    const backend = {
      isBusy: vi.fn(() => false),
      run: vi.fn(async (o: BackendRunOptions): Promise<BackendResult> => {
        runs.push(o);
        o.onSession?.(o.sessionId!, 'acc-1');
        return { stopReason: 'end_turn', response: '只读完成', sessionId: o.sessionId!, accountId: 'acc-1', toolCalls: 0 };
      }),
    };
    const port = createLegacySessionPort({
      store,
      manager,
      pollMs: 5,
      peek: () => undefined,
      backendFor: id => (id === engine ? backend : null),
    });
    const req: LegacyTurnRequest = {
      sessionId: `s-${engine}`,
      engine,
      cwd: '/work',
      runId: 'run-1',
      prompt: '检查状态',
      readOnly: true,
      signal: new AbortController().signal,
      onAccepted: () => {},
    };
    const res = await port.run(req);
    expect(res).toEqual({ state: 'done', text: '只读完成', accountId: 'acc-1' });
    expect(manager.deliverScheduledTurn).not.toHaveBeenCalled();
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ sessionId: `s-${engine}`, readOnly: true, messageId: 'run-1' });
  },
);
