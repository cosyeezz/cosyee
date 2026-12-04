// hello CLI 查询事件的存储：<dataHome>/evolve/hello-events.jsonl，一行一条，保留 HELLO_EVENT_KEEP_DAYS 天（启动时与每小时清理）
import fs from 'node:fs';
import path from 'node:path';
import type { HelloEvent, HelloEventCmd, HelloEventInput } from '@cosyee/shared';

export const HELLO_EVENT_KEEP_DAYS = 60;
const DAY = 86_400_000;
const CMDS: readonly HelloEventCmd[] = ['root', 'open', 'read', 'section', 'miss'];
const MAX_LIST = 50;
const MAX_STR = 300;

/** 校验并规整 POST /api/evolve/hello-event 的请求体；不合法返回错误文本 */
export function normalizeHelloEvent(body: unknown): HelloEventInput | string {
  if (!body || typeof body !== 'object') return '请求体必须是对象';
  const b = body as Record<string, unknown>;
  if (typeof b.wsKey !== 'string' || !b.wsKey.trim()) return 'wsKey 必填';
  if (typeof b.cmd !== 'string' || !CMDS.includes(b.cmd as HelloEventCmd)) return `cmd 只能是 ${CMDS.join(' / ')}`;
  const strList = (v: unknown): string[] =>
    Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && !!x).slice(0, MAX_LIST).map((x) => x.slice(0, MAX_STR)) : [];
  return {
    wsKey: b.wsKey.trim().slice(0, MAX_STR),
    cmd: b.cmd as HelloEventCmd,
    ...(typeof b.sessionId === 'string' && b.sessionId ? { sessionId: b.sessionId.slice(0, 100) } : {}),
    ...(typeof b.args === 'string' && b.args ? { args: b.args.slice(0, MAX_STR) } : {}),
    leaves: strList(b.leaves),
    paths: strList(b.paths),
    hit: b.hit === true,
  };
}

export class HelloEventStore {
  private readonly file: string;

  constructor(
    dir: string,
    private readonly now: () => number = Date.now,
  ) {
    this.file = path.join(dir, 'hello-events.jsonl');
  }

  append(input: HelloEventInput): HelloEvent {
    const evt: HelloEvent = { ...input, at: this.now() };
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      fs.appendFileSync(this.file, `${JSON.stringify(evt)}\n`);
    } catch {
      /* 写不进就丢，不影响 CLI */
    }
    return evt;
  }

  /** at >= since 的事件，按时间升序 */
  since(since: number): HelloEvent[] {
    let raw: string;
    try {
      raw = fs.readFileSync(this.file, 'utf8');
    } catch {
      return [];
    }
    const out: HelloEvent[] = [];
    for (const line of raw.split('\n')) {
      if (!line) continue;
      try {
        const e = JSON.parse(line) as HelloEvent;
        if (typeof e.at === 'number' && e.at >= since && typeof e.wsKey === 'string') out.push(e);
      } catch {
        /* 跳过坏行 */
      }
    }
    return out.sort((a, b) => a.at - b.at);
  }

  /** 删掉超过保留期的事件；返回删掉的条数 */
  prune(keepDays: number = HELLO_EVENT_KEEP_DAYS): number {
    let raw: string;
    try {
      raw = fs.readFileSync(this.file, 'utf8');
    } catch {
      return 0;
    }
    const cutoff = this.now() - keepDays * DAY;
    const lines = raw.split('\n').filter(Boolean);
    const keep = lines.filter((line) => {
      try {
        const at = (JSON.parse(line) as HelloEvent).at;
        return typeof at === 'number' && at >= cutoff;
      } catch {
        return false;
      }
    });
    if (keep.length === lines.length) return 0;
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, keep.length ? `${keep.join('\n')}\n` : '');
    fs.renameSync(tmp, this.file);
    return lines.length - keep.length;
  }
}
