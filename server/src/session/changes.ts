import { randomUUID } from 'node:crypto';
import type { SessionScope, SessionsChanged, SessionSummary } from '@cosyee/shared';

const epoch = randomUUID();
let seq = 0;

export class SessionChanges {
  private dirty = new Map<string, string>();
  private dirs = new Set<string>();
  private scopes = new Set<SessionScope>();
  private cancel?: () => void;
  private disposed = false;

  constructor(
    private readonly read: (id: string, cwd: string) => SessionSummary | null,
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
    this.cancel?.();
    this.cancel = undefined;
    this.dirty.clear();
    this.dirs.clear();
    this.scopes.clear();
  }

  flush() {
    const { dirty, dirs, scopes } = this;
    this.cancel?.();
    this.cancel = undefined;
    this.dirty = new Map();
    this.dirs = new Set();
    this.scopes = new Set();
    const items: SessionSummary[] = [];
    for (const [id, cwd] of dirty) {
      if (dirs.has(cwd)) continue;
      let row: SessionSummary | null = null;
      if (dirty.size <= 20 || !cwd) {
        try { row = this.read(id, cwd); } catch { /* 缓存不可用时按目录校正 */ }
      }
      if (row && dirty.size <= 20) items.push(row);
      else if (cwd || row) dirs.add(cwd || row!.cwd);
      else {
        // 无法定位时四个集合一起失效，页面同时重查所有已加载目录。
        for (const scope of ['pins', 'stage', 'deleted', 'workspaces'] as const) scopes.add(scope);
      }
    }
    if (items.length || dirs.size || scopes.size) {
      this.publish({ t: 'sessions.changed', epoch, seq: ++seq,
        items: items.filter(row => !dirs.has(row.cwd)), dirs: [...dirs], scopes: [...scopes] });
    }
  }
}
