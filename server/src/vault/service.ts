// 通用加密存储 vault 第二版（类型模型）核心服务：
// 状态机、密钥生命周期、本地加密库、分片 GitHub 同步、跨机同步、24h 失败通知门闩与对外 API
import crypto from 'node:crypto';
import { sealFieldValue, unsealFieldValue } from './fieldcrypt.js';
import { statSync } from 'node:fs';
import { DEFAULT_VAULT_SETTINGS, isVaultAutoLock, vaultAutoLockMs, type VaultLockEvent, type VaultSettings, type VaultSettingsPatch } from '@cosyee/shared';
import path from 'node:path';
import type {
  VaultChangedEvent,
  VaultHistoryItem,
  VaultSetupBeginResponse,
  VaultState,
  VaultStatus,
  VaultTrashItem,
} from '@cosyee/shared';
import type { Mailbox } from '../collab/mailbox.js';
import type { CollabPeers } from '../collab/peers.js';
import { cosyeeHome } from '../paths.js';
import { GitHubAuthError, GitHubClient, sanitizeGitHubError } from '../twofa/github.js';
import { scheduler } from '../scheduler/index.js';
import { copyVaultSettings, HttpError, sanitizeVaultSettings } from '../workspaces.js';
import {
  VAULT_ATTACHMENT_MIMES,
  computeKid,
  decodeRecoveryCode,
  encodeRecoveryCode,
  generateDataKey,
  type VaultBlobChunkPlaintext,
  type VaultBlobMetaPlaintext,
  type VaultItemsPlaintext,
  type VaultTypesPlaintext,
} from './crypto.js';
import {
  VaultDb,
  type VaultItemFilter,
  type VaultItemPatch,
  type VaultItemView,
  type VaultPatchTypeInput,
  type VaultPutItemOptions,
  type VaultPutTagOptions,
  type VaultTagPatch,
  type VaultTagView,
  type VaultTypeView,
} from './db.js';
import { FileVaultKeystore, type VaultKeystore } from './keystore.js';
import {
  TailscaleWhoisVerifier,
  VaultPeerBridge,
  type VaultWhoisVerifier,
} from './peers.js';
import {
  VAULT_MAX_ATTACHMENT_BYTES,
  blobChunkFileName,
  blobMetaFileName,
  decryptAndAssembleBlob,
  decryptBlobChunk,
  normalizeAttachmentMime,
  parseBlobChunkFileName,
  parseBlobMetaFileName,
  splitAndEncryptBlob,
  type VaultPhotoRef,
} from './attachments.js';
import { VAULT_BLOBS_SYNC_FILE, VAULT_REPO_NAME, VaultRemote } from './remote.js';
import type { VaultPinOtpCode, VaultPinOtpSummary } from './pinOtp.js';
import type { VaultRestoreRemoteDiff } from '../../../shared/src/snapshot.js';
import type {
  VaultRestoreHost,
  VaultRestorePauseOptions,
  VaultRestoreReopenOptions,
  VaultRestoreResolutionOptions,
  VaultSnapshotContext,
} from './snapshotContract.js';
import { shardFileName, type VaultParamDef } from './types.js';

export type VaultChangeOrigin = 'local' | 'remote';
export type VaultChangeKind = 'item' | 'type' | 'tag';
export type VaultChangeListener = (kind: VaultChangeKind, ids: string[], origin: VaultChangeOrigin) => void;
export type VaultEnabledHook = () => Promise<void> | void;

const DEFAULT_SYNC_DEBOUNCE_MS = 2_000;
const VAULT_SYNC_JOB = 'vault.sync';
const VAULT_SNAPSHOT_JOB = 'vault.snapshot';
const DEFAULT_SYNC_INTERVAL_MS = 60 * 60 * 1000;
const DEFAULT_SNAPSHOT_INTERVAL_MS = 6 * 60 * 60 * 1000;
const SETUP_EXPIRY_MS = 10 * 60 * 1000;
const ALERT_THRESHOLD_MS = 24 * 60 * 60 * 1000;
const ALERT_NOTIFIED_META_KEY = 'alert_notified_since';
const RESTORE_OFFLINE_REVIEW_META_KEY = 'restore_offline_review';
const AVATAR_CACHE_TTL_MS = 60 * 60 * 1000;
const AVATAR_FETCH_TIMEOUT_MS = 10_000;
/** 允许的照片附件类型 */
function photoRefId(raw: unknown): string | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const id = (raw as { id?: unknown }).id;
  return typeof id === 'string' && id ? id : null;
}

// 运行时可能比仓库的 Node 类型更新。记录算法以便升级后仍能校验旧密码。
type Argon2 = (
  algorithm: 'argon2id',
  params: { message: string; nonce: Buffer; parallelism: number; tagLength: number; memory: number; passes: number },
  callback: (error: Error | null, result: Buffer) => void,
) => void;
const argon2 = (crypto as typeof crypto & { argon2?: Argon2 }).argon2;

function deriveVerifier(password: string, salt: Buffer, algorithm: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const done = (err: Error | null, result: Buffer) => err ? reject(err) : resolve(result);
    if (algorithm === 'argon2id' && argon2) {
      argon2('argon2id', { message: password, nonce: salt, parallelism: 1, tagLength: 32, memory: 65536, passes: 3 }, done);
    } else if (algorithm === 'scrypt') {
      crypto.scrypt(password, salt, 32, { N: 2 ** 17, r: 8, p: 1, maxmem: 256 * 1024 * 1024 }, done);
    } else {
      reject(new HttpError(503, '当前环境不支持已保存的主密码算法'));
    }
  });
}

export interface VaultServiceOptions {
  getSettings?: () => VaultSettings;
  onLockChange?: (event: VaultLockEvent) => void;
  setSettings?: (patch: VaultSettingsPatch & Partial<Pick<VaultSettings, 'autoLock'>>) => VaultSettings;
  /** 数据目录，默认 <COSYEE_HOME>/vault */
  dir?: () => string;
  /** 本机密钥库（测试可注入 MemoryVaultKeystore） */
  keystore?: VaultKeystore;
  /** 出站 HTTP 请求（用于 GitHub API 与头像代理，测试可替换） */
  fetch?: typeof globalThis.fetch;
  /** 获取 GitHub Token（测试可替换） */
  getToken?: () => Promise<string>;
  /** 跨机协作信箱（可选；传入后启用 vault.change / vault.key.request / vault.key.grant） */
  mailbox?: Mailbox;
  /** 跨机机器发现（与 mailbox 配套） */
  collabPeers?: Pick<CollabPeers, 'list' | 'selfName' | 'resolve'>;
  /** tailscale whois 核对器（测试可注入替身） */
  whois?: VaultWhoisVerifier;
  /** 时间源（测试可替换） */
  now?: () => Date;
  /** 广播 WS 事件 { t: 'vault.changed', alert, notify? } */
  broadcast?: (event: VaultChangedEvent) => void;
  /** 本地修改后防抖推送延迟（毫秒），默认 2000 */
  debounceMs?: number;
  /** 定时同步间隔（毫秒），默认 1 小时 */
  intervalMs?: number;
  /** 定时快照/清理检查间隔（毫秒），默认 6 小时 */
  snapshotIntervalMs?: number;
  /** vault.change 邮件防抖延迟（毫秒），默认 500 */
  mailChangeDebounceMs?: number;
  /** 新设备密钥请求重发间隔（毫秒），默认 60s */
  keyRequestIntervalMs?: number;
  /** 启动时是否自动探测 GitHub 状态（测试环境默认关闭，除非同时注入 fetch 与 getToken） */
  autoDiscover?: boolean;
  /** 指定设备 ID（测试用） */
  deviceId?: string;
}

export class VaultService implements VaultRestoreHost {
  private readonly keystore: VaultKeystore;
  private readonly gh: GitHubClient;
  private readonly remote: VaultRemote;
  private readonly whois: VaultWhoisVerifier;
  private readonly peerBridge: VaultPeerBridge | null;
  private readonly fetchFn: typeof globalThis.fetch;
  private readonly nowFn: () => Date;
  private readonly debounceMs: number;
  private readonly intervalMs: number;
  private readonly snapshotIntervalMs: number;
  private readonly autoDiscover: boolean;

