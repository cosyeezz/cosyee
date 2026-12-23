import type { EngineEvent, ToolCallRecord } from '@cosyee/shared';
import { toolCallSummary } from '../../claude/runner.js';
import type { Monitor } from '../../evolve/monitor.js';

type Json = Record<string, unknown>;

const MONITOR_ERROR_MAX = 500;
const SEEN_LIMIT = 2000;

export type MainEvolveMonitor = Pick<Monitor, 'start' | 'end' | 'cancelOpen'>;

export interface SessionEvolveMonitorOptions {
  monitor?: MainEvolveMonitor;
  sessionId: string;
  backend: ToolCallRecord['backend'];
  now?: () => number;
}

export interface SessionEvolveMonitor {
  /** 处理会话实时事件（忽略 snapshot 回放与 isReplay 帧） */
  onEvent(event: EngineEvent): void;
  /** 取消本会话 main scope 下尚未结束的工具调用 */
  cancelOpen(): void;
}

function toolResultErrorSummary(block: Json): string | undefined {
  let raw = '';
  if (typeof block.content === 'string') {
    raw = block.content;
  } else if (Array.isArray(block.content)) {
    const parts: string[] = [];
    for (const part of block.content) {
      if (typeof part === 'string') parts.push(part);
      else if (part && typeof part === 'object' && typeof (part as Json).text === 'string') {
        parts.push((part as Json).text as string);
      }
    }
    raw = parts.join('\n');
  }
  const text = raw.replace(/\s+/g, ' ').trim();
  if (!text) return undefined;
  return text.length > MONITOR_ERROR_MAX ? text.slice(0, MONITOR_ERROR_MAX) : text;
}

/**
 * 新引擎主会话的 evolve 监控订阅器：
 * 按旧 Claude/Codex 运行器口径上报 scope:'main' 的工具调用 start / end / cancelOpen。
 */
export function createSessionEvolveMonitor(options: SessionEvolveMonitorOptions): SessionEvolveMonitor {
  const { monitor, sessionId, backend } = options;
  const now = options.now ?? Date.now;
  const seen = new Set<string>();

  function cancelOpen() {
    monitor?.cancelOpen({ sessionId, scope: 'main' });
  }

  function observeMessage(data: unknown) {
    if (!monitor || !data || typeof data !== 'object') return;
    const msg = data as Json;
    if (msg.isReplay === true) return;
    const inner = msg.message;
    if (!inner || typeof inner !== 'object') return;
    const content = (inner as Json).content;
    if (!Array.isArray(content)) return;

    if (msg.type === 'assistant') {
      const startedAt = now();
      for (const item of content) {
        if (!item || typeof item !== 'object') continue;
        const b = item as Json;
        if (b.type !== 'tool_use' || typeof b.id !== 'string' || !b.id) continue;
        const name = typeof b.name === 'string' ? b.name : '';
        if (!name || seen.has(b.id)) continue;
        seen.add(b.id);
        if (seen.size > SEEN_LIMIT) {
          const oldest = seen.values().next().value;
          if (oldest !== undefined) seen.delete(oldest);
        }
        monitor.start({
          id: b.id,
          sessionId,
          scope: 'main',
          backend,
          tool: name,
          summary: toolCallSummary(name, b.input),
          startedAt,
        });
      }
      return;
    }

    if (msg.type === 'user') {
      const at = now();
      for (const item of content) {
        if (!item || typeof item !== 'object') continue;
        const b = item as Json;
        if (b.type !== 'tool_result' || typeof b.tool_use_id !== 'string' || !b.tool_use_id) continue;
        const isError = b.is_error === true;
        monitor.end(b.tool_use_id, isError ? 'error' : 'ok', isError ? toolResultErrorSummary(b) : undefined, at);
      }
    }
  }

  return {
    onEvent(event) {
      if (!monitor) return;
      if (event.kind === 'message') {
        observeMessage(event.data);
        return;
      }
      if (event.kind === 'turn.end' || event.kind === 'closed') {
        cancelOpen();
      }
    },
    cancelOpen,
  };
}
