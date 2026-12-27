import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { delegateEfforts } from '../workspaces.js';
import { isDelegateBackendId } from '@cosyee/shared';
import type { ScheduleTask, ScheduleTaskRun, ScheduleTaskSpec, ScheduleTaskState } from '@cosyee/shared';
import { cosyeeHome } from '../paths.js';
import type { SchedulerPersist, SchedulerPersistState } from './types.js';

export const OUTPUT_LIMIT = 64 * 1024;
const RUN_LIMIT = 50;

export function outputTail(text: string, limit = OUTPUT_LIMIT): string {
  if (Buffer.byteLength(text) <= limit) return text;
  const bytes = Buffer.from(text);
  let start = bytes.length - limit;
  while ((bytes[start]! & 0xc0) === 0x80) start++;
  return bytes.toString('utf8', start);
}

export interface StoredTask extends ScheduleTask {
  state: ScheduleTaskState & { day?: string; dailyRuns?: number; backendAccount?: string };
}

interface TaskRow {
  id: string;
  spec: string;
  state: string;
  next_at: number | null;
  created_at: number;
  updated_at: number;
}

export interface StoredRun extends ScheduleTaskRun {
  deadline?: number;
  fingerprint?: string;
  exitCode?: number;
  backendAccount?: string;
  remotePeer?: string;
  runSpec?: ScheduleTaskSpec;
  taskRevision?: number;
}

interface RunRow {
  id: string;
  task_id: string;
  started_at: number;
  ended_at: number | null;
  status: ScheduleTaskRun['status'];
  summary: string | null;
  output: string | null;
  session_id: string | null;
  fingerprint: string | null;
  machine: string | null;
  changed: number | null;
  meta: string;
}

function taskFromRow(row: TaskRow): StoredTask {
  const spec: ScheduleTaskSpec = JSON.parse(row.spec);
  const p = spec.payload;
  // 旧任务也会跨机重新校验，派发前去掉后端不支持的强度。
  if (p.kind === 'agent' && p.effort !== undefined && isDelegateBackendId(p.backend) && !delegateEfforts(p.backend, 'task').length) delete p.effort;
  return {
    id: row.id, spec,
    state: { ...JSON.parse(row.state), nextAt: row.next_at },
    createdAt: row.created_at, updatedAt: row.updated_at,
  };
}

function runFromRow(row: RunRow): StoredRun {
  return {
    ...JSON.parse(row.meta),
    id: row.id, taskId: row.task_id, startedAt: row.started_at, status: row.status,
    endedAt: row.ended_at ?? undefined, summary: row.summary ?? undefined, output: row.output ?? undefined,
    sessionId: row.session_id ?? undefined, fingerprint: row.fingerprint ?? undefined,
    machine: row.machine ?? undefined, changed: row.changed === null ? undefined : Boolean(row.changed),
  };
}

export class SqliteSchedulerPersist implements SchedulerPersist {
  private readonly db: DatabaseSync;

