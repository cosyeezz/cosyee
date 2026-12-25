import { isDeepStrictEqual } from 'node:util';
import type { AccountRef, ConfigureSession } from '@cosyee/shared';
import { EngineFault, fault, type DriverSession, type NativeSessionRef } from '../contract.js';
import { asFault, supported } from './common.js';
import { migrateWithGate } from './gate.js';
import { accountReady } from './ready.js';
import type { Session } from './session.js';
import type { RecordData } from './store.js';

export interface QuotaMigration {
  mode: 'out' | 'back' | 'cold';
  /** 入队前固定本次出发端。反迁时取临时号的当前记录，不能传切出前的原始配置。 */
  expected: {
    epoch: string;
    record: RecordData;
    live?: DriverSession;
    /** 原文精确匹配。null 专指宿主已经核实来源、没有原文的旧库冷恢复。 */
    journal: string | null;
  };
  to: AccountRef;
  patch?: Pick<ConfigureSession, 'model' | 'effort'>;
  signal: AbortSignal;
  /** 同步核对本次占用、代次、完整 stop 及原件授权的方向和账号。 */
  owns(): boolean;
}

const failures = {
  check: '额度迁移的会话或绑定已变更',
  stop: '原会话进程未确认退出',
  gate: '迁移期间账号正在切换',
  accounts: '额度迁移账号不存在或不可用',
  migrate: '原生会话迁移未确认完成',
  save: '额度迁移绑定未确认保存',
  notify: '额度迁移已提交，需核实会话状态',
};

/** 只交给持有本次操作的宿主隔离。文件复制不能由 SQLite 回滚，禁止把原生引用放进协议错误。 */
export class QuotaMigrationError extends EngineFault {
  readonly quarantine = true;
  readonly #native?: NativeSessionRef;
  constructor(readonly stage: keyof typeof failures, code: string, native?: NativeSessionRef) {
    super({ code, message: code === 'CANCELLED' ? '额度迁移已取消' : failures[stage], retryable: false });
    this.#native = native;
  }

