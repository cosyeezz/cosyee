import fs from 'node:fs/promises';
import { familyOfKind } from '@cosyee/shared';
import path from 'node:path';
import { accountsRoot, agyAccountsRoot, codebuddyAccountsRoot, codexAccountsRoot, dshAccountsRoot, piAccountsRoot } from '../paths.js';
import { verifyDirectoryPlace, vmAccountRoot } from './isolated.js';
import { createHash, randomUUID } from 'node:crypto';
import type { VmHost } from '../engine/contract.js';
import type { VmLifecycle } from '../vm/lifecycle.js';
import { accountClient } from '../vm/accountClient.js';
import { accountAuth, type AccountEngine, type AccountTx } from '../vm/accountProtocol.js';
import type { AccountDatabase, GuestIntent, GuestLoginMetadata } from './database.js';

export class GuestCommitPending extends Error {}
type ClearBinding = (intent: GuestIntent) => Promise<void>;
export type GuestRequest = ReturnType<typeof accountClient>;
const offline = { start: false };
function failure(error: string) {
  return new Error(error === 'vm_not_running' ? '虚拟机未运行' : error === 'busy' ? '账号正在使用' : '虚拟机账号仓库操作失败');
}
function transaction({ engine, accountId, txId }: GuestIntent): AccountTx { return { engine, accountId, txId }; }

const hostRoots: Partial<Record<AccountEngine, () => string>> = {
  claude: accountsRoot, kiro: accountsRoot, codex: codexAccountsRoot, agy: agyAccountsRoot,
  codebuddy: codebuddyAccountsRoot, dsh: dshAccountsRoot, pi: piAccountsRoot,
};

// Independent of VM availability: a crash after SQL publication must not lose the old path.
async function retryCleanup(db: AccountDatabase) {
  for (const { engine, id, dir } of db.guestCleanup()) {
    try {
      if (!Object.hasOwn(accountAuth, engine)) continue;
      const hostRoot = hostRoots[engine]?.();
      const place = dir === path.join(vmAccountRoot(engine), id) ? 'vm'
        : hostRoot && dir === path.join(hostRoot, id) ? 'host' : undefined;
      if (!place) continue;
      const entry = await fs.lstat(dir).catch(e => { if (e.code !== 'ENOENT') throw e; });
      if (entry) {
        if (!entry.isDirectory() || await verifyDirectoryPlace(engine, dir) !== place) continue;
        const files: string[] = [...accountAuth[engine].files];
        if (engine === 'codebuddy') {
          // Legacy VM directories used the host platform's auth path, including logout sidecars.
          const { credDirRel } = await import('./codebuddy-env.js');
          files.push(...accountAuth.codebuddy.clear);
          files.push(...files.map(name => path.join(credDirRel(), path.basename(name)).split(path.sep).join('/')));
        }
        for (const name of new Set(files)) {
          let file = dir;
          try {
            const parts = name.split('/');
            for (const part of parts.slice(0, -1)) {
              file = path.join(file, part);
              if (!(await fs.lstat(file)).isDirectory()) throw failure('rejected');
            }
            file = path.join(file, parts.at(-1)!);
            if (!(await fs.lstat(file)).isFile()) throw failure('rejected');
            await fs.unlink(file);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
          }
        }
      }
      db.finishGuestCleanup(engine, id, dir);
    } catch { console.warn('[guest-account] legacy cleanup pending'); }
  }
}

/** One coordinator per VM. The caller owns the login lease and must close the sandbox before commit. */
export class GuestStore {
  private readonly active = new Set<string>();
  constructor(private db: AccountDatabase, private vmId: string, private request: GuestRequest, private clearBinding?: ClearBinding) {}

