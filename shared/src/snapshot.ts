// 整库加密快照与灾难恢复：前后端共享契约（设计见 docs/vault-login-design.md 第 6 节）

export const SNAPSHOT_FORMAT_VERSION = 1;
export const DEFAULT_SNAPSHOT_DAILY_RETENTION = 7;
export const DEFAULT_SNAPSHOT_WEEKLY_RETENTION = 4;

export type SnapshotBackupMode = 'local_only' | 'remote_enabled';
export type SnapshotRemoteKind = 'none' | 'directory' | 'custom';
export type SnapshotSource = 'local' | 'remote';

export interface SnapshotRetentionPolicy {
  /** 保留最近 N 个日版本（默认 7） */
  daily: number;
  /** 保留最近 N 个周版本（默认 4） */
  weekly: number;
}

export interface SnapshotRemoteConfig {
  /** 默认 false（仅本地） */
  enabled: boolean;
  /** 独立私有备份位置类型 */
  kind: SnapshotRemoteKind;
  /** 私有目录路径或自定义远端标识 */
  target?: string;
  /** 可选容量上限（字节） */
  maxBytes?: number;
  /** 启用远端整库备份前，用户需确认已了解本机字段与历史会随整库密文离开本机 */
  acknowledgedLocalFieldsUpload?: boolean;
}

export interface SnapshotConfig {
  /** 自动每日快照开关（默认 true） */
  autoDaily: boolean;
  /** 快照保留策略 */
  retention: SnapshotRetentionPolicy;
  /** 远端整库备份配置（默认关闭） */
  remote: SnapshotRemoteConfig;
}

export interface SnapshotConfigPatch {
  autoDaily?: boolean;
  retention?: Partial<SnapshotRetentionPolicy>;
  remote?: Partial<SnapshotRemoteConfig>;
}

export interface SnapshotExternalDependency {
  id: 'recovery_code' | 'device_keystore' | 'browser_profiles' | 'external_files';
  label: string;
  includedInSnapshot: false;
  note: string;
}

export interface SnapshotCounts {
  items: number;
  accounts: number;
  sites: number;
  rules: number;
  tags: number;
  blobs: number;
}

export interface SnapshotRecord {
  snapshotId: string;
  deviceId: string;
  createdAt: string;
  formatVersion: number;
  schemaVersion: number;
  kid: string;
  /** 原始 SQLite 副本大小（字节） */
  plainBytes: number;
  /** 加密后总大小（字节） */
  encryptedBytes: number;
  chunkCount: number;
  source: SnapshotSource;
  /** 所在存储位置描述（不暴露敏感凭据） */
  location: string;
  counts?: SnapshotCounts;
  label?: string;
  /** 本快照是否包含库内本机字段 */
  includesLocalFields: true;
}

export interface SnapshotDestinationCheck {
  ok: boolean;
  kind: SnapshotRemoteKind;
  target?: string;
  writable: boolean;
  supportsRetention: boolean;
  availableBytes?: number;
  maxBytes?: number;
  usedBytes?: number;
  error?: string;
}

export interface SnapshotStatusResponse {
  mode: SnapshotBackupMode;
  /** 界面展示标签：远端未启用时为「仅本地」 */
  modeLabel: string;
  config: SnapshotConfig;
  /** 日常分片同步最近成功时间（来自 VaultStatus） */
  lastShardSyncAt?: string;
  /** 最近一次成功快照时间 */
  lastSuccessAt?: string;
  lastSnapshotId?: string;
  lastSourceDeviceId?: string;
  lastSizeBytes?: number;
  /** 最近一次本地或远端快照失败信息（独立告警，不阻断日常同步） */
  lastError?: string;
  lastFailedAt?: string;
  /** 本机当前设备 ID */
  deviceId?: string;
  /** 远端整库备份是否会将本机字段随密文上传的说明 */
  scopeNotice: string;
  /** 正在进行中的恢复复核会话（若有） */
  restoreSession: SnapshotRestoreSession | null;
}

