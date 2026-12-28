import { randomUUID } from 'node:crypto';
import type { Json } from '../../transcript.js';
import type { EditDiff, EngineEvent, EngineSource } from './events.js';
import { ccTool, nativeToolName } from './toolNames.js';

type Start = Extract<EngineEvent, { type: 'toolStart' }>;
type End = Extract<EngineEvent, { type: 'toolEnd' }>;
interface Options {
  source: EngineSource;
  sessionId: string;
  cwd: string;
  model: string;
  tools?: string[];
  skills?: string[];
}

function lines(text: string) {
  return text ? text.replace(/\r?\n$/, '').split(/\r?\n/) : [];
}

// ACP 可能给整份文件，去掉未变的首尾。pi 只给替换片段，行号相对片段。
function hunk({ oldText, newText }: EditDiff) {
  const before = lines(oldText ?? '');
  const after = lines(newText);
  let i = 0;
  while (i < before.length && before[i] === after[i]) i++;
  while (before.length > i && after.length > i && before.at(-1) === after.at(-1)) {
    before.pop();
    after.pop();
  }
  return {
    oldStart: i + 1, oldLines: before.length - i, newStart: i + 1, newLines: after.length - i,
    lines: [...before.slice(i).map(s => '-' + s), ...after.slice(i).map(s => '+' + s)],
  };
}

function toolResult(tool: Json | undefined, end: End) {
  if (end.isError || !tool || !['Edit', 'MultiEdit'].includes(tool.name)) return end.output;
  const input = tool.input;
  const edits: Json[] = Array.isArray(input.edits) ? input.edits : [input];
  const diffs: EditDiff[] = end.diff ? [end.diff].flat() : edits.map(e => ({
    path: input.file_path, oldText: typeof e?.old_string === 'string' ? e.old_string : '', newText: typeof e?.new_string === 'string' ? e.new_string : '',
  }));
  return {
    filePath: diffs[0]?.path ?? input.file_path,
    oldString: input.old_string ?? diffs[0]?.oldText ?? '',
    newString: input.new_string ?? diffs[0]?.newText ?? '',
    originalFile: end.diff ? diffs[0]?.oldText : undefined,
    replaceAll: input.replace_all ?? false, userModified: false,
    structuredPatch: diffs.map(hunk),
  };
}

function totals() {
  return { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: 0, contextWindow: 0 };
}

/** 每个会话一个实例。将 push 的返回值依次广播并交给 TranscriptStore.append。 */
export class CcShaper {
  private readonly children = new Map<string, CcShaper>();
  private readonly tools = new Map<string, Json>();
  private model: string;
  private id = '';
  private index = 0;
  private block?: Json;
  private start?: Start;
  private partial = '';
  private usage: Json = {};
  private total = totals();
  private contextUsed = 0;
  private compact?: Json;
  private answer = '';

  constructor(private readonly options: Options, private readonly parent: string | null = null) {
    this.model = options.model;
  }

  push(e: EngineEvent): Json[] {
    const out: Json[] = [];
    const emit = (msg: Json) => out.push({
      uuid: randomUUID(), session_id: this.options.sessionId, parent_tool_use_id: this.parent, ...msg,
    });
    const stream = (event: Json) => emit({ type: 'stream_event', api_message_id: this.id, event });
    const message = (content: Json[]) => ({
      type: 'message', id: this.id, role: 'assistant', model: this.model, content,
      stop_reason: null, stop_sequence: null, usage: this.usage,
    });
    const begin = () => {
      if (this.id) return;
      this.id = 'msg_' + randomUUID();
      this.index = 0;
      stream({ type: 'message_start', message: message([]) });
    };
    const open = (block: Json) => {
      begin();
      this.block = block;
      stream({ type: 'content_block_start', index: this.index, content_block: { ...block } });
    };
    const delta = (delta: Json) => stream({ type: 'content_block_delta', index: this.index, delta });
    const close = () => {
      const block = this.block;
      if (!block) return;
      if (this.start) {
        const { id, name, input, bridge } = this.start;
        let args = input;
        if (this.partial) {
          try {
            const parsed = JSON.parse(this.partial);
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) args = { ...args, ...parsed };
          } catch {
            // 中断时保留已有入参和未闭合的原文。
            args = { ...args, partial_json: this.partial };
          }
        }
        Object.assign(block, ccTool(this.options.source, name, args, bridge), {
          rawTool: nativeToolName(this.options.source, name, bridge),
        });
        this.tools.set(id, block);
        this.start = undefined;
        this.partial = '';
      }
      stream({ type: 'content_block_stop', index: this.index++ });
      emit({ type: 'assistant', message: message([block]) });
      this.block = undefined;
    };
    const finish = () => {
      close();
      if (this.id) stream({ type: 'message_stop' });
      this.id = '';
      this.usage = {};
    };

