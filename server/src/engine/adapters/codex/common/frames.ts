// Codex 与 Agy 共用的纯帧转换：引擎事件 → 会话流，以及原生工具名换算。
import { randomUUID } from 'node:crypto';
import { canonicalCosyeeToolName, normalizeAgyFile } from '@cosyee/shared';
import type { Json } from './rpc.js';

export type EngineSource = 'agy' | 'codex';
export type EditDiff = { type?: 'diff'; path: string; oldText?: string | null; newText: string };

export type EngineEvent =
  | { type: 'turnStart'; model?: string; tools?: string[]; skills?: string[] }
  | { type: 'textDelta'; text: string; itemId?: string }
  | { type: 'thinkingDelta'; text: string; estimatedTokens?: number }
  | { type: 'toolStart'; id: string; name: string; input: Record<string, unknown>; bridge?: boolean }
  | { type: 'toolInputDelta'; id: string; delta: string }
  | { type: 'toolEnd'; id: string; output: string | unknown[]; isError: boolean; diff?: EditDiff | EditDiff[] }
  | { type: 'usage'; input: number; output: number; cacheRead: number; cacheWrite: number; contextUsed?: number; contextWindow: number; costUSD?: number }
  | { type: 'compactStart'; trigger?: 'manual' | 'auto' }
  | { type: 'compactEnd'; summary?: string }
  | { type: 'turnEnd'; stopReason: string; error?: string }
  | { type: 'rateLimit'; resetsAt?: number; text: string }
  | { type: 'mode'; mode: 'plan' | 'auto' }
  | { type: 'subagent'; parentToolId: string; event: EngineEvent };


type Obj = Record<string, unknown>;
const agyNames = new Map(Object.entries({
  view_file: 'Read', read_file: 'Read', replace_file_content: 'Edit', edit_file: 'Edit',
  write_file: 'Write', write_to_file: 'Write', multi_replace_file_content: 'MultiEdit',
  run_command: 'Bash', list_dir: 'LS', search_web: 'WebSearch',
  ask_question: 'AskUserQuestion', exit_plan_mode: 'ExitPlanMode', enter_plan_mode: 'EnterPlanMode',
}));
const native = new Set(['Skill', 'AskUserQuestion', 'ExitPlanMode', 'EnterPlanMode']);

export function bareToolName(name: string) {
  return name.replace(/^(?:mcp__cosyee__|mcp_cosyee_|cosyee__|cosyee[.:/])+/, '');
}

/** 计算引擎真实原生工具名（供 rawTool 字段与独立调用计数使用）；Cosyee 桥工具归一化为标准名 */
export function nativeToolName(source: EngineSource, name: string, bridge = false): string {
  const bare = bareToolName(name);
  if (bridge || bare !== name || native.has(name)) {
    return canonicalCosyeeToolName(name);
  }
  if (source === 'codex') {
    switch (name) {
      case 'commandExecution': return 'exec_command';
      case 'fileChange': return 'apply_patch';
      case 'webSearch': return 'web_search';
      case 'imageView': return 'view_image';
      default: return canonicalCosyeeToolName(name);
    }
  }
  return canonicalCosyeeToolName(name);
}

