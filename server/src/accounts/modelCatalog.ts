import { familyForBackend, type DelegateModelList } from '@cosyee/shared';
import type { AccountDatabase, AccountKey } from './database.js';

export class AccountModelCatalog {
  private readonly pending = new Map<string, Promise<DelegateModelList>>();
  constructor(private readonly db: AccountDatabase,
    private readonly changed: (backend: string, id: string, list: DelegateModelList) => void) {}

  private key(backend: string, id: string): AccountKey {
    const family = familyForBackend(backend);
    if (!family) throw new Error('未知引擎');
    return { family, id };
  }
  generation(backend: string, id: string) {
    return this.db.get(this.key(backend, id))?.generation;
  }
  read(backend: string, id: string) {
    return this.db.modelCatalog(this.key(backend,id),backend);
  }
  view(backend: string, id: string) {
    const key = this.key(backend,id);
    const account = this.db.get(key);
    if (!account || account.removedAt !== null) throw new Error('账号不存在或已移除');
    return { list: this.read(backend,id), aliases: this.db.modelAliases(key,backend) };
  }
  rename(backend: string, id: string, model: string, alias: string) {
    const key = this.key(backend,id);
    const list = this.db.setModelAlias(key,model,alias,backend);
    this.changed(backend,id,list);
  }
  async load(backend: string, id: string, fresh: boolean, probe: () => Promise<DelegateModelList>): Promise<DelegateModelList> {
    const key = this.key(backend,id);
    const row = this.db.get(key);
    if (!row || row.removedAt !== null) throw new Error('账号不存在或已移除');
    if (row.disabled) throw new Error('账号已停用');
    if (!fresh) {
      const list = this.read(backend,id);
      if (list) return list;
    }
    const token = `${backend}:${id}:${row.generation}`;
    const running = this.pending.get(token);
    if (running) return running;
    const task = Promise.resolve().then(probe).then(result => {
      if (!result.models.length) throw new Error('未获取到模型，已保留原目录');
      const list = this.db.saveModelCatalog(key,result,row.generation,backend);
      this.changed(backend,id,list);
      return list;
    }).finally(() => this.pending.delete(token));
    this.pending.set(token,task);
    return task;
  }
}
