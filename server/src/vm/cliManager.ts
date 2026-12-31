import { isMainEngineId, supportsVm, VM_CLI_REQUIRED_MESSAGE, type VmCliStatus } from '@cosyee/shared';
import { fault, type GuestInstall, type VmHost, type VmUseTracker } from '../engine/contract.js';
import { checkCli, cliRoot, CliInstallError, installCli } from './install.js';
import type { VmLifecycle } from './lifecycle.js';
import { isInstallRequiredError } from './vm.js';

type Uses = VmUseTracker & Partial<Pick<VmLifecycle, 'refreshPolicy' | 'policy'>>;
type Job = { controller: AbortController; view: VmCliStatus; done: Promise<VmCliStatus> };
const unknown: VmCliStatus = { state: 'unknown', reason: '虚拟机未运行，状态未知' };

export class CliManager {
  private readonly jobs = new Map<string, Job>();
  private readonly failures = new Map<string, { target: string; retryAt: number; view: VmCliStatus }>();
  private closed = false;

  constructor(private readonly vm: VmHost, private readonly uses: Uses,
    private readonly specOf: (type: string) => Promise<GuestInstall>) {}

  async status(type: string): Promise<VmCliStatus> {
    const job = this.jobs.get(type);
    if (job) return job.view;
    const failure = this.failures.get(type);
    const lease = await this.uses.acquire({ kind: 'background', id: 'cli-check:' + type }, { start: false }).catch(() => null);
    if (!lease) return failure ? { ...unknown, reason: `${unknown.reason}；${failure.view.reason}` } : unknown;
    try {
      const spec = await this.specOf(type);
      const { state, version } = await checkCli(this.vm, spec);
      const latest = spec.version;
      if (state === 'current') return { state, version, latest };
      const last = failure?.target && failure.target !== cliRoot(spec) ? undefined : failure?.view;
      const active = this.jobs.get(type);
      if (active) return active.view;
      if (state === 'old') return { state: last ? 'fallback' : 'old', version, latest, reason: last?.reason };
      return last ? { state: 'failed', reason: last.reason, latest } : { state, latest };
    } catch { return { state: 'unknown', reason: '检查命令行失败' }; }
    finally { lease.release(); }
  }

  /** update 为 false 是后台读取：不下载、也不等在途安装，待更新时按读不到处理，调用方保留旧值。 */
  async open(type: string, net: string, update = true, onWait?: () => void) {
    const spec = await this.specOf(type);
    const found = await checkCli(this.vm, spec);
    if (found.state === 'missing') {
      const pending = update && this.jobs.get(type);
      if (pending) onWait?.();
      if (!pending || (await pending.done).state !== 'current') throw fault('VM_CLI_REQUIRED', VM_CLI_REQUIRED_MESSAGE);
    }
    const command = '/cli/bin/' + spec.bin;
    const target = cliRoot(spec);
    if (found.state === 'old') {
      const last = this.failures.get(type);
      const cooling = last?.target === target && last.retryAt > Date.now();
      const job = this.jobs.get(type);
      if (!update && (job || !cooling)) throw fault('vm_not_running', '虚拟机命令行待更新，打开会话时会自动更新');
      if (job || !cooling) onWait?.();
      const result = job ? await job.done : cooling ? last.view : await this.run(type, { spec, net, version: found.version });
      if (this.closed) throw fault('CANCELLED', '应用正在退出');
      // driver.init 核对的是两端的安装描述版本；回退只换挂载目录，实际状态由 status 展示。
      if (result.state !== 'current') return { root: found.root, command, version: spec.version };
    }
    return { root: target, command, version: spec.version };
  }

  async start(type: string) {
    if (!isMainEngineId(type) || !supportsVm(type)) throw fault('UNSUPPORTED', '此命令行暂不支持虚拟机');
    return this.run(type);
  }

  private run(type: string, update?: { spec: GuestInstall; net: string; version: string }): Promise<VmCliStatus> {
    const existing = this.jobs.get(type);
    if (existing) return existing.done;
    if (this.closed) throw fault('CANCELLED', '应用正在退出');
    const controller = new AbortController();
    const { signal } = controller;
    const view: VmCliStatus = { state: 'installing', reason: '正在检查虚拟机策略' };
    const execute = async (): Promise<VmCliStatus> => {
      let reason = '虚拟机策略不可读，请检查后重试';
      let target = '';
      let previous = update?.version;
      let latest = update?.spec.version;
      let lease;
      try {
        if (!this.uses.refreshPolicy || !this.uses.policy) throw fault('ENGINE_UNAVAILABLE', reason);
        await this.uses.refreshPolicy();
        this.uses.policy();
        signal.throwIfAborted();
        reason = '无法启动虚拟机，请检查虚拟机状态';
        if (!update) {
          view.reason = '正在启动虚拟机';
          lease = await this.uses.acquire({ kind: 'background', id: 'cli-install:' + type }, { start: true, signal });
        }
        view.reason = '正在检查已安装版本';
        reason = '无法检查命令行版本';
        const spec = update?.spec ?? await this.specOf(type);
        target = cliRoot(spec);
        latest = spec.version;
        if (!update) {
          const found = await checkCli(this.vm, spec, signal);
          if (found.state === 'old') previous = found.version;
        }
        view.reason = '正在下载、校验和安装';
        reason = '下载、校验或安装失败，请检查网络和磁盘空间后重试';
        await installCli(this.vm, spec, update?.net ?? null, signal);
        this.failures.delete(type);
        return { state: 'current', version: spec.version, latest };
      } catch (e) {
        if (signal.aborted) reason = '安装已取消';
        else if (isInstallRequiredError(e)) reason = '请先启用虚拟机';
        else if (e instanceof CliInstallError) reason = e.message;
        const result: VmCliStatus = previous ? { state: 'fallback', version: previous, latest, reason } : { state: 'failed', latest, reason };
        this.failures.set(type, { target: update ? cliRoot(update.spec) : target, retryAt: Date.now() + 600000, view: result });
        return result;
      } finally { lease?.release(); }
    };
    const done = execute().finally(() => this.jobs.delete(type));
    this.jobs.set(type, { controller, view, done });
    return done;
  }

  async cancel(type: string) {
    const job = this.jobs.get(type);
    job?.controller.abort();
    await job?.done;
  }

  async shutdown() {
    this.closed = true;
    await Promise.all([...this.jobs.keys()].map(type => this.cancel(type)));
  }
}
