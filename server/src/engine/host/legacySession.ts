import { isDelegateBackendId, isDelegateEffort, type DelegateBackendId } from '@cosyee/shared';
import type { Manager } from '../../claude/manager.js';
import type { BackendResult } from '../../delegate/backend.js';
import type { LegacySessionPort, LegacyTurnRequest, LegacyTurnResult } from '../../scheduler/legacySession.js';
import { delegateEfforts } from '../../workspaces.js';
import { assistantText, cancelMessage } from '../consumers/turn.js';
import type { EngineSession } from '../contract.js';
import type { Store } from '../runtime/store.js';
import type { GenericDelegateBackend } from './delegateBackend.js';

type Turn = NonNullable<ReturnType<Store['turnOfMessage']>>;
type Probe =
  | { kind: 'ended'; turn: Turn; id: string }
  | { kind: 'running' | 'queued' | 'reserved' | 'seen' | 'cancelled' | 'absent' };

export interface LegacySessionDeps {
  store: Store;
  /** 只看已存在的会话句柄，不为取消而拉起会话 */
  peek(sessionId: string): EngineSession | undefined;
  manager: Pick<Manager, 'deliverScheduledTurn' | 'scheduledTurnHeld' | 'cancelScheduledMessage' | 'onTurnEnd'>;
  backendFor(id: DelegateBackendId): Pick<GenericDelegateBackend, 'run' | 'isBusy'> | null | undefined;
  now?(): number;
  pollMs?: number;
  cancelTimeoutMs?: number;
}

/** 投递标记：先写后投，重启后据此认出"可能投过"，不再补发 */
const MARK = 'schedule';
const MARK_TTL = 30 * 86_400_000;
const RESERVED_MS = 60_000;
const SEEN_MS = 10_000;
const ABSENT_MS = 15_000;
const OK_STOP = new Set(['end_turn', 'max_tokens', 'max_turn_requests']);

function sleep(ms: number, signal: AbortSignal, wake?: (fn: () => void) => () => void) {
  return new Promise<void>(resolve => {
    const done = () => { clearTimeout(timer); signal.removeEventListener('abort', done); off?.(); resolve(); };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
    const off = wake?.(done);
  });
}

function turnText(store: Store, s: string, turn: Turn) {
  if (turn.text) return turn.text;
  let last = '', streamed = '';
  for (const frame of store.turnFrames(s, turn.turnId)) {
    const part = assistantText(frame);
    if (!part) continue;
    if (part.delta) streamed += part.text;
    else { last = part.text; streamed = ''; }
  }
  return (streamed || last).trim() || undefined;
}

