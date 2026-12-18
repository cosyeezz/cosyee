import type { Duplex } from 'node:stream';

/** 宿主与 VM guest 之间运载 Namespace mihomo 字节流的 Link 流名。 */
export const TUNNEL_STREAM = 'egress.namespace';
/** guest 连接 mihomo 成功后写入的 1 字节确认，不属于用户数据。 */
export const TUNNEL_ACK = 0;
/** 单条 Link 的并发流默认上限，与 Link 自身的 256 条一致。 */
export const TUNNEL_MAX_STREAMS = 256;
export const TUNNEL_OPEN_TIMEOUT_MS = 10_000;

const NAMESPACE_ID = /^[a-zA-Z0-9_-]{1,128}$/;

/** 宿主打开流时唯一允许的目标描述：只能是 Namespace 标识，不接受 host:port。 */
export interface TunnelTarget {
  namespaceId: string;
}

export function validNamespaceId(value: unknown): value is string {
  return typeof value === 'string' && NAMESPACE_ID.test(value);
}

/** 严格校验目标：对象必须只含 namespaceId 一个字段，多余字段视为越权目标。 */
export function parseTunnelTarget(meta: unknown): TunnelTarget | null {
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return null;
  const keys = Object.keys(meta);
  if (keys.length !== 1 || keys[0] !== 'namespaceId') return null;
  const namespaceId = (meta as { namespaceId?: unknown }).namespaceId;
  return validNamespaceId(namespaceId) ? { namespaceId } : null;
}

/** guest 侧白名单里的一个目标：指定 Namespace 的 mihomo 回环入站。 */
export interface MihomoUpstream {
  /** 目标 Namespace 的 netns；guest 已在其中时省略，直接连 127.0.0.1。 */
  netns?: string;
  host: '127.0.0.1';
  port: number;
}

const NETNS = /^\/(?:proc\/[1-9]\d*\/ns\/net|run\/netns\/[a-zA-Z0-9_.-]+)$/;

export function validNetnsPath(value: unknown): value is string {
  if (typeof value !== 'string' || !NETNS.test(value)) return false;
  return !value.split('/').some(part => part === '.' || part === '..');
}

/** 只能指向回环上的 mihomo 入站，不能配置成任意远程主机。 */
export function parseUpstream(value: unknown): MihomoUpstream | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  if (Object.keys(row).some(key => key !== 'host' && key !== 'port' && key !== 'netns')) return null;
  if (row.port === undefined || typeof row.port !== 'number' || !Number.isInteger(row.port) ||
      row.port < 1 || row.port > 65535) return null;
  const host = row.host === undefined ? '127.0.0.1' : row.host;
  if (host !== '127.0.0.1') return null;
  if (row.netns !== undefined && !validNetnsPath(row.netns)) return null;
  return row.netns === undefined
    ? { host, port: row.port }
    : { host, port: row.port, netns: row.netns };
}

export interface NamespaceTunnelOptions {
  /** 白名单：只有表里的 namespaceId 才能打开流；值描述对应的 mihomo 入站。 */
  namespaces: ReadonlyMap<string, MihomoUpstream> | Readonly<Record<string, MihomoUpstream>>;
  /** 测试或后续接线可替换拨号实现；默认按上游直连或经 nsenter 进入 netns。 */
  dial?: (upstream: MihomoUpstream, signal: AbortSignal) => Promise<Duplex>;
  /** 并发流上限，默认 256，不得超过 Link 的 256。 */
  maxStreams?: number;
}
