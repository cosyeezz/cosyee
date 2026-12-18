import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { link, mkdir, readdir, readFile, rename, rm, rmdir, stat, unlink, writeFile } from 'node:fs/promises';
import { hostname, uptime } from 'node:os';
import path from 'node:path';

export interface LockRecord {
  pid: number;
  /** 进程启动时间（Unix 毫秒），用来识别 pid 复用。 */
  startedAt: number;
  host: string;
  /** Linux 用 boot_id；其他平台记录原始启动时刻估算值（前缀:毫秒），按容差比较。 */
  boot: string;
  nonce: string;
  kind: string;
  damaged?: boolean;
}

export type LockProblem = 'held' | 'damaged' | 'invalid';

export class LockUnavailable extends Error {
  readonly reason: LockProblem;
  constructor(reason: LockProblem) {
    super('lock unavailable: ' + reason);
    this.name = 'LockUnavailable';
    this.reason = reason;
  }
}

export interface LockHandle {
  readonly record: LockRecord;
  release(): Promise<void>;
  markDamaged(): Promise<void>;
}

export interface LockOptions {
  /** 仅测试使用：在确认旧锁残留后、获取 `.reclaim` 守卫前插入确定性并发交错。 */
  afterStaleDecision?(file: string): Promise<void> | void;
  /** 仅测试使用：在确认旧守卫残留后、获取恢复目录锁前插入确定性并发交错。 */
  afterGuardStaleDecision?(file: string): Promise<void> | void;
  /** 仅测试使用：发布或取得 `.reclaim` 守卫后、开始清理残留锁前插入确定性并发交错。 */
  afterGuardAcquired?(file: string): Promise<void> | void;
  /** 仅测试使用：取得恢复目录锁 D 后、重读旧守卫前插入确定性并发交错。 */
  afterRecoveryAcquired?(file: string): Promise<void> | void;
}

const maxLockBytes = 64 * 1024;
const markerSuffix = '.damaged';
const guardSuffix = '.reclaim';
const recoverySuffix = '.recovery';
const ownerFilePattern = /^owner-[0-9a-f]{32}$/;
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const startToleranceMs = 2_000;
/** 非 Linux 启动时刻估算的抖动远小于此值；容差避免旧 10 秒分桶边界把同一次 boot 判成两次。 */
export const bootToleranceMs = 60_000;
const host = hostname();
let bootPromise: Promise<string> | undefined;
let selfStartedAt: number | undefined;
let linuxBtimePromise: Promise<number | undefined> | undefined;

function ownStartedAt() {
  return selfStartedAt ??= Math.round(Date.now() - process.uptime() * 1000);
}

function command(file: string, args: readonly string[]) {
  return new Promise<string>((resolve, reject) => {
    execFile(file, args, {
      encoding: 'utf8', timeout: 3_000, maxBuffer: 64 * 1024, windowsHide: true,
      env: { ...process.env, LC_ALL: 'C' },
    }, (error, stdout) => {
      if (error) reject(error);
      else resolve(stdout);
    });
  });
}

async function bootId() {
  if (process.platform === 'linux') {
    try {
      const id = (await readFile('/proc/sys/kernel/random/boot_id', 'utf8')).trim();
      if (id) return 'linux:' + id;
    } catch { /* 非 Linux 或受限环境使用启动时刻估算 */ }
  }
  if (process.platform === 'darwin') {
    try {
      const out = await command('sysctl', ['-n', 'kern.boottime']);
      const match = /sec\s*=\s*(\d+)(?:,\s*usec\s*=\s*(\d+))?/.exec(out);
      if (match) {
        const ms = Number(match[1]) * 1000 + Math.floor(Number(match[2] ?? 0) / 1000);
        if (Number.isFinite(ms) && ms > 0) return 'darwin:' + ms;
      }
    } catch { /* 失败时回退到 uptime 估算 */ }
  }
  // 保留毫秒级原始估算值，比较时按容差判断，不再分桶。
  return `${process.platform}:${Math.round(Date.now() - uptime() * 1000)}`;
}

function currentBoot() {
  return bootPromise ??= bootId();
}

export async function currentLockIdentity() {
  return { pid: process.pid, startedAt: ownStartedAt(), host, boot: await currentBoot() };
}