export function createLegacySessionPort(deps: LegacySessionDeps): LegacySessionPort {
  const { store, manager } = deps;
  const now = deps.now ?? Date.now;
  const pollMs = deps.pollMs ?? 1000;

  /** 跟着重发换的新编号走，最多几跳 */
  function resolveId(s: string, id: string) {
    for (let i = 0; i < 8; i++) {
      const next = store.receipts.stateOf(s, id);
      if (next?.state !== 'resent' || !next.replacement) return { id, receipt: next };
      id = next.replacement;
    }
    return { id, receipt: store.receipts.stateOf(s, id) };
  }

  function probe(s: string, runId: string, claude: boolean): Probe {
    const { id, receipt } = resolveId(s, runId);
    const turn = store.turnOfMessage(s, id);
    if (turn?.outcome) return { kind: 'ended', turn, id };
    if (turn) return { kind: 'running' };
    if (receipt?.state === 'withdrawn' || receipt?.state === 'discarded') return { kind: 'cancelled' };
    if (receipt?.state === 'reserved') return { kind: 'reserved' };
    if (store.seen(s, id)) return store.pending(s).some(item => item.messageId === id) ? { kind: 'queued' } : { kind: 'seen' };
    if (claude && (store.intents('send', s).some(row => row.id === id) || manager.scheduledTurnHeld(s, id))) return { kind: 'queued' };
    return { kind: 'absent' };
  }

  function marked(s: string, runId: string) {
    const cutoff = now() - MARK_TTL;
    let found = false;
    for (const row of store.intents<{ at?: number }>(MARK, s)) {
      if (row.id === runId) found = true;
      else if (typeof row.data?.at !== 'number' || row.data.at < cutoff) store.finishIntent(s, MARK, row.id);
    }
    return found;
  }

  function ended(p: Extract<Probe, { kind: 'ended' }>, s: string, cancelled: boolean, accountId?: string): LegacyTurnResult {
    const text = turnText(store, s, p.turn);
    const account = accountId ? { accountId } : {};
    switch (p.turn.outcome) {
      case 'ok': return { state: 'done', text, ...account };
      case 'interrupted': return cancelled ? { state: 'cancelled' } : { state: 'failed', reason: '回合被中断', text, ...account };
      default: return { state: 'failed', reason: p.turn.error?.message || '回合执行失败', text, ...account };
    }
  }

  async function runClaude(r: LegacyTurnRequest): Promise<LegacyTurnResult> {
    const s = r.sessionId;
    let first = probe(s, r.runId, true);
    let accountId: string | undefined;
    let release: (() => void) | undefined;
    if (first.kind === 'ended') return ended(first, s, false);
    if (first.kind === 'cancelled') return { state: 'cancelled' };
    if (first.kind === 'absent') {
      if (marked(s, r.runId)) return { state: 'unknown', reason: '上次运行的消息记录已不在会话里' };
      store.intent(s, MARK, 'sent', { at: now() }, r.runId);
      let sent: Awaited<ReturnType<Manager['deliverScheduledTurn']>>;
      try {
        sent = await manager.deliverScheduledTurn({ sessionId: s, runId: r.runId, text: r.prompt, accountId: r.accountId, signal: r.signal });
      } catch (error) {
        // 报错时可能已经落库，标记留着。
        if (probe(s, r.runId, true).kind === 'absent' && !manager.scheduledTurnHeld(s, r.runId)) store.finishIntent(s, MARK, r.runId);
        throw error;
      }
      if (sent.state === 'unavailable') {
        store.finishIntent(s, MARK, r.runId);
        return { state: 'unavailable', cause: sent.cause, ...(sent.reason ? { reason: sent.reason } : {}) };
      }
      accountId = sent.accountId;
      release = sent.release;
    }
    let off: (() => void) | undefined;
    let cancelling: Promise<boolean> | undefined;
    async function withdraw() {
      const { id } = resolveId(s, r.runId);
      const session = deps.peek(s);
      // 会话撤回失败也要清理宿主暂扣的消息。
      try {
        if (session) await cancelMessage(session, id);
      } finally {
        await manager.cancelScheduledMessage(s, id);
      }
      return true;
    }
    const cancel = () => {
      // abort 回调不能向事件循环抛错；等待方复用同一次撤回并核对终态。
      cancelling ??= withdraw().catch(() => false);
    };
    try {
      if (release) first = probe(s, r.runId, true);
      r.onAccepted(accountId);
      let wake: (() => void) | undefined;
      off = manager.onTurnEnd(s, () => wake?.());
      if (r.signal.aborted) cancel();
      else r.signal.addEventListener('abort', cancel, { once: true });
      let since = now();
      let last = first.kind;
      for (;;) {
        if (cancelling) {
          // 终态可能已落库但通知尚未到达，不让撤回阻塞已结束的回合。
          let current: Probe | undefined;
          try { current = probe(s, r.runId, true); } catch { /* 撤回后再查 */ }
          if (current?.kind === 'ended') return ended(current, s, true, accountId);
          // 只限制占用的等待时间，不中断撤回；迟到的拒绝已由 cancel 接住。
          let timer: ReturnType<typeof setTimeout> | undefined;
          const timeout = new Promise<'timeout'>(resolve => {
            timer = setTimeout(() => resolve('timeout'), deps.cancelTimeoutMs ?? 5_000);
          });
          const withdrawn = await Promise.race([cancelling, timeout]).finally(() => clearTimeout(timer));
          try {
            const final = probe(s, r.runId, true);
            if (final.kind === 'ended') return ended(final, s, true, accountId);
            if (final.kind === 'cancelled' || withdrawn === true) return { state: 'cancelled' };
            if (withdrawn === 'timeout') return { state: 'unknown', reason: '撤回未在时限内完成' };
          } catch {
            return { state: 'unknown', reason: '撤回后无法核实消息状态' };
          }
          return { state: 'unknown', reason: '消息撤回失败，未确认最终状态' };
        }
        const p = probe(s, r.runId, true);
        if (p.kind === 'ended') return ended(p, s, false, accountId);
        if (p.kind === 'cancelled') return { state: 'cancelled' };
        if (p.kind !== last) { since = now(); last = p.kind; }
        const waited = now() - since;
        if (p.kind === 'reserved' && waited >= RESERVED_MS) return { state: 'unknown', reason: '消息投递结果长时间未确认' };
        if (p.kind === 'seen' && waited >= SEEN_MS) return { state: 'unknown', reason: '消息已送达，但找不到对应的回合' };
        if (p.kind === 'absent' && waited >= ABSENT_MS) return { state: 'unknown', reason: '消息已交给会话，但之后找不到' };
        await sleep(pollMs, r.signal, fn => { wake = fn; return () => { wake = undefined; }; });
      }
    } finally {
      try {
        r.signal.removeEventListener('abort', cancel);
        off?.();
      } finally {
        release?.();
      }
    }
  }

  function fromResult(result: BackendResult): LegacyTurnResult {
    const account = result.accountId ? { accountId: result.accountId } : {};
    return OK_STOP.has(result.stopReason)
      ? { state: 'done', text: result.response, ...account }
      : { state: 'failed', reason: result.response.slice(0, 500) || '回合结束：' + result.stopReason, text: result.response, ...account };
  }

  async function runDelegate(r: LegacyTurnRequest, engine: DelegateBackendId): Promise<LegacyTurnResult> {
    const s = r.sessionId;
    const backend = deps.backendFor(engine);
    if (!backend) return { state: 'unavailable', cause: 'not-found', reason: '委派后端不可用' };
    // 委派回合不跨重启续跑：查到投过就只认已结束的回合。
    const before = probe(s, r.runId, false);
    if (before.kind === 'ended') return ended(before, s, false);
    if (before.kind !== 'absent') return { state: 'unknown', reason: '上次运行的回合没有结束记录' };
    if (marked(s, r.runId)) return { state: 'unknown', reason: '上次运行的消息记录已不在会话里' };
    const effort = !delegateEfforts(engine, 'task').length ? null
      : isDelegateEffort(r.effort) ? r.effort : engine === 'codex' ? null : 'none';
    const resume = { model: r.model || null, effort } as const;
    let accepted = false;
    for (;;) {
      while (backend.isBusy(s)) {
        await sleep(pollMs, r.signal);
        if (r.signal.aborted) return { state: 'cancelled' };
      }
      store.intent(s, MARK, 'sent', { at: now() }, r.runId);
      try {
        const result = await backend.run({
          cwd: r.cwd, cwdExplicit: true, prompt: r.prompt, signal: r.signal, readOnly: r.readOnly,
          sessionId: s, accountId: r.accountId, resume, defaults: resume, messageId: r.runId, taskId: r.runId,
          legacy: { backend: engine, sessionId: s, accountId: r.accountId, cwd: r.cwd },
          onSession: (_sid, accountId) => { if (!accepted) { accepted = true; r.onAccepted(accountId); } },
        });
        return fromResult(result);
      } catch (error) {
        if (r.signal.aborted) return { state: 'cancelled' };
        const message = error instanceof Error ? error.message : String(error);
        const after = probe(s, r.runId, false);
        if (after.kind === 'ended') return ended(after, s, false);
        if (after.kind !== 'absent') return { state: 'failed', reason: message.slice(0, 500) };
        // 引擎库里没有这条消息：确定没有投递。
        store.finishIntent(s, MARK, r.runId);
        if (!accepted && message.includes('正在执行中')) continue;
        return { state: 'unavailable', cause: message.includes('账号') ? 'account' : 'not-found', reason: message.slice(0, 480) };
      }
    }
  }

  interface InflightWaiter {
    signal: AbortSignal;
    onAccepted: (accountId?: string) => void;
    resolve: (result: LegacyTurnResult) => void;
    reject: (error: unknown) => void;
    onAbort: () => void;
  }

  interface InflightEntry {
    ac: AbortController;
    waiters: Set<InflightWaiter>;
    accepted: boolean;
    accountId?: string;
    promise: Promise<LegacyTurnResult>;
  }

  const inflight = new Map<string, InflightEntry>();

  return {
    run(r) {
      r.signal.throwIfAborted();
      const engine = r.engine;
      if (engine !== 'claude' && !isDelegateBackendId(engine)) {
        return Promise.resolve({ state: 'unavailable', cause: 'not-found', reason: '未知委派后端' });
      }
      const key = r.sessionId + '\0' + r.runId;
      return new Promise<LegacyTurnResult>((resolve, reject) => {
        let entry = inflight.get(key);
        const created = !entry;
        if (!entry) {
          const ac = new AbortController();
          entry = { ac, waiters: new Set(), accepted: false, promise: undefined as unknown as Promise<LegacyTurnResult> };
          inflight.set(key, entry);
        }
        const current = entry;
        const waiter: InflightWaiter = {
          signal: r.signal,
          onAccepted: r.onAccepted,
          resolve,
          reject,
          onAbort: () => {
            if (!current.waiters.delete(waiter)) return;
            if (current.waiters.size === 0) {
              current.ac.abort();
              current.promise.then(resolve, reject);
            } else {
              resolve({ state: 'cancelled' });
            }
          },
        };
        current.waiters.add(waiter);
        r.signal.addEventListener('abort', waiter.onAbort, { once: true });
        if (!created) {
          if (current.accepted) r.onAccepted(current.accountId);
          return;
        }
        const shared: LegacyTurnRequest = {
          ...r,
          signal: current.ac.signal,
          onAccepted: accountId => {
            if (current.accepted) return;
            current.accepted = true;
            current.accountId = accountId;
            for (const w of current.waiters) w.onAccepted(accountId);
          },
        };
        current.promise = (engine === 'claude' ? runClaude(shared) : runDelegate(shared, engine));
        current.promise.then(
          result => {
            if (inflight.get(key) === current) inflight.delete(key);
            for (const w of current.waiters) {
              w.signal.removeEventListener('abort', w.onAbort);
              w.resolve(result);
            }
            current.waiters.clear();
          },
          error => {
            if (inflight.get(key) === current) inflight.delete(key);
            for (const w of current.waiters) {
              w.signal.removeEventListener('abort', w.onAbort);
              w.reject(error);
            }
            current.waiters.clear();
          },
        );
      });
    },
  };
}
