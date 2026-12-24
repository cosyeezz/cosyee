// 订阅解析：Clash/mihomo YAML、Xray JSON、分享链接列表（明文或 base64）→ 统一节点；按格式判定内核（C1）。
// 分享链接先解析为中间结构 NodeSpec，再分别生成 mihomo proxy 与 Xray outbound；单条失败只记错误，不拖垮整条订阅。
import crypto from 'node:crypto';
import { parse as parseYaml } from 'yaml';

export type KernelKind = 'mihomo' | 'xray';

export interface KernelNode {
  /** 稳定 ID：订阅 ID + 名称 + 服务器 + 端口 的哈希 */
  id: string;
  subId: string;
  name: string;
  /** 协议：vless / vmess / trojan / ss / hysteria2 / tuic / … */
  type: string;
  server: string;
  port: number;
  /** mihomo 的 proxy 对象（name 在生成配置时重写）；该内核不支持为 null */
  mihomo: Record<string, unknown> | null;
  /** Xray 的 outbound 对象（tag 在生成配置时重写）；该内核不支持为 null */
  xray: Record<string, unknown> | null;
}

export interface ParsedSubscription {
  detected: KernelKind;
  nodes: KernelNode[];
  /** 逐条解析错误（给用户看） */
  errors: string[];
}

/** 中间结构：分享链接与 Clash 常见协议共用 */
export interface NodeSpec {
  type: 'vless' | 'vmess' | 'trojan' | 'ss' | 'hysteria2' | 'tuic';
  name: string;
  server: string;
  port: number;
  uuid?: string;
  password?: string;
  /** ss 加密方式 / vmess security */
  cipher?: string;
  alterId?: number;
  flow?: string;
  tls: boolean;
  sni?: string;
  alpn?: string[];
  fp?: string;
  insecure?: boolean;
  reality?: { publicKey: string; shortId?: string; spiderX?: string };
  net: 'tcp' | 'ws' | 'grpc' | 'h2' | 'httpupgrade' | 'xhttp';
  host?: string;
  path?: string;
  serviceName?: string;
  xhttpMode?: string;
  obfs?: string;
  obfsPassword?: string;
  congestion?: string;
}

const XRAY_TYPES = new Set(['vless', 'vmess', 'trojan', 'ss']);

export function nodeId(subId: string, name: string, server: string, port: number): string {
  return crypto.createHash('sha256').update(`${subId}\n${name}\n${server}\n${port}`).digest('hex').slice(0, 12);
}

function decodeB64(s: string): string {
  const t = s.trim().replace(/-/g, '+').replace(/_/g, '/').replace(/\s+/g, '');
  return Buffer.from(t + '='.repeat((4 - (t.length % 4)) % 4), 'base64').toString('utf8');
}

function looksB64(s: string): boolean {
  const t = s.trim();
  return t.length > 0 && !t.includes('://') && /^[A-Za-z0-9+/=_\-\s]+$/.test(t);
}

function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

function num(v: unknown): number | undefined {
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() ? v.trim() : typeof v === 'number' ? String(v) : undefined;
}

function truthy(v: unknown): boolean {
  return v === true || v === 1 || v === '1' || v === 'true';
}

function splitAlpn(v: string | undefined | null): string[] | undefined {
  const a = (v ?? '').split(',').map((x) => x.trim()).filter(Boolean);
  return a.length ? a : undefined;
}

function normNet(v: string | undefined): NodeSpec['net'] {
  const n = (v ?? 'tcp').toLowerCase();
  if (n === 'ws' || n === 'websocket') return 'ws';
  if (n === 'grpc' || n === 'gun') return 'grpc';
  if (n === 'h2' || n === 'http') return 'h2';
  if (n === 'httpupgrade') return 'httpupgrade';
  if (n === 'xhttp' || n === 'splithttp') return 'xhttp';
  if (n === 'tcp' || n === 'raw' || n === '') return 'tcp';
  throw new Error(`不支持的传输方式 ${n}`);
}

