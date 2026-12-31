import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { regionOf } from './region.js';
import { isIP } from 'node:net';
import path from 'node:path';
import type { TopologyNode, TopologySubscription } from '@cosyee/shared';
import { parse as parseYaml } from 'yaml';
import { parseSubscription } from './subscription.js';
import { fault } from '../engine/contract.js';

export type ProxySpec = Record<string, unknown> & { type: string; server: string; port: number };
export interface NodeEntry {
  id: string;
  name: string;
  source: TopologyNode['source'];
  subscriptionId?: string;
  proxy: ProxySpec;
  stale?: boolean;
  /** 迁移冲突时保留订阅解析器生成的原始标识，刷新仍能匹配。 */
  feedId?: string;
}
export interface Subscription extends TopologySubscription {
  url?: string;
  legacyId?: string;
  feedId?: string;
}

const protocols = new Set(['socks5', 'http', 'ss', 'ssr', 'vmess', 'vless', 'trojan', 'hysteria', 'hysteria2', 'tuic', 'snell', 'anytls']);
const maxBody = 4 * 1024 * 1024;
export const maxNodes = 4096;

export function validId(id: unknown): asserts id is string {
  if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(id)) throw fault('INVALID_ARGUMENT', '标识无效');
}

export function label(name: unknown) {
  if (typeof name !== 'string' || !name.trim() || name.length > 128 || /[\x00-\x1f]|:\/\//.test(name)) {
    throw fault('INVALID_ARGUMENT', '请填写有效名称');
  }
  return name.trim();
}

function invalidNode(): never {
  throw fault('INVALID_ARGUMENT', '节点格式或协议不支持');
}

// 只取一个出站。绝不合并订阅中的规则、监听器、控制器或另一层拨号代理。
export function proxySpec(input: unknown): ProxySpec {
  const p = input as ProxySpec;
  if (!p || !protocols.has(p.type) || !Number.isInteger(p.port) || p.port < 1 || p.port > 65535 ||
      typeof p.server !== 'string' || (!isIP(p.server) && !/^[a-zA-Z0-9][a-zA-Z0-9.-]{0,252}$/.test(p.server))) invalidNode();
  const proxy: ProxySpec = { type: p.type, server: p.server, port: p.port };
  for (const key of [
    'username', 'password', 'uuid', 'cipher', 'alterId', 'flow', 'udp', 'tls', 'sni', 'servername', 'alpn',
    'client-fingerprint', 'skip-cert-verify', 'network', 'ws-opts', 'grpc-opts', 'h2-opts', 'http-opts', 'reality-opts',
    'obfs', 'obfs-password', 'obfs-param', 'protocol', 'protocol-param', 'congestion-controller', 'auth-str',
    'up', 'down', 'ports', 'token', 'psk', 'version', 'plugin', 'plugin-opts', 'udp-relay-mode', 'disable-sni',
  ]) {
    if (Object.hasOwn(p, key)) proxy[key] = p[key];
  }
  if (JSON.stringify(proxy).length > 32_768) invalidNode();
  return proxy;
}

// 常见结构词不作为凭据片段，避免订阅 URL 的路径/查询词误伤节点显示名。
const commonUrlWords = new Set([
  'client', 'clients', 'subscribe', 'subscription', 'subscriptions', 'server', 'servers',
  'config', 'configs', 'profile', 'profiles', 'update', 'download', 'downloads', 'static',
  'assets', 'public', 'share', 'remote', 'redirect', 'preview', 'default', 'premium',
  'global', 'direct', 'auto', 'fallback', 'select', 'node', 'nodes', 'proxy', 'proxies',
  'clash', 'meta', 'token', 'tokens', 'password', 'secret', 'uuid', 'auth', 'login',
  'index', 'json', 'yaml', 'html', 'file', 'files', 'data', 'info', 'status', 'health',
  'test', 'check', 'link', 'links', 'api', 'feed', 'port', 'host', 'hosts', 'domain',
]);
const sensitiveQueryKey = /^(?:access[_-]?token|refresh[_-]?token|token|api[_-]?key|key|password|passwd|pass|secret|uuid|auth|authorization|sub|subscription)$/i;

function decodePart(part: string) {
  try { return decodeURIComponent(part); } catch { return part; }
}

function credentialLike(value: string) {
  return value.length >= 6 && !commonUrlWords.has(value.toLowerCase());
}

function explicitCredential(value: string) {
  return value.length >= 6;
}

