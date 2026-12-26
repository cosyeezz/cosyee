// DeepSeek Harness（dsh --profile acp）委派后端逐次请求用量适配器。
//
// 口径（实测）：
// - ACP 只给 usage_update { used, size }：每次模型请求结束发一条，紧跟在同一条助手消息（带 messageId 的
//   agent_thought_chunk / agent_message_chunk）之后；used 是「当前上下文占用」的估算，不拆未缓存 / 缓存 / 输出。
//   prompt 的返回只有 { stopReason }，没有整轮合计。
// - 精确用量在 dsh 自己的会话日志：$DSH_HOME/sessions/<cwd 编码>/<sessionId>/session.v4.jsonl.zstd
//   （多帧 zstd，每次落盘追加一帧），其中 assistant/message 事件带
//   usage { inputTokens(未缓存), outputTokens(含推理), cacheReadTokens, cacheWriteTokens?, reasoningTokens?, totalTokens }。
// - 拆分策略：
//   1. 流式期间：usage_update 到达时，若有刚看到且尚未出点的 messageId，以 input = used 出估算点
//      `dsh:<messageId>`（estimated）；只调用工具、没有思考 / 正文（缺 messageId）的请求也出估算点
//      `dsh:<sid>:live:<turnId>:<seq>`（estimated），避免执行中整段沉默；
//   2. tool_call 挂到最近一个点上；
//   3. prompt 返回后 settle() 读会话日志，取最后一轮的 assistant/message：已有 `dsh:<messageId>` 的按同 id 覆盖，
//      其余按请求顺序写回对应的 `dsh:<sid>:live:...` id，多出来的再补 `dsh:<messageId>`，保证不双计。
//      日志落盘有延迟：等到最后一轮的 turn/end 出现为止（最多约 1.5 秒），读不到就保留估算值。
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { type CachePoint, resolveContextWindow } from '@cosyee/shared';
import type { UsageAdapter } from './index.js';

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const posNum = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);

const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
const LOG_NAMES = ['session.v4.jsonl.zstd', 'session.v4.jsonl'];
const LOG_MAX_BYTES = 64 * 1024 * 1024;

type ZstdFn = (buf: Buffer) => Buffer;
const zstdDecompress: ZstdFn | null = (() => {
  const fn = (zlib as unknown as { zstdDecompressSync?: ZstdFn }).zstdDecompressSync;
  return typeof fn === 'function' ? fn.bind(zlib) : null;
})();

/** 多帧 zstd → 文本；坏帧（正在写的最后一帧）跳过。node 不支持 zstd 时返回 null */
export function decodeZstdFrames(buf: Buffer): string | null {
  if (!zstdDecompress) return null;
  let out = '';
  let i = buf.indexOf(ZSTD_MAGIC);
  while (i >= 0) {
    const j = buf.indexOf(ZSTD_MAGIC, i + 4);
    try {
      out += zstdDecompress(buf.subarray(i, j < 0 ? buf.length : j)).toString('utf8');
    } catch { /* 帧内恰好出现魔数或帧未写完：跳过 */ }
    i = j;
  }
  return out;
}

/** 在 $DSH_HOME/sessions/<任意 cwd 编码>/<sessionId>/ 下找会话日志 */
export function findDshSessionLog(home: string, sessionId: string): string | null {
  if (!/^[\w-]{8,80}$/.test(sessionId)) return null;
  const root = path.join(home, 'sessions');
  let dirs: string[];
  try {
    dirs = fs.readdirSync(root);
  } catch {
    return null;
  }
  for (const d of dirs) {
    for (const name of LOG_NAMES) {
      const p = path.join(root, d, sessionId, name);
      try {
        const st = fs.statSync(p);
        if (st.isFile() && st.size <= LOG_MAX_BYTES) return p;
      } catch { /* 下一个 */ }
    }
  }
  return null;
}

/** 读并解码会话日志；读不到 / 不能解码返回 null */
export async function readDshSessionLog(home: string, sessionId: string): Promise<string | null> {
  const p = findDshSessionLog(home, sessionId);
  if (!p) return null;
  try {
    const buf = await fs.promises.readFile(p);
    return p.endsWith('.zstd') ? decodeZstdFrames(buf) : buf.toString('utf8');
  } catch {
    return null;
  }
}

export interface DshLoggedRequest {
  messageId: string;
  turn: number;
  input: number;
  read: number;
  create: number;
  output: number;
  reasoning: number;
  model: string | null;
  tools: string[];
}