/** 解析 URL 形式的 host:port（含 IPv6 方括号） */
function hostPort(u: URL): { server: string; port: number } {
  const server = u.hostname.replace(/^\[|\]$/g, '');
  const port = Number(u.port);
  if (!server || !Number.isInteger(port) || port <= 0 || port > 65535) throw new Error('地址或端口不合法');
  return { server, port };
}

/** 解析一条分享链接 */
export function parseShareLink(line: string): NodeSpec {
  const raw = line.trim();
  const scheme = raw.slice(0, raw.indexOf('://')).toLowerCase();
  if (scheme === 'vmess') return parseVmess(raw);
  if (scheme === 'ss') return parseSs(raw);
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new Error('链接格式不合法');
  }
  const q = u.searchParams;
  const name = safeDecode(u.hash.replace(/^#/, '')) || '';
  const { server, port } = hostPort(u);
  const cred = safeDecode(u.username);
  if (scheme === 'vless' || scheme === 'trojan') {
    const security = (q.get('security') ?? (scheme === 'trojan' ? 'tls' : 'none')).toLowerCase();
    const spec: NodeSpec = {
      type: scheme,
      name: name || `${server}:${port}`,
      server,
      port,
      tls: security === 'tls' || security === 'reality' || security === 'xtls',
      sni: q.get('sni') ?? q.get('peer') ?? undefined,
      alpn: splitAlpn(q.get('alpn')),
      fp: q.get('fp') ?? undefined,
      insecure: truthy(q.get('allowInsecure')) || truthy(q.get('insecure')),
      net: normNet(q.get('type') ?? undefined),
      host: q.get('host') ?? undefined,
      path: q.get('path') ?? undefined,
      serviceName: q.get('serviceName') ?? undefined,
      xhttpMode: q.get('mode') ?? undefined,
    };
    if (scheme === 'vless') {
      if (!cred) throw new Error('缺少 UUID');
      spec.uuid = cred;
      spec.flow = q.get('flow') || undefined;
    } else {
      if (!cred) throw new Error('缺少密码');
      spec.password = cred;
    }
    if (security === 'reality') {
      const pbk = q.get('pbk');
      if (!pbk) throw new Error('REALITY 缺少 pbk');
      spec.reality = { publicKey: pbk, shortId: q.get('sid') ?? undefined, spiderX: q.get('spx') ?? undefined };
    }
    return spec;
  }
  if (scheme === 'hysteria2' || scheme === 'hy2') {
    const pass = u.password ? `${cred}:${safeDecode(u.password)}` : cred;
    if (!pass) throw new Error('缺少密码');
    return {
      type: 'hysteria2',
      name: name || `${server}:${port}`,
      server,
      port,
      password: pass,
      tls: true,
      sni: q.get('sni') ?? undefined,
      alpn: splitAlpn(q.get('alpn')),
      insecure: truthy(q.get('insecure')),
      net: 'tcp',
      obfs: q.get('obfs') ?? undefined,
      obfsPassword: q.get('obfs-password') ?? undefined,
    };
  }
  if (scheme === 'tuic') {
    if (!cred || !u.password) throw new Error('缺少 UUID 或密码');
    return {
      type: 'tuic',
      name: name || `${server}:${port}`,
      server,
      port,
      uuid: cred,
      password: safeDecode(u.password),
      tls: true,
      sni: q.get('sni') ?? undefined,
      alpn: splitAlpn(q.get('alpn')),
      insecure: truthy(q.get('allow_insecure')) || truthy(q.get('insecure')),
      net: 'tcp',
      congestion: q.get('congestion_control') ?? undefined,
    };
  }
  throw new Error(`不支持的协议 ${scheme || '(空)'}`);
}

function parseVmess(raw: string): NodeSpec {
  let j: Record<string, unknown>;
  try {
    j = JSON.parse(decodeB64(raw.slice('vmess://'.length).split('#')[0]!)) as Record<string, unknown>;
  } catch {
    throw new Error('vmess 链接不是 base64 JSON');
  }
  const server = str(j.add);
  const port = num(j.port);
  const uuid = str(j.id);
  if (!server || !port || !uuid) throw new Error('vmess 缺少地址、端口或 UUID');
  const tls = str(j.tls)?.toLowerCase() === 'tls';
  return {
    type: 'vmess',
    name: str(j.ps) ?? `${server}:${port}`,
    server,
    port,
    uuid,
    alterId: num(j.aid) ?? 0,
    cipher: str(j.scy) ?? 'auto',
    tls,
    sni: str(j.sni),
    alpn: splitAlpn(str(j.alpn)),
    fp: str(j.fp),
    insecure: truthy(j.allowInsecure) || truthy(j['skip-cert-verify']),
    net: normNet(str(j.net)),
    host: str(j.host),
    path: str(j.path),
    serviceName: str(j.net) === 'grpc' ? str(j.path) : undefined,
  };
}

function parseSs(raw: string): NodeSpec {
  const hashAt = raw.indexOf('#');
  const name = hashAt >= 0 ? safeDecode(raw.slice(hashAt + 1)) : '';
  let body = (hashAt >= 0 ? raw.slice(0, hashAt) : raw).slice('ss://'.length);
  const qAt = body.indexOf('?');
  const query = qAt >= 0 ? new URLSearchParams(body.slice(qAt + 1)) : null;
  if (qAt >= 0) body = body.slice(0, qAt);
  body = body.replace(/\/$/, '');
  if (query?.get('plugin')) throw new Error('暂不支持带插件的 ss 节点');
  let userinfo: string;
  let hostport: string;
  const at = body.lastIndexOf('@');
  if (at >= 0) {
    const ui = safeDecode(body.slice(0, at));
    userinfo = ui.includes(':') ? ui : decodeB64(ui);
    hostport = body.slice(at + 1);
  } else {
    const dec = decodeB64(body);
    const a = dec.lastIndexOf('@');
    if (a < 0) throw new Error('ss 链接格式不合法');
    userinfo = dec.slice(0, a);
    hostport = dec.slice(a + 1);
  }
  const c = userinfo.indexOf(':');
  if (c <= 0) throw new Error('ss 缺少加密方式或密码');
  const u = new URL(`http://${hostport}`);
  const { server, port } = hostPort(u);
  return { type: 'ss', name: name || `${server}:${port}`, server, port, cipher: userinfo.slice(0, c), password: userinfo.slice(c + 1), tls: false, net: 'tcp' };
}

/** NodeSpec → mihomo proxy 对象 */
export function specToMihomo(s: NodeSpec): Record<string, unknown> {
  const p: Record<string, unknown> = { name: s.name, type: s.type, server: s.server, port: s.port, udp: true };
  if (s.type === 'ss') return { ...p, cipher: s.cipher, password: s.password };
  if (s.type === 'hysteria2') {
    Object.assign(p, { password: s.password });
    if (s.sni) p.sni = s.sni;
    if (s.insecure) p['skip-cert-verify'] = true;
    if (s.alpn) p.alpn = s.alpn;
    if (s.obfs) Object.assign(p, { obfs: s.obfs, 'obfs-password': s.obfsPassword ?? '' });
    return p;
  }
  if (s.type === 'tuic') {
    Object.assign(p, { uuid: s.uuid, password: s.password });
    if (s.sni) p.sni = s.sni;
    if (s.insecure) p['skip-cert-verify'] = true;
    if (s.alpn) p.alpn = s.alpn;
    if (s.congestion) p['congestion-controller'] = s.congestion;
    return p;
  }
  if (s.type === 'vless') {
    p.uuid = s.uuid;
    if (s.flow) p.flow = s.flow;
  } else if (s.type === 'vmess') {
    Object.assign(p, { uuid: s.uuid, alterId: s.alterId ?? 0, cipher: s.cipher ?? 'auto' });
  } else if (s.type === 'trojan') {
    p.password = s.password;
  }
  if (s.tls) {
    if (s.type !== 'trojan') p.tls = true;
    if (s.sni) p[s.type === 'trojan' ? 'sni' : 'servername'] = s.sni;
    if (s.alpn) p.alpn = s.alpn;
    if (s.fp) p['client-fingerprint'] = s.fp;
    if (s.insecure) p['skip-cert-verify'] = true;
    if (s.reality) p['reality-opts'] = { 'public-key': s.reality.publicKey, ...(s.reality.shortId ? { 'short-id': s.reality.shortId } : {}) };
  }
  if (s.net !== 'tcp') p.network = s.net;
  if (s.net === 'ws') p['ws-opts'] = { path: s.path || '/', ...(s.host ? { headers: { Host: s.host } } : {}) };
  else if (s.net === 'grpc') p['grpc-opts'] = { 'grpc-service-name': s.serviceName ?? s.path ?? '' };
  else if (s.net === 'h2') p['h2-opts'] = { path: s.path || '/', ...(s.host ? { host: s.host.split(',') } : {}) };
  else if (s.net === 'httpupgrade') p['ws-opts'] = { path: s.path || '/', 'v2ray-http-upgrade': true, ...(s.host ? { headers: { Host: s.host } } : {}) };
  else if (s.net === 'xhttp') p['xhttp-opts'] = { path: s.path || '/', ...(s.host ? { host: s.host } : {}), ...(s.xhttpMode ? { mode: s.xhttpMode } : {}) };
  return p;
}

/**
 * 交给 mihomo 前补齐 REALITY 参数，写在生成配置时，已保存的节点不用重新导入。
 * 新版 Xray（实测 26.11.9）拒绝不带 X25519MLKEM768 的握手，mihomo 默认不带；旧版服务端打开也能连。
 * mihomo 没有指纹就不连 REALITY，按 Xray 的习惯默认 chrome。
 */
export function withReality<T extends Record<string, unknown>>(proxy: T): T {
  const opts = proxy['reality-opts'];
  if (!opts || typeof opts !== 'object') return proxy;
  return {
    ...proxy,
    'client-fingerprint': proxy['client-fingerprint'] || 'chrome',
    'reality-opts': { 'support-x25519mlkem768': true, ...opts },
  };
}

/** NodeSpec → Xray outbound；Xray 不支持的返回 null（协议不支持，或跳过证书校验：Xray 26 已移除 allowInsecure） */
export function specToXray(s: NodeSpec): Record<string, unknown> | null {
  if (!XRAY_TYPES.has(s.type) || (s.tls && s.insecure)) return null;
  let settings: Record<string, unknown>;
  if (s.type === 'vless') settings = { vnext: [{ address: s.server, port: s.port, users: [{ id: s.uuid, encryption: 'none', ...(s.flow ? { flow: s.flow } : {}) }] }] };
  else if (s.type === 'vmess') settings = { vnext: [{ address: s.server, port: s.port, users: [{ id: s.uuid, alterId: s.alterId ?? 0, security: s.cipher ?? 'auto' }] }] };
  else if (s.type === 'trojan') settings = { servers: [{ address: s.server, port: s.port, password: s.password }] };
  else settings = { servers: [{ address: s.server, port: s.port, method: s.cipher, password: s.password }] };
  const stream: Record<string, unknown> = { network: s.net, security: s.reality ? 'reality' : s.tls ? 'tls' : 'none' };
  if (s.reality) {
    stream.realitySettings = {
      serverName: s.sni ?? '',
      fingerprint: s.fp || 'chrome',
      publicKey: s.reality.publicKey,
      shortId: s.reality.shortId ?? '',
      ...(s.reality.spiderX ? { spiderX: s.reality.spiderX } : {}),
    };
  } else if (s.tls) {
    stream.tlsSettings = {
      ...(s.sni ? { serverName: s.sni } : {}),
      ...(s.alpn ? { alpn: s.alpn } : {}),
      ...(s.fp ? { fingerprint: s.fp } : {}),
    };
  }
  if (s.net === 'ws') stream.wsSettings = { path: s.path || '/', ...(s.host ? { host: s.host } : {}) };
  else if (s.net === 'grpc') stream.grpcSettings = { serviceName: s.serviceName ?? s.path ?? '' };
  else if (s.net === 'h2') stream.httpSettings = { path: s.path || '/', ...(s.host ? { host: s.host.split(',') } : {}) };
  else if (s.net === 'httpupgrade') stream.httpupgradeSettings = { path: s.path || '/', ...(s.host ? { host: s.host } : {}) };
  else if (s.net === 'xhttp') stream.xhttpSettings = { path: s.path || '/', ...(s.host ? { host: s.host } : {}), ...(s.xhttpMode ? { mode: s.xhttpMode } : {}) };
  return { protocol: s.type === 'ss' ? 'shadowsocks' : s.type, settings, streamSettings: stream };
}

/** Clash/mihomo proxy 对象 → NodeSpec（仅 Xray 支持的协议；用于订阅被手动改为 Xray 时） */
export function clashToSpec(p: Record<string, unknown>): NodeSpec | null {
  const type = str(p.type)?.toLowerCase();
  const server = str(p.server);
  const port = num(p.port);
  if (!type || !server || !port || !XRAY_TYPES.has(type)) return null;
  if (type === 'ss' && p.plugin) return null;
  const ws = (p['ws-opts'] ?? {}) as Record<string, unknown>;
  const grpc = (p['grpc-opts'] ?? {}) as Record<string, unknown>;
  const reality = p['reality-opts'] as Record<string, unknown> | undefined;
  const headers = (ws.headers ?? {}) as Record<string, unknown>;
  let net: NodeSpec['net'];
  try {
    net = normNet(str(p.network));
  } catch {
    return null;
  }
  if (net === 'ws' && ws['v2ray-http-upgrade']) net = 'httpupgrade';
  return {
    type: type as NodeSpec['type'],
    name: str(p.name) ?? `${server}:${port}`,
    server,
    port,
    uuid: str(p.uuid),
    password: str(p.password),
    cipher: str(p.cipher),
    alterId: num(p.alterId),
    flow: str(p.flow),
    tls: type === 'trojan' ? p.tls !== false : p.tls === true,
    sni: str(p.servername) ?? str(p.sni),
    alpn: Array.isArray(p.alpn) ? (p.alpn as unknown[]).map(String) : undefined,
    fp: str(p['client-fingerprint']),
    insecure: p['skip-cert-verify'] === true,
    reality: reality && str(reality['public-key']) ? { publicKey: str(reality['public-key'])!, shortId: str(reality['short-id']) } : undefined,
    net,
    host: str(headers.Host) ?? str(headers.host),
    path: str(ws.path),
    serviceName: str(grpc['grpc-service-name']),
  };
}

/** Xray outbound → 展示用服务器地址 */
function xrayEndpoint(o: Record<string, unknown>): { server: string; port: number } | null {
  const st = (o.settings ?? {}) as Record<string, unknown>;
  const first = ((st.vnext ?? st.servers) as Record<string, unknown>[] | undefined)?.[0];
  const server = str(first?.address);
  const port = num(first?.port);
  return server && port ? { server, port } : null;
}

const XRAY_PROXY_PROTOCOLS = new Set(['vless', 'vmess', 'trojan', 'shadowsocks', 'socks', 'http', 'hysteria', 'wireguard']);

function fromXrayJson(subId: string, j: unknown, errors: string[]): KernelNode[] {
  const configs = Array.isArray(j) ? j : [j];
  const out: KernelNode[] = [];
  configs.forEach((cfg, ci) => {
    if (!cfg || typeof cfg !== 'object') return;
    const c = cfg as Record<string, unknown>;
    const outbounds = Array.isArray(c.outbounds) ? (c.outbounds as Record<string, unknown>[]) : [];
    const proxies = outbounds.filter((o) => o && XRAY_PROXY_PROTOCOLS.has(String(o.protocol)));
    if (!proxies.length) {
      errors.push(`配置 ${ci + 1}：没有可用的代理 outbound`);
      return;
    }
    // v2rayN 风格的数组：每份配置取第一个代理 outbound，名字用 remarks
    const pick = Array.isArray(j) ? proxies.slice(0, 1) : proxies;
    for (const o of pick) {
      const ep = xrayEndpoint(o);
      if (!ep) {
        errors.push(`${String(o.tag ?? o.protocol)}：缺少服务器地址`);
        continue;
      }
      const name = (Array.isArray(j) ? str(c.remarks) : undefined) ?? str(o.tag) ?? `${ep.server}:${ep.port}`;
      const { tag: _tag, ...rest } = o;
      out.push({ id: nodeId(subId, name, ep.server, ep.port), subId, name, type: String(o.protocol), server: ep.server, port: ep.port, mihomo: null, xray: rest });
    }
  });
  return out;
}

function fromClashYaml(subId: string, proxies: unknown[], errors: string[]): KernelNode[] {
  const out: KernelNode[] = [];
  proxies.forEach((p, i) => {
    if (!p || typeof p !== 'object') {
      errors.push(`第 ${i + 1} 个节点格式不合法`);
      return;
    }
    const r = p as Record<string, unknown>;
    const server = str(r.server);
    const port = num(r.port);
    const name = str(r.name) ?? `${server}:${port}`;
    if (!str(r.type) || !server || !port) {
      errors.push(`${name}：缺少类型、地址或端口`);
      return;
    }
    const spec = clashToSpec(r);
    out.push({ id: nodeId(subId, name, server, port), subId, name, type: str(r.type)!.toLowerCase(), server, port, mihomo: { ...r }, xray: spec ? specToXray(spec) : null });
  });
  return out;
}

function fromLinks(subId: string, text: string, errors: string[]): KernelNode[] {
  const out: KernelNode[] = [];
  for (const line of text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)) {
    if (!line.includes('://')) continue;
    try {
      const spec = parseShareLink(line);
      out.push({ id: nodeId(subId, spec.name, spec.server, spec.port), subId, name: spec.name, type: spec.type, server: spec.server, port: spec.port, mihomo: specToMihomo(spec), xray: specToXray(spec) });
    } catch (e) {
      const label = line.slice(0, line.indexOf('://') + 3);
      errors.push(`${label}…：${(e as Error).message}`);
    }
  }
  return out;
}

