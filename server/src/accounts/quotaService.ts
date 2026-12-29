import { quotaAdviceUntil, type AccountKey, type UnifiedQuotaSnapshot } from '@cosyee/shared';
import { setClaudeRateLimitListener } from '../ledger/collect/claudeSnapshots.js';
import { mergeClaudeEvent } from '../usage.js';
import { freshFullQuota, fullSample, QUOTA_RETRY_MS } from './account-observation.js';
import { claude } from './sources/claude.js';
import { codex } from './sources/codex.js';
import type { AccountService } from './account-service.js';

type Result = UnifiedQuotaSnapshot & { stale: boolean; querySucceeded: boolean };

function waitFor(result: Promise<Result>, signal: AbortSignal | undefined, old: Result): Promise<Result> {
  if (!signal) return result;
  return new Promise((resolve, reject) => {
    const cancel = () => resolve(old);
    signal.addEventListener('abort', cancel, { once: true });
    if (signal.aborted) cancel();
    result.then(resolve, reject).finally(() => signal.removeEventListener('abort', cancel));
  });
}
type Options = { refresh?: boolean; turn?: boolean; signal?: AbortSignal };
const TURN = 180_000;

export function wireQuota(accounts: AccountService, open: () => boolean,
  generation: (id: string) => number | undefined, binding: (session: string) => { engine: string; accountId?: string }) {
  const quotaService = new QuotaService(accounts);
  setClaudeRateLimitListener((ev, id, at) => {
    if (!open()) return;
    const current = generation(id);
    if (current !== undefined) quotaService.noteClaudeEvent(id, ev, at, current);
  });
  return { quotaService, turnEnd(session: string) {
    if (open()) quotaService.turnEnd(binding(session));
  } };
}

/** epoch 随账号换代销毁；请求结束只保留失败时间，不缓存额度。 */
export class QuotaService {
  private readonly failed = new WeakMap<object, number>();

  constructor(private readonly accounts: AccountService, private readonly now = Date.now) {}

  private read(key: AccountKey, source: ReturnType<AccountService['quotaSource']>): Result {
    if (!source) return { family: key.family, windows: [], sampledAt: null, unavailableReason: 'no_data', stale: true, querySucceeded: false };
    const { row, epoch } = source;
    const now = this.now();
    const snapshot = row.unifiedQuota;
    const { at, sample } = fullSample(row);
    const until = quotaAdviceUntil(sample, 'credits' in row);
    const querySucceeded = !source.blocked && until !== null && now < until;
    // 未提交观测的采集失败只影响重试时效，不能替代完整查询的成败。
    const stale = !querySucceeded || sample.status !== 'ok' || !freshFullQuota(at, now)
      || (this.failed.get(epoch) ?? -1) >= (at ?? -1);
    return { ...snapshot, stale, querySucceeded };
  }

  private candidate(key: AccountKey, proofs?: Map<string, object>): Result {
    const source = this.accounts.quotaSource(key, true);
    const result = this.read(key, source);
    if (source?.isolated && !(source.verified && proofs?.get(key.id) === source.verified)) result.querySucceeded = false;
    return result;
  }

  peek(key: AccountKey): Result { return this.candidate(key); }

  /** 证明仅供本次选择使用；采样更换或下一次核对都会使旧证明失效。 */
  advice<T>(ids: string[], choose: (peek: (key: AccountKey) => Result) => T, update?: (result: T) => void): T | Promise<T> {
    const proofs = new Map<string, object>();
    let last: string | undefined, expired = false;
    const verify = (id: string, fresh: boolean) => {
      if (fresh) proofs.delete(id);
      return this.accounts.verifyIsolated({ family: claude.family, id }, fresh)?.catch(() => undefined).then(proof => {
        last = id;
        if (proof && !expired) proofs.set(id, proof);
      });
    };
    const checks: Promise<void>[] = [];
    for (const id of ids) {
      const check = verify(id, false);
      if (check) checks.push(check);
    }
    const pick = () => choose(key => this.candidate(key, proofs));
    if (!checks.length) return pick();
    const selected = (value: T) => value && typeof value === 'object' && 'account' in value
      && typeof value.account === 'string' ? value.account : undefined;
    let result: T;
    const finish = async () => {
      await Promise.all(checks);
      if (expired) return;
      result = pick();
      if (checks.length === 1 || !proofs.size) return;
      // 等待慢候选时，先完成的凭据可能已被原址改写。仅复核获选者，失效后再选。
      let id = selected(result);
      if (id !== undefined) {
        while (id !== undefined && id !== last && proofs.has(id)) {
          await verify(id, true);
          if (expired) return;
          result = pick();
          if (proofs.has(id) && selected(result) !== id) proofs.delete(id);
          id = selected(result);
        }
      } else {
        const members = [...proofs.keys()];
        const survivors: string[] = [];
        let boundary: number | undefined;
        let first = true;
        const completed = await Promise.all(members.map(async id => {
          await verify(id, true);
          const at = performance.now();
          if (proofs.has(id)) survivors.push(id);
          if (first) {
            first = false;
            // 从 Promise 回调排入 nextTick，等本批微任务排空，避免把快返回的时间差当作挂起。
            process.nextTick(() => { boundary = performance.now(); });
          }
          return at;
        }));
        if (!expired && survivors.length > 0 && completed.some(at => boundary !== undefined && at >= boundary)) {
          await Promise.all(survivors.map(id => verify(id, true)));
        }
        if (!expired) result = pick();
      }
    };
    let timer: NodeJS.Timeout;
    const timeout = new Promise<void>(done => {
      timer = setTimeout(() => { expired = true; proofs.clear(); done(); }, 5000);
      timer.unref();
    });
    const final = Promise.race([finish(), timeout]).then(() => expired ? pick() : result).finally(() => clearTimeout(timer));
    if (!update) return final;
    void final.then(update).catch(() => {});
    return pick();
  }

