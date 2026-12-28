import {
  ACCOUNT_KIND_ENGINE, ACCOUNT_KINDS, DIRECT_NAMESPACE_ID, MAIN_ENGINE_IDS, familyForBackend, hasImplicitHostDefault,
  type AccountFamily, type AccountKind, type AccountRef,
} from '@cosyee/shared';
import { fault, type EgressBindings } from '../engine/contract.js';
import type { AccountDatabase, AccountKey, AccountRecord, NodeBindingStatus } from './database.js';
import { ownsVmDirectory } from './isolated.js';
import { kindOfRecord } from './record-kind.js';
import type { AccountPlace } from './route.js';

export type BackfillCategory = Exclude<AccountKind, 'api'>;

export interface BackfillCounts {
  host: number;
  vm: number;
  unset: number;
  unreadable: number;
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

const CATEGORIES = ACCOUNT_KINDS.filter(kind => kind !== 'api');

function categoryOf(row: { family: AccountFamily; api?: { kind: string } }): BackfillCategory {
  const kind = kindOfRecord(row);
  return kind === 'api' ? row.family : kind;
}

// 同族的旧绑定和引擎自己的绑定都要检查。
function bindingTypes(family: AccountFamily, category: BackfillCategory) {
  const engine = ACCOUNT_KIND_ENGINE[category];
  return engine === family ? [family] : [family, engine];
}

type BindingState = 'none' | 'direct' | 'node' | 'unreadable';
type PlaceDecision = AccountPlace | 'unset' | 'unreadable';

function bindingStateOf(
  row: AccountRecord,
  category: BackfillCategory,
  bindings: Pick<EgressBindings, 'namespaceOf'> | undefined,
  log: (line: string) => void,
): BindingState {
  if (!bindings) return 'unreadable';
  const types = bindingTypes(row.family, category);
  let sawDirect = false;
  for (const type of types) {
    let ns: string | null;
    try {
      ns = bindings.namespaceOf({ machine: 'local', type, accountId: row.id });
    } catch {
      log(`[accounts] 首次填充读取网络绑定失败，暂留空: type=${type} id=${row.id}`);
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
  log: (line: string) => void,
): PlaceDecision {
  if (ownsVmDirectory(category, row.dir)) return 'vm';
  // 其余目录检查是否绑了节点或读不出，避免暴露本机网络。
  const binding = bindingStateOf(row, category, bindings, log);
  if (binding === 'unreadable') return 'unreadable';
  if (binding === 'node') return 'unset';
  if (binding === 'direct') return 'host';
  // 无绑定：默认 Claude 账号按本机处理；原来 wsl2 模式下未选网络的账号本来就不能运行，留空。
  if (row.id === 'default' && hasImplicitHostDefault(row.family)) return 'host';
  if (oldPlacement === 'wsl2') return 'unset';
  return 'host';
}

/**
 * 构造新增非隔离账号的三态节点绑定检查器（没绑节点 / 绑了节点 / 读不出）：
 * - bindings 缺失（网络配置损坏或未加载）返回 'unreadable'，与首次填充一致留空待恢复后补填；
 * - 单个账号查询抛错时记一条可区分日志（仅含类型与账号编号），返回 'unreadable'。
 */
export function createNodeBindingChecker(
  bindings: Pick<EgressBindings, 'namespaceOf'> | undefined,
  log: (line: string) => void = line => console.warn(line),
): (family: AccountFamily, id: string, apiKind?: string) => NodeBindingStatus {
  return (family, id, apiKind) => {
    if (!bindings) return 'unreadable';
    const types = bindingTypes(family, categoryOf({ family, api: apiKind ? { kind: apiKind } : undefined }));
    for (const type of types) {
      try {
        const ns = bindings.namespaceOf({ machine: 'local', type, accountId: id });
        if (ns && ns !== DIRECT_NAMESPACE_ID) return 'node';
      } catch {
        log(`[accounts] 新增账号读取网络绑定失败，暂留空: type=${type} id=${id}`);
        return 'unreadable';
      }
    }
    return 'none';
  };
}

/**
 * 首次填充历史账号的运行位置（place）。
 * - 账号库打开后、任何 resolve 之前调用；
 * - 仅填补 place 为空的未移除账号，经 AccountDatabase.seedPlaces 保证幂等、不改用户已选值；
 * - 汇总日志仅按类型和数量统计（把读不出与未设置分开计数），单个账号读绑定抛错时单记一条仅含类型与编号的日志。
 */
export function backfillAccountPlaces(options: BackfillPlacesOptions): BackfillSummary {
  const { db, bindings, oldPlacement, log = line => console.info(line) } = options;
  const byCategory = Object.fromEntries(
    CATEGORIES.map(c => [c, { host: 0, vm: 0, unset: 0, unreadable: 0, skipped: 0 }]),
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
    const decided = decidePlace(row, category, bindings, oldPlacement, log);
    if (decided === 'unreadable') {
      counts.unreadable += 1;
      continue;
    }
    if (decided === 'unset') {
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
    if (c.host || c.vm || c.unset || c.unreadable) {
      parts.push(`${category}(host=${c.host},vm=${c.vm},unset=${c.unset},unreadable=${c.unreadable})`);
    }
  }
  if (parts.length) {
    log(`[accounts] 首次运行位置填充: ${parts.join(', ')}`);
  }

  return { updated, byCategory };
}

/** 将 AccountRef.type 映射到账号表 family（kirocli 共用 claude 表的 kiro 行）。 */
export function accountFamilyOfRefType(type: string): AccountFamily {
  const family = familyForBackend(type);
  if (!family) throw fault('UNSUPPORTED', '未登记的引擎类型');
  return family;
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
        for (const type of MAIN_ENGINE_IDS) {
          if (familyForBackend(type) === key.family) refs.push({ machine, type, accountId: key.id });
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
        return db.placeOf({ family, id: ref.accountId }, true);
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
