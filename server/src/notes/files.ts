// 纪要用到的文件小工具：原子写、目录判断。
import fs from 'node:fs';
import path from 'node:path';

// 固定路径只保证单文件替换；外部可绕过服务直接读编号，不能证明与正文成组可见。
export const ATOMIC_DETAIL_PUBLICATION = false;

const SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));
let tmpSeq = 0;

/** 同进程内不重复的临时名后缀 */
export function tmpSuffix(): string {
  return `${process.pid}.${Date.now()}.${++tmpSeq}.tmp`;
}

/** 改名；Windows 上目标被短暂占用时重试几次 */
export function renameWithRetry(from: string, to: string): void {
  for (let i = 0; ; i++) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (e) {
      if (i >= 5) throw e;
      Atomics.wait(SLEEP_BUF, 0, 0, 10 * (i + 1));
    }
  }
}

export function writeFileSynced(file: string, content: string | Uint8Array): void {
  const fd = fs.openSync(file, 'w');
  try {
    fs.writeFileSync(fd, content);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/** 先写同目录临时文件再改名，读者看不到写了一半的内容 */
export function writeTextAtomicSync(file: string, content: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${tmpSuffix()}`;
  try {
    writeFileSynced(tmp, content);
    renameWithRetry(tmp, file);
  } catch (e) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch { /* 临时文件清不掉不影响报错 */ }
    throw e;
  }
}

export function lstatOrNull(p: string): fs.Stats | null {
  try {
    return fs.lstatSync(p);
  } catch {
    return null;
  }
}

/** 是目录且不是链接 */
export function isRealDir(p: string): boolean {
  return lstatOrNull(p)?.isDirectory() ?? false;
}

/** 是普通文件且不是链接 */
export function isRealFile(p: string): boolean {
  return lstatOrNull(p)?.isFile() ?? false;
}

/** 文件不存在返回 null，其余错误照常抛出 */
export function readTextOrNull(file: string): string | null {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw e;
  }
}
