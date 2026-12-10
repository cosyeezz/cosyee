// 通用加密存储 vault 核心服务：状态机、密钥生命周期、本地加密库、GitHub 同步、跨机同步与对外 API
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
import { HttpError } from '../workspaces.js';
import { defaultCategories, type VaultCategoryRegistry } from './categories.js';
import {
  computeKid,
  decodeRecoveryCode,
  encodeRecoveryCode,
  generateDataKey,
} from './crypto.js';
import { VaultDb, type VaultRecordView } from './db.js';
import { FileVaultKeystore, type VaultKeystore } from './keystore.js';
import {
  TailscaleWhoisVerifier,
  VaultPeerBridge,
  type VaultWhoisVerifier,
} from './peers.js';
import { VAULT_REPO_NAME, VaultRemote } from './remote.js';

export type VaultChangeOrigin = 'local' | 'remote';
export type VaultChangeListener = (cat: string, ids: string[], origin: VaultChangeOrigin) => void;
export type VaultEnabledHook = () => Promise<void> | void;

const DEFAULT_SYNC_DEBOUNCE_MS = 2_000;
const DEFAULT_SYNC_INTERVAL_MS = 60 * 60 * 1000;
const DEFAULT_SNAPSHOT_INTERVAL_MS = 6 * 60 * 60 * 1000;
const SETUP_EXPIRY_MS = 10 * 60 * 1000;
const ALERT_THRESHOLD_MS = 24 * 60 * 60 * 1000;
const AVATAR_CACHE_TTL_MS = 60 * 60 * 1000;
const AVATAR_FETCH_TIMEOUT_MS = 10_000;

export interface VaultServiceOptions {
  /** 数据目录，默认 <COSYEE_HOME>/vault */
  dir?: () => string;
  /** 类别注册表，默认包含 2fa.* 与 mail.account */
  categories?: VaultCategoryRegistry;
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
  /** 广播 WS 事件 { t: 'vault.changed', alert } */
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

export class VaultService {
  private readonly categories: VaultCategoryRegistry;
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

  private key: Buffer | null = null;
  private db: VaultDb | null = null;

  private pendingSetup: { key: Buffer; recoveryCode: string; expiresAt: number } | null = null;
  private avatarCache: { url: string; data: Buffer; contentType: string; expiresAt: number } | null = null;

  private readonly changeListeners = new Set<VaultChangeListener>();
  private readonly enabledHooks = new Set<VaultEnabledHook>();
  private readonly firedEnabledHooks = new WeakSet<VaultEnabledHook>();
  private readonly fileDebounceTimers = new Map<string, NodeJS.Timeout>();
  private intervalTimer: NodeJS.Timeout | null = null;
  private snapshotTimer: NodeJS.Timeout | null = null;
  private disposed = false;
  private startPromise: Promise<void> | null = null;
  private enablePromise: Promise<void> | null = null;

