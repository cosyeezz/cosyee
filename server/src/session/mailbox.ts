import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { EngineQueueItem, QueueItem, QueueMode } from '@cosyee/shared';
import type { DeliveryClaim } from '../engine/runtime/deliveryReceipts.js';
import type { Store } from '../engine/runtime/store.js';
import { isSafeId } from '../paths.js';
import type { Accepted, HoldReason, IncomingMessage, Mailbox, Result } from './types.js';

const HOLD_ORDER: readonly HoldReason[] = ['compact', 'handoff', 'switch', 'env', 'restart'];
const HOLD_SET = new Set<string>(HOLD_ORDER);
const VALID_MODES = new Set<QueueMode>(['next', 'later']);

export type DeliveryOutcome =
  | { status: 'confirmed' }
  /** 明确未投递给底层引擎（如启动失败、会话正忙），释放预留并留在队列中 */
  | { status: 'deferred'; holdReason?: HoldReason; error?: string }
  /** 投递结果不明，保留 reserved 回执并阻塞后续自动投递，等用户 resolve */
  | { status: 'unknown'; error?: string };

export interface MailboxDeliveryPort {
  /**
   * 将已预留回执的消息投递给会话引擎。
   * 返回 confirmed 表示引擎已受理；deferred 表示明确未投递；unknown 或抛错均按结果不明处理。
   */
  deliver(
    sessionId: string,
    item: EngineQueueItem,
    claim: DeliveryClaim,
    options?: { urgent?: boolean },
  ): Promise<DeliveryOutcome>;
}

export interface MailboxEnvPort {
  /** 只读判断该会话是否需等环境（如账号在虚拟机且虚拟机未就绪）。Mailbox 自身不启动虚拟机。 */
  needsWait(sessionId: string): boolean;
  /** 环境就绪通知；传 sessionId 表示单会话，省略表示检查所有等待环境的会话。 */
  onReady?(cb: (sessionId?: string) => void): () => void;
}

export interface MailboxLogger {
  warn(message: string, ...args: unknown[]): void;
}

export interface MailboxDeps {
  store: Store;
  delivery: MailboxDeliveryPort;
  env?: MailboxEnvPort;
  now?: () => number;
  logger?: MailboxLogger;
  /** 队列变化通知（用于推送快照） */
  onQueueChange?: (sessionId: string) => void;
  /** 撤回最后一条消息导致会话队列清空且无未决投递时触发 */
  onQueueEmpty?: (sessionId: string) => void;
  /** 投递明确延迟/启动失败时通知上层记录停止原因 */
  onDeliveryDeferred?: (sessionId: string, messageId: string, error?: string) => void;
  /** 投递结果不明时通知上层展示未决确认 */
  onDeliveryUnknown?: (sessionId: string, messageId: string, error?: string) => void;
}

export interface MailboxEntry {
  id: string;
  text: string;
  mode: QueueMode;
  at: number;
  state: 'pending' | 'held' | 'unknown';
  heldReasons: HoldReason[];
  error?: string;
}

export interface LegacyImportOptions {
  /** 仅供测试注入崩溃点，默认使用 fs.renameSync */
  renameFile?: (from: string, to: string) => void;
}

export interface LegacyImportReport {
  importedFiles: number;
  importedMessages: number;
  skippedDuplicates: number;
  corruptFiles: string[];
  failedFiles: string[];
}

function normalizeReasons(reasons: Iterable<HoldReason>): HoldReason[] {
  const present = new Set<HoldReason>();
  for (const r of reasons) {
    if (HOLD_SET.has(r)) present.add(r);
  }
  return HOLD_ORDER.filter((r) => present.has(r));
}

function readItemHoldReasons(item: EngineQueueItem): HoldReason[] {
  const raw = item.meta?.holdReasons;
  if (Array.isArray(raw)) {
    const valid = raw.filter((v): v is HoldReason => typeof v === 'string' && HOLD_SET.has(v));
    if (valid.length > 0) return normalizeReasons(valid);
  }
  if (item.heldReason === 'compact' || item.heldReason === 'restart') {
    return [item.heldReason];
  }
  return [];
}

