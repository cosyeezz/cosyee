import type { EngineModel, QuotaWindow } from '@cosyee/shared';
import { MIN_CODEX_VERSION, parseModelPage, versionLess } from '../../../delegate/codexProtocol.js';
import { fault, type DriverAccount, type DriverContext } from '../../contract.js';
import { childEnv, locate, Rpc, Slots, type Cli, type Json } from './common/rpc.js';

const disabled = ['hooks', 'computer_use', 'multi_agent', 'goals', 'sleep_tool', 'plugins', 'apps', 'tool_suggest',
  'image_generation', 'browser_use'].map(k => 'features.' + k);
export const textConfig = {
  'features.shell_tool': false, 'features.view_image': false, web_search: 'disabled',
  'features.multi_agent_v2.disable_native_tools': true,
};

export function limits(data: Json): QuotaWindow[] | null {
  const out: QuotaWindow[] = [];
  const groups = data.rateLimitsByLimitId ?? { codex: data.rateLimits };
  for (const [key, group] of Object.entries<Json>(groups)) {
    for (const k of ['primary', 'secondary']) {
      const w = group?.[k];
      if (!w) continue;
      out.push({ id: key + '.' + k, label: (group.limitName || key) + ' ' + (w.windowDurationMins ? w.windowDurationMins + ' min' : k),
        usedPercent: Number.isFinite(w.usedPercent) ? w.usedPercent : null,
        resetsAt: w.resetsAt ? w.resetsAt * 1000 : undefined });
    }
  }
  return out.length ? out : null;
}

export async function models(rpc: Rpc) {
  const list: EngineModel[] = [];
  const seen = new Set<string>();
  let cursor: string | null = null;
  do {
    const raw = await rpc.call('model/list', { cursor, limit: 100 });
    const page = parseModelPage(raw);
    for (const m of page.data) {
      if (m.hidden) continue;
      const modalities = raw.data.find((v: Json) => (v?.model ?? v?.id) === m.model)?.inputModalities;
      list.push({ id: m.model, label: m.displayName, efforts: m.supportedReasoningEfforts,
        defaultEffort: m.defaultReasoningEffort ?? undefined, isDefault: m.isDefault, images: modalities?.includes('image') });
    }
    cursor = page.nextCursor;
    if (!cursor || seen.has(cursor)) break;
    seen.add(cursor);
  } while (seen.size < 100);
  return list;
}

type Worker = { refs: number; ready: Promise<Rpc>; timer?: NodeJS.Timeout; retired?: boolean };
type Group = { account: string; slots: Slots; workers: Worker[] };

export class CodexPool {
  private groups = new Map<string, Group>();
  private all = new Map<Rpc, string>();
  readonly rates = new Map<string, { at: number; windows: QuotaWindow[] }>();
  constructor(private ctx: DriverContext, private cli?: Cli, private idleMs?: number) {}

