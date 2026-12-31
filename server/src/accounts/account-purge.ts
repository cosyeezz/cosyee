import fs from 'node:fs';
import path from 'node:path';
import { isAccountFamily, type AccountPurgeRequest } from '@cosyee/shared';
import { baseClaudeHome, baseCodexHome, codexDefaultAccountHome, kirocliHomeRoot, subagentAccountsRoot } from '../paths.js';
import type { AccountDatabase, AccountKey, AccountRecord } from './database.js';
import { API_FILE } from './api-config.js';
import { cleanupRequirement } from './sources/claude.js';
import { accountSource } from './sources/index.js';
import { SHARED_DIRS } from './links.js';

export function validatePurgeRequest(raw: unknown): AccountPurgeRequest {
  const invalid = new Error('清理账号需要明确确认');
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw invalid;
  const proto = Object.getPrototypeOf(raw);
  if ((proto !== Object.prototype && proto !== null) || Reflect.ownKeys(raw).length !== 3 || 'force' in raw) throw invalid;
  const field = (name: string) => {
    const own = Object.getOwnPropertyDescriptor(raw, name);
    return own?.enumerable ? own.value : undefined;
  };
  const family = field('family'), id = field('id'), confirm = field('confirm');
  // 与 account-migration.accountId 同口径，不引入迁移或服务运行时。
  if (!isAccountFamily(family) || typeof id !== 'string' || !/^[a-z0-9]{4,32}$/.test(id)
    || id === 'default' || confirm !== 'purge') throw invalid;
  return { family, id, confirm };
}

function safe(ok: unknown): asserts ok {
  if (!ok) throw new Error('无法确认账号目录可安全清理');
}

