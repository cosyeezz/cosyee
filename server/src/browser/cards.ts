import fs from 'node:fs';
import path from 'node:path';
import type { BrowserCard } from '@cosyee/shared';

type Activity = Pick<BrowserCard, 'turnUserId' | 'profile' | 'targetId' | 'title' | 'url' | 'at'>;

export class BrowserCardStore {
  private sessions = new Map<string, BrowserCard[]>();
  private pending = new Map<string, NodeJS.Timeout>();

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

  private changed(id: string) {
    if (!this.pending.has(id)) {
      this.pending.set(id, setTimeout(() => this.save(id), 300).unref());
    }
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

  flush() {
    for (const id of this.pending.keys()) this.save(id);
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
    this.changed(sessionId);
    return card;
  }

  markUser(card: BrowserCard, by: 'user' | 'ai', steps?: string[]) {
    this.update(card.sessionId, c => c.id === card.id, { state: 'user', by, steps });
  }

  markDoneByTarget(profile: string, targetId: string) {
    for (const id of this.sessions.keys()) {
      this.update(id, c => c.profile === profile && c.targetId === targetId && c.state !== 'done', { state: 'done' });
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
