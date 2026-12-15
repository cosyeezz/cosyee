// 备份代理与数据代理（VaultService）之间的对接契约：
// 数据代理在 VaultService 上实现 databaseForSnapshot 与恢复生命周期方法；
// 备份代理通过本契约读取快照上下文、编排恢复锁/暂停/重开/游标重建与本机映射失效。
import type { VaultRestoreRemoteDiff } from '../../../shared/src/snapshot.js';
import type { VaultDb } from './db.js';

export interface VaultSnapshotContext {
  /** vault 数据根目录（包含 vault.db、snapshots/ 等） */
  vaultDir: string;
  /** 当前主库文件路径（通常为 <vaultDir>/vault.db） */
  dbPath: string;
  /** 本机设备 ID */
  deviceId: string;
  /** 32 字节隐私数据密钥副本（仅用于 HKDF 派生独立备份密钥，不落盘、不上传） */
  dataKey: Buffer;
  /** 数据密钥 kid */
  kid: string;
  /** 日常分片同步最近成功时间 */
  lastSyncAt?: string;
}

export interface VaultRestorePauseOptions {
  /** 暂停原因说明 */
  reason: string;
  /** 恢复后先进入离线复核模式，禁止自动触发分片同步和跨机同步 */
  offlineReview?: boolean;
  /** 离线复核阶段手动回退时允许在已持恢复锁状态下重入以关闭当前连接 */
  allowReenterForRollback?: boolean;
}

export interface VaultRestoreReopenOptions {
  /** 保留目标设备自身身份（不得继承来源设备 ID） */
  targetDeviceId: string;
  /** 快照来源设备 ID */
  sourceDeviceId?: string;
  /** 是否跨机恢复（跨机恢复清除来源设备映射，同机恢复也需失效本机实例映射与登录结论） */
  crossDevice: boolean;
  /** 重建同步游标（清理 sync_files 的远端 SHA / dirty 状态，避免整库恢复自动覆盖远端） */
  resetSyncCursors: boolean;
  /** 失效本机浏览器身份映射、历史登录结论、手动确认与待执行检查调度 */
  invalidateLocalMappings: boolean;
  /** 重开后继续保持同步暂停，等待离线复核完成 */
  keepSyncPaused?: boolean;
  /** 若使用恢复码替换密钥，传入新的 32 字节数据密钥 */
  key?: Buffer;
}

export interface VaultRestoreResolutionOptions {
  /** 默认按条目合并；promote_selected 仅为选定条目生成新修订，不整库覆盖其他设备 */
  mode: 'merge' | 'promote_selected';
  itemIds?: string[];
}

export interface VaultRestoreHost {
  /** 返回当前已打开的 VaultDb 实例（未启用、已关闭或处于恢复暂停态时返回 null） */
  readonly databaseForSnapshot: VaultDb | null;

  /** 获取快照生成与加密所需上下文（未启用时返回 null） */
  getSnapshotContext?: () => VaultSnapshotContext | null;

  /**
   * 进入灾难恢复锁：
   * 暂停写入、日常分片同步、跨机同步与登录态检查任务，关闭旧 SQLite 连接。
   * 并发调用应拒绝，避免两个恢复流程交错。
   */
  pauseForRestore?: (opts: VaultRestorePauseOptions) => Promise<void>;

  /**
   * 整库文件切换完成后重新打开数据库：
   * 1. 保留目标设备 device_id；
   * 2. 重建同步游标（不自动覆盖远端）；
   * 3. 失效本机映射、丢弃旧调度任务与历史登录结论；
   * 4. 若 keepSyncPaused 为 true，保持离线复核态。
   */
  reopenAfterRestore?: (opts: VaultRestoreReopenOptions) => Promise<void>;

  /**
   * 离线复核确认完成后恢复写入、分片同步、跨机同步与检查任务，并释放恢复锁。
   */
  resumeAfterRestore?: (opts?: { triggerSync?: boolean }) => Promise<void>;

  /**
   * 切换失败或用户撤销恢复后，基于原库重新打开并释放恢复锁。
   * 若恢复期间曾切换密钥，应恢复原密钥与 keystore。
   */
  abortRestore?: (opts?: { restoreKey?: Buffer }) => Promise<void>;

  /**
   * 离线复核阶段可选：预览本机恢复后数据与远端的差异。
   */
  previewRemoteDiff?: () => Promise<VaultRestoreRemoteDiff | null>;

  /**
   * 离线复核确认阶段可选：按条目合并或为指定旧条目生成新修订。
   */
  applyRestoreResolution?: (opts: VaultRestoreResolutionOptions) => Promise<{ promotedCount: number }>;
}

/** 供 snapshotService 消费的最小 VaultService 视图（兼容当前与扩展后的 VaultService） */
export interface SnapshotVaultLike extends Partial<VaultRestoreHost> {
  isEnabled(): boolean;
  isLocked?(): boolean;
  getDeviceId(): string | null;
  getStatus(): { lastSyncAt?: string };
}
