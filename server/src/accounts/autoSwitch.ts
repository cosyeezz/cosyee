// 主会话额度用尽时的同类型自动换号：分组与候选选择（纯函数，便于单测）。
// 分组规则：API 接入账号（普通 API / Kiro / CodeBuddy 主账号）按类型标签分组，无标签的不参与；Claude 订阅账号同属 claude 组。

/** 自动换号时，额度重置时间在这个范围内（毫秒）就不换号，按现有等待重试 */
export const AUTO_SWITCH_MIN_WAIT_MS = 2 * 60_000;
/** 单个失败回合最多自动换号的次数上限 */
export const AUTO_SWITCH_MAX_PER_TURN = 3;

export interface AutoSwitchAccountInfo {
  id: string;
  /** 是否 API 接入账号（含 Kiro / CodeBuddy 主账号） */
  api: boolean;
  /** API 账号的类型标签；订阅账号忽略 */
  tag: string | null;
  /** 存在、目录在、已登录、未停用（validateTarget 通过） */
  usable: boolean;
}

/** 账号所在的自动换号分组；无类型的 API 账号返回 null（不参与自动换号） */
export function autoSwitchGroupOf(a: Pick<AutoSwitchAccountInfo, 'api' | 'tag'>): string | null {
  if (!a.api) return 'claude';
  return a.tag ? `api:${a.tag}` : null;
}

/** 与 failedId 同组且可用的账号 id（保持传入顺序，不含自身）；失败账号不在列表或无分组返回空 */
export function autoSwitchGroupMembers(failedId: string, accounts: readonly AutoSwitchAccountInfo[]): string[] {
  const failed = accounts.find((a) => a.id === failedId);
  if (!failed) return [];
  const group = autoSwitchGroupOf(failed);
  if (!group) return [];
  return accounts.filter((a) => a.id !== failedId && a.usable && autoSwitchGroupOf(a) === group).map((a) => a.id);
}

/** 从同组成员里剔除本回合已失败的、已知额度用完的账号 */
export function pickAutoSwitchCandidates(
  members: readonly string[],
  failed: ReadonlySet<string>,
  exhausted: (id: string) => boolean,
): string[] {
  return members.filter((id) => !failed.has(id) && !exhausted(id));
}

/** 重置时间（epoch 秒）已知且距现在不超过 AUTO_SWITCH_MIN_WAIT_MS：等一下就能恢复，不值得换号 */
export function resetsSoon(resetsAtSec: number | undefined, now: number): boolean {
  if (typeof resetsAtSec !== 'number' || !Number.isFinite(resetsAtSec) || resetsAtSec <= 0) return false;
  return resetsAtSec * 1000 - now <= AUTO_SWITCH_MIN_WAIT_MS;
}
