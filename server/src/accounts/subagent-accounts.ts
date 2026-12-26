import {
  KIROCLI_NOT_INSTALLED, type AccountKiroInfo, type AccountRow, type DelegateBackendId, type KiroCredentialState, type SubagentAccountOption,
} from '../../../shared/src/protocol.js';

/** 只从已清洗的可见行取展示字段。默认标记由 Manager 在过滤后计算。 */
export function subagentOption(row: AccountRow): SubagentAccountOption | undefined {
  const { family, id, label, login } = row;
  if (row.place === null || row.disabled || login.status === 'loggedOut' || login.status === 'invalid') return;
  // 旧列表中 unknown 对应 null，只有 Claude、Pi 和本机默认必须确认登录。
  if ((family === 'claude' || family === 'pi' || row.isDefault) && login.status !== 'loggedIn') return;
  const fallback = row.isDefault ? '默认账号' : id;
  switch (family) {
    case 'claude':
      return {
        backend: family, id, label: label || row.name || fallback,
        group: row.kiro ? 'kiro' : row.api ? 'api' : 'claude',
      };
    case 'agy': case 'codex':
      return { backend: family, id, label: label || row.email || fallback, group: family };
    case 'codebuddy':
      return { backend: family, id, label: label || row.nickname || id, group: family };
    case 'dsh': {
      const custom = label.trim() && !unsafeSubagentText.test(label) ? label : undefined;
      let name = custom || (row.email && !unsafeSubagentText.test(row.email) ? row.email : null);
      if (!name && row.authMode === 'apiKey') {
        const url = row.origin && URL.canParse(row.origin) ? new URL(row.origin) : null;
        name = url && /^https?:$/.test(url.protocol) && url.origin === row.origin ? `API Key · ${url.host}` : 'API Key';
      }
      return { backend: family, id, label: name || id, group: family };
    }
    case 'pi':
      return {
        backend: family, id, label: label || row.email || row.providerName || id, group: family,
        subscription: row.authType === 'oauth',
      };
  }
}

/** 与 Manager.unsafeSubagentText 和共享补丁 display 同步，只作用于委派展示文本。 */
const unsafeSubagentText = /[\x00-\x1f\x7f/\\{}]|\b(?:bearer|password|token|secret|api[_-]?key|authorization)\s*[:= ]|\b(?:sk|ghp|cbk)[_-][\w-]{6,}|\b[A-Za-z]*Error:/i;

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

/** 虚拟机模式下 Claude 委派不依赖本机 CLI 安装。 */
export function claudeCliInstalledForSubagents(vmMode: boolean, localInstalled: boolean): boolean {
  return vmMode || localInstalled;
}

/** 虚拟机模式下在虚拟机内运行的后端展示不可用原因不取本机 CLI 缺失。 */
export function subagentUnavailableReason(
  id: DelegateBackendId,
  vmMode: boolean,
  envReason: string | undefined,
): string | undefined {
  return vmMode && (id === 'claude' || id === 'agy' || id === 'kirocli' || id === 'codex' || id === 'pi') ? undefined : envReason;
}

/** 虚拟机模式下子代理展示候选里的 Claude、Agy、Kiro 只保留独立目录的账号。 */
export function filterSubagentAccountsForMode(
  accounts: SubagentAccountOption[],
  vmMode: boolean,
  isIsolated: (id: string, type: 'claude' | 'agy' | 'kirocli') => boolean,
): SubagentAccountOption[] {
  if (!vmMode) return accounts;
  return accounts.filter(a => (a.backend !== 'claude' && a.backend !== 'agy' && a.backend !== 'kirocli') || isIsolated(a.id, a.backend));
}
