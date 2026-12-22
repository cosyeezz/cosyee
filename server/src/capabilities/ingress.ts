import { AsyncLocalStorage } from 'node:async_hooks';
import { digest } from './access.js';

interface Mark {
  owner: string;
  checksum: string;
  scope: string;
  account: string;
  at: number;
}

/**
 * Only the local user ingress writes a mark. The model, driver and queued text cannot assert their
 * own origin. A restart deliberately loses unused marks. Interleaved identical texts have distinct ids.
 */
export class TrustedIngress {
  private readonly pending = new Map<string, Mark>();
  private readonly current = new AsyncLocalStorage<{ owner: string; id?: string; busy: boolean }>();
  private key(owner: string, id: string) { return digest([owner, id]); }
  revoke(owner: string, id: string) { this.pending.delete(this.key(owner,id)); }
  clearAccounts(matches: (id: string) => boolean) {
    for (const [key,mark] of this.pending) if (matches(mark.account)) this.pending.delete(key);
  }
  accept(owner: string, id: string, text: string, scope: string, account: string) {
    if (!owner || !id || !scope || !account || !/[@/]/.test(text)) return;
    const key = this.key(owner, id);
    if (this.pending.has(key)) {
      this.pending.delete(key);
      return;
    }
    if (this.pending.size >= 1024) this.pending.delete(this.pending.keys().next().value!);
    this.pending.set(key, { owner, checksum: digest(text), scope, account, at: Date.now() });
  }
  send<T>(owner: string, id: string | undefined, busy: boolean, run: () => T) {
    return this.current.run({ owner, id, busy }, run);
  }
  take(owner: string, scope: string, text: string, id?: string, steer = false) {
    const context = this.current.getStore();
    const message = id ?? (context?.owner === owner ? context.id : undefined);
    if (!message) return;
    const key = this.key(owner, message);
    const mark = this.pending.get(key);
    this.pending.delete(key);
    if (mark?.owner !== owner || mark.checksum !== digest(text) || mark.scope !== scope
        || Date.now() - mark.at > 60 * 60 * 1000) return;
    return { busy: id ? steer : !!context?.busy };
  }
  clear(owner?: string) {
    if (owner === undefined) this.pending.clear();
    else for (const [key, mark] of this.pending) if (mark.owner === owner) this.pending.delete(key);
  }
}
