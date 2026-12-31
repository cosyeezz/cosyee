import { createHash, randomUUID } from 'node:crypto';
import type { accountClient } from '../vm/accountClient.js';
import { accountAuth, type AccountTx } from '../vm/accountProtocol.js';
import type { AccountDatabase, GuestIntent, GuestLoginMetadata } from './database.js';

export type GuestRequest = ReturnType<typeof accountClient>;
const offline = { start: false };
function failure(error: string) {
  return new Error(error === 'vm_not_running' ? '虚拟机未运行' : error === 'busy' ? '账号正在使用' : '虚拟机账号仓库操作失败');
}
function transaction({ accountId, txId }: GuestIntent): AccountTx { return { engine: 'claude', accountId, txId }; }

/** One coordinator per VM. The caller owns the login lease and must close the sandbox before commit. */
export class GuestStore {
  private readonly active = new Set<string>();
  constructor(private db: AccountDatabase, private vmId: string, private request: GuestRequest) {}

  async begin(accountId: string) {
    const old = this.db.get({ family: 'claude', id: accountId });
    if (old && (old.vmId !== this.vmId || old.removedAt != null || old.api && old.api.kind !== 'api')) throw failure('rejected');
    const intent = { vmId: this.vmId, accountId, txId: randomUUID(), operation: 'login' } as const;
    const tx = transaction(intent);
    this.db.reserveGuest(intent);
    this.active.add(tx.txId);
    const rollback = async () => {
      if (!this.active.delete(tx.txId)) return;
      const reply = await this.request({ ...tx, op: 'rollback' }, offline);
      if (reply.ok) this.db.forgetGuest(tx.txId);
    };
    const started = await this.request({ ...tx, op: 'begin', relogin: !!old?.guest }, offline);
    if (!started.ok) {
      await rollback();
      throw failure(started.error);
    }
    return {
      source: { txId: tx.txId }, rollback,
      put: async (name: string, body: Uint8Array) => {
        if (!this.active.has(tx.txId) || !accountAuth.claude.put.includes(name)) throw failure('rejected');
        const file = { name, size: body.length, sha256: createHash('sha256').update(body).digest('hex') };
        const result = await this.request({ ...tx, op: 'put', file }, { ...offline, body });
        if (!result.ok) throw failure(result.error);
      },
      commit: async (data: GuestLoginMetadata) => {
        if (!this.active.has(tx.txId)) throw failure('rejected');
        // Never publish before a guest receipt. Metadata remains durable across a lost reply or failed SQL write.
        this.db.prepareGuest(tx.txId, data);
        this.active.delete(tx.txId);
        const result = await this.request({ ...tx, op: 'commit' }, offline);
        if (!result.ok) {
          if (await this.settle(intent)) return;
          throw failure(result.error);
        }
        this.db.write([{ op: 'publishGuest', txId: tx.txId, generation: result.result.generation }]);
      },
    };
  }

  private async settle(intent: GuestIntent) {
    const tx = transaction(intent);
    if (intent.operation === 'purge') {
      const result = await this.request({ ...tx, op: 'purge' }, offline);
      if (result.ok) this.db.forgetGuest(tx.txId);
      return false;
    }
    const inspected = await this.request({ ...tx, op: 'inspect' }, offline);
    if (!inspected.ok) return false;
    const { state, generation, txGeneration } = inspected.result;
    if (state === 'committed') {
      if (generation !== txGeneration) throw failure('rejected');
      this.db.write([{ op: 'publishGuest', txId: tx.txId, generation }]);
      return true;
    }
    if (state === 'ready' || state === 'verified') {
      const rolled = await this.request({ ...tx, op: 'rollback' }, offline);
      if (!rolled.ok) return false;
    }
    this.db.forgetGuest(tx.txId);
    return false;
  }

  async recover() {
    const recovered = await this.request({ op: 'recover' }, offline);
    if (!recovered.ok) throw failure(recovered.error);
    for (const intent of this.db.guestIntents(this.vmId)) {
      if (!this.active.has(intent.txId)) await this.settle(intent);
    }
  }
}
