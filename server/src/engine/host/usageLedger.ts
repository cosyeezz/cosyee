import type { UsageIndexEntry, UsageLedgerIndex } from './usageLedgerIndex.js';
import type {
  AccountRef, EngineEvent, EngineUsage, LedgerAccountKind, LedgerBackend, UsageAmount,
} from '@cosyee/shared';
import { cachePointToRequest } from '../../ledger/collect/common.js';
import { isLedgerBackend, resolveDelegateRequestId } from '../../ledger/collect/delegate.js';
import type { LedgerRequest, UnknownAmount } from '../../ledger/sink.js';
import type { RegistryOptions, RuntimeRegistry } from '../runtime/index.js';
import type { Session } from '../runtime/session.js';

export interface UsageSource {
  sessionId: string;
  epoch: string;
  seq: number;
  turnId?: string;
  requestId: string;
  scope: EngineUsage['scope'];
  toolUseId?: string;
}

/** 仅由宿主按请求提供。驱动事件的同名扩展属性一概不读。 */
export interface UsageMetadata {
  ledgerId?: string;
  allocated?: boolean;
  fast?: boolean;
  usGeo?: boolean;
  agent?: string;
  effort?: string;
  synthetic?: boolean;
}

export type UsageIssue = 'invalid-session' | 'unknown-backend' | 'invalid-usage' | 'missing-turn'
  | 'index-error' | 'unverified-key' | 'missing-account' | 'key-conflict' | 'expired-key' | 'metadata-error' | 'record-error';

/** 旧账本没有的内容。 */
export interface RecordExtras extends Pick<LedgerRequest, 'final' | 'usd'> {
  amounts?: UsageAmount[];
  /** 引擎没有报的量，都报了则不填 */
  unknown?: UnknownAmount[];
}

export interface UsageLedgerOptions {
  registry(): RuntimeRegistry;
  /** 每个本机账本独占一个索引句柄，dispose 一起关闭。 */
  index: Pick<UsageLedgerIndex, 'read' | 'active' | 'save' | 'requireProof' | 'close'>;
  /** 小型宿主可下调两个缓存的上限，至少要容纳一对请求号和旧主键。 */
  cacheLimit?: number;
  /** 只查已验证的本机账号元数据。未命中不能回退到活动账号或默认计费类型。 */
  accountKind(ref: Readonly<AccountRef>): LedgerAccountKind | null | undefined;
  metadata?(source: Readonly<UsageSource>): UsageMetadata | undefined;
  /** 返回 true 的会话由别处记账，这里整个忽略，同一请求不会记两次。 */
  skip?(session: { type: string; kind: 'chat' | 'automation' }): boolean;
  /** 核对已落盘和待写入项。fresh 还须有本次新发起的证据。empty 仅用于全新独占的 sink。 */
  isUnused: 'empty' | ((backend: LedgerBackend, id: string, source: Readonly<UsageSource>) => boolean | 'fresh' | undefined);
  record(request: LedgerRequest, source: UsageSource & RecordExtras): void | false;
  /** 索引与 record 写在同一个库时提供。record 失败会连同归属一起撤销，之后还能重报。 */
  atomic?<T>(run: () => T): T;
  onIssue(issue: UsageIssue, cursor: Pick<EngineEvent, 'sessionId' | 'epoch' | 'seq'>): void;
}

interface Start {
  sessionId: string;
  epoch: string;
  seq: number;
  turnId?: string;
  account: AccountRef;
  accountKind?: LedgerAccountKind;
  model: string;
  effort?: string;
}

interface Cursor {
  seq: number;
  closed: number;
  active?: Start;
  compact?: Start;
}

interface Owner {
  start: Start;
  requestId: string;
  id: string;
  at: number;
  scope: EngineUsage['scope'];
  toolUseId?: string;
  model?: string;
  effort?: string;
  agent?: string;
  fast: boolean;
  usGeo: boolean;
  recorded: boolean;
  retry?: boolean;
}

const automationLayer: Record<LedgerBackend, 'main' | 'delegate'> = {
  claude: 'main', codex: 'delegate', agy: 'delegate', pi: 'delegate',
  dsh: 'delegate', codebuddy: 'delegate', kirocli: 'delegate',
};

function validId(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 1024 && !!value.trim() && !value.includes('\0');
}