/** 同一 boot 判定：优先精确相等；非 Linux 的启动时刻估算允许 bootToleranceMs 的偏差。 */
export function sameBoot(a: string, b: string) {
  if (a === b) return true;
  const parsed = /^([^:]+):(\d+)$/;
  const left = parsed.exec(a);
  const right = parsed.exec(b);
  if (!left || !right || left[1] !== right[1]) return false;
  const x = Number(left[2]);
  const y = Number(right[2]);
  return Number.isFinite(x) && Number.isFinite(y) && Math.abs(x - y) <= bootToleranceMs;
}

function parseRecord(raw: string): LockRecord | null {
  if (Buffer.byteLength(raw) > maxLockBytes) return null;
  let data: unknown;
  try { data = JSON.parse(raw); } catch { return null; }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  const row = data as Record<string, unknown>;
  if (!Number.isSafeInteger(row.pid) || (row.pid as number) < 1 ||
      typeof row.startedAt !== 'number' || !Number.isFinite(row.startedAt) || row.startedAt < 0 ||
      typeof row.host !== 'string' || !row.host || row.host.length > 255 ||
      typeof row.boot !== 'string' || !row.boot || row.boot.length > 255 ||
      typeof row.nonce !== 'string' || !row.nonce || row.nonce.length > 128 ||
      typeof row.kind !== 'string' || !row.kind || row.kind.length > 128 ||
      (row.damaged !== undefined && typeof row.damaged !== 'boolean')) return null;
  return {
    pid: row.pid as number, startedAt: row.startedAt, host: row.host, boot: row.boot,
    nonce: row.nonce, kind: row.kind, ...(row.damaged === true ? { damaged: true } : {}),
  };
}

async function markerPresent(file: string) {
  try {
    await stat(file + markerSuffix);
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return false;
    // 无法确认标记是否存在时按损坏锁处理，绝不猜测回收。
    return true;
  }
}

async function linuxBtime() {
  linuxBtimePromise ??= readFile('/proc/stat', 'utf8').then(text => {
    const value = Number(/^btime\s+(\d+)\s*$/m.exec(text)?.[1]);
    return Number.isFinite(value) && value > 0 ? value : undefined;
  }, () => undefined);
  return linuxBtimePromise;
}

async function processStartedAt(pid: number): Promise<number | 'missing' | 'unknown'> {
  if (pid === process.pid) return ownStartedAt();
  if (process.platform === 'linux') {
    let raw: string;
    try {
      raw = await readFile(`/proc/${pid}/stat`, 'utf8');
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') return 'missing';
      return 'unknown';
    }
    const end = raw.lastIndexOf(')');
    if (end < 0) return 'unknown';
    const fields = raw.slice(end + 2).split(' ');
    if (fields[0] === 'Z' || fields[0] === 'X') return 'missing';
    const ticks = Number(fields[19]);
    const btime = await linuxBtime();
    if (!Number.isFinite(ticks) || btime === undefined) return 'unknown';
    return Math.round((btime + ticks / 100) * 1000);
  }
  try {
    if (process.platform === 'win32') {
      const out = await command('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
        `$p = Get-Process -Id ${pid} -ErrorAction Stop; $p.StartTime.ToUniversalTime().ToString('o')`]);
      const at = Date.parse(out.trim());
      return Number.isFinite(at) ? at : 'unknown';
    }
    if (process.platform === 'darwin') {
      const out = await command('ps', ['-p', String(pid), '-o', 'lstart=']);
      const at = Date.parse(out.trim());
      return Number.isFinite(at) ? at : 'unknown';
    }
  } catch { /* 查询失败或进程刚退出 */ }
  try {
    process.kill(pid, 0);
    return 'unknown';
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ESRCH' ? 'missing' : 'unknown';
  }
}

async function probeProcess(pid: number, startedAt: number) {
  try {
    process.kill(pid, 0);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'ESRCH') return 'dead' as const;
    // EPERM 等不能证明进程已退出，一律视为仍被持有。
    return 'unknown' as const;
  }
  const actual = await processStartedAt(pid);
  if (actual === 'missing') return 'dead' as const;
  if (actual === 'unknown') return 'unknown' as const;
  return Math.abs(actual - startedAt) <= startToleranceMs ? 'alive' as const : 'reused' as const;
}

