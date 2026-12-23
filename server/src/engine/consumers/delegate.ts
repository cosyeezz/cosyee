import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type {
  AccountRef, EngineAccountInfo, EngineError, EngineMessage, EngineSessionInfo, OpenSession, ResourcePolicy,
} from '@cosyee/shared';
import {
  accountLimiterKey, delegateLimiter, remoteLimiterKey, type AcquiredSlot, type WorkspaceLimiter,
} from '../../delegate/limiter.js';
import { EngineFault, fault, type EngineRegistry } from '../contract.js';
import {
  appendReadOnlyNote, configure, openSession, READ_ONLY_PROMPT, restoreReadOnlyOnFailure,
  restrictedResources, resumeSession, WRITABLE_RELEASE_PROMPT, type Binding, type ReadOnlySendState,
} from './session.js';
import { runTurn, type StopEvidence, type TurnOptions, type TurnResult } from './turn.js';

export interface DelegateRoute {
  type: string;
  machine?: string;
  group?: string;
  model?: string;
  effort?: string;
  pinAccount?: string;
  defaultAccountId?: string;
}

export interface DelegateRun extends TurnOptions {
  /** 代理自己的路线链在前；默认链作为后置路线，额度耗尽的账号不参与自动选号。 */
  routes?: readonly DelegateRoute[];
  defaults?: readonly DelegateRoute[];
  cwd: string;
  message: EngineMessage;
  parent?: OpenSession['parent'];
  title?: string;
  systemPrompt?: string;
  tools?: string[];
  disallowedTools?: string[];
  resources?: ResourcePolicy;
  readOnly?: boolean;
  agentReadOnly?: boolean;
  /** 用户显式指定，整个任务禁止换号。续接绑定即使未指定也不能换。 */
  accountId?: string;
  sessionId?: string;
  onSession?: (info: EngineSessionInfo) => void;
  onQueued?: (accounts: AccountRef[]) => void;
  onRetry?: (account: AccountRef, error: EngineError, waitMs: number) => void;
}

export interface DelegateOptions {
  limiter?: WorkspaceLimiter;
  maxRuns?: (account: AccountRef) => number | undefined;
  maxQueueMs?: number;
  /** 只读业务缓存，不能在每次排队时逐账号联网查模型和额度。 */
  supportsModel?: (account: AccountRef, model: string) => boolean;
  exhausted?: (account: AccountRef, model?: string) => boolean;
  noteQuota?: (account: AccountRef, model: string, error?: EngineError) => void;
}

export type DelegateResult = TurnResult & { info: EngineSessionInfo };
const retryDelays = [5_000, 20_000, 60_000];
const maxRateWait = 120_000;

interface Choice {
  route: DelegateRoute;
  accounts: AccountRef[];
  exhausted: boolean;
}

export class DelegateService {
  private readonly slots: WorkspaceLimiter;
  private readonly limits = new Map<string, number>();

  constructor(private readonly registry: EngineRegistry, private readonly options: DelegateOptions = {}) {
    this.slots = options.limiter ?? delegateLimiter;
  }

  private key(a: AccountRef) {
    return a.machine === this.registry.machine ? accountLimiterKey(a.type, a.accountId) : remoteLimiterKey(a.machine);
  }

  updateLimit(a: AccountRef) {
    this.slots.updateLimit(this.key(a), this.options.maxRuns?.(a));
  }

  private quotaKey(a: AccountRef, model?: string) {
    return JSON.stringify([a.machine, a.type, a.accountId, model]);
  }

  private exhausted(a: AccountRef, model?: string) {
    const now = Date.now();
    const active = (m: string | undefined) => (this.limits.get(this.quotaKey(a, m)) ?? 0) > now;
    return active(model) || (model !== undefined && active(undefined)) || !!this.options.exhausted?.(a, model);
  }

  private note(account: AccountRef, model: string, error?: EngineError) {
    const key = this.quotaKey(account, model);
    this.limits.delete(key);
    if (error) {
      if (this.limits.size >= 1024) this.limits.delete(this.limits.keys().next().value!);
      this.limits.set(key, error.retryAt ?? Date.now() + 300_000);
      // 账号级（未指定模型）键作为兜底记录，覆盖其他模型与默认路线的查询。
      if (model !== undefined) {
        if (this.limits.size >= 1024) this.limits.delete(this.limits.keys().next().value!);
        this.limits.set(this.quotaKey(account, undefined), error.retryAt ?? Date.now() + 300_000);
      }
    }
    this.options.noteQuota?.(account, model, error);
  }

