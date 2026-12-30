const limit = 64 * 1024;

export type PartialOutput = Readonly<{ text: string; totalChars: number; truncated: boolean }>;
export const emptyOutput: PartialOutput = Object.freeze({ text: '', totalChars: 0, truncated: false });

/** 只接收宿主筛过的累计正文。结束后仅保留有界审计窗口。 */
export function forkProgress(idleMs: number, timeout: () => void, display: (delta: string) => void) {
  let closed = false;
  let previous = '';
  let partial = emptyOutput;
  const timer = setTimeout(() => {
    if (closed) return;
    timeout();
  }, idleMs);

  function close() {
    if (!closed) {
      closed = true;
      clearTimeout(timer);
      const totalChars = previous.length;
      // 脱离可能很大的底层字符串；按 UTF-16 代码单元保留展示前缀。
      const text = Buffer.from(previous.slice(0, limit), 'utf16le').toString('utf16le');
      partial = Object.freeze({ text, totalChars, truncated: totalChars > limit });
      previous = '';
    }
    return partial;
  }

  function output(snapshot: string) {
    if (closed || typeof snapshot !== 'string' || snapshot.length <= previous.length
      || !snapshot.startsWith(previous)) return;
    const offset = previous.length;
    if (!snapshot.slice(offset).trim()) return;
    // 显示截断不等于停止生成。只保留最新一份用于校验前缀，结束即释放。
    previous = snapshot;
    timer.refresh();
    if (offset < limit) {
      try { display(snapshot.slice(offset, limit)); } catch { /* 展示失败不影响执行。 */ }
    }
  }
  return { output, close };
}
