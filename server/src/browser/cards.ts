import fs from 'node:fs';
import path from 'node:path';
import { browserCallerInfo, isSessionCaller, sessionCallerOf } from './caller.js';
import type { BrowserCard } from '@cosyee/shared';

type Activity = Pick<BrowserCard, 'turnUserId' | 'profile' | 'targetId' | 'title' | 'url' | 'at'>;

/** 卡片推送合并窗口：AI 连续操作时每会话最多 250ms 推一次全量 */
const PUSH_DELAY_MS = 250;
let tmpSeq = 0;

export class BrowserCardStore {
  private sessions = new Map<string, BrowserCard[]>();
  private pending = new Map<string, NodeJS.Timeout>();
  private pushes = new Map<string, NodeJS.Timeout>();
  private versions = new Map<string, number>();
  private asyncSaving = new Set<string>();
  private asyncQueued = new Set<string>();
  private asyncWaiters = new Map<string, Array<() => void>>();

  constructor(private dataDir: string, private onChange?: (id: string, cards: BrowserCard[]) => void) {}

  private file(id: string) {
    return path.join(this.dataDir, 'browser-cards', encodeURIComponent(id) + '.json');
  }

  private load(id: string): BrowserCard[] {
    const cached = this.sessions.get(id);
    if (cached) return cached;
    let cards: BrowserCard[] = [];
    try {
      const rows = JSON.parse(fs.readFileSync(this.file(id), 'utf8'));
      if (Array.isArray(rows)) cards = rows.filter(c => c?.sessionId === id).slice(-200);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') console.warn('读取浏览器卡片失败', err);
    }
    // 空订阅不占用常驻缓存。
    if (cards.length) this.sessions.set(id, cards);
    return cards;
  }

  list(id: string) {
    return this.load(id).slice();
  }

  /** 重启时会话可能还未订阅，按 caller 反查卡片，绝不按网址匹配。 */
  pendingForCaller(caller: string, profile: string) {
    if (!isSessionCaller(caller)) return [];
    let id = browserCallerInfo(caller)?.sessionId;
    if (!id) {
      try {
        for (const file of fs.readdirSync(path.join(this.dataDir, 'browser-cards'))) {
          if (!file.endsWith('.json')) continue;
          const candidate = decodeURIComponent(file.slice(0, -5));
          if (sessionCallerOf(candidate) === caller) {
            id = candidate;
            break;
          }
        }
      } catch { /* 尚无卡片目录 */ }
    }
    return id ? this.load(id).filter(c => c.profile === profile && c.state === 'user') : [];
  }

  finishUserCard(card: BrowserCard) {
    this.update(card.sessionId, c => c.id === card.id && c.state === 'user', { state: 'done' });
    this.saveSync(card.sessionId);
  }

  rebindUser(sessionId: string, profile: string, source: string, targetId: string) {
    this.update(sessionId, c => c.profile === profile && c.targetId === source && c.state === 'user', { targetId });
    this.saveSync(sessionId);
  }

  /** 安排落盘（不推送） */
  private dirty(id: string) {
    if (!this.pending.has(id)) {
      this.pending.set(id, setTimeout(() => {
        this.pending.delete(id);
        void this.saveAsync(id);
      }, 300).unref());
    }
  }

  private changed(id: string) {
    this.dirty(id);
    if (!this.onChange || this.pushes.has(id)) return;
    this.pushes.set(id, setTimeout(() => this.push(id), PUSH_DELAY_MS).unref());
  }

  private push(id: string) {
    clearTimeout(this.pushes.get(id));
    this.pushes.delete(id);
    this.onChange?.(id, this.list(id));
  }