async function createExclusive(file: string, data: string) {
  const tmp = file + '.' + randomUUID() + '.tmp';
  try {
    await writeFile(tmp, data, { flag: 'wx', mode: 0o600, flush: true });
    try {
      await link(tmp, file);
      return true;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === 'EEXIST' || code === 'ENOENT') return false;
      if (code === 'EPERM' || code === 'ENOSYS' || code === 'EOPNOTSUPP' || code === 'EXDEV' || code === 'EINVAL') {
        try {
          await writeFile(file, data, { flag: 'wx', mode: 0o600, flush: true });
          return true;
        } catch (fallback) {
          if ((fallback as NodeJS.ErrnoException).code === 'EEXIST') return false;
          throw fallback;
        }
      }
      throw e;
    }
  } finally {
    await rm(tmp, { force: true }).catch(() => {});
  }
}

function makeHandle(file: string, record: LockRecord): LockHandle {
  return {
    record,
    async release() {
      try {
        const current = parseRecord(await readFile(file, 'utf8'));
        if (!current || current.nonce !== record.nonce || current.kind !== record.kind || current.damaged) return;
        await unlink(file);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
      }
    },
    async markDamaged() {
      const damaged: LockRecord = { ...record, damaged: true };
      const marker = file + markerSuffix;
      try {
        await writeFile(marker, JSON.stringify(damaged), { flag: 'wx', mode: 0o600, flush: true });
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      }
      const tmp = file + '.' + randomUUID() + '.tmp';
      try {
        await writeFile(tmp, JSON.stringify(damaged), { flag: 'wx', mode: 0o600, flush: true });
        await rename(tmp, file);
      } finally {
        await rm(tmp, { force: true }).catch(() => {});
      }
    },
  };
}

function ownerFileName(nonce: string) {
  return 'owner-' + createHash('sha256').update(nonce).digest('hex').slice(0, 32);
}

interface RecoveryHandle {
  release(): Promise<void>;
}

/**
 * 恢复目录锁 D：通过 staging 目录内写入唯一 owner 文件后 rename 原子发布。
 * 只有确认 owner 持有者已死（且同 host、同 boot、kind 匹配、记录完整）才回收 D。
 */
async function acquireRecoveryDirectory(
  guardFile: string, kind: string, identity: Awaited<ReturnType<typeof currentLockIdentity>>,
): Promise<RecoveryHandle> {
  const dir = guardFile + recoverySuffix;
  for (let attempt = 0; attempt < 64; attempt++) {
    const record: LockRecord = { ...identity, nonce: randomUUID(), kind };
    const ownerName = ownerFileName(record.nonce);
    const stage = dir + '.stage-' + randomUUID();
    await mkdir(stage, { mode: 0o700 });
    let published = false;
    try {
      await writeFile(path.join(stage, ownerName), JSON.stringify(record), { flag: 'wx', mode: 0o600, flush: true });
      try {
        await rename(stage, dir);
        published = true;
        return {
          async release() {
            try {
              const ownerPath = path.join(dir, ownerName);
              try {
                const current = parseRecord(await readFile(ownerPath, 'utf8'));
                if (current && current.nonce === record.nonce && current.kind === kind) {
                  await unlink(ownerPath);
                }
              } catch (e) {
                if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
              }
              try {
                await rmdir(dir);
              } catch (e) {
                const code = (e as NodeJS.ErrnoException).code;
                if (code !== 'ENOENT' && code !== 'ENOTEMPTY' && code !== 'EEXIST') throw e;
              }
            } finally {
              await rm(stage, { recursive: true, force: true }).catch(() => {});
            }
          },
        };
      } catch {
        let entries: string[];
        try {
          entries = await readdir(dir);
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code === 'ENOENT') continue;
          throw new LockUnavailable('held');
        }
        if (entries.length === 0) {
          // Windows 上 rename 到已存在的空目录也会失败；POSIX 上 rename 已直接替换空目录，两平台在此收敛。
          try {
            await rmdir(dir);
          } catch (e) {
            const code = (e as NodeJS.ErrnoException).code;
            if (code !== 'ENOENT' && code !== 'ENOTEMPTY' && code !== 'EEXIST') throw new LockUnavailable('held');
          }
          continue;
        }
        if (entries.length !== 1 || !ownerFilePattern.test(entries[0])) throw new LockUnavailable('held');
        const ownerPath = path.join(dir, entries[0]);
        let ownerRaw: string;
        try {
          ownerRaw = await readFile(ownerPath, 'utf8');
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code === 'ENOENT') continue;
          throw new LockUnavailable('held');
        }
        const owner = parseRecord(ownerRaw);
        if (!owner || owner.damaged || owner.kind !== kind ||
            owner.host !== identity.host || !sameBoot(owner.boot, identity.boot) ||
            entries[0] !== ownerFileName(owner.nonce)) {
          throw new LockUnavailable('held');
        }
        const state = await probeProcess(owner.pid, owner.startedAt);
        if (state === 'alive' || state === 'unknown') throw new LockUnavailable('held');
        try {
          await unlink(ownerPath);
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code === 'ENOENT') continue;
          throw new LockUnavailable('held');
        }
        // 如果新 owner 已占住目录，rmdir 会因 ENOTEMPTY 失败，新锁仍然安全。
        try { await rmdir(dir); } catch { /* 交给下一轮重新观察 D */ }
        continue;
      }
    } finally {
      if (!published) await rm(stage, { recursive: true, force: true }).catch(() => {});
    }
  }
  throw new LockUnavailable('held');
}

