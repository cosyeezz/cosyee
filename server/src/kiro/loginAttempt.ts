import type { ApiModelMap } from '@cosyee/shared';
import { apiProjection } from '../accounts/account-migration.js';
import { kiroEmail, readApiConfig, type KiroMeta } from '../accounts/api-config.js';
import type { AccountChange, AccountDatabase } from '../accounts/database.js';
import { hashEmail } from '../accounts/fs.js';
import { cleanLabel } from '../accounts/label.js';
import { commitStagedAccount, type LoginCommit } from '../accounts/loginStaging.js';
import type { AdapterLoginContext, AdapterLoginHandle, AdapterLoginOutcome } from '../accounts/types.js';

/** 新增可在等待重复确认时让出登录入口；重登必须独占到换入或回滚完成。 */
export class KiroAttempt {
  private resolve!: (outcome: AdapterLoginOutcome) => void;
  private reject!: (error: Error) => void;
  private readonly done = new Promise<AdapterLoginOutcome>((resolve, reject) => {
    this.resolve = resolve;
    this.reject = reject;
  });
  private models?: ApiModelMap;
  private write?: () => void;
  private resume?: () => void;
  private aborted = false;
  private commitError?: { cause: unknown };
  cancel!: () => Promise<void>;
  private committed = false;
  private prepared = false;
  ended!: Promise<void>;
  private readonly previous;

  constructor(readonly ctx: AdapterLoginContext, private readonly db: AccountDatabase, private readonly changed: () => void) {
    this.previous = ctx.mode === 'relogin' ? db.get({ family: 'claude', id: ctx.accountId }) : null;
    if (ctx.mode === 'relogin' && (this.previous?.api?.kind !== 'kiro' || this.previous.dir !== ctx.dir)) throw new Error('账号状态已变化');
  }

  handle(end: Promise<void>, stop: () => void, error: () => string | null, submitCode?: (code: string) => void): AdapterLoginHandle {
    const abort = () => {
      if (this.aborted || this.committed) return;
      this.aborted = true;
      stop();
      this.resume?.();
    };
    this.ctx.signal.addEventListener('abort', abort, { once: true });
    if (this.ctx.signal.aborted) abort();
    this.ended = end.finally(() => {
      this.ctx.signal.removeEventListener('abort', abort);
      if (!this.committed) this.reject(new Error(error() ?? 'Kiro 登录失败'));
    });
    this.cancel = () => { abort(); return this.ended; };
    return { done: this.done, cancel: this.cancel, cleanup: () => this.prepared ? undefined : this.cancel(), submitCode };
  }

  async prepare(meta: KiroMeta, release: () => void, models?: ApiModelMap): Promise<void> {
    const { dir, label, signal } = this.ctx;
    signal.throwIfAborted();
    if (this.aborted) throw new Error('已取消');
    this.models = models;
    const emailHint = kiroEmail(meta);
    const identityHash = hashEmail(emailHint);
    const previousIdentityHash = this.previous?.identityHash ?? hashEmail(this.previous?.api?.kiroEmail);
    const canCompareIdentity = !!identityHash && meta.method !== 'apiKey' && this.previous?.api?.kiroMethod !== 'apiKey';
    const wait = new Promise<void>(resolve => { this.resume = resolve; });
    this.prepared = true;
    if (!this.previous) release();
    this.resolve({ dir, label, emailHint, identityHash, previousIdentityHash, canCompareIdentity,
      sameIdentity: id => {
        const other = this.db.get({ family: 'claude', id });
        if (other?.api?.kind !== 'kiro') return false;
        const config = other.dir && readApiConfig(other.dir)?.kiro;
        return !!identityHash && !!config && hashEmail(kiroEmail(config)) === identityHash;
      },
      swapCredentials: !this.previous ? undefined : async commit => {
        this.write = commit;
        this.resume!();
        await this.ended;
        if (this.commitError) throw this.commitError.cause;
        if (!this.committed) throw new Error('Kiro 账号登记失败');
      },
      commitAccount: commit => {
        if (this.aborted || this.committed || signal.aborted) throw new Error('登录已结束');
        if (this.previous) return this.save(commit);
        // 新账号的私有文件已在暂存目录；同步提交后才让服务结束资源回滚窗口。
        try {
          this.save(commit);
          this.committed = true;
        } finally { this.resume!(); }
      }, afterCommit: this.changed,
    });
    await wait;
    if (this.aborted || !(this.previous ? this.write : this.committed)) throw new Error('已取消');
  }

  commit(models?: ApiModelMap): void {
    if (!this.write || this.aborted || this.committed) throw new Error('登录已结束');
    this.models = models;
    try { this.write(); }
    catch (cause) { this.commitError = { cause }; throw cause; }
    this.committed = true;
  }

  private save(commit: LoginCommit): void {
    const { id, dir, identityHash } = commit;
    const key = { family: 'claude', id } as const;
    const cfg = readApiConfig(dir);
    if (!cfg?.kiro || id !== this.ctx.accountId || dir !== this.ctx.dir) throw new Error('Kiro 配置无效');
    const previous = this.previous;
    const old = previous?.api;
    const api = apiProjection({ kind: 'kiro', authType: cfg.authType, origin: cfg.baseUrl,
      kiroMethod: cfg.kiro.method, kiroEmail: kiroEmail(cfg.kiro), tag: old?.tag,
      modelsCustom: old?.modelsCustom, models: old?.modelsCustom ? old.models : this.models ?? old?.models });
    const at = Date.now();
    const observation: AccountChange = { op: 'observe', key, generation: (previous?.generation ?? 0) + 1, value: {
      at, name: 'Kiro', plan: 'Kiro', login: { status: 'loggedIn', lastLoginAt: at },
    } };
    const label = this.ctx.label === undefined ? undefined : cleanLabel(this.ctx.label);
    if (!previous) {
      try {
        commitStagedAccount(this.db, { op: 'add', family: key.family, api, account: {
          id, dir, label: label ?? '', createdAt: at, ...(identityHash && { identityHash }),
        } }, [observation], commit);
      } catch { throw new Error('Kiro 账号登记失败'); }
      return;
    }
    if (this.db.get(key)?.generation !== previous.generation) throw new Error('账号状态已变化');
    const changes: AccountChange[] = [{ op: 'api', key, config: api, identityHash }];
    if (identityHash === (previous.identityHash ?? null) && api.kiroMethod === old?.kiroMethod && api.kiroEmail === old?.kiroEmail && api.origin === old?.origin && api.authType === old?.authType) {
      changes.push({ op: 'invalidate', key });
    }
    if (label !== undefined) changes.push({ op: 'patch', key, patch: { label } });
    try { this.db.write([...changes, observation]); }
    catch { throw new Error('Kiro 账号登记失败'); }
  }
}