  /** 立即原子落盘（0600 权限，先写独立临时文件再 rename） */
  saveSync(id: string) {
    clearTimeout(this.pending.get(id));
    this.pending.delete(id);
    this.asyncQueued.delete(id);
    this.bumpVersion(id);
    const file = this.file(id);
    const tmp = file + '.' + process.pid + '.' + (++tmpSeq) + '.tmp';
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(tmp, JSON.stringify(this.sessions.get(id)), { mode: 0o600 });
      fs.renameSync(tmp, file);
    } catch (err) {
      try { fs.unlinkSync(tmp); } catch { /* 尽力清理临时文件 */ }
      console.warn('保存浏览器卡片失败', err);
    }
    this.clearVersionIfIdle(id);
  }

  /** 防抖异步落盘：同 id 串行并合并为最新快照，失败只告警 */
  async saveAsync(id: string): Promise<void> {
    const pending = this.pending.get(id);
    if (pending) {
      clearTimeout(pending);
      this.pending.delete(id);
    }
    if (this.asyncSaving.has(id)) {
      this.asyncQueued.add(id);
      await new Promise<void>(resolve => {
        const waiters = this.asyncWaiters.get(id);
        if (waiters) waiters.push(resolve);
        else this.asyncWaiters.set(id, [resolve]);
      });
      return;
    }
    this.asyncSaving.add(id);
    try {
      do {
        this.asyncQueued.delete(id);
        const version = this.bumpVersion(id);
        const file = this.file(id);
        const tmp = file + '.' + process.pid + '.' + (++tmpSeq) + '.tmp';
        let tmpCreated = false;
        try {
          const payload = JSON.stringify(this.sessions.get(id));
          await fs.promises.mkdir(path.dirname(file), { recursive: true });
          if (version !== this.versions.get(id)) continue;
          tmpCreated = true;
          await fs.promises.writeFile(tmp, payload, { mode: 0o600 });
          if (version !== this.versions.get(id)) {
            await fs.promises.unlink(tmp).catch(() => {});
            tmpCreated = false;
            continue;
          }
          await fs.promises.rename(tmp, file);
          tmpCreated = false;
          if (version !== this.versions.get(id)) {
            // rename 期间发生同步写：异步 rename 可能迟到覆盖，按最新内存状态补写
            this.saveSync(id);
          }
        } catch (err) {
          if (tmpCreated) await fs.promises.unlink(tmp).catch(() => {});
          console.warn('保存浏览器卡片失败', err);
        }
      } while (this.asyncQueued.has(id));
    } finally {
      this.asyncSaving.delete(id);
      this.clearVersionIfIdle(id);
      const waiters = this.asyncWaiters.get(id);
      if (waiters) {
        this.asyncWaiters.delete(id);
        for (const resolve of waiters) resolve();
      }
    }
  }

  private bumpVersion(id: string): number {
    const version = (this.versions.get(id) ?? 0) + 1;
    this.versions.set(id, version);
    return version;
  }

  private clearVersionIfIdle(id: string) {
    if (!this.asyncSaving.has(id) && !this.asyncQueued.has(id) && !this.pending.has(id)) {
      this.versions.delete(id);
    }
  }

  /** 立即落盘并发出还在合并窗口里的推送 */
  flush() {
    const ids = new Set([...this.pending.keys(), ...this.asyncSaving, ...this.asyncQueued]);
    for (const id of ids) this.saveSync(id);
    for (const id of [...this.pushes.keys()]) this.push(id);
  }

  touch(sessionId: string, a: Activity): BrowserCard {
    const cards = this.load(sessionId);
    const index = cards.findIndex(c => c.targetId === a.targetId && c.turnUserId === a.turnUserId &&
      (a.turnUserId !== undefined || c.state !== 'done'));
    const old = cards[index];
    const card: BrowserCard = {
      ...a, sessionId, id: old?.id ?? `${sessionId}:${a.turnUserId ?? a.at}:${a.targetId}`,
      at: old?.at ?? a.at, updatedAt: a.at, state: 'ai',
    };
    if (old?.state === 'user') Object.assign(card, { state: 'user', by: old.by, steps: old.steps });
    if (old) cards[index] = card;
    else cards.push(card);
    if (cards.length > 200) cards.shift();
    this.sessions.set(sessionId, cards);
    // 只有 updatedAt 变了（AI 在同一页连续操作）：落盘但不推送
    const same = old && old.title === card.title && old.url === card.url && old.state === card.state &&
      old.turnUserId === card.turnUserId && old.profile === card.profile;
    if (same) this.dirty(sessionId);
    else this.changed(sessionId);
    return card;
  }

  markUser(card: BrowserCard, by: 'user' | 'ai', steps?: string[]) {
    this.update(card.sessionId, c => c.id === card.id, { state: 'user', by, steps });
    this.saveSync(card.sessionId);
  }

  markDoneByTarget(profile: string, targetId: string) {
    for (const id of this.sessions.keys()) {
      const user = this.sessions.get(id)?.some(c => c.profile === profile && c.targetId === targetId && c.state === 'user');
      this.update(id, c => c.profile === profile && c.targetId === targetId && c.state !== 'done', { state: 'done' });
      if (user) this.saveSync(id);
    }
  }

  endTurn(id: string) {
    this.update(id, c => c.state === 'ai', { state: 'done' });
  }

  private update(id: string, match: (c: BrowserCard) => boolean, patch: Partial<BrowserCard>) {
    const cards = this.sessions.get(id);
    if (!cards?.some(match)) return;
    this.sessions.set(id, cards.map(c => match(c) ? { ...c, ...patch, updatedAt: Date.now() } : c));
    this.changed(id);
  }
}
