// 直连白名单匹配：CIDR（IPv4 / IPv6）与域名后缀。网关、全局 dispatcher、Chrome 参数共用。
import { DEFAULT_DIRECT_DOMAINS } from '@cosyee/shared';
import net from 'node:net';

interface Cidr {
  v6: boolean;
  bits: bigint;
  mask: bigint;
}

function ipv4ToBig(ip: string): bigint | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let n = 0n;
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null;
    const v = Number(p);
    if (v > 255) return null;
    n = (n << 8n) | BigInt(v);
  }
  return n;
}

function ipv6ToBig(ip: string): bigint | null {
  let s = ip.toLowerCase();
  const pct = s.indexOf('%');
  if (pct >= 0) s = s.slice(0, pct);
  // 末尾内嵌 IPv4（::ffff:1.2.3.4）
  const m = /^(.*:)(\d+\.\d+\.\d+\.\d+)$/.exec(s);
  if (m) {
    const v4 = ipv4ToBig(m[2]!);
    if (v4 === null) return null;
    s = `${m[1]}${((v4 >> 16n) & 0xffffn).toString(16)}:${(v4 & 0xffffn).toString(16)}`;
  }
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const fill = halves.length === 2 ? 8 - head.length - tail.length : 0;
  if (fill < 0 || (halves.length === 1 && head.length !== 8)) return null;
  const groups = [...head, ...Array<string>(fill).fill('0'), ...tail];
  if (groups.length !== 8) return null;
  let n = 0n;
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
    n = (n << 16n) | BigInt(parseInt(g, 16));
  }
  return n;
}

/** 解析 CIDR（`a.b.c.d/n`、`x::/n`，或不带前缀的单个地址）；不合法返回 null */
export function parseCidr(raw: string): Cidr | null {
  const s = raw.trim();
  const [addr, len, extra] = s.split('/');
  if (!addr || extra !== undefined || (len !== undefined && !/^\d+$/.test(len))) return null;
  const kind = net.isIP(addr);
  if (!kind) return null;
  const v6 = kind === 6;
  const total = v6 ? 128 : 32;
  const prefix = len === undefined ? total : Number(len);
  if (!Number.isInteger(prefix) || prefix < 0 || prefix > total) return null;
  const bits = v6 ? ipv6ToBig(addr) : ipv4ToBig(addr);
  if (bits === null) return null;
  const all = (1n << BigInt(total)) - 1n;
  const mask = prefix === 0 ? 0n : (all << BigInt(total - prefix)) & all;
  return { v6, bits: bits & mask, mask };
}

export function isValidCidr(raw: string): boolean {
  return parseCidr(raw) !== null;
}

/** 规范化域名后缀：小写、去首尾空白与末尾点；`*.x` → `.x`；不合法返回 null */
export function normalizeDomain(raw: string): string | null {
  let s = raw.trim().toLowerCase().replace(/\.+$/, '');
  if (s.startsWith('*.')) s = s.slice(1);
  if (!s || s === '.') return null;
  if (!/^\.?[a-z0-9_-]+(\.[a-z0-9_-]+)*$/.test(s)) return null;
  return s;
}

export interface DirectMatcher {
  /** host 为 IP 或域名（可带 IPv6 方括号）；命中白名单返回 true */
  match(host: string): boolean;
}

export function createDirectMatcher(cidrs: readonly string[], domains: readonly string[]): DirectMatcher {
  const nets = cidrs.map(parseCidr).filter((c): c is Cidr => c !== null);
  const doms = domains.map(normalizeDomain).filter((d): d is string => d !== null).map((d) => d.replace(/^\./, ''));
  return {
    match(host: string): boolean {
      const h = host.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
      if (!h) return false;
      const kind = net.isIP(h);
      if (kind) {
        let v6 = kind === 6;
        let bits = v6 ? ipv6ToBig(h) : ipv4ToBig(h);
        if (bits === null) return false;
        // 映射地址仅额外接受精确的 IPv6 /128，普通网段仍按 IPv4 匹配。
        if (v6 && bits >> 32n === 0xffffn) {
          if (nets.some(c => c.v6 && c.mask === (1n << 128n) - 1n && c.bits === bits)) return true;
          v6 = false;
          bits &= 0xffffffffn;
        }
        return nets.some((c) => c.v6 === v6 && (bits! & c.mask) === c.bits);
      }
      return doms.some((d) => h === d || h.endsWith(`.${d}`));
    },
  };
}

/** NO_PROXY 值：CIDR + 域名后缀（`.x` 形式），逗号分隔 */
export function noProxyValue(cidrs: readonly string[], domains: readonly string[]): string {
  const out = new Set<string>();
  for (const c of cidrs) if (isValidCidr(c)) out.add(c.trim());
  for (const d of domains) {
    if (!DEFAULT_DIRECT_DOMAINS.includes(d)) continue;
    const n = normalizeDomain(d);
    if (!n) continue;
    const bare = n.replace(/^\./, '');
    out.add(bare);
    if (bare.includes('.') || n.startsWith('.')) out.add(`.${bare}`);
  }
  // 常见工具只认字面主机名，补上回环
  out.add('127.0.0.1');
  out.add('::1');
  return [...out].join(',');
}

/** 从 `host:port`、`[v6]:port` 拆出主机和端口 */
export function splitHostPort(s: string, defPort: number): { host: string; port: number } | null {
  const m = /^\[([^\]]+)\](?::(\d+))?$/.exec(s) ?? /^([^:]+)(?::(\d+))?$/.exec(s);
  if (!m) return null;
  const port = m[2] ? Number(m[2]) : defPort;
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return null;
  return { host: m[1]!, port };
}
