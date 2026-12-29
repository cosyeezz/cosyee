// 纪要目录的打包与校验：分支、交接复制整个目录，跨机器时文件内容随包传输。
import fs from 'node:fs';
import path from 'node:path';

export interface NoteFile {
  /** 相对纪要目录的路径，用 / 分隔 */
  path: string;
  /** 文件内容，base64 */
  data: string;
}

/** 目录里的全部普通文件，链接跳过；读不了就抛出，不产出残缺的包 */
export function collectFiles(dir: string, evidence: { read(name: string): Buffer | undefined | null; check(text: string): void }): NoteFile[] {
  const out: NoteFile[] = [];
  const walk = (rel: string) => {
    for (const entry of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
      const child = rel ? `${rel}/${entry.name}` : entry.name;
      // 在读取内容之前隔离未发布版本，不能先装包再过滤。
      const verified = evidence.read(child);
      if (verified === null) continue;
      if (entry.isDirectory()) walk(child);
      // 其他程序写到一半的临时文件不带走
      else if (entry.isFile() && !entry.name.endsWith('.tmp')) {
        out.push({ path: child, data: (verified ?? fs.readFileSync(path.join(dir, child))).toString('base64') });
      }
    }
  };
  walk('');
  const core = out.find((f) => f.path === 'notes.md');
  if (core) evidence.check(Buffer.from(core.data, 'base64').toString());
  return out;
}

/** 收到的包来自另一台机器，逐个核对路径，不允许写到纪要目录外 */
export function checkBundle(files: readonly NoteFile[]): { segments: string[]; data: Buffer }[] {
  const seen = new Set<string>();
  return files.map((file) => {
    const segments = typeof file?.path === 'string' ? file.path.split('/') : [];
    // 反斜杠、冒号（盘符和附加数据流）、控制字符，以及 Windows 会吞掉的结尾点和空格
    const bad = segments.length === 0
      || segments.some((s) => !s || /[\\:*?"<>|\u0000-\u001f]/.test(s) || /[. ]$/.test(s));
    const key = segments.join('/').toLowerCase();
    if (bad || seen.has(key) || typeof file.data !== 'string') throw new Error('纪要文件包里有不合法的路径');
    seen.add(key);
    return { segments, data: Buffer.from(file.data, 'base64') };
  });
}
