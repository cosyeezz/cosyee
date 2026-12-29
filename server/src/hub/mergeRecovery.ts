import { createRequire } from 'node:module';
import { setImmediate } from 'node:timers/promises';
import { executeMerge, type MergeGit, type MergeLedger } from './merge.js';
import { HubMergeLedger } from './mergeLedger.js';
import type { JournalEntry } from './contract.js';

type Grant = false | symbol;

// LIMIT 限制实际翻过的日志行，不是命中数。旧版本无需解码整个任务快照。
const page = (hasLedger: boolean) => `SELECT j.seq, j.task, j.revision, CASE
  ${hasLedger ? "WHEN m.state IS NOT NULL THEN CASE WHEN m.state IN ('unknown','accepted') THEN 2 ELSE 0 END" : ''}
  WHEN EXISTS (SELECT 1 FROM hub_journal newer WHERE newer.task=j.task AND newer.revision>j.revision) THEN 0
  WHEN json_valid(j.entry) THEN json_extract(j.entry,'$.operation.actor.role')='user'
    AND json_extract(j.entry,'$.event.type')='deliver' AND json_extract(j.entry,'$.event.op')='merge'
    AND json_extract(j.entry,'$.task.phase')='merging'
  ELSE 0 END AS candidate
  FROM hub_journal j
  ${hasLedger ? 'LEFT JOIN hub_merge_ledger m ON m.task=j.task AND m.revision=j.revision' : ''}
  WHERE j.seq>? AND j.seq<=? ORDER BY j.seq LIMIT 64`;

/** 仅宿主显式注入隔离端口。每轮扫描每个批准最多查一次，不自启、不定时重试。 */
export class MergeRecovery {
  private stopped = false;
  private queued = false;
  private flight?: Promise<void>;

  /** 只接受当前授权的原身份，不使用可复用的布尔许可。 */
  constructor(private readonly databasePath: string, private readonly git: MergeGit,
    private readonly allowed: (workspaceId: string) => Grant, private readonly report: () => void) {}

  wake(): Promise<void> {
    if (!this.stopped) {
      this.queued = true;
      this.flight ??= Promise.resolve().then(() => this.drain());
    }
    return this.flight ?? Promise.resolve();
  }

  stop(): Promise<void> {
    this.stopped = true;
    return this.flight ?? Promise.resolve();
  }

  private failed(): void {
    try { this.report(); } catch { /* 诊断不能改变合并事实。 */ }
  }

  private async drain(): Promise<void> {
    let ledger: HubMergeLedger | undefined;
    try {
      if (this.stopped) return;
      const open = () => ledger ??= new HubMergeLedger(this.databasePath);
      const sqlite = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
      const db = new sqlite.DatabaseSync(this.databasePath, { readOnly: true });
      try {
        const high = db.prepare('SELECT coalesce(max(seq),0) AS seq FROM hub_journal');
        const exists = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='hub_merge_ledger'");
        const entry = db.prepare('SELECT entry FROM hub_journal WHERE seq=?');
        while (this.queued && !this.stopped) {
          this.queued = false;
          // 原号可能已有新回执但日志序号未变；扫描中的唤醒也须从头对账。
          let after = 0;
          const scan = db.prepare(page(!!exists.get()));
          const end = Number(high.get()!.seq);
          while (after < end && !this.stopped) {
            const rows = scan.all(after, end);
            if (!rows.length) break;
            for (const row of rows) {
              if (this.stopped) return;
              after = Number(row.seq);
              if (row.candidate === 1 || row.candidate === 2) {
                const fresh = row.candidate === 1 ? JSON.parse(String(entry.get(after)!.entry)) as JournalEntry : undefined;
                await this.check(open, Number(row.task), Number(row.revision), fresh);
              }
            }
            if (after < end && !this.stopped) await setImmediate();
          }
        }
      } finally { db.close(); }
    } catch { this.failed(); }
    finally {
      try { ledger?.close(); } catch { this.failed(); }
      this.flight = undefined;
    }
  }

  private async check(open: () => HubMergeLedger, taskId: number, revision: number, fresh?: JournalEntry): Promise<void> {
    // 停止后仅等待已进入写端口的操作；撤权则连原号查证也暂停。
    let applying = false;
    const grant = (workspace: string) => {
      const token = this.allowed(workspace);
      return this.stopped && !applying ? false : token;
    };
    // 新批准仅提供只读候选；首次 CAS 在写事务中重算批准并比较完整快照。
    // 核权与打开写连接间不能 await。已有原号从真实账本加载，禁止退回首次占号。
    let claimed = !fresh;
    const guarded: MergeLedger = {
      load: async (id, version) => fresh && !claimed
        ? { task: fresh.task, approval: fresh.task } : open().load(id, version),
      cas: async (expected, next) => {
        claimed = true;
        return open().cas(expected, next);
      },
    };
    const result = await executeMerge(taskId, revision, guarded, {
      inspect: request => this.git.inspect(request),
      apply: request => {
        applying = true;
        return this.git.apply(request);
      },
      reconcile: request => this.git.reconcile(request),
    }, grant);
    if (!this.stopped && result.state !== 'merged' && result.state !== 'stale') this.failed();
  }
}
