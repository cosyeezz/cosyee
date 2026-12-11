// 按需获取并随 TOTP 周期自动刷新某个 2FA 条目的动态码（供邮箱行与邮件阅读页复用）
import { useEffect, useRef, useState } from 'react';

export interface AccountOtpCode {
  code: string;
  remaining: number;
  period: number;
}

export type TwoFaCodeFetcher = (id: string) => Promise<AccountOtpCode>;

export function useAccountOtp(
  otpItemId: string | undefined,
  fetcher: TwoFaCodeFetcher | undefined,
): { data: AccountOtpCode | null; loading: boolean; error: string | null } {
  const [data, setData] = useState<AccountOtpCode | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const fetcherRef = useRef(fetcher);
  fetcherRef.current = fetcher;

  useEffect(() => {
    if (!otpItemId || !fetcherRef.current) {
      setData(null);
      setError(null);
      setLoading(false);
      return;
    }
    let cancelled = false;
    let timer = 0;

    const load = async () => {
      if (!fetcherRef.current) return;
      setLoading(true);
      try {
        const res = await fetcherRef.current(otpItemId);
        if (cancelled) return;
        setData(res);
        setError(null);
        // 在当前周期到期后立刻刷新下一码（加 150ms 缓冲）
        const waitMs = Math.max(1000, res.remaining * 1000 + 150);
        timer = window.setTimeout(() => void load(), waitMs);
      } catch (e) {
        if (cancelled) return;
        setError(e instanceof Error ? e.message : String(e));
        // 失败后 10 秒重试
        timer = window.setTimeout(() => void load(), 10_000);
      } finally {
        if (!cancelled) setLoading(false);
      }
    };

    void load();
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [otpItemId]);

  return { data, loading, error };
}
