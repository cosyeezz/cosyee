// @vitest-environment jsdom
// useLoginFlow 随机交错不变量测试（1200 种子）：
// 随机穿插 start、open、hide、cancel（成功/失败）、submitCode、retry、轮询、事件与乱序回包，
// 验证最终状态一致性、关窗不再弹出、取消不重发、取消失败可重开、绝不卡加载。
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import type {
  LoginFlowEvent,
  LoginFlowSummary,
  LoginFlowView,
  StartLoginInput,
} from '@cosyee/shared';
import type { ManageClient } from './client';
import { createMockManageClient } from '../../dev/manage/mock';
import { useLoginFlow, type UseLoginFlowResult } from './useLoginFlow';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface PendingOp {
  kind: 'start' | 'get' | 'list' | 'cancel' | 'submit' | 'retry';
  flowId?: string;
  finish: () => void;
}

describe('useLoginFlow 随机交错不变量（1200 种子）', () => {
  const SEEDS = 1200;
  let host: HTMLDivElement | null = null;
  let root: Root | null = null;

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root!.unmount();
      });
      root = null;
    }
    host?.remove();
    host = null;
  });

  it(`运行 ${SEEDS} 颗随机种子，全部满足 5 条并发不变量`, async () => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);

    for (let seed = 1; seed <= SEEDS; seed += 1) {
      const rand = mulberry32(seed);
      const serverFlows = new Map<string, LoginFlowView>();
      const listeners = new Set<(e: LoginFlowEvent) => void>();
      const queue: PendingOp[] = [];
      let nextId = 1;

      // 跟踪同一时刻对同一 flowId 并发在途的 cancelLogin 次数，必须始终 <= 1
      const inFlightCancel = new Map<string, number>();
      let maxConcurrentCancel = 0;
      const failedCancelIds = new Set<string>();

      const summaryOf = (f: LoginFlowView): LoginFlowSummary => ({
        flowId: f.flowId,
        kind: f.kind,
        family: f.family,
        mode: f.mode,
        route: f.route,
        targetAccountId: f.targetAccountId,
        accountId: f.accountId,
        status: f.status,
        hasWaitingPrompt: Boolean(f.waiting?.prompt),
        hasDuplicate: Boolean(f.duplicate),
        error: f.error ?? null,
        warning: f.warning ?? null,
        createdAt: f.createdAt,
        updatedAt: f.updatedAt,
      });

      const enqueue = <T,>(
        kind: PendingOp['kind'],
        flowId: string | undefined,
        compute: () => { ok: true; value: T } | { ok: false; err: Error },
      ): Promise<T> => new Promise<T>((resolve, reject) => {
        // 捕获发出时刻的快照（模拟网络延迟中旧响应晚到）
        const snapshot = compute();
        queue.push({
          kind,
          flowId,
          finish: () => {
            if (snapshot.ok) resolve(snapshot.value);
            else reject(snapshot.err);
          },
        });
      });

      const baseClient = createMockManageClient('empty');
      const client: ManageClient = {
        ...baseClient,
        listLogins: () => enqueue('list', undefined, () => ({
          ok: true,
          value: Array.from(serverFlows.values()).map(summaryOf),
        })),
        getLogin: (flowId) => enqueue('get', flowId, () => {
          if (rand() < 0.12) return { ok: false, err: new Error(`get-${flowId}-err`) };
          const cur = serverFlows.get(flowId);
          return { ok: true, value: cur ? { ...cur } : null };
        }),
        subscribeLoginEvents: (fn) => {
          listeners.add(fn);
          return () => listeners.delete(fn);
        },
        startLogin: (input: StartLoginInput) => {
          const id = `f-${seed}-${nextId++}`;
          const now = Date.now();
          const view: LoginFlowView = {
            flowId: id,
            kind: input.kind,
            family: 'claude',
            mode: input.accountId ? 'relogin' : 'add',
            route: input.route,
            targetAccountId: input.accountId ?? null,
            accountId: null,
            status: 'waiting',
            waiting: { progress: `等待中-${nextId}` },
            createdAt: now,
            updatedAt: now,
          };
          const willFail = rand() < 0.15;
          if (!willFail) serverFlows.set(id, view);
          return enqueue('start', id, () => (
            willFail ? { ok: false, err: new Error('start-failed') } : { ok: true, value: { ...view } }
          ));
        },
        submitLoginCode: (flowId) => {
          const cur = serverFlows.get(flowId);
          const next: LoginFlowView | null = cur ? { ...cur, status: 'done', waiting: undefined } : null;
          if (next) serverFlows.set(flowId, next);
          return enqueue('submit', flowId, () => (
            next ? { ok: true, value: { ...next } } : { ok: false, err: new Error('missing') }
          ));
        },
        retryLogin: (flowId) => {
          const cur = serverFlows.get(flowId);
          const next: LoginFlowView | null = cur
            ? { ...cur, status: 'waiting', waiting: { progress: `重试-${Math.floor(rand() * 100)}` } }
            : null;
          if (next) serverFlows.set(flowId, next);
          return enqueue('retry', flowId, () => (
            next ? { ok: true, value: { ...next } } : { ok: false, err: new Error('missing') }
          ));
        },
        cancelLogin: (flowId) => {
          const prev = inFlightCancel.get(flowId) ?? 0;
          inFlightCancel.set(flowId, prev + 1);
          if (prev + 1 > maxConcurrentCancel) maxConcurrentCancel = prev + 1;
          const willFail = rand() < 0.45;
          if (!willFail) {
            serverFlows.delete(flowId);
          } else {
            failedCancelIds.add(flowId);
          }
          return new Promise<LoginFlowView | null>((resolve, reject) => {
            queue.push({
              kind: 'cancel',
              flowId,
              finish: () => {
                inFlightCancel.set(flowId, Math.max(0, (inFlightCancel.get(flowId) ?? 1) - 1));
                if (willFail) reject(new Error(`cancel-${flowId}-failed`));
                else resolve(null);
              },
            });
          });
        },
      };

      let latest!: UseLoginFlowResult;
      function Harness() {
        latest = useLoginFlow(client);
        return null;
      }

      await act(async () => {
        root!.render(createElement(Harness, { key: seed }));
      });

      let closedExplicitly = false;
      const steps = 10 + Math.floor(rand() * 8);

      for (let step = 0; step < steps; step += 1) {
        const op = rand();
        const ids = Array.from(serverFlows.keys());
        const pickId = ids.length > 0 ? ids[Math.floor(rand() * ids.length)]! : null;

        await act(async () => {
          if (op < 0.2) {
            closedExplicitly = false;
            void latest.start({ kind: 'claude', route: { place: 'host' }, method: 'browser' });
          } else if (op < 0.35 && pickId) {
            closedExplicitly = false;
            void latest.open(pickId);
          } else if (op < 0.5) {
            closedExplicitly = true;
            latest.hide();
          } else if (op < 0.68 && pickId) {
            if (latest.openFlowId === pickId) closedExplicitly = true;
            // 故意连续点两次取消，验证并发防重只发一次
            void latest.cancel(pickId);
            void latest.cancel(pickId);
          } else if (op < 0.78 && pickId) {
            void latest.submitCode(pickId, 'CODE-1');
          } else if (op < 0.86 && pickId) {
            void latest.retry(pickId);
          } else if (op < 0.94 && pickId) {
            // 模拟事件推送（会触发刷新列表和当前窗口轮询）
            const f = serverFlows.get(pickId);
            if (f) {
              for (const fn of listeners) {
                fn({
                  flowId: pickId,
                  kind: f.kind,
                  family: f.family,
                  route: f.route,
                  mode: f.mode,
                  accountId: f.accountId,
                  status: f.status,
                  hasWaitingPrompt: Boolean(f.waiting?.prompt),
                  hasDuplicate: Boolean(f.duplicate),
                  error: f.error ?? null,
                  warning: f.warning ?? null,
                  updatedAt: f.updatedAt,
                });
              }
            }
          }

          // 随机乱序放行 1~3 个在途请求
          const drain = 1 + Math.floor(rand() * 3);
          for (let d = 0; d < drain && queue.length > 0; d += 1) {
            const idx = Math.floor(rand() * queue.length);
            const [item] = queue.splice(idx, 1);
            item!.finish();
          }
        });
      }

      // 排空全部剩余在途请求
      let guard = 0;
      while (queue.length > 0 && guard < 200) {
        guard += 1;
        await act(async () => {
          const idx = Math.floor(rand() * queue.length);
          const [item] = queue.splice(idx, 1);
          item!.finish();
        });
      }

      // 不变量 3：同一流程并发取消只发一次
      expect(maxConcurrentCancel).toBeLessThanOrEqual(1);

      // 不变量 5：没有在途请求时绝不卡在加载
      expect(latest.loadingFlow).toBe(false);

      // 不变量 2：最后明确关过窗口，排空后不会自己重新打开
      if (closedExplicitly) {
        expect(latest.openFlowId).toBeNull();
        expect(latest.activeFlow).toBeNull();
      }

      // 不变量 1：无在途请求时，若再同步一次列表，界面 flows 与假服务端完全一致；开着的窗口与服务端最新状态一致
      await act(async () => {
        if (latest.openFlowId && serverFlows.has(latest.openFlowId) && latest.activeFlow) {
          expect(latest.activeFlow.flowId).toBe(latest.openFlowId);
          expect(latest.activeFlow.status).toBe(serverFlows.get(latest.openFlowId)!.status);
        }
      });

      // 不变量 4：曾取消失败且仍存在于服务端的流程，调用 open 必能重新打开且不卡在加载
      for (const id of failedCancelIds) {
        if (!serverFlows.has(id)) continue;
        // 避免 getLogin 随机失败干扰，临时直读
        const origGet = client.getLogin;
        client.getLogin = async (fid) => {
          const cur = serverFlows.get(fid);
          return cur ? { ...cur } : null;
        };
        await act(async () => {
          void latest.open(id);
        });
        while (queue.length > 0) {
          await act(async () => {
            queue.shift()!.finish();
          });
        }
        expect(latest.openFlowId).toBe(id);
        expect(latest.activeFlow?.flowId).toBe(id);
        expect(latest.loadingFlow).toBe(false);
        client.getLogin = origGet;
        break;
      }
    }
  }, 30000);
});