    switch (e.type) {
      case 'turnStart':
        finish();
        this.model = e.model ?? this.options.model;
        this.total = totals();
        this.answer = '';
        this.children.clear();
        this.tools.clear();
        emit({
          type: 'system', subtype: 'init', cwd: this.options.cwd, model: this.model,
          skills: e.skills ?? this.options.skills ?? [],
          tools: (e.tools ?? this.options.tools ?? []).map(name => nativeToolName(this.options.source, name)),
        });
        break;
      case 'textDelta':
      case 'thinkingDelta': {
        const thinking = e.type === 'thinkingDelta';
        const key = thinking ? 'thinking' : 'text';
        if (this.block?.type !== key) {
          close();
          open({ type: key, [key]: '' });
        }
        this.block![key] += e.text;
        delta({ type: key + '_delta', [key]: e.text });
        if (!thinking) this.answer += e.text;
        else if (!this.parent) emit({
          type: 'system', subtype: 'thinking_tokens',
          estimated_tokens: e.estimatedTokens ?? Math.ceil(this.block!.thinking.length / 4),
        });
        break;
      }
      case 'toolStart':
        // Codex 的搜索完成通知可能只带状态，不能用空参数覆盖已知查询词。
        const search = this.options.source === 'codex' && e.name === 'webSearch';
        if (search && !e.input.query && !e.input.url &&
            (this.start?.id === e.id || this.tools.has(e.id))) break;
        if (this.start?.id === e.id) {
          this.start = e;
          break;
        }
        if (this.tools.has(e.id)) {
          if (!search) break;
          const existing = this.tools.get(e.id)!;
          const updated = {
            ...existing,
            ...ccTool(this.options.source, e.name, e.input, e.bridge),
            rawTool: nativeToolName(this.options.source, e.name, e.bridge),
          };
          this.tools.set(e.id, updated);
          emit({
            type: 'assistant',
            message: {
              type: 'message', id: 'msg_' + randomUUID(), role: 'assistant', model: this.model,
              content: [updated], stop_reason: null, stop_sequence: null, usage: {},
            },
          });
          break;
        }
        close();
        this.start = e;
        open({
          type: 'tool_use',
          id: e.id,
          ...ccTool(this.options.source, e.name, e.input, e.bridge),
          rawTool: nativeToolName(this.options.source, e.name, e.bridge),
        });
        break;
      case 'toolInputDelta':
        if (this.start?.id === e.id) {
          this.partial += e.delta;
          delta({ type: 'input_json_delta', partial_json: e.delta });
        }
        break;
      case 'toolEnd':
        if (!this.start || this.start.id === e.id) finish();
        emit({
          type: 'user', toolUseResult: toolResult(this.tools.get(e.id), e),
          message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: e.id, content: e.output, is_error: e.isError }] },
        });
        this.tools.delete(e.id);
        this.answer = '';
        break;
      case 'usage':
        this.contextUsed = e.contextUsed;
        this.total.contextWindow = e.contextWindow;
        this.total.inputTokens += e.input;
        this.total.outputTokens += e.output;
        this.total.cacheReadInputTokens += e.cacheRead;
        this.total.cacheCreationInputTokens += e.cacheWrite;
        this.total.costUSD += e.costUSD ?? 0;
        this.usage = {
          input_tokens: e.input, output_tokens: e.output, cache_read_input_tokens: e.cacheRead,
          cache_creation_input_tokens: e.cacheWrite,
        };
        begin();
        stream({ type: 'message_delta', delta: {}, usage: this.usage });
        break;
      case 'compactStart':
        finish();
        this.compact = { trigger: e.trigger ?? 'auto', pre_tokens: this.contextUsed };
        emit({ type: 'system', subtype: 'status', status: 'compacting' });
        break;
      case 'compactEnd':
        finish();
        emit({
          type: 'system', subtype: 'compact_boundary',
          compact_metadata: {
            ...(this.compact ?? { trigger: 'auto', pre_tokens: this.contextUsed }),
            ...(e.resumedInTurn && { post_tokens: e.resumedInTurn.after, resumed_in_turn: true }),
          },
        });
        this.compact = undefined;
        if (e.summary !== undefined) emit({
          type: 'user', isCompactSummary: true, isMeta: true, message: { role: 'user', content: e.summary },
        });
        emit({ type: 'system', subtype: 'status', status: null });
        break;
      case 'rateLimit':
        emit({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt: e.resetsAt }, message: e.text });
        break;
      case 'mode':
        emit({ type: 'system', subtype: 'status', status: null, permissionMode: e.mode });
        break;
      case 'subagent': {
        let child = this.children.get(e.parentToolId);
        if (!child) {
          child = new CcShaper(this.options, e.parentToolId);
          this.children.set(e.parentToolId, child);
        }
        return child.push(e.event);
      }
      case 'turnEnd': {
        finish();
        if (this.compact && this.options.source === 'codex') {
          this.compact = undefined;
          emit({ type: 'system', subtype: 'status', status: null });
        }
        const failed = e.error !== undefined || ['error', 'aborted', 'cancelled'].includes(e.stopReason);
        emit({
          type: 'result', subtype: failed ? 'error_during_execution' : 'success', is_error: failed,
          stop_reason: e.stopReason, result: e.error ?? this.answer, errors: failed ? [e.error ?? e.stopReason] : [],
          modelUsage: { [this.model]: { ...this.total } }, total_cost_usd: this.total.costUSD,
        });
        break;
      }
    }
    return out;
  }
}