function validIdentity(u: EngineUsage) {
  return Number.isFinite(u.at) && u.at > 0
    && (u.scope === 'main' || u.scope === 'subagent' || u.scope === 'compaction')
    && (u.toolUseId === undefined || validId(u.toolUseId))
    && (u.model === undefined || validId(u.model));
}

function validUsage(u: EngineUsage) {
  return validIdentity(u) && (u.estimated === undefined || typeof u.estimated === 'boolean')
    && [u.input, u.output, u.cacheWrite, u.cacheRead, u.cacheWrite1h, u.reasoning]
      .every(n => n == null || (Number.isSafeInteger(n) && n >= 0))
    && (u.amounts === undefined || (Array.isArray(u.amounts) && u.amounts.length <= 64
      && u.amounts.every(a => a && validId(a.unit) && Number.isFinite(a.value) && a.value >= 0
        && (a.estimated === undefined || typeof a.estimated === 'boolean'))));
}

type Stored = Owner | { aliasOf: string } | null;

function validKind(kind: unknown): kind is LedgerAccountKind {
  return kind === 'subscription' || kind === 'api' || kind === 'kiro';
}

function extras(u: EngineUsage): RecordExtras {
  const unknown = ([['input', u.input], ['write', u.cacheWrite], ['read', u.cacheRead], ['output', u.output],
    ['reasoning', u.reasoning]] as const).flatMap(([name, value]) => value == null ? [name] : []);
  // 引擎自己标了估算的美元不能当实际花费。
  const usd = u.amounts?.find(a => a.unit === 'usd' && !a.estimated)?.value;
  return {
    amounts: u.amounts?.map(({ unit, value, estimated }) => estimated === undefined ? { unit, value } : { unit, value, estimated }),
    ...(u.final !== undefined && { final: u.final }), ...(usd !== undefined && { usd }), ...(unknown.length && { unknown }),
  };
}

