import type { LedgerRequest } from '../ledger/sink.js';
import { digest, key, read, type Ledger } from './ledger.ts';
import { modelName } from './model.ts';
import { content, type UsageEvent, type Value } from './v1.ts';

function identifier(value: string) {
  return /^[\w.:/@+-]{1,160}$/.test(value) && !/^(sk-|bearer)/i.test(value);
}

function legacyEvent(r: LedgerRequest): UsageEvent {
  // 保留哈希前缀，避免原始 id 恰好等于另一个 id 的替代键。
  const id = identifier(r.id) && !r.id.startsWith('hashed:') ? r.id : `hashed:${digest(r.id)}`;
  const requestId = digest(JSON.stringify([r.backend, id]));
  const quality = r.estimated ? (r.allocated ? 'allocated' : 'estimated') : 'reported';
  const measure = (value: number): Value => ({ value, quality });
  const write = r.create5m + r.create1h;
  const input = r.input + r.read + write;
  const raw = { input, ordinary: r.input, write, write5m: r.create5m, write1h: r.create1h,
    read: r.read, output: r.output, reasoning: r.reasoning, ...(r.credits == null ? {} : { credits: r.credits }) };
  return {
    v: 1, eventId: requestId, requestId, logicalId: requestId, attempt: 1, revision: 1,
    occurredAt: r.at, source: 'ledger', normalizer: 'legacy.v1', identity: 'provider',
    provider: { namespace: r.backend, key: id }, grain: 'request', status: 'success',
    execution: {
      machine: 'local', node: 'local', engine: r.backend, account: r.account, accountType: r.accountKind,
      session: r.session ?? undefined, purpose: r.layer === 'native' ? 'main' : r.layer,
      model: modelName(r.model) ? r.model : undefined,
      effort: r.effort && identifier(r.effort) ? r.effort : undefined,
      tier: r.fast ? 'fast' : undefined, region: r.usGeo ? 'us' : undefined,
    },
    raw, measures: Object.fromEntries(Object.entries(raw).map(([k, n]) => [k, measure(n)])),
  };
}

async function mirror(ledger: Ledger, row: LedgerRequest) {
  const event = legacyEvent(row);
  // admission 与任务同事务提交，异步投影到 head 前也能识别重发和重启后的下一版本。
  const [last] = await read(ledger.db.hot, 'SELECT v, fingerprint FROM admission WHERE k=?', key(event));
  if (last && digest(content({ ...event, revision: last.v })) === last.fingerprint) return;
  const revision = (last?.v ?? 0) + 1;
  const eventId = digest(content({ ...event, revision }));
  let result = await ledger.submit({ ...event, eventId, revision });
  if (result === 'unknown') result = await ledger.receipt(eventId);
  if (result !== 'committed' && result !== 'duplicate') throw Error(result);
}

export function createLegacySink(ledger: Ledger, capacity = 1024) {
  const queue: LedgerRequest[] = [];
  let accepted = 0, dropped = 0, failed = 0;
  let stopping = false;
  let draining: Promise<void> | undefined;
  async function drain() {
    while (queue.length) {
      try { await mirror(ledger, queue[0]); }
      catch (error) {
        if (++failed === 1) console.warn('[usage-v2] 镜像写入失败', error);
      }
      queue.shift();
    }
    draining = undefined;
  }
  return {
    record(row: LedgerRequest) {
      if (stopping || queue.length >= capacity) {
        if (++dropped === 1) console.warn('[usage-v2] 镜像队列已满或停止');
        return;
      }
      accepted++;
      queue.push(row);
      draining ??= Promise.resolve().then(drain);
    },
    stats: () => ({ accepted, dropped, failed, pending: queue.length }),
    async stop(timeoutMs = 3000) {
      stopping = true;
      if (!draining) return;
      let timer: NodeJS.Timeout | undefined;
      try {
        await Promise.race([draining, new Promise<void>(resolve => {
          timer = setTimeout(() => {
            dropped += queue.splice(1).length;
            console.warn('[usage-v2] 排空镜像超时');
            resolve();
          }, timeoutMs);
        })]);
      } finally { clearTimeout(timer); }
    },
  };
}