  private state: VaultState = 'disabled';
  private ghLogin: string | null = null;
  private ghAvatarUrl: string | null = null;
  private ghHint: string | null = null;
  private repo: string | null = null;
  private remoteKid: string | null = null;
  private joiningSince: string | null = null;
  private errorMsg: string | null = null;
  private ghFailSince: string | null = null;
  private lastError: string | null = null;
  private lastSyncAt: string | null = null;
  private syncingCount = 0;
  private memAlertNotifiedSince: string | null = null;

  private key: Buffer | null = null;
  private db: VaultDb | null = null;

  private pendingSetup: { key: Buffer; recoveryCode: string; expiresAt: number } | null = null;
  private avatarCache: { url: string; data: Buffer; contentType: string; expiresAt: number } | null = null;

  private readonly changeListeners = new Set<VaultChangeListener>();
  private readonly enabledHooks = new Set<VaultEnabledHook>();
  private readonly firedEnabledHooks = new WeakSet<VaultEnabledHook>();
  private readonly fileDebounceTimers = new Map<string, NodeJS.Timeout>();
  private disposed = false;
  private startPromise: Promise<void> | null = null;
  private enablePromise: Promise<void> | null = null;
  private restoreLock = false;
  private restorePaused = false;
  private syncPausedForRestore = false;
  private restoreBackupKey: Buffer | null = null;

  constructor(private readonly opts: VaultServiceOptions = {}) {
    this.nowFn = opts.now ?? (() => new Date());
    this.fetchFn = opts.fetch ?? globalThis.fetch;
    this.debounceMs = opts.debounceMs ?? DEFAULT_SYNC_DEBOUNCE_MS;
    this.intervalMs = opts.intervalMs ?? DEFAULT_SYNC_INTERVAL_MS;
    this.snapshotIntervalMs = opts.snapshotIntervalMs ?? DEFAULT_SNAPSHOT_INTERVAL_MS;
    this.autoDiscover = opts.autoDiscover ?? (!process.env.VITEST || Boolean(opts.getToken && opts.fetch));
    this.keystore = opts.keystore ?? new FileVaultKeystore(this.dir());
    this.gh = new GitHubClient({ fetch: opts.fetch, getToken: opts.getToken });
    this.whois = opts.whois ?? new TailscaleWhoisVerifier({ now: () => this.nowFn().getTime() });

    this.remote = new VaultRemote({
      gh: this.gh,
      now: this.nowFn,
      onRemoteChange: (kind, ids) => {
        this.emitChange(kind, ids, 'remote');
      },
    });

    if (opts.mailbox && opts.collabPeers) {
      this.peerBridge = new VaultPeerBridge({
        mailbox: opts.mailbox,
        peers: opts.collabPeers,
        whois: this.whois,
        changeDebounceMs: opts.mailChangeDebounceMs,
        keyRequestIntervalMs: opts.keyRequestIntervalMs,
        now: () => this.nowFn().getTime(),
        hooks: {
          getKey: () => this.key,
          exportChanged: (file, pending) => {
            if (!this.db || this.restorePaused || this.syncPausedForRestore) return null;
            const metaBlobId = parseBlobMetaFileName(file);
            if (metaBlobId) {
              const blob = this.db.getBlobMeta(metaBlobId);
              if (!blob) return null;
              const payload: VaultBlobMetaPlaintext = { schema: 2, blob };
              return payload;
            }
            const chunkRef = parseBlobChunkFileName(file);
            if (chunkRef) {
              const chunk = this.db.getBlobChunk(chunkRef.blobId, chunkRef.chunkIndex);
              if (!chunk) return null;
              const payload: VaultBlobChunkPlaintext = {
                schema: 2,
                blobId: chunkRef.blobId,
                chunkIndex: chunkRef.chunkIndex,
                data: chunk.toString('base64'),
              };
              return payload;
            }
            if (file === 'types') {
              const { types, tags } = this.db.exportTypesByKeys(
                [...(pending.typeKeys ?? [])],
                [...(pending.tagNames ?? [])],
              );
              if (types.length === 0 && tags.length === 0) return null;
              const payload: VaultTypesPlaintext = { schema: 2, types, tags };
              return payload;
            }
            const items = this.db.exportItemsByIds([...(pending.itemIds ?? [])]);
            if (items.length === 0) return null;
            const payload: VaultItemsPlaintext = { schema: 2, items };
            return payload;
          },
          onIncomingChange: (file, payload) => {
            if (!this.db || this.restorePaused || this.syncPausedForRestore) return;
            let anyChanged = false;
            if ('blob' in payload || 'blobId' in payload) {
              const itemId = this.applyIncomingBlob(file, payload);
              if (itemId) {
                this.emitChange('item', [itemId], 'remote');
                this.broadcastChanged();
              }
              return;
            }
            if (file === 'types' && 'types' in payload) {
              const { changedTypeKeys, changedTagNames } = this.db.applyRemoteTypesAndTags(
                payload.types,
                payload.tags,
              );
              if (changedTypeKeys.length > 0) {
                anyChanged = true;
                this.emitChange('type', changedTypeKeys, 'remote');
              }
              if (changedTagNames.length > 0) {
                anyChanged = true;
                this.emitChange('tag', changedTagNames, 'remote');
              }
            } else if ('items' in payload && Array.isArray(payload.items) && payload.items.length > 0) {
              const { changedIds } = this.db.applyRemoteItems(payload.items, { markDirtyIfLocalDiffers: false });
              if (changedIds.length > 0) {
                anyChanged = true;
                this.emitChange('item', changedIds, 'remote');
              }
            }
            if (anyChanged) {
              this.broadcastChanged();
            }
          },
          onKidMismatch: (reason) => {
            this.lastError = reason;
            this.broadcastChanged();
          },
          onKeyGranted: async (grantedKey) => {
            await this.completeJoinWithKey(grantedKey);
          },
        },
      });
    } else {
      this.peerBridge = null;
    }
  }

  private dir(): string {
    return this.opts.dir ? this.opts.dir() : path.join(cosyeeHome(), 'vault');
  }

  private nowIso(): string {
    return this.nowFn().toISOString();
  }

  /** 供 POST /api/collab/mail 在 verifyMailSource 之后做 vault.* 的 whois 核对 */
  verifyMailWhois(remoteAddr: string | undefined): Promise<boolean> {
    return this.whois.verify(remoteAddr);
  }

  /** 启动服务：尝试加载本机密钥或探测远端，启动定时同步与每日快照任务（永不抛异常阻塞启动） */
  start(remoteReady?: Promise<void>): Promise<void> {
    if (this.disposed) return Promise.resolve();
    if (!this.startPromise) {
      this.startPromise = this.initOnStart(remoteReady).catch((e) => {
        this.state = 'error';
        this.errorMsg = e instanceof Error ? e.message : String(e);
        this.broadcastChanged();
      });
      this.startTimers();
    }
    return this.startPromise;
  }

  private startTimers(): void {
    if (this.intervalMs > 0) {
      scheduler.register({
        id: VAULT_SYNC_JOB,
        owner: 'vault',
        title: '隐私远端同步',
        group: 'vault',
        lane: 'network',
        cost: 'medium',
        schedule: { kind: 'interval', everyMs: this.intervalMs },
        run: async () => {
          if (!this.disposed && this.state === 'enabled' && !this.syncPausedForRestore && !this.restorePaused) {
            await this.syncNow();
          }
        },
      });
    }
    if (this.snapshotIntervalMs > 0) {
      scheduler.register({
        id: VAULT_SNAPSHOT_JOB,
        owner: 'vault',
        title: '隐私快照与回收站维护',
        group: 'vault',
        lane: 'disk',
        cost: 'medium',
        schedule: { kind: 'interval', everyMs: this.snapshotIntervalMs },
        run: () => {
          if (this.disposed || !this.db || this.restorePaused || this.syncPausedForRestore) return;
          this.db.purgeExpiredTrash(this.nowFn().getTime());
          this.db.ensureDailySnapshot(this.nowFn());
        },
      });
    }
  }