export function ccTool(source: EngineSource, name: string, input: Obj, bridge = false) {
  const bare = bareToolName(name);
  if (bridge || bare !== name || native.has(name)) {
    return { name: native.has(bare) ? bare : 'mcp__cosyee__' + bare, input };
  }
  if (source === 'codex') {
    switch (name) {
      case 'commandExecution': {
        const { shell, ...rest } = input;
        const toolName = typeof shell === 'string' && shell ? shell : 'Bash';
        return { name: toolName, input: rest };
      }
      case 'fileChange': return { name: 'content' in input ? 'Write' : 'Edit', input };
      case 'webSearch': return { name: 'url' in input ? 'WebFetch' : 'WebSearch', input };
      case 'imageView': return { name: 'view_image', input: { file_path: input.path } };
      default: return { name, input };
    }
  }
  const mapped = agyNames.get(name);
  input = normalizeAgyFile(mapped ?? name, input);
  if (!mapped) return { name, input };
  const keys = new Map(Object.entries({
    AbsolutePath: 'file_path', TargetFile: 'file_path', FilePath: 'file_path',
    path: mapped === 'LS' ? 'path' : 'file_path', DirectoryPath: 'path',
    TargetContent: 'old_string', ReplacementContent: 'new_string', OldString: 'old_string',
    NewString: 'new_string', oldText: 'old_string', newText: 'new_string',
    CodeContent: 'content', Content: 'content', CommandLine: 'command', Cwd: 'cwd',
    Query: 'query', Questions: 'questions', StartLine: 'offset',
  }));
  const args = Object.fromEntries(Object.entries(input).map(([k, v]) => [keys.get(k) ?? k, v]));
  if (typeof input.EndLine === 'number') {
    args.limit = input.EndLine - Number(input.StartLine ?? 1) + 1;
    delete args.EndLine;
  }
  return { name: mapped, input: args };
}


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

/** 只产生兼容帧，转录交给运行时。 */
export class CcShaper {
  private readonly children = new Map<string, CcShaper>();
  private readonly tools = new Map<string, Json>();
  private model: string;
  private id = '';
  private index = 0;
  private block?: Json;
  private assistantId?: string;
  private assistantStart = 0;
  private start?: Start;
  private partial = '';
  private usage: Json = {};
  private total = totals();
  private contextUsed: number | undefined;
  private compact?: Json;
  private answer = '';

  constructor(private readonly options: Options, private readonly parent: string | null = null) {
    this.model = options.model;
  }

  private compactMetadata(trigger: 'manual' | 'auto' = 'auto') {
    const before = this.contextUsed;
    this.contextUsed = undefined;
    return { trigger, ...(before !== undefined && { pre_tokens: before }) };
  }

  push(e: EngineEvent): Json[] {
    const out: Json[] = [];
    const emit = (msg: Json) => out.push({
      uuid: randomUUID(), session_id: this.options.sessionId, parent_tool_use_id: this.parent, ...msg,
    });
    const stream = (event: Json) => emit({ type: 'stream_event', api_message_id: this.id, event,
      ...(this.assistantId && { assistant_id: this.assistantId }) });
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
      emit({ type: 'assistant', message: message([block]),
        ...(this.assistantId && { assistant_id: this.assistantId, assistant_start: this.assistantStart }) });
      this.assistantId = undefined;
      this.assistantStart = 0;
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
        // 不按 item 拆显示块；为投影保留最后一条原生消息在当前块中的起点。
        if (!thinking && e.itemId && this.assistantId !== e.itemId) {
          this.assistantId = e.itemId;
          this.assistantStart = this.block![key].length;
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
        this.contextUsed = typeof e.contextUsed === 'number' && Number.isFinite(e.contextUsed) && e.contextUsed >= 0 ? e.contextUsed : undefined;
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
        this.compact = this.compactMetadata(e.trigger);
        emit({ type: 'system', subtype: 'status', status: 'compacting' });
        break;
      case 'compactEnd':
        finish();
        emit({
          type: 'system', subtype: 'compact_boundary',
          compact_metadata: this.compact ?? this.compactMetadata(),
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
        if (this.compact) {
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


// 仅放行无 shell 展开、无重定向、无程序执行选项的只读命令。
function safeCommand(command: string) {
  return /^(?:pwd|ls|cat|head|tail|wc|grep|git (?:status|diff|log|show|ls-files))(?: +[a-zA-Z0-9_./:-]+)*$/.test(command.trim())
    && !/ (?:--(?:ext-diff|textconv|output|exec|open-files-in-pager)|-O)/.test(command);
}

export function planReason(mode: string | undefined, tool: { name: string; input: Record<string, unknown> }) {
  if (mode === 'plan' && (['Edit', 'MultiEdit', 'Write', 'PowerShell'].includes(tool.name) ||
      (tool.name === 'Bash' && !safeCommand(String(tool.input.command))))) return 'Plan mode is read-only.';
}