  async open(account: DriverAccount, cwd: string, textOnly = false, hidden: string[] = []): Promise<Rpc> {
    const cli = await locate(this.ctx, 'codex', this.cli);
    const config = ['cli_auth_credentials_store="file"', ...disabled.map(k => k + '=false'),
      'features.multi_agent_v2.max_concurrent_threads_per_session=1', 'skills.include_instructions=false',
      'skills.bundled.enabled=false', 'tools.experimental_request_user_input.enabled=false'];
    if (textOnly) config.push(...Object.entries(textConfig).map(([k, v]) => k + '=' + JSON.stringify(v)));
    if (hidden.length) config.push('mcp_servers={ ' + hidden.map(n => JSON.stringify(n) + '={ enabled=false }').join(', ') + ' }');
    const rpc = new Rpc(this.ctx, cli, [...config.flatMap(v => ['-c', v]), 'app-server', '--listen', 'stdio://'],
      cwd, { ...childEnv(account), CODEX_HOME: account.home });
    this.all.set(rpc, account.accountId);
    void rpc.proc.exited.then(() => this.all.delete(rpc), () => this.all.delete(rpc));
    rpc.onGlobal = (method, p) => {
      if (method !== 'account/rateLimits/updated') return;
      const windows = limits(p);
      if (windows) this.rates.set(account.accountId, { at: Date.now(), windows });
    };
    try {
      const res = await rpc.call('initialize', {
        clientInfo: { name: 'cosyee', version: '1' }, capabilities: { experimentalApi: textOnly, requestAttestation: false },
      });
      rpc.notify('initialized', {});
      const version = /(\d+\.\d+\.\d+)/.exec(res.userAgent)?.[1] ?? cli.version;
      if (version && versionLess(version, MIN_CODEX_VERSION)) throw fault('ENGINE_UNAVAILABLE', 'Codex 版本过低');
      if (textOnly) {
        if (!version || versionLess(version, '0.175.0')) throw fault('UNSUPPORTED', '当前 Codex 不支持安全文本模式');
        const { config } = await rpc.call('config/read', { cwd });
        if (!config || typeof config !== 'object') throw fault('UNSUPPORTED', '无法核实文本模式配置');
        const inherited = Object.entries<Json>(config.mcp_servers ?? {}).filter(([, v]) => v?.enabled !== false).map(([k]) => k);
        if (inherited.length) {
          if (hidden.length) throw fault('UNSUPPORTED', '无法关闭文本模式的 MCP 服务');
          await rpc.stop();
          return await this.open(account, cwd, true, inherited);
        }
      }
      return rpc;
    } catch (e) { await rpc.stop(); throw e; }
  }

  async acquire(account: DriverAccount, cwd: string, purpose: 'chat' | 'text' | 'delegate' | 'probe') {
    if (purpose === 'chat') {
      const rpc = await this.open(account, cwd);
      return { rpc, release: async () => rpc.stop() };
    }
    const key = JSON.stringify([account.accountId, account.home, cwd, purpose]);
    const group = this.groups.get(key) ?? { account: account.accountId, slots: new Slots(12), workers: [] as Worker[] };
    this.groups.set(key, group);
    const give = await group.slots.take();
    if (this.groups.get(key) !== group) { give(); throw fault('CANCELLED', '进程池已关闭'); }
    let worker = group.workers.find(w => !w.retired && w.refs < 4);
    const created = !worker;
    if (!worker) {
      worker = { refs: 0, ready: this.open(account, cwd, purpose === 'text') };
      group.workers.push(worker);
    }
    clearTimeout(worker.timer);
    worker.refs++;
    const remove = () => {
      clearTimeout(worker.timer);
      group.workers = group.workers.filter(w => w !== worker);
      if (!group.workers.length && group.slots.empty && this.groups.get(key) === group) this.groups.delete(key);
    };
    try {
      const rpc = await worker.ready;
      if (created) void rpc.proc.exited.then(() => {
        worker.retired = true;
        if (worker.refs === 0) remove();
      }, () => { worker.retired = true; });
      if (rpc.closed || this.groups.get(key) !== group) throw fault('ENGINE_UNAVAILABLE', '进程已退出');
      let returned = false;
      return { rpc, release: async (force = false) => {
        if (returned) return;
        returned = true;
        if (force || rpc.closed) worker.retired = true;
        give();
        if (--worker.refs) return;
        if (worker.retired || this.groups.get(key) !== group) {
          remove();
          await rpc.stop();
        } else {
          worker.timer = setTimeout(() => {
            remove();
            void rpc.stop();
          }, this.idleMs ?? (group.workers.length > 1 ? 120000 : 600000));
          worker.timer.unref();
        }
      } };
    } catch (e) { give(); remove(); throw e; }
  }

  async release(accountId?: string) {
    const stops: Promise<unknown>[] = [];
    for (const [key, g] of this.groups) {
      if (accountId && g.account !== accountId) continue;
      this.groups.delete(key);
      g.slots.cancel();
      for (const w of g.workers) {
        clearTimeout(w.timer);
        stops.push(w.ready.then(r => r.stop(), () => {}));
      }
    }
    for (const [rpc, id] of this.all) if (!accountId || accountId === id) stops.push(rpc.stop());
    await Promise.all(stops);
    if (accountId) this.rates.delete(accountId);
    else this.rates.clear();
  }
}