  /** 引擎默认、组默认、pin 的优先级由上层决定。未知登录状态由 open 最终验证。 */
  async candidates(route: DelegateRoute, requested?: string): Promise<Choice> {
    const engine = await this.registry.get(route.type, route.machine);
    const descriptor = await engine.describe();
    if (!descriptor.available) throw fault('ENGINE_UNAVAILABLE', descriptor.reason ?? '引擎不可用');
    const seen = new Set<string>();
    const ready: EngineAccountInfo[] = [];
    const limited: EngineAccountInfo[] = [];
    let hadDisabled = false;
    let hadModel = false;
    for (const a of await engine.accounts()) {
      const id = a.ref.accountId;
      if (!id || seen.has(id) || (requested !== undefined && requested !== id)
        || (route.group !== undefined && route.group !== a.group)) continue;
      seen.add(id);
      if (a.state === 'disabled' || a.state === 'auth-required') {
        hadDisabled = true;
        continue;
      }
      if (route.model && this.options.supportsModel?.(a.ref, route.model) === false) {
        hadModel = true;
        continue;
      }
      (this.exhausted(a.ref, route.model) ? limited : ready).push(a);
    }
    if (!ready.length && !limited.length) {
      if (hadModel) throw fault('MODEL_UNAVAILABLE', '委派账号不支持指定模型');
      if (hadDisabled) throw fault('ACCOUNT_UNAVAILABLE', '委派账号不可用');
      throw fault('ACCOUNT_NOT_FOUND', '没有匹配的委派账号');
    }
    if (requested !== undefined && limited.length) throw fault('QUOTA_EXCEEDED', '指定账号的额度已用完');
    const rank = (a: EngineAccountInfo) => a.ref.accountId === route.defaultAccountId ? 0 : a.isDefault ? 1 : 2;
    const order = (a: EngineAccountInfo, b: EngineAccountInfo) => rank(a) - rank(b);
    const accounts = [...ready.sort(order), ...limited.sort(order)].map((a) => a.ref);
    const pin = accounts.findIndex((a) => a.accountId === route.pinAccount);
    if (route.pinAccount && requested === undefined) {
      if (pin < 0) throw fault('ACCOUNT_UNAVAILABLE', '固定的委派账号不可用');
      if (limited.some((a) => a.ref.accountId === route.pinAccount)) {
        throw fault('QUOTA_EXCEEDED', '固定的委派账号额度已用完');
      }
      accounts.unshift(...accounts.splice(pin, 1));
    }
    return { route, accounts, exhausted: ready.length === 0 };
  }

  private async acquire(accounts: AccountRef[], run: DelegateRun) {
    const byKey = new Map<string, AccountRef>();
    for (const a of accounts) if (!byKey.has(this.key(a))) byKey.set(this.key(a), a);
    const keys = [...byKey.keys()];
    const limit = (key: string) => this.options.maxRuns?.(byKey.get(key)!);
    run.signal?.throwIfAborted();
    let slot = this.slots.tryAcquireAny(keys, limit);
    if (!slot) {
      run.onQueued?.(accounts);
      const timeout = AbortSignal.timeout(this.options.maxQueueMs ?? 7_200_000);
      const signal = run.signal ? AbortSignal.any([timeout, run.signal]) : timeout;
      slot = await this.slots.acquireAny(keys, signal, limit);
      if (!slot) {
        run.signal?.throwIfAborted();
        throw fault('TIMEOUT', '等待委派账号名额超时');
      }
    }
    return { slot, account: byKey.get(slot.key)! };
  }

  async run(input: DelegateRun): Promise<DelegateResult> {
    // 派出时冻结路线，等名额期间用户修改设置只影响新任务。
    const run = { ...input };
    const own = input.routes?.map((r) => ({ ...r })) ?? [];
    const defaults = input.defaults?.map((r) => ({ ...r })) ?? [];
    const routes = [...own, ...defaults];
    run.signal?.throwIfAborted();
    if (run.sessionId) {
      const route = routes[0];
      const existing = await resumeSession(this.registry, run.sessionId, {
        type: route?.type, machine: route?.machine, accountId: run.accountId,
      }, 'delegate');
      if (existing.info.cwd !== run.cwd) throw fault('CONFLICT', '委派续接目录不一致');
      const account = existing.info.account;
      if (this.exhausted(account, existing.info.model)) throw fault('QUOTA_EXCEEDED', '原账号的额度已用完');
      return this.execute(run, { route: route ?? account, accounts: [account], exhausted: false }, existing);
    }

    let last = fault('ENGINE_UNAVAILABLE', '没有可用的委派路线');
    for (const route of routes) {
      run.signal?.throwIfAborted();
      let choice: Choice;
      try {
        choice = await this.candidates(route, run.accountId);
      } catch (error) {
        const pinnedQuota = route.pinAccount !== undefined
          && error instanceof EngineFault && error.code === 'QUOTA_EXCEEDED';
        if (run.accountId !== undefined || pinnedQuota
          || !(error instanceof EngineFault) || !routeFailure(error)) throw error;
        last = error;
        continue;
      }
      if (choice.exhausted) {
        last = fault('QUOTA_EXCEEDED', '委派账号额度已用完');
        continue;
      }
      try {
        return await this.execute(run, choice);
      } catch (error) {
        // 仅允许尚未建立会话的启动失败跨路线。已交付的任务不能在另一引擎重做。
        if (run.accountId !== undefined || !(error instanceof StartFailure)) throw error;
        last = error;
      }
    }
    throw last;
  }