/** 解析日志文本：返回最后一轮的每次模型请求，以及最后一轮是否已结束 */
export function parseDshTurnUsage(text: string): { turn: number | null; ended: boolean; requests: DshLoggedRequest[] } {
  let turn: number | null = null;
  let ended = false;
  let requests: DshLoggedRequest[] = [];
  for (const line of text.split('\n')) {
    if (!line || line[0] !== '{') continue;
    let ev: unknown;
    try {
      ev = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isObj(ev) || !isObj(ev.data)) continue;
    const data = ev.data;
    if (ev.type === 'turn/start' && typeof data.turn === 'number') {
      turn = data.turn;
      ended = false;
      requests = [];
    } else if (ev.type === 'turn/end' && data.turn === turn) {
      ended = true;
    } else if (ev.type === 'assistant/message' && data.turn === turn && isObj(data.message) && isObj(data.usage)) {
      const msg = data.message;
      const id = typeof msg.id === 'string' && msg.id ? msg.id : null;
      if (!id) continue;
      const u = data.usage;
      const source = isObj(msg.source) ? msg.source : {};
      const tools: string[] = [];
      if (Array.isArray(msg.content)) {
        for (const b of msg.content) {
          if (isObj(b) && b.type === 'tool-call' && typeof b.id === 'string' && b.id) tools.push(b.id);
        }
      }
      const req: DshLoggedRequest = {
        messageId: id,
        turn: data.turn as number,
        input: posNum(u.inputTokens),
        read: posNum(u.cacheReadTokens),
        create: posNum(u.cacheWriteTokens),
        output: posNum(u.outputTokens),
        reasoning: posNum(u.reasoningTokens),
        model: typeof source.model === 'string' && source.model ? source.model : null,
        tools,
      };
      const at = requests.findIndex((r) => r.messageId === id);
      if (at >= 0) requests[at] = req;
      else requests.push(req);
    }
  }
  return { turn, ended, requests };
}

export interface DshUsageAdapterOptions {
  sessionId: string;
  /** 账号的 DSH_HOME；null = 不读日志，只出估算点 */
  home: string | null;
  model?: string | null;
  /** 测试用：固定本轮 id（用于生成无 messageId 时的稳定 live 点 id） */
  turnId?: string;
  /** 测试用：替换读日志 */
  readLog?: () => Promise<string | null>;
  /** 测试用：替换等待 */
  sleep?: (ms: number) => Promise<void>;
  /** settle 等日志落盘的总时长 */
  settleMs?: number;
}

export type DshUsageInput =
  | { sessionUpdate: 'usage_update'; used?: number; size?: number }
  | { sessionUpdate: 'agent_message_chunk' | 'agent_thought_chunk'; messageId?: string }
  | { sessionUpdate: 'tool_call'; toolCallId?: string };

const SETTLE_STEP_MS = 150;
let turnSeq = 0;

export class DshUsageAdapter implements UsageAdapter {
  private readonly sessionId: string;
  private readonly turnId: string;
  private readonly readLog: () => Promise<string | null>;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly settleMs: number;
  private model: string | null;
  private ctxWindow: number | null = null;
  /** 最近一个带 messageId 的 chunk 的 id */
  private lastMsgId: string | null = null;
  private liveSeq = 0;
  /** 本轮缺 messageId 时产出的匿名估算点 id（按顺序，供 settle() 写回精确值） */
  private readonly liveIds: string[] = [];
  private readonly points = new Map<string, CachePoint>();
  /** 最近出点的 id（tool_call 挂这里） */
  private lastPointId: string | null = null;
  private readonly seenTools = new Set<string>();
  private readonly reasoningById = new Map<string, number>();

  constructor(opts: DshUsageAdapterOptions) {
    this.sessionId = opts.sessionId;
    this.turnId = opts.turnId ?? `${Date.now().toString(36)}-${(++turnSeq).toString(36)}`;
    this.model = opts.model ? bareModel(opts.model) : null;
    const home = opts.home;
    this.readLog = opts.readLog ?? (home ? () => readDshSessionLog(home, this.sessionId) : async () => null);
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.settleMs = opts.settleMs ?? 1500;
  }

  setModel(model: string | null | undefined): void {
    if (model) this.model = bareModel(model);
  }

  window(): number | null {
    return resolveContextWindow({ measured: this.ctxWindow, model: this.model }).tokens;
  }

  reasoningOf(id: string): number {
    return this.reasoningById.get(id) ?? 0;
  }

  wants(sessionUpdate: string): boolean {
    return sessionUpdate === 'agent_message_chunk' || sessionUpdate === 'agent_thought_chunk';
  }

