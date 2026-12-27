// 全文按 <root>/<会话>/<编号>.txt 存放。归属只看目录，统计库坏了也能回查。
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isRealDir, isRealFile, tmpSuffix } from '../notes/files.js';
import { isSafeId } from '../engine/shared/pathIds.js';

const RESULT_ID = /^[0-9a-f]{10}$/;
const FILE = /^([0-9a-f]{10})\.txt$/;
const DEPTH = 32;

export type ParentOf = (sessionId: string) => string | undefined;

export function ancestors(sessionId: string, parentOf: ParentOf): string[] {
  const chain: string[] = [];
  for (let id = parentOf(sessionId); id && id !== sessionId && !chain.includes(id) && chain.length < DEPTH; id = parentOf(id)) chain.push(id);
  return chain;
}

export class TextStore {
  constructor(readonly root: string) {}

  async save(sessionId: string, text: string): Promise<{ id: string; file: string }> {
    if (!isSafeId(sessionId)) throw new Error('会话编号不合法');
    const dir = path.join(this.root, sessionId);
    await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
    if (!isRealDir(dir)) throw new Error('会话目录不是普通目录');
    const id = randomBytes(5).toString('hex'), file = path.join(dir, `${id}.txt`), tmp = `${file}.${tmpSuffix()}`;
    try {
      const handle = await fs.promises.open(tmp, 'wx', 0o600);
      try {
        await handle.writeFile(text);
        await handle.sync();
      } finally {
        await handle.close();
      }
      await fs.promises.rename(tmp, file);
    } catch (error) {
      await fs.promises.rm(tmp, { force: true }).catch(() => {});
      throw error;
    }
    return { id, file };
  }

  /** 只找调用者自己和它的下级会话的结果；上级、平级和其他会话一律当作不存在 */
  locate(id: string, caller: string, parentOf: ParentOf): string | null {
    if (!RESULT_ID.test(id) || !isSafeId(caller)) return null;
    const fileIn = (session: string) => {
      if (!isSafeId(session)) return null;
      const file = path.join(this.root, session, `${id}.txt`);
      return isRealDir(path.dirname(file)) && isRealFile(file) ? file : null;
    };
    const own = fileIn(caller);
    if (own) return own;
    for (const session of this.sessions()) {
      const file = ancestors(session, parentOf).includes(caller) ? fileIn(session) : null;
      if (file) return file;
    }
    return null;
  }

  sessions(): string[] {
    try {
      return fs.readdirSync(this.root, { withFileTypes: true }).filter(e => e.isDirectory() && isSafeId(e.name)).map(e => e.name);
    } catch {
      return [];
    }
  }

  /** 某会话的全部编号 */
  ids(sessionId: string): string[] {
    return this.files(sessionId).flatMap(name => FILE.exec(name)?.[1] ?? []);
  }

  /** 确定全文已不在才返回 true；读不到目录等情况按还在处理 */
  gone(sessionId: string, id: string): boolean {
    if (!isSafeId(sessionId) || !RESULT_ID.test(id)) return true;
    try {
      fs.lstatSync(path.join(this.root, sessionId, `${id}.txt`));
      return false;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'ENOENT';
    }
  }

  remove(sessionId: string, id: string): void {
    fs.rmSync(path.join(this.root, sessionId, `${id}.txt`), { force: true });
  }

  /** 永久删除会话时用：只删本模块写的文件，目录空了才删目录 */
  removeSession(sessionId: string): void {
    for (const name of this.files(sessionId)) if (/^[0-9a-f]{10}\.txt(?:\.[\d.]+\.tmp)?$/.test(name)) {
      fs.rmSync(path.join(this.root, sessionId, name), { force: true });
    }
    this.prune(sessionId);
  }

  /** 删除早于 before 的全文和残留临时文件，返回删掉的编号 */
  async removeOlder(before: number): Promise<string[]> {
    const removed: string[] = [];
    for (const session of this.sessions()) {
      for (const name of this.files(session)) {
        const id = FILE.exec(name)?.[1];
        if (!id && !/^[0-9a-f]{10}\.txt\.[\d.]+\.tmp$/.test(name)) continue;
        const file = path.join(this.root, session, name);
        try {
          if ((await fs.promises.lstat(file)).mtimeMs >= before) continue;
          await fs.promises.rm(file, { force: true });
          if (id) removed.push(id);
        } catch { /* 被占用时下次再删 */ }
      }
      this.prune(session);
    }
    return removed;
  }

  private files(sessionId: string): string[] {
    const dir = path.join(this.root, sessionId);
    if (!isSafeId(sessionId) || !isRealDir(dir)) return [];
    try {
      return fs.readdirSync(dir);
    } catch {
      return [];
    }
  }

  private prune(sessionId: string): void {
    try {
      if (isSafeId(sessionId)) fs.rmdirSync(path.join(this.root, sessionId));
    } catch { /* 还有内容或已不存在 */ }
  }
}
