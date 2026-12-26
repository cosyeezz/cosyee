import {
  DIRECT_NAMESPACE_ID, isAccountFamily, type AccountFamily, type AccountRef,
} from '@cosyee/shared';
import { fault, type EgressBindings } from '../engine/contract.js';
import type { AccountDatabase, AccountKey, AccountRecord } from './database.js';
import { isIsolatedDir } from './isolated.js';
import { ROUTE_HOST_ONLY_ENGINES, type AccountPlace } from './route.js';

export type BackfillCategory = 'claude' | 'kiro' | 'agy' | 'codex' | 'pi' | 'dsh' | 'codebuddy';

export interface BackfillCounts {
  host: number;
  vm: number;
  unset: number;
  skipped: number;
}

export interface BackfillSummary {
  updated: number;
  byCategory: Record<BackfillCategory, BackfillCounts>;
}

export interface BackfillPlacesOptions {
  db: AccountDatabase;
  /** 网络拓扑绑定；配置损坏读不出时传 undefined，不猜测非隔离账号为本机 */
  bindings?: Pick<EgressBindings, 'namespaceOf'>;
  /** 历史全局运行位置设置：'direct'、'wsl2' 或无记录（undefined） */
  oldPlacement?: 'direct' | 'wsl2';
  /** 仅按类型和数量输出一行摘要日志，不含账号编号 */
  log?: (line: string) => void;
}

const CATEGORIES: readonly BackfillCategory[] = ['claude', 'kiro', 'agy', 'codex', 'pi', 'dsh', 'codebuddy'];
const ISOLATED_DIR_TYPE: Partial<Record<BackfillCategory, string>> = {
  claude: 'claude',
  kiro: 'kirocli',
  agy: 'agy',
};
const BINDING_TYPES_BY_CATEGORY: Partial<Record<BackfillCategory, readonly string[]>> = {
  kiro: ['claude', 'kirocli'],
};
const DEFAULT_HOST_FAMILIES: ReadonlySet<AccountFamily> = new Set(['claude']);
const REF_TYPE_ALIAS: Readonly<Record<string, AccountFamily>> = {
  kirocli: 'claude',
};
const FAMILY_EXTRA_REF_TYPES: Partial<Record<AccountFamily, readonly string[]>> = {
  claude: ['kirocli'],
};

function categoryOf(row: AccountRecord): BackfillCategory {
  if (row.api?.kind === 'kiro') return 'kiro';
  return row.family;
}

function isIsolatedForCategory(row: AccountRecord, category: BackfillCategory): boolean {
  const dirType = ISOLATED_DIR_TYPE[category];
  return !!dirType && !!row.dir && isIsolatedDir(row.dir, dirType);
}

type BindingState = 'none' | 'direct' | 'node' | 'unreadable';

function bindingStateOf(
  row: AccountRecord,
  category: BackfillCategory,
  bindings: Pick<EgressBindings, 'namespaceOf'> | undefined,
): BindingState {
  if (!bindings) return 'unreadable';
  const types = BINDING_TYPES_BY_CATEGORY[category] ?? [row.family];
  let sawDirect = false;
  for (const type of types) {
    let ns: string | null;
    try {
      ns = bindings.namespaceOf({ machine: 'local', type, accountId: row.id });
    } catch {
      return 'unreadable';
    }
    if (ns && ns !== DIRECT_NAMESPACE_ID) return 'node';
    if (ns === DIRECT_NAMESPACE_ID) sawDirect = true;
  }
  return sawDirect ? 'direct' : 'none';
}

function decidePlace(
  row: AccountRecord,
  category: BackfillCategory,
  bindings: Pick<EgressBindings, 'namespaceOf'> | undefined,
  oldPlacement: 'direct' | 'wsl2' | undefined,
): AccountPlace | null {
  // 1. 隔离目录（仅 Claude / Agy / Kiro）→ vm；登录态就在那里。
  if (!ROUTE_HOST_ONLY_ENGINES.has(category) && isIsolatedForCategory(row, category)) {
    return 'vm';
  }
  // 2. 其余目录（以及只能本机的四类引擎）绝不填 vm；检查是否绑了节点避免暴露本机网络。
  const binding = bindingStateOf(row, category, bindings);
  if (binding === 'unreadable' || binding === 'node') return null;
  if (binding === 'direct') return 'host';
  // 3. 无绑定：默认 Claude 账号按本机处理；原来 wsl2 模式下未选网络的账号本来就不能运行，留空。
  if (row.id === 'default' && DEFAULT_HOST_FAMILIES.has(row.family)) return 'host';
  if (oldPlacement === 'wsl2') return null;
  return 'host';
}

/**
 * 首次填充历史账号的运行位置（place）。
 * - 账号库打开后、任何 resolve 之前调用；
 * - 仅填补 place 为空的未移除账号，经 AccountDatabase.seedPlaces 保证幂等、不改用户已选值；
 * - 仅按类型和数量输出一行摘要日志，不写账号编号。
 */
