import { execFile } from 'node:child_process';
import fs from 'node:fs';
import { networkInterfaces } from 'node:os';
import path from 'node:path';
import type { NetBypassAutoOff, NetcheckInfo } from '@cosyee/shared';
import { readBypassTunState, readNetcheck, rebindOrRestartTailscale, supportsBypassTun, writeBypassTunFile } from './cli.js';

const NETCHECK_TTL_MS = 5 * 60_000;
const GATEWAY_TTL_MS = 30_000;

type BypassState = { mode: 'manual' } | ({ mode: 'auto'; network: string } & NetBypassAutoOff);

export interface NetworkProbeOptions {
  netcheck?: () => Promise<NetcheckInfo | null>;
  networkKey?: () => string | Promise<string>;
  readBypassTun?: () => boolean | null;
  applyBypassTun?: (enabled: boolean) => Promise<void>;
}

function windowsGateways(): Promise<string | null> {
  return new Promise((resolve) => {
    execFile('route.exe', ['print', '-4'], { windowsHide: true, timeout: 3000 }, (err, stdout) => {
      if (err) return resolve(null);
      const rows = [...stdout.matchAll(/^[ \t]*0\.0\.0\.0[ \t]+0\.0\.0\.0[ \t]+(\S+)[ \t]+(\d+\.\d+\.\d+\.\d+)[ \t]+\d+[ \t]*\r?$/gm)];
      resolve(rows.map((row) => `${row[1]}@${row[2]}`).sort().join(','));
    });
  });
}

function udpWorks(info: NetcheckInfo | null): boolean {
  return !!info?.udp && !!info.ipv4;
}

export class NetworkProbe {
  private readonly file: string;
  private readonly check: () => Promise<NetcheckInfo | null>;
  private readonly readBypass: () => boolean | null;
  private readonly apply: (enabled: boolean) => Promise<void>;
  private gates = { at: -Infinity, value: '' };
  private state: BypassState | null;
  private sample: { at: number; network: string; info: NetcheckInfo | null } | null = null;
  private attemptedNetwork: string | null = null;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(dataHome: string, private readonly now: () => number, private readonly opts: NetworkProbeOptions) {
    this.file = path.join(dataHome, 'tailnet', 'bypass-tun.json');
    this.check = opts.netcheck ?? (() => readNetcheck(this.now()));
    this.readBypass = opts.readBypassTun ?? (() => readBypassTunState());
    this.apply = opts.applyBypassTun ?? (async (enabled) => {
      writeBypassTunFile(enabled);
      await rebindOrRestartTailscale();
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

  private async networkKey(): Promise<string> {
    if (this.opts.networkKey) return this.opts.networkKey();
    const interfaces = Object.entries(networkInterfaces()).flatMap(([name, addrs]) =>
      (addrs ?? []).filter((a) => !a.internal && a.family === 'IPv4' && !/^tailscale/i.test(name))
        .map((a) => `${name}:${a.cidr ?? a.address}`),
    );
    if (process.platform === 'win32' && this.now() - this.gates.at >= GATEWAY_TTL_MS) {
      this.gates = { at: this.now(), value: await windowsGateways() ?? this.gates.value };
    }
    return JSON.stringify([interfaces.sort(), this.gates.value]);
  }

  private serialize<T>(work: () => Promise<T>): Promise<T> {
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
        this.attemptedNetwork = null;
      }
    });
  }

  private async recover(network: string, info: NetcheckInfo | null, enabled: boolean): Promise<NetcheckInfo | null> {
    const previous = this.state;
    const retry = !enabled && previous?.mode === 'auto' && previous.network !== network ? previous : null;
    const failed = enabled && info && !udpWorks(info) ? info : null;
    if (this.attemptedNetwork === network || (!retry && !failed)) return info;
    this.attemptedNetwork = network;
    try {
      if (retry) {
        await this.apply(true);
        const retried = await this.check();
        if (udpWorks(retried) || (retried && !udpWorks(info))) {
          this.save(null);
          return retried;
        }
        await this.apply(false);
        this.save({ ...retry, network });
        return info;
      }
      const reason = failed?.udp ? '开启绕开代理 TUN 时未取得 IPv4 映射' : '开启绕开代理 TUN 时 UDP 探测失败';
      // 先记下来源，进程退出后也能区分自动关闭与手动关闭。
      this.save({ mode: 'auto', at: this.now(), reason, network });
      await this.apply(false);
      const retest = await this.check();
      if (udpWorks(retest)) return retest;
      await this.apply(true);
      this.save(previous);
      return info;
    } catch (error) {
      // 复测或切换失败时恢复试验前的开关。
      console.warn('绕开代理 TUN 自动回退失败', error);
      if (this.readBypass() !== enabled) await this.apply(enabled);
      this.save(retry ? { ...retry, network } : previous);
      return null;
    }
  }

  observe(version: string, automatic = false): Promise<{
    netcheck: NetcheckInfo | null;
    bypassTun: boolean | null;
    bypassAutoOff: NetBypassAutoOff | null;
  }> {
    return this.serialize(async () => {
      const network = await this.networkKey();
      const now = this.now();
      if (this.sample?.network !== network || now - this.sample.at >= NETCHECK_TTL_MS) {
        const info = await this.check();
        this.sample = { at: this.now(), network, info };
      }
      let bypassTun = this.readBypass();
      if (automatic && bypassTun !== null && supportsBypassTun(version)) {
        if (bypassTun && udpWorks(this.sample.info)) this.attemptedNetwork = null;
        this.sample.info = await this.recover(network, this.sample.info, bypassTun);
        bypassTun = this.readBypass();
      }
      const bypassAutoOff = bypassTun === false && this.state?.mode === 'auto'
        ? { at: this.state.at, reason: this.state.reason } : null;
      return { netcheck: this.sample.info, bypassTun, bypassAutoOff };
    });
  }
}
