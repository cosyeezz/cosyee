import type { DelegateAccountGroup } from '@cosyee/shared';
import type { DelegateBackend } from './backend.js';
import type { Gen, Job } from './jobTypes.js';
import type { DelegateRouting } from './routing.js';

/** 每次重试、换号都新建。回调只持有当次状态，不从下一次尝试取账号或租约。 */
export class RunAttempt {
  readonly ctl = new AbortController();
  readonly monStartedTools = new Set<string>();
  readonly monBgTools = new Set<string>();
  readonly seenTools = new Set<string>();
  usagePoints = 0;
  started = false;
  sawText = false;
  model: string | null = null;
  actualModel: string | null = null;
  effort: string | null = null;
  group?: DelegateAccountGroup;
  use?: ReturnType<DelegateRouting['checkUse']>;
  backendId: string;

  constructor(public runner: DelegateBackend, public accountId: string, public sessionId: string) {
    this.backendId = runner.id;
  }

  activate(gen: Gen): void {
    this.backendId = this.runner.id;
    gen.backendId = this.backendId;
    gen.activeRunner = this.runner;
    gen.activeAccountId = this.accountId;
    gen.activeBackendSessionId = this.sessionId;
    gen.activePid = null;
  }

  get quotaModel(): string | null { return this.model ?? this.actualModel; }
  get routeModel(): string | null { return this.actualModel ?? this.model; }

  ownsLease(job: Job, accountId: string, routing: Pick<DelegateRouting, 'checkUse'>): boolean {
    if (this.use?.generation === undefined) return false;
    try {
      return routing.checkUse(job, this.backendId, accountId) === this.use;
    } catch {
      return false;
    }
  }

  clear(job: Job): void {
    if (job.cur !== this.ctl) return;
    job.cur = null;
    job.inProgressTools.clear();
    job.toolKinds.clear();
    job.pendingSteer = false;
    job.pendingCompact = false;
    job.drainPendingCancel = false;
    job.drainCancelScheduled = false;
    if (job.steerTimer) {
      clearTimeout(job.steerTimer);
      job.steerTimer = null;
    }
    if (job.compactTimer) {
      clearTimeout(job.compactTimer);
      job.compactTimer = null;
    }
  }
}
