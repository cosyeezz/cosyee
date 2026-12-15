// 整库加密快照与灾难恢复服务（设计见 docs/vault-login-design.md 第 6 节）：
// - 本地一致性快照（VACUUM INTO）→ 完整性/版本/关键条目校验 → 独立派生密钥分块加密
// - 独立私有远端备份（默认关闭、启用前核验目标与容量、上传回读校验后发布完成标记、失败不阻断日常同步）
// - 保留策略（每设备 7 日 + 4 周，验证新副本后再清理，至少保留 1 个可用版本）
// - 隔离预检、另机恢复演练、灾难恢复（可回退副本、暂停/整体切换/保设备身份/重建游标/失效本机映射/离线复核/失败自动回退）
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import {
  DEFAULT_SNAPSHOT_DAILY_RETENTION,
  DEFAULT_SNAPSHOT_WEEKLY_RETENTION,
  type SnapshotConfig,
  type SnapshotConfigPatch,
  type SnapshotCountDiff,
  type SnapshotCounts,
  type SnapshotCreateResult,
  type SnapshotDestinationCheck,
  type SnapshotDrillResult,
  type SnapshotExternalDependency,
  type SnapshotPruneResult,
  type SnapshotRecord,
  type SnapshotRemoteConfig,
  type SnapshotRequest,
  type SnapshotRestoreCompleteResult,
  type SnapshotRestorePreview,
  type SnapshotRestoreResult,
  type SnapshotRestoreRollbackResult,
  type SnapshotRestoreSession,
  type SnapshotSource,
  type SnapshotStatusResponse,
  type VaultRestoreRemoteDiff,
} from '../../../shared/src/snapshot.js';
import { scheduler } from '../scheduler/index.js';
import { HttpError } from '../workspaces.js';
import {
  VaultCorruptError,
  VaultKidMismatchError,
  computeKid,
  decodeRecoveryCode,
  decryptDbBody,
  encryptDbBody,
} from './crypto.js';
import { VAULT_SCHEMA_VERSION } from './db.js';
import type { SnapshotVaultLike, VaultSnapshotContext } from './snapshotContract.js';
import {
  DEFAULT_SNAPSHOT_CHUNK_BYTES,
  SnapshotFormatError,
  SnapshotIncompleteError,
  decryptSnapshotToFile,
  encryptSnapshotFile,
  parseCompleteMarker,
  parseSnapshotManifest,
  sha256Hex,
  type SnapshotManifest,
} from './snapshotCrypto.js';
import {
  DirectorySnapshotStore,
  listCompleteSnapshots,
  manifestToRecord,
  refreshStoreIndex,
  selectSnapshotsToPrune,
  uploadSnapshotVerified,
  type SnapshotRemoteStore,
} from './snapshotRemote.js';

const SNAPSHOT_SCHEDULER_JOB = 'vault.encryptedSnapshot';
const DEFAULT_SCHEDULE_INTERVAL_MS = 24 * 60 * 60 * 1000;
const PREVIEW_TOKEN_TTL_MS = 10 * 60 * 1000;
const CONFIG_FILE_NAME = 'snapshots-config.json';
const STATE_FILE_NAME = 'snapshots-state.json';

export const SNAPSHOT_SCOPE_NOTICE =
  '整库加密快照包含 vault.db 内的本机字段与历史记录。开启远端整库备份后，这些字段会随整库密文离开本机；若希望本机字段仅留在本地，请保持「仅本地」模式。恢复码、设备密钥文件、浏览器目录及外部文件均不会随快照上传。';

export const SNAPSHOT_EXTERNAL_DEPENDENCIES: readonly SnapshotExternalDependency[] = [
  {
    id: 'recovery_code',
    label: '隐私恢复码',
    includedInSnapshot: false,
    note: '恢复码用于派生解密密钥，必须由用户离线保存，不随快照上传。',
  },
  {
    id: 'device_keystore',
    label: '本机设备密钥文件',
    includedInSnapshot: false,
    note: '本机密钥文件与操作系统钥匙串不随快照备份，另机恢复需凭恢复码。',
  },
  {
    id: 'browser_profiles',
    label: '浏览器用户目录与 Cookie',
    includedInSnapshot: false,
    note: '浏览器身份目录与 Cookie 由浏览器自行管理，恢复后需重新核对本机身份并登录。',
  },
  {
    id: 'external_files',
    label: '库外外部文件',
    includedInSnapshot: false,
    note: '隐私库以外的本地附件或导出文件不包含在整库快照内。',
  },
];

interface SqliteStatement {
  run(...params: unknown[]): { changes: number | bigint; lastInsertRowid: number | bigint };
  get(...params: unknown[]): Record<string, unknown> | undefined;
  all(...params: unknown[]): Record<string, unknown>[];
}

interface SqliteDb {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatement;
  close(): void;
}

type SqliteModule = { DatabaseSync: new (file: string, opts?: { readOnly?: boolean }) => SqliteDb };

let sqliteMod: SqliteModule | null | undefined;
function loadSqlite(): SqliteModule {
  if (sqliteMod === undefined) {
    try {
      sqliteMod = createRequire(import.meta.url)('node:sqlite') as SqliteModule;
    } catch {
      sqliteMod = null;
    }
  }
  if (!sqliteMod) {
    throw new Error('当前 Node 运行时不支持 node:sqlite');
  }
  return sqliteMod;
}

interface PersistedSnapshotState {
  lastSuccessAt?: string;
  lastSnapshotId?: string;
  lastSourceDeviceId?: string;
  lastSizeBytes?: number;
  lastError?: string;
  lastFailedAt?: string;
  restoreSession?: SnapshotRestoreSession | null;
}

export interface SnapshotServiceOptions {
  /** 时间源（测试可替换） */
  now?: () => Date;
  /** 自定义远端存储工厂（测试可注入假远端/故障远端） */
  createRemoteStore?: (remote: SnapshotRemoteConfig) => SnapshotRemoteStore | null;
  /** 可选覆盖上下文获取（测试或离线演练用） */
  getContext?: () => VaultSnapshotContext | null;
  /** 可选覆盖本地数据目录（无活库时用于离线演练） */
  vaultDir?: () => string;
  /** 定时备份间隔（毫秒，默认 24 小时；0 表示不注册定时任务） */
  scheduleIntervalMs?: number;
  /** 加密分块大小（字节，默认 512 KiB；测试可调小验证多分块） */
  chunkSize?: number;
  /** 允许配置为目录型远端备份的根目录白名单（默认仅允许 <vaultDir>/remote-backups） */
  allowedRemoteRoots?: string[];
  /** 测试钩子：切换整库文件前注入故障 */
  beforeSwapHook?: (stagedPath: string, dbPath: string) => void | Promise<void>;
}

export interface SnapshotService {
  start(): void;
  stop(): void;
  request(input: unknown): Promise<unknown>;
}

function defaultConfig(): SnapshotConfig {
  return {
    autoDaily: true,
    retention: {
      daily: DEFAULT_SNAPSHOT_DAILY_RETENTION,
      weekly: DEFAULT_SNAPSHOT_WEEKLY_RETENTION,
    },
    remote: {
      enabled: false,
      kind: 'none',
    },
  };
}