  private async initOnStart(remoteReady?: Promise<void>): Promise<void> {
    if (this.keystore.exists()) {
      try {
        const loaded = await this.keystore.load();
        if (loaded) {
          await this.activateWithKey(loaded, { runSync: this.autoDiscover && !remoteReady });
          if (remoteReady && this.autoDiscover) {
            await remoteReady;
            if (!this.disposed && !this.restorePaused && !this.syncPausedForRestore) void this.syncNow().catch(() => {});
          }
          return;
        }
      } catch (e) {
        this.state = 'error';
        this.errorMsg = e instanceof Error ? e.message : String(e);
        this.broadcastChanged();
        return;
      }
    }

    if (!this.autoDiscover) return;
    if (remoteReady) await remoteReady;
    if (!this.disposed) await this.probeState();
  }

  private accountEpoch = 0;

  /** 凭据切换只刷新账号和远端信息，不改本地密钥或触发上传。 */
  async githubChanged(): Promise<void> {
    if (this.disposed) return;
    this.accountEpoch++;
    this.gh.clearTokenCache();
    this.ghLogin = this.ghAvatarUrl = this.ghHint = this.repo = this.remoteKid = this.joiningSince = null;
    this.peerBridge?.stopKeyRequest();
    this.lastError = null;
    this.broadcastChanged();
    if (this.state === 'enabled' || this.state === 'error') {
      await this.refreshGhAccount();
      if (!this.disposed) this.broadcastChanged();
    } else await this.probeState();
  }

  /** 探测 gh 登录态与远端 cosyee-vault 状态（不覆盖已 enabled / error 状态） */
  async probeState(): Promise<VaultStatus> {
    if (this.state === 'enabled' || this.state === 'error') {
      return this.getStatus();
    }
    const epoch = this.accountEpoch;
    const ghOk = await this.refreshGhAccount();
    if (!ghOk || !this.ghLogin) {
      this.broadcastChanged();
      return this.getStatus();
    }

    try {
      const probe = await this.remote.probeRemote(this.ghLogin);
      if (epoch !== this.accountEpoch || this.disposed) return this.getStatus();
      if (!probe.exists) {
        this.state = 'disabled';
        this.repo = null;
        this.remoteKid = null;
        this.joiningSince = null;
        this.peerBridge?.stopKeyRequest();
      } else if (probe.isPublic) {
        this.state = 'error';
        this.repo = probe.fullName;
        this.errorMsg = '远端仓库 cosyee-vault 是公开仓库，已中止同步以防泄露';
        this.peerBridge?.stopKeyRequest();
      } else if (probe.hasData && probe.kid) {
        const wasAwaiting = this.state === 'awaiting_key' && this.remoteKid === probe.kid;
        this.state = 'awaiting_key';
        this.repo = probe.fullName;
        this.remoteKid = probe.kid;
        if (!this.joiningSince) this.joiningSince = this.nowIso();
        if (!wasAwaiting) {
          this.peerBridge?.startKeyRequest(probe.kid);
        }
      } else {
        this.state = 'disabled';
        this.repo = probe.fullName;
        this.remoteKid = null;
        this.joiningSince = null;
        this.peerBridge?.stopKeyRequest();
      }
    } catch (e) {
      if (epoch === this.accountEpoch) this.lastError = sanitizeGitHubError(e);
    }
    this.broadcastChanged();
    return this.getStatus();
  }

  private async refreshGhAccount(): Promise<boolean> {
    const epoch = this.accountEpoch;
    try {
      const user = await this.gh.getUser();
      if (epoch !== this.accountEpoch || this.disposed) return false;
      this.ghLogin = user.login;
      this.ghAvatarUrl = user.avatarUrl ?? null;
      this.ghHint = null;
      this.ghFailSince = null;
      return true;
    } catch (e) {
      if (epoch !== this.accountEpoch || this.disposed) return false;
      if (e instanceof GitHubAuthError) {
        const isMissing = e.code === 'gh_missing' || e.message.includes('未安装');
        if (this.state !== 'enabled') {
          this.state = isMissing ? 'gh_missing' : 'gh_logged_out';
        }
        this.ghHint = e.message;
        this.lastError = e.message;
        if (!isMissing) {
          this.ghFailSince = this.ghFailSince ?? this.nowIso();
        }
        return false;
      }
      this.lastError = sanitizeGitHubError(e);
      return false;
    }
  }

  private openDb(key: Buffer): VaultDb {
    if (this.db && !this.db.isClosed) return this.db;
    this.db = new VaultDb({
      dbPath: path.join(this.dir(), 'vault.db'),
      key,
      now: this.nowFn,
      deviceId: this.opts.deviceId,
    });
    return this.db;
  }

  private async activateWithKey(key: Buffer, opts: { runSync: boolean }): Promise<void> {
    this.key = Buffer.from(key);
    const db = this.openDb(this.key);
    this.state = 'enabled';
    this.errorMsg = null;
    this.joiningSince = null;
    this.remoteKid = computeKid(this.key);
    this.peerBridge?.stopKeyRequest();

    const offlineReview = db.getMeta(RESTORE_OFFLINE_REVIEW_META_KEY) !== null;
    if (offlineReview) {
      this.restoreLock = true;
      this.restorePaused = false;
      this.syncPausedForRestore = true;
    }

    if (!offlineReview) {
      try {
        db.purgeExpiredTrash(this.nowFn().getTime());
        db.ensureDailySnapshot(this.nowFn());
      } catch {
        // 快照失败不阻塞启用
      }
    }

    await this.runEnabledHooks();
    this.broadcastChanged();

    if (opts.runSync && !offlineReview && !this.disposed) {
      void this.syncNow().catch(() => {});
    }
  }

  private async runEnabledHooks(): Promise<void> {
    for (const fn of this.enabledHooks) {
      if (this.firedEnabledHooks.has(fn)) continue;
      this.firedEnabledHooks.add(fn);
      await fn();
    }
  }

  /** 注册首次进入 enabled 时的迁移钩子（若当前已 enabled 则立即异步调用一次） */
  onEnabled(fn: VaultEnabledHook): () => void {
    this.enabledHooks.add(fn);
    if (this.state === 'enabled' && !this.firedEnabledHooks.has(fn)) {
      this.firedEnabledHooks.add(fn);
      void Promise.resolve(fn()).catch(() => {});
    }
    return () => {
      this.enabledHooks.delete(fn);
    };
  }

  /** 订阅数据变更事件（kind: 'item' | 'type' | 'tag'） */
  onChange(fn: VaultChangeListener): () => void {
    this.changeListeners.add(fn);
    return () => {
      this.changeListeners.delete(fn);
    };
  }

  private emitChange(kind: VaultChangeKind, ids: string[], origin: VaultChangeOrigin): void {
    if (ids.length === 0) return;
    for (const fn of this.changeListeners) {
      try {
        fn(kind, ids, origin);
      } catch {
        // 监听器异常不影响主流程
      }
    }
  }

  private computeFailingSince(): string | undefined {
    let earliest: string | undefined;
    const consider = (ts: string | undefined | null) => {
      if (!ts) return;
      if (!earliest || ts < earliest) earliest = ts;
    };
    consider(this.ghFailSince);
    if (this.db && !this.db.isClosed) {
      for (const f of this.db.listSyncFiles()) {
        consider(f.failSince);
      }
    }
    return earliest;
  }

  private computeAlert(failingSince?: string): boolean {
    if (!failingSince) return false;
    const sinceMs = Date.parse(failingSince);
    if (!Number.isFinite(sinceMs)) return false;
    return this.nowFn().getTime() - sinceMs >= ALERT_THRESHOLD_MS;
  }

  /**
   * 广播 vault.changed：
   * 同一次连续失败（同一个 failingSince）满 24h 只在第一次满足时带 notify:true（门闩存 meta.alert_notified_since），
   * 恢复后清门闩。
   */
  private broadcastChanged(): void {
    if (this.disposed) return;
    const failingSince = this.computeFailingSince();
    const alert = this.computeAlert(failingSince);

    let notify: true | undefined;
    if (alert && failingSince) {
      const notified =
        this.db && !this.db.isClosed
          ? this.db.getMeta(ALERT_NOTIFIED_META_KEY)
          : this.memAlertNotifiedSince;
      if (notified !== failingSince) {
        notify = true;
        this.memAlertNotifiedSince = failingSince;
        if (this.db && !this.db.isClosed) {
          this.db.setMeta(ALERT_NOTIFIED_META_KEY, failingSince);
        }
      }
    } else if (!failingSince) {
      this.memAlertNotifiedSince = null;
      if (this.db && !this.db.isClosed && this.db.getMeta(ALERT_NOTIFIED_META_KEY) !== null) {
        this.db.deleteMeta(ALERT_NOTIFIED_META_KEY);
      }
    }

    const event: VaultChangedEvent = notify
      ? { t: 'vault.changed', alert, notify: true }
      : { t: 'vault.changed', alert };

    try {
      this.opts.broadcast?.(event);
    } catch {
      // 广播异常不影响主流程
    }
  }

