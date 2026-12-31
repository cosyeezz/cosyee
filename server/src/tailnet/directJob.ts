import { randomUUID } from 'node:crypto';
import type { DirectJob } from '@cosyee/shared';
import type { DirectMemory } from './directMemory.js';
import type { PingResult } from './cli.js';

export interface DirectSnapshot {
  owner: string; pair: string; network: string; active: string[]; direct: boolean; reverse: boolean;
}
export interface DirectTransaction { commit(): Promise<void>; rollback(): Promise<void> }
export interface DirectActions {
  serialize?<T>(work: () => Promise<T>): Promise<T>;
  inspect(peer: string): Promise<DirectSnapshot>;
  ping(peer: string, count: number): Promise<PingResult>;
  refresh(): Promise<void>;
  network(peer: string): Promise<string>;
  probe(peer: string, ports: number[], reverse: boolean, signal: AbortSignal): Promise<{
    endpoint?: string; network: string; steps: string[]; ticket?: string;
  }>;
  apply(peer: string, endpoint: string, reverse: boolean, ticket?: string): Promise<DirectTransaction>;
  verify(peer: string, signal: AbortSignal): Promise<boolean>;
  ai(input: { peer: string; steps: string[]; candidates: number[]; signal: AbortSignal }): Promise<{
    ports: number[]; reverse: boolean; title: string; reason: string;
  }>;
}

// Only race side-effect-free observations. Configuration writes must always be awaited.
function observe<T>(limit: AbortSignal, read: () => Promise<T>) {
  limit.throwIfAborted();
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(limit.reason);
    limit.addEventListener('abort', abort, { once: true });
    read().then(resolve, reject).finally(() => limit.removeEventListener('abort', abort));
  });
}

const terminal = new Set(['done', 'cancelled', 'failed']);
const describe = (e: unknown) => e instanceof Error ? e.message.slice(0, 200) : '操作失败';
const validPort = (port: number) => Number.isInteger(port) && port >= 10240 && port <= 65535;

/** One owner per store. All state changes are made by the host, never model output. */
export class DirectJobs {
  private readonly jobs = new Map<string, DirectJob>();
  private current?: { job: DirectJob; abort: AbortController; committing: boolean };
  constructor(private readonly owner: string, readonly memory: DirectMemory, private readonly ops: DirectActions) {}

  get busy() { return !!this.current; }
  private settled: Promise<void> = Promise.resolve();
  stop() {
    if (!this.current?.committing) this.current?.abort.abort();
    return this.settled;
  }
  get(peer: string) {
    const job = this.jobs.get(peer);
    return job && (!terminal.has(job.phase) || Date.now() - job.updatedAt < 300_000) ? job : null;
  }
  cancel(peer: string, id: string) {
    const run = this.current;
    if (run && run.job.peer === peer && run.job.id === id && !run.committing) run.abort.abort();
    return this.get(peer);
  }
  start(peer: string) {
    if (this.current) {
      if (this.current.job.peer === peer) return this.current.job;
      throw new Error('本机正在优化其他连接');
    }
    const job: DirectJob = { id: randomUUID(), peer, phase: 'check', message: '正在检查链路', steps: [], updatedAt: Date.now() };
    if (this.jobs.size >= 50) this.jobs.delete(this.jobs.keys().next().value!);
    this.jobs.set(peer, job);
    const abort = new AbortController();
    this.current = { job, abort, committing: false };
    const deadline = setTimeout(() => abort.abort(new Error('优化超时')), 150_000);
    const run = () => this.execute(job, abort.signal);
    this.settled = (this.ops.serialize ? this.ops.serialize(run) : run()).catch(e => {
      const cancelled = abort.signal.aborted && abort.signal.reason?.name === 'AbortError' && !(e instanceof RecoveryError);
      this.update(job, cancelled ? 'cancelled' : 'failed', cancelled ? '已取消优化' : describe(e));
    }).finally(() => { clearTimeout(deadline); this.current = undefined; });
    return job;
  }

  private update(job: DirectJob, phase: DirectJob['phase'], message: string) {
    job.phase = phase;
    job.message = message;
    job.updatedAt = Date.now();
    job.steps.push(message);
  }

