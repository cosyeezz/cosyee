import { open } from 'node:fs/promises';
import { watch, type FSWatcher } from 'node:fs';
import path from 'node:path';
import type { ResourceResolver } from '../contract.js';

export type Json = Record<string, unknown>;
export function object(v: unknown): Json {
  return v && typeof v === 'object' && !Array.isArray(v) ? v as Json : {};
}

export async function readText(file: string, limit: number): Promise<string | undefined> {
  try {
    const handle = await open(file, 'r');
    try {
      const st = await handle.stat();
      if (!st.isFile() || st.size > limit) return;
      return await handle.readFile('utf8');
    } finally {
      await handle.close();
    }
  } catch {
    return;
  }
}

export async function readJson(file: string): Promise<Json> {
  const text = await readText(file, 16 * 1024 * 1024);
  if (!text) return {};
  try {
    return object(JSON.parse(text));
  } catch {
    return {};
  }
}

type Listener = Parameters<ResourceResolver['watch']>[0];

/** 按实际读取过的路径登记，监听父目录以覆盖原子替换。不递归监听工作区。 */
export class ResourceWatch {
  private readonly callbacks = new Set<Listener>();
  private readonly dirs = new Map<string, { watcher: FSWatcher; names: Set<string>; cwd?: string }>();

  watch(cb: Listener) {
    this.callbacks.add(cb);
    return () => {
      this.callbacks.delete(cb);
      if (this.callbacks.size) return;
      for (const { watcher } of this.dirs.values()) watcher.close();
      this.dirs.clear();
    };
  }

  notify(change: Parameters<Listener>[0]) {
    for (const cb of this.callbacks) cb(change);
  }

  track(file: string, cwd?: string) {
    if (!this.callbacks.size) return;
    const dir = path.dirname(file);
    const name = path.basename(file);
    const current = this.dirs.get(dir);
    if (current) {
      current.names.add(name);
      if (current.cwd !== cwd) current.cwd = undefined;
      return;
    }
    // 查询过的冷会话不会永久占用文件句柄。每次 resolve 都重新读盘，监听仅用来提前通知。
    if (this.dirs.size >= 512) {
      const first = this.dirs.keys().next().value!;
      this.dirs.get(first)?.watcher.close();
      this.dirs.delete(first);
    }
    try {
      const watcher = watch(dir, { persistent: false }, (_, filename) => {
        const entry = this.dirs.get(dir);
        if (entry && (!filename || entry.names.has('*') || entry.names.has(filename))) {
          this.notify({ cwd: entry.cwd });
        }
      });
      watcher.on('error', () => {
        watcher.close();
        if (this.dirs.get(dir)?.watcher === watcher) this.dirs.delete(dir);
      });
      this.dirs.set(dir, { watcher, names: new Set([name]), cwd });
    } catch {
      // 目录尚未创建时只监听上一层的创建事件。
      if (path.dirname(dir) !== dir) this.track(dir, cwd);
    }
  }
}