function sanitizeConfig(raw: unknown): SnapshotConfig {
  const base = defaultConfig();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return base;
  const o = raw as Record<string, unknown>;
  const autoDaily = typeof o.autoDaily === 'boolean' ? o.autoDaily : base.autoDaily;
  const ret = o.retention && typeof o.retention === 'object' ? (o.retention as Record<string, unknown>) : {};
  const daily =
    typeof ret.daily === 'number' && Number.isInteger(ret.daily) && ret.daily >= 1 && ret.daily <= 365
      ? ret.daily
      : base.retention.daily;
  const weekly =
    typeof ret.weekly === 'number' && Number.isInteger(ret.weekly) && ret.weekly >= 0 && ret.weekly <= 104
      ? ret.weekly
      : base.retention.weekly;

  const rem = o.remote && typeof o.remote === 'object' ? (o.remote as Record<string, unknown>) : {};
  const kind = rem.kind === 'directory' || rem.kind === 'custom' ? rem.kind : 'none';
  const enabled = rem.enabled === true && kind !== 'none';
  const target = typeof rem.target === 'string' && rem.target.trim() ? rem.target.trim() : undefined;
  const maxBytes =
    typeof rem.maxBytes === 'number' && Number.isFinite(rem.maxBytes) && rem.maxBytes > 0
      ? Math.floor(rem.maxBytes)
      : undefined;
  const acknowledgedLocalFieldsUpload = rem.acknowledgedLocalFieldsUpload === true ? true : undefined;

  return {
    autoDaily,
    retention: { daily, weekly },
    remote: {
      enabled,
      kind,
      ...(target ? { target } : {}),
      ...(maxBytes ? { maxBytes } : {}),
      ...(acknowledgedLocalFieldsUpload ? { acknowledgedLocalFieldsUpload } : {}),
    },
  };
}

function readJsonFile<T>(filePath: string): T | null {
  try {
    if (!fs.existsSync(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, 'utf8')) as T;
  } catch {
    return null;
  }
}

function writeJsonFileAtomic(filePath: string, data: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmp, filePath);
}

function makeSnapshotId(now: Date): string {
  const stamp = now.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  return `snap-${stamp}-${crypto.randomBytes(3).toString('hex')}`;
}

function removeWalFiles(dbPath: string): void {
  for (const suffix of ['-wal', '-shm']) {
    const p = `${dbPath}${suffix}`;
    if (fs.existsSync(p)) {
      fs.rmSync(p, { force: true });
    }
  }
}

function copyFileReplace(src: string, dest: string): void {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const tmp = `${dest}.${crypto.randomBytes(6).toString('hex')}.swap`;
  fs.copyFileSync(src, tmp);
  fs.renameSync(tmp, dest);
}

function extractActiveTypesFromBody(body: Record<string, unknown>): string[] {
  const t = body.t;
  if (!t || typeof t !== 'object' || Array.isArray(t)) return [];
  const active: string[] = [];
  for (const [k, v] of Object.entries(t as Record<string, unknown>)) {
    if (Array.isArray(v) && (v[0] === true || v[0] === 1)) active.push(k);
  }
  return active;
}

function extractHostFromItemBody(body: Record<string, unknown>): string | null {
  const p = body.p;
  if (!p || typeof p !== 'object' || Array.isArray(p)) return null;
  const params = p as Record<string, unknown>;
  for (const key of ['siteId', 'url', 'website', 'host']) {
    const entry = params[key];
    const val = Array.isArray(entry) ? entry[0] : undefined;
    if (typeof val === 'string' && val.trim()) {
      const trimmed = val.trim();
      try {
        const u = trimmed.includes('://') ? new URL(trimmed) : new URL(`https://${trimmed}`);
        return u.hostname.toLowerCase();
      } catch {
        return trimmed.toLowerCase();
      }
    }
  }
  return null;
}

/**
 * 在只读模式下校验一致性 SQLite 副本：
 * 1. PRAGMA integrity_check === 'ok'
 * 2. 必备表存在且 meta.schema === '2'
 * 3. 使用数据密钥解密 vault_types / vault_items / vault_tags 全部记录，确保无损坏
 * 4. 统计账号、网站、规则、条目、标签与附件数量
 */
export function verifySqliteSnapshot(
  sqlitePath: string,
  dataKey: Buffer,
): { schemaVersion: number; integrityOk: boolean; counts: SnapshotCounts; deviceId: string | null } {
  const { DatabaseSync } = loadSqlite();
  let db: SqliteDb | null = null;
  try {
    db = new DatabaseSync(sqlitePath, { readOnly: true });
    const integrityRows = db.prepare('PRAGMA integrity_check').all() as Array<Record<string, unknown>>;
    const integrityOk =
      integrityRows.length === 1 && String(Object.values(integrityRows[0]!)[0] ?? '').toLowerCase() === 'ok';
    if (!integrityOk) {
      throw new VaultCorruptError('快照数据库完整性检查失败');
    }

    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all() as Array<{ name: string }>;
    const tableSet = new Set(tables.map((t) => t.name));
    for (const required of ['meta', 'vault_types', 'vault_items', 'vault_tags', 'sync_files']) {
      if (!tableSet.has(required)) {
        throw new SnapshotFormatError(`快照数据库缺少必要表（${required}）`);
      }
    }

    const schemaRow = db.prepare("SELECT v FROM meta WHERE k = 'schema'").get() as { v: string } | undefined;
    const schemaVersion = Number(schemaRow?.v);
    if (!Number.isInteger(schemaVersion) || schemaVersion !== VAULT_SCHEMA_VERSION) {
      throw new SnapshotFormatError(
        `不支持的快照数据库版本（schema=${schemaRow?.v ?? '缺失'}，期望 ${VAULT_SCHEMA_VERSION}）`,
      );
    }

    const devRow = db.prepare("SELECT v FROM meta WHERE k = 'device_id'").get() as { v: string } | undefined;
    const deviceId = devRow?.v ?? null;

    // 校验所有类型行可正常解密
    const typeRows = db.prepare('SELECT key, body FROM vault_types').all() as Array<{ key: string; body: Uint8Array }>;
    for (const row of typeRows) {
      const json = decryptDbBody(dataKey, 'type', row.key, Buffer.from(row.body));
      JSON.parse(json);
    }

    // 校验所有标签行可正常解密
    const tagRows = db.prepare('SELECT name, body, del FROM vault_tags').all() as Array<{
      name: string;
      body: Uint8Array;
      del: string | null;
    }>;
    let activeTags = 0;
    for (const row of tagRows) {
      const json = decryptDbBody(dataKey, 'tag', row.name, Buffer.from(row.body));
      JSON.parse(json);
      if (!row.del) activeTags++;
    }

    // 校验所有条目行可正常解密并统计
    const itemRows = db.prepare('SELECT id, body, del FROM vault_items').all() as Array<{
      id: string;
      body: Uint8Array;
      del: string | null;
    }>;
    let activeItems = 0;
    let accounts = 0;
    let rules = 0;
    const sites = new Set<string>();

    for (const row of itemRows) {
      const json = decryptDbBody(dataKey, 'item', row.id, Buffer.from(row.body));
      const body = JSON.parse(json) as Record<string, unknown>;
      if (row.del) continue;
      activeItems++;
      const types = extractActiveTypesFromBody(body);
      const isRule =
        types.includes('login_rule') ||
        types.includes('site_rule') ||
        row.id.startsWith('login-rule:') ||
        row.id.startsWith('rule:');
      if (isRule) {
        rules++;
      } else if (types.includes('account') || types.includes('account_group') || types.includes('login')) {
        accounts++;
      }
      const host = extractHostFromItemBody(body);
      if (host) sites.add(host);
    }

    let blobs = 0;
    if (tableSet.has('vault_blobs')) {
      const blobRow = db.prepare('SELECT COUNT(*) AS cnt FROM vault_blobs WHERE del IS NULL').get() as
        | { cnt: number }
        | undefined;
      blobs = Number(blobRow?.cnt ?? 0);
    }

    return {
      schemaVersion,
      integrityOk: true,
      deviceId,
      counts: {
        items: activeItems,
        accounts,
        sites: sites.size,
        rules,
        tags: activeTags,
        blobs,
      },
    };
  } finally {
    try {
      db?.close();
    } catch {
      // 忽略关闭异常
    }
  }
}

/**
 * 在隔离副本上完成切换前准备：
 * 1. 保留目标设备 device_id；
 * 2. 重建同步游标（清空 sync_files，不自动覆盖远端）；
 * 3. 清除全部条目的本机字段（含本机身份映射、历史登录结论、手动确认与调度状态）；
 * 4. 清空旧快照/告警门闩元数据并切回 DELETE 日志模式，确保无残留 WAL/SHM。
 */
