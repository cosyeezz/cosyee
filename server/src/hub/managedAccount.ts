import { HubError } from './contract.js';
import type { ManagedHostOptions } from './managedHost.js';

export type ManagedServerOptions = Omit<ManagedHostOptions, 'front'> & { accountGeneration: number };

/** SQL 账号代次与 Hub 授权代次分别验证；不允许恢复时重新选取当前账号。 */
export function pinManagedAccount(options: ManagedServerOptions) {
  const { accountId, accountGeneration, current, provesAbsent } = options;
  if (!Number.isSafeInteger(accountGeneration) || accountGeneration < 1) throw new HubError(503, '管家账号代次无效');
  let resolve: ((id: string) => number | undefined) | undefined;
  let revoked = false;
  function live() {
    if (revoked || !resolve) return false;
    try {
      const actual = resolve(accountId);
      if (actual === undefined) return false;
      if (actual !== accountGeneration) revoked = true;
      return !revoked;
    } catch { return false; }
  }
  return {
    bind(read: NonNullable<typeof resolve>) {
      if (resolve) throw new HubError(503, '管家账号不可重新绑定');
      resolve = read;
    },
    live,
    options: { ...options,
      current: id => live() ? current.call(options, id) : revoked ? 'revoked' : undefined,
      provesAbsent: (session, id) => live() && provesAbsent?.call(options, session, id) === true,
    } satisfies ManagedHostOptions,
  };
}
