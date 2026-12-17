import fs from 'node:fs';
import path from 'node:path';
import { browserCallerInfo, isSessionCaller, sessionCallerOf } from './caller.js';
import type { BrowserCard } from '@cosyee/shared';

type Activity = Pick<BrowserCard, 'turnUserId' | 'profile' | 'targetId' | 'title' | 'url' | 'at'>;

/** 卡片推送合并窗口：AI 连续操作时每会话最多 250ms 推一次全量 */
const PUSH_DELAY_MS = 250;

export class BrowserCardStore {
  private sessions = new Map<string, BrowserCard[]>();
  private pending = new Map<string, NodeJS.Timeout>();
  private pushes = new Map<string, NodeJS.Timeout>();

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
    this.save(card.sessionId);
  }

  rebindUser(sessionId: string, profile: string, source: string, targetId: string) {
    this.update(sessionId, c => c.profile === profile && c.targetId === source && c.state === 'user', { targetId });
    this.save(sessionId);
  }

  /** 安排落盘（不推送） */
  private dirty(id: string) {
    if (!this.pending.has(id)) {
      this.pending.set(id, setTimeout(() => this.save(id), 300).unref());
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

  private save(id: string) {
    clearTimeout(this.pending.get(id));
    this.pending.delete(id);
    const file = this.file(id);
    const tmp = file + '.' + process.pid + '.tmp';
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(tmp, JSON.stringify(this.sessions.get(id)), { mode: 0o600 });
      fs.renameSync(tmp, file);
    } catch (err) {
      console.warn('保存浏览器卡片失败', err);
    }
  }

  /** 立即落盘并发出还在合并窗口里的推送 */
  flush() {
    for (const id of [...this.pending.keys()]) this.save(id);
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
    this.save(card.sessionId);
  }

  markDoneByTarget(profile: string, targetId: string) {
    for (const id of this.sessions.keys()) {
      const user = this.sessions.get(id)?.some(c => c.profile === profile && c.targetId === targetId && c.state === 'user');
      this.update(id, c => c.profile === profile && c.targetId === targetId && c.state !== 'done', { state: 'done' });
      if (user) this.save(id);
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