function escapeRegExp(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function urlFragments(url: string): string[] {
  const found = new Set<string>();
  try {
    const parts = new URL(url, 'https://relative.invalid');
    const addForms = (raw: string, decoded: string) => {
      if (raw) found.add(raw);
      if (decoded) found.add(decoded);
    };
    const addGeneral = (raw: string) => {
      const value = decodePart(raw);
      if (credentialLike(value)) addForms(raw, value);
    };
    const addExplicit = (raw: string) => {
      const value = decodePart(raw);
      if (explicitCredential(value)) addForms(raw, value);
    };
    addExplicit(parts.username);
    addExplicit(parts.password);
    for (const segment of parts.pathname.split('/')) addGeneral(segment);
    const hashAt = url.indexOf('#');
    const beforeHash = hashAt >= 0 ? url.slice(0, hashAt) : url;
    const queryAt = beforeHash.indexOf('?');
    const rawQuery = queryAt >= 0 ? beforeHash.slice(queryAt + 1) : parts.search.slice(1);
    const decodeQuery = (raw: string) => decodePart(raw.replace(/\+/g, ' '));
    for (const pair of rawQuery.split('&')) {
      if (!pair) continue;
      const eq = pair.indexOf('=');
      const rawKey = eq >= 0 ? pair.slice(0, eq) : pair;
      const rawValue = eq >= 0 ? pair.slice(eq + 1) : '';
      const key = decodeQuery(rawKey);
      const value = decodeQuery(rawValue);
      if (sensitiveQueryKey.test(key)) {
        // 敏感键下长度 ≥ 3 的值视为凭据（忽略 token=1 这类单字符）。
        if (value.length >= 3) addForms(rawValue, value);
      } else if (credentialLike(value)) {
        addForms(rawValue, value);
      }
    }
    addExplicit(parts.hash.slice(1));
  } catch { /* 非法 URL 只按整串与字段值判断 */ }
  return [...found];
}

function secretFragments(value: string, proxy?: ProxySpec | ProxySpec[], url?: string) {
  const fragments = new Set<string>();
  if (url) {
    if (value.includes(url) && url.length >= 6) fragments.add(url);
    for (const part of urlFragments(url)) if (value.includes(part)) fragments.add(part);
  }
  const collect = (v: unknown, key?: string) => {
    if (typeof v === 'string') {
      if (key && /^(username|password|passwd|pass|uuid|token|auth-str|psk|obfs-password|secret|private-key)$/i.test(key) &&
          explicitCredential(v) && value.includes(v)) {
        fragments.add(v);
      }
    } else if (Array.isArray(v)) for (const item of v) collect(item);
    else if (v && typeof v === 'object') for (const [k, val] of Object.entries(v)) collect(val, k);
  };
  for (const item of Array.isArray(proxy) ? proxy : proxy ? [proxy] : []) collect(item);
  return [...fragments].sort((a, b) => b.length - a.length);
}

function redact(value: string, proxy?: ProxySpec | ProxySpec[], url?: string) {
  const fragments = secretFragments(value, proxy, url);
  if (!fragments.length) return value;
  const pattern = new RegExp(fragments.map(escapeRegExp).join('|'), 'g');
  return value.replace(pattern, '***');
}

function containsSecret(value: string, proxy?: ProxySpec | ProxySpec[], url?: string) {
  return secretFragments(value, proxy, url).length > 0;
}

function display(name: unknown, fallback: string, proxy?: ProxySpec | ProxySpec[], url?: string) {
  try {
    return redact(label(name), proxy, url);
  } catch {
    return fallback;
  }
}

// 页面边界只投影契约字段。不能将上游原文、解析器的错误、配置对象透传给页面。
export function publicNode(n: NodeEntry): TopologyNode {
  const { server, port, type } = n.proxy;
  const address = (isIP(server) === 6 ? '[' + server + ']' : server) + ':' + port;
  return {
    id: n.id, name: display(n.name, type, n.proxy), source: n.source, protocol: type,
    address, subscriptionId: n.subscriptionId, state: 'unknown', region: regionOf(n.name),
  };
}

export function publicSubscription(s: Subscription): TopologySubscription {
  return {
    id: s.id, name: display(s.name, '订阅', undefined, s.url), nodeCount: s.nodeCount, updatedAt: s.updatedAt,
    expiresAt: s.expiresAt, usedBytes: s.usedBytes, totalBytes: s.totalBytes,
  };
}

function socks(uri: string) {
  const u = new URL(uri);
  return {
    type: 'socks5', server: u.hostname.replace(/^\[|\]$/g, ''), port: Number(u.port), udp: true,
    username: decodeURIComponent(u.username), password: decodeURIComponent(u.password),
    name: decodeURIComponent(u.hash.slice(1)),
  };
}

function hash(text: string) {
  return createHash('sha256').update(text).digest('hex').slice(0, 24);
}

export function parseNodes(subId: string, raw: string, source: NodeEntry['source'], url?: string): NodeEntry[] {
  if (!raw || typeof raw !== 'string' || Buffer.byteLength(raw) > maxBody) invalidNode();
  try {
    const text = raw.trim();
    let rows: unknown[];
    if (/^socks5?:\/\//i.test(text) && !text.includes('\n')) rows = [socks(text)];
    else if (/^\s*proxies\s*:/m.test(text) || /^(?:- |[{\[]|\w[\w-]*:\s)/.test(text) && !text.includes('"outbounds"')) {
      const data = parseYaml(text, { maxAliasCount: 0 });
      rows = Array.isArray(data) ? data : data.proxies ?? [data];
    } else {
      rows = parseSubscription(subId, text).nodes.map(n => n.mihomo);
    }
    const result = new Map<string, NodeEntry>();
    for (const row of rows) {
      if (!row || !protocols.has((row as ProxySpec).type)) continue;
      const proxy = proxySpec(row);
      const name = display((row as ProxySpec).name, proxy.type, proxy, url);
      const id = hash(JSON.stringify([subId, name, proxy.type, proxy.server, proxy.port]));
      if (!result.has(id)) result.set(id, { id, name, proxy, source, subscriptionId: subId });
      if (result.size > maxNodes) invalidNode();
    }
    if (result.size) {
      // 同一份订阅里的凭据也不能出现在其他节点的显示名里。
      const proxies = [...result.values()].map(entry => entry.proxy);
      for (const entry of result.values()) {
        if (containsSecret(entry.name, proxies, url)) entry.name = redact(entry.name, proxies, url);
      }
      return [...result.values()];
    }
  } catch { /* 解析错误可能含整行凭据 */ }
  return invalidNode();
}

export function manualNode(id: string, uri: string, name?: string): NodeEntry {
  const entries = parseNodes(id, uri, 'manual');
  if (entries.length !== 1) invalidNode();
  const first = entries[0];
  return { id, name: name === undefined ? first.name : label(name), proxy: first.proxy, source: 'manual' };
}

export function subscriptionUrl(raw: string) {
  try {
    const url = new URL(raw);
    if (typeof raw === 'string' && raw.length <= 8192 && ['http:', 'https:'].includes(url.protocol)) return raw;
  } catch { /* 不回显 URL */ }
  throw fault('INVALID_ARGUMENT', '订阅地址无效');
}

// 由宿主传入允许拉取订阅的 fetch。不跟随跳转，限制解压后的大小。
export async function downloadSubscription(fetcher: typeof fetch, url: string) {
  try {
    const r = await fetcher(subscriptionUrl(url), { redirect: 'error', signal: AbortSignal.timeout(15_000) });
    if (!r.ok || !r.body) {
      await r.body?.cancel();
      throw new Error();
    }
    const parts: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of r.body as unknown as AsyncIterable<Uint8Array>) {
      size += chunk.length;
      if (size > maxBody) throw new Error();
      parts.push(chunk);
    }
    const usage = new Map((r.headers.get('subscription-userinfo') ?? '').split(';').map(pair => {
      const [key, v] = pair.trim().split('=');
      return [key, Number(v)] as const;
    }).filter(([, v]) => Number.isSafeInteger(v) && v >= 0));
    const expire = usage.get('expire');
    return {
      body: Buffer.concat(parts).toString('utf8'), totalBytes: usage.get('total'),
      usedBytes: usage.size ? (usage.get('upload') ?? 0) + (usage.get('download') ?? 0) : undefined,
      expiresAt: expire ? expire * 1000 : undefined,
    };
  } catch {
    throw fault('ENGINE_UNAVAILABLE', '无法获取订阅，请检查地址和网络');
  }
}

interface LegacySecret { url?: string; body?: string }
export interface LegacySource {
  list(): Promise<{ subscription: Subscription; nodes: NodeEntry[] }[]>;
}

async function readJson(file: string) {
  try {
    if ((await stat(file)).size > 32 * 1024 * 1024) throw new Error();
    return JSON.parse(await readFile(file, 'utf8'));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw fault('INTERNAL', '旧代理配置读取失败');
  }
}

// 不构造旧 SubscriptionSecrets（attachVault 会迁移并删除原文件）。Vault 模式仅注入 get。
export function legacySource(home: string, vault?: { get(id: string): LegacySecret | null }): LegacySource {
  return {
    async list() {
      const dir = path.join(home, 'proxy');
      const settings = await readJson(path.join(dir, 'settings.json'));
      const local = vault ? null : await readJson(path.join(dir, 'subscriptions.json'));
      const rows = [];
      for (const meta of settings.kernel?.subscriptions ?? []) {
        if (typeof meta?.id !== 'string') continue;
        const secret = vault ? vault.get(meta.id) : local[meta.id];
        if (!secret?.body && !secret?.url) continue;
        const id = 'legacy-' + hash(meta.id);
        let nodes: NodeEntry[] = [];
        if (secret.body) {
          try { nodes = parseNodes(id, secret.body, 'imported', secret.url); }
          catch { /* 不可用的旧节点不选用，仍保留可刷新的订阅 */ }
        }
        if (!nodes.length && !secret.url) continue;
        rows.push({
          subscription: {
            id, legacyId: id, name: display(meta.name, '旧订阅', nodes.map(n => n.proxy), secret.url),
            url: secret.url, nodeCount: nodes.length, updatedAt: typeof meta.updatedAt === 'number' ? meta.updatedAt : undefined,
          },
          nodes,
        });
      }
      return rows;
    },
  };
}
