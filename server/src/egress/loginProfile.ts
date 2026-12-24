/** 账号登录用的虚拟机浏览器身份：出口始终跟随账号自己的分组，不能单独绑定。 */
const LABELS = { claude: 'Claude', agy: 'Antigravity', kirocli: 'Kiro' };
export type LoginProfileType = keyof typeof LABELS;

export const loginProfileType = (type: string): type is LoginProfileType => Object.hasOwn(LABELS, type);

export function loginProfileId(type: LoginProfileType, accountId: string): string {
  return `login-${type}-${accountId}`;
}

export const loginProfileName = (type: LoginProfileType, label: string) => `${LABELS[type]} 登录 · ${label}`;

/** 不是登录身份时返回 null。 */
export function loginProfileAccount(profileId: string): { type: LoginProfileType; accountId: string } | null {
  const [, type, accountId] = /^login-([a-z]+)-([A-Za-z0-9_-]{1,80})$/.exec(profileId) ?? [];
  return type && loginProfileType(type) ? { type, accountId } : null;
}
