import { randomUUID } from 'node:crypto';
import type { AccountBatch } from './index.js';
import type { SessionScope, SessionsChanged, SessionSummary } from '@cosyee/shared';

const epoch = randomUUID();
let seq = 0;

type Prepared = { read(accounts: AccountBatch): SessionSummary | null; verify?(signal: AbortSignal): Promise<boolean> };
const concurrency = 4;
const budgetMs = 100;

export class SessionChanges {
  private dirty = new Map<string, string>();
  private dirs = new Set<string>();
  private scopes = new Set<SessionScope>();
  private cancel?: () => void;
  private disposed = false;
  private publishing?: Promise<void>;
  private checking?: AbortController;
  private running = 0;

  constructor(
    private readonly prepare: (id: string, cwd: string) => Prepared | null,
    private readonly publish: (frame: SessionsChanged) => void,
    private readonly schedule = (run: () => void, ms: number) => {
      const timer = setTimeout(run, ms).unref();
      return () => clearTimeout(timer);
    },
    private readonly knownDir?: (id: string) => string | undefined,
  ) {}

  session(id: string, cwd?: string) {
    if (this.disposed) return;
    const previous = this.dirty.get(id) || this.knownDir?.(id);
    if (previous && cwd && previous !== cwd) this.structure(previous, cwd);
    this.dirty.set(id, cwd || previous || '');
    this.arm();
  }

  structure(...dirs: (string | undefined)[]) {
    if (this.disposed) return;
    for (const dir of dirs) if (dir) this.dirs.add(dir);
    this.arm();
  }

  scope(...scopes: SessionScope[]) {
    if (this.disposed) return;
    for (const key of scopes) this.scopes.add(key);
    this.arm();
  }

  private arm() {
    this.cancel ??= this.schedule(() => this.flush(), 150);
  }

  dispose() {
    this.disposed = true;
    this.checking?.abort();
    this.cancel?.();
    this.cancel = undefined;
    this.dirty.clear();
    this.dirs.clear();
    this.scopes.clear();
  }

  flush(): void | Promise<void> {
    if (this.disposed) return;
    if (this.publishing) return this.publishing.then(() => this.flush());
    const { dirty, dirs, scopes } = this;
    this.cancel?.();
    this.cancel = undefined;
    this.dirty = new Map();
    this.dirs = new Set();
    this.scopes = new Set();
    const jobs: { id: string; cwd: string; prepared: Prepared }[] = [];
    const fallback = (cwd: string) => {
      if (cwd) dirs.add(cwd);
      else for (const scope of ['pins', 'stage', 'deleted', 'workspaces'] as const) scopes.add(scope);
    };
    for (const [id, cwd] of dirty) {
      if (dirs.has(cwd)) continue;
      if (dirty.size > 20) { fallback(cwd); continue; }
      try {
        const prepared = this.prepare(id, cwd);
        if (prepared) jobs.push({ id, cwd, prepared });
        else fallback(cwd);
      } catch { fallback(cwd); }
    }
    const pending = new Set(jobs.filter(job => job.prepared.verify && !dirs.has(job.cwd)));
    const send = () => {
      if (this.disposed) return;
      // 文件核验全部结束后才同步取事实，不能把等待前的旧行发给网页。
      const items: SessionSummary[] = [];
      const accounts: AccountBatch = { states: new Map() };
      for (const job of jobs) {
        const next = this.dirty.get(job.id);
        if (next && next !== job.cwd) continue;
        if (pending.has(job) || dirs.has(job.cwd)) continue;
        try {
          const row = job.prepared.read(accounts);
          if (row) items.push(row);
          else fallback(job.cwd);
        } catch { fallback(job.cwd); }
      }
      const ready = items.filter(row => !dirs.has(row.cwd));
      for (const job of pending) fallback(job.cwd);
      if (!ready.length && !dirs.size && !scopes.size) return;
      this.publish({ t: 'sessions.changed', epoch, seq: ++seq,
        items: ready, dirs: [...dirs], scopes: [...scopes] });
    };
    if (!pending.size) return send();
    const controller = this.checking = new AbortController();
    const { signal } = controller;
    const queue = pending.values();
    const worker = async () => {
      while (!signal.aborted) {
        const job = queue.next().value;
        if (!job) return;
        if (dirs.has(job.cwd)) { pending.delete(job); continue; }
        this.running++;
        try {
          if (!await job.prepared.verify!(signal) && !signal.aborted) fallback(job.cwd);
        } catch { if (!signal.aborted) fallback(job.cwd); }
        finally { this.running--; if (!signal.aborted) pending.delete(job); }
      }
    };
    // 超时的底层 I/O 真正结束前仍占名额，后续批次不会无限堆积。
    const timeout = setTimeout(() => controller.abort(), budgetMs);
    const stopped = new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
    const workers = Array.from({ length: Math.min(pending.size, concurrency - this.running) }, worker);
    this.publishing = Promise.race([Promise.all(workers), stopped]).then(send).finally(() => {
      clearTimeout(timeout);
      this.checking = undefined;
      this.publishing = undefined;
    });
    return this.publishing;
  }
}