/** 清理已死进程留下的 staging 目录；有存活/不可判定 owner 的目录一律保留。 */
async function cleanupOrphanStages(
  guardFile: string, kind: string, identity: Awaited<ReturnType<typeof currentLockIdentity>>,
) {
  const dir = guardFile + recoverySuffix;
  const parent = path.dirname(dir);
  const prefix = path.basename(dir) + '.stage-';
  let entries;
  try {
    entries = await readdir(parent, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith(prefix)) continue;
    if (!uuidPattern.test(entry.name.slice(prefix.length))) continue;
    const stage = path.join(parent, entry.name);
    let files: string[];
    try {
      files = await readdir(stage);
    } catch {
      continue;
    }
    if (files.length !== 1 || !ownerFilePattern.test(files[0])) continue;
    let ownerRaw: string;
    try {
      ownerRaw = await readFile(path.join(stage, files[0]), 'utf8');
    } catch {
      continue;
    }
    const owner = parseRecord(ownerRaw);
    if (!owner || owner.damaged || owner.kind !== kind ||
        owner.host !== identity.host || !sameBoot(owner.boot, identity.boot) ||
        files[0] !== ownerFileName(owner.nonce)) continue;
    const state = await probeProcess(owner.pid, owner.startedAt);
    if (state === 'alive' || state === 'unknown') continue;
    await rm(stage, { recursive: true, force: true }).catch(() => {});
  }
}

async function cleanupGuardTmp(guardFile: string) {
  const parent = path.dirname(guardFile);
  const prefix = path.basename(guardFile) + '.';
  let files: string[];
  try {
    files = await readdir(parent);
  } catch {
    return;
  }
  for (const name of files) {
    if (!name.startsWith(prefix) || !name.endsWith('.tmp')) continue;
    if (!uuidPattern.test(name.slice(prefix.length, -'.tmp'.length))) continue;
    await rm(path.join(parent, name), { force: true }).catch(() => {});
  }
}

/** 清理内容可证明属于已死进程的标准 UUID 锁临时文件；无法判定时保留。 */
async function cleanupLockTmp(
  tmpFile: string, kind: string, identity: Awaited<ReturnType<typeof currentLockIdentity>>,
) {
  let raw: string;
  try {
    raw = await readFile(tmpFile, 'utf8');
  } catch {
    return;
  }
  const record = parseRecord(raw);
  if (!record || record.damaged || record.kind !== kind ||
      record.host !== identity.host || !sameBoot(record.boot, identity.boot)) return;
  const state = await probeProcess(record.pid, record.startedAt);
  if (state === 'alive' || state === 'unknown') return;
  await rm(tmpFile, { force: true }).catch(() => {});
}

/** 正常获取路径清理已确认 owner 死亡的恢复目录锁；存活/未知/损坏/跨机一律保留。 */
async function cleanupDeadRecovery(
  guardFile: string, kind: string, identity: Awaited<ReturnType<typeof currentLockIdentity>>,
) {
  const dir = guardFile + recoverySuffix;
  try {
    await stat(dir);
  } catch {
    return;
  }
  try {
    const recovery = await acquireRecoveryDirectory(guardFile, kind, identity);
    await recovery.release().catch(() => {});
  } catch {
    // 持有者仍存活、记录不可判定或损坏时保留现场。
  }
}

