const RETRY_INTERVAL_MS = 2_000;

export class ConcurrencyRetryGate {
  private readonly nextAllowed = new Map<string, number>();

  tryAcquire(key: string, now: number): boolean {
    // 固定间隔下，时钟递增时按放行顺序过期，只需回收队首。
    for (const [account, expiresAt] of this.nextAllowed) {
      if (expiresAt > now) break;
      this.nextAllowed.delete(account);
    }

    const until = this.nextAllowed.get(key);
    if (until !== undefined && now < until) return false;
    this.nextAllowed.set(key, now + RETRY_INTERVAL_MS);
    return true;
  }
}
