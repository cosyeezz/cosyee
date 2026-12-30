// 已删除：软删除（只是从列表隐藏，会话记录文件原样保留）、恢复、永久删除（真正删除记录文件）。
import fs from 'node:fs';
import path from 'node:path';
import { sessionOriginChain, type DeletedSession } from '@cosyee/shared';
import { cosyeeHome, projectsDir } from './paths.js';
import { isSessionUuid, sessionEntry, setSessionEntry } from './engine/shared/pathIds.js';
import type { Pins } from './pins.js';
import type { LocatedSession } from './session/types.js';
import type { SessionStore } from './session/store.js';
import type { DotState } from './state.js';
import type { StopStore } from './stops.js';
import { HttpError, type StateStore } from './workspaces.js';

type TrashItem = Pick<DeletedSession, 'id' | 'cwd' | 'title'>;
type FindOrigin = (id: string, fromCwd: string) => Promise<TrashItem | null>;
type Locate = (id: string, cwd: string) => Promise<LocatedSession | null>;
type PurgeGuard = { remove(id: string, cwd: string): void; release(): void };

export class Trash {
  private readonly purging = new Set<string>();

  constructor(
    private readonly store: StateStore,
    private readonly dots: DotState,
    private readonly pins: Pins,
    private readonly now: () => number = Date.now,
    private readonly stops?: StopStore,
    private readonly preparePurge?: (ids: string[]) => Promise<PurgeGuard>,
    private readonly sessionStore?: Pick<SessionStore, 'originOf' | 'remove' | 'assertEnginesWritable'>,
  ) {}

  private originOf(id: string) {
    return this.sessionStore ? this.sessionStore.originOf(id) : this.store.sessionOriginOf(id);
  }

  isDeleted(id: string): boolean {
    return !!sessionEntry(this.store.state.deleted, id);
  }

  list(): DeletedSession[] {
    return Object.entries(this.store.state.deleted)
      .map(([id, e]): DeletedSession => {
        const origin = this.originOf(id);
        return { id, cwd: e.cwd, title: e.title, deletedAt: e.deletedAt, ...(origin ? { origin } : {}) };
      })
      .sort((a, b) => b.deletedAt - a.deletedAt);
  }

  /** 找齐跨工作空间的来源，软删除时再按最新的运行状态展开。 */
  async loadOrigins(items: TrashItem[], find: FindOrigin, exclude: ReadonlySet<string> = new Set()) {
    const rows = new Map<string, TrashItem | null>(items.map((item) => [item.id, item]));
    for (const root of items) {
      const seen = new Set([root.id]);
      for (let row: TrashItem | null | undefined = root; row;) {
        const id = this.originOf(row.id)?.sessionId;
        if (!id || seen.has(id) || exclude.has(id) || this.isDeleted(id)) break;
        seen.add(id);
        if (!rows.has(id)) rows.set(id, await find(id, row.cwd));
        row = rows.get(id);
      }
    }
    return rows;
  }

  private expandSoftDelete(items: TrashItem[], rows: ReadonlyMap<string, TrashItem | null>, exclude: ReadonlySet<string>) {
    return items.filter((item) => !this.isDeleted(item.id)).map((root) => {
      const chain = sessionOriginChain(root, (row) => {
        const origin = this.originOf(row.id);
        if (!origin || exclude.has(origin.sessionId) || this.isDeleted(origin.sessionId)) return undefined;
        const id = origin.sessionId;
        if (origin.kind === 'send' && this.dots.isRunning(id)) return undefined;
        // 还没写出记录的运行中来源也要参与冲突检查。
        return rows.get(id) ?? (id === root.id ? root : undefined) ??
          (this.dots.isRunning(id) ? { id, cwd: row.cwd, title: '' } : undefined);
      });
      const group = [root, ...chain];
      return { root, group, running: group.some((row) => this.dots.isRunning(row.id)) };
    });
  }

  /** 软删除整组，保留记录文件。 */
  softDelete(id: string, cwd: string, title: string, rows: ReadonlyMap<string, TrashItem | null> = new Map()): string[] {
    const [expanded] = this.expandSoftDelete([{ id, cwd, title }], rows, new Set());
    if (!expanded) return [];
    if (expanded.running) throw new HttpError(409, '会话正在执行，不能删除');
    return this.markDeleted(expanded.group);
  }

  softDeleteMany(
    items: TrashItem[],
    rows: ReadonlyMap<string, TrashItem | null> = new Map(),
    exclude: ReadonlySet<string> = new Set(),
  ): { deleted: string[]; skipped: string[] } {
    const groups = this.expandSoftDelete(items, rows, exclude);
    const deletable = new Map<string, TrashItem>();
    const skipped: string[] = [];
    for (const { root, group, running } of groups) {
      if (running) skipped.push(root.id);
      else for (const item of group) deletable.set(item.id, item);
    }
    return { deleted: this.markDeleted([...deletable.values()]), skipped };
  }

  relatedDeleteCount(items: TrashItem[], rows: ReadonlyMap<string, TrashItem | null>, exclude: ReadonlySet<string>): number {
    const selected = new Set(items.map((item) => item.id));
    const related = new Set<string>();
    for (const { group, running } of this.expandSoftDelete(items, rows, exclude)) {
      if (!running) for (const item of group) if (!selected.has(item.id)) related.add(item.id);
    }
    return related.size;
  }

  private markDeleted(items: TrashItem[]): string[] {
    const at = this.now();
    const deleted: string[] = [];
    for (const { id, cwd, title } of items) {
      if (this.isDeleted(id)) continue;
      setSessionEntry(this.store.state.deleted, id, { cwd, title, deletedAt: at });
      this.pins.clear(id);
      this.stops?.clear(id);
      deleted.push(id);
    }
    if (deleted.length) this.store.save();
    return deleted;
  }

