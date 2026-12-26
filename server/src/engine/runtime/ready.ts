import type { EgressInfo, EngineAccountInfo, EngineErrorCode, SetupNeed } from '@cosyee/shared';
import { fault, type DriverProbe } from '../contract.js';
import { isTesting } from './diagnostic.js';

type Target = { type: string; accountId?: string };

export function setupFault(code: EngineErrorCode, message: string, need: SetupNeed, { type, accountId }: Target, cause?: unknown) {
  return fault(code, message, { cause, detail: { setup: { need, type, ...(accountId && { accountId }) } } });
}

/** 出口没放行时缺什么。正在用的出口被换掉不算没配置，由调用方单独处理。 */
export function egressFault(info: EgressInfo, target: Target) {
  return setupFault('EGRESS_BLOCKED', info.reason ?? '出口尚未放行', info.need ?? 'network', target);
}

/**
 * 账号能不能运行，所有引擎共用。按 引擎 → 账号 → 登录 → 网络 / 虚拟机 → CLI 的顺序只报第一项。
 * 登录状态未知时放行，由 CLI 自己报错；网关还没启动（idle）或正在建立（applying）也放行，拉起时再等待和核验。
 */
export function accountReady(target: Target, account: Pick<EngineAccountInfo, 'state'> | undefined,
  egress?: EgressInfo, installed?: Pick<DriverProbe, 'available' | 'reason'>) {
  if (egress?.need === 'engine') return egressFault(egress, target);
  if (!account) {
    return target.accountId ? setupFault('ACCOUNT_NOT_FOUND', '指定账号不存在', 'account', target)
      : setupFault('ACCOUNT_UNAVAILABLE', '没有可用的默认账号', 'account', target);
  }
  if (account.state === 'disabled' && !(target.accountId && isTesting(target.type, target.accountId))) {
    return setupFault('ACCOUNT_UNAVAILABLE', '这个账号已停用，请启用后重发', 'account', target);
  }
  if (account.state === 'auth-required') return setupFault('ACCOUNT_UNAVAILABLE', '这个账号还没登录，请登录后重发', 'login', target);
  if (egress && egress.state !== 'ok' && egress.state !== 'idle' && egress.state !== 'applying') return egressFault(egress, target);
  if (installed?.available === false) {
    return setupFault('ENGINE_UNAVAILABLE', installed.reason ?? '没有安装对应的 CLI，请安装后重发', 'install', target);
  }
}
