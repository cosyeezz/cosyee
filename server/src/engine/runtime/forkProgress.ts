const limit = 64 * 1024;

export type PartialOutput = Readonly<{ text: string; totalChars: number; truncated: boolean }>;
export const emptyOutput: PartialOutput = Object.freeze({ text: '', totalChars: 0, truncated: false });

export type ForkClock = Readonly<{ preTextIdleMs: number; postTextIdleMs: number; hardLimitMs: number }>;
export const DEFAULT_FORK_CLOCK: ForkClock = Object.freeze({
  preTextIdleMs: 300_000, postTextIdleMs: 120_000, hardLimitMs: 600_000,
});

/** 数字沿用旧单窗口。分阶段模式下，计量排空只撤空闲钟，不撤硬限。 */
export function forkProgress(clock: number | ForkClock, timeout: () => void, display: (delta: string) => void,
  started = performance.now()) {
  let closed = false;
  let previous = '';
  let partial = emptyOutput;
  const pre = typeof clock === 'number' ? clock : clock.preTextIdleMs;
  const post = typeof clock === 'number' ? clock : clock.postTextIdleMs;
  const hardAt = typeof clock === 'number' ? Infinity : started + clock.hardLimitMs;
  let idleAt = performance.now() + pre;
  let timer: ReturnType<typeof setTimeout> | undefined;
  schedule();

  // 续期只移动截止点。旧闹钟唤醒时复核；首正文可能缩短窗口，须立即重排。
  function schedule() {
    clearTimeout(timer);
    const at = Math.min(idleAt, hardAt);
    if (at === Infinity) return;
    const delay = Math.min(2_147_483_647, Math.max(1, Math.ceil(at - performance.now())));
    timer = setTimeout(() => { if (!expired()) schedule(); }, delay);
  }

  function expired(now = performance.now()) {
    if (now < hardAt && now < idleAt) return false;
    timeout(); // 同步授权、发送或微任务可能抢在到期的定时器前执行。
    return true;
  }

  function thinking(delta?: string) {
    if (closed) return;
    const now = performance.now();
    if (!expired(now) && typeof clock !== 'number' && typeof delta === 'string' && delta.trim()) {
      idleAt = now + (previous ? post : pre);
    }
  }

  function close() {
    const result = endText(false);
    clearTimeout(timer);
    return result;
  }

  function endText(draining = true) {
    if (!closed) {
      closed = true;
      idleAt = Infinity;
      if (draining) schedule();
      const totalChars = previous.length;
      // 脱离可能很大的底层字符串；按 UTF-16 代码单元保留展示前缀。
      const text = Buffer.from(previous.slice(0, limit), 'utf16le').toString('utf16le');
      partial = Object.freeze({ text, totalChars, truncated: totalChars > limit });
      previous = '';
    }
    return partial;
  }

  function output(snapshot: string) {
    const now = performance.now();
    if (closed || expired(now) || typeof snapshot !== 'string' || snapshot.length <= previous.length
      || !snapshot.startsWith(previous)) return;
    const offset = previous.length;
    if (!snapshot.slice(offset).trim()) return;
    // 显示截断不等于停止生成。只保留最新一份用于校验前缀，结束即释放。
    previous = snapshot;
    idleAt = now + post;
    if (!offset && post < pre) schedule();
    if (offset < limit) {
      try { display(snapshot.slice(offset, limit)); } catch { /* 展示失败不影响执行。 */ }
    }
  }
  return { output, thinking, expired, endText, close };
}