/**
 * 兼容退回旧版本：旧引擎只认 compact / restart；若直接把 env / handoff / switch 写进 heldReason，
 * 旧版本既不会投递也不会在重启时释放，导致消息永久卡住。因此真实原因存 meta.holdReasons，
 * heldReason 仅在单一 compact 时写 compact，其余一律写 restart。
 */
function toLegacyHeldReason(reasons: readonly HoldReason[]): 'compact' | 'restart' {
  return reasons.length === 1 && reasons[0] === 'compact' ? 'compact' : 'restart';
}

function toProtocolHeld(reasons: readonly HoldReason[]): QueueItem['held'] {
  if (reasons.length === 0) return undefined;
  if (reasons.includes('handoff')) return 'handoff';
  if (reasons.includes('compact')) return 'compact';
  // shared QueueItem.held 在第二段接线时再扩展 env；第一段保持协议类型不变，对外先映射到 restart。
  return 'restart';
}

function extractText(item: EngineQueueItem): string {
  if (typeof item.meta?.displayText === 'string') return item.meta.displayText;
  return item.content
    .map((part) => (part.type === 'text' ? part.text : part.path ? `@"${part.path}"` : '[图片]'))
    .join('');
}

function withHoldReasons(item: EngineQueueItem, reasons: Iterable<HoldReason>): EngineQueueItem {
  const ordered = normalizeReasons(reasons);
  const nextMeta = item.meta ? { ...item.meta } : {};
  if (ordered.length > 0) {
    nextMeta.holdReasons = ordered;
    return {
      ...item,
      meta: nextMeta,
      state: 'held',
      heldReason: toLegacyHeldReason(ordered),
    };
  }
  delete nextMeta.holdReasons;
  const { state: _state, heldReason: _held, meta: _meta, ...rest } = item;
  return Object.keys(nextMeta).length > 0 ? { ...rest, meta: nextMeta } : rest;
}

