import { fault, type NativeSessionRef } from '../../contract.js';

export function agyRotationCompleted(previous: string | undefined, native?: NativeSessionRef | null): boolean {
  if (previous && native?.kind === 'session' && native.id) {
    if (native.id === previous) return false;
    const summary = native.extra?.pendingSummary;
    if (typeof summary === 'string' && summary.trim()) return true;
  }
  throw fault('CONFLICT', '无法确认 Agy 压缩结果，已停止自动重试');
}
