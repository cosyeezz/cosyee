import type { AccountKey, UnifiedQuotaSnapshot } from '@cosyee/shared';
import { mergeClaudeEvent } from '../usage.js';
import type { AccountService } from './account-service.js';

type Result = UnifiedQuotaSnapshot & { stale: boolean };
type Flight = { manual: boolean; result: Promise<Result> };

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
const TTL = 60_000;
const RETRY = 30_000;
const TURN = 180_000;

/** epoch 随账号换代销毁；请求结束只保留失败时间，不缓存额度。 */
export class QuotaService {
  private readonly pending = new WeakMap<object, Flight>();
  private readonly failed = new WeakMap<object, number>();

  constructor(private readonly accounts: AccountService, private readonly now = Date.now) {}

  private read(key: AccountKey, source = this.accounts.quotaSource(key)): Result {
    if (!source) return { family: key.family, windows: [], sampledAt: null, unavailableReason: 'no_data', stale: true };
    const { row, epoch } = source;
    const now = this.now();
    const snapshot = row.unifiedQuota;
    const at = snapshot.sampledAt;
    const sample = 'credits' in row && row.credits.fetchedAt === at ? row.credits : row.quota;
    const stale = at === null || sample.status === 'failed' || now - at >= TTL || (this.failed.get(epoch) ?? -1) >= at;
    return { ...snapshot, stale };
  }

  peek(key: AccountKey): Result { return this.read(key); }

  async get(key: AccountKey, { refresh = false, turn = false, signal }: Options = {}): Promise<Result> {
    const source = this.accounts.quotaSource(key);
    const old = this.read(key, source);
    if (!source || source.row.disabled || signal?.aborted || ['unsupported', 'vm_unsupported', 'custom_base_url'].includes(old.unavailableReason ?? '')) return old;
    const { row, epoch, generation } = source;
    const now = this.now();
    const full = row.quota.fullAt === undefined ? old.sampledAt : row.quota.fullAt;
    if (!refresh) {
      const failed = this.failed.get(epoch) ?? (row.quota.status === 'failed' ? row.quota.checkedAt : null);
      if (failed != null && now - failed < RETRY) return old;
      if (turn ? full !== null && now - full < TURN : !old.stale) return old;
    }
    let flight = this.pending.get(epoch);
    if (flight && refresh && !flight.manual) {
      await waitFor(flight.result, signal, old);
      if (signal?.aborted || this.accounts.quotaSource(key)?.epoch !== epoch) return this.peek(key);
      return this.get(key, { refresh, signal });
    }
    if (!flight) {
      const work = this.accounts.collectQuota(key, generation, refresh, AbortSignal.timeout(30_000)).catch(() => false).then(() => {
        const next = this.accounts.quotaSource(key);
        if (next?.epoch !== epoch) return this.read(key, next);
        const result = this.read(key, next);
        if (result.sampledAt === null || result.sampledAt <= (old.sampledAt ?? -1)) {
          this.failed.set(epoch, this.now());
          return { ...result, stale: true };
        }
        this.failed.delete(epoch);
        return result;
      }).finally(() => this.pending.delete(epoch));
      flight = { manual: refresh, result: work };
      this.pending.set(epoch, flight);
    }
    if (!refresh && !turn && old.sampledAt !== null) {
      void flight.result.catch(() => {});
      return old;
    }
    return waitFor(flight.result, signal, old);
  }

  noteClaudeEvent(id: string, ev: unknown, at: number, generation: number): void {
    const key = { family: 'claude', id } as const;
    const source = this.accounts.quotaSource(key);
    if (!source || source.generation !== generation) return;
    const { row } = source;
    if (row.family !== key.family || row.api || row.kiro || row.disabled || at <= (row.quota.checkedAt ?? -1)) return;
    const prev = row.quota.value;
    const info = mergeClaudeEvent(prev?.kind === key.family ? prev.info : null, ev, at);
    if (info) this.accounts.noteUsage(id, info, generation);
  }
}