function sameItem(a: EngineQueueItem, b: EngineQueueItem): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function bindingOf(store: Store, sessionId: string): string | undefined {
  const record = store.get(sessionId);
  if (!record?.account || !record.cwd) return undefined;
  const { machine, type, accountId } = record.account;
  if (!machine || !type || !accountId) return undefined;
  return JSON.stringify([JSON.stringify([machine, type, accountId]), record.cwd]);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

/** 选取不覆盖既有 `.imported` 备份的目标文件名，避免退回旧版再升级时覆盖旧备份。 */
function pickImportedTarget(filePath: string): string {
  const base = `${filePath}.imported`;
  if (!fs.existsSync(base)) return base;
  for (let i = 1; ; i++) {
    const candidate = `${base}.${i}`;
    if (!fs.existsSync(candidate)) return candidate;
  }
}

/**
 * 统一会话信箱：以引擎库 `inputs` + `delivery_receipts` 为唯一持久载体，
 * 负责先落库受理、同编号去重、五类暂扣叠加与释放、撤回与投递互斥、未决投递处置及旧队列文件导入。
 */
export class SessionMailbox implements Mailbox {
  private readonly store: Store;
  private readonly delivery: MailboxDeliveryPort;
  private readonly env?: MailboxEnvPort;
  private readonly now: () => number;
  private readonly logger: MailboxLogger;
  private readonly onQueueChange?: (sessionId: string) => void;
  private readonly onQueueEmpty?: (sessionId: string) => void;
  private readonly onDeliveryDeferred?: (sessionId: string, messageId: string, error?: string) => void;
  private readonly onDeliveryUnknown?: (sessionId: string, messageId: string, error?: string) => void;

  /** 会话级暂扣（内存态，重启后由持久化项与只读环境端口重新推导） */
  private readonly sessionHolds = new Map<string, Set<HoldReason>>();
  /** 启动失败或投递延迟原因，仅用于队列展示 */
  private readonly sessionErrors = new Map<string, string>();
  /** 每会话串行泵送，防止并发投递破坏顺序 */
  private readonly pumping = new Map<string, Promise<void>>();
  private readonly pumpAgain = new Set<string>();
  private readonly unsubEnv?: () => void;
  private disposed = false;

  constructor(deps: MailboxDeps) {
    this.store = deps.store;
    this.delivery = deps.delivery;
    this.env = deps.env;
    this.now = deps.now ?? (() => Date.now());
    this.logger = deps.logger ?? console;
    this.onQueueChange = deps.onQueueChange;
    this.onQueueEmpty = deps.onQueueEmpty;
    this.onDeliveryDeferred = deps.onDeliveryDeferred;
    this.onDeliveryUnknown = deps.onDeliveryUnknown;

    if (this.env?.onReady) {
      this.unsubEnv = this.env.onReady((sessionId) => {
        void this.handleEnvReady(sessionId).catch((e) => {
          this.logger.warn('[mailbox] 处理环境就绪通知异常:', e instanceof Error ? e.message : e);
        });
      });
    }
  }

  dispose(): void {
    this.disposed = true;
    this.pumpAgain.clear();
    this.unsubEnv?.();
  }

  /** 启动或环境状态变化后，重算指定会话（或全部待投会话）的 env 暂扣状态 */
  async syncEnv(sessionId?: string): Promise<void> {
    if (!this.env || this.disposed) return;
    const targets = sessionId ? [sessionId] : this.collectTrackedSessions();
    for (const sid of targets) {
      try {
        const needs = this.env.needsWait(sid);
        const hasEnvHold = this.effectiveHoldReasons(sid).includes('env');
        if (needs && !hasEnvHold) {
          await this.hold(sid, 'env');
        } else if (!needs && hasEnvHold) {
          await this.release(sid, 'env');
        }
      } catch (e) {
        this.logger.warn(`[mailbox] 同步环境状态失败 (${sid}):`, e instanceof Error ? e.message : e);
      }
    }
  }

  private async handleEnvReady(sessionId?: string): Promise<void> {
    if (this.disposed) return;
    const targets = sessionId ? [sessionId] : this.collectTrackedSessions();
    for (const sid of targets) {
      try {
        if (this.env?.needsWait(sid)) continue;
        if (this.effectiveHoldReasons(sid).includes('env')) {
          await this.release(sid, 'env');
        }
      } catch (e) {
        this.logger.warn(`[mailbox] 环境就绪释放失败 (${sid}):`, e instanceof Error ? e.message : e);
      }
    }
  }

  private collectTrackedSessions(): string[] {
    const ids = new Set<string>(this.sessionHolds.keys());
    for (const sid of this.store.pendingSessions()) ids.add(sid);
    return [...ids];
  }

  /** 读取会话当前的全部有效暂扣原因（内存态 + 持久项上残留的原因；若注入了 env 端口则实时核对 env） */
  holdReasons(sessionId: string): HoldReason[] {
    return this.effectiveHoldReasons(sessionId);
  }

  private effectiveHoldReasons(sessionId: string): HoldReason[] {
    const reasons = new Set<HoldReason>(this.sessionHolds.get(sessionId) ?? []);
    for (const item of this.store.pending(sessionId, true)) {
      for (const r of readItemHoldReasons(item)) reasons.add(r);
    }
    if (this.env?.needsWait(sessionId)) reasons.add('env');
    return normalizeReasons(reasons);
  }

  hasBlockedDelivery(sessionId: string): boolean {
    return this.store.receipts.hasPending(sessionId);
  }

  hasPending(sessionId: string): boolean {
    return this.store.pending(sessionId, true).length > 0 || this.store.receipts.hasPending(sessionId);
  }

  sessionError(sessionId: string): string | undefined {
    return this.sessionErrors.get(sessionId);
  }

  /** 先落库再返回，按 (sessionId, messageId) 幂等去重（重启后仍有效）。 */
  async accept(m: IncomingMessage): Promise<Accepted> {
    if (!isNonEmptyString(m.sessionId)) throw new Error('sessionId 不能为空');
    if (!isNonEmptyString(m.messageId)) throw new Error('messageId 不能为空');
    if (typeof m.text !== 'string') throw new Error('消息正文必须是字符串');
    const mode: QueueMode = VALID_MODES.has(m.mode) ? m.mode : 'later';

    const holds = this.effectiveHoldReasons(m.sessionId);
    if (holds.includes('env')) {
      this.addSessionHold(m.sessionId, 'env');
    }

    const meta: Record<string, unknown> = {};
    if (m.config !== undefined) meta.config = m.config;
    if (m.origin !== undefined) meta.origin = m.origin;
    if (m.auto === true) meta.auto = true;
    if (m.machine !== undefined) meta.machine = m.machine;

    const baseItem: EngineQueueItem = {
      messageId: m.messageId,
      content: [{ type: 'text', text: m.text }],
      mode: mode === 'next' ? 'steer' : 'queue',
      at: this.now(),
      ...(m.source !== undefined ? { source: m.source } : {}),
      ...(Object.keys(meta).length > 0 ? { meta } : {}),
    };
    const item = holds.length > 0 ? withHoldReasons(baseItem, holds) : baseItem;

    const inserted = this.store.transaction(() => {
      if (this.store.seen(m.sessionId, m.messageId) || this.store.receipts.stateOf(m.sessionId, m.messageId) !== undefined) {
        return false;
      }
      this.store.enqueue(m.sessionId, item);
      return true;
    });

    if (!inserted) {
      return { messageId: m.messageId, duplicate: true };
    }

    this.onQueueChange?.(m.sessionId);

    if (!this.disposed && holds.length === 0 && !this.store.receipts.hasPending(m.sessionId)) {
      this.schedulePump(m.sessionId);
    }

    return holds.length > 0
      ? { messageId: m.messageId, duplicate: false, held: holds }
      : { messageId: m.messageId, duplicate: false };
  }

  /** 返回发往前端的队列快照（含未决投递项和暂扣项，保持 rowid 顺序）。 */
  queue(sessionId: string): QueueItem[] {
    return this.entries(sessionId).map((e) => {
      const held = toProtocolHeld(e.heldReasons);
      return {
        id: e.id,
        text: e.text,
        mode: e.mode,
        at: e.at,
        ...(held ? { held } : {}),
      };
    });
  }

  /** 返回包含完整暂扣原因、未决状态和错误信息的队列明细。 */
  entries(sessionId: string): MailboxEntry[] {
    const blocked = this.store.receipts.blocked(sessionId);
    const blockedIds = new Set<string>();
    const out: MailboxEntry[] = [];
    const sessionErr = this.sessionErrors.get(sessionId);

    for (const { item } of blocked) {
      blockedIds.add(item.messageId);
      out.push({
        id: item.messageId,
        text: extractText(item),
        mode: item.mode === 'steer' ? 'next' : 'later',
        at: item.at,
        state: 'unknown',
        heldReasons: [],
      });
    }

    const liveEnvWait = this.env?.needsWait(sessionId) ?? false;
    const memHolds = this.sessionHolds.get(sessionId);

    for (const item of this.store.pending(sessionId, true)) {
      if (blockedIds.has(item.messageId)) continue;
      const reasons = new Set<HoldReason>(readItemHoldReasons(item));
      if (memHolds) {
        for (const r of memHolds) reasons.add(r);
      }
      if (liveEnvWait) reasons.add('env');
      const ordered = normalizeReasons(reasons);
      out.push({
        id: item.messageId,
        text: extractText(item),
        mode: item.mode === 'steer' ? 'next' : 'later',
        at: item.at,
        state: ordered.length > 0 ? 'held' : 'pending',
        heldReasons: ordered,
        ...(sessionErr ? { error: sessionErr } : {}),
      });
    }

    return out;
  }

  /** 撤回尚未开始投递的消息并带回原文。与投递预留通过 SQLite delivery_receipts 主键原子互斥。 */
  async cancel(sessionId: string, messageId: string): Promise<Result<{ text: string }>> {
    if (!isNonEmptyString(sessionId) || !isNonEmptyString(messageId)) {
      return { ok: false, code: 400, error: '会话或消息编号无效' };
    }

    const item = this.store.pending(sessionId, true).find((entry) => entry.messageId === messageId);
    if (!item) {
      const receipt = this.store.receipts.stateOf(sessionId, messageId);
      if (receipt?.state === 'reserved') {
        return { ok: false, code: 409, error: '消息正在投递中，无法撤回' };
      }
      if (receipt?.state === 'confirmed') {
        return { ok: false, code: 409, error: '消息已投递，无法撤回' };
      }
      return { ok: false, code: 404, error: '消息不在排队中' };
    }

    const text = extractText(item);
    const withdrawn = this.store.receipts.withdraw(sessionId, messageId);
    if (!withdrawn) {
      return { ok: false, code: 409, error: '消息已开始投递，无法撤回' };
    }

    const empty = !this.hasPending(sessionId);
    if (empty) {
      this.removeSessionHold(sessionId, 'env');
      this.sessionErrors.delete(sessionId);
      this.onQueueEmpty?.(sessionId);
    }
    this.onQueueChange?.(sessionId);

    // 若撤回的是卡住队列的队首，唤醒后续未暂扣消息继续投递
    if (
      !empty &&
      !this.disposed &&
      !this.store.receipts.hasPending(sessionId) &&
      this.effectiveHoldReasons(sessionId).length === 0
    ) {
      this.schedulePump(sessionId);
    }

    return { ok: true, text };
  }

  /** 立即发送指定排队消息；存在未决投递或任何暂扣项时禁止越过。 */
  async sendNow(sessionId: string, messageId: string): Promise<Result> {
    if (!isNonEmptyString(sessionId) || !isNonEmptyString(messageId)) {
      return { ok: false, code: 400, error: '会话或消息编号无效' };
    }
    if (this.disposed) {
      return { ok: false, code: 409, error: '信箱已关闭，无法立即发送' };
    }
    if (this.store.receipts.hasPending(sessionId)) {
      return { ok: false, code: 409, error: '上一条消息投递结果未确认，暂时不能立即发送' };
    }
    const items = this.store.pending(sessionId, true);
    const target = items.find((entry) => entry.messageId === messageId);
    if (!target) {
      return { ok: false, code: 404, error: '消息不在排队中' };
    }
    if (this.effectiveHoldReasons(sessionId).length > 0 || items.some((entry) => readItemHoldReasons(entry).length > 0)) {
      return { ok: false, code: 409, error: '队列中有暂扣消息，暂时不能立即发送' };
    }

    const outcome = await this.deliverItem(sessionId, target, true);
    if (outcome === 'confirmed') {
      // sendNow 投递期间若有新消息受理，因当时存在 reserved 回执未触发 pump，确认后补安排一次
      if (
        !this.disposed &&
        !this.store.receipts.hasPending(sessionId) &&
        this.effectiveHoldReasons(sessionId).length === 0 &&
        this.store.pending(sessionId, true).length > 0
      ) {
        this.schedulePump(sessionId);
      }
      return { ok: true };
    }
    if (outcome === 'reservation_error') {
      return { ok: false, code: 500, error: this.sessionErrors.get(sessionId) ?? '投递预留未能确认落盘，消息未发送，请重试' };
    }
    if (outcome === 'skipped') return { ok: false, code: 409, error: '消息状态已变更，无法立即发送' };
    if (outcome === 'unknown') return { ok: false, code: 409, error: '投递结果未确认，请决定重试或放弃' };
    return { ok: false, code: 409, error: this.sessionErrors.get(sessionId) ?? '会话当前无法立即发送' };
  }

  /** 对会话施加一种暂扣原因，并将所有未投递项标记为暂扣（可与其它原因叠加）。 */
  async hold(sessionId: string, reason: HoldReason): Promise<void> {
    if (!isNonEmptyString(sessionId) || !HOLD_SET.has(reason)) return;
    this.addSessionHold(sessionId, reason);

    let changed = false;
    this.store.transaction(() => {
      for (const item of this.store.pending(sessionId, true)) {
        if (this.store.receipts.protectedId(sessionId, item.messageId)) continue;
        const reasons = normalizeReasons([...readItemHoldReasons(item), reason]);
        const next = withHoldReasons(item, reasons);
        if (!sameItem(item, next)) {
          if (this.store.updatePending(sessionId, item, next)) changed = true;
        }
      }
    });

    if (changed) this.onQueueChange?.(sessionId);
  }

  /** 解除一种暂扣原因；只有当全部暂扣原因都解除且无未决投递时，才按原顺序自动投递。 */
  async release(sessionId: string, reason: HoldReason): Promise<void> {
    if (!isNonEmptyString(sessionId) || !HOLD_SET.has(reason)) return;
    this.removeSessionHold(sessionId, reason);
    if (reason === 'env') this.sessionErrors.delete(sessionId);

    const remainingSessionHolds = this.sessionHolds.get(sessionId) ?? new Set<HoldReason>();
    let changed = false;

    this.store.transaction(() => {
      for (const item of this.store.pending(sessionId, true)) {
        if (this.store.receipts.protectedId(sessionId, item.messageId)) continue;
        const nextReasons = new Set<HoldReason>(readItemHoldReasons(item));
        nextReasons.delete(reason);
        for (const r of remainingSessionHolds) nextReasons.add(r);
        const next = withHoldReasons(item, nextReasons);
        if (!sameItem(item, next)) {
          if (this.store.updatePending(sessionId, item, next)) changed = true;
        }
      }
    });

    if (changed) this.onQueueChange?.(sessionId);

    // 落库后只安排异步投递，不等待耗时的引擎启动或投递完成
    if (!this.disposed && this.effectiveHoldReasons(sessionId).length === 0 && !this.store.receipts.hasPending(sessionId)) {
      this.schedulePump(sessionId);
    }
  }

  /**
   * 投递结果不明时由用户决定处置：
   * - confirm：确认已送达，结清回执并解除阻塞
   * - discard：放弃该条，结清回执并解除阻塞
   * - resend：换新编号原地保留原顺序（旧编号留墓碑继续去重），随后若无暂扣则自动投递
   */
  async resolve(
    sessionId: string,
    messageId: string,
    choice: 'resend' | 'discard' | 'confirm',
  ): Promise<Result> {
    if (!isNonEmptyString(sessionId) || !isNonEmptyString(messageId)) {
      return { ok: false, code: 400, error: '会话或消息编号无效' };
    }
    const blocked = this.store.receipts.blocked(sessionId);
    const hit = blocked.find((entry) => entry.item.messageId === messageId);
    if (!hit) {
      return { ok: false, code: 404, error: '找不到该未决投递记录' };
    }

    const resolved = this.store.receipts.resolve(sessionId, hit.attempt, choice);
    if (resolved === false) {
      return { ok: false, code: 409, error: '未决投递状态已变更，无法处理' };
    }

    this.onQueueChange?.(sessionId);

    // 落库后只安排异步投递，不等待投递完成
    if (!this.disposed && !this.store.receipts.hasPending(sessionId) && this.effectiveHoldReasons(sessionId).length === 0) {
      this.schedulePump(sessionId);
    }

    return { ok: true };
  }

  /** 启动时一次性导入旧 `<stateDir>/queues/*.json` 到 `inputs`，成功后改名为 `.imported`，坏文件原样保留。 */
  importLegacyQueues(queuesDir: string, options?: LegacyImportOptions): LegacyImportReport {
    const report: LegacyImportReport = {
      importedFiles: 0,
      importedMessages: 0,
      skippedDuplicates: 0,
      corruptFiles: [],
      failedFiles: [],
    };
    if (!fs.existsSync(queuesDir)) return report;

    let names: string[];
    try {
      names = fs.readdirSync(queuesDir).sort();
    } catch (e) {
      this.logger.warn(`[mailbox] 读取旧队列目录失败: ${queuesDir}`, e instanceof Error ? e.message : e);
      return report;
    }

    const renameFile = options?.renameFile ?? fs.renameSync;

    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      const sessionId = name.slice(0, -5);
      if (!isSafeId(sessionId)) {
        this.logger.warn(`[mailbox] 跳过非法旧队列文件名: ${name}`);
        report.corruptFiles.push(name);
        continue;
      }

      const filePath = path.join(queuesDir, name);
      let raw: unknown;
      try {
        raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      } catch (e) {
        this.logger.warn(`[mailbox] 旧队列文件损坏，原样保留: ${name}`, e instanceof Error ? e.message : e);
        report.corruptFiles.push(name);
        continue;
      }
      if (!Array.isArray(raw)) {
        this.logger.warn(`[mailbox] 旧队列文件格式非法（非数组），原样保留: ${name}`);
        report.corruptFiles.push(name);
        continue;
      }

      const seenInFile = new Set<string>();
      const validItems: EngineQueueItem[] = [];
      for (const entry of raw) {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
        const r = entry as Record<string, unknown>;
        if (!isNonEmptyString(r.id) || typeof r.text !== 'string') continue;
        if (seenInFile.has(r.id)) continue;
        seenInFile.add(r.id);
        if (r.state === 'started') continue;

        // 与旧 QueueStore 保持一致：非法或缺失 mode 按 next 处理
        const mode: QueueMode = r.mode === 'later' ? 'later' : 'next';
        // 旧 QueueStore 对缺失 createdAt 填 0 会显示 1970-01-01；改用当前时间，顺序由 SQLite rowid 严格保证
        const at = typeof r.createdAt === 'number' && Number.isFinite(r.createdAt) ? r.createdAt : this.now();
        const source = r.source === 'system' || r.source === 'peer' ? r.source : undefined;
        const meta: Record<string, unknown> = {};
        if (r.auto === true) meta.auto = true;

        const base: EngineQueueItem = {
          messageId: r.id,
          content: [{ type: 'text', text: r.text }],
          mode: mode === 'next' ? 'steer' : 'queue',
          at,
          ...(source ? { source } : {}),
          ...(Object.keys(meta).length > 0 ? { meta } : {}),
        };

        if (r.state === 'held') {
          const reason: HoldReason = r.heldReason === 'compact' ? 'compact' : 'restart';
          validItems.push(withHoldReasons(base, [reason]));
        } else {
          validItems.push(base);
        }
      }

      let importedForFile = 0;
      let skippedForFile = 0;
      try {
        this.store.transaction(() => {
          for (const item of validItems) {
            if (
              this.store.seen(sessionId, item.messageId) ||
              this.store.receipts.stateOf(sessionId, item.messageId) !== undefined
            ) {
              skippedForFile++;
              continue;
            }
            this.store.enqueue(sessionId, item);
            importedForFile++;
          }
        });
      } catch (e) {
        this.logger.warn(`[mailbox] 导入旧队列写库失败，跳过并保留原文件: ${name}`, e instanceof Error ? e.message : e);
        report.failedFiles.push(name);
        continue;
      }

      report.importedMessages += importedForFile;
      report.skippedDuplicates += skippedForFile;

      try {
        const targetPath = pickImportedTarget(filePath);
        renameFile(filePath, targetPath);
      } catch (e) {
        this.logger.warn(
          `[mailbox] 旧队列已入库但改名失败（下次启动靠去重补改名）: ${name}`,
          e instanceof Error ? e.message : e,
        );
        report.failedFiles.push(name);
        continue;
      }
      report.importedFiles++;
    }

    return report;
  }

  /** 等待该会话当前正在进行的后台投递循环结束（测试和关闭排空用）。 */
  async whenIdle(sessionId: string): Promise<void> {
    while (this.pumping.has(sessionId)) {
      await this.pumping.get(sessionId);
    }
  }

  /** 主动触发一次按顺序投递（如用户重试启动失败的会话）。 */
  async pump(sessionId: string): Promise<void> {
    if (this.disposed) return;
    const existing = this.pumping.get(sessionId);
    if (existing) {
      this.pumpAgain.add(sessionId);
      await existing;
      return;
    }

    const run = (async () => {
      try {
        do {
          this.pumpAgain.delete(sessionId);
          await this.pumpLoop(sessionId);
        } while (this.pumpAgain.has(sessionId) && !this.disposed);
      } finally {
        this.pumping.delete(sessionId);
      }
    })();
    this.pumping.set(sessionId, run);
    await run;
  }

  private schedulePump(sessionId: string): void {
    if (this.disposed) return;
    if (this.pumping.has(sessionId)) {
      this.pumpAgain.add(sessionId);
      return;
    }
    const run = (async () => {
      // 让 accept 先落库返回，再异步启动投递，避免投递回调拖慢受理返回
      await Promise.resolve();
      if (this.disposed) return;
      try {
        do {
          this.pumpAgain.delete(sessionId);
          await this.pumpLoop(sessionId);
        } while (this.pumpAgain.has(sessionId) && !this.disposed);
      } finally {
        this.pumping.delete(sessionId);
      }
    })();
    this.pumping.set(sessionId, run);
    void run.catch((e) => {
      this.logger.warn(`[mailbox] 投递循环异常 (${sessionId}):`, e instanceof Error ? e.message : e);
    });
  }

  private async pumpLoop(sessionId: string): Promise<void> {
    while (true) {
      if (this.disposed) return;
      if (this.store.receipts.hasPending(sessionId)) return;
      if (this.effectiveHoldReasons(sessionId).length > 0) return;

      const items = this.store.pending(sessionId, true);
      const head = items[0];
      if (!head) return;

      // 队首仍被暂扣时严禁越过投递后续消息
      if (readItemHoldReasons(head).length > 0) return;

      const outcome = await this.deliverItem(sessionId, head, false);
      if (outcome === 'confirmed') {
        continue;
      }
      if (outcome === 'skipped') {
        // 仅当队首确实发生变化（如并发撤回）才继续；否则停止本轮并通知上层，避免微任务死循环
        const nextHead = this.store.pending(sessionId, true)[0];
        if (nextHead && nextHead.messageId === head.messageId && sameItem(nextHead, head)) {
          const reason = '消息无法预留投递（可能因会话绑定已变更），已暂停投递';
          this.sessionErrors.set(sessionId, reason);
          this.onQueueChange?.(sessionId);
          this.onDeliveryDeferred?.(sessionId, head.messageId, reason);
          return;
        }
        continue;
      }
      // deferred / unknown / reservation_error 均暂停本轮循环
      return;
    }
  }

  private async deliverItem(
    sessionId: string,
    item: EngineQueueItem,
    urgent: boolean,
  ): Promise<'confirmed' | 'deferred' | 'unknown' | 'skipped' | 'reservation_error'> {
    if (this.disposed) return 'skipped';

    const attempt = randomUUID();
    const binding = bindingOf(this.store, sessionId);
    let claim: DeliveryClaim | false;
    try {
      claim = this.store.receipts.reserve(sessionId, attempt, [item], 'prompt', binding ? { binding } : {});
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      this.logger.warn(`[mailbox] 投递预留落盘失败 (${sessionId}/${item.messageId}):`, msg);
      this.sessionErrors.set(sessionId, msg);
      this.onQueueChange?.(sessionId);
      this.onDeliveryDeferred?.(sessionId, item.messageId, msg);
      return 'reservation_error';
    }
    if (!claim) return 'skipped';

    let outcome: DeliveryOutcome;
    try {
      outcome = await this.delivery.deliver(sessionId, item, claim, urgent ? { urgent: true } : undefined);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      outcome = { status: 'unknown', error: msg };
    }

    if (outcome.status === 'confirmed') {
      const ok = this.store.receipts.confirm(claim, (id) => this.store.acknowledge(sessionId, id));
      if (!ok) {
        this.logger.warn(`[mailbox] 确认投递回执失败 (${sessionId}/${item.messageId})`);
      }
      this.sessionErrors.delete(sessionId);
      this.onQueueChange?.(sessionId);
      return 'confirmed';
    }

    if (outcome.status === 'deferred') {
      this.store.receipts.release(claim);
      if (outcome.error) this.sessionErrors.set(sessionId, outcome.error);
      if (outcome.holdReason) {
        await this.hold(sessionId, outcome.holdReason);
      } else {
        this.onQueueChange?.(sessionId);
      }
      this.onDeliveryDeferred?.(sessionId, item.messageId, outcome.error);
      return 'deferred';
    }

    // status === 'unknown'：不得释放 reserved 回执，阻塞后续自动投递直到用户 resolve
    this.onQueueChange?.(sessionId);
    this.onDeliveryUnknown?.(sessionId, item.messageId, outcome.error);
    return 'unknown';
  }

  private addSessionHold(sessionId: string, reason: HoldReason): void {
    let set = this.sessionHolds.get(sessionId);
    if (!set) {
      set = new Set<HoldReason>();
      this.sessionHolds.set(sessionId, set);
    }
    set.add(reason);
  }

  private removeSessionHold(sessionId: string, reason: HoldReason): void {
    const set = this.sessionHolds.get(sessionId);
    if (!set) return;
    set.delete(reason);
    if (set.size === 0) this.sessionHolds.delete(sessionId);
  }
}