  private async execute(run: DelegateRun, choice: Choice, existing?: Binding): Promise<DelegateResult> {
    const { accounts, route } = choice;
    const locked = !!existing || run.accountId !== undefined;
    const model = existing?.info.model ?? route.model;
    if (route.pinAccount && !locked
      && accounts.some((a) => a.accountId === route.pinAccount && this.exhausted(a, model))) {
      throw fault('QUOTA_EXCEEDED', '固定的委派账号额度已用完');
    }
    // 额度耗尽账号在 retryAt 前不能参与自动选号；仅就绪账号可用，槽位满时只等就绪账号。
    const ready = locked ? accounts : accounts.filter((a) => !this.exhausted(a, model));
    if (!ready.length) throw fault('QUOTA_EXCEEDED', '委派账号额度已用完');
    const pin = route.pinAccount && !locked ? ready.filter((a) => a.accountId === route.pinAccount) : [];
    const held = await this.acquire(pin.length ? pin : ready, run);
    let { account } = held;
    const nextReadOnly = !!(run.readOnly || run.agentReadOnly);
    const wasReadOnly = existing?.info.resources?.readOnly === true;
    const prevReadOnly = existing ? existing.info.resources?.readOnly : undefined;
    const resources = restrictedResources(run.resources, nextReadOnly, run.tools, run.disallowedTools, !!existing);
    const attempted = new Set<string>();
    let binding = existing;
    const note = run.readOnly && !run.agentReadOnly
      ? READ_ONLY_PROMPT
      : wasReadOnly && !nextReadOnly
        ? WRITABLE_RELEASE_PROMPT
        : '';
    let message: EngineMessage = note
      ? {
          ...run.message,
          content: appendNoteToContent(run.message.content, note),
        }
      : run.message;
    let retries = 0;
    let readOnlyChanged = false;
    let turnStarted = false;
    let sendState: ReadOnlySendState = 'not-sent';
    let stopEvidence: StopEvidence | undefined;
    try {
      if (this.exhausted(account, model)) throw fault('QUOTA_EXCEEDED', '指定账号的额度已用完');
      if (existing) {
        const patch = {
          ...(resources ? { resources } : {}),
          ...(run.systemPrompt !== undefined ? { systemPrompt: run.systemPrompt } : {}),
        };
        // 先记下再配置，配置写入标记后报错也能还原。
        readOnlyChanged = (prevReadOnly === true) !== nextReadOnly;
        if (Object.keys(patch).length) {
          await configure(existing.session, patch);
          existing.info = await existing.session.info();
        }
      }
      for (;;) {
        run.signal?.throwIfAborted();
        attempted.add(account.accountId);
        if (!binding) {
          try {
            binding = await openSession(this.registry, {
              ...account, cwd: run.cwd, title: run.title, parent: run.parent, systemPrompt: run.systemPrompt,
              resources, model: route.model, effort: route.effort,
            }, 'delegate');
            readOnlyChanged = nextReadOnly;
          } catch (error) {
            if (!(error instanceof EngineFault) || !routeFailure(error) || locked) throw error;
            const next = await this.transfer(held.slot, accounts, attempted, model, run);
            // 本路线已没有未尝试且当前就绪的账号：交给上层尝试下一条路线（defaults/后续路线）。
            if (!next) throw new StartFailure(error.error);
            account = next;
            continue;
          }
        }
        run.onSession?.(binding.info);
        const result = await runTurn(binding, message, {
          ...run,
          onSendState: (state) => { sendState = state; },
          onStopEvidence: (evidence) => {
            stopEvidence = evidence;
            run.onStopEvidence?.(evidence);
          },
          onEvent: (event) => {
            if (event.kind === 'turn.start') turnStarted = true;
            run.onEvent?.(event);
          },
        });
        const error = result.error;
        const turnModel = binding.info.model;
        const done = { ...result, info: binding.info };
        if (result.outcome === 'ok') this.note(account, turnModel);
        if (!error || result.outcome !== 'error') return done;
        const rate = error.code === 'RATE_LIMITED';
        const remaining = (error.retryAt ?? 0) - Date.now();
        const quota = error.code === 'QUOTA_EXCEEDED' || (rate && remaining > maxRateWait);
        if (quota) this.note(account, turnModel, error);
        // 不确定是否送达时，不能用新消息 id 重做。
        if (['TRANSPORT_LOST', 'EGRESS_BLOCKED', 'CANCELLED'].includes(error.code)) return done;
        const transient = !quota && (rate || error.retryable);
        if (transient && retries < retryDelays.length) {
          const wait = rate && remaining > 0 ? remaining : retryDelays[retries];
          retries++;
          run.onRetry?.(account, error, wait);
          await delay(wait, undefined, { signal: run.signal });
        } else {
          if (locked || !(quota || transient || error.code === 'AUTH_REQUIRED')) return done;
          const next = await this.transfer(held.slot, accounts, attempted, turnModel, run);
          if (!next) {
            // 已执行过回合：无可用换号账号时不再抛错，保留最后执行账号的原始错误返回。
            return done;
          }
          run.signal?.throwIfAborted();
          await configure(binding.session, { account: next });
          account = next;
          retries = 0;
        }
        binding.info = await binding.session.info();
        const reason = quota ? '额度用尽' : '账号或服务异常';
        message = {
          messageId: randomUUID(), source: 'system', mode: 'queue', meta: { retryOf: run.message.messageId },
          content: [{ type: 'text', text: '上次执行因' + reason + '中断，请先检查当前进度，再从中断处继续完成原任务。' }],
        };
      }
    } catch (error) {
      await restoreReadOnlyOnFailure({
        session: binding?.session, prevReadOnly, nextReadOnly, readOnlyChanged, turnStarted,
        messageId: message.messageId, sendState, stopEvidence, aborted: !!run.signal?.aborted, error,
      });
      throw error;
    } finally {
      held.slot.release();
    }
  }

