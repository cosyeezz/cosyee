import fs from 'node:fs/promises';
import path from 'node:path';
import type { Json } from '../../transcript.js';
import type { EngineEvent } from '../kit/events.js';
import { agyModelNotReadyPrefix } from '../../delegate/parse/agy.js';
import { AgyUsageAdapter } from '../../delegate/usage/agyUsage.js';

export async function promptBlocks(text: string, cwd: string) {
  const blocks: Json[] = [];
  let pos = 0;
  for (const match of text.matchAll(/@"([^"]+\.(png|jpe?g|gif|webp))"/gi)) {
    const file = path.resolve(cwd, match[1]);
    const data = await fs.readFile(file, 'base64');
    if (match.index > pos) blocks.push({ type: 'text', text: text.slice(pos, match.index) });
    const ext = match[2].toLowerCase().replace('jpg', 'jpeg');
    blocks.push({ type: 'image', data, mimeType: 'image/' + ext });
    pos = match.index + match[0].length;
  }
  if (pos < text.length || !blocks.length) blocks.push({ type: 'text', text: text.slice(pos) });
  return blocks;
}

function output(u: Json) {
  const contents = (u.content ?? []).map((c: Json) => c.content?.text ?? c.text).filter(Boolean);
  if (contents.length) return contents.join('\n');
  const raw = u.rawOutput?.output ?? u.rawOutput ?? '';
  return typeof raw === 'string' ? raw : JSON.stringify(raw);
}

export type UsageSink = (points: ReturnType<AgyUsageAdapter['push']>) => void;

export class Turn {
  pending = 0;
  cancelled = false;
  error?: string;
  reason = 'end_turn';
  gotResult = false;
  answer = '';
  held = '';
  toolCount = 0;
  thought = false;
  prompts: Json[][] = [];
  retries = 0;
  retryTimer?: NodeJS.Timeout;
  tools = new Set<string>();
  private completed = new Set<string>();
  private adapter: AgyUsageAdapter;
  private used = 0;
  private size = 0;

  constructor(sessionId: string, model: string, readonly compact: boolean,
    private emit: (e: EngineEvent) => void, private sink?: UsageSink) {
    this.adapter = new AgyUsageAdapter({ sessionId, model });
  }

  setModel(model: string) {
    this.adapter.setModel(model);
  }

  private usage(u: Json) {
    this.emit({
      type: 'usage', contextUsed: this.used, contextWindow: this.size, input: u.inputTokens ?? 0,
      output: u.outputTokens ?? 0, cacheRead: u.cachedReadTokens ?? 0, cacheWrite: u.cachedWriteTokens ?? 0,
    });
  }

  result(result: Json) {
    this.gotResult = true;
    this.reason = result.stopReason ?? 'end_turn';
    if (result.usage) {
      this.usage(result.usage);
      this.sink?.(this.adapter.push({ type: 'prompt_response', usage: result.usage }));
    }
  }

  flushHeld() {
    if (this.held) this.emit({ type: 'textDelta', text: this.held });
    this.held = '';
  }

  update(u: Json) {
    this.sink?.(this.adapter.push(u));
    switch (u.sessionUpdate) {
      case 'agent_message_chunk':
      case 'agent_thought_chunk': {
        const text = u.content?.text;
        if (typeof text !== 'string') return;
        const thought = u.sessionUpdate === 'agent_thought_chunk';
        if (thought) {
          this.thought = true;
          this.flushHeld();
          this.emit({ type: 'thinkingDelta', text });
        } else {
          const checking = !this.answer || !!this.held;
          this.answer += text;
          this.held += text;
          if (!checking || !agyModelNotReadyPrefix(this.answer)) this.flushHeld();
        }
        break;
      }
      case 'usage_update':
        if (u.size) this.size = u.size;
        if (u.used) {
          this.used = u.used;
          this.usage({});
        }
        break;
      case 'tool_call':
      case 'tool_call_update': {
        const id = u.toolCallId;
        if (!id || this.completed.has(id)) return;
        if (!this.tools.has(id)) {
          this.toolCount++;
          this.flushHeld();
          this.tools.add(id);
          let input = u.rawInput ?? u.args ?? {};
          if (typeof input === 'string') {
            try { input = JSON.parse(input); } catch { input = { value: input }; }
          }
          const name = u.name || u.title || u.kind || 'tool';
          this.emit({ type: 'toolStart', id, name, input });
        }
        if (['completed', 'failed', 'cancelled'].includes(u.status)) {
          this.tools.delete(id);
          this.completed.add(id);
          const diff = u.content?.filter((c: Json) => c.type === 'diff');
          this.emit({ type: 'toolEnd', id, output: output(u), isError: u.status !== 'completed', diff });
        }
      }
    }
  }
}
