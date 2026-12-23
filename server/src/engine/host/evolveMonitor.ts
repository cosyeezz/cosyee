import type { EngineEvent, ToolCallRecord } from '@cosyee/shared';
import type { Monitor } from '../../evolve/monitor.js';

type Json = Record<string, unknown>;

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

// 不从任意字符串取样；保留等待判定所需标志和数值范围。
function monitorSummary(tool: string, input: unknown): string {
  if (!input || typeof input !== 'object') return '';
  const fields = input as Json;
  if (tool === 'Bash' && fields.run_in_background === true) return 'run_in_background';
  if (tool !== 'Read') return '';
  return ['offset', 'limit'].filter(key => Number.isSafeInteger(fields[key]))
    .map(key => `${key}=${fields[key]}`).join(' ');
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
          summary: monitorSummary(name, b.input),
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
        monitor.end(b.tool_use_id, isError ? 'error' : 'ok', isError ? 'tool_error' : undefined, at);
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