/** 正常获取路径清理已确认死亡的遗留守卫：取得 D 后复核 nonce 再精确 unlink。 */
async function cleanupDeadGuard(
  guardFile: string, kind: string, identity: Awaited<ReturnType<typeof currentLockIdentity>>,
) {
  let raw: string;
  try {
    raw = await readFile(guardFile, 'utf8');
  } catch {
    return;
  }
  const existing = parseRecord(raw);
  if (!existing || existing.damaged || existing.kind !== kind ||
      existing.host !== identity.host || !sameBoot(existing.boot, identity.boot)) return;
  const state = await probeProcess(existing.pid, existing.startedAt);
  if (state === 'alive' || state === 'unknown') return;

  let recovery: RecoveryHandle;
  try {
    recovery = await acquireRecoveryDirectory(guardFile, kind, identity);
  } catch {
    return;
  }
  try {
    let currentRaw: string;
    try {
      currentRaw = await readFile(guardFile, 'utf8');
    } catch {
      return;
    }
    const current = parseRecord(currentRaw);
    if (!current || current.damaged || current.kind !== kind ||
        current.host !== identity.host || !sameBoot(current.boot, identity.boot) ||
        current.nonce !== existing.nonce) return;
    try {
      await unlink(guardFile);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') return;
    }
    await cleanupGuardTmp(guardFile);
  } finally {
    await recovery.release().catch(() => {});
  }
}

/** 取得锁后顺带清理可安全判定的遗留恢复目录、死亡守卫、staging 与锁临时文件。 */
async function cleanupStaleArtifacts(
  file: string, guardFile: string, kind: string,
  identity: Awaited<ReturnType<typeof currentLockIdentity>>,
) {
  const parent = path.dirname(file);
  const base = path.basename(file);
  const guardBase = path.basename(guardFile);
  const dirName = guardBase + recoverySuffix;
  const stagePrefix = dirName + '.stage-';
  const tmpPrefix = base + '.';
  let entries: string[];
  try {
    entries = await readdir(parent);
  } catch {
    return;
  }
  const guardPresent = entries.includes(guardBase);
  const recoveryPresent = entries.includes(dirName);
  const hasStage = entries.some((name) => name.startsWith(stagePrefix) &&
    uuidPattern.test(name.slice(stagePrefix.length)));
  const lockTmpNames = entries.filter((name) => name.startsWith(tmpPrefix) && name.endsWith('.tmp') &&
    uuidPattern.test(name.slice(tmpPrefix.length, -'.tmp'.length)));
  if (!guardPresent && !recoveryPresent && !hasStage && lockTmpNames.length === 0) return;
  if (recoveryPresent) await cleanupDeadRecovery(guardFile, kind, identity);
  if (hasStage) await cleanupOrphanStages(guardFile, kind, identity);
  if (guardPresent) await cleanupDeadGuard(guardFile, kind, identity);
  for (const name of lockTmpNames) await cleanupLockTmp(path.join(parent, name), kind, identity);
}

async function acquiredHandle(
  file: string, guardFile: string, kind: string,
  identity: Awaited<ReturnType<typeof currentLockIdentity>>, record: LockRecord,
) {
  try {
    await cleanupStaleArtifacts(file, guardFile, kind, identity);
  } catch {
    // 清理遗留物是尽力而为，不能影响已经取得的锁。
  }
  return makeHandle(file, record);
}

/**
 * 回收守卫：同一时刻只有持有 `.reclaim` 的人能清理残留锁或发布自己的锁。
 * 守卫本身也只在确认持有者已死（ESRCH 或启动时间不匹配）时才回收；
 * 回收旧守卫必须先持有恢复目录锁，绝不移动或放回守卫文件。
 */