  private async transfer(
    held: AcquiredSlot,
    accounts: readonly AccountRef[],
    attempted: ReadonlySet<string>,
    model: string | undefined,
    run: DelegateRun,
  ): Promise<AccountRef | undefined> {
    // 先归还旧槽再申请新槽，换号不持有旧槽等待，避免两个运行互相占槽等待。
    held.release();
    for (;;) {
      run.signal?.throwIfAborted();
      const next = accounts.find((a) => !attempted.has(a.accountId) && !this.exhausted(a, model));
      if (!next) return undefined;
      const key = this.key(next);
      const limit = this.options.maxRuns?.(next);
      let release = this.slots.tryAcquire(key, limit);
      if (!release) {
        const timeout = AbortSignal.timeout(this.options.maxQueueMs ?? 7_200_000);
        const signal = run.signal ? AbortSignal.any([timeout, run.signal]) : timeout;
        const waited = await this.slots.acquire(key, signal, limit);
        if (!waited) {
          run.signal?.throwIfAborted();
          throw fault('TIMEOUT', '等待委派账号名额超时');
        }
        release = waited;
      }
      // 等槽位期间目标可能变为 limited，拿到槽位后必须按当前状态复查。
      if (this.exhausted(next, model)) {
        release();
        continue;
      }
      held.key = key;
      held.release = release;
      return next;
    }
  }
}

function appendNoteToContent(content: EngineMessage['content'], note: string): EngineMessage['content'] {
  const fullText = content.filter((c) => c.type === 'text').map((c) => c.text).join('\n');
  if (fullText.includes(note)) return content;
  const copy = [...content];
  for (let i = copy.length - 1; i >= 0; i--) {
    const part = copy[i];
    if (part.type === 'text') {
      copy[i] = { ...part, text: appendReadOnlyNote(part.text, note) };
      return copy;
    }
  }
  copy.push({ type: 'text', text: note });
  return copy;
}

class StartFailure extends EngineFault {}

function routeFailure(e: EngineFault) {
  return ['ENGINE_UNAVAILABLE', 'ACCOUNT_NOT_FOUND', 'ACCOUNT_UNAVAILABLE', 'AUTH_REQUIRED',
    'MODEL_UNAVAILABLE', 'QUOTA_EXCEEDED'].includes(e.code);
}