export interface SnapshotCreateResult {
  ok: boolean;
  local: SnapshotRecord;
  remote?: SnapshotRecord;
  remoteError?: string;
  prunedLocal: number;
  prunedRemote: number;
}

export interface SnapshotPruneResult {
  prunedLocal: number;
  prunedRemote: number;
  keptLocal: number;
  keptRemote: number;
}

export interface SnapshotCountDiff {
  snapshot: SnapshotCounts;
  current: SnapshotCounts | null;
  delta: SnapshotCounts | null;
}

export interface SnapshotRestorePreview {
  ok: true;
  /** 单次有效预检令牌，执行 restore 时必须原样传回 */
  previewToken: string;
  previewExpiresAt: string;
  snapshot: SnapshotRecord;
  schemaVersion: number;
  integrityOk: boolean;
  crossDevice: boolean;
  counts: SnapshotCountDiff;
  warning: string;
  missingExternalDeps: SnapshotExternalDependency[];
}

export interface SnapshotDrillResult {
  ok: boolean;
  snapshotId: string;
  source: SnapshotSource;
  decrypted: boolean;
  integrityOk: boolean;
  schemaVersion?: number;
  counts?: SnapshotCounts;
  missingExternalDeps: SnapshotExternalDependency[];
  error?: string;
}

export type SnapshotRestorePhase = 'offline_review' | 'completed' | 'rolled_back' | 'failed';

export interface SnapshotRestoreSession {
  sessionId: string;
  phase: SnapshotRestorePhase;
  snapshotId: string;
  source: SnapshotSource;
  sourceDeviceId: string;
  targetDeviceId: string;
  crossDevice: boolean;
  startedAt: string;
  rollbackPath: string;
  /** 回退副本的明文文件 SHA-256，用于回退前完整性校验 */
  rollbackSha256?: string;
  /** 恢复前原库密钥 kid */
  originalKid?: string;
  /** 恢复后快照密钥 kid */
  restoredKid?: string;
  syncPaused: boolean;
  localMappingsInvalidated: boolean;
  error?: string;
}

export interface SnapshotRestoreResult {
  ok: true;
  session: SnapshotRestoreSession;
  counts: SnapshotCounts;
  nextStep: string;
}

export interface VaultRestoreRemoteDiff {
  localOnlyItems: number;
  remoteOnlyItems: number;
  modifiedItems: number;
  checkedAt: string;
}

export interface SnapshotRestoreCompleteResult {
  ok: true;
  mode: 'merge' | 'promote_selected';
  promotedCount: number;
  syncResumed: boolean;
}

export interface SnapshotRestoreRollbackResult {
  ok: true;
  restoredFrom: string;
  syncResumed: boolean;
}

/** POST /api/vault/snapshots 请求体 */
export type SnapshotRequest =
  | { action: 'status' }
  | { action: 'config.get' }
  | { action: 'config.update'; config: SnapshotConfigPatch }
  | { action: 'remote.verify'; config?: Partial<SnapshotRemoteConfig> }
  | { action: 'list'; source?: 'all' | SnapshotSource; deviceId?: string }
  | { action: 'create'; upload?: boolean; label?: string }
  | { action: 'prune' }
  | { action: 'preview'; snapshotId: string; source?: SnapshotSource; deviceId?: string; recoveryCode?: string }
  | { action: 'drill'; snapshotId: string; source?: SnapshotSource; deviceId?: string; recoveryCode: string }
  | { action: 'restore'; snapshotId: string; source?: SnapshotSource; deviceId?: string; recoveryCode?: string; previewToken: string; confirm: true }
  | { action: 'restore.status' }
  | { action: 'restore.remoteDiff' }
  | { action: 'restore.complete'; mode?: 'merge' | 'promote_selected'; itemIds?: string[] }
  | { action: 'restore.rollback'; recoveryCode?: string };
