import crypto from 'node:crypto';

export interface StartInputSource {
  key: string;
  read(): string;
}

const sha1 = (text: string): string => crypto.createHash('sha1').update(text, 'utf8').digest('hex');

/** 采集一组启动输入的当前内容哈希（key → sha1） */
export function captureInputs(sources: readonly StartInputSource[]): Record<string, string> {
  const snap: Record<string, string> = {};
  for (const s of sources) snap[s.key] = sha1(s.read());
  return snap;
}

/** 对比当前输入与启动快照，返回内容哈希已变化的 key 列表 */
export function changedInputs(sources: readonly StartInputSource[], snap: Readonly<Record<string, string>>): string[] {
  const changed: string[] = [];
  for (const s of sources) {
    if (sha1(s.read()) !== snap[s.key]) changed.push(s.key);
  }
  return changed;
}
