import { createHash } from 'node:crypto';

const digest = (text: string) => createHash('sha256').update(text).digest('hex');
type Entry = { hash: string; id?: string };

/** Pi RPC 的 id 不会写入原生消息。只认本次 RPC 期间队尾新增的唯一项，
 * 随后还必须看到该位置出队、user 开始及结束。丢事件或重名时宁可保持未决。 */
export class PiInputBoundary {
  private readonly requests = new Map<string, string>();
  private queue: Entry[] = [];
  private removed?: Entry;
  private started?: Entry;

  offer(id: string, text: string) { this.requests.set(id, digest(text)); }
  settle(id: string, queued: boolean) {
    this.requests.delete(id);
    if (queued) return;
    for (const entry of this.queue) if (entry.id === id) entry.id = undefined;
    if (this.removed?.id === id) this.removed = undefined;
    if (this.started?.id === id) this.started = undefined;
  }

  update(values: unknown) {
    this.removed = undefined;
    if (!Array.isArray(values) || !values.every(v => typeof v === 'string')) { this.queue = []; return; }
    const hashes = values.map(digest);
    const prev = this.queue;
    const index = prev.findIndex((entry, i) => entry.hash !== hashes[i]);
    if (index === -1 && hashes.length === prev.length + 1) {
      const hash = hashes[prev.length]!;
      const matches = [...this.requests].filter(([, h]) => hash === h);
      const duplicate = prev.some(entry => entry.hash === hash);
      if (duplicate) for (const entry of prev) if (entry.hash === hash) entry.id = undefined;
      prev.push({ hash, id: !duplicate && matches.length === 1 ? matches[0]![0] : undefined });
    } else if (index >= 0 && hashes.length === prev.length - 1 && prev.every((entry, i) => i <= index || entry.hash === hashes[i - 1])) {
      this.removed = prev.splice(index, 1)[0];
    } else if (index !== -1 || hashes.length !== prev.length) this.queue = hashes.map(hash => ({ hash }));
  }

  start(message: { role?: string; content?: unknown } | undefined) {
    const removed = this.removed;
    this.removed = this.started = undefined;
    if (!removed?.id || message?.role !== 'user' || !Array.isArray(message.content)) return;
    const text = message.content.filter(c => c?.type === 'text').map(c => c.text).join('');
    if (digest(text) === removed.hash) this.started = removed;
  }

  end() {
    const entry = this.started;
    this.started = undefined;
    return entry?.id;
  }
}