  constructor(file = path.join(cosyeeHome(), 'scheduler.sqlite')) {
    const sqlite = createRequire(import.meta.url)('node:sqlite') as { DatabaseSync: typeof DatabaseSync };
    if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
    this.db = new sqlite.DatabaseSync(file);
    try {
      this.db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;');
      this.transaction(() => {
        this.db.exec([
          'CREATE TABLE IF NOT EXISTS schedule_task (id TEXT PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL, enabled INTEGER NOT NULL, spec TEXT NOT NULL, state TEXT NOT NULL, next_at INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)',
          'CREATE TABLE IF NOT EXISTS schedule_run (id TEXT PRIMARY KEY, task_id TEXT NOT NULL, started_at INTEGER NOT NULL, ended_at INTEGER, status TEXT NOT NULL, summary TEXT, output TEXT, session_id TEXT, fingerprint TEXT, machine TEXT, changed INTEGER, meta TEXT NOT NULL DEFAULT \'{}\')',
          'CREATE INDEX IF NOT EXISTS schedule_run_task_started ON schedule_run(task_id, started_at DESC)',
          'CREATE TABLE IF NOT EXISTS schedule_internal (id TEXT PRIMARY KEY, paused INTEGER NOT NULL DEFAULT 0, next_at INTEGER)',
        ].join('; '));
        const columns = this.db.prepare('PRAGMA table_info(schedule_run)').all();
        for (const [name, definition] of Object.entries({
          summary: 'TEXT', output: 'TEXT', session_id: 'TEXT', fingerprint: 'TEXT',
          machine: 'TEXT', changed: 'INTEGER', meta: "TEXT NOT NULL DEFAULT '{}'",
        })) {
          if (!columns.some((col) => col.name === name)) {
            this.db.exec('ALTER TABLE schedule_run ADD COLUMN ' + name + ' ' + definition);
          }
        }
        const version = this.db.prepare('PRAGMA user_version').get();
        if (Number(version?.user_version) < 1) this.db.exec('PRAGMA user_version = 1');
      });
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  close(): void {
    this.db.close();
  }

  transaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  tasks(): StoredTask[] {
    return (this.db.prepare('SELECT * FROM schedule_task ORDER BY created_at DESC, rowid DESC').all() as unknown as TaskRow[])
      .map(taskFromRow);
  }

  task(id: string): StoredTask | undefined {
    const row = this.db.prepare('SELECT * FROM schedule_task WHERE id = ?').get(id) as unknown as TaskRow | undefined;
    return row && taskFromRow(row);
  }

  saveTask(task: StoredTask): void {
    const { id, spec, state, createdAt, updatedAt } = task;
    this.db.prepare([
      'INSERT INTO schedule_task(id, name, kind, enabled, spec, state, next_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      'ON CONFLICT(id) DO UPDATE SET name=excluded.name, kind=excluded.kind, enabled=excluded.enabled,',
      'spec=excluded.spec, state=excluded.state, next_at=excluded.next_at, updated_at=excluded.updated_at',
    ].join(' ')).run(id, spec.name, spec.payload.kind, Number(spec.enabled), JSON.stringify(spec), JSON.stringify(state), state.nextAt, createdAt, updatedAt);
  }

  deleteTask(id: string): void {
    this.transaction(() => {
      this.db.prepare('DELETE FROM schedule_run WHERE task_id = ?').run(id);
      this.db.prepare('DELETE FROM schedule_task WHERE id = ?').run(id);
    });
  }

  runs(taskId: string, limit = RUN_LIMIT): StoredRun[] {
    return (this.db.prepare('SELECT * FROM schedule_run WHERE task_id = ? ORDER BY started_at DESC, rowid DESC LIMIT ?')
      .all(taskId, limit) as unknown as RunRow[]).map(runFromRow);
  }

  activeRuns(): StoredRun[] {
    return (this.db.prepare("SELECT * FROM schedule_run WHERE status IN ('running', 'pending_remote')")
      .all() as unknown as RunRow[]).map(runFromRow);
  }

  pendingRun(taskId: string): StoredRun | undefined {
    const row = this.db.prepare("SELECT * FROM schedule_run WHERE task_id = ? AND status IN ('running', 'pending_remote') LIMIT 1")
      .get(taskId) as unknown as RunRow | undefined;
    return row && runFromRow(row);
  }

  unsentRemoteResults(): StoredRun[] {
    return (this.db.prepare("SELECT * FROM schedule_run WHERE ended_at IS NOT NULL AND json_extract(meta, '$.remotePeer') IS NOT NULL")
      .all() as unknown as RunRow[]).map(runFromRow);
  }

  run(id: string): StoredRun | undefined {
    const row = this.db.prepare('SELECT * FROM schedule_run WHERE id = ?').get(id) as unknown as RunRow | undefined;
    return row && runFromRow(row);
  }

  saveRun(run: StoredRun): void {
    const { id, taskId, startedAt, endedAt, status, summary, output, sessionId, fingerprint, machine, changed, ...meta } = run;
    this.db.prepare([
      'INSERT INTO schedule_run(id, task_id, started_at, ended_at, status, summary, output, session_id, fingerprint, machine, changed, meta)',
      'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET',
      'ended_at=excluded.ended_at, status=excluded.status, summary=excluded.summary, output=excluded.output,',
      'session_id=excluded.session_id, fingerprint=excluded.fingerprint, machine=excluded.machine, changed=excluded.changed, meta=excluded.meta',
    ].join(' ')).run(id, taskId, startedAt, endedAt ?? null, status, summary ?? null, output === undefined ? null : outputTail(output),
      sessionId ?? null, fingerprint ?? null, machine ?? null, changed === undefined ? null : Number(changed), JSON.stringify(meta));
    this.db.prepare([
      "DELETE FROM schedule_run WHERE task_id = ? AND status NOT IN ('running', 'pending_remote')",
      "AND json_extract(meta, '$.remotePeer') IS NULL AND id NOT IN",
      '(SELECT id FROM schedule_run WHERE task_id = ? ORDER BY started_at DESC, rowid DESC LIMIT ?)',
    ].join(' ')).run(taskId, taskId, RUN_LIMIT);
  }

  load(): SchedulerPersistState {
    const paused = new Set<string>();
    const nextAt = new Map<string, number>();
    for (const row of this.db.prepare('SELECT * FROM schedule_internal').all()) {
      const id = String(row.id);
      if (row.paused) paused.add(id);
      if (typeof row.next_at === 'number') nextAt.set(id, row.next_at);
    }
    return { paused, nextAt };
  }

  savePaused(id: string, paused: boolean): void {
    this.db.prepare('INSERT INTO schedule_internal(id, paused) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET paused=excluded.paused')
      .run(id, Number(paused));
  }

  saveNextAt(id: string, at: number | null): void {
    if (id.startsWith('user:')) {
      this.db.prepare('UPDATE schedule_task SET next_at = ? WHERE id = ?').run(at, id.slice(5));
      return;
    }
    this.db.prepare('INSERT INTO schedule_internal(id, next_at) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET next_at=excluded.next_at')
      .run(id, at);
  }
}
