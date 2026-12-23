import type {
  AccountRef, ConfigureSession, EngineContent, EngineSessionInfo, EngineType, OpenSession, ResourcePolicy,
} from '@cosyee/shared';
import { EngineFault, fault, type EngineRegistry, type EngineSession, type SessionParent } from '../contract.js';

export interface Target {
  type: EngineType;
  machine?: string;
  accountId?: string;
}

export type NewSession = Target & Omit<OpenSession, 'account' | 'kind' | 'unattended' | 'ephemeral' | 'parent'> & { parent?: SessionParent };
export type Binding = { session: EngineSession; info: EngineSessionInfo };

export function accountRef(target: Target, machine: string): AccountRef | undefined {
  if (target.accountId === undefined) return;
  if (!target.accountId.trim()) throw fault('INVALID_ARGUMENT', '账号编号不能为空');
  return { type: target.type, machine: target.machine ?? machine, accountId: target.accountId };
}

export function checkBinding(info: EngineSessionInfo, target: Partial<Target>) {
  const { account } = info;
  if ((target.type !== undefined && target.type !== account.type)
    || (target.machine !== undefined && target.machine !== account.machine)
    || (target.accountId !== undefined && target.accountId !== account.accountId)) {
    throw fault('CONFLICT', '指定的引擎、机器或账号与会话绑定不一致');
  }
}

export async function openSession(
  registry: EngineRegistry, options: NewSession, kind: 'chat' | 'delegate' | 'automation' | 'oneshot',
  beforeInfo?: (session: EngineSession) => void,
): Promise<Binding> {
  const { type, machine, accountId, ...spec } = options;
  const engine = await registry.get(type, machine);
  const session = await engine.open({
    ...spec, parent: spec.parent as OpenSession['parent'], account: accountRef({ type, machine, accountId }, engine.machine), kind,
    unattended: kind !== 'chat', ephemeral: kind === 'oneshot',
  });
  beforeInfo?.(session);
  try {
    const info = await session.info();
    checkBinding(info, options);
    return { session, info };
  } catch (e) {
    await session.close().catch(() => {});
    throw e;
  }
}

/** 只用于准备投递。冷读历史、看卡片不依赖账号仍在线。 */
export async function resumeSession(
  registry: EngineRegistry, source: string | EngineSession, target: Partial<Target>, kind?: 'delegate' | 'automation',
): Promise<Binding> {
  const session = typeof source === 'string' ? await registry.session(source, target.machine) : source;
  const info = await session.info();
  checkBinding(info, target);
  // configure 不能把交互式会话变成无人值守，不能把定时任务误送给普通会话。
  if (kind && info.kind !== kind) throw fault('CONFLICT', '会话用途不匹配，无法保证无人值守');
  if (!info.resumable && info.status === 'exited') {
    throw fault('SESSION_CLOSED', info.resumeBlockedReason ?? '会话无法继续');
  }
  await checkResumeAccount(registry, info.account);
  return { session, info };
}

/** 冷重试先用持久化绑定查账号，通过后再取得会话句柄。 */
export async function checkResumeAccount(registry: EngineRegistry, account: AccountRef) {
  const { type, machine, accountId } = account;
  const engine = await registry.get(type, machine);
  const bound = (await engine.accounts()).find(({ ref }) =>
    ref.machine === machine && ref.type === type && ref.accountId === accountId);
  if (!bound) throw fault('ACCOUNT_NOT_FOUND', '会话绑定的账号不存在');
  if (bound.state === 'disabled' || bound.state === 'auth-required') {
    throw fault('ACCOUNT_UNAVAILABLE', '会话绑定的账号不可用');
  }
}

/** 内部投递必须检查逐字段失败。页面 PATCH 则原样返回，供用户处理部分生效。 */
export async function configure(session: EngineSession, patch: ConfigureSession) {
  const result = await session.configure(patch);
  for (const field of Object.values(result.fields)) {
    if (field?.error) throw new EngineFault(field.error);
  }
  if (patch.account) checkBinding(await session.info(), patch.account);
  return result;
}

export const READ_ONLY_PROMPT = '本次任务为只读：可以查看文件、搜索和运行只读命令；不要新建、修改、删除或移动文件，也不要运行会改动文件、仓库、系统设置或外部数据的命令。需要改动时，只在结果里写明建议，不要执行。';
export const WRITABLE_RELEASE_PROMPT = '本次任务允许修改文件，之前的只读要求不再适用。';

export function appendReadOnlyNote(text: string, note: string): string {
  if (!note || text.includes(note)) return text;
  return text ? `${text}\n\n${note}` : note;
}

export function restrictedResources(
  resources?: ResourcePolicy, readOnly?: boolean, only?: string[], disable?: string[], explicitReadOnly = false,
): ResourcePolicy | undefined {
  if (!readOnly && !explicitReadOnly && !only && !disable) return resources;
  const next: ResourcePolicy = { ...resources };
  if (only || disable) {
    const tools = { ...resources?.tools };
    if (only) tools.only = tools.only ? tools.only.filter((id) => only.includes(id)) : only;
    if (disable) tools.disable = [...new Set([...(tools.disable ?? []), ...disable])];
    next.tools = tools;
  }
  if (readOnly) next.readOnly = true;
  else if (explicitReadOnly) next.readOnly = false;
  return next;
}

export function displayText(content: EngineContent[]) {
  return content.map((c) => c.type === 'text' ? c.text : c.path ? '@"' + c.path + '"' : '').join('');
}
