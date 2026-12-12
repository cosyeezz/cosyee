import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export interface VaultCard {
  id: string;
  turnUserId?: string;
  kind: 'item' | 'secret';
  itemId: string;
  title: string;
  tags: string[];
  types: string[];
  excerpt?: string;
  action: 'saved' | 'found' | 'updated';
  keys?: string[];
  state?: 'pending' | 'done' | 'cancelled' | 'expired';
  at: number;
}

export class VaultCardStore {
  private sessions = new Map<string, VaultCard[]>();
  private pending = new Map<string, NodeJS.Timeout>();

  constructor(private dataDir: string, private onChange?: (id: string, cards: VaultCard[]) => void) {}

  private file(id: string) {
    return path.join(this.dataDir, 'vault-cards', encodeURIComponent(id) + '.json');
  }

  private load(id: string): VaultCard[] {
    const cached = this.sessions.get(id);
    if (cached) return cached;
    let cards: VaultCard[] = [];
    try {
      const rows = JSON.parse(fs.readFileSync(this.file(id), 'utf8'));
      if (Array.isArray(rows)) cards = rows.filter(c => c?.kind === 'item' || c?.kind === 'secret')
        .map(c => c.state === 'pending' ? { ...c, state: 'expired' } : c); // 重启后等待器已丢失
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') console.warn('读取备忘录卡片失败', err);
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
      console.warn('保存备忘录卡片失败', err);
    }
  }

  flush() {
    for (const id of this.pending.keys()) this.save(id);
  }

  add(sessionId: string, input: Omit<VaultCard, 'id' | 'at'>) {
    const cards = this.load(sessionId);
    const index = input.kind === 'item' && input.turnUserId !== undefined
      ? cards.findIndex(c => c.kind === 'item' && c.turnUserId === input.turnUserId &&
        (input.action === 'found' ? c.action === 'found' : c.action !== 'found' && c.itemId === input.itemId))
      : -1;
    const old = cards[index];
    const card = { ...input, id: old?.id ?? randomUUID(), at: old?.at ?? Date.now() };
    if (old) cards[index] = card;
    else cards.push(card);
    this.commit(sessionId, cards);
    return card;
  }

  finish(sessionId: string, cardId: string, state: 'done' | 'cancelled' | 'expired') {
    this.commit(sessionId, this.load(sessionId).map(c => c.id === cardId ? { ...c, state } : c));
  }

  private commit(sessionId: string, cards: VaultCard[]) {
    // 不淘汰仍在等用户输入的请求。
    while (cards.length > 200) {
      const index = cards.findIndex(c => c.state !== 'pending');
      if (index < 0) break;
      cards.splice(index, 1);
    }
    this.sessions.set(sessionId, cards);
    this.changed(sessionId);
  }
}
