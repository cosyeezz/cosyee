import { StringDecoder } from 'node:string_decoder';

/** 把字节流切成行：处理半行、\r\n、多字节字符被切断。 */
export class LineSplitter {
  private buf = '';
  private decoder = new StringDecoder('utf8');

  /** 喂入一块数据，返回其中完整的行（不含换行符，已去掉行尾 \r，跳过空行）。 */
  push(chunk: Buffer | string): string[] {
    this.buf += typeof chunk === 'string' ? chunk : this.decoder.write(chunk);
    const out: string[] = [];
    let i: number;
    while ((i = this.buf.indexOf('\n')) >= 0) {
      let line = this.buf.slice(0, i);
      this.buf = this.buf.slice(i + 1);
      if (line.endsWith('\r')) line = line.slice(0, -1);
      if (line.length > 0) out.push(line);
    }
    return out;
  }

  /** 流结束时取出最后没有换行结尾的残留。 */
  flush(): string[] {
    const rest = (this.buf + this.decoder.end()).replace(/\r$/, '');
    this.buf = '';
    return rest.length > 0 ? [rest] : [];
  }
}

/** 把一段文本按行切开；dropFirst / dropLast 用于丢弃读取窗口边缘被截断的不完整行。 */
export function splitLines(text: string, opts: { dropFirst?: boolean; dropLast?: boolean } = {}): string[] {
  const lines = text.split('\n');
  if (opts.dropFirst) lines.shift();
  if (opts.dropLast) lines.pop();
  return lines.map((l) => (l.endsWith('\r') ? l.slice(0, -1) : l)).filter((l) => l.length > 0);
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Json = Record<string, any>;

export function parseLine(line: string): Json | null {
  try {
    const v = JSON.parse(line);
    return v && typeof v === 'object' ? (v as Json) : null;
  } catch {
    return null;
  }
}