/** 只接 RegistryOptions.onEvent。每个本机注册中心、账本各装配一次，不订阅重放流。 */
export function createUsageLedger(options: UsageLedgerOptions) {
  const limit = options.cacheLimit ?? 4096;
  const keyLimit = Number.isSafeInteger(limit) && limit >= 2 ? Math.min(limit, 4096) : 4096;
  const turnLimit = Math.min(keyLimit, 1024);
  let cursors = new WeakMap<Session, Cursor>();
  const turns = new Map<string, Start>();
  const requests = new Map<string, UsageIndexEntry & { value: Stored }>();
  const pending = new Set<string>();
  let failed = false;
  let disposed = false;

  function issue(event: EngineEvent, code: UsageIssue) {
    const { sessionId, epoch, seq } = event;
    try { options.onIssue(code, { sessionId, epoch, seq }); } catch { /* 诊断不能影响交付 */ }
  }

  function resolveKind(start: Start) {
    try {
      const kind = options.accountKind({ ...start.account });
      if (validKind(kind)) start.accountKind = kind;
    } catch { /* 只允许按同一开轮快照重试 */ }
  }

  function capture(session: Session, event: EngineEvent): Start {
    const { account: { machine, type, accountId }, model, effort } = session.record;
    const start: Start = {
      sessionId: event.sessionId, epoch: event.epoch, seq: event.seq, turnId: event.turnId,
      account: { machine, type, accountId }, model, effort,
    };
    resolveKind(start);
    if (!start.accountKind) issue(event, 'missing-account');
    return start;
  }

  function lookup(backend: LedgerBackend, id: string) {
    const key = backend + ':' + id;
    const cached = requests.get(key);
    if (cached && options.index.active(cached)) return cached;
    requests.delete(key);
    const row = options.index.read(backend, id);
    if (!row) return;
    const value: Stored = JSON.parse(row.data);
    if (value !== null && !('aliasOf' in value)) {
      const start = value.start;
      if (!validId(start.sessionId) || !validId(start.epoch) || !validId(start.account.accountId)
          || start.account.type !== backend || start.account.machine !== options.registry().machine
          || !Number.isSafeInteger(start.seq) || start.seq < 1 || (start.turnId !== undefined && !validId(start.turnId))
          || !validId(value.requestId) || !Number.isFinite(value.at) || value.at <= 0
          || typeof value.fast !== 'boolean' || typeof value.usGeo !== 'boolean' || typeof value.recorded !== 'boolean'
          || (start.accountKind !== undefined && !validKind(start.accountKind))) throw new Error('归属索引身份无效');
      if (value.id !== id) {
        const target = validId(value.id) && options.index.read(backend, value.id);
        if (!target || target.expires !== row.expires || target.data !== JSON.stringify({ aliasOf: id })) {
          throw new Error('归属索引别名不匹配');
        }
      }
    }
    return remember(key, row, value);
  }

  function remember(key: string, row: UsageIndexEntry, value: Stored) {
    const entry = { ...row, value };
    requests.set(key, entry);
    if (requests.size > keyLimit) requests.delete(requests.keys().next().value!);
    return entry;
  }

  function usage(event: Extract<EngineEvent, { kind: 'usage' }>, cursor: Cursor,
      backend: LedgerBackend, automation: boolean) {
    const u = event.data;
    if (!validId(u.requestId)) return issue(event, 'invalid-usage');
    if (u.model === '<synthetic>') return;
    const layer = automation ? automationLayer[backend] : 'main';
    const pointId = layer === 'delegate' ? resolveDelegateRequestId(backend, u.requestId, event.sessionId) : u.requestId;
    const key = backend + ':' + pointId;
    // 重入保护与可淘汰的热缓存分开，持有到同步投递完成为止。
    if (pending.has(key)) return issue(event, 'expired-key');
    pending.add(key);
    let reserved: string | undefined;
    try {
      const entry = lookup(backend, pointId);
      const prior = entry?.value;
      if (prior && 'aliasOf' in prior) return issue(event, 'key-conflict');
      if (prior === null) return issue(event, 'expired-key');

      function save(value: Stored, alias?: string, fresh?: boolean) {
        if (disposed || failed) return false;
        const data = JSON.stringify(value);
        if (entry && entry.data === data && !alias && options.index.active(entry)) return true;
        const saved = options.index.save(backend, pointId, data, entry, alias, fresh);
        if (saved === 'conflict' || saved === 'unverified') {
          requests.delete(key);
          issue(event, saved === 'conflict' ? 'key-conflict' : 'unverified-key');
          return false;
        }
        remember(key, saved, value);
        if (alias) {
          const link = { aliasOf: pointId };
          remember(backend + ':' + alias, { data: JSON.stringify(link), expires: saved.expires }, link);
        }
        return true;
      }

      // 无显式轮号的修正可能已挂到新轮。独立压缩不能借末轮的信封。
      const standalone = u.scope === 'compaction' && !u.turnId && !cursor.active;
      const active = event.turnId === cursor.active?.turnId ? cursor.active : undefined;
      const start = prior?.start ?? (standalone ? cursor.compact
        : active ?? (event.turnId ? turns.get(event.epoch + ':' + event.turnId) : undefined));
      const verified = start && start.sessionId === event.sessionId && start.account.type === backend
        && (prior || u.turnId || start.seq > cursor.closed);
      const child = u.scope === 'subagent';
      // 只有可信快照和具体轮号都在时才保留可修复首点。坏 token 不进入索引。
      const first = (binding: Start, id: string, meta?: UsageMetadata): Owner => ({
        start: binding, requestId: u.requestId, id, at: u.at, scope: u.scope, toolUseId: u.toolUseId,
        model: u.model ?? (child ? undefined : binding.model),
        effort: meta?.effort ?? (child ? undefined : binding.effort), agent: meta?.agent,
        fast: meta?.fast === true, usGeo: meta?.usGeo === true, recorded: false,
      });
      if (!validUsage(u) || (u.turnId !== undefined && u.turnId !== event.turnId)) {
        if (!prior) save(verified && start?.turnId && u.turnId === start.turnId && validIdentity(u)
          ? { ...first(start, pointId), retry: true } : null);
        return issue(event, 'invalid-usage');
      }
      if (prior && (prior.start.sessionId !== event.sessionId || prior.start.epoch !== event.epoch
          || prior.requestId !== u.requestId || prior.scope !== u.scope
          || (u.toolUseId !== undefined && u.toolUseId !== prior.toolUseId)
          || (u.turnId !== undefined && u.turnId !== prior.start.turnId))) return issue(event, 'key-conflict');
      if (!verified || !start) {
        if (!prior) save(null);
        return issue(event, 'missing-turn');
      }
      if (prior?.retry && !u.turnId) return issue(event, 'expired-key');

      const source: UsageSource = {
        sessionId: start.sessionId, epoch: start.epoch, seq: event.seq, turnId: start.turnId,
        requestId: u.requestId, scope: u.scope, toolUseId: prior?.toolUseId ?? u.toolUseId,
      };
      let meta: UsageMetadata | undefined;
      try {
        meta = options.metadata?.({ ...source });
      } catch {
        if (!prior) save(start.turnId ? { ...first(start, pointId), retry: true } : null);
        return issue(event, 'metadata-error');
      }
      if (disposed || failed) return;
      if (meta?.synthetic) {
        if (!prior || prior.retry) save(null);
        return;
      }
      const fixed = prior && (!prior.retry || prior.id !== pointId);
      if (meta?.ledgerId !== undefined && (!validId(meta.ledgerId) || (fixed && meta.ledgerId !== prior.id))) {
        if (!prior || prior.retry) save(null);
        return issue(event, 'key-conflict');
      }
      const id = meta?.ledgerId ?? prior?.id ?? pointId;
      const owner = prior ? { ...prior, id, retry: undefined } : first(start, id, meta);
      owner.fast ||= meta?.fast === true;
      owner.usGeo ||= meta?.usGeo === true;
      owner.agent ??= meta?.agent;
      owner.effort ??= meta?.effort;
      owner.model ??= u.model;

      let alias: string | undefined;
      let fresh: boolean | undefined;
      if (!prior || prior.retry) {
        if (id !== pointId && !fixed) {
          const target = backend + ':' + id;
          if (pending.has(target) || lookup(backend, id)) {
            save(null);
            return issue(event, 'key-conflict');
          }
          pending.add(target);
          reserved = target;
          alias = id;
        }
        const check = options.isUnused;
        let raw: boolean | 'fresh' | undefined;
        let mapped: boolean | 'fresh' | undefined;
        try {
          raw = check === 'empty' ? true : check(backend, pointId, { ...source });
          mapped = raw === false || id === pointId || check === 'empty' ? raw : check(backend, id, { ...source });
        } catch { raw = undefined; }
        if (raw === undefined || mapped === undefined) {
          if (!prior || alias) save(start.turnId ? { ...owner, retry: true } : null, alias);
          return issue(event, 'metadata-error');
        }
        if ((raw !== true && raw !== 'fresh') || (mapped !== true && mapped !== 'fresh')) {
          save(null);
          return issue(event, 'key-conflict');
        }
        fresh = raw === 'fresh' && mapped === 'fresh';
      }
      if (disposed || failed) return;
      if (!start.accountKind && start.seq > cursor.closed) resolveKind(start);
      if (!start.accountKind) {
        if (save(owner, alias, fresh)) issue(event, 'missing-account');
        return;
      }
      const input = u.input ?? 0;
      const create = u.cacheWrite ?? 0;
      const read = u.cacheRead ?? 0;
      const total = input + create + read;
      const credits = u.amounts?.find(a => a.unit === 'credit')?.value;
      if (!total && !u.output && !u.reasoning && !u.amounts?.length) {
        // 全部未知不能把先前的估算冲成零。明确归零的结算仍需按旧主键 upsert。
        if (!owner.recorded || [u.input, u.output, u.cacheWrite, u.cacheRead, u.reasoning].every(n => n == null)) {
          save(owner, alias, fresh);
          return;
        }
      }
      const request = cachePointToRequest({
        // Pi 的模型名带供应商前缀，价格表里没有。
        id: owner.id, turn: 0, model: backend === 'pi' ? owner.model?.replace(/^[^/]+\//, '') : owner.model, input, create, read, rate: total ? read * 100 / total : 0,
        output: u.output ?? undefined, create1h: u.cacheWrite1h ?? undefined, credits,
        estimated: u.estimated || undefined, allocated: (u.estimated && meta?.allocated === true) || undefined,
        fast: owner.fast || undefined, usGeo: owner.usGeo || undefined,
      }, {
        backend, id: owner.id, at: owner.at, account: start.account.accountId, accountKind: start.accountKind,
        session: start.sessionId, layer: owner.scope === 'subagent' ? 'native' : layer,
        agent: owner.agent ?? null, toolUseId: owner.toolUseId ?? null, effort: owner.effort ?? null,
        reasoning: u.reasoning ?? undefined,
      });
      owner.recorded = true;
      const deliver = () => {
        if (!save(owner, alias, fresh) || disposed) return true;
        try { return options.record(request, { ...source, ...extras(u) }) !== false; }
        catch { return false; }
      };
      if (!options.atomic) {
        if (!deliver()) issue(event, 'record-error');
        return;
      }
      const refused = new Error();
      try { options.atomic(() => { if (!deliver()) throw refused; }); }
      catch (error) {
        requests.delete(key);
        if (alias) requests.delete(backend + ':' + alias);
        if (error !== refused) throw error;
        issue(event, 'record-error');
      }
    } finally {
      pending.delete(key);
      if (reserved) pending.delete(reserved);
    }
  }

  const onEvent: NonNullable<RegistryOptions['onEvent']> = (sessionId, event) => {
    if (disposed || (event.kind !== 'turn.start' && event.kind !== 'turn.end' && event.kind !== 'usage'
        && event.kind !== 'compaction' && event.kind !== 'closed')) return;
    try {
      const registry = options.registry();
      const session = registry.peekLocal(sessionId);
      if (!session || session.registry !== registry || sessionId !== event.sessionId || event.v !== 1
          || session.stream.epoch !== event.epoch || !Number.isSafeInteger(event.seq)
          || event.seq < 1 || event.seq > session.stream.seq) return issue(event, 'invalid-session');
      const { kind, ephemeral, account } = session.record;
      if (ephemeral || (kind !== 'chat' && kind !== 'automation') || options.skip?.({ type: account.type, kind })) return;
      let cursor = cursors.get(session);
      if (!cursor) cursors.set(session, cursor = { seq: 0, closed: 0 });
      if (event.seq <= cursor.seq) return;
      cursor.seq = event.seq;
      if (event.kind === 'turn.end') {
        cursor.active = undefined;
        return;
      }
      if (event.kind === 'closed') {
        cursor.closed = event.seq;
        cursor.active = undefined;
        cursor.compact = undefined;
        return;
      }
      if (session.record.sessionId !== sessionId || account.machine !== registry.machine
          || account.type !== session.engine.type || !validId(account.accountId)
          || !session.owns(account)) return issue(event, 'invalid-session');
      if (!isLedgerBackend(account.type)) return issue(event, 'unknown-backend');

      if (event.kind === 'turn.start') {
        if (!validId(event.turnId) || event.data.turnId !== event.turnId
            || !session.store.hasTurn(sessionId, event.turnId)) return issue(event, 'missing-turn');
        cursor.compact = undefined;
        const key = event.epoch + ':' + event.turnId;
        // 历史缓存按全局上限淘汰。长回合未结束时另由当前句柄保留一份引用。
        cursor.active = turns.get(key) ?? capture(session, event);
        if (!disposed) turns.set(key, cursor.active);
        if (turns.size > turnLimit) turns.delete(turns.keys().next().value!);
      } else if (event.kind === 'compaction') {
        if (event.data.phase !== 'running') cursor.compact = undefined;
        else if (!event.turnId) cursor.compact ??= capture(session, event);
      } else {
        if (failed) return issue(event, 'index-error');
        try { usage(event, cursor, account.type, kind === 'automation'); }
        catch {
          // 索引与 record 同库同事务时，失败必已整体撤销，后面的请求照常处理。
          if (options.atomic) {
            requests.clear();
            return issue(event, 'index-error');
          }
          // 无法证明先前的占用是否成功，须由宿主核验并重建消费者。
          failed = true;
          try { options.index.requireProof(); } catch { /* 故障库不可写时，由宿主恢复后补设 */ }
          issue(event, 'index-error');
        }
      }
    } catch { issue(event, 'invalid-session'); }
  };

  return {
    onEvent,
    sizes: () => ({ turns: turns.size, keys: requests.size }),
    dispose() {
      disposed = true;
      turns.clear();
      cursors = new WeakMap();
      requests.clear();
      pending.clear();
      options.index.close();
    },
  };
}
