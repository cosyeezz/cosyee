// 上报点事件源：<dataHome>/evolve/hello-events.jsonl（文件名沿用），一行一条，保留 HELLO_EVENT_KEEP_DAYS 天（启动时与每小时清理）。
// 两类行：hello CLI 查询事件（HelloEvent，有 wsKey，算「使用次数」，hello 指标只读这类）和上报点命中事件（PointHitEvent，type=hit，有 point 与 target）。
import fs from 'node:fs';
import path from 'node:path';
import type { HelloEvent, HelloEventCmd, HelloEventInput, PointHitEvent } from '@cosyee/shared';

/** hello 查询事件在事件源里的点 id（使用次数） */
export const HELLO_USE_POINT = 'hello.use';

export const HELLO_EVENT_KEEP_DAYS = 60;
const DAY = 86_400_000;
const CMDS: readonly HelloEventCmd[] = ['root', 'open', 'read', 'section', 'miss', 'check'];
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
    ...(Array.isArray(b.over)
      ? {
          over: (b.over as unknown[])
            .filter((x): x is { rel: string; chars: number } => !!x && typeof (x as { rel?: unknown }).rel === 'string' && typeof (x as { chars?: unknown }).chars === 'number')
            .slice(0, MAX_LIST)
            .map((x) => ({ rel: x.rel.slice(0, MAX_STR), chars: x.chars })),
        }
      : {}),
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
    const evt: HelloEvent = { ...input, at: this.now(), point: HELLO_USE_POINT, target: `hello:${input.wsKey}` };
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      fs.appendFileSync(this.file, `${JSON.stringify(evt)}\n`);
    } catch {
      /* 写不进就丢，不影响 CLI */
    }
    return evt;
  }

  /** 记一次上报点命中（上报被接受时记；系统信号也记） */
  appendHit(hit: Omit<PointHitEvent, 'at' | 'type'>): void {
    const evt: PointHitEvent = { ...hit, at: this.now(), type: 'hit' };
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      fs.appendFileSync(this.file, `${JSON.stringify(evt)}\n`);
    } catch {
      /* 写不进就丢 */
    }
  }

  /** at >= since 的各点命中次数与使用次数（按点 id） */
  countsSince(since: number): Record<string, { hits: number; uses: number }> {
    const out: Record<string, { hits: number; uses: number }> = {};
    let raw: string;
    try {
      raw = fs.readFileSync(this.file, 'utf8');
    } catch {
      return out;
    }
    for (const line of raw.split('\n')) {
      if (!line) continue;
      try {
        const e = JSON.parse(line) as Partial<HelloEvent & PointHitEvent>;
        if (typeof e.at !== 'number' || e.at < since) continue;
        if (e.type === 'hit' && typeof e.point === 'string') (out[e.point] ??= { hits: 0, uses: 0 }).hits++;
        else if (typeof e.wsKey === 'string') (out[e.point ?? HELLO_USE_POINT] ??= { hits: 0, uses: 0 }).uses++;
      } catch {
        /* 跳过坏行 */
      }
    }
    return out;
  }

  /** at >= since 的 hello 查询事件，按时间升序（上报点命中行没有 wsKey，被跳过） */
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
