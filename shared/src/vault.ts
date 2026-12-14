import type { SubagentRoute } from './protocol.ts';

// 通用加密存储 vault：前后端共用的状态与接口契约（设计见 docs/vault-storage-plan.md）

/**
 * - gh_missing：没装 gh
 * - gh_logged_out：gh 没登录
 * - disabled：远端还没有 cosyee-vault，可以首次设置
 * - awaiting_key：远端已有 vault、本机没有数据密钥，正在向其他设备请求（也可输入恢复码）
 * - enabled：已启用
 * - error：密钥读取失败等无法自动恢复的错误（见 error 字段）
 */
export type VaultState = 'gh_missing' | 'gh_logged_out' | 'disabled' | 'awaiting_key' | 'enabled' | 'error';

export interface VaultGhAccount {
  login: string;
  /** 前端用 GET /api/vault/avatar 取图（服务端代理并缓存），这里只表示有没有头像 */
  hasAvatar: boolean;
}

export interface VaultFileStatus {
  /** 远端文件名（不带扩展名），如 'types'、'items-00' */
  file: string;
  dirty: boolean;
  lastOkAt?: string;
  lastError?: string;
  /** 连续失败开始时间，成功后清空 */
  failSince?: string;
}

export interface VaultStatus {
  state: VaultState;
  gh?: VaultGhAccount;
  /** gh 未安装 / 未登录时的引导文字（含命令） */
  ghHint?: string;
  /** 如 'login/cosyee-vault' */
  repo?: string;
  syncing: boolean;
  lastSyncAt?: string;
  lastError?: string;
  /** 所有文件中最早的连续失败开始时间 */
  failingSince?: string;
  /** 连续失败满 24 小时：头像红点 + 提示 */
  alert: boolean;
  files: VaultFileStatus[];
  /** awaiting_key 时：开始请求密钥的时间 */
  joiningSince?: string;
  /** state = 'error' 时的说明 */
  error?: string;
}

/** POST /api/vault/setup/begin */
export interface VaultSetupBeginResponse {
  /** 恢复码：13 组 4 字符 Base32 + 1 组校验，用 '-' 连接 */
  recoveryCode: string;
  /** 恢复码在服务端内存中的有效期，过期需重新开始 */
  expiresAt: string;
}

/** POST /api/vault/setup/confirm 请求体 */
export interface VaultSetupConfirmRequest {
  saved: true;
}

/** POST /api/vault/join/recovery 请求体 */
export interface VaultJoinRecoveryRequest {
  code: string;
}

export interface VaultTrashItem {
  id: string;
  /** 条目所属类型键列表 */
  types: string[];
  /** 便于识别的标题（不含秘密值） */
  label: string;
  deletedAt: string;
  /** 回收站到期时间（删除后 30 天） */
  purgeAt: string;
}

export interface VaultHistoryItem {
  seq: number;
  at: string;
  /** 本版本相对上一版本变化的字段名（不含值） */
  fields: string[];
}

/** WS 广播：vault 数据或同步状态变化 */
export interface VaultChangedEvent {
  t: 'vault.changed';
  alert: boolean;
  /** 同一次连续失败满 24 小时后仅在首次触发时为 true，前端据此弹提示条 */
  notify?: true;
}

export type VaultAiRoute = Pick<SubagentRoute, 'backend' | 'group' | 'model' | 'effort'>;

export interface VaultAiConfig {
  enabled: boolean;
  route: VaultAiRoute | null;
  /** 仅整理使用，null 自动选择 Pi。 */
  imageRoute?: VaultAiRoute | null;
}

export interface VaultLockEvent {
  t: 'vault.lock';
  state: 'locked' | 'unlocked';
  expiresAt?: number;
}

export interface VaultAutoLock {
  value: number;
  unit: 'minute' | 'hour';
}

export function isVaultAutoLock(input: unknown): input is VaultAutoLock {
  if (!input || typeof input !== 'object') return false;
  const { value, unit } = input as Partial<VaultAutoLock>;
  return typeof value === 'number' && Number.isInteger(value) && value >= 1
    && ((unit === 'minute' && value <= 1440) || (unit === 'hour' && value <= 24));
}

export function vaultAutoLockMs({ value, unit }: VaultAutoLock): number {
  return value * (unit === 'hour' ? 3_600_000 : 60_000);
}

export interface VaultSettings {
  autoLock: VaultAutoLock;
  ai: { organize: VaultAiConfig; search: VaultAiConfig };
}

export interface VaultSettingsPatch {
  ai?: { organize?: Partial<VaultAiConfig>; search?: Partial<VaultAiConfig> };
}

export const DEFAULT_VAULT_SETTINGS: VaultSettings = {
  autoLock: { value: 15, unit: 'minute' },
  ai: {
    organize: { enabled: true, route: null, imageRoute: null },
    search: { enabled: true, route: null },
  },
};