  private deletedGroup(id: string): string[] {
    const root = { id };
    return [root, ...sessionOriginChain(root, (row) => {
      const origin = this.originOf(row.id);
      return origin && this.isDeleted(origin.sessionId) ? { id: origin.sessionId } : undefined;
    })].map((row) => row.id);
  }

  /** 批量恢复：不在已删除列表里的 id 忽略。返回实际恢复的 id。 */
  restoreMany(ids: string[], restoredRow?: (id: string, cwd: string) => void): string[] {
    const restored = new Set<string>();
    for (const id of ids) {
      if (!this.isDeleted(id)) continue;
      const group = this.deletedGroup(id);
      if (!group.some((sid) => this.purging.has(sid))) for (const sid of group) restored.add(sid);
    }
    for (const id of restored) {
      restoredRow?.(id, sessionEntry(this.store.state.deleted, id)!.cwd);
      delete this.store.state.deleted[id];
    }
    if (restored.size) this.store.save();
    return [...restored];
  }

  /** 恢复整组，返回所选会话的 cwd。 */
  restore(id: string, restoredRow?: (id: string, cwd: string) => void): string {
    const e = sessionEntry(this.store.state.deleted, id);
    if (!e) throw new HttpError(404, '该会话不在已删除列表里');
    if (!this.restoreMany([id], restoredRow).length) throw new HttpError(409, '会话正在永久删除');
    return e.cwd;
  }

  async purgeMany(ids: string[], locate: Locate, onPurged?: (id: string, cwd: string, stage: boolean) => void): Promise<{ purged: string[]; failed: { id: string; error: string }[] }> {
    const purged = new Set<string>();
    const failed: { id: string; error: string }[] = [];
    for (const id of ids) {
      if (purged.has(id)) continue;
      try {
        await this.purge(id, locate, (sid, cwd, stage) => {
          purged.add(sid);
          onPurged?.(sid, cwd, stage);
        });
      } catch (e) {
        failed.push({ id, error: e instanceof Error ? e.message : String(e) });
      }
    }
    return { purged: [...purged], failed };
  }

  /** 永久删除整组。先校验全部记录路径，再从最早的来源开始删，失败时可从接续行重试。 */
  async purge(id: string, locate: Locate, onPurged?: (id: string, cwd: string, stage: boolean) => void): Promise<void> {
    if (!isSessionUuid(id)) throw new HttpError(400, '会话 id 不合法');
    if (!this.isDeleted(id)) throw new HttpError(404, '只能永久删除已在「已删除」列表里的会话');
    const ids = this.deletedGroup(id).reverse();
    if (ids.some((sid) => this.purging.has(sid))) throw new HttpError(409, '会话正在永久删除');
    const ensureIdle = () => {
      if (ids.some((sid) => this.dots.isRunning(sid))) throw new HttpError(409, '会话正在执行，不能删除');
    };
    ensureIdle();
    for (const sid of ids) this.purging.add(sid);
    let guard: PurgeGuard | undefined;
    try {
      const paths = [];
      for (const sid of ids) paths.push(await this.purgePaths(sid, locate));
      ensureIdle();
      // 删除任何文件前先确认绑定文件可读可写，避免文件已删而绑定清不掉
      this.sessionStore?.assertEnginesWritable();
      // Protect the entire group before removing the first file. The guard
      // remains held until sidecars, bindings and in-memory state are gone.
      if (this.preparePurge) guard = await this.preparePurge([...ids]);
      ensureIdle();
      // 全组通知所需的元数据先读完；任一读取失败时还没有删文件。
      const members = ids.map(sid => ({ sid, cwd: sessionEntry(this.store.state.deleted, sid)!.cwd, stage: !!this.store.getSkillOptSession(sid) }));
      for (const [i, { sid, cwd, stage }] of members.entries()) {
        const target = paths[i];
        if (target) {
          await fs.promises.rm(target.side, { recursive: true, force: true });
          await fs.promises.rm(target.file, { force: true });
        }
        guard?.remove(sid, cwd);
        this.clearPurged(sid);
        onPurged?.(sid, cwd, stage);
      }
    } finally {
      try {
        guard?.release();
      } finally {
        for (const sid of ids) this.purging.delete(sid);
      }
    }
  }

  private async purgePaths(id: string, locate: Locate): Promise<{ file: string; side: string } | null> {
    if (!isSessionUuid(id)) throw new HttpError(400, '会话 id 不合法');
    const loc = await locate(id, sessionEntry(this.store.state.deleted, id)!.cwd);
    if (!loc) return null;
    const root = path.resolve(projectsDir());
    const dir = path.resolve(loc.dir);
    const file = path.resolve(loc.file);
    const side = path.resolve(dir, id);
    if (path.dirname(dir) !== root && path.dirname(dir) !== path.resolve(cosyeeHome(), 'engine-projects')) throw new HttpError(400, '会话目录不在 projects 下');
    if (file !== path.join(dir, `${id}.jsonl`)) throw new HttpError(400, '会话文件路径不合法');
    if (path.dirname(side) !== dir || path.basename(side) !== id) throw new HttpError(400, '会话附属目录路径不合法');
    return { file, side };
  }

  private clearPurged(id: string): void {
    // 文件已经不在了（被外部删掉）时，只清掉记录
    this.dots.viewed(id);
    this.pins.clear(id);
    this.stops?.clear(id);
    this.sessionStore?.remove(id);
    this.store.clearSessionState(id);
  }
}