  // ───────────── 状态与设置 / 加入接口 ─────────────

  isEnabled(): boolean {
    return this.state === 'enabled' && this.db !== null && this.key !== null;
  }

  getState(): VaultState {
    return this.state;
  }

  getDeviceId(): string | null {
    return this.db?.deviceId ?? null;
  }

  getStatus(): VaultStatus {
    const files = this.db && !this.db.isClosed ? this.db.listSyncFiles() : [];
    const failingSince = this.computeFailingSince();
    const alert = this.computeAlert(failingSince);

    let lastSyncAt = this.lastSyncAt ?? undefined;
    let lastError = this.lastError ?? undefined;
    for (const f of files) {
      if (f.lastOkAt && (!lastSyncAt || f.lastOkAt > lastSyncAt)) {
        lastSyncAt = f.lastOkAt;
      }
      if (f.lastError && !lastError) {
        lastError = f.lastError;
      }
    }

    const status: VaultStatus = {
      state: this.state,
      syncing: this.syncingCount > 0,
      alert,
      files,
    };
    if (this.ghLogin) {
      status.gh = { login: this.ghLogin, hasAvatar: Boolean(this.ghAvatarUrl) };
    }
    if (this.ghHint) status.ghHint = this.ghHint;
    if (this.repo) status.repo = this.repo;
    if (lastSyncAt) status.lastSyncAt = lastSyncAt;
    if (lastError) status.lastError = lastError;
    if (failingSince) status.failingSince = failingSince;
    if (this.state === 'awaiting_key' && this.joiningSince) {
      status.joiningSince = this.joiningSince;
    }
    if (this.state === 'error' && this.errorMsg) {
      status.error = this.errorMsg;
    }
    return status;
  }

  async setupBegin(): Promise<VaultSetupBeginResponse> {
    if (this.state !== 'enabled' && this.state !== 'error') {
      await this.probeState();
    }
    if (this.state !== 'disabled') {
      throw new HttpError(409, `当前状态（${this.state}）不允许执行首次设置`);
    }
    const key = generateDataKey();
    const recoveryCode = encodeRecoveryCode(key);
    const expiresAt = this.nowFn().getTime() + SETUP_EXPIRY_MS;
    this.pendingSetup = { key, recoveryCode, expiresAt };
    return {
      recoveryCode,
      expiresAt: new Date(expiresAt).toISOString(),
    };
  }

  async setupConfirm(saved: unknown): Promise<VaultStatus> {
    if (saved !== true) {
      throw new HttpError(400, '请先确认已离线保存恢复码');
    }
    if (!this.pendingSetup) {
      throw new HttpError(400, '尚未开始设置或恢复码已失效，请重新开始');
    }
    if (this.nowFn().getTime() > this.pendingSetup.expiresAt) {
      this.pendingSetup = null;
      throw new HttpError(400, '恢复码已过期，请重新开始设置');
    }
    if (!this.ghLogin) {
      const ok = await this.refreshGhAccount();
      if (!ok || !this.ghLogin) {
        throw new HttpError(400, this.ghHint || 'GitHub 未登录，无法创建隐私同步仓库');
      }
    }

    const key = this.pendingSetup.key;
    this.pendingSetup = null;

    const { fullName } = await this.remote.ensurePrivateRepo(this.ghLogin);
    await this.remote.ensureSupportFiles(fullName);
    await this.remote.ensureManifest(fullName);
    this.repo = fullName;

    await this.keystore.save(key);
    await this.activateWithKey(key, { runSync: false });

    return this.syncNow();
  }

  async joinWithRecovery(code: unknown): Promise<VaultStatus> {
    if (typeof code !== 'string' || !code.trim()) {
      throw new HttpError(400, '请输入恢复码');
    }
    if (this.state === 'enabled') {
      throw new HttpError(409, '隐私同步已启用');
    }
    if (this.state !== 'awaiting_key') {
      await this.probeState();
    }
    if (this.state !== 'awaiting_key') {
      throw new HttpError(409, `当前状态（${this.state}）无法使用恢复码加入`);
    }

    let key: Buffer;
    try {
      key = decodeRecoveryCode(code);
    } catch (e) {
      throw new HttpError(400, e instanceof Error ? e.message : '恢复码无效');
    }

    if (this.remoteKid && computeKid(key) !== this.remoteKid) {
      throw new HttpError(400, '恢复码与远端仓库密钥不匹配');
    }

    await this.completeJoinWithKey(key);
    return this.getStatus();
  }

  async completeJoinWithKey(key: Buffer): Promise<void> {
    if (this.state === 'enabled') return;
    if (this.enablePromise) return this.enablePromise;
    this.enablePromise = (async () => {
      await this.keystore.save(key);
      await this.activateWithKey(key, { runSync: false });
      await this.syncNow();
    })().finally(() => {
      this.enablePromise = null;
    });
    return this.enablePromise;
  }

  /** POST /api/vault/sync：立即同步（先 listContents，只拉 SHA 变化或 dirty 的文件） */
  async syncNow(): Promise<VaultStatus> {
    if (this.restorePaused || this.syncPausedForRestore) {
      return this.getStatus();
    }
    if (this.state !== 'enabled' || !this.db || !this.key) {
      return this.probeState();
    }
    this.syncingCount++;
    this.broadcastChanged();
    try {
      if (!this.ghLogin) {
        const ok = await this.refreshGhAccount();
        if (!ok || !this.ghLogin) {
          const msg = this.ghHint || this.lastError || 'GitHub 未登录';
          const at = this.nowIso();
          for (const f of this.db.listSyncFiles()) {
            this.db.markFileSyncError(f.file, msg, at);
          }
          return this.getStatus();
        }
      }

      this.repo = `${this.ghLogin}/${VAULT_REPO_NAME}`;
      try {
        const results = await this.remote.syncAll(this.db, this.key, this.ghLogin);
        let anyErr: string | null = null;
        for (const r of results) {
          if (!r.ok && r.error && !anyErr) {
            anyErr = r.error;
          }
        }
        if (!anyErr) {
          this.lastSyncAt = this.nowIso();
          this.lastError = null;
          this.ghFailSince = null;
        } else {
          this.lastError = anyErr;
        }
      } catch (e) {
        const msg = sanitizeGitHubError(e);
        this.lastError = msg;
        const at = this.nowIso();
        for (const f of this.db.listSyncFiles()) {
          this.db.markFileSyncError(f.file, msg, at);
        }
      }
      return this.getStatus();
    } finally {
      this.syncingCount = Math.max(0, this.syncingCount - 1);
      this.broadcastChanged();
    }
  }

  /** 同步单个文件（按 file 串行） */
  async syncFile(file: string): Promise<void> {
    if (this.restorePaused || this.syncPausedForRestore) return;
    if (this.state !== 'enabled' || !this.db || !this.key) return;
    this.syncingCount++;
    this.broadcastChanged();
    try {
      if (!this.ghLogin) {
        const ok = await this.refreshGhAccount();
        if (!ok || !this.ghLogin) {
          this.db.markFileSyncError(file, this.ghHint || this.lastError || 'GitHub 未登录', this.nowIso());
          return;
        }
      }
      this.repo = `${this.ghLogin}/${VAULT_REPO_NAME}`;
      const res = await this.remote.syncFile(this.db, this.key, this.ghLogin, file);
      if (res.ok) {
        this.lastSyncAt = this.nowIso();
      } else if (res.error) {
        this.lastError = res.error;
      }
    } finally {
      this.syncingCount = Math.max(0, this.syncingCount - 1);
      this.broadcastChanged();
    }
  }