  push(raw: unknown): CachePoint[] {
    if (!isObj(raw)) return [];
    const t = raw.sessionUpdate;
    if (t === 'agent_message_chunk' || t === 'agent_thought_chunk') {
      if (typeof raw.messageId === 'string' && raw.messageId) this.lastMsgId = raw.messageId;
      return [];
    }
    if (t === 'usage_update') {
      const size = posNum(raw.size);
      if (size > 0) this.ctxWindow = size;
      const used = posNum(raw.used);
      if (used <= 0) return [];
      const mid = this.lastMsgId;
      let id: string;
      if (mid) {
        id = `dsh:${mid}`;
        if (this.points.has(id)) return [];
      } else {
        id = `dsh:${this.sessionId}:live:${this.turnId}:${++this.liveSeq}`;
        this.liveIds.push(id);
      }
      const point: CachePoint = {
        id,
        turn: 0,
        input: used,
        create: 0,
        read: 0,
        rate: 0,
        output: 0,
        estimated: true,
        at: Date.now(),
        ...(this.model ? { model: this.model } : {}),
      };
      this.points.set(id, point);
      this.lastPointId = id;
      return [point];
    }
    if (t === 'tool_call') {
      const cid = typeof raw.toolCallId === 'string' ? raw.toolCallId : '';
      if (!cid || this.seenTools.has(cid)) return [];
      this.seenTools.add(cid);
      // 上一条有 messageId 的请求已经出过点，进入工具执行后清空 lastMsgId，避免下一次纯工具请求的 usage_update 误判成重复
      if (this.lastMsgId && this.points.has(`dsh:${this.lastMsgId}`)) {
        this.lastMsgId = null;
      }
      const last = this.lastPointId ? this.points.get(this.lastPointId) : undefined;
      if (!last) return [];
      const next: CachePoint = { ...last, tools: [...(last.tools ?? []), cid] };
      this.points.set(next.id, next);
      return [next];
    }
    return [];
  }

  /** prompt 返回后读会话日志，出最后一轮的精确点 */
  async settle(): Promise<CachePoint[]> {
    let parsed: ReturnType<typeof parseDshTurnUsage> | null = null;
    const deadline = Math.max(1, Math.ceil(this.settleMs / SETTLE_STEP_MS));
    for (let i = 0; i <= deadline; i++) {
      const text = await this.readLog();
      if (text) {
        parsed = parseDshTurnUsage(text);
        if (parsed.ended) break;
      }
      if (i < deadline) await this.sleep(SETTLE_STEP_MS);
    }
    if (!parsed || !parsed.requests.length) return [];
    // 已按 messageId 出过点的请求仍写回 dsh:<messageId>；其余按请求顺序写回缺 messageId 时产出的 live id，多出来的再补 dsh:<messageId>
    const namedIds = new Set<string>();
    for (const r of parsed.requests) {
      if (this.points.has(`dsh:${r.messageId}`)) namedIds.add(r.messageId);
    }
    let liveIdx = 0;
    const out: CachePoint[] = [];
    for (const r of parsed.requests) {
      const context = r.input + r.read + r.create;
      if (context + r.output <= 0) continue;
      const id = namedIds.has(r.messageId)
        ? `dsh:${r.messageId}`
        : liveIdx < this.liveIds.length
          ? this.liveIds[liveIdx++]!
          : `dsh:${r.messageId}`;
      const model = r.model ? bareModel(r.model) : this.model;
      if (model) this.model = model;
      if (r.reasoning > 0) this.reasoningById.set(id, r.reasoning);
      const prev = this.points.get(id);
      const now = Date.now();
      const point: CachePoint = {
        id,
        turn: 0,
        input: r.input,
        create: r.create,
        read: r.read,
        rate: context > 0 ? (r.read / context) * 100 : 0,
        output: r.output,
        at: Math.max(prev?.at ?? 0, now),
        ...(r.tools.length ? { tools: r.tools } : {}),
        ...(model ? { model } : {}),
      };
      this.points.set(id, point);
      out.push(point);
    }
    return out;
  }
}

/** '["deepseek-official","deepseek-v4-flash"]' / 'deepseek-official/deepseek-v4-flash' → 'deepseek-v4-flash' */
export function bareModel(raw: string): string {
  const v = raw.trim();
  if (v.startsWith('[')) {
    try {
      const arr = JSON.parse(v) as unknown;
      if (Array.isArray(arr) && typeof arr[arr.length - 1] === 'string') return arr[arr.length - 1] as string;
    } catch { /* 原样 */ }
  }
  const slash = v.lastIndexOf('/');
  return slash >= 0 ? v.slice(slash + 1) : v;
}
