import { readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { requestFromRow, snapshotFromRow } from '../ledger/store.js';
import { writeJsonAtomicSync } from '../state.js';
import { aliases, toFact, type Fact } from './event.ts';
import { quotaKey } from './facts.ts';
import { factKey, type Intake, type Outcome } from './intake.ts';
import { digest, read, type Ledger } from './ledger.ts';
import { differences, type Compared } from './merge.ts';

export interface ImportResult {
  scanned: number;
  /** 产生了新版本的请求 */
  imported: number;
  unchanged: number;
  /** 不能入账的请求，数据仍在旧库 */
  failed: number;
  snapshots: number;
  /** 旧库自上次导完后没有变化 */
  skipped: boolean;
}

const PAGE = 256;
const STALLED_MS = 5 * 60_000;

type Row = Record<string, unknown> & { row: number };

/** 只读打开旧账本。主文件一个字节都不改，旧版本随时可以继续使用。 */
function openLegacy(file: string) {
  const sqlite: typeof import('node:sqlite') = createRequire(import.meta.url)('node:sqlite');
  const db = new sqlite.DatabaseSync(file, { readOnly: true });
  try {
    db.exec('PRAGMA query_only=1; PRAGMA busy_timeout=3000');
    const old = Number(db.prepare('PRAGMA user_version').get()?.user_version ?? 0) < 1;
    const requests = db.prepare(`SELECT rowid AS row,* FROM requests WHERE rowid>? ORDER BY rowid LIMIT ${PAGE}`);
    const snapshots = db.prepare(`SELECT rowid AS row,* FROM snapshots WHERE rowid>? ORDER BY rowid LIMIT ${PAGE}`);
    return {
      requests(after: number) {
        const rows = requests.all(after) as Row[];
        const names: ReturnType<typeof aliases> = [];
        return { next: rows.at(-1)?.row, names, facts: rows.map(r => {
          let allocated = Number(r.allocated ?? 0);
          // 旧账本升级时也是这样回填分摊标记的。
          if (old && [r.read, r.output, r.create5m, r.create1h].some(n => Number(n) > 0)) allocated = 1;
          const request = requestFromRow({ ...r, allocated }), fact = toFact(request);
          names.push(...aliases(request, fact));
          return fact;
        }) };
      },
      snapshots(after: number) {
        const rows = snapshots.all(after) as Row[];
        return { next: rows.at(-1)?.row, list: rows.map(snapshotFromRow) };
      },
      close() { db.close(); },
    };
  } catch (error) {
    db.close();
    throw error;
  }
}

function stamp(file: string) {
  const of = (name: string) => {
    const s = statSync(name, { throwIfNoEntry: false });
    return s?.size ? [s.size, s.mtimeMs] : null;
  };
  // 只读打开也会留下空的 -wal，空的不算变化。
  return JSON.stringify([digest(path.resolve(file)), of(file), of(`${file}-wal`)]);
}

async function projected(ledger: Ledger, facts: readonly Fact[]) {
  const keys = facts.map(factKey);
  const rows = await read(ledger.db.summary, 'SELECT f.* FROM json_each(?) j JOIN facts f ON f.k=j.value', JSON.stringify(keys));
  const found = new Map(rows.map((r: any) => [r.k, requestFromRow(r) as Compared]));
  return keys.map(k => ({ k, fact: found.get(k) }));
}

export function createMigration({ ledger, intake, marker, verify = false }: { ledger: Ledger; intake: Intake; marker: string; verify?: boolean }) {
  let progress: (ImportResult & { running: boolean }) | undefined;

  function done(mark: string) {
    try {
      const saved = JSON.parse(readFileSync(marker, 'utf8'));
      return saved.done === mark && (!verify || saved.verified === true);
    }
    catch { return false; }
  }

  async function write(facts: Fact[], signal?: AbortSignal) {
    const count: Partial<Record<Outcome, number>> = {};
    const end = performance.now() + STALLED_MS;
    for (let rest = facts; rest.length;) {
      const outcomes = await intake.apply(rest);
      const wait = outcomes.includes('later') ? 1000 : 100;
      rest = rest.filter((_, i) => {
        const outcome = outcomes[i];
        if (outcome === 'late' || outcome === 'later') return true;
        count[outcome] = (count[outcome] ?? 0) + 1;
        return false;
      });
      if (!rest.length) break;
      if (performance.now() > end) throw new Error('新账本长时间不可用，导入中止');
      await sleep(wait, undefined, { signal });
    }
    return count;
  }

  /** 逐笔比对后只补差异。中断后重来、旧库又有新数据后再来，都不会重复。 */
  async function importLegacy(file: string, signal?: AbortSignal): Promise<ImportResult> {
    if (progress?.running) throw new Error('导入正在进行');
    const total: NonNullable<typeof progress> = { scanned: 0, imported: 0, unchanged: 0, failed: 0, snapshots: 0, skipped: false, running: true };
    progress = total;
    const result = (): ImportResult => { const { running: _, ...rest } = total; return rest; };
    try {
      // 指纹在扫描前取：扫描期间旧库又有写入，下次会再扫一遍。
      const mark = stamp(file);
      if (done(mark)) { total.skipped = true; return result(); }
      const legacy = openLegacy(file);
      try {
        await ledger.factsReady;
        for (let after = 0; ;) {
          signal?.throwIfAborted();
          // 实时用量优先。
          for (let i = 0; i < 20 && intake.busy(); i++) await sleep(50, undefined, { signal });
          const { next, facts, names } = legacy.requests(after);
          if (next === undefined) break;
          after = next;
          await intake.applyNames(names);
          const current = await projected(ledger, facts);
          const changed = facts.filter((fact, i) => { const old = current[i].fact; return !old || differences(old, fact).length > 0; });
          const count = await write(changed, signal);
          total.scanned += facts.length;
          total.imported += count.written ?? 0;
          total.failed += (count.conflict ?? 0) + (count.invalid ?? 0);
          total.unchanged += facts.length - changed.length + (count.same ?? 0);
        }
        for (let after = 0; ;) {
          signal?.throwIfAborted();
          const { next, list } = legacy.snapshots(after);
          if (next === undefined) break;
          after = next;
          await intake.applyQuota(list);
          total.snapshots += list.length;
        }
      } finally { legacy.close(); }
      if (verify && total.failed) return result();
      // 受理先于逐笔投影。核对通过才记录完成；中断或缺笔时下次从头防重重放。
      if (verify) {
        let missing = 0;
        for (const delay of [0, 100, 400, 1000, 2000]) {
          if (delay) await sleep(delay, undefined, { signal });
          const report = await reconcile(file, signal);
          missing = report.missing + report.snapshots.missing;
          if (!missing) break;
        }
        if (missing) throw new Error(`有 ${missing} 笔旧账未迁入`);
      }
      signal?.throwIfAborted();
      writeJsonAtomicSync(marker, verify ? { done: mark, verified: true } : { done: mark }, 'import');
      return result();
    } finally { total.running = false; }
  }

  /** 只读比对新旧账本，不修正任何一边。编号只给摘要。 */
  async function reconcile(file: string, signal?: AbortSignal) {
    const report = { total: 0, equal: 0, missing: 0, newOnly: 0, different: {} as Record<string, number>,
      samples: [] as { id: string; fields: string[] }[], snapshots: { total: 0, missing: 0 },
      /** 只存了摘要的标识，missing 是还原不了的 */
      names: { total: 0, missing: 0 } };
    const seen = new Set<string>();
    const legacy = openLegacy(file);
    try {
      await ledger.factsReady;
      for (let after = 0; ;) {
        signal?.throwIfAborted();
        const { next, facts, names } = legacy.requests(after);
        if (next === undefined) break;
        after = next;
        const hashes = [...new Set(names.map(([k]) => k))].filter(k => !seen.has(k));
        for (const k of hashes) seen.add(k);
        report.names.total += hashes.length;
        if (hashes.length) report.names.missing += await absent('alias', hashes);
        const current = await projected(ledger, facts);
        report.total += facts.length;
        facts.forEach((fact, i) => {
          const { k, fact: now } = current[i];
          const fields: string[] = now ? differences(now, fact) : ['missing'];
          if (!fields.length) { report.equal++; return; }
          if (!now) report.missing++;
          else for (const name of fields) report.different[name] = (report.different[name] ?? 0) + 1;
          if (report.samples.length < 20) report.samples.push({ id: k.slice(0, 12), fields });
        });
      }
      for (let after = 0; ;) {
        signal?.throwIfAborted();
        const { next, list } = legacy.snapshots(after);
        if (next === undefined) break;
        after = next;
        report.snapshots.total += list.length;
        report.snapshots.missing += await absent('quota', list.map(quotaKey));
      }
    } finally { legacy.close(); }
    const [{ n }] = await read(ledger.db.summary, 'SELECT count(*) n FROM facts');
    report.newOnly = Number(n) - (report.total - report.missing);
    return report;
  }

  async function absent(table: 'alias' | 'quota', keys: string[]) {
    const [{ n }] = await read(ledger.db.summary, `SELECT count(*) n FROM json_each(?) j WHERE NOT EXISTS(SELECT 1 FROM ${table} WHERE k=j.value)`,
      JSON.stringify(keys));
    return Number(n);
  }

  return { importLegacy, reconcile, status: () => progress ?? null };
}