  private scheduleFileSync(file: string): void {
    if (this.disposed || this.state !== 'enabled' || this.restorePaused || this.syncPausedForRestore) return;
    const prev = this.fileDebounceTimers.get(file);
    if (prev) clearTimeout(prev);
    const timer = setTimeout(() => {
      this.fileDebounceTimers.delete(file);
      void this.syncFile(file).catch(() => {});
    }, this.debounceMs);
    timer.unref?.();
    this.fileDebounceTimers.set(file, timer);
  }

  // ───────────── 业务数据 API ─────────────

  private settings = copyVaultSettings(DEFAULT_VAULT_SETTINGS);

  getSettings(): VaultSettings {
    return copyVaultSettings(this.opts.getSettings?.() ?? this.settings);
  }

  updateSettings(patch: VaultSettingsPatch): VaultSettings {
    return this.saveSettings({ ai: patch?.ai });
  }

  private saveSettings(patch: VaultSettingsPatch & Partial<Pick<VaultSettings, 'autoLock'>>): VaultSettings {
    this.settings = this.opts.setSettings?.(patch) ?? sanitizeVaultSettings(patch, this.getSettings());
    return copyVaultSettings(this.settings);
  }

  private session: { sessionId: string; expiresAt: number; tokens: Set<string> } | null = null;
  private lockTimer?: NodeJS.Timeout;
  private handoffs = new Map<string, { sessionId: string; expiresAt: number }>();
  private failures = 0;
  private blockedUntil = 0;
  private verifying = false;
  private lockVersion = 0;

  private activeSession() {
    if (this.session && this.session.expiresAt <= this.nowFn().getTime()) this.lock();
    return this.session;
  }

  private masterState(): boolean | null {
    // 尚未创建本机保险箱时仍可使用旧版 2FA。已有库但未能打开时不能放行。
    if (!this.db && !this.disposed && !this.keystore.exists() &&
        (this.state === 'disabled' || this.state === 'gh_missing' || this.state === 'gh_logged_out')) {
      return statSync(path.join(this.dir(), 'vault.db'), { throwIfNoEntry: false }) ? null : false;
    }
    if (!this.isEnabled() || !this.db || this.db.isClosed) return null;
    return this.db.getMeta('master') !== null;
  }

  isLocked(): boolean {
    const master = this.masterState();
    return master === null || (master && !this.activeSession());
  }

  unlockStatus(token: unknown) {
    const master = this.masterState();
    const session = this.activeSession();
    const unlocked = master === true && !!session && typeof token === 'string' && session.tokens.has(token);
    return {
      masterSet: master === true, unlocked, expiresAt: unlocked ? session.expiresAt : null,
      autoLock: this.getSettings().autoLock,
      ...(master === null ? { unavailable: true } : {}),
    };
  }

  issueHandoff(token: unknown) {
    if (!this.unlockStatus(token).unlocked || !this.session) throw new HttpError(403, '请先解锁隐私');
    const now = this.nowFn().getTime();
    for (const [code, entry] of this.handoffs) {
      if (entry.expiresAt <= now) this.handoffs.delete(code);
    }
    const code = crypto.randomBytes(32).toString('base64url');
    this.handoffs.set(code, { sessionId: this.session.sessionId, expiresAt: now + 30_000 });
    return { code };
  }

  redeemHandoff(code: unknown) {
    const session = this.activeSession();
    const entry = typeof code === 'string' ? this.handoffs.get(code) : undefined;
    if (typeof code === 'string') this.handoffs.delete(code);
    if (!session || !entry || entry.sessionId !== session.sessionId ||
        entry.expiresAt <= this.nowFn().getTime() || !this.masterState()) {
      throw new HttpError(403, '交接码无效或已过期');
    }
    const token = crypto.randomBytes(32).toString('base64url');
    session.tokens.add(token);
    return { token, expiresAt: session.expiresAt };
  }

  lock(): void {
    this.lockVersion++;
    clearTimeout(this.lockTimer);
    this.session = null;
    this.handoffs.clear();
    this.opts.onLockChange?.({ t: 'vault.lock', state: 'locked' });
  }

  // 串行限制高内存 KDF，修改主密码也计入失败限制，避免绕过解锁限流。
  private async withMasterCheck<T>(action: (db: VaultDb) => Promise<T>): Promise<T> {
    const db = this.requireDb();
    if (this.verifying || this.nowFn().getTime() < this.blockedUntil) {
      throw new HttpError(429, '请稍后再试');
    }
    this.verifying = true;
    try {
      const result = await action(db);
      this.failures = 0;
      return result;
    } finally {
      this.verifying = false;
    }
  }

  private invalidCredential(): never {
    if (++this.failures >= 5) {
      this.blockedUntil = this.nowFn().getTime() + 60_000;
      this.failures = 0;
    }
    throw new HttpError(403, '主密码或恢复码错误');
  }

  private async verifyMaster(stored: string, password: unknown): Promise<void> {
    if (typeof password !== 'string' || !password) this.invalidCredential();
    const { salt, algorithm, verifier } = JSON.parse(stored);
    const actual = await deriveVerifier(password, Buffer.from(salt, 'base64url'), algorithm);
    if (!crypto.timingSafeEqual(actual, Buffer.from(verifier, 'base64url'))) this.invalidCredential();
  }

  async setMaster(password: unknown, auth: { current: unknown } | { recoveryCode: unknown }): Promise<void> {
    if (typeof password !== 'string' || !password.trim()) throw new HttpError(400, '主密码不能为空');
    await this.withMasterCheck(async db => {
      const stored = db.getMeta('master');
      if ('recoveryCode' in auth) {
        if (typeof auth.recoveryCode !== 'string') this.invalidCredential();
        let recovered: Buffer;
        try {
          recovered = decodeRecoveryCode(auth.recoveryCode);
        } catch {
          this.invalidCredential();
        }
        if (!this.key || !crypto.timingSafeEqual(recovered, this.key)) this.invalidCredential();
      } else if (stored !== null) {
        await this.verifyMaster(stored, auth.current);
      }
      const salt = crypto.randomBytes(16);
      const algorithm = argon2 ? 'argon2id' : 'scrypt';
      const verifier = await deriveVerifier(password, salt, algorithm);
      db.setMeta('master', JSON.stringify({
        algorithm, salt: salt.toString('base64url'), verifier: verifier.toString('base64url'),
      }));
      this.lock();
    });
  }

  async unlock(password: unknown, autoLock?: unknown) {
    return this.withMasterCheck(async db => {
      const stored = db.getMeta('master');
      if (stored === null) throw new HttpError(409, '尚未设置主密码');
      const version = this.lockVersion;
      await this.verifyMaster(stored, password);
      if (version !== this.lockVersion || db !== this.requireDb()) throw new HttpError(409, '已重新锁定');
      const settings = isVaultAutoLock(autoLock) ? this.saveSettings({ autoLock }) : this.getSettings();
      const ttl = vaultAutoLockMs(settings.autoLock);
      const expiresAt = this.nowFn().getTime() + ttl;
      const token = crypto.randomBytes(32).toString('base64url');
      clearTimeout(this.lockTimer);
      this.handoffs.clear();
      this.session = { sessionId: crypto.randomUUID(), expiresAt, tokens: new Set([token]) };
      this.lockTimer = setTimeout(() => this.lock(), ttl).unref();
      this.opts.onLockChange?.({ t: 'vault.lock', state: 'unlocked', expiresAt });
      return { token, expiresAt };
    });
  }

  private schedulePeerBroadcast(file: string, kind: VaultChangeKind, ids: string[]): void {
    if (this.disposed || this.restorePaused || this.syncPausedForRestore) return;
    this.peerBridge?.scheduleChangeBroadcast(file, kind, ids);
  }

  private requireDb(): VaultDb {
    if (this.restorePaused) {
      throw new HttpError(409, '正在恢复隐私数据库，请稍后重试');
    }
    if (!this.db || this.db.isClosed || this.state !== 'enabled') {
      throw new HttpError(409, '隐私尚未启用');
    }
    return this.db;
  }

  private requireWritableDb(): VaultDb {
    const db = this.requireDb();
    if (this.syncPausedForRestore) {
      throw new HttpError(409, '隐私数据库处于恢复离线复核暂停状态，暂不允许写入');
    }
    return db;
  }

