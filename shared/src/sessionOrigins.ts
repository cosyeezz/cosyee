import type { SessionOrigin, SessionSummary } from './protocol.ts';

/** 旧摘要只有 planFrom 时仍能沿计划来源追溯。 */
export function sessionOriginOf(s: Pick<SessionSummary, 'origin' | 'planFrom'>): SessionOrigin | undefined {
  return s.origin ?? (s.planFrom && { sessionId: s.planFrom.sessionId, kind: 'plan' });
}

/** 原会话按近到远排列。路径遇环时，环上的会话单独保留。 */
export function sessionOriginChain<T extends { id: string }>(root: T, next: (s: T) => T | undefined): T[] {
  const chain: T[] = [];
  const seen = new Map([[root.id, 0]]);
  for (let s = next(root); s; s = next(s)) {
    const cycle = seen.get(s.id);
    if (cycle !== undefined) return chain.slice(0, Math.max(0, cycle - 1));
    chain.push(s);
    seen.set(s.id, chain.length);
  }
  return chain;
}
