// 通用加密存储 vault 第二版跨机通信：tailscale whois 来源核对，
// 以及 vault.change（按文件打包加密）/ vault.key.request / vault.key.grant 邮件收发（只与 vault: 2 对端互通）
import type { CollabPeer } from '@cosyee/shared';
import { scheduler } from '../scheduler/index.js';
import type { Mailbox } from '../collab/mailbox.js';
import type { CollabPeers } from '../collab/peers.js';
import { isLoopbackAddr, isTailscaleAddr, plainAddr } from '../security.js';
import { runTailscale, type RunResult } from '../tailnet/cli.js';
import {
  VaultKidMismatchError,
  computeKid,
  decryptMailChange,
  encryptMailChange,
  generateEphemeralKeyPair,
  openKeyGrant,
  sealKeyGrant,
  type EphemeralKeyPair,
  type VaultKeyGrantPayload,
  type VaultMailEnvelope,
  type VaultRemotePlaintext,
} from './crypto.js';

export const WHOIS_CACHE_TTL_MS = 60_000;
export const MAIL_CHANGE_DEBOUNCE_MS = 500;
export const KEY_REQUEST_INTERVAL_MS = 60_000;
export const KEY_REQUEST_MAX_DURATION_MS = 30 * 60 * 1000;

export type TailscaleRunner = (args: string[], timeout?: number) => Promise<RunResult>;

/** 从可能带 Warning 前缀行的 tailscale CLI 输出中提取 JSON 对象 */
export function parseTailscaleJson(stdout: string): unknown {
  const idx = stdout.indexOf('{');
  if (idx < 0) throw new Error('tailscale 输出中不包含 JSON 对象');
  return JSON.parse(stdout.slice(idx));
}

export interface VaultWhoisVerifier {
  /** 校验来源 IP 是否属于同一用户的非标签、非共享 tailnet 节点（回环一律拒绝） */
  verify(remoteAddr: string | undefined): Promise<boolean>;
  /** 清除缓存 */
  clearCache(): void;
}

export interface TailscaleWhoisOptions {
  run?: TailscaleRunner;
  now?: () => number;
  cacheTtlMs?: number;
}

/** 基于 `tailscale status --json` 与 `tailscale whois --json <ip>` 的来源核对器（按 IP 缓存 60s） */
export class TailscaleWhoisVerifier implements VaultWhoisVerifier {
  private readonly run: TailscaleRunner;
  private readonly now: () => number;
  private readonly ttlMs: number;

  private selfLoginCache: { value: string; expiresAt: number } | null = null;
  private readonly ipCache = new Map<string, { allowed: boolean; expiresAt: number }>();

  constructor(opts: TailscaleWhoisOptions = {}) {
    this.run = opts.run ?? runTailscale;
    this.now = opts.now ?? Date.now;
    this.ttlMs = opts.cacheTtlMs ?? WHOIS_CACHE_TTL_MS;
  }

  clearCache(): void {
    this.selfLoginCache = null;
    this.ipCache.clear();
  }

  private async getSelfLoginName(): Promise<string | null> {
    const now = this.now();
    if (this.selfLoginCache && this.selfLoginCache.expiresAt > now) {
      return this.selfLoginCache.value;
    }
    try {
      const res = await this.run(['status', '--json'], 10_000);
      if (res.code !== 0) return null;
      const data = parseTailscaleJson(res.stdout) as {
        Self?: { UserID?: number | string };
        User?: Record<string, { LoginName?: string }>;
      };
      const uid = data?.Self?.UserID;
      if (uid === undefined || uid === null) return null;
      const login = data?.User?.[String(uid)]?.LoginName?.trim();
      if (!login) return null;
      this.selfLoginCache = { value: login.toLowerCase(), expiresAt: now + this.ttlMs };
      return this.selfLoginCache.value;
    } catch {
      return null;
    }
  }

