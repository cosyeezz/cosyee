import type { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { backendForGroup, familyForBackend, isDelegateAccountGroup, isDelegateBackendId, type DelegateBackendId } from '@cosyee/shared';
import type { StopEvidence } from '../engine/consumers/turn.js';
import type { ObservedRun, ObservedRunner } from '../engine/host/oneshotRunner.js';
import type { AuxiliaryTextUsageInfo } from '../translate/auxiliaryText.js';
import type { TextRouteStep, TranslateRunner, TranslateRunnerFactory } from '../translate/engine.js';
import type { FrontPort, FrontReply, FrontRequest, FrontResult } from './front.js';

export interface FrontTextBinding {
  backend: DelegateBackendId;
  group: TextRouteStep['group'];
  model: string;
  accountId: string;
  generation: number;
  machine: 'local';
  placement: 'host';
  tools: false;
}

export interface FrontTextDeps {
  binding: Readonly<FrontTextBinding>;
  /** 创建前核授权；传 runner 时还须核实本次实际绑定，不能只回显配置。 */
  authorize(runner?: TranslateRunner): FrontTextBinding | undefined;
  textFactory(pin: string): TranslateRunnerFactory;
  /** 由宿主统一装配，要求仅输出 {kind: 'answer' | 'clarify', text: string} 的 JSON。 */
  systemPrompt: string;
  onUsage(id: string, info: AuxiliaryTextUsageInfo): void;
  timeoutMs: number;
  signal: AbortSignal;
}

function nonempty(value: unknown): value is string {
  return typeof value === 'string' && !!value.trim();
}

function reply(id: string, raw: string): FrontReply | 'unknown' {
  const value = JSON.parse(raw);
  if (!value || (value.kind !== 'answer' && value.kind !== 'clarify') ||
      !nonempty(value.text) || Object.keys(value).length !== 2) return 'unknown';
  return { id, kind: value.kind, text: value.text };
}

export interface FrontStopReceipt {
  id: string;
  /** sending 表示到排空截止仍无受理证据；sent 包括先于 send 返回的匹配回合。 */
  send: 'not-started' | 'sending' | 'sent';
  /** 引擎回合级证据；无错退出也可能合成 interrupted，不代表原生驱动显式确认。 */
  turnEvidence: StopEvidence;
}

interface FrontTextPort extends FrontPort {
  stop(): Promise<FrontStopReceipt[]>;
}

/** db 由宿主持有。oneshot 没有原号查询协议；先占号，崩溃后只能查已保存的答复。 */
export function createFrontTextPort(db: DatabaseSync, deps: FrontTextDeps): FrontTextPort {
  const { systemPrompt, timeoutMs, signal } = deps;
  const pin = Object.freeze({ ...deps.binding });
  const { backend, group, model, accountId, generation } = pin;
  if (!isDelegateBackendId(backend) || !isDelegateAccountGroup(group) || backendForGroup(group) !== backend ||
      !nonempty(model) || !nonempty(accountId) || !Number.isSafeInteger(generation) || generation <= 0 ||
      pin.machine !== 'local' || pin.placement !== 'host' || pin.tools !== false || !nonempty(systemPrompt) ||
      !Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2_147_483_647 || !signal ||
      typeof deps.onUsage !== 'function') throw new Error('前台文本授权或配置无效');
  const step = Object.freeze({ backend, group, model });
  db.exec(`CREATE TABLE IF NOT EXISTS hub_front_text (
    operation TEXT PRIMARY KEY, original TEXT NOT NULL, at INTEGER NOT NULL, reply TEXT
  )`);
  const claim = db.prepare('INSERT INTO hub_front_text(operation,original,at) VALUES(?,?,?) ON CONFLICT(operation) DO NOTHING');
  const lookup = db.prepare('SELECT reply FROM hub_front_text WHERE operation=? AND original=? AND at=?');
  const finish = db.prepare('UPDATE hub_front_text SET reply=? WHERE operation=? AND original=? AND at=? AND reply IS NULL');

  function allowed(runner?: TranslateRunner): boolean {
    const actual = deps.authorize(runner);
    return actual?.machine === 'local' && actual.placement === 'host' && actual.tools === false &&
      actual.backend === backend && actual.group === group && actual.model === model &&
      actual.accountId === accountId && actual.generation === generation &&
      (!runner || (runner.accountId === accountId && runner.accountFamily === familyForBackend(backend) &&
        runner.accountGeneration === generation && runner.accountCurrent?.() === true));
  }

  async function inspect({ id, text, at }: Readonly<FrontRequest>): Promise<FrontResult> {
    const row = lookup.get(JSON.stringify(id), JSON.stringify(text), at);
    return typeof row?.reply === 'string' ? reply(id, row.reply) : 'unknown';
  }

  const active = new Map<string, { cancel(): void; done: Promise<FrontStopReceipt> }>();
  let stopping: Promise<FrontStopReceipt[]> | undefined;
  let failure: Error | undefined;
  function stop() {
    if (stopping) return stopping;
    const pending = [...active.values()];
    stopping = Promise.all(pending.map(item => item.done)).then(receipts => {
      if (failure) throw failure;
      return receipts;
    });
    for (const item of pending) item.cancel();
    return stopping;
  }

  return { inspect, stop, async answer({ id, text, at }): Promise<FrontResult> {
    if (stopping || !nonempty(id) || !nonempty(text) || !Number.isSafeInteger(at)) return 'unknown';
    const key = [JSON.stringify(id), JSON.stringify(text), at] as const;
    if (!claim.run(...key).changes) return inspect({ id, text, at });
    const ac = new AbortController();
    let runner: (TranslateRunner & Partial<Pick<ObservedRunner, 'stop'>>) | undefined;
    let running: Promise<unknown> | undefined;
    const receipt: FrontStopReceipt = { id, send: 'not-started', turnEvidence: 'unknown' };
    const recorded = new Map<string, Pick<AuxiliaryTextUsageInfo, 'point' | 'meta'>>();
    let observing = true;
    let finishStop!: (value: FrontStopReceipt) => void;
    const done = new Promise<FrontStopReceipt>(resolve => { finishStop = resolve; });
    let cancel!: () => void;
    const stopped = new Promise<'unknown'>(resolve => {
      cancel = () => { ac.abort(); resolve('unknown'); };
    });
    active.set(id, { cancel, done });
    const timer = setTimeout(cancel, timeoutMs);
    signal.addEventListener('abort', cancel, { once: true });
    try {
      if (signal.aborted || !allowed() || ac.signal.aborted) return 'unknown';
      const factory = deps.textFactory(accountId);
      if (!allowed() || ac.signal.aborted) return 'unknown';
      runner = factory.create(step, { systemPrompt, rawMessage: true });
      await Promise.race([runner.ready, stopped]);
      if (ac.signal.aborted || !allowed(runner) || signal.aborted || stopping) return 'unknown';
      let mismatch = false;
      const request: ObservedRun = {
        lang: 'zh', text, signal: ac.signal, onDelta: () => {},
        onSendState(state) { if (observing) receipt.send = state; },
        onStopEvidence(value) { if (observing) receipt.turnEvidence = value; },
        onUsage(point, meta) {
          if (!observing) return;
          if (meta.backend !== backend || meta.account !== accountId || point.tools?.length) mismatch = true;
          // 只抑制同操作上次成功写入的完全相同帧；估算修正、最终值和失败重放仍交账本。
          const frame = { point, meta };
          if (isDeepStrictEqual(recorded.get(point.id), frame)) return;
          try {
            const snapshot = structuredClone(frame);
            deps.onUsage(id, { step, point, meta, accountId: meta.account });
            recorded.set(snapshot.point.id, snapshot);
          } catch { /* 记账失败不重发业务，也不抑制下次用量重放 */ }
        },
      };
      const response = runner.run(request);
      running = response;
      const result = await Promise.race([stopped, response]);
      if (result === 'unknown' || ac.signal.aborted || !allowed(runner) || signal.aborted || stopping || mismatch) return 'unknown';
      const parsed = reply(id, result.text);
      if (parsed === 'unknown') return parsed;
      const saved = JSON.stringify({ kind: parsed.kind, text: parsed.text });
      return finish.run(saved, ...key).changes ? parsed : 'unknown';
    } catch {
      return 'unknown';
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', cancel);
      // 业务取消立即返回 unknown；独立生命周期等原回合与关闭回执，不把 close 当成中断证明。
      const settle = async () => {
        let deadline: ReturnType<typeof setTimeout> | undefined;
        try {
          const shutdown = async () => {
            if (runner?.stop) await runner.stop();
            else runner?.dispose();
          };
          const timeout = new Promise<never>((_, reject) => {
            deadline = setTimeout(() => reject(new Error('前台停止超时')), 5500);
          });
          const [closed] = await Promise.race([Promise.allSettled([shutdown(), running]), timeout]);
          if (closed.status === 'rejected') throw closed.reason;
        } catch (error) {
          failure ??= error instanceof Error ? error : new Error('前台停止失败');
        } finally {
          clearTimeout(deadline);
          observing = false;
          active.delete(id);
          finishStop(receipt);
        }
      };
      void settle();
    }
  } };
}
