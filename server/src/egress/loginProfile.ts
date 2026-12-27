import { MAIN_ENGINES, isMainEngineId, supportsVm, type MainEngineId, type VmEngineId } from '@cosyee/shared';

/** 登录身份的出口跟随账号，不能单独绑定。 */
export type LoginProfileType = VmEngineId;
export const loginProfileType = (type: string): type is LoginProfileType => isMainEngineId(type) && supportsVm(type);

export function loginProfileId(type: MainEngineId, accountId: string): string {
  if (!loginProfileType(type)) throw new Error('该引擎不支持虚拟机登录');
  return `login-${type}-${accountId}`;
}

export function loginProfileName(type: LoginProfileType, label: string): string {
  const engine = MAIN_ENGINES[type];
  return `${'loginLabel' in engine ? engine.loginLabel : engine.label} 登录 · ${label}`;
}

/** 不是登录身份时返回 null。 */
export function loginProfileAccount(profileId: string): { type: LoginProfileType; accountId: string } | null {
  const [, type, accountId] = /^login-([a-z]+)-([A-Za-z0-9_-]{1,80})$/.exec(profileId) ?? [];
  return type && loginProfileType(type) ? { type, accountId } : null;
}
