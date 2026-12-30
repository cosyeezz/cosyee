import { pendingText } from './notesSchedule.js';
import type { createNotesFork } from './notesFork.js';

export interface NotesTransition {
  organizeBeforeHandoff?: boolean;
  capable: boolean;
  raw: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  onWaitStart?(reason: 'notes-settle'): void;
  onWaitEnd?(): void;
}

type Settlement = { skipped: 'disabled' | 'unsupported' | 'empty' | 'backoff' }
  | { status: 'committed' | 'skipped' | 'restricted' | 'unknown' | 'aborted' | 'timeout' };

/** 只等纪要，不生成交接指令。取消一个等待者不撤销其他调用方共享的工作。 */
export function settleNotesBeforeTransition(fork: ReturnType<typeof createNotesFork>, sessionId: string,
  options: NotesTransition): Settlement | Promise<Settlement> {
  if (options.organizeBeforeHandoff === false) return { skipped: 'disabled' };
  if (!options.capable || !fork.available(sessionId)) return { skipped: 'unsupported' };
  if (fork.backoff(sessionId)) return { skipped: 'backoff' };
  if (!pendingText(options.raw)) return { skipped: 'empty' };
  const { signal, timeoutMs = 30_000 } = options;
  if (signal?.aborted) return { status: 'aborted' };
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return { status: 'timeout' };
  return new Promise<Settlement>(resolve => {
    let finished = false;
    let detach: ((timeout: boolean) => void) | undefined;
    const abort = () => finish('aborted');
    const timer = setTimeout(() => finish('timeout'), Math.min(timeoutMs, 2_147_483_647));
    function finish(status: Extract<Settlement, { status: string }>['status']) {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      detach?.(status === 'timeout');
      try { options.onWaitEnd?.(); } catch { /* 状态投影不阻塞交接 */ }
      resolve({ status });
    }
    signal?.addEventListener('abort', abort, { once: true });
    try {
      detach = fork.subscribe(sessionId, finish);
      options.onWaitStart?.('notes-settle');
    } catch { finish('unknown'); }
  });
}
