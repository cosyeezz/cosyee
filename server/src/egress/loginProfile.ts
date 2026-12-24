/** 账号登录用的虚拟机浏览器身份：出口始终跟随账号自己的分组，不能单独绑定。 */
const PREFIX = 'login-claude-';

export function loginProfileId(accountId: string): string {
  return PREFIX + accountId;
}

/** 不是登录身份时返回 null。 */
export function loginProfileAccount(profileId: string): { type: 'claude'; accountId: string } | null {
  const accountId = /^login-claude-([A-Za-z0-9_-]{1,80})$/.exec(profileId)?.[1];
  return accountId ? { type: 'claude', accountId } : null;
}
