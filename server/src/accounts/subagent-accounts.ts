import {
  KIROCLI_NOT_INSTALLED, type AccountKiroInfo, type AccountRow, type DelegateBackendId, type KiroCredentialState, type SubagentAccountOption,
} from '../../../shared/src/protocol.js';
import { accountSource } from './sources/index.js';
import { unsafeSubagentText } from './sources/validation.js';

/** 只从已清洗的可见行取展示字段。默认标记由 Manager 在过滤后计算。 */
export function subagentOption(row: AccountRow): SubagentAccountOption | undefined {
  const { family, id, login } = row;
  if (row.place === null || row.disabled || login.status === 'loggedOut' || login.status === 'invalid') return;
  // 旧列表中 unknown 对应 null，只有 Claude、Pi 和本机默认必须确认登录。
  const source = accountSource(family);
  if ((source.delegateRequiresLogin || row.isDefault) && login.status !== 'loggedIn') return;
  return source.delegate(row, row.isDefault ? '默认账号' : id);
}

export function subagentLabel(label: string): string {
  return unsafeSubagentText.test(label) ? '委派账号' : label;
}

export interface KiroRuntime {
  proxy: AccountKiroInfo['proxy'];
  credential: KiroCredentialState;
  /** 仅由本代、同一代理周期及已核实原址的内存观察提供，不参与 CLI 资格判断。 */
  lastCredential?: AccountKiroInfo['lastCredential'];
  /** 仅当本代已验证原址且非旧版时为 false。 */
  legacy?: boolean;
  kirocliInstalled: boolean;
  /** 在虚拟机里登录的账号：没有 kiro.rs 凭据，只看是否已登录 */
  vm?: { loggedIn: boolean };
}

type KiroRow = NonNullable<Extract<AccountRow, { family: 'claude' }>['kiro']>;
export interface KiroProjection {
  fields: Pick<KiroRow, 'proxy' | 'credential' | 'lastCredential' | 'kirocli' | 'kirocliReason' | 'vm'>;
  eligible: boolean;
}

function confirmed(value: unknown): value is Exclude<KiroCredentialState, 'unknown'> {
  return value === 'ok' || value === 'quota' || value === 'missing' || value === 'disabled';
}

/** 原址核验结果不公开；上次确认值只供展示，不能替代当前凭据或影响委派。 */
export function kiroProjection(runtime: KiroRuntime | undefined, selectable: boolean, now = Date.now()): KiroProjection {
  if (runtime?.vm) {
    const { loggedIn } = runtime.vm;
    return { fields: { proxy: 'stopped', credential: 'unknown', vm: true, kirocli: loggedIn, ...(!loggedIn && { kirocliReason: '还没有登录' }) },
      eligible: selectable && loggedIn };
  }
  const proxy = runtime?.proxy;
  const credential = runtime?.credential;
  const fields: KiroProjection['fields'] = {
    proxy: proxy === 'ready' || proxy === 'starting' || proxy === 'failed' ? proxy : 'stopped',
    credential: proxy === 'ready' && confirmed(credential) ? credential : 'unknown',
  };
  if (!runtime) return { fields, eligible: false };
  const verified = runtime.legacy === false;
  if (proxy === 'ready' && verified && credential === 'unknown' && runtime.lastCredential) {
    const { state, at } = runtime.lastCredential;
    if (confirmed(state) && Number.isSafeInteger(at) && at > 0 && at <= now) fields.lastCredential = { state, at };
  }
  if (runtime.kirocliInstalled !== true) fields.kirocliReason = KIROCLI_NOT_INSTALLED;
  else if (runtime.legacy === true) fields.kirocliReason = '旧版独立端口账号：重新登录后才能用于 Kiro CLI';
  else if (fields.credential === 'missing') fields.kirocliReason = 'Kiro 账号凭据缺失';
  else if (fields.credential === 'disabled') fields.kirocliReason = 'Kiro 账号凭据已停用';
  if (fields.kirocliReason) {
    fields.kirocli = false;
    return { fields, eligible: false };
  }
  if (verified && fields.credential !== 'unknown') {
    fields.kirocli = true;
    if (fields.credential === 'quota') fields.kirocliReason = '本月额度已用完';
  }
  // 已核验的非旧版账号即使代理尚未就绪，也可沿用旧 CLI 候选，不冒充已确认可用。
  return { fields, eligible: selectable && verified };
}

export function filterRunnableAccounts(
  accounts: SubagentAccountOption[],
  available: (backend: DelegateBackendId, id: string) => boolean,
): SubagentAccountOption[] {
  return accounts.filter(a => available(a.backend, a.id));
}
