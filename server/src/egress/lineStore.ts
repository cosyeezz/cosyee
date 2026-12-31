import { createHash } from 'node:crypto';
import { readFile, rename, writeFile } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import { check, TopologyStore, type Configuration } from './store.js';

/** 先提交完整库，再切换各 VM。中断时已切换的文件无需再动，其余按相同顺序重算映射。 */
export async function migrateLines(global: TopologyStore, homes: string[]) {
  const library = await global.read();
  const releases: (() => Promise<void>)[] = [];
  try {
    const pending = [];
    for (const home of new Set(homes)) {
      const store = new TopologyStore(home, () => library);
      releases.push(await store.hold());
      const config = await store.read();
      // 已切换的文件由 store 注入同一份库；不存在的文件也没有旧数据。
      if (config.nodes === library.nodes) continue;
      pending.push({ store, config });
    }
    if (pending.length && library.version > 1) throw new Error('发现未合并的旧拓扑');
    const next = structuredClone(library);
    const nodes = new Map(next.nodes.map(n => [n.id, n]));
    const subs = new Map(next.subscriptions.map(s => [s.id, s]));
    function merge<T extends { id: string; feedId?: string }>(rows: Map<string, T>, row: T) {
      for (let i = 0; ; i++) {
        const id = i ? 'merged-' + createHash('sha256').update(`${row.id}:${i}`).digest('hex').slice(0, 32) : row.id;
        const candidate = i ? { ...row, id, feedId: row.id } : row;
        const existing = rows.get(id);
        if (!existing) { rows.set(id, candidate); return id; }
        if (isDeepStrictEqual(existing, candidate)) return id;
      }
    }
    for (const { store, config } of pending) {
      const backup = store.file + '.before-lines';
      const bytes = await readFile(store.file);
      const saved = await readFile(backup).catch(e => {
        if (e.code !== 'ENOENT') throw e;
      });
      if (saved) check(bytes.equals(saved), '拓扑与迁移备份不一致');
      else {
        await writeFile(backup + '.tmp', bytes, { mode: 0o600, flush: true });
        await rename(backup + '.tmp', backup);
      }
      const subIds = new Map(config.subscriptions.map(s => [s.id, merge(subs, s)]));
      const ids = new Map(config.nodes.map(n => [n.id, merge(nodes, n.subscriptionId
        ? { ...n, subscriptionId: subIds.get(n.subscriptionId)! } : n)]));
      for (const ns of config.namespaces) if (ns.nodeId) ns.nodeId = ids.get(ns.nodeId)!;
    }
    next.nodes = [...nodes.values()];
    next.subscriptions = [...subs.values()];
    if (!library.version) {
      next.version++;
      await global.write(next);
    } else check(isDeepStrictEqual(library, next), '线路迁移快照已变化');
    Object.assign(library, next);
    for (const { store, config } of pending) {
      await store.write({ ...library, version: config.version + 1, namespaces: config.namespaces, bindings: config.bindings });
    }
    return library;
  } finally {
    for (const release of releases.reverse()) await release();
  }
}
