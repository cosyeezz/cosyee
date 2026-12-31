import { randomBytes } from 'node:crypto';
import type { RemoteInfo, Socket } from 'node:dgram';
import { lookup } from 'node:dns/promises';
import { isIPv4 } from 'node:net';
import { onProxyRuntimeChange } from '../proxy/runtime.js';
import { isNetcheckBlockedByProxy } from './cli.js';
import { addrClass } from './diagnose.js';

const servers = [['stun.cloudflare.com', 3478], ['stun.l.google.com', 19302]] as const;
const cookie = 0x2112a442;
type Mapping = { ip: string; port: number };

// 与 directPeerUdp 的候选地址限制一致，DNS 结果也不能指向内网。
function publicV4(ip: string) {
  if (!isIPv4(ip) || addrClass(ip) !== 'public') return false;
  const [a, b, c] = ip.split('.').map(Number);
  return a > 0 && a < 224 && !(a === 192 && ((b === 0 && (c === 0 || c === 2)) || (b === 88 && c === 99)))
    && !(a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) && !(a === 203 && b === 0 && c === 113);
}

function parseReply(packet: Buffer, transaction: Buffer): Mapping | undefined {
  if (packet.length < 20 || packet.length % 4 || packet.readUInt16BE(0) !== 0x0101
    || packet.readUInt16BE(2) !== packet.length - 20 || packet.readUInt32BE(4) !== cookie
    || !packet.subarray(8, 20).equals(transaction)) return;

  // 即使已找到映射，也要验证余下属性及其四字节对齐边界。
  let mapping: Mapping | undefined;
  for (let offset = 20; offset < packet.length;) {
    const type = packet.readUInt16BE(offset);
    const length = packet.readUInt16BE(offset + 2);
    const start = offset + 4;
    offset = start + ((length + 3) & ~3);
    if (offset > packet.length) return;
    if (type !== 0x0020) continue;
    if (mapping || length !== 8 || packet.readUInt16BE(start) !== 1) return;
    const port = packet.readUInt16BE(start + 2) ^ (cookie >>> 16);
    const address = packet.readUInt32BE(start + 4) ^ cookie;
    const ip = [address >>> 24, (address >>> 16) & 255, (address >>> 8) & 255, address & 255].join('.');
    if (!port || !publicV4(ip)) return;
    mapping = { ip, port };
  }
  return mapping;
}

export async function discoverMapping(socket: Socket, signal: AbortSignal): Promise<Mapping> {
  signal.throwIfAborted();
  if (isNetcheckBlockedByProxy()) throw new Error('代理已启用，禁止 STUN 探测');
  if (socket.address().family !== 'IPv4') throw new Error('STUN 需要已绑定的 UDP4 socket');

  return new Promise((resolve, reject) => {
    const pending = new Map<string, Buffer>();
    let done = false;
    let failed = 0;
    const timer = setTimeout(() => finish(new Error('STUN 探测超时')), 2500);
    const off = onProxyRuntimeChange(rt => { if (rt.mode !== 'off') blocked(); });
    // 环境变量变化没有运行时事件，DNS 或回包一直挂起时也要终止。
    const envCheck = setInterval(blocked, 200);
    const abort = () => finish(signal.reason);
    const closed = () => finish(new Error('STUN socket 已关闭'));
    function finish(error: unknown, mapping?: Mapping) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearInterval(envCheck);
      off();
      signal.removeEventListener('abort', abort);
      socket.off('message', receive);
      socket.off('error', finish);
      socket.off('close', closed);
      if (mapping) resolve(mapping); else reject(error);
    }
    function blocked() {
      if (!done && isNetcheckBlockedByProxy()) finish(new Error('代理已启用，禁止 STUN 探测'));
      return done;
    }
    function receive(packet: Buffer, source: RemoteInfo) {
      const transaction = pending.get(`${source.address}:${source.port}`);
      if (!transaction || source.family !== 'IPv4' || blocked()) return;
      const mapping = parseReply(packet, transaction);
      if (mapping) finish(null, mapping);
    }
    signal.addEventListener('abort', abort, { once: true });
    socket.on('message', receive);
    socket.on('error', finish);
    socket.on('close', closed);

    for (const [host, port] of servers) {
      if (blocked()) break;
      // 固定本次解析的地址，避免 send 再次解析；迟到的 DNS 结果不能触发发包。
      void lookup(host, { family: 4 }).then(({ address }) => {
        if (blocked()) return;
        if (!publicV4(address)) throw new Error('STUN 服务地址非公网 IPv4');
        const packet = Buffer.alloc(20);
        packet.writeUInt16BE(1);
        packet.writeUInt32BE(cookie, 4);
        const transaction = randomBytes(12);
        transaction.copy(packet, 8);
        const key = `${address}:${port}`;
        pending.set(key, transaction);
        socket.send(packet, port, address, error => {
          if (error) {
            pending.delete(key);
            fail(error);
          }
        });
      }).catch(fail);
    }
    function fail(error: unknown) {
      if (++failed === servers.length) finish(error);
    }
  });
}