function prepareStagedDbForRestore(opts: {
  stagedPath: string;
  dataKey: Buffer;
  targetDeviceId: string;
}): void {
  const { DatabaseSync } = loadSqlite();
  const db = new DatabaseSync(opts.stagedPath);
  try {
    db.exec('PRAGMA busy_timeout = 5000;');
    db.exec('BEGIN IMMEDIATE;');
    try {
      // 保留目标设备身份
      db.prepare("INSERT OR REPLACE INTO meta (k, v) VALUES ('device_id', ?)").run(opts.targetDeviceId);
      db.prepare("DELETE FROM meta WHERE k IN ('last_snapshot_date', 'alert_notified_since')").run();

      // 重建同步游标：避免恢复旧库后自动向远端推送覆盖
      db.exec('DELETE FROM sync_files;');
      db.prepare("INSERT OR IGNORE INTO sync_files (file, dirty) VALUES ('types', 0)").run();

      // 失效本机字段（登录结论、手动确认、来源设备身份映射、检查记录）
      const rows = db.prepare('SELECT id, body FROM vault_items').all() as Array<{ id: string; body: Uint8Array }>;
      const updateStmt = db.prepare('UPDATE vault_items SET body = ? WHERE id = ?');
      for (const row of rows) {
        const json = decryptDbBody(opts.dataKey, 'item', row.id, Buffer.from(row.body));
        const body = JSON.parse(json) as Record<string, unknown>;
        if ('l' in body && body.l !== undefined) {
          delete body.l;
          const reEncrypted = encryptDbBody(opts.dataKey, 'item', row.id, JSON.stringify(body));
          updateStmt.run(reEncrypted, row.id);
        }
      }
      db.exec('COMMIT;');
    } catch (e) {
      try {
        db.exec('ROLLBACK;');
      } catch {
        // 忽略回滚失败
      }
      throw e;
    }

    // 刷盘并切回非 WAL 模式，确保切换后不会混用旧日志
    db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    db.exec('PRAGMA journal_mode = DELETE;');
  } finally {
    db.close();
  }
  removeWalFiles(opts.stagedPath);
}

/** 校验 snapshotId / deviceId 等路径段，防止路径穿越 */
function assertSafeId(value: string, field: string): void {
  if (!value || value.length > 128 || value === '.' || value === '..' || !/^[A-Za-z0-9._-]+$/.test(value)) {
    throw new HttpError(400, `${field} 包含非法字符或路径穿越片段`);
  }
}

