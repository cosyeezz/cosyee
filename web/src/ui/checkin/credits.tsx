// WorkBuddy 积分的数值格式化（签到面板与账号额度共用）。
/** 额度数值：千分位，最多两位小数 */
export function formatCredits(n: number): string {
  return n.toLocaleString('zh-CN', { maximumFractionDigits: 2 });
}

/** 额度变化文本：带符号（减号用 U+2212），无数据返回 null */
export function formatCreditsDelta(value: number | null | undefined): string | null {
  if (value === null || value === undefined || !Number.isFinite(value)) return null;
  const rounded = Math.round(value * 100) / 100;
  return rounded > 0 ? `+${formatCredits(rounded)}` : rounded < 0 ? `−${formatCredits(-rounded)}` : '±0';
}

/** 额度变化：带符号，无数据显示 — */
export function BalanceDelta({ value }: { value: number | null | undefined }) {
  const text = formatCreditsDelta(value);
  if (text === null) return <span className="cz-ck-delta is-none">—</span>;
  const rounded = Math.round((value as number) * 100) / 100;
  const cls = rounded > 0 ? ' is-up' : rounded < 0 ? ' is-down' : '';
  return <span className={`cz-ck-delta cz-ck-num${cls}`}>{text}</span>;
}