async function acquireGuard(
  guardFile: string, kind: string, identity: Awaited<ReturnType<typeof currentLockIdentity>>, options?: LockOptions,
) {
  for (let attempt = 0; attempt < 8; attempt++) {
    const record: LockRecord = { ...identity, nonce: randomUUID(), kind };
    if (await createExclusive(guardFile, JSON.stringify(record))) {
      await options?.afterGuardAcquired?.(guardFile);
      return makeHandle(guardFile, record);
    }

    let raw: string;
    try {
      raw = await readFile(guardFile, 'utf8');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw new LockUnavailable('held');
    }
    const existing = parseRecord(raw);
    if (!existing || existing.damaged || existing.kind !== kind) throw new LockUnavailable('held');
    if (existing.host !== identity.host || !sameBoot(existing.boot, identity.boot)) throw new LockUnavailable('held');
    const state = await probeProcess(existing.pid, existing.startedAt);
    if (state === 'alive' || state === 'unknown') throw new LockUnavailable('held');

    await options?.afterGuardStaleDecision?.(guardFile);
    await cleanupOrphanStages(guardFile, kind, identity);
    const recovery = await acquireRecoveryDirectory(guardFile, kind, identity);
    try {
      await options?.afterRecoveryAcquired?.(guardFile);
      let currentRaw: string | undefined;
      try {
        currentRaw = await readFile(guardFile, 'utf8');
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw new LockUnavailable('held');
      }
      if (currentRaw !== undefined) {
        const current = parseRecord(currentRaw);
        if (!current || current.damaged || current.kind !== kind ||
            current.host !== identity.host || !sameBoot(current.boot, identity.boot)) {
          throw new LockUnavailable('held');
        }
        // 持恢复目录锁重读：守卫已被换成新守卫（nonce 不同）时绝不删除。
        if (current.nonce !== existing.nonce) throw new LockUnavailable('held');
        try {
          await unlink(guardFile);
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw new LockUnavailable('held');
        }
        await cleanupGuardTmp(guardFile);
      }
      if (!(await createExclusive(guardFile, JSON.stringify(record)))) {
        throw new LockUnavailable('held');
      }
      await options?.afterGuardAcquired?.(guardFile);
      return makeHandle(guardFile, record);
    } finally {
      await recovery.release();
    }
  }
  throw new LockUnavailable('held');
}

export async function acquireLock(file: string, kind: string, options?: LockOptions): Promise<LockHandle> {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const identity = await currentLockIdentity();
  const guardFile = file + guardSuffix;
  for (let attempt = 0; attempt < 8; attempt++) {
    if (await markerPresent(file)) throw new LockUnavailable('damaged');
    const record: LockRecord = { ...identity, nonce: randomUUID(), kind };
    if (await createExclusive(file, JSON.stringify(record))) {
      return acquiredHandle(file, guardFile, kind, identity, record);
    }

    if (await markerPresent(file)) throw new LockUnavailable('damaged');
    let raw: string;
    try {
      raw = await readFile(file, 'utf8');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw new LockUnavailable('held');
    }
    const existing = parseRecord(raw);
    if (!existing) throw new LockUnavailable('invalid');
    if (existing.damaged) throw new LockUnavailable('damaged');
    if (existing.kind !== kind) throw new LockUnavailable('invalid');
    if (existing.host !== identity.host || !sameBoot(existing.boot, identity.boot)) throw new LockUnavailable('held');
    const state = await probeProcess(existing.pid, existing.startedAt);
    if (state === 'alive' || state === 'unknown') throw new LockUnavailable('held');

    await options?.afterStaleDecision?.(file);
    // 不移动、不放回锁文件；只有持有守卫并复核 nonce 后才精确 unlink 残留锁。
    const guard = await acquireGuard(guardFile, kind, identity, options);
    try {
      let guardRaw: string;
      try {
        guardRaw = await readFile(guardFile, 'utf8');
      } catch {
        throw new LockUnavailable('held');
      }
      const owned = parseRecord(guardRaw);
      if (!owned || owned.nonce !== guard.record.nonce || owned.kind !== kind) {
        throw new LockUnavailable('held');
      }

      let freshRaw: string;
      try {
        freshRaw = await readFile(file, 'utf8');
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT') continue;
        throw new LockUnavailable('held');
      }
      const current = parseRecord(freshRaw);
      // 守卫内重读：nonce 必须仍等于判定残留时看到的那个，否则说明已有新持有者，绝不删除。
      if (!current || current.nonce !== existing.nonce || current.kind !== kind || current.damaged ||
          current.host !== identity.host || !sameBoot(current.boot, identity.boot)) {
        throw new LockUnavailable('held');
      }
      try {
        await unlink(file);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT') continue;
        throw new LockUnavailable('held');
      }
      if (await createExclusive(file, JSON.stringify(record))) {
        return acquiredHandle(file, guardFile, kind, identity, record);
      }
      throw new LockUnavailable('held');
    } finally {
      await guard.release();
    }
  }
  throw new LockUnavailable('held');
}
