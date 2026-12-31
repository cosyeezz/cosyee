import { createHmac } from 'node:crypto';
import { createSocket, type Socket } from 'node:dgram';
import { isIPv4 } from 'node:net';
import { setTimeout as wait } from 'node:timers/promises';
import { onProxyRuntimeChange } from '../proxy/runtime.js';
import { isNetcheckBlockedByProxy, type TsNetmap } from './cli.js';
import { addrClass } from './diagnose.js';
import { discoverMapping } from './directStun.js';

export function validPorts(value: unknown): value is number[] {
  return Array.isArray(value) && value.length > 0 && value.length <= 3 && new Set(value).size === value.length
    && value.every(p => Number.isInteger(p) && p >= 10240 && p <= 65535);
}

function publicV4(ip: string) {
  if (!isIPv4(ip) || addrClass(ip) !== 'public') return false;
  const [a, b, c] = ip.split('.').map(Number);
  return a > 0 && a < 224 && !(a === 192 && ((b === 0 && (c === 0 || c === 2)) || (b === 88 && c === 99)))
    && !(a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) && !(a === 203 && b === 0 && c === 113);
}

function candidates(endpoints: string[] = []) {
  const result = new Set<string>();
  for (const ep of endpoints) {
    const m = /^([\d.]{7,15}):([1-9]\d{0,4})$/.exec(ep);
    if (m && +m[2] <= 65535 && publicV4(m[1])) result.add(m[1]);
    if (result.size === 6) break;
  }
  return [...result];
}

export function targets(map: TsNetmap, self: string, peer: string) {
  if (!self || !peer || self === peer || map.SelfNode?.StableID !== self) throw new Error('本机网络身份不符');
  return { self: candidates(map.SelfNode.Endpoints ?? []), peer: candidates(map.Peers?.find(p => p.StableID === peer)?.Endpoints ?? []) };
}

type Mapping = { ip: string; port: number };
export interface Observation { local: string; remote: string }
export interface ProbeInput {
  ips: ReturnType<typeof targets>; ports: number[]; adjusting: boolean; signal: AbortSignal;
}
export interface Prepared {
  mapping?: Mapping;
  measure(secret: string, remoteMapping: unknown): Promise<Observation[]>;
  close(): Promise<void>;
}

function checkedMapping(value: unknown, ips: string[]): Mapping {
  const m = value as Mapping;
  if (!m || !ips.includes(m.ip) || !validPorts([m.port])) throw new Error('未获得当前节点的可信 UDP 映射');
  return { ip: m.ip, port: m.port };
}

/** 非调整端在同一 socket 上做 STUN 和挑战；只有调整端需要保端口。双方都不向报文指定的地址发包。 */
export async function prepareUdp({ ips, ports, adjusting, signal }: ProbeInput): Promise<Prepared> {
  const stop = new AbortController();
  const limit = AbortSignal.any([signal, stop.signal, AbortSignal.timeout(15000)]);
  function guard() {
    if (isNetcheckBlockedByProxy()) stop.abort(new Error('启用代理时不允许 UDP 探测'));
    limit.throwIfAborted();
  }
  const off = onProxyRuntimeChange(rt => { if (rt.mode !== 'off') stop.abort(new Error('代理已启用')); });
  const sockets = new Map<number, Socket>();
  let closing: Promise<void> | undefined;
  function close() {
    limit.removeEventListener('abort', close);
    off();
    stop.abort();
    return closing ??= Promise.all([...sockets.values()].map(s => new Promise<void>(done => {
      try { s.close(done); } catch { done(); }
    }))).then(() => undefined);
  }
  limit.addEventListener('abort', close, { once: true });
  try {
    guard();
    if (!validPorts(ports) || !ips.peer.length || !ips.self.length) throw new Error('缺少双方公网候选');
    await Promise.all((adjusting ? ports : [0]).map(port => new Promise<void>(resolve => {
      const socket = createSocket('udp4');
      sockets.set(port, socket);
      socket.on('error', () => {
        sockets.delete(port);
        try { socket.close(); } catch { /* bind 失败 */ }
        resolve();
      });
      socket.once('close', resolve);
      socket.bind({ port, exclusive: true }, resolve);
    })));
    guard();
    if (!sockets.size) throw new Error('临时 UDP 端口不可用');
    const mapping = adjusting ? undefined : checkedMapping(await discoverMapping(sockets.get(0)!, limit), ips.self);
    guard();
    async function measure(secret: string, remoteMapping: unknown) {
      const observations: Observation[] = [];
      try {
        guard();
        const mapped = mapping ?? checkedMapping(remoteMapping, ips.peer);
        const mappedEndpoint = `${mapped.ip}:${mapped.port}`;
        const sends: (() => void)[] = [];
        for (const port of ports) {
          const socket = sockets.get(adjusting ? port : 0);
          if (!socket) continue;
          // MAC 覆盖方向、两端端口与实收 IP，旧任务、反射或其他端口的应答不能复用。
          const mac = (role: boolean, seen = '') => createHmac('sha256', secret).update(`direct:1:${role}:${port}:${mappedEndpoint}:${seen}`).digest();
          const hello = mac(adjusting);
          const incoming = mac(!adjusting);
          const answers = (adjusting ? ips.self : [mapped.ip]).map(ip => ({ ip, packet: mac(!adjusting, ip) }));
          const received = new Map<string, number>();
          const targets = adjusting ? [mapped.ip] : ips.peer;
          const remotePort = adjusting ? mapped.port : port;
          socket.on('message', (packet, source) => {
            if (limit.aborted || isNetcheckBlockedByProxy() || packet.length !== 32 || source.port !== remotePort || !targets.includes(source.address)) return;
            const ip = source.address;
            if (packet.equals(incoming)) {
              const count = received.get(ip) ?? 0;
              if (count >= 4) return;
              received.set(ip, count + 1);
              socket.send(mac(adjusting, ip), remotePort, ip);
            } else {
              const seen = answers.find(a => a.packet.equals(packet));
              const remote = `${ip}:${remotePort}`;
              const local = `${seen?.ip}:${adjusting ? port : mapped.port}`;
              if (!seen || !received.has(ip) || observations.some(r => r.remote === remote && r.local === local)) return;
              observations.push({ local, remote });
            }
          });
          sends.push(() => { for (const ip of targets) socket.send(hello, remotePort, ip); });
        }
        for (let round = 0; round < 8; round++) {
          guard();
          for (const send of sends) send();
          await wait(250, undefined, { signal: limit });
        }
        guard();
        return observations;
      } finally { await close(); }
    }
    return { mapping, measure, close };
  } catch (e) { await close(); throw e; }
}