  async verify(remoteAddr: string | undefined): Promise<boolean> {
    if (!remoteAddr) return false;
    const ip = plainAddr(remoteAddr).toLowerCase();
    if (!ip) return false;
    // 回环地址一律拒绝（如 tailscale serve 反代无法核对来源）
    if (isLoopbackAddr(ip)) return false;
    // 必须是 tailnet 地址
    if (!isTailscaleAddr(ip)) return false;

    const now = this.now();
    const cached = this.ipCache.get(ip);
    if (cached && cached.expiresAt > now) {
      return cached.allowed;
    }

    const allowed = await this.checkWhois(ip);
    this.ipCache.set(ip, { allowed, expiresAt: now + this.ttlMs });
    return allowed;
  }

  private async checkWhois(ip: string): Promise<boolean> {
    const selfLogin = await this.getSelfLoginName();
    if (!selfLogin) return false;
    try {
      const res = await this.run(['whois', '--json', ip], 10_000);
      if (res.code !== 0) return false;
      const data = parseTailscaleJson(res.stdout) as {
        Node?: { Tags?: unknown; Sharer?: unknown };
        UserProfile?: { LoginName?: unknown };
      };
      const peerLogin = typeof data?.UserProfile?.LoginName === 'string' ? data.UserProfile.LoginName.trim().toLowerCase() : '';
      if (!peerLogin || peerLogin !== selfLogin) return false;
      const tags = data?.Node?.Tags;
      if (Array.isArray(tags) && tags.length > 0) return false;
      const sharer = data?.Node?.Sharer;
      if (sharer !== undefined && sharer !== null && sharer !== 0 && sharer !== '') return false;
      return true;
    } catch {
      return false;
    }
  }
}

function extractIpFromPeerUrl(urlStr: string): string | null {
  try {
    const u = new URL(urlStr);
    const host = u.hostname.replace(/^\[|\]$/g, '').trim();
    return host || null;
  } catch {
    return null;
  }
}

const VAULT_KEY_REQUEST_JOB = 'vault.key.request';

export type PendingFileChange =
  | { file: 'types'; typeKeys: Set<string>; tagNames: Set<string> }
  | { file: string; itemIds: Set<string> };

export interface VaultPeerBridgeHooks {
  /** 返回当前数据密钥（仅在 enabled 状态返回 Buffer，否则 null） */
  getKey(): Buffer | null;
  /** 导出某文件的本次变更载荷（格式同远端明文，只含改动行；空返回 null） */
  exportChanged(file: string, pending: { typeKeys?: Set<string>; tagNames?: Set<string>; itemIds?: Set<string> }): VaultRemotePlaintext | null;
  /** 收到对端 vault.change 并解密成功后合并进本地 */
  onIncomingChange(file: string, payload: VaultRemotePlaintext): void;
  /** 收到对端 vault.change 但 kid 不匹配时记录错误 */
  onKidMismatch(reason: string): void;
  /** 新设备收到有效的 vault.key.grant 并解封得到 K 后回调 */
  onKeyGranted(key: Buffer): Promise<void> | void;
}

export interface VaultPeerBridgeOptions {
  mailbox: Mailbox;
  peers: Pick<CollabPeers, 'list' | 'selfName' | 'resolve'>;
  whois: VaultWhoisVerifier;
  hooks: VaultPeerBridgeHooks;
  changeDebounceMs?: number;
  keyRequestIntervalMs?: number;
  keyRequestMaxDurationMs?: number;
  now?: () => number;
}

/** 管理 vault 的三类跨机邮件：vault.change、vault.key.request、vault.key.grant */
export class VaultPeerBridge {
  private readonly mailbox: Mailbox;
  private readonly peers: Pick<CollabPeers, 'list' | 'selfName' | 'resolve'>;
  private readonly whois: VaultWhoisVerifier;
  private readonly hooks: VaultPeerBridgeHooks;
  private readonly changeDebounceMs: number;
  private readonly keyRequestIntervalMs: number;
  private readonly keyRequestMaxDurationMs: number;
  private readonly now: () => number;

  /** 按 file 聚合待发送的变更 */
  private readonly pendingByFile = new Map<string, { typeKeys: Set<string>; tagNames: Set<string>; itemIds: Set<string> }>();
  private readonly changeTimers = new Map<string, NodeJS.Timeout>();

  /** 新设备加入流程状态 */
  private joining: {
    kid: string;
    pair: EphemeralKeyPair;
    startedAt: number;
  } | null = null;

  private disposed = false;

