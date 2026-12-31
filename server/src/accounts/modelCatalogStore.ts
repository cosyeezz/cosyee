import type { DatabaseSync } from 'node:sqlite';
import { familyForBackend, isDelegateEffort, type DelegateModel, type DelegateModelList } from '@cosyee/shared';
import type { AccountKey } from './database.js';

export const modelSchema = `CREATE TABLE IF NOT EXISTS account_models (
  family TEXT NOT NULL, id TEXT NOT NULL, backend TEXT NOT NULL, model TEXT NOT NULL,
  alias TEXT NOT NULL, generation INTEGER NOT NULL, position INTEGER NOT NULL,
  data TEXT NOT NULL CHECK(json_valid(data)), refreshed INTEGER NOT NULL,
  PRIMARY KEY(family,id,backend,model), FOREIGN KEY(family,id) REFERENCES accounts(family,id) ON DELETE CASCADE
) STRICT;`;

// Persist only model metadata, never the provider response or account credentials.
function metadata(m: DelegateModel, list: DelegateModelList) {
  const { efforts, isDefault, defaultEffort, effortDescriptions, unsupportedEfforts } = m;
  if (!m.value.trim() || !efforts.every(isDelegateEffort)) throw new Error('模型目录格式无效');
  return JSON.stringify({ efforts, isDefault, defaultEffort, effortDescriptions, unsupportedEfforts,
    contextWindow: m.contextWindow, images: m.images, resolvedModel: m.resolvedModel,
    current: list.current?.model === m.value ? list.current.effort : undefined });
}

export class ModelCatalogStore {
  constructor(private readonly db: DatabaseSync) {}
  private args(key: AccountKey, backend: string) {
    if (familyForBackend(backend) !== key.family) throw new Error('模型目录与账号不匹配');
    return [key.family, key.id, backend];
  }
  aliases(key: AccountKey, backend: string): Record<string,string> {
    return Object.fromEntries(this.db.prepare('SELECT model,alias FROM account_models WHERE family=? AND id=? AND backend=?')
      .all(...this.args(key,backend)).map(r => [String(r.model), String(r.alias)]));
  }
  read(key: AccountKey, backend: string): DelegateModelList | null {
    const rows = this.db.prepare(`SELECT c.* FROM account_models c JOIN accounts a USING(family,id,generation)
      WHERE c.family=? AND c.id=? AND c.backend=? AND a.removed IS NULL AND c.position>=0 ORDER BY c.position`).all(...this.args(key,backend));
    if (!rows.length) return null;
    const list: DelegateModelList = { models: [], at: Number(rows[0]!.refreshed), current: null };
    for (const r of rows) {
      const {current, ...meta} = JSON.parse(String(r.data));
      const value = String(r.model);
      list.models.push({ value, displayName: String(r.alias) || value, ...meta });
      if (current !== undefined) list.current = { model: value, effort: current };
    }
    return list;
  }
  save(key: AccountKey, list: DelegateModelList, generation: number, backend: string) {
    const args = this.args(key,backend);
    if (!list.models.length || new Set(list.models.map(m => m.value)).size !== list.models.length) throw new Error('空目录或重复模型 ID');
    if (!this.db.prepare('SELECT 1 FROM accounts WHERE family=? AND id=? AND generation=? AND removed IS NULL').get(key.family,key.id,generation)) throw new Error('账号已变化');
    this.db.prepare('UPDATE account_models SET position=-1 WHERE family=? AND id=? AND backend=? AND position>=0').run(...args);
    const put = this.db.prepare(`INSERT INTO account_models(family,id,backend,model,alias,generation,position,data,refreshed)
      VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(family,id,backend,model) DO UPDATE SET generation=excluded.generation,
      position=excluded.position,data=excluded.data,refreshed=excluded.refreshed`);
    list.models.forEach((m,i) => put.run(...args,m.value,m.value.split('/').pop() || m.value,generation,i,metadata(m,list),list.at));
    return this.read(key,backend)!;
  }
  rename(key: AccountKey, model: string, alias: string, backend: string) {
    const args = this.args(key,backend);
    const result = this.db.prepare(`UPDATE account_models SET alias=? WHERE family=? AND id=? AND backend=? AND model=? AND position>=0
      AND generation=(SELECT generation FROM accounts WHERE family=? AND id=? AND removed IS NULL)`).run(alias.trim(),...args,model,key.family,key.id);
    if (!result.changes) throw new Error('模型不可用');
    return this.read(key,backend)!;
  }
}
