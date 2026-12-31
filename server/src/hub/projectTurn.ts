import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { backendForGroup, familyForBackend, isDelegateAccountGroup, isDelegateBackendId } from '@cosyee/shared';
import type { ObservedRun, ObservedRunner } from '../engine/host/oneshotRunner.js';
import type { AuxiliaryTextUsageInfo } from '../translate/auxiliaryText.js';
import type { TranslateRunner, TranslateRunResult } from '../translate/engine.js';
import type { FrontTextDeps } from './frontText.js';

/** 每个角色独占一次无工具回合；宿主负责核实 registry、位置及实时授权。 */
export async function projectTurn(deps: FrontTextDeps, system: string, input: string, signal: AbortSignal): Promise<string> {
  const { backend, group, model, accountId, generation, machine, placement, tools } = deps.binding;
  const { timeoutMs } = deps;
  if (!isDelegateBackendId(backend) || !isDelegateAccountGroup(group) || backendForGroup(group) !== backend ||
      !model?.trim() || !accountId?.trim() || !Number.isSafeInteger(generation) || generation <= 0 ||
      machine !== 'local' || placement !== 'host' || tools !== false || !system?.trim() || !input?.trim() ||
      !Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2_147_483_647 ||
      typeof deps.onUsage !== 'function') throw new Error('角色回合配置无效');

  const id = randomUUID();
  const step = Object.freeze({ backend, group, model });
  const deadline = new AbortController();
  const combined = AbortSignal.any([signal, deps.signal, deadline.signal]);
  const timer = setTimeout(() => deadline.abort(), timeoutMs);
  let cancel!: () => void;
  const cancelled = new Promise<void>(resolve => { cancel = resolve; });
  combined.addEventListener('abort', cancel, { once: true });
  let runner: (TranslateRunner & Partial<Pick<ObservedRunner, 'stop' | 'frontBinding'>>) | undefined;
  let result: TranslateRunResult | void;
  let running: Promise<TranslateRunResult> | undefined;
  let sent = false;
  let mismatch = false;
  let observing = true;
  const recorded = new Map<string, Pick<AuxiliaryTextUsageInfo, 'point' | 'meta'>>();

  function check() {
    combined.throwIfAborted();
    const actual = deps.authorize(runner);
    const opened = runner?.frontBinding;
    if (actual?.machine !== machine || actual.placement !== placement || actual.tools !== false ||
        actual.backend !== backend || actual.group !== group || actual.model !== model ||
        actual.accountId !== accountId || actual.generation !== generation ||
        (runner && (!runner.oneShot || !runner.stop || opened?.account.type !== backend ||
          opened.account.accountId !== accountId || opened.model !== model || runner.accountId !== accountId ||
          (runner.modelLabel !== undefined && runner.modelLabel !== model) ||
          runner.accountFamily !== familyForBackend(backend) || runner.accountGeneration !== generation ||
          runner.accountCurrent?.() !== true))) throw new Error('角色回合绑定无效');
    combined.throwIfAborted();
  }

  try {
    check();
    const factory = deps.textFactory(accountId);
    check();
    runner = factory.create(step, { systemPrompt: system, rawMessage: true });
    await Promise.race([runner.ready, cancelled]);
    check();
    const request: ObservedRun = {
      lang: 'zh', text: input, signal: combined, onDelta: () => {},
      onSendState(state) { sent = state === 'sent'; },
      onStopEvidence() { mismatch = true; },
      onUsage(point, meta) {
        if (!observing) return;
        if (meta.backend !== backend || meta.account !== accountId || point.tools?.length ||
            (point.model && point.model !== model)) mismatch = true;
        const frame = { point, meta };
        if (isDeepStrictEqual(recorded.get(point.id), frame)) return;
        try {
          const snapshot = structuredClone(frame);
          deps.onUsage(id, { step, point, meta, accountId: meta.account });
          recorded.set(snapshot.point.id, snapshot);
        } catch { /* 账本失败不重发角色输入 */ }
      },
    };
    running = runner.run(request);
    result = await Promise.race([running, cancelled]);
    check();
  } catch {
    // 不透传原生错误或取消原因，其中可能含提示词、账号或上游响应。
    throw new Error(combined.aborted ? '角色回合取消或超时' : '角色回合执行失败');
  } finally {
    clearTimeout(timer);
    combined.removeEventListener('abort', cancel);
    let limit: ReturnType<typeof setTimeout> | undefined;
    try {
      if (runner) {
        const shutdown = runner.stop ? runner.stop() : runner.dispose();
        const timeout = new Promise<never>((_, reject) => { limit = setTimeout(reject, 5500); });
        const [closed] = await Promise.race([Promise.allSettled([shutdown, running]), timeout]);
        if (closed.status === 'rejected') throw new Error('停止失败');
      }
    } catch {
      throw new Error('角色回合停止失败');
    } finally {
      observing = false;
      clearTimeout(limit);
    }
  }
  if (combined.aborted) throw new Error('角色回合取消或超时');
  if (!sent || mismatch || !result || result.model !== model || typeof result.text !== 'string' || !result.text.trim()) {
    throw new Error('角色回合证据不足');
  }
  return result.text;
}
