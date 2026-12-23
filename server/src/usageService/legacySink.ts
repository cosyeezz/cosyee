import { readFileSync } from 'node:fs';
import type { LedgerRequest } from '../ledger/sink.js';
import { writeJsonAtomicSync } from '../state.js';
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
      session: r.session ?? undefined, purpose: r.layer,
      model: modelName(r.model) ? r.model : undefined,
      effort: r.effort && identifier(r.effort) ? r.effort : undefined,
      tier: r.fast ? 'fast' : undefined, region: r.usGeo ? 'us' : undefined,
    },
    raw, measures: Object.fromEntries(Object.entries(raw).map(([k, n]) => [k, measure(n)])),
  };
}

class Rejected extends Error {}

async function mirror(ledger: Ledger, row: LedgerRequest) {
  const event = legacyEvent(row);
  // admission 与任务同事务提交，异步投影到 head 前也能识别重发和重启后的下一版本。
  const k = key(event);
  const [last] = await read(ledger.db.hot, 'SELECT v, fingerprint FROM admission WHERE k=? AND substr(k,1,6)=?', k, k.slice(0,6));
  if (last && digest(content({ ...event, revision: last.v })) === last.fingerprint) return false;
  const revision = (last?.v ?? 0) + 1;
  const eventId = digest(content({ ...event, revision }));
  let result = await ledger.submit({ ...event, eventId, revision });
  if (result === 'unknown') result = await ledger.receipt(eventId);
  if (result === 'rejected' || result === 'conflict') throw new Rejected(result);
  if (result !== 'committed' && result !== 'duplicate') throw Error(result);
  return result === 'committed';
}

/** 按 (at, backend, id) 顺序翻页读取旧账本；账本不可用时返回 null */
export type RequestPage = (after: Pick<LedgerRequest, 'at' | 'backend' | 'id'>, limit: number) => LedgerRequest[] | null;

const DAY = 86_400_000;
const PAGE = 256;

function readCheckpoint(file: string) {
  try {
    const { from } = JSON.parse(readFileSync(file, 'utf8'));
    return Number.isSafeInteger(from) && from >= 0 ? from as number : undefined;
  } catch { return undefined; }
}

export function createLegacySink(ledger: Ledger, o: { capacity?: number; checkpoint?: string; now?: () => number } = {}) {
  const { capacity = 1024, checkpoint, now = Date.now } = o;
  const queue: LedgerRequest[] = [];
  let accepted = 0, dropped = 0, failed = 0, recovered = 0;
  let stopping = false;
  let draining: Promise<void> | undefined;
  let source: RequestPage | undefined;
  // 首次开启只记起点，不导入更早的历史。留一天重叠，容纳晚于发生时间入账的请求。
  const saved = checkpoint ? readCheckpoint(checkpoint) : undefined;
  let sweep = saved === undefined ? undefined : Math.max(0, saved - DAY);
  let active: number | undefined;
  // 写入失败的留到下次启动再补，避免存储故障时反复扫描。
  let retry: number | undefined;
  let savedAt = 0;

  function earliest(...times: (number | undefined)[]) {
    return Math.min(...times.filter(t => t !== undefined));
  }
  function save() {
    if (!checkpoint) return;
    try {
      writeJsonAtomicSync(checkpoint, { from: earliest(now(), sweep, active, retry) }, 'mirror');
      savedAt = now();
    } catch (error) { console.warn('[usage-v2] 镜像进度保存失败', error); }
  }
  function miss(row: LedgerRequest) {
    dropped++;
    sweep = earliest(sweep, row.at);
  }
  async function write(row: LedgerRequest) {
    try { return await mirror(ledger, row); }
    catch (error) {
      if (++failed === 1) console.warn('[usage-v2] 镜像写入失败', error);
      if (!(error instanceof Rejected)) retry = earliest(retry, row.at);
      return false;
    }
  }
  async function drainQueue() {
    while (queue.length) {
      await write(queue[0]);
      queue.shift();
    }
  }
  /** 与实时镜像同在一条串行流程里，同一请求不会并发提交；已镜像的按指纹跳过 */
  async function recover(read: RequestPage, from: number) {
    let after = { at: from, backend: '' as LedgerRequest['backend'], id: '' };
    for (;;) {
      await drainQueue();
      const rows = read(after, PAGE);
      if (!rows) throw Error('旧账本不可用');
      for (const row of rows) {
        if (stopping) return false;
        if (await write(row)) recovered++;
      }
      if (rows.length < PAGE) return true;
      after = rows[rows.length - 1];
    }
  }
  async function drain() {
    try {
      await drainQueue();
      while (source && sweep !== undefined && !stopping) {
        active = sweep;
        sweep = undefined;
        let done = false;
        try { done = await recover(source, active); }
        finally {
          if (!done) sweep = earliest(sweep, active);
          active = undefined;
        }
        await drainQueue();
      }
      if (!stopping && now() - savedAt > 3_600_000) save();
    } catch (error) { console.warn('[usage-v2] 漏记补录中断，下次继续', error); }
    finally { draining = undefined; }
  }
  const run = () => { draining ??= Promise.resolve().then(drain); };
  return {
    record(row: LedgerRequest) {
      if (stopping || queue.length >= capacity) {
        if (!dropped) console.warn('[usage-v2] 镜像队列已满或停止');
        miss(row);
        return;
      }
      accepted++;
      queue.push(row);
      run();
    },
    /** 从旧账本补录上次停机、崩溃或队列满时漏掉的请求 */
    backfill(read: RequestPage) {
      source = read;
      run();
    },
    stats: () => ({ accepted, dropped, failed, recovered, pending: queue.length }),
    async stop(timeoutMs = 3000) {
      stopping = true;
      let timer: NodeJS.Timeout | undefined;
      try {
        if (draining) await Promise.race([draining, new Promise<void>(resolve => {
          timer = setTimeout(() => {
            // 首条仍在提交，结果未知也留待补录，由指纹去重。
            if (queue.length) sweep = earliest(sweep, queue[0].at);
            for (const row of queue.splice(1)) miss(row);
            console.warn('[usage-v2] 排空镜像超时');
            resolve();
          }, timeoutMs);
        })]);
      } finally { clearTimeout(timer); }
      save();
    },
  };
}