  /** 是否处于恢复锁或离线复核暂停状态（后台同步、跨机同步、写入与自动检查均应保持不动） */
  isRestorePaused(): boolean {
    return this.restorePaused || this.syncPausedForRestore;
  }

  /** Local service credentials never enter a synced item or ordinary item API. */
  private localCredentialKey(binding: string) {
    if (!/^[0-9a-f]{64}$/.test(binding) || this.disposed || !this.isEnabled() || !this.key ||
        this.isRestorePaused() || this.isLocked()) throw new Error('本机隐私库不可用');
    return this.key;
  }
  sealLocalCredential(binding: string, value: string) {
    return sealFieldValue(this.localCredentialKey(binding), 'local-service:' + binding, 'credential', value);
  }
  openLocalCredential(binding: string, sealed: string) {
    return unsealFieldValue(this.localCredentialKey(binding), 'local-service:' + binding, 'credential', sealed);
  }

  /** 供快照备份与灾难恢复服务使用的底层 VaultDb 访问器 */
  get databaseForSnapshot(): VaultDb | null {
    if (this.restorePaused || this.state !== 'enabled' || !this.db || this.db.isClosed) {
      return null;
    }
    return this.db;
  }

  /** 获取快照生成与加密所需上下文 */
  getSnapshotContext(): VaultSnapshotContext | null {
    if (this.restorePaused || this.state !== 'enabled' || !this.db || this.db.isClosed || !this.key) {
      return null;
    }
    const lastSyncAt = this.getStatus().lastSyncAt;
    return {
      vaultDir: this.dir(),
      dbPath: path.join(this.dir(), 'vault.db'),
      deviceId: this.db.deviceId,
      dataKey: Buffer.from(this.key),
      kid: computeKid(this.key),
      ...(lastSyncAt ? { lastSyncAt } : {}),
    };
  }

  /** 进入灾难恢复锁：暂停写入、分片同步、跨机同步与检查任务，关闭旧 SQLite 连接 */
  async pauseForRestore(opts: VaultRestorePauseOptions): Promise<void> {
    if (this.syncingCount > 0) {
      throw new HttpError(409, '正在同步隐私库，请等待同步完成后重新预检');
    }
    if (this.restoreLock) {
      const canReenterRollback = Boolean(opts?.allowReenterForRollback) && this.syncPausedForRestore && !this.restorePaused;
      if (!canReenterRollback) {
        throw new HttpError(409, '已有恢复任务正在进行');
      }
    } else {
      this.restoreBackupKey = this.key ? Buffer.from(this.key) : null;
      this.restoreLock = true;
    }
    this.restorePaused = true;
    this.syncPausedForRestore = true;
    for (const timer of this.fileDebounceTimers.values()) {
      clearTimeout(timer);
    }
    this.fileDebounceTimers.clear();
    if (this.db && !this.db.isClosed) {
      this.db.close();
    }
    this.db = null;
    this.broadcastChanged();
  }

  /** 整库文件切换完成后重新打开数据库：保留目标设备 ID、重建游标、失效本机映射与登录结论 */
  async reopenAfterRestore(opts: VaultRestoreReopenOptions): Promise<void> {
    const nextKey = opts.key ? Buffer.from(opts.key) : this.key;
    if (!nextKey) {
      throw new HttpError(409, '缺少隐私数据密钥，无法重新打开数据库');
    }
    if (this.db && !this.db.isClosed) {
      this.db.close();
    }
    this.db = null;
    const db = new VaultDb({
      dbPath: path.join(this.dir(), 'vault.db'),
      key: nextKey,
      now: this.nowFn,
      deviceId: opts.targetDeviceId,
    });
    try {
      if (opts.targetDeviceId) {
        db.overrideDeviceId(opts.targetDeviceId);
      }
      if (opts.resetSyncCursors) {
        db.clearSyncCursors();
      }
      if (opts.invalidateLocalMappings) {
        db.invalidateAllLocalLoginData();
      }
      if (opts.keepSyncPaused) {
        db.setMeta(
          RESTORE_OFFLINE_REVIEW_META_KEY,
          JSON.stringify({
            pausedAt: this.nowIso(),
            targetDeviceId: opts.targetDeviceId,
            crossDevice: Boolean(opts.crossDevice),
          }),
        );
      } else {
        db.deleteMeta(RESTORE_OFFLINE_REVIEW_META_KEY);
      }
      if (opts.key) {
        await this.keystore.save(nextKey);
      }
    } catch (e) {
      if (!db.isClosed) {
        try {
          db.close();
        } catch {
          // 忽略关闭异常，保留主错误
        }
      }
      throw e;
    }
    if (opts.key) {
      this.key = nextKey;
      this.remoteKid = computeKid(this.key);
    }
    this.db = db;
    this.state = 'enabled';
    this.errorMsg = null;
    this.restorePaused = false;
    this.syncPausedForRestore = Boolean(opts.keepSyncPaused);
    this.emitChange('item', ['__restore__'], 'local');
    this.broadcastChanged();
  }

  /** 离线复核确认后恢复写入、同步与检查任务，释放恢复锁 */
  async resumeAfterRestore(opts?: { triggerSync?: boolean }): Promise<void> {
    if (this.db && !this.db.isClosed) {
      this.db.deleteMeta(RESTORE_OFFLINE_REVIEW_META_KEY);
    }
    this.restoreBackupKey = null;
    this.restoreLock = false;
    this.restorePaused = false;
    this.syncPausedForRestore = false;
    this.broadcastChanged();
    if (opts?.triggerSync && !this.disposed) {
      await this.syncNow();
    }
  }

  /** 切换失败或撤销恢复后基于原库重新打开并释放恢复锁；若恢复期间替换过密钥则恢复原密钥 */
  async abortRestore(opts?: { restoreKey?: Buffer }): Promise<void> {
    const targetKey = opts?.restoreKey
      ? Buffer.from(opts.restoreKey)
      : this.restoreBackupKey
        ? Buffer.from(this.restoreBackupKey)
        : this.key;

    if (this.db && !this.db.isClosed) {
      this.db.close();
    }
    this.db = null;

    if (targetKey) {
      if (!this.key || !this.key.equals(targetKey)) {
        this.key = Buffer.from(targetKey);
        this.remoteKid = computeKid(this.key);
        await this.keystore.save(this.key);
      }
      const db = this.openDb(this.key);
      db.deleteMeta(RESTORE_OFFLINE_REVIEW_META_KEY);
      this.state = 'enabled';
      this.errorMsg = null;
    }

    this.restoreBackupKey = null;
    this.restoreLock = false;
    this.restorePaused = false;
    this.syncPausedForRestore = false;
    this.emitChange('item', ['__restore_abort__'], 'local');
    this.broadcastChanged();
  }

  /** 离线复核阶段只读预览本地与远端实际分片差异；未配置远端时返回空差异，远端配置存在但查询失败时抛错 */
  async previewRemoteDiff(): Promise<VaultRestoreRemoteDiff | null> {
    if (this.restorePaused || this.state !== 'enabled' || !this.db || this.db.isClosed || !this.key) {
      return null;
    }
    const emptyDiff = (): VaultRestoreRemoteDiff => ({
      localOnlyItems: 0,
      remoteOnlyItems: 0,
      modifiedItems: 0,
      checkedAt: this.nowIso(),
    });
    if (!this.ghLogin) {
      if (!this.opts.getToken && !this.opts.fetch && !this.autoDiscover) {
        return emptyDiff();
      }
      const ok = await this.refreshGhAccount();
      if (!ok || !this.ghLogin) {
        throw new HttpError(502, this.ghHint || this.lastError || '远端差异预览失败：无法获取 GitHub 账号信息');
      }
    }
    return this.remote.previewItemsDiff(this.db, this.key, this.ghLogin);
  }

  /** 离线复核确认阶段：按条目合并或为指定旧条目生成新修订（不整库覆盖其他设备） */
  async applyRestoreResolution(opts: VaultRestoreResolutionOptions): Promise<{ promotedCount: number }> {
    const db = this.requireDb();
    let promotedCount = 0;
    if (opts.mode === 'promote_selected' && Array.isArray(opts.itemIds)) {
      const uniqueIds = [...new Set(opts.itemIds.filter((id) => typeof id === 'string' && id.trim()))];
      for (const itemId of uniqueIds) {
        const res = db.promoteItemRevision(itemId);
        if (res.promoted) {
          promotedCount++;
        }
      }
      if (promotedCount > 0) {
        this.emitChange('item', uniqueIds, 'local');
        this.broadcastChanged();
      }
    }
    return { promotedCount };
  }