  constructor(private readonly opts: VaultServiceOptions = {}) {
    this.categories = opts.categories ?? defaultCategories;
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
      categories: this.categories,
      now: this.nowFn,
      onRemoteChange: (cat, ids) => {
        this.emitChange(cat, ids, 'remote');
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
          exportChanged: (_file, catIds) => {
            if (!this.db) return {};
            const out: Record<string, ReturnType<VaultDb['exportWireRecords']>> = {};
            for (const [cat, idSet] of catIds.entries()) {
              const list = this.db.exportWireRecords(cat, [...idSet]);
              if (list.length > 0) out[cat] = list;
            }
            return out;
          },
          onIncomingChange: (_file, cats) => {
            if (!this.db) return;
            let anyChanged = false;
            for (const [cat, records] of Object.entries(cats)) {
              if (!this.categories.get(cat) || !Array.isArray(records) || records.length === 0) continue;
              const { changedIds } = this.db.applyRemoteCategory(cat, records);
              if (changedIds.length > 0) {
                anyChanged = true;
                this.emitChange(cat, changedIds, 'remote');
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
  start(): Promise<void> {
    if (this.disposed) return Promise.resolve();
    if (!this.startPromise) {
      this.startPromise = this.initOnStart().catch((e) => {
        this.state = 'error';
        this.errorMsg = e instanceof Error ? e.message : String(e);
        this.broadcastChanged();
      });
    }
    this.startTimers();
    return this.startPromise;
  }

  private startTimers(): void {
    if (!this.intervalTimer && this.intervalMs > 0) {
      this.intervalTimer = setInterval(() => {
        if (this.disposed || this.state !== 'enabled') return;
        void this.syncNow().catch(() => {});
      }, this.intervalMs);
      this.intervalTimer.unref?.();
    }
    if (!this.snapshotTimer && this.snapshotIntervalMs > 0) {
      this.snapshotTimer = setInterval(() => {
        if (this.disposed || !this.db) return;
        try {
          this.db.purgeExpiredTrash(this.nowFn().getTime());
          this.db.ensureDailySnapshot(this.nowFn());
        } catch {
          // 定期维护失败不影响主流程
        }
      }, this.snapshotIntervalMs);
      this.snapshotTimer.unref?.();
    }
  }

  private async initOnStart(): Promise<void> {
    // 1. 若本机已有密钥，直接尝试解锁并进入 enabled
    if (this.keystore.exists()) {
      try {
        const loaded = await this.keystore.load();
        if (loaded) {
          await this.activateWithKey(loaded, { runSync: this.autoDiscover });
          return;
        }
      } catch (e) {
        this.state = 'error';
        this.errorMsg = e instanceof Error ? e.message : String(e);
        this.broadcastChanged();
        return;
      }
    }

    // 2. 本机无密钥时，仅在允许 autoDiscover 时探测 gh 与远端仓库
    if (!this.autoDiscover) return;
    await this.probeState();
  }

  /** 探测 gh 登录态与远端 cosyee-vault 状态（不覆盖已 enabled / error 状态） */
  async probeState(): Promise<VaultStatus> {
    if (this.state === 'enabled' || this.state === 'error') {
      return this.getStatus();
    }
    const ghOk = await this.refreshGhAccount();
    if (!ghOk || !this.ghLogin) {
      this.broadcastChanged();
      return this.getStatus();
    }

    try {
      const probe = await this.remote.probeRemote(this.ghLogin);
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
      this.lastError = sanitizeGitHubError(e);
    }
    this.broadcastChanged();
    return this.getStatus();
  }

  private async refreshGhAccount(): Promise<boolean> {
    try {
      const user = await this.gh.getUser();
      this.ghLogin = user.login;
      this.ghAvatarUrl = user.avatarUrl ?? null;
      this.ghHint = null;
      this.ghFailSince = null;
      return true;
    } catch (e) {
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
      categories: this.categories,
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

    try {
      db.purgeExpiredTrash(this.nowFn().getTime());
      db.ensureDailySnapshot(this.nowFn());
    } catch {
      // 快照失败不阻塞启用
    }

    await this.runEnabledHooks();
    this.broadcastChanged();

    if (opts.runSync && !this.disposed) {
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

  /** 订阅数据变更事件（用于 2FA / 邮箱适配层监听远端或本地变更） */
  onChange(fn: VaultChangeListener): () => void {
    this.changeListeners.add(fn);
    return () => {
      this.changeListeners.delete(fn);
    };
  }

  private emitChange(cat: string, ids: string[], origin: VaultChangeOrigin): void {
    if (ids.length === 0) return;
    for (const fn of this.changeListeners) {
      try {
        fn(cat, ids, origin);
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

  private broadcastChanged(): void {
    if (this.disposed) return;
    const failingSince = this.computeFailingSince();
    const alert = this.computeAlert(failingSince);
    try {
      this.opts.broadcast?.({ t: 'vault.changed', alert });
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

  /** POST /api/vault/setup/begin：仅在 disabled 时可用，生成 K 与恢复码（内存中有效 10 分钟） */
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

  /** POST /api/vault/setup/confirm：用户确认已离线保存恢复码后落盘密钥、建库、迁移并首次同步 */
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
        throw new HttpError(400, this.ghHint || 'GitHub 未登录，无法创建保险箱仓库');
      }
    }

    const key = this.pendingSetup.key;
    this.pendingSetup = null;

    // 1. 确保私有仓库存在并上传 README.md 与 decrypt.mjs
    const { fullName } = await this.remote.ensurePrivateRepo(this.ghLogin);
    await this.remote.ensureSupportFiles(fullName);
    this.repo = fullName;

    // 2. 持久化密钥到本地 keystore 并激活
    await this.keystore.save(key);
    await this.activateWithKey(key, { runSync: false });

    // 3. 首次同步（将迁移后的数据推上 GitHub）
    return this.syncNow();
  }

  /** POST /api/vault/join/recovery：通过恢复码加入已有 vault */
  async joinWithRecovery(code: unknown): Promise<VaultStatus> {
    if (typeof code !== 'string' || !code.trim()) {
      throw new HttpError(400, '请输入恢复码');
    }
    if (this.state === 'enabled') {
      throw new HttpError(409, '保险箱已启用');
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

  /** 由恢复码或 vault.key.grant 拿到 K 后完成加入（幂等串行） */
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

  /** POST /api/vault/sync：立即同步全部文件 */
  async syncNow(): Promise<VaultStatus> {
    if (this.state !== 'enabled' || !this.db || !this.key) {
      return this.probeState();
    }
    this.syncingCount++;
    this.broadcastChanged();
    try {
      if (!this.ghLogin) {
        const ok = await this.refreshGhAccount();
        if (!ok || !this.ghLogin) {
          // gh 未登录导致的失败同样计入每个文件的 fail_since
          const msg = this.ghHint || this.lastError || 'GitHub 未登录';
          const at = this.nowIso();
          for (const file of this.categories.files()) {
            this.db.markFileSyncError(file, msg, at);
          }
          return this.getStatus();
        }
      }

      this.repo = `${this.ghLogin}/${VAULT_REPO_NAME}`;
      const files = this.categories.files();
      let anyErr: string | null = null;
      for (const file of files) {
        const res = await this.remote.syncFile(this.db, this.key, this.ghLogin, file);
        if (!res.ok && res.error && !anyErr) {
          anyErr = res.error;
        }
      }
      if (!anyErr) {
        this.lastSyncAt = this.nowIso();
        this.lastError = null;
        this.ghFailSince = null;
      } else {
        this.lastError = anyErr;
      }
      return this.getStatus();
    } finally {
      this.syncingCount = Math.max(0, this.syncingCount - 1);
      this.broadcastChanged();
    }
  }

  /** 同步单个文件（按 file 串行） */
  async syncFile(file: string): Promise<void> {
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
    if (this.disposed || this.state !== 'enabled') return;
    const prev = this.fileDebounceTimers.get(file);
    if (prev) clearTimeout(prev);
    const timer = setTimeout(() => {
      this.fileDebounceTimers.delete(file);
      void this.syncFile(file).catch(() => {});
    }, this.debounceMs);
    timer.unref?.();
    this.fileDebounceTimers.set(file, timer);
  }

  // ───────────── 业务数据 API（供阶段 B 的 2FA / 邮箱适配层调用） ─────────────

  private requireDb(): VaultDb {
    if (!this.db || this.db.isClosed || this.state !== 'enabled') {
      throw new HttpError(409, '保险箱尚未启用');
    }
    return this.db;
  }

  getMeta(k: string): string | null {
    return this.requireDb().getMeta(k);
  }

  setMeta(k: string, v: string): void {
    this.requireDb().setMeta(k, v);
  }

  list(cat: string, opts?: { includeDeleted?: boolean }): VaultRecordView[] {
    return this.requireDb().list(cat, opts);
  }

  get(cat: string, id: string, opts?: { includeDeleted?: boolean }): VaultRecordView | null {
    return this.requireDb().get(cat, id, opts);
  }

  put(
    cat: string,
    id: string,
    fields: Record<string, unknown>,
    opts?: { expectedRev?: number; localFields?: Record<string, unknown>; hlcOverride?: string },
  ): VaultRecordView {
    const db = this.requireDb();
    const category = this.categories.require(cat);
    const { record, syncedChanged } = db.put(cat, id, fields, opts);
    if (syncedChanged) {
      this.scheduleFileSync(category.file);
      this.peerBridge?.scheduleChangeBroadcast(category.file, cat, [id]);
    }
    this.emitChange(cat, [id], 'local');
    this.broadcastChanged();
    return record;
  }

  delete(cat: string, id: string, opts?: { expectedRev?: number; hlcOverride?: string }): VaultRecordView {
    const db = this.requireDb();
    const category = this.categories.require(cat);
    const record = db.delete(cat, id, opts);
    this.scheduleFileSync(category.file);
    this.peerBridge?.scheduleChangeBroadcast(category.file, cat, [id]);
    this.emitChange(cat, [id], 'local');
    this.broadcastChanged();
    return record;
  }

  restore(cat: string, id: string): VaultRecordView {
    const db = this.requireDb();
    const category = this.categories.require(cat);
    const record = db.restore(cat, id);
    this.scheduleFileSync(category.file);
    this.peerBridge?.scheduleChangeBroadcast(category.file, cat, [id]);
    this.emitChange(cat, [id], 'local');
    this.broadcastChanged();
    return record;
  }

  incrementCounter(cat: string, id: string, counterField: string, delta = 1): VaultRecordView {
    const db = this.requireDb();
    const category = this.categories.require(cat);
    const record = db.incrementCounter(cat, id, counterField, delta);
    this.scheduleFileSync(category.file);
    this.peerBridge?.scheduleChangeBroadcast(category.file, cat, [id]);
    this.emitChange(cat, [id], 'local');
    this.broadcastChanged();
    return record;
  }

  listTrash(): VaultTrashItem[] {
    if (!this.db || this.db.isClosed) return [];
    return this.db.listTrash();
  }

  getHistory(cat: string, id: string): VaultHistoryItem[] {
    return this.requireDb().getHistory(cat, id);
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
    if (!this.peerBridge) return;
    for (const file of this.categories.files()) {
      await this.peerBridge.flushChangeBroadcast(file);
    }
  }

  dispose(): void {
    this.disposed = true;
    for (const timer of this.fileDebounceTimers.values()) {
      clearTimeout(timer);
    }
    this.fileDebounceTimers.clear();
    if (this.intervalTimer) {
      clearInterval(this.intervalTimer);
      this.intervalTimer = null;
    }
    if (this.snapshotTimer) {
      clearInterval(this.snapshotTimer);
      this.snapshotTimer = null;
    }
    this.peerBridge?.dispose();
    this.db?.close();
    this.db = null;
    this.pendingSetup = null;
  }
}
