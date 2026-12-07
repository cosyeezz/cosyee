// Pi RPC（`pi --mode rpc`，JSON 行）事件 → ACP session/update 形状的纯状态机。
// 只翻译界面需要的：文字 / 思考增量、工具开始 / 结束；同时记下最终回答、工具个数、最后一条助手消息的结束原因与错误。
// 工具名换成 Claude 风格（Read / Edit / Write / Bash / Grep / Glob / LS），前端按这些名字画步骤。
import type { Json } from '../transcript.js';

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const nonNegInt = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : null);

/** 工具输出给界面看的最大长度（完整输出模型那边已有） */
const MAX_TOOL_OUTPUT = 8000;

export interface PiAssistantEnd {
  model: string | null;
  provider: string | null;
  responseId: string | null;
  stopReason: string | null;
  errorMessage: string | null;
  usage: Obj | null;
}

export interface PiCompactionEnd {
  reason: string | null;
  aborted: boolean;
  willRetry: boolean;
  errorMessage: string | null;
  tokensBefore: number | null;
  estimatedTokensAfter: number | null;
  usage: Obj | null;
}

/** Pi 工具调用 → 前端认识的工具名 / ACP kind / 入参 */
export function piToolShape(toolName: string, args: unknown): { name: string; kind: string; title: string; rawInput: Json; locations?: { path: string }[] } {
  const a = isObj(args) ? args : {};
  const p = str(a.path);
  const loc = p ? { locations: [{ path: p }] } : {};
  switch (toolName) {
    case 'read':
      return { name: 'Read', kind: 'read', title: p || 'read', rawInput: { file_path: p, ...(a.offset != null ? { offset: a.offset } : {}), ...(a.limit != null ? { limit: a.limit } : {}) } as Json, ...loc };
    case 'write':
      return { name: 'Write', kind: 'edit', title: p || 'write', rawInput: { file_path: p, content: str(a.content) }, ...loc };
    case 'edit': {
      const edits = Array.isArray(a.edits) ? a.edits.filter(isObj) : [];
      if (edits.length <= 1) {
        const e = edits[0] ?? a;
        return { name: 'Edit', kind: 'edit', title: p || 'edit', rawInput: { file_path: p, old_string: str(e.oldText), new_string: str(e.newText) }, ...loc };
      }
      return {
        name: 'MultiEdit',
        kind: 'edit',
        title: p || 'edit',
        rawInput: { file_path: p, edits: edits.map((e) => ({ old_string: str(e.oldText), new_string: str(e.newText) })) } as Json,
        ...loc,
      };
    }
    case 'bash':
    case 'powershell': {
      const command = str(a.command);
      return { name: toolName === 'bash' ? 'Bash' : 'PowerShell', kind: 'execute', title: command || toolName, rawInput: { command, ...(a.timeout != null ? { timeout: a.timeout } : {}) } as Json };
    }
    case 'grep':
      return {
        name: 'Grep',
        kind: 'search',
        title: str(a.pattern) || 'grep',
        rawInput: { pattern: str(a.pattern), ...(p ? { path: p } : {}), ...(a.glob ? { glob: a.glob } : {}), ...(a.ignoreCase ? { '-i': true } : {}) } as Json,
        ...loc,
      };
    case 'find':
      return { name: 'Glob', kind: 'search', title: str(a.pattern) || 'find', rawInput: { pattern: str(a.pattern), ...(p ? { path: p } : {}) }, ...loc };
    case 'ls':
      return { name: 'LS', kind: 'read', title: p || '.', rawInput: { path: p || '.' }, ...loc };
    default:
      return { name: toolName || 'tool', kind: 'other', title: toolName || 'tool', rawInput: a as Json };
  }
}

/** tool_execution_end.result → 给界面的文字 */
export function piToolOutput(result: unknown): string {
  if (typeof result === 'string') return result.slice(0, MAX_TOOL_OUTPUT);
  if (!isObj(result)) return '';
  const content = Array.isArray(result.content) ? result.content : [];
  const text = content
    .filter(isObj)
    .map((c) => (c.type === 'text' ? str(c.text) : c.type === 'image' ? '[图片]' : ''))
    .filter(Boolean)
    .join('\n');
  return text.length > MAX_TOOL_OUTPUT ? `${text.slice(0, MAX_TOOL_OUTPUT)}…` : text;
}

export class PiEventTranslator {
  private allText = '';
  private afterToolText = '';
  /** 当前这条助手消息有没有流过文字增量（没有的话 message_end 时从 content 里补） */
  private msgStreamed = false;
  private readonly open = new Set<string>();
  private readonly finished = new Set<string>();
  /** 最后一条助手消息的结束信息（message_end） */
  lastAssistant: PiAssistantEnd | null = null;
  /** 收到 agent_settled / agent_end */
  settled = false;
  aborted = false;
  /** 最近一次自动重试的原因（限流 / 服务端错误），给最终错误兜底 */
  lastRetryError: string | null = null;
  /** 最近一次上下文压缩结束事件（compaction_end） */
  lastCompaction: PiCompactionEnd | null = null;