  constructor(opts: VaultPeerBridgeOptions) {
    this.mailbox = opts.mailbox;
    this.peers = opts.peers;
    this.whois = opts.whois;
    this.hooks = opts.hooks;
    this.changeDebounceMs = opts.changeDebounceMs ?? MAIL_CHANGE_DEBOUNCE_MS;
    this.keyRequestIntervalMs = opts.keyRequestIntervalMs ?? KEY_REQUEST_INTERVAL_MS;
    this.keyRequestMaxDurationMs = opts.keyRequestMaxDurationMs ?? KEY_REQUEST_MAX_DURATION_MS;
    this.now = opts.now ?? Date.now;

    this.mailbox.registerHandler('vault.change', async (_mail, payload) => {
      this.handleIncomingChange(payload);
    });
    this.mailbox.registerHandler('vault.key.request', async (mail, payload) => {
      await this.handleIncomingKeyRequest(mail.peer, payload);
    });
    this.mailbox.registerHandler('vault.key.grant', async (_mail, payload) => {
      await this.handleIncomingKeyGrant(payload);
    });
  }

  /** 选出所有在线、支持 vault:2 且通过 whois 核对的远端机器（永不包含本机） */
  async eligiblePeers(): Promise<CollabPeer[]> {
    const selfLower = this.peers.selfName().toLowerCase();
    const candidates = this.peers.list().filter(
      (p) => p.online && p.vault === 2 && p.name.toLowerCase() !== selfLower,
    );
    const out: CollabPeer[] = [];
    for (const p of candidates) {
      const ip = extractIpFromPeerUrl(p.url);
      if (!ip) continue;
      if (await this.whois.verify(ip)) {
        out.push(p);
      }
    }
    return out;
  }

  /** 本地有变更时调用：按文件防抖 500ms 批量发送 vault.change */
  scheduleChangeBroadcast(file: string, kind: 'item' | 'type' | 'tag', ids: readonly string[]): void {
    if (this.disposed || ids.length === 0) return;
    let bucket = this.pendingByFile.get(file);
    if (!bucket) {
      bucket = { typeKeys: new Set(), tagNames: new Set(), itemIds: new Set() };
      this.pendingByFile.set(file, bucket);
    }
    const targetSet = kind === 'type' ? bucket.typeKeys : kind === 'tag' ? bucket.tagNames : bucket.itemIds;
    for (const id of ids) targetSet.add(id);

    const prevTimer = this.changeTimers.get(file);
    if (prevTimer) clearTimeout(prevTimer);
    const timer = setTimeout(() => {
      this.changeTimers.delete(file);
      void this.flushChangeBroadcast(file).catch(() => {});
    }, this.changeDebounceMs);
    timer.unref?.();
    this.changeTimers.set(file, timer);
  }

  async flushChangeBroadcast(file: string): Promise<void> {
    if (this.disposed) return;
    const bucket = this.pendingByFile.get(file);
    if (!bucket) return;
    this.pendingByFile.delete(file);

    const key = this.hooks.getKey();
    if (!key) return;

    const payload = this.hooks.exportChanged(file, bucket);
    if (!payload) return;

    const peers = await this.eligiblePeers();
    if (peers.length === 0) return;

    const env = encryptMailChange(key, file, payload);
    for (const peer of peers) {
      this.mailbox.enqueue(peer.name, 'vault.change', `vault:${file}`, 1, env as unknown as Record<string, unknown>);
    }
  }

  async flushAllPending(): Promise<void> {
    const files = [...this.pendingByFile.keys()];
    for (const file of files) {
      const timer = this.changeTimers.get(file);
      if (timer) {
        clearTimeout(timer);
        this.changeTimers.delete(file);
      }
      await this.flushChangeBroadcast(file);
    }
  }

  private handleIncomingChange(payload: Record<string, unknown>): void {
    const key = this.hooks.getKey();
    if (!key) return;
    if (
      typeof payload.file !== 'string' ||
      typeof payload.kid !== 'string' ||
      typeof payload.iv !== 'string' ||
      typeof payload.ct !== 'string'
    ) {
      return;
    }
    const env: VaultMailEnvelope = {
      file: payload.file,
      kid: payload.kid,
      iv: payload.iv,
      ct: payload.ct,
    };
    try {
      const plain = decryptMailChange(key, env);
      this.hooks.onIncomingChange(env.file, plain);
    } catch (e) {
      if (e instanceof VaultKidMismatchError) {
        this.hooks.onKidMismatch(e.message);
      }
      // 损坏的邮件直接丢弃
    }
  }