export function backfillAccountPlaces(options: BackfillPlacesOptions): BackfillSummary {
  const { db, bindings, oldPlacement, log = line => console.info(line) } = options;
  const byCategory = Object.fromEntries(
    CATEGORIES.map(c => [c, { host: 0, vm: 0, unset: 0, skipped: 0 }]),
  ) as Record<BackfillCategory, BackfillCounts>;

  const entries: { key: AccountKey; place: AccountPlace }[] = [];
  for (const row of db.snapshot().accounts) {
    if (row.removedAt !== null) continue;
    const category = categoryOf(row);
    const counts = byCategory[category];
    if (row.place !== undefined) {
      counts.skipped += 1;
      continue;
    }
    const decided = decidePlace(row, category, bindings, oldPlacement);
    if (decided === null) {
      counts.unset += 1;
      continue;
    }
    entries.push({ key: { family: row.family, id: row.id }, place: decided });
    if (decided === 'host') counts.host += 1;
    else counts.vm += 1;
  }

  const commit = entries.length ? db.seedPlaces(entries) : null;
  const updated = commit?.places?.length ?? 0;

  const parts: string[] = [];
  for (const category of CATEGORIES) {
    const c = byCategory[category];
    if (c.host || c.vm || c.unset) {
      parts.push(`${category}(host=${c.host},vm=${c.vm},unset=${c.unset})`);
    }
  }
  if (parts.length) {
    log(`[accounts] 首次运行位置填充: ${parts.join(', ')}`);
  }

  return { updated, byCategory };
}

/** 将 AccountRef.type 映射到账号表 family（kirocli 共用 claude 表的 kiro 行）。 */
export function accountFamilyOfRefType(type: string): AccountFamily | null {
  if (Object.prototype.hasOwnProperty.call(REF_TYPE_ALIAS, type)) return REF_TYPE_ALIAS[type]!;
  return isAccountFamily(type) ? type : null;
}

/**
 * 构造传给 RouteResolver 的账号位置数据源（懒读 AccountDatabase，订阅 places 变更）。
 * - 账号库未打开或读取抛错时，显式抛出“账号位置暂时读不出”，绝不吞成 undefined（避免默认 Claude 落到本机或误报账号不存在）。
 * - 账号库打开前注册的 onPlaceChange 会暂存，待库打开后调用 attach()（或后续订阅触发时）自动补挂。
 */
export function accountPlacesSource(
  getDb: () => AccountDatabase | null | undefined,
  machine = 'local',
): {
  placeOf(ref: AccountRef): AccountPlace | null | undefined;
  onPlaceChange(cb: (refs: AccountRef[]) => void): () => void;
  attach(): void;
} {
  const listeners = new Set<(refs: AccountRef[]) => void>();
  let attachedDb: AccountDatabase | null = null;
  let unsubDb: (() => void) | null = null;

  function tryGetDb(): AccountDatabase | null {
    try {
      return getDb() ?? null;
    } catch {
      return null;
    }
  }

  function attach(): void {
    if (!listeners.size) return;
    const db = tryGetDb();
    if (!db || db === attachedDb) return;
    unsubDb?.();
    attachedDb = db;
    unsubDb = db.subscribe(commit => {
      if (!commit.places?.length) return;
      const refs: AccountRef[] = [];
      for (const key of commit.places) {
        refs.push({ machine, type: key.family, accountId: key.id });
        for (const extraType of FAMILY_EXTRA_REF_TYPES[key.family] ?? []) {
          refs.push({ machine, type: extraType, accountId: key.id });
        }
      }
      for (const cb of [...listeners]) {
        try { cb(refs); } catch { /* 单个监听者异常不影响其他监听者 */ }
      }
    });
  }

  return {
    placeOf(ref) {
      if (ref.machine !== machine) return undefined;
      const family = accountFamilyOfRefType(ref.type);
      if (!family) return undefined;
      let db: AccountDatabase | null | undefined;
      try {
        db = getDb();
      } catch (err) {
        throw fault('ACCOUNT_UNAVAILABLE', '账号位置暂时读不出', { cause: err });
      }
      if (!db) {
        throw fault('ACCOUNT_UNAVAILABLE', '账号位置暂时读不出');
      }
      try {
        return db.placeOf({ family, id: ref.accountId });
      } catch (err) {
        throw fault('ACCOUNT_UNAVAILABLE', '账号位置暂时读不出', { cause: err });
      }
    },
    onPlaceChange(cb) {
      listeners.add(cb);
      attach();
      return () => {
        listeners.delete(cb);
        if (!listeners.size) {
          unsubDb?.();
          unsubDb = null;
          attachedDb = null;
        }
      };
    },
    attach,
  };
}