  getMeta(k: string): string | null {
    return this.requireDb().getMeta(k);
  }

  setMeta(k: string, v: string): void {
    this.requireWritableDb().setMeta(k, v);
  }

  deleteMeta(k: string): void {
    this.requireWritableDb().deleteMeta(k);
  }

  /** 仅限内部子系统使用：在单个事务中执行多步数据库操作 */
  runInTransaction<T>(fn: () => T): T {
    return this.requireWritableDb().runInTransaction(fn);
  }

  /** 仅限内部子系统使用：生成数据库一致性备份 */
  backupDbTo(targetPath: string): void {
    this.requireDb().backupTo(targetPath);
  }

  /** 仅限内部子系统使用：列出包含受保护内部条目的视图 */
  listItemsInternal(filter?: VaultItemFilter): VaultItemView[] {
    return this.requireDb().listItems({ ...filter, includeInternal: true });
  }

  /** 仅限内部子系统使用：读取包含受保护内部条目的视图 */
  getItemInternal(id: string, opts?: { includeDeleted?: boolean }): VaultItemView | null {
    return this.requireDb().getItem(id, { ...opts, includeInternal: true });
  }

  /** 仅限内部子系统使用：写入受保护内部条目或登录绑定字段 */
  putItemInternal(id: string, patch: VaultItemPatch, opts?: VaultPutItemOptions): VaultItemView {
    const db = this.requireWritableDb();
    const { item, syncedChanged, shard } = db.putItem(id, patch, { ...opts, internal: true });
    if (syncedChanged) {
      const file = shardFileName(shard);
      this.scheduleFileSync(file);
      this.schedulePeerBroadcast(file, 'item', [id]);
    }
    this.emitChange('item', [id], 'local');
    this.broadcastChanged();
    return item;
  }

  // ── 条目 ──

  listItems(filter?: VaultItemFilter): VaultItemView[] {
    return this.requireDb().listItems(filter);
  }

  getItem(id: string, opts?: { includeDeleted?: boolean }): VaultItemView | null {
    return this.requireDb().getItem(id, opts);
  }

  putItem(id: string, patch: VaultItemPatch, opts?: VaultPutItemOptions): VaultItemView {
    const db = this.requireWritableDb();
    const prevPhotoId =
      patch.u && Object.prototype.hasOwnProperty.call(patch.u, 'photo')
        ? photoRefId(db.getItem(id, { includeDeleted: true })?.ui.photo)
        : null;
    const { item, syncedChanged, shard } = db.putItem(id, patch, opts);
    if (prevPhotoId && prevPhotoId !== photoRefId(item.ui.photo) && db.getBlobMeta(prevPhotoId)?.itemId === id) {
      this.tombstoneAttachment(prevPhotoId);
    }
    if (syncedChanged) {
      const file = shardFileName(shard);
      this.scheduleFileSync(file);
      this.schedulePeerBroadcast(file, 'item', [id]);
    }
    this.emitChange('item', [id], 'local');
    this.broadcastChanged();
    return item;
  }

  deleteItem(id: string, opts?: { expectedRev?: number; hlcOverride?: string }): VaultItemView {
    const db = this.requireWritableDb();
    const { item, shard } = db.deleteItem(id, opts);
    for (const blobId of db.blobIdsForItem(id)) this.tombstoneAttachment(blobId);
    const file = shardFileName(shard);
    this.scheduleFileSync(file);
    this.schedulePeerBroadcast(file, 'item', [id]);
    this.emitChange('item', [id], 'local');
    this.broadcastChanged();
    return item;
  }

  restoreItem(id: string): VaultItemView {
    const db = this.requireWritableDb();
    const { item, shard } = db.restoreItem(id);
    const file = shardFileName(shard);
    this.scheduleFileSync(file);
    this.schedulePeerBroadcast(file, 'item', [id]);
    this.emitChange('item', [id], 'local');
    this.broadcastChanged();
    return item;
  }

  recordUsage(id: string, delta: number): VaultItemView {
    const db = this.requireWritableDb();
    const item = db.recordUsage(id, delta);
    const file = shardFileName(db.getItemShard(id));
    this.scheduleFileSync(file);
    this.schedulePeerBroadcast(file, 'item', [id]);
    this.emitChange('item', [id], 'local');
    this.broadcastChanged();
    return item;
  }

  incrementCounter(id: string, delta = 1, opts?: { keepRev?: boolean }): VaultItemView {
    const db = this.requireWritableDb();
    const { item, shard } = db.incrementCounter(id, delta, opts);
    const file = shardFileName(shard);
    this.scheduleFileSync(file);
    this.schedulePeerBroadcast(file, 'item', [id]);
    this.emitChange('item', [id], 'local');
    this.broadcastChanged();
    return item;
  }

  // ── 照片附件 ──

  /** 为条目添加照片附件：加密分块入库，引用写入 u.photo，旧照片打墓碑；返回引用 */
  addAttachment(itemId: string, rawMime: unknown, data: Buffer): VaultPhotoRef {
    const db = this.requireWritableDb();
    const key = this.key;
    if (!key) throw new HttpError(409, '隐私尚未启用');
    const item = db.getItem(itemId);
    if (!item) throw new HttpError(404, '未找到条目');
    let mime: string;
    try {
      mime = normalizeAttachmentMime(typeof rawMime === 'string' ? rawMime : '');
    } catch {
      throw new HttpError(415, '仅支持 image/jpeg、image/png、image/webp、image/heic');
    }
    if (!VAULT_ATTACHMENT_MIMES.has(mime)) {
      throw new HttpError(415, '仅支持 image/jpeg、image/png、image/webp、image/heic');
    }
    if (!Buffer.isBuffer(data) || data.byteLength === 0) throw new HttpError(400, '附件内容不能为空');
    if (data.byteLength > VAULT_MAX_ATTACHMENT_BYTES) {
      throw new HttpError(413, `附件超过 ${VAULT_MAX_ATTACHMENT_BYTES / (1024 * 1024)}MB 上限`);
    }
    const blobId = crypto.randomUUID();
    const { chunks, sha256, size } = splitAndEncryptBlob(key, blobId, data);
    db.putBlob({ id: blobId, itemId, mime, size, sha256, chunks: chunks.length }, chunks);
    const ref = { id: blobId, mime, size };
    this.putItem(itemId, { u: { photo: ref } });
    this.scheduleFileSync(VAULT_BLOBS_SYNC_FILE);
    for (let i = 0; i < chunks.length; i++) {
      this.schedulePeerBroadcast(blobChunkFileName(blobId, i), 'item', [blobId]);
    }
    this.schedulePeerBroadcast(blobMetaFileName(blobId), 'item', [blobId]);
    return ref;
  }

  /** 读取并解密附件原图；不存在或已删除返回 null，分块尚未同步完整抛 409 */
  getAttachment(blobId: string): { data: Buffer; mime: string } | null {
    const db = this.requireDb();
    const key = this.key;
    if (!key) throw new HttpError(409, '隐私尚未启用');
    const meta = db.getBlobMeta(blobId);
    if (!meta || meta.deleted) return null;
    const chunks = db.getBlobChunks(blobId, meta.chunks);
    if (!chunks) throw new HttpError(409, '附件尚未同步完成');
    return { data: decryptAndAssembleBlob(key, meta, chunks), mime: meta.mime };
  }

  /** 附件打墓碑并同步（远端分块随后删除） */
  private tombstoneAttachment(blobId: string): void {
    const db = this.requireWritableDb();
    if (!db.tombstoneBlob(blobId)) return;
    this.scheduleFileSync(VAULT_BLOBS_SYNC_FILE);
    this.schedulePeerBroadcast(blobMetaFileName(blobId), 'item', [blobId]);
  }

