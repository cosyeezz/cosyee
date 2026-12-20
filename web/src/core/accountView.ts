import { DEFAULT_DELEGATE_MAX_RUNS } from '@cosyee/shared';
import type {
  AccountFamilyStates, AccountList, AccountQuota, AccountRow, AccountSnapshot, AgyAccountList,
  CodeBuddyAccountList, CodexAccountList, DshAccountList, PiAccountList,
} from '@cosyee/shared';

type AccountLists = {
  claude: AccountList;
  agy: AgyAccountList;
  codex: CodexAccountList;
  codebuddy: CodeBuddyAccountList;
  dsh: DshAccountList;
  pi: PiAccountList;
};

function familyState({ installed, duplicates }: AccountFamilyStates['agy']) {
  return { installed, duplicates, login: null };
}

// active 和 delegateDefault 为服务端下发的生效标记，切换时同帧替换新旧两行。
// delegateDefaults 只是用户偏好，不能用它覆盖生效值。
function common(row: AccountRow) {
  const { id, label, plan, active, delegateDefault, disabled, showInQuota, maxRuns } = row;
  // 快照记录生效上限，旧账号列表只用非默认值表示单账号覆盖。
  return { id, label, plan, active, delegateDefault, disabled, showInQuota,
    maxRuns: maxRuns === DEFAULT_DELEGATE_MAX_RUNS ? undefined : maxRuns };
}

function engine(row: AccountRow) {
  return {
    ...common(row), isDefault: row.isDefault, running: row.running ?? 0,
    loggedIn: row.login.status === 'unknown' ? null : row.login.status === 'loggedIn',
  };
}

type Row<K extends keyof AccountLists> = Extract<AccountRow, { family: K }>;
type Entry<K extends keyof AccountLists> = AccountLists[K]['list'][number];

function familyProjection<K extends keyof AccountLists>(family: K, project: (row: Row<K>) => Entry<K>) {
  const entries = new WeakMap<Row<K>, Entry<K>>();
  // 每份族元信息只保留最近的列表，避免持有历史快照。
  const previous = new WeakMap<AccountFamilyStates[K], AccountLists[K]>();
  return {
    entry(row: Row<K>): Entry<K> {
      let value = entries.get(row);
      if (!value) {
        value = project(row);
        entries.set(row, value);
      }
      return value;
    },
    reuse(snapshot: AccountSnapshot, next: AccountLists[K]): AccountLists[K] {
      const state = snapshot.families[family];
      const last = previous.get(state);
      if (last && last.list.length === next.list.length && last.list.every((item, i) => item === next.list[i])) {
        if (!('apiGroups' in last) || last.apiGroups === snapshot.apiGroups) return last;
        next.list = last.list;
      }
      previous.set(state, next);
      return next;
    },
  };
}

function createProjection(forDisplay: boolean) {
  const snapshots = new WeakMap<AccountSnapshot, AccountLists>();
  function quotaValue<T>(quota: AccountQuota<T>): T | null {
    return forDisplay || quota.status === 'ok' ? quota.value : null;
  }

  const claude = familyProjection('claude', (row) => {
    const { isDefault, name, subscribedAt, api, apiTag, kiro, codebuddy, modelMap, resetProbe, lastTest } = row;
    return {
      ...common(row), isDefault, loggedIn: row.login.status === 'loggedIn', name, subscribedAt,
      loginExpiresAt: row.login.expiresAt, apiTag, codebuddy, modelMap, resetProbe, lastTest,
      api: api && {
        baseUrl: api.origin ?? '', keyHint: '', authType: api.authType,
        followsGroup: api.followsGroup, models: api.models,
      },
      kiro: kiro && { ...kiro, error: null },
    };
  });
  const agy = familyProjection('agy', (row) => ({
    ...engine(row), email: row.email, quota: quotaValue(row.quota), resetProbe: row.resetProbe,
  }));
  const codex = familyProjection('codex', (row) => ({
    ...engine(row), email: row.email, authMode: row.authMode, planType: row.planType,
    quota: quotaValue(row.quota), resetProbe: row.resetProbe, lastTest: row.lastTest,
  }));
  const codebuddy = familyProjection('codebuddy', (row) => ({
    ...engine(row), nickname: row.nickname, source: row.source, lastTest: row.lastTest,
    quota: quotaValue(row.quota) ?? undefined, credits: quotaValue(row.credits) ?? undefined,
  }));
  const dsh = familyProjection('dsh', (row) => ({
    ...engine(row), email: row.email, authMode: row.authMode, baseUrl: row.origin,
    quota: quotaValue(row.quota), lastTest: row.lastTest,
  }));
  const pi = familyProjection('pi', (row) => ({
    ...common(row), loggedIn: row.login.status === 'loggedIn', running: row.running ?? 0,
    email: row.email, provider: row.provider, providerName: row.providerName,
    authType: row.authType, quota: null, lastTest: row.lastTest,
  }));

  return (snapshot: AccountSnapshot): AccountLists => {
    const cached = snapshots.get(snapshot);
    if (cached) return cached;
    const { families, apiGroups } = snapshot;
    const { duplicates, duplicateKinds, subagent } = families.claude;
    const lists: AccountLists = {
      claude: { list: [], login: null, duplicates, duplicateKinds, subagent, apiGroups },
      agy: { list: [], ...familyState(families.agy) },
      codex: { list: [], ...familyState(families.codex) },
      codebuddy: { list: [], ...familyState(families.codebuddy), localImport: families.codebuddy.localImport },
      dsh: { list: [], ...familyState(families.dsh) },
      pi: { list: [], ...familyState(families.pi) },
    };
    for (const row of snapshot.rows) {
      switch (row.family) {
        case 'claude': lists.claude.list.push(claude.entry(row)); break;
        case 'agy': lists.agy.list.push(agy.entry(row)); break;
        case 'codex': lists.codex.list.push(codex.entry(row)); break;
        case 'codebuddy': lists.codebuddy.list.push(codebuddy.entry(row)); break;
        case 'dsh': lists.dsh.list.push(dsh.entry(row)); break;
        case 'pi': lists.pi.list.push(pi.entry(row)); break;
      }
    }
    lists.claude = claude.reuse(snapshot, lists.claude);
    lists.agy = agy.reuse(snapshot, lists.agy);
    lists.codex = codex.reuse(snapshot, lists.codex);
    lists.codebuddy = codebuddy.reuse(snapshot, lists.codebuddy);
    lists.dsh = dsh.reuse(snapshot, lists.dsh);
    lists.pi = pi.reuse(snapshot, lists.pi);
    snapshots.set(snapshot, lists);
    return lists;
  };
}

const runtimeLists = createProjection(false);
const displayLists = createProjection(true);

/** 只读投影，输入快照及行需不可变。默认只返回 ok 额度；forDisplay 保留最近样本，
 * UI 需从同一快照的 quota / credits 读取 status、fetchedAt，不能用展示值做运行判断。
 * Claude 用量和 Kiro 余额直接读行的 quota。缺流程 id，login 为 null，unknown 在布尔字段降为 false，
 * running 缺省为 0。地址仅有 origin，不能回填编辑表单。 */
export function accountLists(
  snapshot: AccountSnapshot, options?: { forDisplay?: boolean },
): { readonly [K in keyof AccountLists]: Readonly<AccountLists[K]> } {
  return options?.forDisplay ? displayLists(snapshot) : runtimeLists(snapshot);
}