  async begin(accountId: string, engine: AccountEngine) {
    // 虚拟机一直运行时没有启动事件，由下一次登录补做核对。
    if (this.db.guestIntents(this.vmId).some(i => !this.active.has(i.txId))) await this.recover().catch(() => {});
    const old = this.db.get({ family: familyOfKind(engine), id: accountId });
    if (old && (old.vmId !== this.vmId || old.removedAt != null || old.guest && old.guest.engine !== engine)) throw failure('rejected');
    const intent = { engine, vmId: this.vmId, accountId, txId: randomUUID(), operation: 'login' } as const;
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
        if (!this.active.has(tx.txId) || !(accountAuth[engine].put as readonly string[]).includes(name)) throw failure('rejected');
        const file = { name, size: body.length, sha256: createHash('sha256').update(body).digest('hex') };
        const result = await this.request({ ...tx, op: 'put', file }, { ...offline, body });
        if (!result.ok) throw failure(result.error);
      },
      commit: async (data: GuestLoginMetadata) => {
        if (!this.active.has(tx.txId)) throw failure('rejected');
        // Never publish before a guest receipt. Metadata remains durable across a lost reply or failed SQL write.
        this.db.prepareGuest(tx.txId, data);
        try {
          const result = await this.request({ ...tx, op: 'commit' }, offline);
          if (!result.ok) {
            if (await this.settle(intent)) return;
            throw failure(result.error);
          }
          await this.publish(intent, result.result.generation);
        } catch (error) {
          if (this.db.guestIntents(this.vmId).some(i => i.txId === tx.txId))
            throw new GuestCommitPending(`虚拟机 ${this.vmId} 的登录结果未确认，启动该虚拟机后会自动核对`);
          // 提交途中来源被删时，意图已换成清理；客体刚才可能正忙，这里补做一次。
          void this.recover().catch(() => {});
          throw error;
        } finally { this.active.delete(tx.txId); }
      },
    };
  }

  private async publish({ txId }: GuestIntent, generation: number) {
    this.db.write([{ op: 'publishGuest', txId, generation }]);
    await retryCleanup(this.db);
  }

  private async settle(intent: GuestIntent) {
    const tx = transaction(intent);
    if (intent.operation === 'purge') {
      const result = await this.request({ ...tx, op: 'purge' }, offline);
      if (!result.ok) return false;
      await this.clearUnpublished(intent);
      this.db.forgetGuest(tx.txId);
      return false;
    }
    const inspected = await this.request({ ...tx, op: 'inspect' }, offline);
    if (!inspected.ok) return false;
    const { state, generation, txGeneration } = inspected.result;
    if (state === 'committed') {
      if (generation !== txGeneration) throw failure('rejected');
      await this.publish(intent, generation);
      return true;
    }
    if (state === 'ready') {
      const rolled = await this.request({ ...tx, op: 'rollback' }, offline);
      if (!rolled.ok) return false;
    }
    await this.clearUnpublished(intent);
    this.db.forgetGuest(tx.txId);
    return false;
  }

  /** 线路先于登录元数据写入，所以不看元数据；已登记账号（含重登）的原线路不动，正在提交的登录由调用方回滚。 */
  private async clearUnpublished(intent: GuestIntent) {
    if (!this.active.has(intent.txId) && !this.db.get({ family: familyOfKind(intent.engine), id: intent.accountId })) await this.clearBinding?.(intent);
  }

  private recovery?: Promise<void>;
  recover() {
    return this.recovery ??= this.reconcile();
  }
  private async reconcile() {
    try {
      await retryCleanup(this.db);
      const recovered = await this.request({ op: 'recover' }, offline);
      if (!recovered.ok) throw failure(recovered.error);
      let failed: unknown;
      const seen = new Set<string>();
      // 每次重新读取：核对途中删除账号会换成新的清理意图，也要在本轮处理。
      for (;;) {
        const intent = this.db.guestIntents(this.vmId).find(i => !this.active.has(i.txId) && !seen.has(i.txId));
        if (!intent) break;
        seen.add(intent.txId);
        // 单个账号失败时保留其意图，下次再试，不挡住其他账号。
        await this.settle(intent).catch(error => { failed ??= error; });
      }
      if (failed) throw failed;
    } finally { this.recovery = undefined; }
  }
}

export function guestStores(db: AccountDatabase, resolve: (id: string) => { vm: VmHost; vmLifecycle: VmLifecycle }, clearBinding?: ClearBinding) {
  const stores = new Map<string, { store: GuestStore; off: () => void }>();
  function store(id: string) {
    const cached = stores.get(id);
    if (cached) return cached.store;
    const { vm, vmLifecycle } = resolve(id);
    const store = new GuestStore(db, id, accountClient(vm, vmLifecycle), clearBinding);
    const off = vmLifecycle.onStatus(status => {
      if (status.state === 'running') void store.recover().catch(() => {});
    });
    stores.set(id, { store, off });
    return store;
  }
  function resume(id: string) {
    try { void store(id).recover().catch(() => {}); } catch { /* unavailable VM: keep intent */ }
  }
  void retryCleanup(db).catch(() => {});
  for (const id of db.pendingGuestVms()) resume(id);
  const unsubscribe = db.subscribe(event => {
    for (const key of event.keys) {
      const row = db.get(key);
      if (row && row.removedAt !== null) for (const id of db.pendingGuestVms()) resume(id);
    }
  });
  return { store, dispose() { unsubscribe(); for (const entry of stores.values()) entry.off(); stores.clear(); } };
}