  /** 合并对端发来的附件元数据或分块；附件变为可用时返回所属条目 id */
  private applyIncomingBlob(file: string, payload: VaultBlobMetaPlaintext | VaultBlobChunkPlaintext): string | null {
    const db = this.db;
    const key = this.key;
    if (!db || !key) return null;
    let blobId: string;
    if ('blob' in payload) {
      const meta = payload.blob;
      if (parseBlobMetaFileName(file) !== meta.id) return null;
      blobId = meta.id;
      const { changed } = db.applyRemoteBlobMeta(meta);
      if (!changed) return null;
    } else {
      const chunk = payload;
      const ref = parseBlobChunkFileName(file);
      if (!ref || ref.blobId !== chunk.blobId || ref.chunkIndex !== chunk.chunkIndex) return null;
      const data = Buffer.from(chunk.data, 'base64');
      try {
        decryptBlobChunk(key, chunk.blobId, chunk.chunkIndex, data);
      } catch {
        return null;
      }
      blobId = chunk.blobId;
      if (!db.putRemoteBlobChunk(blobId, chunk.chunkIndex, data, { pushed: false })) return null;
    }
    const meta = db.getBlobMeta(blobId);
    if (!meta) return null;
    if (meta.deleted) return meta.itemId;
    return db.blobChunkIndexes(blobId).size === meta.chunks ? meta.itemId : null;
  }

  /** 内部入口：解封单个敏感参数或敏感自定义字段值，用完即弃 */
  revealParam(id: string, key: string): string | null {
    return this.requireDb().revealParam(id, key);
  }

  /** 计算指定备忘固定项的当前 TOTP（不返回种子） */
  getPinOtpCode(itemId: string, pinId: string): VaultPinOtpCode | null {
    return this.requireDb().getPinOtpCode(itemId, pinId, this.nowFn().getTime());
  }

  /** 计算指定账号分组单行的当前 TOTP（不返回种子） */
  getAccountOtpCode(itemId: string, rowId: string): VaultPinOtpCode | null {
    return this.requireDb().getAccountOtpCode(itemId, rowId, this.nowFn().getTime());
  }

  /** 内部入口：解封指定账号分组单行的密码 */
  revealAccountPassword(itemId: string, rowId: string): string | null {
    return this.requireDb().revealAccountPassword(itemId, rowId);
  }

  /** 列出所有有效未删除且 sync:true 的备忘固定项 OTP 摘要 */
  listSyncedPinOtps(): VaultPinOtpSummary[] {
    return this.requireDb().listSyncedPinOtps();
  }

  /** 对本地全部条目执行自然键去重（迁移完成后调用） */
  dedupeLocalItems(): string[] {
    const db = this.requireWritableDb();
    const { changedIds, affectedShards } = db.dedupeLocalItems();
    for (const shard of affectedShards) {
      this.scheduleFileSync(shardFileName(shard));
    }
    if (changedIds.length > 0) {
      this.emitChange('item', changedIds, 'local');
      this.broadcastChanged();
    }
    return changedIds;
  }

  // ── 类型 ──

  listTypes(): VaultTypeView[] {
    return this.requireDb().listTypes();
  }

  getType(key: string): VaultTypeView | null {
    return this.requireDb().getType(key);
  }

  putType(def: { key: string; label: string; params?: VaultParamDef[] }): VaultTypeView {
    const db = this.requireWritableDb();
    const view = db.putType(def);
    this.scheduleFileSync('types');
    this.schedulePeerBroadcast('types', 'type', [view.key]);
    this.emitChange('type', [view.key], 'local');
    this.broadcastChanged();
    return view;
  }

  patchType(key: string, patch: VaultPatchTypeInput): VaultTypeView {
    const db = this.requireWritableDb();
    const view = db.patchType(key, patch);
    this.scheduleFileSync('types');
    this.schedulePeerBroadcast('types', 'type', [view.key]);
    this.emitChange('type', [view.key], 'local');
    this.broadcastChanged();
    return view;
  }

  // ── 标签/分组定义 ──

  listTags(opts?: { kind?: 'tag' | 'group'; includeDeleted?: boolean }): VaultTagView[] {
    return this.requireDb().listTags(opts);
  }

  getTag(name: string, opts?: { includeDeleted?: boolean }): VaultTagView | null {
    return this.requireDb().getTag(name, opts);
  }

  putTag(name: string, patch: VaultTagPatch, opts?: VaultPutTagOptions): VaultTagView {
    const db = this.requireWritableDb();
    const { tag, changed } = db.putTag(name, patch, opts);
    if (changed) {
      this.scheduleFileSync('types');
      this.schedulePeerBroadcast('types', 'tag', [tag.name]);
      this.emitChange('tag', [tag.name], 'local');
      this.broadcastChanged();
    }
    return tag;
  }

  deleteTag(name: string, opts?: { expectedRev?: number; hlcOverride?: string }): VaultTagView {
    const db = this.requireWritableDb();
    const tag = db.deleteTag(name, opts);
    this.scheduleFileSync('types');
    this.schedulePeerBroadcast('types', 'tag', [tag.name]);
    this.emitChange('tag', [tag.name], 'local');
    this.broadcastChanged();
    return tag;
  }

  renameTag(
    oldName: string,
    newName: string,
    opts?: { expectedRev?: number; label?: string; parent?: string | null; color?: string | null; sort?: number; keepRev?: boolean },
  ): { tag: VaultTagView; updatedItemIds: string[] } {
    const db = this.requireWritableDb();
    const { tag, updatedItemIds, affectedShards } = db.renameTag(oldName, newName, opts);
    this.scheduleFileSync('types');
    this.schedulePeerBroadcast('types', 'tag', [oldName, tag.name]);
    for (const shard of affectedShards) {
      const file = shardFileName(shard);
      this.scheduleFileSync(file);
      const idsInShard = updatedItemIds.filter((id) => db.getItemShard(id) === shard);
      if (idsInShard.length > 0) {
        this.schedulePeerBroadcast(file, 'item', idsInShard);
      }
    }
    this.emitChange('tag', [oldName, tag.name], 'local');
    if (updatedItemIds.length > 0) {
      this.emitChange('item', updatedItemIds, 'local');
    }
    this.broadcastChanged();
    return { tag, updatedItemIds };
  }

  // ── 回收站与历史 ──

  listTrash(): VaultTrashItem[] {
    if (!this.db || this.db.isClosed) return [];
    return this.db.listTrash();
  }

  getHistory(id: string): VaultHistoryItem[] {
    return this.requireDb().getHistory(id);
  }

  /** GET /api/vault/avatar：服务端代理并缓存 GitHub 头像 */
  async getAvatar(): Promise<{ data: Buffer; contentType: string } | null> {
    if (!this.ghAvatarUrl) return null;
    const now = this.nowFn().getTime();
    if (this.avatarCache && this.avatarCache.url === this.ghAvatarUrl && this.avatarCache.expiresAt > now) {
      return { data: this.avatarCache.data, contentType: this.avatarCache.contentType };
    }
    try {
      const res = await this.fetchFn(this.ghAvatarUrl, {
        method: 'GET',
        headers: { 'user-agent': 'cosyee' },
        signal: AbortSignal.timeout(AVATAR_FETCH_TIMEOUT_MS),
      });
      if (!res.ok) return null;
      const contentType = res.headers.get('content-type') || 'image/png';
      const data = Buffer.from(await res.arrayBuffer());
      this.avatarCache = {
        url: this.ghAvatarUrl,
        data,
        contentType,
        expiresAt: now + AVATAR_CACHE_TTL_MS,
      };
      return { data, contentType };
    } catch {
      return null;
    }
  }

  /** 测试辅助：立即冲刷所有待发送的 vault.change 邮件 */
  async flushPeerChanges(): Promise<void> {
    if (!this.peerBridge || this.restorePaused || this.syncPausedForRestore) return;
    await this.peerBridge.flushAllPending();
  }

  dispose(): void {
    this.lock();
    this.disposed = true;
    for (const timer of this.fileDebounceTimers.values()) {
      clearTimeout(timer);
    }
    this.fileDebounceTimers.clear();
    scheduler.unregister(VAULT_SYNC_JOB);
    scheduler.unregister(VAULT_SNAPSHOT_JOB);
    this.peerBridge?.dispose();
    this.db?.close();
    this.db = null;
    this.pendingSetup = null;
  }
}