  private async execute(job: DirectJob, signal: AbortSignal) {
    const { peer } = job;
    const step = (phase: DirectJob['phase'], message: string) => this.update(job, phase, message);
    signal.throwIfAborted();
    const initial = await this.ops.inspect(peer);
    const check = async () => {
      signal.throwIfAborted();
      const now = await this.ops.inspect(peer);
      if (now.owner !== this.owner || now.pair !== initial.pair || now.network !== initial.network) throw new Error('账号、节点或网络已变化，请重试');
      signal.throwIfAborted();
      return now;
    };
    if (initial.owner !== this.owner) throw new Error('当前账号已变化');
    const ping = async (count: number, limit = signal) => {
      const r = await observe(limit, () => this.ops.ping(peer, count));
      signal.throwIfAborted();
      step(job.phase, `主动探测（最多 ${count} 次）：${r.kind} ${r.via} ${r.latencyMs == null ? '' : `${r.latencyMs} ms`}`.trim());
      return r;
    };
    const finish = (r: PingResult) => {
      if (r.latencyMs != null) job.afterMs = r.latencyMs;
      step('done', job.saved ? '已恢复直连，已保存到我的直连经验' : '已直连');
    };
    const first = await ping(1);
    if (first.latencyMs != null) job.beforeMs = first.latencyMs;
    if (first.kind === 'direct') return finish(first);
    step('check', '刷新端点并重新打洞');
    await this.ops.refresh().catch(() => step('check', '端点刷新不可用'));
    const fresh = await ping(5);
    if (fresh.kind === 'direct') return finish(fresh);
    await check();
    step('probe', '正在核对双方网络');
    const remote = await this.ops.network(peer);
    if (!remote) throw new Error('对端未提供网络身份，无法协同优化');
    const scope = JSON.stringify([initial.pair, initial.network, remote]);
    const seen = new Set<string>();
    const tried: number[] = [];
    const attempt = async (source: '个人经验' | '内置' | 'AI', candidates: number[], reverse: boolean, title = '') => {
      const ports = [...new Set(candidates)].filter(p => validPort(p) && !seen.has(`${reverse}:${p}`)).slice(0, 3);
      if (!ports.length) return false;
      await check();
      ports.forEach(p => seen.add(`${reverse}:${p}`));
      tried.push(...ports);
      step('probe', `${source}：探测${reverse ? '对端' : '本机'}端口 ${ports.join('、')}`);
      const result = await this.ops.probe(peer, ports, reverse, signal);
      if (result.network !== remote) throw new Error('对端网络已变化');
      for (const s of result.steps.slice(0, 10)) step('probe', s.slice(0, 200));
      if (!result.endpoint) { step('probe', '没有验证到可保留的端口'); return false; }
      const port = Number(result.endpoint.split(':')[1]);
      if (!ports.includes(port) || (reverse && !result.ticket)) throw new Error('探测端点与本次任务不符');
      const before = await check();
      if (before.direct) {
        const restored = await ping(1);
        if (restored.kind === 'direct') { finish(restored); return true; }
      }
      if (await this.ops.network(peer) !== remote) throw new Error('对端网络已变化');
      signal.throwIfAborted();
      step('apply', `正在调整${reverse ? '对端' : '本机'}已验证端口 ${port}`);
      let tx: DirectTransaction;
      try { tx = await this.ops.apply(peer, result.endpoint, reverse, result.ticket); }
      catch (e) { throw new RecoveryError(`未能确认配置调整：${describe(e)}`); }
      let last: PingResult | undefined;
      try {
        step('verify', '已停止临时探测，正在双向验证直连');
        // Leave time for the commit/rollback exchange before the independent 30s watchdog.
        const limit = AbortSignal.any([signal, AbortSignal.timeout(22_000)]);
        const warm = await ping(3, limit);
        if (warm.kind !== 'direct') throw new Error('修改后仍未直连');
        for (let i = 0; i < 5; i++) {
          last = await observe(limit, () => this.ops.ping(peer, 1));
          if (last.kind !== 'direct') throw new Error('本机连续直连验证失败');
        }
        if (!await observe(limit, () => this.ops.verify(peer, limit))) throw new Error('对端连续直连验证失败');
        const after = await observe(limit, check);
        if (!after.direct || before.active.some(id => !after.active.includes(id))) throw new Error('直连状态未保持或影响其他连接');
        limit.throwIfAborted();
        this.current!.committing = true;
        await tx.commit();
      } catch (e) {
        this.current!.committing = false;
        step('verify', `${describe(e)}，正在回滚`);
        try {
          await tx.rollback();
          const restored = await this.ops.inspect(peer);
          if (before.active.some(id => !restored.active.includes(id))) throw new Error('其他直连尚未恢复');
          step('verify', '配置已回滚');
        } catch (failure) { throw new RecoveryError(`回滚待核实：${describe(failure)}`); }
        signal.throwIfAborted();
        return false;
      }
      if (source === 'AI') {
        try {
          this.memory.record({ scope, peer, title: title.slice(0, 60) || '保端口直连', port, reverse });
          job.saved = true;
        } catch { step('verify', '直连已恢复，个人经验未能保存'); }
      }
      finish(last!);
      return true;
    };
    for (const item of this.memory.match(scope).slice(0, 2)) {
      const ok = await attempt('个人经验', [item.port], item.reverse);
      if (!ok || this.current?.committing) {
        try { this.memory.outcome(item.id, ok); } catch { job.steps.push('个人经验统计未保存'); }
      }
      if (ok) return;
    }
    if (await attempt('内置', [45001, 45003, 45005], initial.reverse)) return;
    const status = await check();
    const final = await ping(1);
    if (final.kind === 'direct') return finish(final);
    if (status.direct || final.kind === 'timeout') throw new Error('链路状态不确定，请稍后重试');
    await check();
    step('ai', '程序未恢复直连，AI 正在分析已尝试的步骤');
    const plan = await this.ops.ai({ peer, steps: job.steps.map(text => text
      .replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, '[地址]')
      .replace(/\[[\da-f:]+\]/gi, '[IPv6]')), candidates: [...tried], signal });
    signal.throwIfAborted();
    step('ai', `AI：${plan.reason.slice(0, 180)}`);
    if (await attempt('AI', plan.ports, plan.reverse, plan.title)) return;
    throw new Error('未能建立直连，保留中继。请查看尝试记录');
  }
}
class RecoveryError extends Error {}