  get migrated() { return structuredClone(this.#native); }
  get committed() { return this.stage === 'notify'; }
}

function text(value: unknown): value is string {
  return typeof value === 'string' && !!value.trim();
}

function local(s: Session, ref: AccountRef) {
  return text(ref?.machine) && ref.machine === s.machine && text(ref.type) && ref.type === s.engine.type
    && text(ref.accountId) && Object.keys(ref).length === 3;
}

const credentialKeys = new Set([
  'auth', 'authentication', 'authorization', 'credential', 'credentials', 'cookie', 'cookies', 'setcookie',
  'password', 'passwd', 'apikey', 'privatekey', 'accesskey', 'secretkey', 'secret', 'clientsecret',
  'token', 'accesstoken', 'refreshtoken', 'authtoken', 'idtoken', 'sessiontoken',
]);

function nativeRef(value: NativeSessionRef, previous?: NativeSessionRef): NativeSessionRef {
  if (!text(value?.kind) || !text(value.id)
      || (value.extra !== undefined && Object.prototype.toString.call(value.extra) !== '[object Object]')) {
    throw fault('INVALID_ARGUMENT', '原生会话引用无效');
  }
  const native: NativeSessionRef = { kind: value.kind, id: value.id };
  if (previous?.extra || value.extra) {
    native.extra = { ...previous?.extra, ...value.extra };
    const raw = JSON.stringify(native.extra, (key, item) => {
      if (credentialKeys.has(key.replace(/[-_]/g, '').toLowerCase())) {
        throw fault('INVALID_ARGUMENT', '原生会话附加信息无效');
      }
      return item;
    });
    if (!isDeepStrictEqual(native.extra, JSON.parse(raw))) throw fault('INVALID_ARGUMENT', '原生会话附加信息无效');
  }
  return structuredClone(native);
}

/** 由本机 Session.serial 内调用。只搬历史并提交实际绑定，不启动驱动、不投递。 */
export async function migrateQuota(s: Session, request: QuotaMigration): Promise<NativeSessionRef | undefined> {
  let stage: keyof typeof failures = 'check';
  let migrated: NativeSessionRef | undefined;
  try {
    const { mode, signal, owns, expected: { epoch, live, journal } } = request;
    const { to, patch = {} } = structuredClone({ to: request.to, patch: request.patch });
    const expected = structuredClone(request.expected.record);
    const from = expected.account;
    const record = s.record;
    if (!['out', 'back', 'cold'].includes(mode) || !local(s, from) || !local(s, to)
        || from.accountId === to.accountId || !text(expected.cwd) || expected.sessionId !== s.sessionId
        || expected.ephemeral || (journal === null ? mode !== 'cold' : !text(journal))
        || Object.keys(patch).some(key => key !== 'model' && key !== 'effort')
        || (patch.model !== undefined && !text(patch.model)) || (patch.effort != null && !text(patch.effort))) {
      throw fault('INVALID_ARGUMENT', '额度迁移参数无效');
    }

    function check(current: RecordData, driver?: DriverSession) {
      if (signal.aborted) throw fault('CANCELLED', '额度迁移已取消');
      const owned = owns();
      s.check();
      if (signal.aborted) throw fault('CANCELLED', '额度迁移已取消');
      if (owned !== true || s.registry.peekLocal(s.sessionId) !== s || s.stream.epoch !== epoch
          || s.record !== current || s.live !== driver || s.owns(current.account) !== !!driver
          || s.busy || s.current.requests.some(r => !r.stale) || s.current.compaction?.phase === 'running'
          || s.current.background.some(t => t.state === 'running')) {
        throw fault('CONFLICT', '额度迁移已失去占用');
      }
    }

    function persisted(row: RecordData) {
      const state = s.store.readQuotaState(s.sessionId);
      if (state?.value !== (journal ?? undefined) || state?.quarantine !== undefined
          || JSON.stringify(s.store.get(s.sessionId)) !== JSON.stringify(row)) {
        throw fault('CONFLICT', '额度迁移原件或持久绑定已变更');
      }
    }

    function source(driver?: DriverSession) {
      check(record, driver);
      if (!isDeepStrictEqual(record, expected)) throw fault('CONFLICT', failures.check);
      persisted(record);
    }

    const adapter = s.engine.adapter;
    source(live);
    if (record.native !== undefined) supported(adapter.migrate);
    if (live) {
      if (mode !== 'out') throw fault('CONFLICT', '临时会话进程尚未退出');
      // 先释放自己的会话占用。带着它等第二个账号，可能和正在排空的控制命令互等。
      stage = 'stop';
      await s.stop();
      // close 返回前最后一条 native 回报仍属原驱动，Session 已按代次接收并保存。
      if (record.native !== undefined) expected.native = structuredClone(record.native);
      source();
    }

    stage = 'gate';
    const committed = await migrateWithGate(s.registry.gate, from, to, async () => {
      source();
      stage = 'accounts';
      const accounts = await s.engine.accounts();
      source();
      for (const ref of [from, to]) {
        const found = accounts.find(a => isDeepStrictEqual(a.ref, ref));
        const missing = accountReady(ref, found);
        if (missing) throw missing;
        if (found?.state !== 'ready') throw fault('ACCOUNT_UNAVAILABLE', '指定账号不可用');
      }

      if (record.native !== undefined) {
        stage = 'migrate';
        supported(adapter.migrate);
        const result = await adapter.migrate({
          native: nativeRef(record.native), from: from.accountId, to: to.accountId, cwd: record.cwd,
        });
        migrated = nativeRef(result, expected.native);
        check(record);
      }

      stage = 'save';
      const egress = s.registry.placement.egress(to);
      const next = { ...record, account: to, revision: record.revision + 1 };
      if (migrated) next.native = structuredClone(migrated);
      if (patch.model !== undefined) next.model = patch.model;
      if (patch.effort === null) delete next.effort;
      else if (patch.effort !== undefined) next.effort = patch.effort;
      s.store.transaction(() => {
        source();
        s.store.save(next);
        check(record);
        persisted(next);
      });

      stage = 'notify';
      s.record = next;
      s.paths = undefined;
      s.stream.publish('settings', { revision: next.revision, model: next.model, effort: next.effort ?? null });
      check(next);
      s.stream.publish('egress', egress);
      check(next);
      s.changed();
      return next;
    });
    check(committed);
    persisted(committed);
    return migrated;
  } catch (e) {
    throw new QuotaMigrationError(stage, asFault(e).code, migrated);
  }
}