function normalizePathForCompare(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isWithinDir(parentDir: string, candidatePath: string, allowEqual = false): boolean {
  const parent = normalizePathForCompare(parentDir);
  const child = normalizePathForCompare(candidatePath);
  const rel = path.relative(parent, child);
  if (rel === '') return allowEqual;
  return !rel.startsWith('..') && !path.isAbsolute(rel);
}

function findExistingAncestor(targetPath: string): string {
  let cur = path.resolve(targetPath);
  while (!fs.existsSync(cur)) {
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return cur;
}

/**
 * 校验目录型远端备份目标，防止导入任意目录、符号链接逃逸或路径穿越：
 * - 拒绝空值、空字节与包含 `..` 的路径片段
 * - 禁止指向 vault 根目录及内部快照/回退目录
 * - 必须位于 allowedRoots 白名单目录内（默认 <vaultDir>/remote-backups）
 */
export function resolveSafeRemoteDirectory(rawTarget: string, allowedRoots: string[], vaultDir: string): string {
  if (typeof rawTarget !== 'string' || !rawTarget.trim() || rawTarget.includes('\0')) {
    throw new HttpError(400, '备份目标目录格式无效');
  }
  const trimmed = rawTarget.trim();
  const segments = trimmed.split(/[\\/]+/);
  if (segments.some((s) => s === '..')) {
    throw new HttpError(400, '备份目标目录不允许包含路径穿越片段（..）');
  }
  if (allowedRoots.length === 0) {
    throw new HttpError(400, '未配置允许的目录型远端备份根目录');
  }

  const baseRoot = path.resolve(allowedRoots[0]!);
  const resolved = path.isAbsolute(trimmed) ? path.resolve(trimmed) : path.resolve(baseRoot, trimmed);

  // 禁止指向 vaultDir 自身或内部存储子目录
  const forbiddenDirs = [
    path.join(vaultDir, 'encrypted-snapshots'),
    path.join(vaultDir, 'restore-rollback'),
    path.join(vaultDir, 'snapshots'),
  ];
  if (
    normalizePathForCompare(resolved) === normalizePathForCompare(vaultDir) ||
    forbiddenDirs.some((d) => isWithinDir(d, resolved, true))
  ) {
    throw new HttpError(400, '备份目标目录不能指向隐私库自身或内部快照目录');
  }

  let matchedRoot: string | null = null;
  for (const root of allowedRoots) {
    const resolvedRoot = path.resolve(root);
    if (isWithinDir(resolvedRoot, resolved, true)) {
      matchedRoot = resolvedRoot;
      break;
    }
  }
  if (!matchedRoot) {
    throw new HttpError(400, '备份目标目录不在允许的备份根目录白名单内，已拒绝导入任意目录');
  }

  // 检查已有祖先目录的真实路径，防止符号链接/目录联接逃逸白名单
  if (fs.existsSync(matchedRoot)) {
    const realRoot = fs.realpathSync(matchedRoot);
    const existingAncestor = findExistingAncestor(resolved);
    const realAncestor = fs.realpathSync(existingAncestor);
    if (!isWithinDir(realRoot, realAncestor, true)) {
      throw new HttpError(400, '备份目标目录存在符号链接逃逸，已拒绝访问');
    }
  }

  return resolved;
}

function assertSafeRollbackFile(rollbackPath: string, vaultDir: string, expectedSha256?: string): string {
  if (!rollbackPath || rollbackPath.includes('\0')) {
    throw new HttpError(400, '回退副本路径无效');
  }
  const rollbackRoot = path.resolve(vaultDir, 'restore-rollback');
  const resolved = path.resolve(rollbackPath);
  if (!isWithinDir(rollbackRoot, resolved, false)) {
    throw new HttpError(400, '回退副本路径越界，已拒绝读取');
  }
  if (!fs.existsSync(resolved)) {
    throw new HttpError(404, '回退副本不存在，无法自动撤销');
  }
  const stat = fs.lstatSync(resolved);
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new HttpError(400, '回退副本不是合法普通文件，已拒绝恢复');
  }
  if (expectedSha256) {
    const actual = sha256Hex(fs.readFileSync(resolved));
    if (actual !== expectedSha256) {
      throw new HttpError(400, '回退副本完整性校验失败，已拒绝恢复');
    }
  }
  return resolved;
}

/** 通过 SQLite VACUUM INTO 生成一致性副本（绝不直接复制正在写入的主库文件） */
function createConsistentSqliteCopy(
  sourceDbPath: string,
  targetPath: string,
  opts?: { readOnly?: boolean },
): void {
  const { DatabaseSync } = loadSqlite();
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  if (fs.existsSync(targetPath)) {
    fs.rmSync(targetPath, { force: true });
  }
  const db = opts?.readOnly === false ? new DatabaseSync(sourceDbPath) : new DatabaseSync(sourceDbPath, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout = 5000;');
    const escaped = targetPath.replace(/'/g, "''");
    db.exec(`VACUUM INTO '${escaped}'`);
  } finally {
    db.close();
  }
}

function diffCounts(snapshot: SnapshotCounts, current: SnapshotCounts | null): SnapshotCountDiff {
  if (!current) {
    return { snapshot, current: null, delta: null };
  }
  return {
    snapshot,
    current,
    delta: {
      items: snapshot.items - current.items,
      accounts: snapshot.accounts - current.accounts,
      sites: snapshot.sites - current.sites,
      rules: snapshot.rules - current.rules,
      tags: snapshot.tags - current.tags,
      blobs: snapshot.blobs - current.blobs,
    },
  };
}

interface PreviewTokenRecord {
  snapshotId: string;
  source: SnapshotSource;
  deviceId: string;
  manifestSha256: string;
  targetDeviceId: string | null;
  kid: string;
  expiresAt: number;
}

class SnapshotServiceImpl implements SnapshotService {
  private readonly nowFn: () => Date;
  private readonly scheduleIntervalMs: number;
  private readonly chunkSize: number;
  private readonly previewTokens = new Map<string, PreviewTokenRecord>();
  private readonly rollbackKeys = new Map<string, Buffer>();
  /** 仅内存中记录当前进程内已完成只读远端差异预览的离线复核会话（重启后须重看） */
  private readonly remoteDiffPreviewedSessions = new Map<string, string>();
  private started = false;
  private restoring = false;

  constructor(
    private readonly vault: SnapshotVaultLike,
    private readonly opts: SnapshotServiceOptions = {},
  ) {
    this.nowFn = opts.now ?? (() => new Date());
    this.scheduleIntervalMs = opts.scheduleIntervalMs ?? DEFAULT_SCHEDULE_INTERVAL_MS;
    this.chunkSize = opts.chunkSize ?? DEFAULT_SNAPSHOT_CHUNK_BYTES;
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    if (this.scheduleIntervalMs > 0) {
      scheduler.register({
        id: SNAPSHOT_SCHEDULER_JOB,
        owner: 'vault',
        title: '隐私整库加密快照',
        group: 'vault',
        lane: 'disk',
        cost: 'medium',
        schedule: { kind: 'interval', everyMs: this.scheduleIntervalMs },
        run: async () => {
          if (!this.started || this.restoring) return;
          if (!this.vault.isEnabled() || this.vault.isLocked?.()) return;
          if (this.loadState().restoreSession?.phase === 'offline_review') return;
          const cfg = this.loadConfig();
          if (!cfg.autoDaily) return;
          try {
            await this.createSnapshot({ upload: cfg.remote.enabled });
          } catch (e) {
            this.recordFailure(e instanceof Error ? e.message : String(e));
          }
        },
      });
    }
  }

  stop(): void {
    if (!this.started) return;
    this.started = false;
    scheduler.unregister(SNAPSHOT_SCHEDULER_JOB);
  }

  private resolveContext(): VaultSnapshotContext | null {
    if (this.opts.getContext) return this.opts.getContext();
    return this.vault.getSnapshotContext?.() ?? null;
  }

  private resolveVaultDir(): string {
    const ctx = this.resolveContext();
    if (ctx?.vaultDir) return ctx.vaultDir;
    if (this.opts.vaultDir) return this.opts.vaultDir();
    throw new HttpError(409, '隐私尚未启用，无法定位快照目录');
  }

  private localStore(): DirectorySnapshotStore {
    return new DirectorySnapshotStore(path.join(this.resolveVaultDir(), 'encrypted-snapshots'));
  }

  private allowedRemoteRoots(): string[] {
    if (this.opts.allowedRemoteRoots && this.opts.allowedRemoteRoots.length > 0) {
      return this.opts.allowedRemoteRoots;
    }
    return [path.join(this.resolveVaultDir(), 'remote-backups')];
  }

  private remoteStore(remoteCfg: SnapshotRemoteConfig): SnapshotRemoteStore | null {
    if (this.opts.createRemoteStore) {
      return this.opts.createRemoteStore(remoteCfg);
    }
    if (remoteCfg.kind === 'directory' && remoteCfg.target) {
      const safeDir = resolveSafeRemoteDirectory(remoteCfg.target, this.allowedRemoteRoots(), this.resolveVaultDir());
      return new DirectorySnapshotStore(safeDir);
    }
    return null;
  }

  private configPath(): string {
    return path.join(this.resolveVaultDir(), CONFIG_FILE_NAME);
  }

  private statePath(): string {
    return path.join(this.resolveVaultDir(), STATE_FILE_NAME);
  }

  private loadConfig(): SnapshotConfig {
    try {
      return sanitizeConfig(readJsonFile(this.configPath()));
    } catch {
      return defaultConfig();
    }
  }

  private saveConfig(cfg: SnapshotConfig): void {
    writeJsonFileAtomic(this.configPath(), cfg);
  }

  private loadState(): PersistedSnapshotState {
    try {
      return readJsonFile<PersistedSnapshotState>(this.statePath()) ?? {};
    } catch {
      return {};
    }
  }

  private saveState(st: PersistedSnapshotState): void {
    writeJsonFileAtomic(this.statePath(), st);
  }

  private recordFailure(message: string): void {
    try {
      const st = this.loadState();
      st.lastError = message;
      st.lastFailedAt = this.nowFn().toISOString();
      this.saveState(st);
    } catch {
      // 无法落盘时不阻断调用方
    }
  }

  private assertUnlocked(): void {
    if (this.vault.isLocked?.()) {
      throw new HttpError(403, '隐私已锁定，请先解锁后再执行快照操作');
    }
  }

  private getStatus(): SnapshotStatusResponse {
    const cfg = this.loadConfig();
    const st = this.loadState();
    const vaultStatus = this.vault.getStatus();
    const ctx = this.resolveContext();
    const mode = cfg.remote.enabled ? 'remote_enabled' : 'local_only';
    return {
      mode,
      modeLabel: cfg.remote.enabled ? '本地 + 远端加密备份' : '仅本地',
      config: cfg,
      ...(vaultStatus.lastSyncAt ? { lastShardSyncAt: vaultStatus.lastSyncAt } : {}),
      ...(st.lastSuccessAt ? { lastSuccessAt: st.lastSuccessAt } : {}),
      ...(st.lastSnapshotId ? { lastSnapshotId: st.lastSnapshotId } : {}),
      ...(st.lastSourceDeviceId ? { lastSourceDeviceId: st.lastSourceDeviceId } : {}),
      ...(typeof st.lastSizeBytes === 'number' ? { lastSizeBytes: st.lastSizeBytes } : {}),
      ...(st.lastError ? { lastError: st.lastError } : {}),
      ...(st.lastFailedAt ? { lastFailedAt: st.lastFailedAt } : {}),
      ...(ctx?.deviceId || this.vault.getDeviceId()
        ? { deviceId: ctx?.deviceId ?? this.vault.getDeviceId() ?? undefined }
        : {}),
      scopeNotice: SNAPSHOT_SCOPE_NOTICE,
      restoreSession: st.restoreSession ?? null,
    };
  }

  private async verifyDestination(patch?: Partial<SnapshotRemoteConfig>): Promise<SnapshotDestinationCheck> {
    const cur = this.loadConfig().remote;
    const merged: SnapshotRemoteConfig = {
      ...cur,
      ...patch,
    };
    if (merged.kind === 'none') {
      return {
        ok: false,
        kind: 'none',
        writable: false,
        supportsRetention: false,
        error: '尚未配置远端备份位置',
      };
    }
    const store = this.remoteStore(merged);
    if (!store) {
      return {
        ok: false,
        kind: merged.kind,
        target: merged.target,
        writable: false,
        supportsRetention: false,
        error: '远端备份位置配置不完整或当前适配器不可用',
      };
    }
    return store.verifyDestination({ maxBytes: merged.maxBytes });
  }

  private async updateConfig(patch: SnapshotConfigPatch): Promise<{ config: SnapshotConfig; notice?: string }> {
    const cur = this.loadConfig();
    const nextRemote: SnapshotRemoteConfig = {
      ...cur.remote,
      ...(patch.remote ?? {}),
    };
    const next: SnapshotConfig = sanitizeConfig({
      autoDaily: patch.autoDaily ?? cur.autoDaily,
      retention: {
        ...cur.retention,
        ...(patch.retention ?? {}),
      },
      remote: nextRemote,
    });

    if (next.remote.kind === 'directory' && next.remote.target) {
      next.remote.target = resolveSafeRemoteDirectory(
        next.remote.target,
        this.allowedRemoteRoots(),
        this.resolveVaultDir(),
      );
    }

    if (patch.remote?.enabled === true) {
      if (nextRemote.acknowledgedLocalFieldsUpload !== true) {
        throw new HttpError(
          400,
          '开启远端整库备份前，请先确认已了解库内本机字段与历史记录会随整库密文离开本机（acknowledgedLocalFieldsUpload: true）',
        );
      }
      if (nextRemote.kind === 'none') {
        throw new HttpError(400, '开启远端整库备份前请先配置独立私有备份位置');
      }
      const check = await this.verifyDestination(nextRemote);
      if (!check.ok) {
        throw new HttpError(400, `远端备份位置核验失败：${check.error ?? '不可用'}`);
      }
      next.remote.enabled = true;
    }

    this.saveConfig(next);
    return {
      config: next,
      ...(next.remote.enabled ? { notice: SNAPSHOT_SCOPE_NOTICE } : {}),
    };
  }

  private async listSnapshots(opts: {
    source?: 'all' | SnapshotSource;
    deviceId?: string;
  }): Promise<{ snapshots: SnapshotRecord[]; incompleteCount: number }> {
    const source = opts.source ?? 'all';
    const cfg = this.loadConfig();
    const snapshots: SnapshotRecord[] = [];
    let incompleteCount = 0;

    if (source === 'all' || source === 'local') {
      try {
        const res = await listCompleteSnapshots(this.localStore(), 'local', opts.deviceId);
        snapshots.push(...res.snapshots);
        incompleteCount += res.incompleteCount;
      } catch {
        // 本地目录尚不存在时忽略
      }
    }

    if (source === 'all' || source === 'remote') {
      const rStore = this.remoteStore(cfg.remote);
      if (rStore) {
        const res = await listCompleteSnapshots(rStore, 'remote', opts.deviceId);
        snapshots.push(...res.snapshots);
        incompleteCount += res.incompleteCount;
      }
    }

    snapshots.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.snapshotId.localeCompare(a.snapshotId));
    return { snapshots, incompleteCount };
  }

  private async createSnapshot(opts: { upload?: boolean; label?: string } = {}): Promise<SnapshotCreateResult> {
    if (this.restoring || this.loadState().restoreSession?.phase === 'offline_review') {
      throw new HttpError(409, '正在执行灾难恢复或处于离线复核阶段，暂不允许创建新快照');
    }
    const ctx = this.resolveContext();
    if (!ctx) {
      throw new HttpError(409, '隐私尚未启用，无法创建整库快照');
    }

    const now = this.nowFn();
    const nowIso = now.toISOString();
    const snapshotId = makeSnapshotId(now);
    const cfg = this.loadConfig();

    // 复用现有每日一致性快照机制（不阻断按需生成最新副本）
    try {
      this.vault.databaseForSnapshot?.ensureDailySnapshot(now);
    } catch {
      // 每日快照失败不阻断独立加密快照流程
    }

    const tempDir = path.join(ctx.vaultDir, `.tmp-snapshot-${snapshotId}`);
    const stagedSqlite = path.join(tempDir, 'vault.db');
    fs.mkdirSync(tempDir, { recursive: true });

    try {
      // 1. 生成一致性独立副本（绝不直接复制正在写入的主库文件）
      createConsistentSqliteCopy(ctx.dbPath, stagedSqlite);

      // 2. 校验可读性、格式版本与关键记录解密
      const verified = verifySqliteSnapshot(stagedSqlite, ctx.dataKey);

      // 3. 按用途派生备份密钥并分块加密
      const bundle = encryptSnapshotFile({
        sqlitePath: stagedSqlite,
        dataKey: ctx.dataKey,
        snapshotId,
        deviceId: ctx.deviceId,
        createdAt: nowIso,
        schemaVersion: verified.schemaVersion,
        counts: verified.counts,
        label: opts.label,
        chunkSize: this.chunkSize,
      });

      // 4. 写入本地加密快照库并回读校验后发布完成标记
      const lStore = this.localStore();
      await uploadSnapshotVerified({
        store: lStore,
        manifest: bundle.manifest,
        manifestRaw: bundle.manifestRaw,
        chunks: bundle.chunks,
        completedAt: nowIso,
      });
      await refreshStoreIndex(lStore, 'local').catch(() => {});

      const localRecord = manifestToRecord(bundle.manifest, 'local', lStore.location);

      // 5. 新副本验证成功后再按保留策略清理本地旧快照（至少保留 1 个）
      const prunedLocal = await this.pruneStore(lStore, 'local', cfg.retention, snapshotId);

      // 6. 可选上传至独立私有远端备份（失败单独告警，不阻断日常同步与本地快照）
      let remoteRecord: SnapshotRecord | undefined;
      let remoteError: string | undefined;
      let prunedRemote = 0;
      const shouldUpload = opts.upload ?? cfg.remote.enabled;

      if (shouldUpload) {
        const rStore = this.remoteStore(cfg.remote);
        if (!rStore) {
          remoteError = '远端备份位置未配置或不可用';
        } else {
          try {
            const destCheck = await rStore.verifyDestination({
              maxBytes: cfg.remote.maxBytes,
              requiredBytes: bundle.manifest.encryptedBytes,
            });
            if (!destCheck.ok) {
              throw new Error(destCheck.error ?? '远端备份目标核验失败');
            }
            await uploadSnapshotVerified({
              store: rStore,
              manifest: bundle.manifest,
              manifestRaw: bundle.manifestRaw,
              chunks: bundle.chunks,
              completedAt: nowIso,
            });
            await refreshStoreIndex(rStore, 'remote').catch(() => {});
            remoteRecord = manifestToRecord(bundle.manifest, 'remote', rStore.location);
            prunedRemote = await this.pruneStore(rStore, 'remote', cfg.retention, snapshotId);
          } catch (e) {
            remoteError = e instanceof Error ? e.message : String(e);
          }
        }
      }

      const st = this.loadState();
      st.lastSuccessAt = nowIso;
      st.lastSnapshotId = snapshotId;
      st.lastSourceDeviceId = ctx.deviceId;
      st.lastSizeBytes = bundle.manifest.encryptedBytes;
      if (remoteError) {
        st.lastError = remoteError;
        st.lastFailedAt = nowIso;
      } else {
        delete st.lastError;
        delete st.lastFailedAt;
      }
      this.saveState(st);

      return {
        ok: true,
        local: localRecord,
        ...(remoteRecord ? { remote: remoteRecord } : {}),
        ...(remoteError ? { remoteError } : {}),
        prunedLocal,
        prunedRemote,
      };
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      this.recordFailure(msg);
      throw e;
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  }

  private async pruneStore(
    store: SnapshotRemoteStore,
    source: SnapshotSource,
    retention: SnapshotConfig['retention'],
    protectSnapshotId?: string,
  ): Promise<number> {
    const { snapshots } = await listCompleteSnapshots(store, source);
    const { prune } = selectSnapshotsToPrune(snapshots, retention, protectSnapshotId);
    let pruned = 0;
    for (const item of prune) {
      try {
        await store.deleteSnapshot(item.deviceId, item.snapshotId);
        pruned++;
      } catch {
        // 清理失败不影响主流程
      }
    }
    if (pruned > 0) {
      await refreshStoreIndex(store, source).catch(() => {});
    }
    return pruned;
  }

  private async pruneAll(): Promise<SnapshotPruneResult> {
    const cfg = this.loadConfig();
    const lStore = this.localStore();
    const prunedLocal = await this.pruneStore(lStore, 'local', cfg.retention);
    const keptLocal = (await listCompleteSnapshots(lStore, 'local')).snapshots.length;

    let prunedRemote = 0;
    let keptRemote = 0;
    const rStore = this.remoteStore(cfg.remote);
    if (rStore) {
      prunedRemote = await this.pruneStore(rStore, 'remote', cfg.retention);
      keptRemote = (await listCompleteSnapshots(rStore, 'remote')).snapshots.length;
    }
    return { prunedLocal, prunedRemote, keptLocal, keptRemote };
  }

  private async resolveSnapshotStoreAndDevice(opts: {
    snapshotId: string;
    source?: SnapshotSource;
    deviceId?: string;
  }): Promise<{ store: SnapshotRemoteStore; source: SnapshotSource; deviceId: string }> {
    const cfg = this.loadConfig();
    const trySources: SnapshotSource[] = opts.source ? [opts.source] : ['local', 'remote'];

    for (const src of trySources) {
      const store = src === 'local' ? this.localStore() : this.remoteStore(cfg.remote);
      if (!store) continue;
      const devices = opts.deviceId ? [opts.deviceId] : await store.listDevices();
      for (const dev of devices) {
        const ids = await store.listSnapshotIds(dev);
        if (ids.includes(opts.snapshotId)) {
          return { store, source: src, deviceId: dev };
        }
      }
    }
    throw new HttpError(404, `未找到快照 ${opts.snapshotId}`);
  }

  /** 在隔离目录内下载、校验、解密并验证 SQLite 快照，不触碰任何线上库 */
  private async materializeVerifiedSnapshot(opts: {
    snapshotId: string;
    source?: SnapshotSource;
    deviceId?: string;
    dataKey: Buffer;
    workDir: string;
  }): Promise<{
    manifest: SnapshotManifest;
    manifestSha256: string;
    source: SnapshotSource;
    location: string;
    sqlitePath: string;
    schemaVersion: number;
    integrityOk: boolean;
    counts: SnapshotCounts;
  }> {
    const { store, source, deviceId } = await this.resolveSnapshotStoreAndDevice({
      snapshotId: opts.snapshotId,
      source: opts.source,
      deviceId: opts.deviceId,
    });

    const completeRaw = await store.getComplete(deviceId, opts.snapshotId);
    if (!completeRaw) {
      throw new SnapshotIncompleteError('快照缺少完成标记，可能上传中断，不可恢复');
    }
    const marker = parseCompleteMarker(completeRaw);
    if (!marker || marker.snapshotId !== opts.snapshotId || marker.deviceId !== deviceId) {
      throw new SnapshotIncompleteError('快照完成标记损坏或不匹配');
    }

    const manifestRaw = await store.getManifest(deviceId, opts.snapshotId);
    if (!manifestRaw) {
      throw new SnapshotIncompleteError('快照缺少清单文件');
    }
    if (sha256Hex(manifestRaw) !== marker.manifestSha256) {
      throw new VaultCorruptError('快照清单哈希与完成标记不一致');
    }

    const manifest = parseSnapshotManifest(manifestRaw);
    if (manifest.chunkCount !== marker.chunkCount) {
      throw new SnapshotIncompleteError('快照分块数量与完成标记不一致');
    }

    const chunks: Array<Buffer | null> = [];
    for (let i = 0; i < manifest.chunkCount; i++) {
      chunks.push(await store.getChunk(deviceId, opts.snapshotId, i));
    }

    fs.mkdirSync(opts.workDir, { recursive: true });
    const sqlitePath = path.join(opts.workDir, 'restored.db');

    decryptSnapshotToFile({
      manifest,
      chunks,
      dataKey: opts.dataKey,
      outputPath: sqlitePath,
    });

    const verified = verifySqliteSnapshot(sqlitePath, opts.dataKey);
    return {
      manifest,
      manifestSha256: marker.manifestSha256,
      source,
      location: store.location,
      sqlitePath,
      schemaVersion: verified.schemaVersion,
      integrityOk: verified.integrityOk,
      counts: verified.counts,
    };
  }

  private resolveKeyForRecovery(recoveryCode?: string): Buffer {
    if (typeof recoveryCode === 'string' && recoveryCode.trim()) {
      try {
        return decodeRecoveryCode(recoveryCode);
      } catch (e) {
        throw new HttpError(400, e instanceof Error ? e.message : '恢复码无效');
      }
    }
    const ctx = this.resolveContext();
    if (!ctx?.dataKey) {
      throw new HttpError(400, '请提供恢复码以解密快照');
    }
    return ctx.dataKey;
  }

  private currentDbCounts(): SnapshotCounts | null {
    const ctx = this.resolveContext();
    if (!ctx || !fs.existsSync(ctx.dbPath)) return null;
    const tempDir = path.join(ctx.vaultDir, `.tmp-count-${crypto.randomBytes(4).toString('hex')}`);
    const copyPath = path.join(tempDir, 'current.db');
    try {
      createConsistentSqliteCopy(ctx.dbPath, copyPath);
      return verifySqliteSnapshot(copyPath, ctx.dataKey).counts;
    } catch {
      return null;
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  }

  private pruneExpiredPreviewTokens(nowMs: number): void {
    for (const [tok, rec] of this.previewTokens) {
      if (rec.expiresAt <= nowMs) this.previewTokens.delete(tok);
    }
  }

  private async previewRestore(opts: {
    snapshotId: string;
    source?: SnapshotSource;
    deviceId?: string;
    recoveryCode?: string;
  }): Promise<SnapshotRestorePreview> {
    this.assertUnlocked();
    const dataKey = this.resolveKeyForRecovery(opts.recoveryCode);
    const baseDir = this.resolveVaultDir();
    const workDir = path.join(baseDir, `.tmp-preview-${crypto.randomBytes(6).toString('hex')}`);
    try {
      const mat = await this.materializeVerifiedSnapshot({
        snapshotId: opts.snapshotId,
        source: opts.source,
        deviceId: opts.deviceId,
        dataKey,
        workDir,
      });
      const currentDeviceId = this.resolveContext()?.deviceId ?? this.vault.getDeviceId();
      const crossDevice = Boolean(currentDeviceId && currentDeviceId !== mat.manifest.deviceId);
      const currentCounts = this.currentDbCounts();
      const nowMs = this.nowFn().getTime();
      this.pruneExpiredPreviewTokens(nowMs);
      const previewToken = crypto.randomBytes(24).toString('base64url');
      const expiresAt = nowMs + PREVIEW_TOKEN_TTL_MS;
      this.previewTokens.set(previewToken, {
        snapshotId: mat.manifest.snapshotId,
        source: mat.source,
        deviceId: mat.manifest.deviceId,
        manifestSha256: mat.manifestSha256,
        targetDeviceId: currentDeviceId ?? null,
        kid: mat.manifest.kid,
        expiresAt,
      });
      return {
        ok: true,
        previewToken,
        previewExpiresAt: new Date(expiresAt).toISOString(),
        snapshot: manifestToRecord(mat.manifest, mat.source, mat.location),
        schemaVersion: mat.schemaVersion,
        integrityOk: mat.integrityOk,
        crossDevice,
        counts: diffCounts(mat.counts, currentCounts),
        warning: `恢复到 ${mat.manifest.createdAt} 之后产生的新增或修改记录可能丢失；恢复后将先离线打开复核，并清除本机身份映射与旧登录结论。`,
        missingExternalDeps: [...SNAPSHOT_EXTERNAL_DEPENDENCIES],
      };
    } catch (e) {
      throw this.toHttpError(e);
    } finally {
      fs.rmSync(workDir, { recursive: true, force: true });
    }
  }

  /** 另机恢复演练：仅凭恢复码在隔离目录解密与校验快照，不触碰任何原库 */
  private async drillRestore(opts: {
    snapshotId: string;
    source?: SnapshotSource;
    deviceId?: string;
    recoveryCode: string;
  }): Promise<SnapshotDrillResult> {
    if (typeof opts.recoveryCode !== 'string' || !opts.recoveryCode.trim()) {
      return {
        ok: false,
        snapshotId: opts.snapshotId,
        source: opts.source ?? 'remote',
        decrypted: false,
        integrityOk: false,
        missingExternalDeps: [...SNAPSHOT_EXTERNAL_DEPENDENCIES],
        error: '另机恢复演练必须提供恢复码',
      };
    }

    let dataKey: Buffer;
    try {
      dataKey = decodeRecoveryCode(opts.recoveryCode);
    } catch (e) {
      return {
        ok: false,
        snapshotId: opts.snapshotId,
        source: opts.source ?? 'remote',
        decrypted: false,
        integrityOk: false,
        missingExternalDeps: [...SNAPSHOT_EXTERNAL_DEPENDENCIES],
        error: e instanceof Error ? e.message : '恢复码无效',
      };
    }

    const baseDir = this.resolveVaultDir();
    const workDir = path.join(baseDir, `.tmp-drill-${crypto.randomBytes(6).toString('hex')}`);
    try {
      const mat = await this.materializeVerifiedSnapshot({
        snapshotId: opts.snapshotId,
        source: opts.source,
        deviceId: opts.deviceId,
        dataKey,
        workDir,
      });
      return {
        ok: true,
        snapshotId: mat.manifest.snapshotId,
        source: mat.source,
        decrypted: true,
        integrityOk: mat.integrityOk,
        schemaVersion: mat.schemaVersion,
        counts: mat.counts,
        missingExternalDeps: [...SNAPSHOT_EXTERNAL_DEPENDENCIES],
      };
    } catch (e) {
      return {
        ok: false,
        snapshotId: opts.snapshotId,
        source: opts.source ?? 'remote',
        decrypted: false,
        integrityOk: false,
        missingExternalDeps: [...SNAPSHOT_EXTERNAL_DEPENDENCIES],
        error: e instanceof Error ? e.message : String(e),
      };
    } finally {
      fs.rmSync(workDir, { recursive: true, force: true });
    }
  }

  private async executeRestore(opts: {
    snapshotId: string;
    source?: SnapshotSource;
    deviceId?: string;
    recoveryCode?: string;
    previewToken?: unknown;
    confirm: unknown;
  }): Promise<SnapshotRestoreResult> {
    if (opts.confirm !== true) {
      throw new HttpError(400, '执行整库恢复必须显式确认（confirm: true）');
    }
    this.assertUnlocked();

    const nowMs = this.nowFn().getTime();
    this.pruneExpiredPreviewTokens(nowMs);
    if (typeof opts.previewToken !== 'string' || !opts.previewToken.trim()) {
      throw new HttpError(400, '恢复前必须先执行预检并传入有效的 previewToken');
    }
    const previewRec = this.previewTokens.get(opts.previewToken);
    if (!previewRec || previewRec.expiresAt <= nowMs) {
      this.previewTokens.delete(opts.previewToken);
      throw new HttpError(400, '预检令牌无效或已过期，请重新执行预检');
    }
    if (
      previewRec.snapshotId !== opts.snapshotId ||
      (opts.source && previewRec.source !== opts.source) ||
      (opts.deviceId && previewRec.deviceId !== opts.deviceId)
    ) {
      throw new HttpError(400, '预检令牌与当前恢复目标不匹配，请重新执行预检');
    }

    if (this.restoring) {
      throw new HttpError(409, '已有正在进行的恢复流程');
    }
    const existingState = this.loadState();
    if (existingState.restoreSession?.phase === 'offline_review') {
      throw new HttpError(409, '当前已有待复核的恢复会话，请先完成复核或撤销回退');
    }

    const ctx = this.resolveContext();
    if (!ctx) {
      throw new HttpError(409, '隐私尚未启用，无法执行整库替换');
    }
    if (previewRec.targetDeviceId && previewRec.targetDeviceId !== ctx.deviceId) {
      throw new HttpError(400, '预检令牌对应的目标设备已变化，请重新执行预检');
    }

    // 单次消费预检令牌
    this.previewTokens.delete(opts.previewToken);

    const dataKey = this.resolveKeyForRecovery(opts.recoveryCode);
    const originalKey = Buffer.from(ctx.dataKey);
    const originalKid = ctx.kid;
    const restoredKid = computeKid(dataKey);
    const keyChanged = restoredKid !== originalKid;

    const sessionId = `restore-${crypto.randomBytes(6).toString('hex')}`;
    const workDir = path.join(ctx.vaultDir, `.tmp-${sessionId}`);
    const rollbackDir = path.join(ctx.vaultDir, 'restore-rollback', sessionId);
    const rollbackDbPath = path.join(rollbackDir, 'vault.db');

    this.restoring = true;
    this.remoteDiffPreviewedSessions.clear();
    let paused = false;
    let rollbackCreated = false;
    let rollbackSha256: string | undefined;

    try {
      // 1. 先在隔离位置完成解密、完整性、格式版本与关键条目校验；失败绝不触碰原库
      const mat = await this.materializeVerifiedSnapshot({
        snapshotId: opts.snapshotId,
        source: opts.source ?? previewRec.source,
        deviceId: opts.deviceId ?? previewRec.deviceId,
        dataKey,
        workDir,
      });
      if (mat.manifestSha256 !== previewRec.manifestSha256) {
        throw new HttpError(409, '目标快照内容在预检后发生变化，请重新预检');
      }

      const targetDeviceId = ctx.deviceId;
      const crossDevice = mat.manifest.deviceId !== targetDeviceId;

      // 2. 在隔离副本上预处理：保留目标设备身份、重建同步游标、清除本机映射与历史登录结论
      prepareStagedDbForRestore({
        stagedPath: mat.sqlitePath,
        dataKey,
        targetDeviceId,
      });

      // 3. 暂停写入、分片同步、跨机同步与检查任务，关闭旧连接
      await this.vault.pauseForRestore?.({
        reason: `restore:${mat.manifest.snapshotId}`,
        offlineReview: true,
      });
      paused = true;

      // 4. 制作当前库的一致性可回退副本（通过 VACUUM INTO 合并任何未刷盘 WAL，无 -wal/-shm 依赖）
      fs.mkdirSync(rollbackDir, { recursive: true });
      if (fs.existsSync(ctx.dbPath)) {
        createConsistentSqliteCopy(ctx.dbPath, rollbackDbPath, { readOnly: false });
        verifySqliteSnapshot(rollbackDbPath, originalKey);
        rollbackSha256 = sha256Hex(fs.readFileSync(rollbackDbPath));
        rollbackCreated = true;
      }

      // 5. 整体切换数据库文件（移除旧 WAL/SHM，避免混用旧日志）
      if (this.opts.beforeSwapHook) {
        await this.opts.beforeSwapHook(mat.sqlitePath, ctx.dbPath);
      }
      removeWalFiles(ctx.dbPath);
      copyFileReplace(mat.sqlitePath, ctx.dbPath);

      // 6. 以离线复核模式重开数据库（保持同步暂停、保留设备身份、游标已重建、本机映射已失效）
      await this.vault.reopenAfterRestore?.({
        targetDeviceId,
        sourceDeviceId: mat.manifest.deviceId,
        crossDevice,
        resetSyncCursors: true,
        invalidateLocalMappings: true,
        keepSyncPaused: true,
        key: keyChanged ? dataKey : undefined,
      });

      this.rollbackKeys.set(sessionId, originalKey);

      const session: SnapshotRestoreSession = {
        sessionId,
        phase: 'offline_review',
        snapshotId: mat.manifest.snapshotId,
        source: mat.source,
        sourceDeviceId: mat.manifest.deviceId,
        targetDeviceId,
        crossDevice,
        startedAt: this.nowFn().toISOString(),
        rollbackPath: rollbackDbPath,
        ...(rollbackSha256 ? { rollbackSha256 } : {}),
        originalKid,
        restoredKid,
        syncPaused: true,
        localMappingsInvalidated: true,
      };

      const st = this.loadState();
      st.restoreSession = session;
      this.saveState(st);

      return {
        ok: true,
        session,
        counts: mat.counts,
        nextStep: '已离线打开恢复副本并清除旧登录结论与本机映射。请复核数据并预览远端差异后，选择完成合并或撤销回退。',
      };
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (paused) {
        // 切换或重开失败：自动恢复一致性原库并保留失败摘要
        try {
          if (rollbackCreated && fs.existsSync(rollbackDbPath)) {
            removeWalFiles(ctx.dbPath);
            copyFileReplace(rollbackDbPath, ctx.dbPath);
          }
          await this.vault.abortRestore?.(keyChanged ? { restoreKey: originalKey } : undefined);
        } catch {
          const failure = '整库恢复失败，自动回退未完成。请保留原库和回退副本，暂停同步并人工复核。';
          this.recordFailure(failure);
          throw new HttpError(500, failure);
        }
        this.recordFailure(`整库恢复失败并已回退原库：${msg}`);
      }
      throw this.toHttpError(e);
    } finally {
      this.restoring = false;
      fs.rmSync(workDir, { recursive: true, force: true });
    }
  }

  private async previewRemoteDiff(): Promise<{
    session: SnapshotRestoreSession | null;
    diff: VaultRestoreRemoteDiff | null;
  }> {
    if (this.restoring) {
      throw new HttpError(409, '已有恢复切换、完成或回退操作正在进行，暂无法预览远端差异');
    }
    const session = this.loadState().restoreSession ?? null;
    if (!session || session.phase !== 'offline_review') {
      return { session, diff: null };
    }
    // 每次重新预览前先失效旧预览记录，确保失败后不能沿用过往预览结果
    this.remoteDiffPreviewedSessions.delete(session.sessionId);
    const diff = (await this.vault.previewRemoteDiff?.()) ?? null;
    if (diff && typeof diff.checkedAt === 'string') {
      const latest = this.loadState().restoreSession;
      if (latest && latest.phase === 'offline_review' && latest.sessionId === session.sessionId) {
        this.remoteDiffPreviewedSessions.set(session.sessionId, diff.checkedAt);
      }
    }
    return { session, diff };
  }

  private async completeRestore(opts: {
    mode?: 'merge' | 'promote_selected';
    itemIds?: string[];
  }): Promise<SnapshotRestoreCompleteResult> {
    if (this.restoring) {
      throw new HttpError(409, '已有恢复切换、完成或回退操作正在进行，请勿并发重复操作');
    }
    const st = this.loadState();
    const session = st.restoreSession;
    if (!session || session.phase !== 'offline_review') {
      throw new HttpError(409, '当前没有处于离线复核阶段的恢复会话');
    }
    if (!this.remoteDiffPreviewedSessions.has(session.sessionId)) {
      throw new HttpError(409, '请先执行只读远端差异预览（restore.remoteDiff）成功后再确认完成恢复');
    }

    this.restoring = true;
    try {
      const mode = opts.mode === 'promote_selected' ? 'promote_selected' : 'merge';
      const res = (await this.vault.applyRestoreResolution?.({
        mode,
        itemIds: opts.itemIds,
      })) ?? { promotedCount: 0 };

      await this.vault.resumeAfterRestore?.({ triggerSync: true });

      // 清理回退副本、内存密钥缓存与差异预览记录
      this.remoteDiffPreviewedSessions.delete(session.sessionId);
      this.rollbackKeys.delete(session.sessionId);
      try {
        const safeRollback = assertSafeRollbackFile(session.rollbackPath, this.resolveVaultDir());
        fs.rmSync(path.dirname(safeRollback), { recursive: true, force: true });
      } catch {
        // 忽略清理失败
      }

      st.restoreSession = {
        ...session,
        phase: 'completed',
        syncPaused: false,
      };
      this.saveState(st);

      return {
        ok: true,
        mode,
        promotedCount: res.promotedCount,
        syncResumed: true,
      };
    } finally {
      this.restoring = false;
    }
  }

  private async rollbackRestore(opts: { recoveryCode?: string } = {}): Promise<SnapshotRestoreRollbackResult> {
    if (this.restoring) {
      throw new HttpError(409, '已有恢复切换、完成或回退操作正在进行，请勿并发重复操作');
    }
    const st = this.loadState();
    const session = st.restoreSession;
    if (!session || session.phase !== 'offline_review') {
      throw new HttpError(409, '当前没有可回退的恢复会话');
    }
    const ctx = this.resolveContext();
    if (!ctx) {
      throw new HttpError(409, '隐私上下文不可用，无法回退原库');
    }

    const safeRollbackPath = assertSafeRollbackFile(session.rollbackPath, ctx.vaultDir, session.rollbackSha256);

    const keyChanged = Boolean(session.originalKid && session.restoredKid && session.originalKid !== session.restoredKid);
    let restoreKey: Buffer | undefined;
    if (keyChanged) {
      const memKey = this.rollbackKeys.get(session.sessionId);
      if (memKey && computeKid(memKey) === session.originalKid) {
        restoreKey = Buffer.from(memKey);
      } else if (typeof opts.recoveryCode === 'string' && opts.recoveryCode.trim()) {
        const parsed = this.resolveKeyForRecovery(opts.recoveryCode);
        if (computeKid(parsed) !== session.originalKid) {
          throw new HttpError(400, '提供的原恢复码与回退副本密钥不匹配');
        }
        restoreKey = parsed;
      } else {
        throw new HttpError(400, '重启后回退至不同密钥的原库需要提供原恢复码（recoveryCode）');
      }
    }

    // 校验回退副本可被原密钥正常解密
    verifySqliteSnapshot(safeRollbackPath, restoreKey ?? ctx.dataKey);

    this.restoring = true;
    try {
      await this.vault.pauseForRestore?.({
        reason: 'restore_rollback',
        offlineReview: false,
        allowReenterForRollback: true,
      });
      removeWalFiles(ctx.dbPath);
      copyFileReplace(safeRollbackPath, ctx.dbPath);
      if (this.vault.abortRestore) {
        await this.vault.abortRestore(restoreKey ? { restoreKey } : undefined);
      } else {
        await this.vault.resumeAfterRestore?.({ triggerSync: false });
      }
      this.remoteDiffPreviewedSessions.delete(session.sessionId);
      this.rollbackKeys.delete(session.sessionId);

      st.restoreSession = {
        ...session,
        phase: 'rolled_back',
        syncPaused: false,
      };
      this.saveState(st);

      return {
        ok: true,
        restoredFrom: safeRollbackPath,
        syncResumed: true,
      };
    } finally {
      this.restoring = false;
    }
  }

  private toHttpError(e: unknown): Error {
    if (e instanceof HttpError) return e;
    if (
      e instanceof VaultKidMismatchError ||
      e instanceof VaultCorruptError ||
      e instanceof SnapshotFormatError ||
      e instanceof SnapshotIncompleteError
    ) {
      return new HttpError(400, e.message);
    }
    return e instanceof Error ? e : new Error(String(e));
  }

  async request(input: unknown): Promise<unknown> {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw new HttpError(400, '快照请求体必须是 JSON 对象');
    }
    // 隐私锁定期间所有快照接口一律不可用
    this.assertUnlocked();

    const req = input as SnapshotRequest;
    if ('snapshotId' in req && typeof req.snapshotId === 'string') {
      assertSafeId(req.snapshotId, 'snapshotId');
    }
    if ('deviceId' in req && typeof req.deviceId === 'string' && req.deviceId) {
      assertSafeId(req.deviceId, 'deviceId');
    }

    switch (req.action) {
      case 'status':
        return this.getStatus();
      case 'config.get':
        return this.loadConfig();
      case 'config.update':
        return this.updateConfig(req.config ?? {});
      case 'remote.verify':
        return this.verifyDestination(req.config);
      case 'list':
        return this.listSnapshots({ source: req.source, deviceId: req.deviceId });
      case 'create':
        return this.createSnapshot({ upload: req.upload, label: req.label });
      case 'prune':
        return this.pruneAll();
      case 'preview':
        if (typeof req.snapshotId !== 'string' || !req.snapshotId) {
          throw new HttpError(400, '缺少 snapshotId');
        }
        return this.previewRestore(req);
      case 'drill':
        if (typeof req.snapshotId !== 'string' || !req.snapshotId) {
          throw new HttpError(400, '缺少 snapshotId');
        }
        return this.drillRestore(req);
      case 'restore':
        if (typeof req.snapshotId !== 'string' || !req.snapshotId) {
          throw new HttpError(400, '缺少 snapshotId');
        }
        return this.executeRestore(req);
      case 'restore.status':
        return this.loadState().restoreSession ?? null;
      case 'restore.remoteDiff':
        return this.previewRemoteDiff();
      case 'restore.complete':
        return this.completeRestore({ mode: req.mode, itemIds: req.itemIds });
      case 'restore.rollback':
        return this.rollbackRestore({ recoveryCode: req.recoveryCode });
      default:
        throw new HttpError(400, `未知的快照操作：${String((req as { action?: unknown }).action)}`);
    }
  }
}

export function createSnapshotService(
  vault: SnapshotVaultLike,
  opts: SnapshotServiceOptions = {},
): SnapshotService {
  return new SnapshotServiceImpl(vault, opts);
}