  /** 喂一条 Pi 事件，返回要转发的 ACP update（可能为空） */
  push(ev: unknown): Json[] {
    if (!isObj(ev)) return [];
    const out: Json[] = [];
    switch (ev.type) {
      case 'message_update': {
        const e = isObj(ev.assistantMessageEvent) ? ev.assistantMessageEvent : null;
        if (!e) break;
        if (e.type === 'text_delta') {
          const d = str(e.delta);
          if (d) {
            this.msgStreamed = true;
            this.allText += d;
            this.afterToolText += d;
            out.push({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: d } });
          }
        } else if (e.type === 'thinking_delta') {
          const d = str(e.delta);
          if (d) out.push({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: d } });
        }
        break;
      }
      case 'tool_execution_start': {
        const id = str(ev.toolCallId);
        if (!id || this.open.has(id) || this.finished.has(id)) break;
        this.open.add(id);
        this.afterToolText = '';
        const shape = piToolShape(str(ev.toolName), ev.args);
        out.push({ sessionUpdate: 'tool_call', toolCallId: id, status: 'in_progress', ...shape } as Json);
        break;
      }
      case 'tool_execution_end': {
        const id = str(ev.toolCallId);
        if (!id || this.finished.has(id)) break;
        if (!this.open.has(id)) {
          // 没见过开始（不应发生）：补一个开始，保证前端配对
          const shape = piToolShape(str(ev.toolName), ev.args);
          out.push({ sessionUpdate: 'tool_call', toolCallId: id, status: 'in_progress', ...shape } as Json);
        }
        this.open.delete(id);
        this.finished.add(id);
        this.afterToolText = '';
        out.push({ sessionUpdate: 'tool_call_update', toolCallId: id, status: ev.isError === true ? 'failed' : 'completed', rawOutput: piToolOutput(ev.result) });
        break;
      }
      case 'message_start':
        this.msgStreamed = false;
        break;
      case 'message_end': {
        const m = isObj(ev.message) ? ev.message : null;
        if (!m || m.role !== 'assistant') break;
        // 有的提供方不流增量，只在结尾给整段：从 content 里补上文字
        if (!this.msgStreamed && Array.isArray(m.content)) {
          const text = m.content
            .filter(isObj)
            .map((c) => (c.type === 'text' ? str(c.text) : ''))
            .filter(Boolean)
            .join('\n');
          if (text) {
            const sep = this.afterToolText && !/\n\s*$/.test(this.afterToolText) ? '\n\n' : '';
            this.allText += sep + text;
            this.afterToolText += sep + text;
            out.push({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: sep + text } });
          }
        }
        this.msgStreamed = false;
        this.lastAssistant = {
          model: str(m.model) || null,
          provider: str(m.provider) || null,
          responseId: str(m.responseId) || null,
          stopReason: str(m.stopReason) || null,
          errorMessage: str(m.errorMessage) || null,
          usage: isObj(m.usage) ? m.usage : null,
        };
        break;
      }
      case 'compaction_start': {
        out.push({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '正在压缩上下文…\n' } });
        break;
      }
      case 'compaction_end': {
        const res = isObj(ev.result) ? ev.result : null;
        const info: PiCompactionEnd = {
          reason: str(ev.reason) || null,
          aborted: ev.aborted === true,
          willRetry: ev.willRetry === true,
          errorMessage: str(ev.errorMessage) || null,
          tokensBefore: nonNegInt(res?.tokensBefore),
          estimatedTokensAfter: nonNegInt(res?.estimatedTokensAfter),
          usage: res && isObj(res.usage) ? res.usage : null,
        };
        this.lastCompaction = info;
        let text: string;
        if (info.aborted) {
          text = '上下文压缩已取消\n';
        } else if (info.willRetry) {
          text = info.errorMessage ? `上下文压缩失败，正在重试：${info.errorMessage}\n` : '上下文压缩失败，正在重试…\n';
        } else if (info.errorMessage) {
          text = `上下文压缩失败：${info.errorMessage}\n`;
        } else if (info.tokensBefore != null && info.estimatedTokensAfter != null) {
          text = `上下文已压缩（${info.tokensBefore} → ${info.estimatedTokensAfter} tokens）\n`;
        } else if (info.tokensBefore != null) {
          text = `上下文已压缩（压缩前 ${info.tokensBefore} tokens）\n`;
        } else {
          text = '上下文已压缩\n';
        }
        out.push({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text } });
        break;
      }
      case 'auto_retry_start':
        this.lastRetryError = str(ev.errorMessage) || this.lastRetryError;
        break;
      case 'agent_settled':
        this.settled = true;
        if (ev.aborted === true) this.aborted = true;
        out.push(...this.closeOpen(this.aborted ? '已中断' : '未完成'));
        break;
      default:
        break;
    }
    return out;
  }

  /** 结束时还开着的工具一律标失败（中断 / 进程退出） */
  closeOpen(reason = '已中断'): Json[] {
    const out: Json[] = [];
    for (const id of this.open) {
      this.finished.add(id);
      out.push({ sessionUpdate: 'tool_call_update', toolCallId: id, status: 'failed', rawOutput: reason });
    }
    this.open.clear();
    return out;
  }

  /** 结束（completed / failed）的不同工具调用个数 */
  get toolCalls(): number {
    return this.finished.size;
  }

  /** 最终回答：最后一个工具调用之后的文字；没有就是全部文字 */
  response(): string {
    const tail = this.afterToolText.trim();
    return tail || this.allText.trim();
  }
}
