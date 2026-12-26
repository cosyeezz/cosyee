import { collectDescendants, listProcesses, type ProcessInfo } from '../cli/process.js';
import type { Gen, Job } from './jobTypes.js';
import type { DelegateJobsOptions } from './jobs.js';

type OrphanOptions = Pick<DelegateJobsOptions, 'onOrphans' | 'orphanCheckDelayMs' | 'listProcesses' | 'listDescendants' | 'sessionId'>;

export class OrphanChecks {
  private readonly orphanTimers = new Set<ReturnType<typeof setTimeout>>();

  private readonly orphanCheckDelayMs: number;

  constructor(private readonly o: OrphanOptions, private readonly h: {
    now(): number;
    disposed(): boolean;
    closing(): boolean;
  }) {
    this.orphanCheckDelayMs = o.orphanCheckDelayMs ?? 10_000;
  }

  /** 结束监控前取独占进程，等收尾方确认需要检查时才启动快照。 */
  prepare(job: Job, gen: Gen): (() => void) | null {
    const proc = this.exclusiveProcessOf(gen);
    return proc ? () => this.scheduleOrphanCheck(job, gen, proc) : null;
  }

  private closed(): boolean {
    return this.h.disposed() || this.h.closing();
  }

  cancelAll(): void {
    for (const t of this.orphanTimers) clearTimeout(t);
    this.orphanTimers.clear();
  }

  /** 取本任务独占的后端进程；池化后端有其他活跃会话或拿不到 pid 时返回 null */
  private exclusiveProcessOf(gen: Gen): { pid: number; sole?(): boolean } | null {
    const runner = gen.activeRunner;
    if (runner?.processFor) {
      if (!gen.activeBackendSessionId) return null;
      const info = runner.processFor(gen.activeBackendSessionId, gen.activeAccountId || undefined);
      if (!info) return null;
      const isExclusive = info.exclusive !== undefined ? info.exclusive : info.activeSessions <= 1;
      return isExclusive && info.pid > 0 ? { pid: info.pid, sole: info.sole } : null;
    }
    return gen.activePid && gen.activePid > 0 ? { pid: gen.activePid } : null;
  }

  /**
   * 孤儿进程检测：结束时先对独占进程取一次子孙快照，10 秒后再取快照；
   * 第一次工具调用之后才启动、pid 与 cmd 均相同且仍存活的（排除后端进程本身）上报给 onOrphans，不自动杀进程。
   * 后端进程仍存活时，还挂在它进程树下的不报（池化 CLI 的常驻子进程，回收时随进程树一起杀）。
   * 共享进程给过其他任务时分不清子进程是谁的，两次快照后各核对一次，不再独有就放弃，宁漏勿误。
   */
  private scheduleOrphanCheck(job: Job, gen: Gen, { pid, sole }: { pid: number; sole?(): boolean }): void {
    if (!this.o.onOrphans || this.closed()) return;
    const sessionId = this.o.sessionId ?? '';
    const jobId = gen.jobId;
    const conversationId = job.conversationId;
    const agent = job.agent.name;
    const listProcs = this.o.listProcesses ?? listProcesses;
    const listDesc = this.o.listDescendants;
    const delayMs = this.orphanCheckDelayMs;
    void (async () => {
      let before: ProcessInfo[];
      let rootCmd: string | undefined;
      try {
        const all = listDesc ? await listDesc(pid) : await listProcs();
        if (this.closed()) return;
        if (listDesc) before = all;
        else {
          rootCmd = all.find((p) => p.pid === pid)?.cmd;
          before = collectDescendants(pid, all);
        }
      } catch {
        return;
      }
      if (sole?.() === false) return;
      // 只看第一次工具调用之后启动的进程（留 2 秒误差）；取不到启动时间的不报，宁漏勿误
      const since = gen.firstToolAt;
      if (since === undefined) return;
      before = before.filter((p) => p.pid !== pid && p.startedAt !== undefined && p.startedAt >= since - 2000);
      if (!before.length || this.closed()) return;
      const timer = setTimeout(() => {
        this.orphanTimers.delete(timer);
        if (this.closed()) return;
        void (async () => {
          let after: ProcessInfo[];
          try {
            after = listDesc ? await listDesc(pid) : await listProcs();
          } catch {
            return;
          }
          if (this.closed() || sole?.() === false) return;
          const afterByPid = new Map(after.map((p) => [p.pid, p]));
          // 后端进程还活着（池化复用的 CLI）时，仍挂在它进程树下的是它自己的常驻辅助进程或在跑的工具
          // （如 CodeBuddy 的 sandbox-center.exe、工具 bash），随 CLI 回收一起杀，不算孤儿；只报已脱离进程树的
          const rootNow = rootCmd === undefined ? undefined : afterByPid.get(pid);
          const attached =
            !listDesc && rootNow !== undefined && rootNow.cmd === rootCmd
              ? new Set(collectDescendants(pid, after).map((p) => p.pid))
              : null;
          const survived = before.filter((b) => {
            const cur = afterByPid.get(b.pid);
            return cur !== undefined && cur.cmd === b.cmd && !attached?.has(b.pid);
          });
          if (!survived.length) return;
          try {
            this.o.onOrphans?.({ jobId, ...(conversationId ? { conversationId } : {}), sessionId, at: this.h.now(), procs: survived.map(({ pid, ppid, cmd }) => ({ pid, ppid, cmd })) }, agent);
          } catch { /* 孤儿上报异常不影响主流程 */ }
        })();
      }, delayMs);
      timer.unref?.();
      this.orphanTimers.add(timer);
    })();
  }
}
