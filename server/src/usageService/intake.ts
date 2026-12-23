import type { LedgerRequest, LedgerSink, LedgerSnapshot } from '../ledger/sink.js';
import { randomUUID } from 'node:crypto';
import { aliases, factOf, numbered, toEvent, toFact, type Fact } from './event.ts';
import { aliasStep, quotaStep } from './facts.ts';
import { commit, digest, read, valid, type Ledger } from './ledger.ts';
import { merge, same } from './merge.ts';
import type { Outbox, OutboxRow } from './outbox.ts';

/** late：上一版本已受理但还没落到明细；later：存储暂时不可用；其余为不能入账的原因。 */
export type Outcome = 'written' | 'same' | 'late' | 'later' | 'conflict' | 'invalid';
export type Intake = ReturnType<typeof createIntake>;

interface Version { v: number; fact: Fact }

const PAGE = 256;
// 原文最长 1024 字，控制字符转义后是 6 倍，再多就超过存储单次写入的上限。
const NAMES = 128;
const PARALLEL = 64;
const CACHE = 4096;
const STALLED_MS = 5 * 60_000;

export function factKey(r: Pick<Fact, 'backend' | 'id'>) {
  return digest(JSON.stringify(['request', 'provider', r.backend, r.id]));
}

/** 所有用量的唯一入口：先同步落到待投递表，再按请求合并、提交到新账本。 */
export function createIntake({ ledger, outbox, now = Date.now }: { ledger: Ledger; outbox: Outbox; now?: () => number }) {
  const cache = new Map<string, Version>();
  const late = new Map<string, number>();
  const stored = new Set<string>();
  /** 本遍已看到的位置，和本遍里还不能入账的请求。 */
  let cursor = 0;
  const held = new Set<string>();
  let lost = 0, written = 0, delay = 0;
  let failure: string | undefined;
  let stopping = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let active: Promise<void> | undefined;
  let turn: Promise<unknown> = Promise.resolve();

  function remember(k: string, value: Version) {
    cache.delete(k);
    cache.set(k, value);
    if (cache.size > CACHE) cache.delete(cache.keys().next().value!);
  }

  async function load(keys: string[]) {
    const found = new Map<string, Version | 'late' | 'conflict' | undefined>();
    const cold = keys.filter(k => { const hit = cache.get(k); if (hit) found.set(k, hit); return !hit; });
    if (!cold.length) return found;
    const rows = await read(ledger.db.hot, `SELECT a.k,a.v,d.v dv,d.body FROM json_each(?) j JOIN admission a ON substr(a.k,1,6)=substr(j.value,1,6) AND a.k=j.value
      LEFT JOIN detail d ON d.k=a.k`, JSON.stringify(cold));
    for (const { k, v, dv, body } of rows) {
      if (dv !== v) { found.set(k, 'late'); continue; }
      const fact = factOf(JSON.parse(body).event);
      if (fact) remember(k, { v, fact });
      found.set(k, fact ? { v, fact } : 'conflict');
    }
    return found;
  }

  async function settle(k: string, facts: Fact[], prior: Version | 'late' | 'conflict' | undefined): Promise<Outcome> {
    for (let tries = 0; ; tries++) {
      if (typeof prior === 'string') return prior;
      const fact = facts.reduce<Fact | undefined>(merge, prior?.fact)!;
      if (prior && same(fact, prior.fact)) return 'same';
      const v = (prior?.v ?? 0) + 1;
      const event = numbered(toEvent(fact, v));
      let result = await ledger.submit(event);
      if (result === 'unknown') result = await ledger.receipt(event.eventId);
      if (result === 'committed') {
        remember(k, { v, fact });
        written++;
        return 'written';
      }
      if (result === 'rejected') return valid(event) ? 'later' : 'invalid';
      if (result !== 'duplicate' && result !== 'conflict') return 'later';
      // 手上的上一版本不是最新的，或同一次提交已经落地。重新读过再判断。
      cache.delete(k);
      if (tries === 2) return 'conflict';
      prior = (await load([k])).get(k);
    }
  }

  /** 同一请求合成一次提交。返回与入参逐项对应的结果，重复调用不会多记。 */
  function apply(facts: readonly Fact[]): Promise<Outcome[]> {
    const run = turn.then(async () => {
      const groups = new Map<string, Fact[]>();
      const keys = facts.map(fact => {
        const k = factKey(fact);
        const group = groups.get(k);
        if (group) group.push(fact); else groups.set(k, [fact]);
        return k;
      });
      const outcomes = new Map<string, Outcome>();
      try {
        const names = [...groups.keys()];
        const priors = await load(names);
        for (let i = 0; i < names.length; i += PARALLEL) {
          await Promise.all(names.slice(i, i + PARALLEL).map(async k => {
            try { outcomes.set(k, await settle(k, groups.get(k)!, priors.get(k))); }
            catch (error) { failure = String(error); }
          }));
        }
      } catch (error) { failure = String(error); }
      return keys.map(k => outcomes.get(k) ?? 'later');
    });
    turn = run.catch(() => {});
    return run;
  }

  function applyQuota(list: readonly LedgerSnapshot[]) {
    return commit(ledger.db.summary, [quotaStep(list)], randomUUID(), 4);
  }

  /** 记下摘要对应的原文。要先于用量写入，读取端才不会看到还原不了的标识。 */
  async function applyNames(pairs: readonly (readonly [string, string | null])[]) {
    const fresh = [...new Map(pairs.filter((p): p is readonly [string, string] => p[1] !== null && !stored.has(p[0])))];
    for (let i = 0; i < fresh.length; i += NAMES) {
      const part = fresh.slice(i, i + NAMES);
      await commit(ledger.db.summary, [aliasStep(part)], randomUUID(), 4);
      if (stored.size > CACHE) stored.clear();
      for (const [k] of part) stored.add(k);
    }
  }

  function parse(rows: OutboxRow[]) {
    const requests: { seq: number; fact: Fact }[] = [], snapshots: { seq: number; value: LedgerSnapshot }[] = [], broken: number[] = [];
    const names: [string, string | null][] = [];
    for (const { seq, kind, body } of rows) {
      try {
        const value = JSON.parse(body);
        if (kind === 'request') {
          const fact = toFact(value);
          requests.push({ seq, fact });
          names.push(...aliases(value, fact));
        } else if (value.backend && value.account != null && value.accountKind && value.kind && value.source && Number.isFinite(value.at)) {
          snapshots.push({ seq, value });
        } else broken.push(seq);
      } catch { broken.push(seq); }
    }
    return { requests, snapshots, broken, names };
  }

  /** 返回下一轮要等多久；undefined 表示已清空。 */
  async function round(): Promise<number | undefined> {
    if (!cursor) held.clear();
    const rows = outbox.take(PAGE, cursor);
    if (!rows.length && !cursor) { late.clear(); return; }
    const { requests, snapshots, broken, names } = parse(rows);
    outbox.bury(broken, 'invalid');
    let down = false;
    if (snapshots.length) try {
      await applyQuota(snapshots.map(s => s.value));
      outbox.done(snapshots.map(s => s.seq));
    } catch (error) { failure = String(error); down = true; }
    try { await applyNames(names); }
    catch (error) { failure = String(error); down = true; }
    if (requests.length && !down) {
      // 前面的页里同一请求还在等，这里先提交会颠倒先后。
      const ready = requests.filter(r => !held.has(factKey(r.fact)));
      const results = await apply(ready.map(r => r.fact));
      const outcomes = new Map(ready.map((r, i) => [r.seq, results[i]]));
      const done: number[] = [], bad: Record<'conflict' | 'invalid' | 'stalled', number[]> = { conflict: [], invalid: [], stalled: [] };
      for (const { seq, fact } of requests) {
        const outcome = outcomes.get(seq) ?? 'late';
        if (outcome === 'late') {
          const k = factKey(fact), since = late.get(k) ?? now();
          late.set(k, since);
          held.add(k);
          if (now() - since > STALLED_MS) bad.stalled.push(seq);
        } else if (outcome === 'later') down = true;
        else if (outcome === 'conflict' || outcome === 'invalid') bad[outcome].push(seq);
        else { done.push(seq); late.delete(factKey(fact)); }
      }
      outbox.atomic(() => {
        outbox.done(done);
        for (const [reason, seqs] of Object.entries(bad)) outbox.bury(seqs, reason);
      });
    }
    if (down) {
      cursor = 0;
      return delay = Math.min(Math.max(1000, delay * 2), 60_000);
    }
    delay = 0;
    failure = undefined;
    // 还不能入账的留在原处，继续看后面的，看完一遍再回头。
    cursor = rows.length === PAGE ? rows[PAGE - 1].seq : 0;
    return !cursor && held.size ? 100 : 0;
  }

  function schedule(wait: number) {
    if (stopping || timer || active) return;
    timer = setTimeout(() => {
      timer = undefined;
      let next: number | undefined;
      active = round().then(wait => { next = wait; }, error => {
        failure = String(error);
        cursor = 0;
        next = delay = Math.min(Math.max(1000, delay * 2), 60_000);
      }).finally(() => {
        active = undefined;
        if (next !== undefined) schedule(next);
      });
    }, wait);
    timer.unref();
  }

  /** 写不进待投递表时抛错，供调用方连同自己的事务一起撤销。 */
  function add(kind: 'request' | 'snapshot', value: LedgerRequest | LedgerSnapshot) {
    if (stopping) throw new Error('用量入口已关闭');
    outbox.add(kind, value);
    // 攒一小会儿，同一请求连续几次上报合成一次提交。
    schedule(20);
  }
  function tryAdd(kind: 'request' | 'snapshot', value: LedgerRequest | LedgerSnapshot) {
    try { add(kind, value); }
    catch (error) { if (++lost === 1) console.warn('[usage-v2] 用量写入待投递表失败', error); }
  }

  const sink: LedgerSink = { record: r => tryAdd('request', r), snapshot: s => tryAdd('snapshot', s) };
  return {
    sink, add, apply, applyQuota, applyNames,
    start() {
      // 上次因明细迟迟没落地而搁置的，重启后再试。
      outbox.revive('stalled');
      schedule(0);
    },
    busy: () => outbox.take(1).length > 0,
    status: () => ({ ...outbox.counts(), lost, written, failure: failure ?? null }),
    /** 没送完的留在待投递表，下次启动继续。 */
    async stop() {
      stopping = true;
      clearTimeout(timer);
      timer = undefined;
      await active;
      await turn;
    },
  };
}