/** 解析订阅正文 */
export function parseSubscription(subId: string, body: string): ParsedSubscription {
  const errors: string[] = [];
  let text = body.replace(/^﻿/, '').trim();
  if (!text) return { detected: 'mihomo', nodes: [], errors: ['订阅内容为空'] };
  if (text.startsWith('{') || text.startsWith('[')) {
    try {
      const j = JSON.parse(text) as unknown;
      const nodes = fromXrayJson(subId, j, errors);
      return { detected: 'xray', nodes: dedupe(nodes), errors };
    } catch (e) {
      if (!(e instanceof SyntaxError)) throw e;
    }
  }
  if (/^\s*proxies\s*:/m.test(text)) {
    try {
      const y = parseYaml(text, { maxAliasCount: 1000 }) as Record<string, unknown> | null;
      if (y && Array.isArray(y.proxies)) return { detected: 'mihomo', nodes: dedupe(fromClashYaml(subId, y.proxies, errors)), errors };
    } catch (e) {
      return { detected: 'mihomo', nodes: [], errors: [`YAML 解析失败：${(e as Error).message.split('\n')[0]}`] };
    }
  }
  if (looksB64(text)) {
    try {
      text = decodeB64(text);
    } catch {
      /* 保留原文 */
    }
  }
  const nodes = dedupe(fromLinks(subId, text, errors));
  if (!nodes.length && !errors.length) errors.push('没有识别出任何节点（支持 Clash YAML、Xray JSON、分享链接）');
  const detected: KernelKind = nodes.length && nodes.every((n) => n.xray) ? 'xray' : 'mihomo';
  return { detected, nodes, errors };
}

/** 同 ID 只留第一个 */
function dedupe(nodes: KernelNode[]): KernelNode[] {
  const seen = new Set<string>();
  return nodes.filter((n) => (seen.has(n.id) ? false : (seen.add(n.id), true)));
}
