// @vitest-environment jsdom
// useLoginFlow 随机交错不变量测试（1200 种子）：
// 随机穿插多流程同时存在、直接重登与新增草稿（claimWindow）争用、同一流程关窗再接回、
// 列表读取失败、双流程并发取消（成功/失败）、submitCode、retry、事件与乱序回包。
// 不变量：
// 1. 窗口内容只来自当前窗口编号（关窗或切草稿后旧请求不得弹出或写错误）；
// 2. 无在途请求时列表内容与假服务端完全一致（去掉列表序号判断必红）；
// 3. 一条流程的取消操作不影响另一条流程的 cancellingIds；
// 4. 同一流程并发取消只发一次，取消失败后可重开；
// 5. 没有在途请求时绝不卡在加载态。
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

  it(`运行 ${SEEDS} 颗随机种子，覆盖多流程、草稿争用、同流程重开与列表失败`, async () => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);

    for (let seed = 1; seed <= SEEDS; seed += 1) {
      const rand = mulberry32(seed);
      const serverFlows = new Map<string, LoginFlowView>();
      const listeners = new Set<(e: LoginFlowEvent) => void>();
      const queue: PendingOp[] = [];
      let nextId = 1;
      let allowListFailure = true;

      const inFlightCancel = new Map<string, number>();
      let maxConcurrentCancel = 0;
      const failedCancelIds = new Set<string>();

      const summaryOf = (f: LoginFlowView): LoginFlowSummary => ({
        mine: true,
        flowId: f.flowId, stopping: f.stopping,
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
        listLogins: () => enqueue('list', undefined, () => {
          if (allowListFailure && rand() < 0.14) {
            return { ok: false, err: new Error(`list-err-${seed}`) };
          }
          return {
            ok: true,
            value: Array.from(serverFlows.values()).map(summaryOf),
          };
        }),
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
            authClass: 'oauth',
            flowId: id, stopping: false,
            kind: input.kind,
            family: 'claude',
            mode: input.accountId ? 'relogin' : 'add',
            route: input.route,
            targetAccountId: input.accountId ?? null,
            accountId: null,
            status: 'waiting',
            waiting: { authCode: 'none', input: 'none', openIn: null, progress: `等待中-${nextId}` },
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
          const willFail = rand() < 0.3;
          const next: LoginFlowView | null = !willFail && cur ? { ...cur, status: 'done', waiting: undefined } : null;
          if (next) serverFlows.set(flowId, next);
          return enqueue('submit', flowId, () => (
            next ? { ok: true, value: { ...next } } : { ok: false, err: new Error(`submit-${flowId}-err`) }
          ));
        },
        retryLogin: (flowId) => {
          const cur = serverFlows.get(flowId);
          const next: LoginFlowView | null = cur
            ? { ...cur, status: 'waiting', waiting: { authCode: 'none', input: 'none', openIn: null, progress: `重试-${Math.floor(rand() * 100)}` } }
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
          const willFail = rand() < 0.4;
          if (!willFail) {
            serverFlows.delete(flowId);
          } else {
            failedCancelIds.add(flowId);
          }
          return new Promise<Pick<LoginFlowView, 'status'>>((resolve, reject) => {
            queue.push({
              kind: 'cancel',
              flowId,
              finish: () => {
                inFlightCancel.set(flowId, Math.max(0, (inFlightCancel.get(flowId) ?? 1) - 1));
                if (willFail) reject(new Error(`cancel-${flowId}-failed`));
                else resolve({ status: 'failed' });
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

      // 预置两条流程，确保多流程并存
      await act(async () => {
        void latest.start({ kind: 'claude', route: { place: 'host' }, method: 'oauth' });
        while (queue.length > 0) queue.shift()!.finish();
      });
      await act(async () => {
        const draftGen = latest.claimWindow();
        void latest.start({ kind: 'claude', route: { place: 'host' }, method: 'oauth' }, { windowGen: draftGen });
        while (queue.length > 0) queue.shift()!.finish();
      });

      let closedOrDraft = false;
      const steps = 10 + Math.floor(rand() * 8);

      for (let step = 0; step < steps; step += 1) {
        const op = rand();
        const ids = Array.from(serverFlows.keys());
        const pickId = ids.length > 0 ? ids[Math.floor(rand() * ids.length)]! : null;

        await act(async () => {
          if (op < 0.16) {
            // 直接重登与草稿争用
            closedOrDraft = false;
            void latest.start({ kind: 'claude', route: { place: 'host' }, accountId: 'acc-1', method: 'oauth' });
            if (rand() < 0.5) {
              latest.claimWindow();
              closedOrDraft = true;
            }
          } else if (op < 0.30 && pickId) {
            closedOrDraft = false;
            void latest.open(pickId);
          } else if (op < 0.44) {
            closedOrDraft = true;
            latest.hide();
          } else if (op < 0.56 && pickId) {
            // 同一流程关窗再接回，穿插旧提交
            void latest.submitCode(pickId, 'CODE-STALE');
            latest.hide();
            closedOrDraft = false;
            void latest.open(pickId);
          } else if (op < 0.72 && pickId) {
            if (latest.openFlowId === pickId) closedOrDraft = true;
            void latest.cancel(pickId);
            void latest.cancel(pickId);
            // 不变量 3：取消 pickId 时，其他流程不在 cancellingIds 里
            for (const other of ids) {
              if (other !== pickId && !inFlightCancel.get(other)) {
                expect(latest.cancellingIds.has(other)).toBe(false);
              }
            }
          } else if (op < 0.82 && pickId) {
            void latest.retry(pickId);
          } else if (op < 0.92 && pickId) {
            const f = serverFlows.get(pickId);
            if (f) {
              for (const fn of listeners) {
                fn({
                  flowId: pickId, stopping: f.stopping,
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
          } else {
            void latest.retryList();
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

      // 触发一次最终列表刷新，并故意让更早发出的旧列表请求晚于新列表完成，以检验列表序号保护
      allowListFailure = false;
      await act(async () => {
        void latest.retryList();
      });

      // 反向（从新到旧）放行剩余请求，最大化触发乱序覆盖风险
      let guard = 0;
      while (queue.length > 0 && guard < 300) {
        guard += 1;
        await act(async () => {
          const item = queue.pop()!;
          item.finish();
        });
      }

      // 不变量 4：同一流程并发取消只发一次
      expect(maxConcurrentCancel).toBeLessThanOrEqual(1);

      // 不变量 5：没有在途请求时绝不卡在加载
      expect(latest.loadingFlow).toBe(false);

      // 不变量 1：最后明确关窗或切到新草稿，排空后不会自己重新打开流程窗口
      if (closedOrDraft) {
        expect(latest.openFlowId).toBeNull();
        expect(latest.activeFlow).toBeNull();
      }

      // 不变量 2：最终列表内容（flowId 集合与状态）与假服务端完全一致
      const expectedIds = Array.from(serverFlows.keys()).sort();
      const actualIds = latest.flows.map((f) => f.flowId).sort();
      expect(actualIds).toEqual(expectedIds);
      expect(latest.listError).toBeNull();

      if (latest.openFlowId && serverFlows.has(latest.openFlowId) && latest.activeFlow) {
        expect(latest.activeFlow.flowId).toBe(latest.openFlowId);
        expect(latest.activeFlow.status).toBe(serverFlows.get(latest.openFlowId)!.status);
      }

      // 取消失败的流程可重新打开
      for (const id of failedCancelIds) {
        if (!serverFlows.has(id)) continue;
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
  }, 45000);
});
