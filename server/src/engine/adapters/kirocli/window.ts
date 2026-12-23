import { randomUUID } from 'node:crypto';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { Json } from '../acp/rpc.js';

/** 按模型记住实测窗口。文件与旧链路共用，其他字段原样保留。 */
export class KiroWindows {
  private constructor(private file: string, private windows: Map<string, number>) {}

  static async open(home: string) {
    const file = path.join(home, 'cosyee-compact.json');
    const windows = Object.entries(load(file)?.windows ?? {});
    return new KiroWindows(file, new Map(windows.filter((e): e is [string, number] => typeof e[1] === 'number' && e[1] > 0)));
  }

  get(model: string) { return this.windows.get(model); }

  learn(model: string, window: number) {
    if (!model || this.windows.get(model) === window) return;
    this.windows.set(model, window);
    try {
      // 重新读一遍再写；读和写之间不让出，才不会盖掉同账号其他会话和旧链路刚写的内容。读不懂的文件不动。
      const saved = load(this.file);
      if (!saved) return;
      const temporary = this.file + '.' + randomUUID() + '.tmp';
      writeFileSync(temporary, JSON.stringify({ sessions: {}, ...saved, windows: { ...saved.windows, [model]: window } }), { mode: 0o600 });
      renameSync(temporary, this.file);
    } catch { /* 存不下就只留在内存 */ }
  }
}

function load(file: string): Json | undefined {
  try {
    const value = JSON.parse(readFileSync(file, 'utf8'));
    return value && typeof value === 'object' && !Array.isArray(value) ? value : undefined;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ENOENT' ? {} : undefined;
  }
}
