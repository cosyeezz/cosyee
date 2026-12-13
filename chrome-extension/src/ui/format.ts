import { getDomain } from 'tldts';

const minute = 60_000, hour = 60 * minute, day = 24 * hour;

export function siteOf(url: string) {
  try { return getDomain(url) || new URL(url).hostname; } catch { return url; }
}

/** 过去时间：刚刚 / 5 分钟前 / 3 小时前 / 2 天前 / 2026-11-02。 */
export function ago(time: number, now = Date.now()) {
  const d = now - time;
  if (d < minute) return '刚刚';
  if (d < hour) return `${Math.floor(d / minute)} 分钟前`;
  if (d < day) return `${Math.floor(d / hour)} 小时前`;
  if (d < 30 * day) return `${Math.floor(d / day)} 天前`;
  const t = new Date(time);
  return `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, '0')}-${String(t.getDate()).padStart(2, '0')}`;
}

/** 未来时间：马上 / 40 分钟后 / 5 小时后 / 3 天后。 */
export function until(time: number, now = Date.now()) {
  const d = time - now;
  if (d <= minute) return '马上';
  if (d < hour) return `${Math.ceil(d / minute)} 分钟后`;
  if (d < day) return `${Math.ceil(d / hour)} 小时后`;
  return `${Math.ceil(d / day)} 天后`;
}

/** 后台失败时附带的 code 转成用户能看懂的一句话。 */
export function errorText(error: unknown, port?: number) {
  const code = (error as { code?: string })?.code;
  const message = error instanceof Error ? error.message : String(error);
  switch (code) {
    case 'INVALID_PAIR_CODE': return '配对码不对或已过期，回 Cosyee 重新生成一个';
    case 'UNPAIRED': case 'FORBIDDEN': return '配对已失效，请重新配对';
    case 'VAULT_DISABLED': return 'Cosyee 保险箱未启用';
    case 'AI_UNAVAILABLE': return 'Cosyee 没有可用的模型';
    case 'OFFLINE': return `连不上 127.0.0.1:${port ?? 7878}，确认 Cosyee 正在运行`;
    default: return message || '操作失败';
  }
}
