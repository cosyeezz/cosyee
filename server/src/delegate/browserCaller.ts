import {
  browserCallerOf, registerBrowserCaller, isBrowserCallerRegistration, releaseBrowserCaller,
  releaseBrowserCallerId, sessionCallerOf, unregisterBrowserCaller,
} from '../browser/caller.js';
import type { Gen, Job } from './jobTypes.js';
import type { RunAttempt } from './attempt.js';

export class AttemptBrowserCaller {
  private task?: string;
  private taskToken?: symbol;
  private proc?: string;
  private procToken?: symbol;
  private readonly label: string;
  private readonly parent?: string;

  constructor(private readonly job: Job, private readonly gen: Gen, sessionId?: string) {
    this.parent = sessionId ? sessionCallerOf(sessionId) : undefined;
    this.label = (job.description || job.agent.name || '').trim() || '委派';
  }

  private register(caller: string): symbol {
    return registerBrowserCaller({
      caller, kind: 'delegate', label: this.label,
      ...(this.job.conversationId ? { conversationId: this.job.conversationId } : {}),
      ...(this.parent ? { parentCaller: this.parent } : {}),
    });
  }

  begin(): void {
    if (!this.job.conversationId) return;
    this.task = browserCallerOf(this.job.conversationId);
    this.taskToken = this.register(this.task);
  }

  onSession(attempt: RunAttempt, taskFirst: boolean): void {
    try {
      const info = attempt.runner.processFor?.(attempt.sessionId, attempt.accountId || undefined);
      if (!info?.browserCaller || info.browserCaller === this.task) return;
      if (this.proc && this.proc !== info.browserCaller) unregisterBrowserCaller(this.proc, this.procToken);
      this.proc = info.browserCaller;
      this.procToken = this.register(this.proc);
      // 线程级环境已覆盖进程级 caller 时，按任务反查也应优先返回前者。
      if (taskFirst && this.task && this.job.conversationId) this.taskToken = this.register(this.task);
    } catch { /* 补登失败不影响运行 */ }
  }

  private releaseProcess(): Promise<void> | void {
    try {
      const gen = this.gen;
      const runner = gen.activeRunner;
      if (!runner?.processFor || !gen.activeBackendSessionId) return;
      const info = runner.processFor(gen.activeBackendSessionId, gen.activeAccountId || undefined);
      if (!info?.browserCaller || !isBrowserCallerRegistration(info.browserCaller, this.procToken)) return;
      const isExclusive = info.exclusive !== undefined ? info.exclusive : info.activeSessions <= 1;
      if (isExclusive) return releaseBrowserCallerId(info.browserCaller);
    } catch { /* 清理尽力而为 */ }
  }

  release(): Promise<void> | void {
    const unregister = () => {
      if (this.proc) unregisterBrowserCaller(this.proc, this.procToken);
      if (this.task) unregisterBrowserCaller(this.task, this.taskToken);
    };
    const pending: Promise<void>[] = [];
    if (this.job.gen === this.gen) {
      if (this.task && isBrowserCallerRegistration(this.task, this.taskToken)) {
        const task = releaseBrowserCaller(this.job.conversationId);
        if (task) pending.push(task);
      }
      const proc = this.releaseProcess();
      if (proc) pending.push(proc);
    }
    // 异步归还页签期间仍要能查到 origin / parentCaller。
    if (pending.length) return this.job.browserRelease = Promise.all(pending).then(unregister);
    unregister();
  }
}
