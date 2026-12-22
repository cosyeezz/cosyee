// 大结果截短的入口：存全文、给截短版、按编号回查、清理和统计。
import path from 'node:path';
import type { CosyeeToolCall, CosyeeToolResult, EngineToolOutput } from '../engine/contract.js';
import type { Scheduler } from '../scheduler/index.js';
import { cut } from './cut.js';
import { toolKind } from './kind.js';
import { recall, SEARCH_TOOL } from './recall.js';
import { tokensOf } from './rows.js';
import { SettingsFile, type SettingsPatch, type ToolResultSettings } from './settings.js';
import { Stats, type ToolResultStats } from './stats.js';
import { TextStore, type ParentOf } from './store.js';

export { SEARCH_TOOL, SEARCH_TOOL_SPEC } from './recall.js';
export { parsePatch, THRESHOLD_MAX, THRESHOLD_MIN, type SettingsPatch, type ToolResultSettings } from './settings.js';
export type { StatsGroup, ToolResultStats } from './stats.js';

const DAY = 86_400_000;
const LIMIT_MS = 2_000;
const SWEEP_MS = 6 * 3_600_000;

export interface ShortenedResult {
  content: CosyeeToolResult['content'];
  /** 不带头尾的提示，给只能追加提示、不能改写原结果的调用点 */
  notice: string;
}

export interface ToolResultsOptions {
  /** 全文、近期统计和设置所在的数据目录 */
  dataHome: string;
  /** 会话所用的引擎和模型，只用于统计 */
  describe(sessionId: string): { engine: string; model?: string } | undefined;
  /** 委派会话的上级；顶层会话返回 undefined */
  parentOf: ParentOf;
  scheduler?: Pick<Scheduler, 'upsertKeyed' | 'disposeOwner'>;
  /** 截短的总时限，超过就用原结果 */
  limitMs?: number;
}

let nextKey = 0;

export class ToolResults {
  private readonly file: SettingsFile;
  private readonly store: TextStore;
  private readonly records: Stats;
  private readonly owner = `tool-results:${++nextKey}`;
  private readonly closing = new AbortController();
  private warned = false;

  constructor(private readonly o: ToolResultsOptions) {
    const root = path.join(o.dataHome, 'tool-results');
    this.file = new SettingsFile(path.join(o.dataHome, 'tool-results.json'));
    this.store = new TextStore(root);
    this.records = new Stats(path.join(root, 'index.db'), path.join(o.dataHome, 'observability', 'tool-results.db'));
    const job = { owner: this.owner, group: 'infra', lane: 'disk', cost: 'medium', run: () => this.sweep() } as const;
    o.scheduler?.upsertKeyed({ ...job, id: 'tool-results.startup-sweep', title: '启动后清理过期的工具结果全文', schedule: { kind: 'delay', delayMs: 30_000 } }, this.owner);
    o.scheduler?.upsertKeyed({ ...job, id: 'tool-results.sweep', title: '定期清理过期的工具结果全文', schedule: { kind: 'interval', everyMs: SWEEP_MS } }, this.owner);
  }

  /** 调用方取消或停服都算取消 */
  private signal(own?: AbortSignal): AbortSignal {
    return own ? AbortSignal.any([own, this.closing.signal]) : this.closing.signal;
  }

  /** 返回 null 表示用原结果；不抛出 */
  readonly toolResult = async (input: EngineToolOutput, o: { signal?: AbortSignal } = {}): Promise<ShortenedResult | null> => {
    const signal = this.signal(o.signal);
    const state = { dropped: false };
    let timer: ReturnType<typeof setTimeout> | undefined, abort: (() => void) | undefined;
    try {
      if (signal.aborted) return null;
      const stop = new Promise<null>(resolve => {
        abort = () => { state.dropped = true; resolve(null); };
        timer = setTimeout(abort, this.o.limitMs ?? LIMIT_MS);
        signal.addEventListener('abort', abort, { once: true });
      });
      return await Promise.race([this.shorten(input, state), stop]);
    } catch (error) {
      // 只报错误码，报错原文里可能带路径
      if (!this.warned) console.warn('[tool-results] 截短没有完成，已改用原结果：', (error as NodeJS.ErrnoException)?.code ?? (error as Error)?.name);
      this.warned = true;
      return null;
    } finally {
      clearTimeout(timer);
      if (abort) signal.removeEventListener('abort', abort);
    }
  };

  private async shorten(input: EngineToolOutput, state: { dropped: boolean }): Promise<ShortenedResult | null> {
    const s = this.file.get();
    if (!s.enabled || input.storedPath) return null;
    const kind = toolKind(input.toolName);
    if (!kind) return null;
    const text = input.content.flatMap(part => part.type === 'text' ? [part.text] : []).join('\n');
    // 每个字符最多算 1.25 个 Token，短的不用细算
    if (text.length * 1.25 <= s.thresholdTokens) return null;
    const tokens = tokensOf(text);
    if (tokens <= s.thresholdTokens) return null;

    const { sessionId } = input;
    const { id } = await this.store.save(sessionId, text);
    let kept = false;
    try {
      const short = state.dropped ? null : await cut(text, {
        id, kind, tokens, settings: s, searchTool: SEARCH_TOOL, exitCode: input.exitCode,
        subagent: !!input.subagent || !!this.o.parentOf(sessionId),
      });
      if (!short || state.dropped) return null;
      const { engine, model } = this.o.describe(sessionId) ?? { engine: 'unknown' };
      this.records.saved({ id, sessionId, engine, model, kind, chars: text.length, tokens, shownChars: short.text.length, shown: short.tokens });
      kept = true;
      return { content: [{ type: 'text', text: short.text }, ...input.content.filter(part => part.type !== 'text')], notice: short.notice };
    } finally {
      if (!kept) this.store.remove(sessionId, id);
    }
  }

  /** 回查工具 tool_result_search 的处理器 */
  readonly recall = (call: CosyeeToolCall, o: { signal?: AbortSignal } = {}): Promise<CosyeeToolResult> =>
    recall({ settings: () => this.file.get(), store: this.store, stats: this.records, parentOf: this.o.parentOf }, call, this.signal(o.signal));

  /** 永久删除会话时调用；移进回收站时不要调用 */
  deleteSession(sessionId: string): void {
    const ids = this.store.ids(sessionId);
    this.store.removeSession(sessionId);
    this.records.retire({ ids });
    this.records.retire({ session: sessionId });
  }

  async sweep(now = Date.now()): Promise<void> {
    const before = now - this.file.get().retentionDays * DAY;
    await this.store.removeOlder(before);
    // 全文被占用没删掉的，记录留到下次一起清理
    this.records.retire({ ids: this.records.older(before).flatMap(r => this.store.gone(r.sessionId, r.id) ? [r.id] : []) });
    this.records.expire(now);
  }

  settings(): ToolResultSettings { return this.file.get(); }
  setSettings(patch: SettingsPatch): ToolResultSettings { return this.file.update(patch); }
  stats(days = 30): ToolResultStats { return this.records.read(days); }

  /** 停掉在途的回查线程，等待中的调用按已取消返回 */
  close(): void {
    this.closing.abort();
    this.o.scheduler?.disposeOwner(this.owner);
    this.records.close();
  }
}
