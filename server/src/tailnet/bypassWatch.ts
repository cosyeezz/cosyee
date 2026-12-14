import { execFile } from 'node:child_process';
import fs from 'node:fs';
import { networkInterfaces } from 'node:os';
import path from 'node:path';
import type { NetBypassAutoOff, NetcheckInfo } from '@cosyee/shared';
import { getProxyRuntime } from '../proxy/runtime.js';
import { hasProxyEnv, readBypassTunState, readNetcheck, rebindTailscale, supportsBypassTun, writeBypassTunFile } from './cli.js';

const NETCHECK_TTL_MS = 5 * 60_000;
const GATEWAY_TTL_MS = 30_000;

type BypassState = { mode: 'manual' } | ({ mode: 'auto'; network: string } & NetBypassAutoOff);

export interface NetworkProbeOptions {
  netcheck?: () => Promise<NetcheckInfo | null>;
  networkKey?: () => string | Promise<string>;
  readBypassTun?: () => boolean | null;
  applyBypassTun?: (enabled: boolean) => Promise<void>;
}

function windowsGateways(physical: Map<string, string>): Promise<string | null> {
  return new Promise((resolve) => {
    execFile('route.exe', ['print', '-4'], { windowsHide: true, timeout: 3000 }, (err, stdout) => {
      if (err) return resolve(null);
      const rows = [...stdout.matchAll(/^[ \t]*0\.0\.0\.0[ \t]+0\.0\.0\.0[ \t]+(\S+)[ \t]+(\d+\.\d+\.\d+\.\d+)[ \t]+\d+[ \t]*\r?$/gm)];
      execFile('arp.exe', ['-a'], { windowsHide: true, timeout: 3000 }, (_, arp) => {
        const macs = new Map([...arp.matchAll(/^\s*([\d.]+)\s+([\da-f-]{17})\s/gim)].map((m) => [m[1], m[2]]));
        resolve(rows.filter((row) => physical.has(row[2]!)).map((row) => {
          const mac = macs.get(row[1]);
          return `${row[1]}@${mac ? physical.get(row[2]!) : row[2]}#${mac ?? ''}`;
        }).sort().join(','));
      });
    });
  });
}

export class NetworkProbe {
  private readonly file: string;
  private readonly check: () => Promise<NetcheckInfo | null>;
  private readonly readBypass: () => boolean | null;
  private readonly apply: (enabled: boolean) => Promise<void>;
  private gates = { at: -Infinity, value: '' };
  private state: BypassState | null;
  private sample: { at: number; network: string; info: NetcheckInfo | null } | null = null;
  private refreshing = false;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(dataHome: string, private readonly now: () => number, private readonly opts: NetworkProbeOptions) {
    this.file = path.join(dataHome, 'tailnet', 'bypass-tun.json');
    this.check = opts.netcheck ?? (() => readNetcheck(this.now()));
    this.readBypass = opts.readBypassTun ?? (() => readBypassTunState());
    this.apply = opts.applyBypassTun ?? (async (enabled) => {
      writeBypassTunFile(enabled);
      // tailscaled 缓存开关 5 秒，立即重绑可能仍按旧值选网卡。
      await new Promise((resolve) => setTimeout(resolve, 5000));
      await rebindTailscale();
    });
    this.state = this.load();
  }

  private load(): BypassState | null {
    try {
      const state = JSON.parse(fs.readFileSync(this.file, 'utf8')) as BypassState;
      if (state.mode === 'manual') return state;
      if (state.mode === 'auto' && typeof state.network === 'string' && typeof state.at === 'number' && typeof state.reason === 'string') return state;
    } catch {
      /* 尚无记录或记录损坏 */
    }
    return null;
  }

  private save(state: BypassState | null): void {
    if (state) {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const temp = `${this.file}.tmp`;
      fs.writeFileSync(temp, JSON.stringify(state) + '\n');
      fs.renameSync(temp, this.file);
    } else {
      fs.rmSync(this.file, { force: true });
    }
    this.state = state;
  }

  async networkKey(): Promise<string> {
    if (this.opts.networkKey) return this.opts.networkKey();
    const physical = new Map<string, string>();
    for (const [name, addrs] of Object.entries(networkInterfaces())) {
      if (/tailscale|tun|vpn|vethernet|virtualbox|vmware/i.test(name)) continue;
      for (const a of addrs ?? []) {
        if (a.internal || a.family !== 'IPv4') continue;
        const mask = a.netmask.split('.');
        const subnet = a.address.split('.').map((v, i) => Number(v) & Number(mask[i])).join('.');
        physical.set(a.address, `${name}:${subnet}/${a.cidr?.split('/')[1] ?? a.netmask}`);
      }
    }
    if (process.platform === 'win32' && this.now() - this.gates.at >= GATEWAY_TTL_MS) {
      this.gates = { at: this.now(), value: await windowsGateways(physical) ?? this.gates.value };
    }
    // 有网关 MAC 时使用网段，避免 DHCP 续租换地址丢失记忆。
    const interfaces = this.gates.value.match(/#[0-9a-f-]{17}/i) ? [...physical.values()] : [...physical.entries()];
    return JSON.stringify([interfaces.sort(), this.gates.value]);
  }

  serialize<T>(work: () => Promise<T>): Promise<T> {
    const result = this.queue.then(work);
    this.queue = result.catch(() => undefined);
    return result;
  }

  setManual<T>(enabled: boolean, apply: () => Promise<T>): Promise<T> {
    return this.serialize(async () => {
      const previous = this.state;
      this.save(enabled ? null : { mode: 'manual' });
      try {
        return await apply();
      } catch (error) {
        this.save(previous);
        throw error;
      } finally {
        this.sample = null;
      }
    });
  }

  get manual(): boolean {
    return this.state?.mode === 'manual';
  }

  async applyAutomatic(enabled: boolean, network: string): Promise<void> {
    const previous = this.state;
    this.save(enabled ? null : { mode: 'auto', network, at: this.now(), reason: '按直连探测结果调整绕行' });
    try {
      await this.apply(enabled);
    } catch (error) {
      this.save(previous);
      if (!this.opts.applyBypassTun) writeBypassTunFile(!enabled);
      throw error;
    } finally {
      this.sample = null;
    }
  }

  // 慢速 CLI 不占用手动切换的串行队列。
  refresh(): void {
    if (!this.canProbe()) {
      this.sample = null;
      return;
    }
    if (this.refreshing) return;
    this.refreshing = true;
    void this.networkKey().then(async (network) => {
      if (this.sample?.network === network && this.now() - this.sample.at < NETCHECK_TTL_MS) return;
      this.sample = null;
      const state = this.state;
      const info = await this.check();
      if (state === this.state && this.canProbe()) this.sample = { at: this.now(), network, info };
    }).catch(() => undefined).finally(() => { this.refreshing = false; });
  }

  private canProbe(): boolean {
    // 测试中的服务实例只能使用注入的探测器，不能调用宿主机的真实 CLI。
    if (getProxyRuntime().mode !== 'off') return false;
    if (this.opts.netcheck) return true;
    return !process.env.VITEST && !hasProxyEnv(process.env);
  }

  cached(network: string): NetcheckInfo | null {
    return this.canProbe() && this.sample?.network === network ? this.sample.info : null;
  }

  observe(version: string) {
    const bypassTun = supportsBypassTun(version) ? this.readBypass() : null;
    const bypassAutoOff = bypassTun === false && this.state?.mode === 'auto'
      ? { at: this.state.at, reason: this.state.reason } : null;
    return { netcheck: this.canProbe() ? this.sample?.info ?? null : null, bypassTun, bypassAutoOff };
  }
}