const windows = process.platform === 'win32';
function checkName(name: string): void {
  safe(name && name !== '.' && name !== '..' && !name.includes('\ufffd'));
  if (windows) safe(!/[<>:"|?*\x00-\x1f]|[. ]$|^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(name));
}

function absolute(input: string): string {
  safe(typeof input === 'string' && path.isAbsolute(input) && !input.includes('\0'));
  const drive = path.parse(input).root;
  if (windows) safe(/^[a-z]:[\\/]$/i.test(drive));
  for (const part of input.slice(drive.length).split(windows ? /[\\/]/ : '/')) {
    if (part) checkName(part);
  }
  return path.resolve(input);
}

function statEntry(file: string): fs.BigIntStats | undefined {
  try {
    return fs.lstatSync(file, { bigint: true });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
  }
}

function checkDirectory(dir: string, stat: fs.BigIntStats): void {
  safe(stat.isDirectory() && !stat.isSymbolicLink() && fs.realpathSync.native(dir) === dir);
}

function overlaps(a: string, b: string): boolean {
  const left = a.normalize().toUpperCase(), right = b.normalize().toUpperCase();
  return left === right || left.startsWith(path.join(right, path.sep)) || right.startsWith(path.join(left, path.sep));
}

// 保留路径的末段可能还未创建。核实最长已有前缀，断链、权限错误等必须上抛。
function checkProtected(dir: string, reserved: string): void {
  let existing = absolute(reserved);
  safe(!overlaps(dir, existing));
  const missing: string[] = [];
  let entry = statEntry(existing);
  while (!entry) {
    const parent = path.dirname(existing);
    safe(parent !== existing);
    missing.push(path.basename(existing));
    existing = parent;
    entry = statEntry(existing);
  }
  const real = fs.realpathSync.native(existing);
  safe(entry.isDirectory() || (entry.isSymbolicLink() && fs.statSync(real).isDirectory()));
  safe(!overlaps(dir, path.join(real, ...missing.reverse())));
}

function inspectDirectory(dir: string, root: string, protectedDirs: readonly string[]) {
  const base = absolute(root), target = absolute(dir);
  const drive = path.parse(base).root;
  safe(base !== drive && path.dirname(target) === base && Array.isArray(protectedDirs));
  // 即便别名最终又指回同一目录，也不能穿过根或其祖先上的链接。
  let current = drive;
  for (const part of base.slice(drive.length).split(path.sep).slice(0, -1)) {
    current = path.join(current, part);
    const stat = fs.lstatSync(current);
    safe(stat.isDirectory() && !stat.isSymbolicLink());
  }
  const parent = fs.lstatSync(base, { bigint: true });
  checkDirectory(base, parent);
  const entry = statEntry(target);
  if (entry) {
    checkDirectory(target, entry);
    safe(entry.dev === parent.dev && entry.ino !== parent.ino);
  }
  for (const name of ['default', 'shared']) checkProtected(target, path.join(base, name));
  for (const reserved of protectedDirs) checkProtected(target, reserved);
  return { target, parent, entry };
}

const transientReadCodes = new Set(['EBUSY', 'EACCES', 'EPERM', 'EINTR', 'EAGAIN', 'EIO', 'EMFILE', 'ENFILE']);

function filesystemCode(error: unknown): string | undefined {
  const e = error as NodeJS.ErrnoException;
  if (typeof e?.code === 'string' && (e.path !== undefined || e.syscall !== undefined)) return e.code;
}

function localCleanup<T>(fn: () => T): T {
  try {
    return fn();
  } catch (error) {
    const code = filesystemCode(error);
    if (code === undefined) throw error;
    const sanitized: NodeJS.ErrnoException = new Error('账号目录清理失败，请重试');
    delete sanitized.stack;
    if (code === 'ENOTEMPTY' || transientReadCodes.has(code)) sanitized.code = code;
    throw sanitized;
  }
}

function verifyDirectory(dir: string, expected: fs.BigIntStats): fs.BigIntStats {
  const current = fs.lstatSync(dir, { bigint: true });
  safe(sameEntry(current, expected));
  checkDirectory(dir, current);
  return current;
}

function unchanged(a: fs.BigIntStats, b: fs.BigIntStats): boolean {
  return sameEntry(a, b) && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

// 只解开目录内部的链接。Kiro 每层固定待删条目的身份，保留项只适用于最外层。
function removeContents(dir: string, device: bigint, verify?: () => fs.BigIntStats, keep?: string): void {
  const before = verify?.();
  const names = fs.readdirSync(dir);
  if (verify && before) safe(unchanged(before, verify()));
  if (keep !== undefined) safe(names.includes(keep));
  const entries = verify && names.map(name => {
    checkName(name);
    return fs.lstatSync(path.join(dir, name), { bigint: true });
  });
  if (verify && before) safe(unchanged(before, verify()));
  for (let i = 0; i < names.length; i++) {
    const name = names[i];
    if (name === keep) continue;
    if (!entries) checkName(name);
    const child = path.join(dir, name);
    verify?.();
    const stat = fs.lstatSync(child, { bigint: true });
    if (entries) safe(unchanged(entries[i], stat));
    if (stat.isSymbolicLink()) {
      fs.unlinkSync(child);
    } else if (stat.isDirectory()) {
      safe(stat.dev === device);
      checkDirectory(child, stat);
      removeContents(child, device, verify && (() => {
        verify();
        return verifyDirectory(child, stat);
      }));
    } else {
      safe(stat.isFile());
      fs.unlinkSync(child);
    }
  }
  if (keep !== undefined) return;
  verify?.();
  fs.rmdirSync(dir);
}

function verifyOwnerFile(stat: fs.BigIntStats, original?: fs.BigIntStats): void {
  safe(stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1n && stat.ino !== 0n);
  if (original) safe(unchanged(stat, original) && stat.size === original.size);
}

// 只在原目录仍为空且仍持有原墓碑时补偿。独占创建后再次核实新句柄，绝不按路径覆盖写。
function restoreOwnerFile(dir: string, name: string, bytes: Buffer, recheck: () => void, verifyRoot: () => void): void {
  const file = path.join(dir, name);
  recheck();
  safe(fs.readdirSync(dir).length === 0 && !statEntry(file));
  verifyRoot();
  const fd = fs.openSync(file, 'wx', 0o600);
  try {
    recheck();
    const names = fs.readdirSync(dir);
    safe(names.length === 1 && names[0] === name);
    const created = fs.fstatSync(fd, { bigint: true });
    verifyOwnerFile(created);
    safe(created.size === 0n);
    verifyRoot();
    verifyOwnerFile(fs.lstatSync(file, { bigint: true }), created);
    fs.writeFileSync(fd, bytes);
    const written = fs.fstatSync(fd, { bigint: true });
    safe(written.size === BigInt(bytes.length));
    verifyOwnerFile(fs.lstatSync(file, { bigint: true }), written);
  } finally {
    fs.closeSync(fd);
  }
}

// cleanupRemoved 已确认外部归属。此处只把同一个根配置留到最后，不以文件名或空目录推断归属。
function removeKiroDirectory(
  dir: string, parent: fs.BigIntStats, entry: fs.BigIntStats, owner: fs.BigIntStats,
  held: () => boolean, recheck: () => void,
): void {
  const names = fs.readdirSync(dir).filter(name => (windows ? name.toLowerCase() : name) === API_FILE);
  safe(names.length === 1);
  const name = names[0];
  const file = path.join(dir, name);
  const verifyRoot = () => {
    safe(held() === true);
    verifyDirectory(path.dirname(dir), parent);
    return verifyDirectory(dir, entry);
  };
  const verify = () => {
    const current = verifyRoot();
    verifyOwnerFile(fs.lstatSync(file, { bigint: true }), owner);
    return current;
  };
  safe(unchanged(entry, verify()));
  removeContents(dir, entry.dev, verify, name);
  recheck();
  verify();
  // 不复制到临时文件、状态或数据库。
  const bytes = Buffer.alloc(Number(owner.size));
  try {
    const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    try {
      verifyOwnerFile(fs.fstatSync(fd, { bigint: true }), owner);
      verify();
      for (let offset = 0; offset < bytes.length;) {
        const n = fs.readSync(fd, bytes, offset, bytes.length - offset, offset);
        safe(n > 0);
        offset += n;
      }
      verifyOwnerFile(fs.fstatSync(fd, { bigint: true }), owner);
    } finally {
      fs.closeSync(fd);
    }
    recheck();
    const remaining = fs.readdirSync(dir);
    safe(remaining.length === 1 && remaining[0] === name);
    verify();
    fs.unlinkSync(file);
    let removing = false;
    try {
      recheck();
      safe(fs.readdirSync(dir).length === 0);
      verifyRoot();
      removing = true;
      fs.rmdirSync(dir);
    } catch (error) {
      // 复核只允许因瞬态读错而重新核实补偿条件。已发现的安全冲突不能靠再次读取消除。
      if (!removing && !transientReadCodes.has(filesystemCode(error) ?? '')) throw error;
      restoreOwnerFile(dir, name, bytes, recheck, verifyRoot);
      throw error;
    }
  } finally {
    bytes.fill(0);
  }
}

/** root 和全部默认、共享、保留及其他账号目录由可信调用方提供，调用期间须独占目录树。 */
export function purgeAccountDirectory(dir: string, root: string, protectedDirs: readonly string[]): void {
  const { target, entry } = inspectDirectory(dir, root, protectedDirs);
  if (entry) removeContents(target, entry.dev);
  safe(!statEntry(target));
}

export interface PurgeProtection {
  running: boolean;
  loggingIn: boolean;
  shared: boolean;
  sourceBound: boolean;
  ownsDirectory: boolean;
  /** 当前族实际拥有的根，不能从待删的 dir 反推。 */
  root: string;
  /** 调用方另需保护的本机、共享或服务保留路径，空列表也须显式提供。 */
  protectedDirs: readonly string[];
  /** none 须确认无外部资源。localOnly 仅供已证明自有目录的 CodeBuddy 源和代理，禁止外部注销。 */
  external: 'none' | 'localOnly' | 'owned' | 'unknown';
}

export interface AccountPurgeDeps {
  /** 同库账号共享进程内的清理占用。未指定时沿用按族和 ID 互斥。 */
  readonly db?: AccountDatabase;
  /** 与启动、登录、恢复、重绑及目录分配共用的独占权，跨 await 保持，不能依赖 SQL 事务。 */
  tryAcquire(key: Readonly<AccountKey>): { held(): boolean; release(): void } | null;
  read(key: Readonly<AccountKey>): AccountRecord | 'reserved' | null;
  inspect(record: Readonly<AccountRecord>): PurgeProtection;
  /** 每步副作用前调用 recheck。必须幂等，逐项核实已清理或已不存在，不能吞错。 */
  cleanupExternal?(record: Readonly<AccountRecord>, recheck: () => void): Promise<'clean' | 'retry'>;
  /** 同步按原墓碑和代次条件提交，永久占用 (family,id)，此后 read 返回 reserved。 */
  completeAndReserveId(record: Readonly<AccountRecord>): boolean;
}

const purging = new Set<string>();

export interface AccountUseLease {
  /** 取得占用时的账号代次，后续停用或恢复不改变此值。 */
  readonly generation?: number;
  release(): void;
}
type AccountUseKind = 'operation' | 'collection';
// 代次变化只能阻止旧结果写回。旧任务可能仍持有目录，必须等它自己释放。
const uses = new Map<string, Record<AccountUseKind, number>>();

function purgeTag(key: AccountKey, db?: AccountDatabase): string {
  return (db?.migrationId ?? '') + ':' + key.family + ':' + key.id;
}

function isPurging(db: AccountDatabase, key: AccountKey): boolean {
  return purging.has(purgeTag(key, db)) || purging.has(purgeTag(key));
}

/** 只用于清理互斥，允许新分配、尚未登记的目录。启动已有账号必须取得使用租约。 */
export function assertAccountAvailable(db: AccountDatabase, key: AccountKey): void {
  if (isPurging(db, key)) throw new Error('该账号正在清理');
}

/** 普通移除检查 operation。彻底清理还须等已发出取消信号的 collection 真正退场。 */
export function accountUseCount(db: AccountDatabase, key: AccountKey, kind?: AccountUseKind): number {
  const counts = uses.get(purgeTag(key, db));
  if (!counts) return 0;
  return kind === undefined ? counts.operation + counts.collection : counts[kind];
}

/** 同步取得占用，跨 await 持有，在任务实际结束的 finally 中释放。 */
export function acquireAccountUse(
  db: AccountDatabase, key: AccountKey, kind: AccountUseKind = 'operation',
): AccountUseLease | null {
  if (kind !== 'operation' && kind !== 'collection') return null;
  return acquireUse(db, key, kind);
}

/** 仅供已登记账号的手工连通性测试。采集、自动探测、启动、委派和登录仍用常规入口。 */
export function acquireAccountDiagnosticUse(db: AccountDatabase, key: AccountKey): AccountUseLease | null {
  return acquireUse(db, key, 'diagnostic');
}

function acquireUse(
  db: AccountDatabase, key: AccountKey, purpose: AccountUseKind | 'diagnostic',
): AccountUseLease | null {
  if (!db.migrationId || isPurging(db, key)) return null;
  let row: AccountRecord | undefined;
  try {
    row = db.get(key);
  } catch {
    return null;
  }
  if (!row || row.family !== key.family || row.id !== key.id || row.removedAt !== null
    || row.hiddenIdentity !== undefined) return null;
  if (row.disabled !== false && !(purpose === 'diagnostic' && row.disabled === true)) return null;

  const kind = purpose === 'diagnostic' ? 'operation' : purpose;
  const tag = purgeTag(key, db);
  const counts = uses.get(tag) ?? { operation: 0, collection: 0 };
  counts[kind]++;
  uses.set(tag, counts);
  let released = false;
  return {
    generation: row.generation,
    release() {
      if (released) return;
      released = true;
      counts[kind]--;
      if (!counts.operation && !counts.collection) uses.delete(tag);
    },
  };
}

export type AccountPurgeServices = Pick<AccountPurgeDeps, 'inspect' | 'cleanupExternal'>;

/** 同库多连接按 migrationId 互斥。保留目录只在明确清理时展开，每次重新核实跨族引用。 */
export function createAccountPurge(db: AccountDatabase, deps: AccountPurgeServices): (raw: unknown) => Promise<void> {
  return raw => purgeAccount(raw, {
    db,
    tryAcquire() {
      // purgeAccount 已登记进程内占用。释放时同时让外部步骤持有的复核函数失效。
      let held = true;
      return { held: () => held, release: () => { held = false; } };
    },
    read(key) {
      return db.get(key) ?? (db.hasReservedId(key) ? 'reserved' : null);
    },
    inspect(record) {
      const state = deps.inspect(record);
      safe(Array.isArray(state.protectedDirs));
      const base = baseClaudeHome();
      const protectedDirs = new Set([
        ...state.protectedDirs, base, baseCodexHome(), codexDefaultAccountHome(),
        subagentAccountsRoot(), kirocliHomeRoot(),
      ]);
      // 基础目录的共享项本身也可能通过 junction 指向外部。
      for (const name of SHARED_DIRS) protectedDirs.add(path.join(base, name));
      let found = false;
      const { checkReference } = accountSource(record.family);
      for (const other of db.snapshot(true).accounts) {
        if (other.family === record.family && other.id === record.id) {
          found = other.generation === record.generation && other.removedAt === record.removedAt && other.dir === record.dir;
          continue;
        }
        if (other.dir !== null) protectedDirs.add(other.dir);
        else safe(other.id === 'default' || !!other.guest);
        checkReference?.(record, other);
      }
      if (!found) throw new Error('清理期间账号或目录发生变化');
      return { ...state, protectedDirs: [...protectedDirs] };
    },
    cleanupExternal: deps.cleanupExternal?.bind(deps),
    completeAndReserveId({ family, id, generation }) {
      return db.write([{ op: 'purge', key: { family, id }, generation }]) !== null;
    },
  });
}

function sameEntry(a?: fs.BigIntStats, b?: fs.BigIntStats): boolean {
  return a?.dev === b?.dev && a?.ino === b?.ino && a?.birthtimeNs === b?.birthtimeNs;
}

function allowsCleanup(row: AccountRecord, state: PurgeProtection): boolean {
  const required = cleanupRequirement(row);
  if (required === 'reject') return false;
  if (required === 'owned') return state.external === 'owned';
  if (required === 'localOnly') {
    return state.external === 'localOnly' && !!row.dir
      && absolute(row.dir) === path.join(absolute(state.root), row.id);
  }
  return state.external === 'none' || state.external === 'owned';
}

/** 失败保留墓碑，下一次手动确认从头复核。外部清理和目录删除均在最终提交之前。 */
export async function purgeAccount(raw: unknown, deps: AccountPurgeDeps): Promise<void> {
  const { family, id } = validatePurgeRequest(raw);
  const key = Object.freeze({ family, id });
  const tag = purgeTag(key, deps.db);
  if (deps.db) {
    assertAccountAvailable(deps.db, key);
    if (accountUseCount(deps.db, key)) throw new Error('该账号仍被占用');
  } else {
    // 旧注入接口没有库标识，不能借此绕过同名账号的占用。
    for (const active of purging) if (active.endsWith(tag)) throw new Error('该账号正在清理');
    for (const active of uses.keys()) if (active.endsWith(tag)) throw new Error('该账号仍被占用');
  }
  purging.add(tag);
  try {
    const lease = deps.tryAcquire(key);
    if (!lease) throw new Error('该账号仍被占用');
    try {
      const guest = deps.db?.get(key);
      if (guest?.guest) {
        const state = deps.inspect(guest);
        if (guest.removedAt === null || guest.dir !== null || guest.guest.accountId !== id || guest.guest.vmId !== guest.vmId
          || state.running || state.loggingIn || state.sourceBound || state.shared || !lease.held()) throw new Error('账号仍受保护');
        const { guestSessionRoot, guestSessionMounts } = await import('./guestSessions.js');
        const sessionRoot = guestSessionRoot(guest.guest);
        const mounts = await guestSessionMounts(guest.guest);
        if (!lease.held() || deps.db?.get(key)?.generation !== guest.generation) throw new Error('账号仍受保护');
        for (const mount of mounts) {
          const parent = guest.guest.engine === 'codebuddy' ? path.join(sessionRoot, '.codebuddy') : sessionRoot;
          if (statEntry(sessionRoot) && statEntry(parent)) purgeAccountDirectory(mount.host, parent, []);
        }
        // remove already enqueued the guest purge. Reserving the ID must not cancel that intent.
        if (!deps.completeAndReserveId(guest)) throw new Error('账号清理失败');
        return;
      }
      function check() {
        if (lease?.held() !== true) throw new Error('该账号已失去清理占用');
        const row = deps.read(key);
        if (!row || row === 'reserved' || row.family !== family || row.id !== id || !row.dir
          || row.removedAt === null || !Number.isSafeInteger(row.removedAt) || row.removedAt < 0
          || !Number.isSafeInteger(row.generation) || row.generation < 1) throw new Error('账号不处于可清理的软移除状态');
        const state = deps.inspect(row);
        if (state.running !== false || state.loggingIn !== false
          || state.shared !== false || state.sourceBound !== false || state.ownsDirectory !== true
          || !allowsCleanup(row, state)) {
          throw new Error('账号仍受保护或资源归属不明');
        }
        const directory = inspectDirectory(row.dir, state.root, state.protectedDirs);
        return { row, state, directory };
      }

      const initial = check();
      // 读取方可以复用可变对象，不能跨异步边界拿同一个引用比较。
      const expected = structuredClone(initial.row);
      const root = initial.state.root, external = initial.state.external;
      function recheck(afterRemoval = false) {
        const { row, state, directory } = check();
        if (row.generation !== expected.generation || row.removedAt !== expected.removedAt
          || row.createdAt !== expected.createdAt || row.dir !== expected.dir || row.source !== expected.source
          || row.api?.kind !== expected.api?.kind || row.api?.codebuddyAccountId !== expected.api?.codebuddyAccountId
          || row.identityHash !== expected.identityHash
          || state.root !== root || state.external !== external || !sameEntry(initial.directory.parent, directory.parent)
          || (afterRemoval ? !!directory.entry : !sameEntry(initial.directory.entry, directory.entry))) {
          throw new Error('清理期间账号或目录发生变化');
        }
        return directory;
      }

      let directory = initial.directory;
      const kiro = external === 'owned' && expected.api?.kind === 'kiro' ? directory.entry : undefined;
      const file = path.join(directory.target, API_FILE);
      const owner = kiro && localCleanup(() => statEntry(file));
      if (kiro && owner) {
        verifyOwnerFile(owner);
        // 在产生任何副作用前限制补偿所需的内存。
        safe(owner.dev === kiro.dev && owner.size > 0n && owner.size <= 4n * 1024n * 1024n);
      }
      function checkExternal() {
        const current = recheck();
        if (kiro) {
          const stat = statEntry(file);
          // 未使用私有配置的注入方沿用原约定。生产 cleanupRemoved 仍须自行证明所有权。
          if (owner) {
            safe(stat && current.entry && unchanged(kiro, current.entry));
            verifyOwnerFile(stat, owner);
          } else safe(!stat);
        }
        return current;
      }
      if (external === 'owned') {
        if (!deps.cleanupExternal || await deps.cleanupExternal(structuredClone(expected), () => { checkExternal(); }) !== 'clean') {
          throw new Error('外部资源尚未确认清理，可重试');
        }
        directory = localCleanup(checkExternal);
      }
      localCleanup(() => {
        const { target, parent, entry } = directory;
        if (!entry) return;
        if (owner) removeKiroDirectory(target, parent, entry, owner, () => lease.held(), recheck);
        else removeContents(target, entry.dev);
      });
      recheck(true);
      if (deps.completeAndReserveId(expected) !== true || deps.read(key) !== 'reserved') {
        throw new Error('清理未提交或账号 ID 未保留');
      }
    } finally {
      lease.release();
    }
  } finally {
    purging.delete(tag);
  }
}