  async get(key: AccountKey, { refresh = false, turn = false, signal }: Options = {}): Promise<Result> {
    if (refresh) this.accounts.retryDirectory(key);
    const verification = this.accounts.verifyIsolated(key);
    if (verification) await verification;
    const source = this.accounts.quotaSource(key, true);
    const old = this.read(key, source);
    if (!source || source.blocked || source.row.disabled || signal?.aborted || ['unsupported', 'vm_unsupported', 'custom_base_url'].includes(old.unavailableReason ?? '')) return old;
    const { epoch, generation } = source;
    const now = this.now();
    const { at: full, sample } = fullSample(source.row);
    if (!refresh) {
      const failed = this.failed.get(epoch) ?? (sample.status === 'failed' ? sample.checkedAt :
        sample.fullFailureAt);
      if (failed != null && now - failed < QUOTA_RETRY_MS) return old;
      // 原绑定确实失效才提前补采；无法建立绑定的完整样本仍按三分钟节流。
      const changed = source.hasBinding && sample.bindingLost;
      if (turn ? !changed && full !== null && now - full < TURN : !old.stale) return old;
    }
    const work = this.accounts.collectQuota(key, generation, refresh).then(ok => {
      const next = this.accounts.quotaSource(key);
      if (next?.epoch !== epoch) return this.read(key, next);
      const { at, sample: after } = fullSample(next.row);
      // 采集器确认没有执行查询（如停机、出口未放行），不能凭旧值制造一次失败。
      if (ok && at === full && after.checkedAt === sample.checkedAt) return this.read(key, next);
      if (!ok || at === null || at <= (full ?? -1)) {
        this.failed.set(epoch, this.now());
        return { ...this.read(key, next), stale: true };
      }
      this.failed.delete(epoch);
      return this.read(key, next);
    });
    if (!refresh && !turn && old.sampledAt !== null) {
      void work.catch(() => {});
      return old;
    }
    return waitFor(work, signal, old);
  }

  kiroTurnEnd(id: string): void {
    const key = { family: claude.family, id } as const;
    const row = this.accounts.quotaSource(key)?.row;
    if (row?.family !== claude.family || !row.kiro || row.disabled || row.login.status !== 'loggedIn') return;
    void this.get(key, { turn: true }).catch(() => {});
  }

  turnEnd({ engine, accountId }: { engine: string; accountId?: string }): void {
    if (!accountId || (engine !== claude.family && engine !== codex.family)) return;
    const key = { family: engine, id: accountId } as const;
    const row = this.accounts.quotaSource(key)?.row;
    if (!row || row.disabled || row.login.status !== 'loggedIn') return;
    if (row.family === claude.family ? row.api || row.kiro || row.codebuddy : row.family !== codex.family || row.authMode !== 'chatgpt') return;
    void this.get(key, { turn: true }).catch(() => {});
  }

  noteClaudeEvent(id: string, ev: unknown, at: number, generation: number): void {
    const key = { family: 'claude', id } as const;
    const source = this.accounts.quotaSource(key);
    if (!source || source.generation !== generation) return;
    const { row } = source;
    if (row.family !== key.family || row.api || row.kiro || row.disabled || at <= (row.quota.checkedAt ?? -1)) return;
    const info = mergeClaudeEvent(this.accounts.previousUsage(key), ev, at);
    if (info) this.accounts.noteUsage(id, info, generation);
  }
}
