import type { RunnerStopInfo } from '../../claude/runnerTypes.js';
import { piToolOutput } from '../../delegate/piEvents.js';
import type { Json } from '../../transcript.js';
import type { EngineEvent } from '../kit/events.js';

// 与 accounts/pi-status.ts 的失败分类同步。正常回复只匹配形似错误的开头。
const quota = /quota|rate.?limit|usage limit|too many requests|\b429\b|billing|insufficient (?:credit|balance|funds)|credit balance|exceeded/i;
export function stopInfo(reason: string): RunnerStopInfo {
  return { reason, kind: quota.test(reason) ? 'rate_limit' : 'fatal' };
}

export class PiEvents {
  private ids = new Map<number, string>();
  private streamed = new Set<number>();
  private open = new Set<string>();
  private text = '';
  private reason = 'stop';
  private error?: string;
  constructor(private emit: (e: EngineEvent) => void) {}

  private tool(id: string, name: string, input: Json = {}) {
    if (!id || !name) return;
    this.open.add(id);
    this.emit({ type: 'toolStart', id, name, input });
  }

  push(ev: Json, contextWindow: number) {
    const { message: m, assistantMessageEvent: d, toolCallId: id } = ev;
    switch (ev.type) {
      case 'message_start':
        this.ids.clear();
        this.streamed.clear();
        this.text = '';
        break;
      case 'message_update': {
        const index = d.contentIndex ?? 0;
        const call = d.toolCall ?? d.partial?.content?.[index];
        if (d.type === 'text_delta' || d.type === 'thinking_delta') {
          this.streamed.add(index);
          if (d.type === 'text_delta') this.text += d.delta;
          this.emit({ type: d.type === 'text_delta' ? 'textDelta' : 'thinkingDelta', text: d.delta });
        } else if (d.type === 'toolcall_start') {
          const key = d.id ?? call?.id;
          this.ids.set(index, key);
          this.tool(key, d.toolName ?? call?.name, call?.arguments);
        } else if (d.type === 'toolcall_delta') {
          const key = this.ids.get(index) ?? d.id;
          if (key) this.emit({ type: 'toolInputDelta', id: key, delta: d.delta });
        } else if (d.type === 'toolcall_end' && call) {
          this.tool(call.id, call.name, call.arguments);
        }
        break;
      }
      case 'message_end': {
        if (m?.role !== 'assistant') return;
        for (const [i, block] of (m.content ?? []).entries()) {
          if (block.type === 'toolCall' && !this.open.has(block.id)) this.tool(block.id, block.name, block.arguments);
          if (this.streamed.has(i)) continue;
          if (block.type === 'text') {
            this.text += block.text;
            this.emit({ type: 'textDelta', text: block.text });
          }
          if (block.type === 'thinking') this.emit({ type: 'thinkingDelta', text: block.thinking });
        }
        this.reason = m.stopReason ?? 'stop';
        this.error = m.errorMessage || (this.reason === 'error' ? this.text || 'Pi error' : undefined);
        if (m.usage) {
          const { input = 0, output = 0, cacheRead = 0, cacheWrite = 0 } = m.usage;
          this.emit({ type: 'usage', input, output, cacheRead, cacheWrite, contextWindow,
            contextUsed: input + output + cacheRead + cacheWrite });
        }
        break;
      }
      case 'tool_execution_start':
        this.tool(id, ev.toolName, ev.args);
        break;
      case 'tool_execution_end':
        if (!this.open.has(id)) this.tool(id, ev.toolName, ev.args);
        this.open.delete(id);
        this.emit({ type: 'toolEnd', id, output: piToolOutput(ev.result), isError: !!ev.isError });
        break;
      case 'compaction_start':
        this.emit({ type: 'compactStart', trigger: ev.reason === 'manual' ? 'manual' : 'auto' });
        break;
      case 'compaction_end':
        if (ev.result && !ev.aborted && !ev.errorMessage) this.emit({ type: 'compactEnd', summary: ev.result.summary });
        break;
    }
  }

  finish(aborted: boolean) {
    for (const id of this.open) this.emit({ type: 'toolEnd', id, output: 'Incomplete', isError: true });
    this.open.clear();
    const error = this.error ?? (/^\s*(?:⚠\s*|error[: ]+|HTTP )?(?:429\b|too many requests|quota exceeded|rate.?limit exceeded|usage limit reached)/i.test(this.text) ? this.text : undefined);
    const stopped = !aborted && error ? stopInfo(error) : undefined;
    if (stopped?.kind === 'rate_limit') this.emit({ type: 'rateLimit', text: stopped.reason });
    this.emit({ type: 'turnEnd', stopReason: aborted ? 'aborted' : this.reason, error });
    return stopped;
  }
}