  // ───────────── 新设备加入：vault.key.request / vault.key.grant ─────────────

  /** 开始向所有合格对端请求密钥（立即广播一次，之后每 60s 重发，最多 30 分钟） */
  startKeyRequest(kid: string): void {
    this.stopKeyRequest();
    const pair = generateEphemeralKeyPair();
    const startedAt = this.now();
    this.joining = { kid, pair, startedAt };

    void this.sendKeyRequestOnce().catch(() => {});

    if (this.keyRequestIntervalMs > 0) {
      scheduler.register({
        id: VAULT_KEY_REQUEST_JOB,
        owner: 'vault.peers',
        title: '重发隐私同步密钥请求',
        group: 'vault',
        lane: 'process',
        cost: 'low',
        schedule: { kind: 'interval', everyMs: this.keyRequestIntervalMs },
        run: async () => {
          if (this.disposed || !this.joining) return;
          if (this.now() - this.joining.startedAt >= this.keyRequestMaxDurationMs) {
            this.stopKeyRequest();
            return;
          }
          await this.sendKeyRequestOnce();
        },
      });
    }
  }

  /** 立即再发一轮密钥请求 */
  async sendKeyRequestOnce(): Promise<number> {
    if (this.disposed || !this.joining) return 0;
    const { kid, pair } = this.joining;
    const peers = await this.eligiblePeers();
    for (const peer of peers) {
      this.mailbox.enqueue(peer.name, 'vault.key.request', `vault:join:${kid}`, 1, {
        pub: pair.publicKey,
        kid,
      });
    }
    return peers.length;
  }

  stopKeyRequest(): void {
    if (this.joining) scheduler.unregister(VAULT_KEY_REQUEST_JOB);
    this.joining = null;
  }

  private async handleIncomingKeyRequest(fromPeer: string, payload: Record<string, unknown>): Promise<void> {
    const key = this.hooks.getKey();
    if (!key) return;
    if (fromPeer.toLowerCase() === this.peers.selfName().toLowerCase()) return;
    const pub = typeof payload.pub === 'string' ? payload.pub : '';
    const kid = typeof payload.kid === 'string' ? payload.kid : '';
    if (!pub || !kid) return;
    if (computeKid(key) !== kid) return;

    // 方案 9.4：只给 vault === 2 且通过 whois 核对的对端下发密钥
    const peer = this.peers.resolve(fromPeer);
    if (!peer?.url || peer.vault !== 2) return;
    const ip = extractIpFromPeerUrl(peer.url);
    if (!ip || !(await this.whois.verify(ip))) return;

    try {
      const grant = sealKeyGrant(key, pub);
      this.mailbox.enqueue(fromPeer, 'vault.key.grant', `vault:grant:${kid}`, 1, grant as unknown as Record<string, unknown>);
    } catch {
      // 无效公钥忽略
    }
  }

  private async handleIncomingKeyGrant(payload: Record<string, unknown>): Promise<void> {
    if (!this.joining) return;
    if (
      typeof payload.epub !== 'string' ||
      typeof payload.iv !== 'string' ||
      typeof payload.ct !== 'string' ||
      typeof payload.kid !== 'string'
    ) {
      return;
    }
    const grant: VaultKeyGrantPayload = {
      epub: payload.epub,
      iv: payload.iv,
      ct: payload.ct,
      kid: payload.kid,
    };
    try {
      const dataKey = openKeyGrant(this.joining.pair, grant, this.joining.kid);
      this.stopKeyRequest();
      await this.hooks.onKeyGranted(dataKey);
    } catch {
      // 校验失败或 kid 不匹配，忽略
    }
  }

  dispose(): void {
    this.disposed = true;
    this.stopKeyRequest();
    for (const timer of this.changeTimers.values()) {
      clearTimeout(timer);
    }
    this.changeTimers.clear();
    this.pendingByFile.clear();
  }
}
