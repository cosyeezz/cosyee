// Tailscale 官方 API v2 客户端（OAuth Client Credentials）：
// - 凭据单独存在 <COSYEE_HOME 或 ~/.cosyee>/tailnet-oauth.json，权限 0600，secret 永不回传前端
// - Token 缓存到过期前 1 分钟，并发请求复用同一次交换
// - 封装设备列表 / 删除 / 改名 / key 过期 / 清理离线设备 / 创建 auth key，以及与本地 status 合并
import fs from 'node:fs';
import path from 'node:path';
import type {
  TailnetAuthKey,
  TailnetAuthKeyInput,
  TailnetCredInfo,
  TailnetCredInput,
  TailnetDevice,
  TailnetDeviceList,
  TailnetNode,
  TailnetPruneResult,
  TailnetRelayGrantResult,
} from '@cosyee/shared';
import { cosyeeHome } from '../paths.js';
import { validHostname, type TailnetControllerStatus, type TailnetNodes, type TailnetOverviewWithController } from './nodes.js';

export interface TailnetDeviceListWithController extends TailnetDeviceList {
  controller: TailnetControllerStatus | null;
}

export const TAILSCALE_API_BASE = 'https://api.tailscale.com/api/v2';
export const DEFAULT_TAILNET_TAGS: readonly string[] = ['tag:cosyee'];
const TOKEN_REFRESH_MARGIN_MS = 60_000;
const API_TIMEOUT_MS = 20_000;
const DAY_MS = 86_400_000;
const MAX_AUTH_KEY_EXPIRY_SECONDS = 90 * 86_400;
const ZERO_TIME = /^0001-01-01/;
const TAG_RE = /^tag:[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/;
export const RELAY_GRANT_MARK = '// cosyee-relay';

export function relayGrantText(ip: string): string {
  return `{"src": ["autogroup:member"], "dst": [${JSON.stringify(ip)}], "app": {"tailscale.com/cap/relay": []}}`;
}

export function relayGrantLine(ip: string): string {
  return `${relayGrantText(ip)}, ${RELAY_GRANT_MARK}`;
}

function readPolicyGrants(policy: string) {
  const tokens = [...policy.matchAll(/"(?:[^"\\]|\\[\s\S])*"|\/\/[^\r\n]*|\/\*[\s\S]*?\*\/|[^\s"{}\[\]:,\/]+|\S/g)]
    .filter(([value]) => !value.startsWith('//') && !value.startsWith('/*'));
  try {
    const plain = tokens.filter(([value], i) => value !== ',' || !['}', ']'].includes(tokens[i + 1]?.[0] ?? ''))
      .map(([value]) => value).join(' ');
    const parsed = JSON.parse(plain) as {
      grants?: { src?: string[]; dst?: string[]; app?: Record<string, unknown> }[];
    };
    if (tokens[0]?.[0] !== '{' || (parsed.grants !== undefined && !Array.isArray(parsed.grants))) throw new Error();
    let depth = 0;
    let grantArray: RegExpExecArray | undefined;
    for (const [i, [value]] of tokens.entries()) {
      if (depth === 1 && value.startsWith('"') && JSON.parse(value) === 'grants' && tokens[i + 1]?.[0] === ':' && tokens[i + 2]?.[0] === '[') {
        grantArray = tokens[i + 2];
      }
      if (value === '{' || value === '[') depth++;
      if (value === '}' || value === ']') depth--;
    }
    if (parsed.grants && !grantArray) throw new Error();
    return { grants: parsed.grants ?? [], top: tokens[0], grantArray, tokens };
  } catch {
    throw new TailnetApiError(400, 'invalid_policy', '访问策略格式不认识');
  }
}

/** 在 HuJSON 策略的 grants 数组开头插入一条对端中继 grant，保留原注释与格式；已有时幂等返回 exists */
export function addRelayGrant(policy: string, ip: string): { policy: string; status: 'added' | 'exists' } {
  const { grants, top, grantArray } = readPolicyGrants(policy);
  if (grants.some((g) => g?.src?.includes('autogroup:member') && g?.dst?.includes(ip) && Array.isArray(g?.app?.['tailscale.com/cap/relay']))) {
    return { policy, status: 'exists' };
  }
  const at = (grantArray ?? top).index + 1;
  const nl = policy.includes('\r\n') ? '\r\n' : '\n';
  const rule = `${nl}    ${relayGrantLine(ip)}${nl}`;
  const insertion = grantArray ? rule : `${nl}  "grants": [${rule}  ],${nl}`;
  return { policy: policy.slice(0, at) + insertion + policy.slice(at), status: 'added' };
}

/** 从 HuJSON 策略里移除本程序写入的对应 IP 的 relay grant 行，保留其他注释与格式 */
export function removeRelayGrant(policy: string, ip: string): { policy: string; status: 'removed' } {
  const { grantArray, tokens } = readPolicyGrants(policy);
  if (!grantArray) return { policy, status: 'removed' };
  const nl = policy.includes('\r\n') ? '\r\n' : '\n';
  const line = `${nl}    ${relayGrantLine(ip)}${nl}`;
  let depth = 0;
  for (const token of tokens.slice(tokens.indexOf(grantArray) + 1)) {
    if (depth === 0) {
      if (token[0] === ']') break;
      const start = token.index - nl.length - 4;
      if (token[0] === '{' && policy.startsWith(line, start)) {
        return { policy: policy.slice(0, start) + policy.slice(start + line.length), status: 'removed' };
      }
    }
    if ('{['.includes(token[0])) depth++;
    if ('}]'.includes(token[0])) depth--;
  }
  return { policy, status: 'removed' };
}

interface StoredTailnetCred {
  clientId: string;
  clientSecret: string;
  tags: string[];
}

export interface TailnetApiDevice {
  id: string;
  nodeId: string;
  name: string;
  dnsName: string;
  hostname: string;
  addresses: string[];
  os: string;
  clientVersion: string;
  updateAvailable: boolean;
  lastSeen: string | null;
  online: boolean;
  keyExpiryDisabled: boolean;
  expires: string | null;
  tags: string[];
}

export interface TailnetCredVerifyResult {
  cred: TailnetCredInfo;
  verify: {
    devices: { ok: boolean; count?: number; error?: string };
    authKey: { ok: boolean; error?: string };
  };
}

export class TailnetApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'TailnetApiError';
  }
}

export interface TailnetApiOptions {
  /** 凭据文件路径；默认 <COSYEE_HOME 或 ~/.cosyee>/tailnet-oauth.json */
  credFile?: string;
  fetch?: typeof fetch;
  now?: () => number;
  apiBase?: string;
}

const str = (v: unknown): string => (typeof v === 'string' ? v : typeof v === 'number' ? String(v) : '');
const timeOrNull = (v: unknown): string | null => {
  const s = str(v);
  return s && !ZERO_TIME.test(s) ? s : null;
};

export function maskClientId(clientId: string): string {
  const s = clientId.trim();
  if (!s) return '';
  if (s.length <= 4) return '***';
  return `${s.slice(0, Math.min(6, s.length - 2))}…`;
}

export function normalizeTags(raw: unknown): string[] {
  if (raw === undefined || raw === null) return [...DEFAULT_TAILNET_TAGS];
  if (!Array.isArray(raw)) throw new TailnetApiError(400, 'invalid_tags', 'tags 必须是字符串数组');
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== 'string') throw new TailnetApiError(400, 'invalid_tags', 'tag 必须是字符串');
    const t = item.trim();
    if (!t) continue;
    if (!TAG_RE.test(t)) {
      throw new TailnetApiError(400, 'invalid_tags', `tag 格式不合法：${t}（应以 tag: 开头，例如 tag:cosyee）`);
    }
    if (!seen.has(t)) {
      seen.add(t);
      out.push(t);
    }
  }
  return out.length > 0 ? out : [...DEFAULT_TAILNET_TAGS];
}

function parseErrorMessage(text: string): { error: string; description: string } {
  if (!text) return { error: '', description: '' };
  try {
    const j = JSON.parse(text) as Record<string, unknown>;
    return {
      error: str(j.error || j.message),
      description: str(j.error_description || j.detail),
    };
  } catch {
    return { error: text.slice(0, 200), description: '' };
  }
}

const TAG_ERR_RE = /tag.*(?:not.*defined|acl|owner|allowed|valid|missing|required|must)|requested tags|tagOwners|invalid tag/i;
const SCOPE_ERR_RE = /scope|permission|insufficient|forbidden|not authorized|unauthorized/i;

function mapTokenError(status: number, text: string): TailnetApiError {
  const { error, description } = parseErrorMessage(text);
  const combined = `${error} ${description}`.trim();
  if (/invalid_scope/i.test(combined)) {
    return new TailnetApiError(403, 'insufficient_scope', 'OAuth 客户端权限范围不足（请在 Tailscale 后台勾选 devices:core、auth_keys，如需自动管理对端中继策略请勾选 policy_file 权限）');
  }
  if (status === 400 || status === 401 || /invalid_client|unauthorized_client|invalid_grant/i.test(combined)) {
    return new TailnetApiError(401, 'invalid_credentials', 'Tailscale OAuth 凭据无效（请检查 Client ID 和 Client Secret）');
  }
  if (status === 403) {
    return new TailnetApiError(403, 'forbidden', 'OAuth 客户端被拒绝访问（请检查权限范围与客户端状态）');
  }
  if (status === 429) {
    return new TailnetApiError(429, 'rate_limited', 'Tailscale API 请求过于频繁，请稍后再试');
  }
  if (status >= 500) {
    return new TailnetApiError(502, 'upstream_error', 'Tailscale API 服务暂时不可用，请稍后再试');
  }
  return new TailnetApiError(400, 'token_error', combined ? `获取 Tailscale 访问令牌失败：${combined}` : `获取 Tailscale 访问令牌失败（HTTP ${status}）`);
}

function mapApiError(status: number, text: string): TailnetApiError {
  const { error, description } = parseErrorMessage(text);
  const combined = [error, description].filter(Boolean).join('：');
  if (status === 401) {
    return new TailnetApiError(401, 'unauthorized', 'Tailscale OAuth 凭据无效或已失效，请重新配置');
  }
  if (status === 404) {
    return new TailnetApiError(404, 'not_found', 'Tailscale 中找不到该设备或资源');
  }
  if (TAG_ERR_RE.test(combined)) {
    return new TailnetApiError(
      status === 403 ? 403 : 400,
      'invalid_tag',
      'Tag 未在 Tailscale ACL 的 tagOwners 中声明，或该 OAuth 客户端无权使用此 tag',
    );
  }
  if (status === 403 || SCOPE_ERR_RE.test(combined)) {
    return new TailnetApiError(403, 'insufficient_scope', 'OAuth 客户端权限不足（请在 Tailscale 后台勾选 devices:core、auth_keys，如需自动管理对端中继策略请勾选 policy_file 权限）');
  }
  if (status === 429) {
    return new TailnetApiError(429, 'rate_limited', 'Tailscale API 请求过于频繁，请稍后再试');
  }
  if (status >= 500) {
    return new TailnetApiError(502, 'upstream_error', 'Tailscale API 服务暂时不可用，请稍后再试');
  }
  return new TailnetApiError(400, 'api_error', combined ? `Tailscale API 请求失败：${combined}` : `Tailscale API 请求失败（HTTP ${status}）`);
}

function normalizeApiDevice(raw: unknown): TailnetApiDevice | null {
  if (!raw || typeof raw !== 'object') return null;
  const d = raw as Record<string, unknown>;
  const id = str(d.id);
  if (!id) return null;
  const dnsName = str(d.name).replace(/\.$/, '');
  const hostname = str(d.hostname);
  const shortName = (dnsName ? dnsName.split('.')[0] : '') || hostname || id;
  const addrs = Array.isArray(d.addresses) ? d.addresses.map(str).filter(Boolean) : [];
  const tags = Array.isArray(d.tags) ? d.tags.map(str).filter(Boolean) : [];
  return {
    id,
    nodeId: str(d.nodeId),
    name: shortName,
    dnsName,
    hostname,
    addresses: addrs,
    os: str(d.os),
    clientVersion: str(d.clientVersion),
    updateAvailable: d.updateAvailable === true,
    lastSeen: timeOrNull(d.lastSeen),
    online: d.connectedToControl === true,
    keyExpiryDisabled: d.keyExpiryDisabled === true,
    expires: timeOrNull(d.expires),
    tags,
  };
}

function localNodeToDevice(node: TailnetNode, selfVersion: string): TailnetDevice {
  return {
    id: node.id,
    nodeId: node.id,
    name: node.name,
    dnsName: node.dns,
    hostName: node.hostName,
    addresses: node.ips,
    os: node.os,
    self: node.self,
    online: node.online,
    lastSeen: node.lastSeen,
    clientVersion: node.self ? selfVersion : '',
    updateAvailable: null,
    keyExpiry: node.keyExpiry,
    keyExpiryDisabled: null,
    expired: node.expired,
    tags: [],
    cosyee: node.cosyee,
  };
}

function extractTailnetFromDevices(devices: TailnetApiDevice[]): string {
  for (const d of devices) {
    const dot = d.dnsName.indexOf('.');
    if (dot > 0 && dot < d.dnsName.length - 1) return d.dnsName.slice(dot + 1);
  }
  return '';
}

export class TailnetApi {
  private readonly credFileOverride?: string;
  private readonly fetch: typeof fetch;
  private readonly now: () => number;
  private readonly apiBase: string;
  private tokenCache: { clientId: string; token: string; expiresAt: number } | null = null;
  private tokenInFlight: Promise<string> | null = null;

  constructor(o: TailnetApiOptions = {}) {
    this.credFileOverride = o.credFile;
    this.fetch = o.fetch ?? fetch;
    this.now = o.now ?? Date.now;
    this.apiBase = (o.apiBase ?? TAILSCALE_API_BASE).replace(/\/$/, '');
  }

  private credPath(): string {
    return this.credFileOverride ?? path.join(cosyeeHome(), 'tailnet-oauth.json');
  }

  private readStoredCred(): StoredTailnetCred | null {
    const file = this.credPath();
    if (!fs.existsSync(file)) return null;
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
      const clientId = typeof raw.clientId === 'string' ? raw.clientId.trim() : '';
      const clientSecret = typeof raw.clientSecret === 'string' ? raw.clientSecret.trim() : '';
      if (!clientId || !clientSecret) return null;
      const tags = Array.isArray(raw.tags)
        ? raw.tags.filter((t): t is string => typeof t === 'string' && TAG_RE.test(t.trim())).map((t) => t.trim())
        : [];
      return { clientId, clientSecret, tags: tags.length > 0 ? tags : [...DEFAULT_TAILNET_TAGS] };
    } catch {
      return null;
    }
  }

  private writeStoredCred(cred: StoredTailnetCred): void {
    const file = this.credPath();
    const dir = path.dirname(file);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    const content = JSON.stringify(cred, null, 2) + '\n';
    fs.writeFileSync(tmp, content, { encoding: 'utf8', mode: 0o600 });
    if (process.platform !== 'win32') {
      try {
        fs.chmodSync(tmp, 0o600);
      } catch {
        /* 忽略不支持 chmod 的文件系统 */
      }
    }
    fs.renameSync(tmp, file);
    if (process.platform !== 'win32') {
      try {
        fs.chmodSync(file, 0o600);
      } catch {
        /* 忽略 */
      }
    }
  }

  isConfigured(): boolean {
    return this.readStoredCred() !== null;
  }

  /** 读取脱敏后的凭据状态（永不返回 clientSecret） */
  getCredInfo(): TailnetCredInfo {
    const cred = this.readStoredCred();
    if (!cred) {
      return { configured: false, clientIdHint: '', tags: [...DEFAULT_TAILNET_TAGS] };
    }
    return {
      configured: true,
      clientIdHint: maskClientId(cred.clientId),
      tags: [...cred.tags],
    };
  }

  /** 校验并保存 OAuth 凭据：实际换一次 token，失败时不落盘 */
  async saveCred(input: TailnetCredInput): Promise<TailnetCredInfo> {
    const clientId = typeof input.clientId === 'string' ? input.clientId.trim() : '';
    const clientSecret = typeof input.clientSecret === 'string' ? input.clientSecret.trim() : '';
    if (!clientId) throw new TailnetApiError(400, 'invalid_input', 'clientId 不能为空');
    if (!clientSecret) throw new TailnetApiError(400, 'invalid_input', 'clientSecret 不能为空');
    const tags = normalizeTags(input.tags);

    const { token, expiresAt } = await this.exchangeToken(clientId, clientSecret);
    this.writeStoredCred({ clientId, clientSecret, tags });
    this.tokenCache = { clientId, token, expiresAt };
    this.tokenInFlight = null;
    return this.getCredInfo();
  }

  /** 保存 OAuth 凭据并验证设备列表（devices:core）与临时 auth key（auth_keys + tagOwners），绝不返回 secret 或 key 本体 */
  async saveAndVerifyCred(input: TailnetCredInput, nodes?: TailnetNodes): Promise<TailnetCredVerifyResult> {
    const rawSecret = typeof input.clientSecret === 'string' ? input.clientSecret.trim() : '';
    const redact = (msg: string): string => (rawSecret ? msg.split(rawSecret).join('[REDACTED]') : msg);

    let cred: TailnetCredInfo;
    try {
      cred = await this.saveCred(input);
    } catch (e) {
      if (e instanceof TailnetApiError) {
        throw new TailnetApiError(e.status, e.code, redact(e.message));
      }
      throw e;
    }

    let devices: { ok: boolean; count?: number; error?: string };
    try {
      const list = await this.mergedDevices(nodes, true);
      devices = { ok: true, count: list.devices.length };
    } catch (e) {
      let msg: string;
      if (e instanceof TailnetApiError && e.code === 'insufficient_scope') {
        msg = '缺少 devices:core 权限（请在 Tailscale 后台为该 OAuth 客户端勾选 Devices → Core 的 Write 权限）';
      } else {
        msg = e instanceof Error ? e.message : String(e);
      }
      devices = { ok: false, error: redact(msg) };
    }

    let authKey: { ok: boolean; error?: string };
    try {
      await this.createAuthKey({
        reusable: false,
        ephemeral: true,
        preauthorized: false,
        expirySeconds: 60,
        tags: cred.tags,
        description: 'cosyee-verify',
      });
      authKey = { ok: true };
    } catch (e) {
      let msg: string;
      if (e instanceof TailnetApiError && e.code === 'insufficient_scope') {
        msg = '缺少 auth_keys 权限（请在 Tailscale 后台为该 OAuth 客户端勾选 Keys → Auth Keys 的 Write 权限）';
      } else if (e instanceof TailnetApiError && e.code === 'invalid_tag') {
        msg = `Tag（${cred.tags.join(', ')}）未在 Tailscale ACL 的 tagOwners 中声明，或该 OAuth 客户端无权使用此 tag`;
      } else {
        msg = e instanceof Error ? e.message : String(e);
      }
      authKey = { ok: false, error: redact(msg) };
    }

    return {
      cred: this.getCredInfo(),
      verify: { devices, authKey },
    };
  }

  /** 清除已保存的凭据与内存 token 缓存 */
  clearCred(): void {
    this.tokenCache = null;
    this.tokenInFlight = null;
    fs.rmSync(this.credPath(), { force: true });
  }

  private async exchangeToken(clientId: string, clientSecret: string): Promise<{ token: string; expiresAt: number }> {
    const body = new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      grant_type: 'client_credentials',
    });
    let res: Response;
    try {
      res = await this.fetch(`${this.apiBase}/oauth/token`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'application/json',
        },
        body: body.toString(),
        signal: AbortSignal.timeout(API_TIMEOUT_MS),
      });
    } catch (e) {
      const timeout = e instanceof Error && (e.name === 'TimeoutError' || e.name === 'AbortError');
      throw new TailnetApiError(502, 'network_error', timeout ? '连接 Tailscale API 超时，请检查网络或代理设置' : '无法连接 Tailscale API，请检查网络或代理设置');
    }
    const text = await res.text();
    if (!res.ok) throw mapTokenError(res.status, text);

    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(text) as Record<string, unknown>;
    } catch {
      throw new TailnetApiError(502, 'invalid_response', 'Tailscale OAuth 接口返回了无法解析的响应');
    }
    const token = str(parsed.access_token);
    if (!token) throw new TailnetApiError(502, 'invalid_response', 'Tailscale OAuth 响应缺少 access_token');
    const expiresInSec = typeof parsed.expires_in === 'number' && Number.isFinite(parsed.expires_in) && parsed.expires_in > 0
      ? parsed.expires_in
      : 3600;
    return { token, expiresAt: this.now() + expiresInSec * 1000 };
  }

  private async getAccessToken(): Promise<string> {
    const cred = this.readStoredCred();
    if (!cred) throw new TailnetApiError(400, 'not_configured', '尚未配置 Tailscale OAuth 凭据');

    if (this.tokenCache && this.tokenCache.clientId === cred.clientId && this.now() < this.tokenCache.expiresAt - TOKEN_REFRESH_MARGIN_MS) {
      return this.tokenCache.token;
    }
    if (!this.tokenInFlight) {
      this.tokenInFlight = this.exchangeToken(cred.clientId, cred.clientSecret)
        .then(({ token, expiresAt }) => {
          this.tokenCache = { clientId: cred.clientId, token, expiresAt };
          return token;
        })
        .finally(() => {
          this.tokenInFlight = null;
        });
    }
    return this.tokenInFlight;
  }

  private async request<T>(method: 'GET' | 'POST' | 'DELETE', apiPath: string, body?: unknown): Promise<T> {
    const token = await this.getAccessToken();
    const headers: Record<string, string> = {
      Authorization: `Bearer ${token}`,
      Accept: 'application/json',
    };
    if (body !== undefined) headers['Content-Type'] = 'application/json';

    let res: Response;
    try {
      res = await this.fetch(`${this.apiBase}${apiPath}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(API_TIMEOUT_MS),
      });
    } catch (e) {
      const timeout = e instanceof Error && (e.name === 'TimeoutError' || e.name === 'AbortError');
      throw new TailnetApiError(502, 'network_error', timeout ? '连接 Tailscale API 超时，请检查网络或代理设置' : '无法连接 Tailscale API，请检查网络或代理设置');
    }

    const text = await res.text();
    if (!res.ok) {
      if (res.status === 401) this.tokenCache = null;
      throw mapApiError(res.status, text);
    }
    if (!text.trim()) return undefined as T;
    try {
      return JSON.parse(text) as T;
    } catch {
      return undefined as T;
    }
  }

  async listDevices(): Promise<TailnetApiDevice[]> {
    const data = await this.request<{ devices?: unknown[] }>('GET', '/tailnet/-/devices?fields=all');
    const list = Array.isArray(data?.devices) ? data.devices : [];
    return list.map(normalizeApiDevice).filter((d): d is TailnetApiDevice => d !== null);
  }

  async deleteDevice(id: string): Promise<void> {
    await this.request<void>('DELETE', `/device/${encodeURIComponent(id)}`);
  }

  async renameDevice(id: string, name: string): Promise<void> {
    const trimmed = name.trim();
    if (!validHostname(trimmed)) {
      throw new TailnetApiError(400, 'invalid_name', '名称只能用字母、数字和 -，1 到 63 位，首尾不能是 -');
    }
    await this.request<void>('POST', `/device/${encodeURIComponent(id)}/name`, { name: trimmed });
  }

  async setKeyExpiry(id: string, disabled: boolean): Promise<void> {
    await this.request<void>('POST', `/device/${encodeURIComponent(id)}/key`, { keyExpiryDisabled: disabled });
  }

  private async requestPolicy(method: 'GET' | 'POST', body?: string, etag?: string): Promise<{ hujson: string; etag: string }> {
    const token = await this.getAccessToken();
    const headers: Record<string, string> = { Authorization: `Bearer ${token}`, Accept: 'application/hujson' };
    if (etag) headers['If-Match'] = etag;
    if (body !== undefined) headers['Content-Type'] = 'application/hujson';
    let res: Response;
    try {
      res = await this.fetch(`${this.apiBase}/tailnet/-/acl`, {
        method,
        headers,
        body,
        signal: AbortSignal.timeout(API_TIMEOUT_MS),
      });
    } catch (e) {
      const timeout = e instanceof Error && (e.name === 'TimeoutError' || e.name === 'AbortError');
      throw new TailnetApiError(502, 'network_error', timeout ? '连接 Tailscale API 超时，请检查网络或代理设置' : '无法连接 Tailscale API，请检查网络或代理设置');
    }
    const text = await res.text();
    if (!res.ok) {
      if (res.status === 401) this.tokenCache = null;
      if (res.status === 412) throw new TailnetApiError(412, 'policy_conflict', '访问策略已被其他操作更新，请重试');
      throw mapApiError(res.status, text);
    }
    return { hujson: text, etag: res.headers.get('etag') ?? '' };
  }

  /** 读取 tailnet 访问策略原文（HuJSON）与 ETag */
  async getPolicy(): Promise<{ hujson: string; etag: string }> {
    return this.requestPolicy('GET');
  }

  /** 写回 tailnet 访问策略原文（HuJSON），带 If-Match ETag 防并发覆盖 */
  async setPolicy(hujson: string, etag: string): Promise<void> {
    if (!etag || etag.trim() === '*') throw new TailnetApiError(502, 'missing_etag', 'Tailscale API 未提供可用于并发保护的访问策略 ETag');
    await this.requestPolicy('POST', hujson, etag);
  }

  /** 在访问策略里增删对端中继 grant；未配置凭据或无 policy_file 权限时返回结构化结果与可复制的 grantText */
  async setRelayGrant(ip: string, enabled: boolean): Promise<TailnetRelayGrantResult> {
    const grantText = relayGrantText(ip);
    if (!this.isConfigured()) {
      return { grant: 'no_credential', grantText };
    }
    try {
      const { hujson, etag } = await this.getPolicy();
      if (enabled) {
        const { policy, status } = addRelayGrant(hujson, ip);
        if (status === 'exists') return { grant: 'exists', grantText };
        await this.setPolicy(policy, etag);
        return { grant: 'added', grantText };
      }
      const { policy } = removeRelayGrant(hujson, ip);
      if (policy !== hujson) {
        await this.setPolicy(policy, etag);
      }
      return { grant: 'removed', grantText };
    } catch (e) {
      if (e instanceof TailnetApiError && e.code === 'not_configured') {
        return { grant: 'no_credential', grantText };
      }
      if (e instanceof TailnetApiError && (e.status === 403 || e.code === 'insufficient_scope')) {
        return { grant: 'no_permission', grantText, error: e.message };
      }
      throw e;
    }
  }

  async createAuthKey(input: TailnetAuthKeyInput = {}): Promise<TailnetAuthKey> {
    const cred = this.readStoredCred();
    if (!cred) throw new TailnetApiError(400, 'not_configured', '尚未配置 Tailscale OAuth 凭据');

    const reusable = input.reusable ?? false;
    const ephemeral = input.ephemeral ?? false;
    const preauthorized = input.preauthorized ?? true;
    const expirySeconds = input.expirySeconds ?? 86_400;
    if (!Number.isInteger(expirySeconds) || expirySeconds < 60 || expirySeconds > MAX_AUTH_KEY_EXPIRY_SECONDS) {
      throw new TailnetApiError(400, 'invalid_expiry', `expirySeconds 必须是 60 到 ${MAX_AUTH_KEY_EXPIRY_SECONDS} 之间的整数`);
    }
    const tags = input.tags !== undefined ? normalizeTags(input.tags) : [...cred.tags];
    const description = typeof input.description === 'string' && input.description.trim()
      ? input.description.trim().slice(0, 100)
      : 'Cosyee';

    const res = await this.request<Record<string, unknown>>('POST', '/tailnet/-/keys', {
      capabilities: {
        devices: {
          create: {
            reusable,
            ephemeral,
            preauthorized,
            tags,
          },
        },
      },
      expirySeconds,
      description,
    });

    const key = str(res?.key);
    if (!key) throw new TailnetApiError(502, 'invalid_response', 'Tailscale API 返回的 auth key 缺少 key 字段');
    return {
      id: str(res?.id),
      key,
      created: timeOrNull(res?.created),
      expires: timeOrNull(res?.expires),
      tags,
      reusable,
      ephemeral,
      preauthorized,
      command: `tailscale up --auth-key=${key}`,
    };
  }

  /** 删除离线超过 days 天的设备（永不删除本机） */
  async pruneOfflineDevices(days: number, selfNodeId?: string | null): Promise<TailnetPruneResult> {
    if (!Number.isFinite(days) || days < 1 || days > 3650) {
      throw new TailnetApiError(400, 'invalid_days', 'days 必须是 1 到 3650 之间的数字');
    }
    const devices = await this.listDevices();
    const cutoff = this.now() - days * DAY_MS;
    const stale = devices.filter((d) => {
      if (d.online) return false;
      if (selfNodeId && d.nodeId === selfNodeId) return false;
      if (!d.lastSeen) return false;
      const seen = Date.parse(d.lastSeen);
      return Number.isFinite(seen) && seen < cutoff;
    });

    const deleted: Array<{ id: string; name: string }> = [];
    const failed: Array<{ id: string; name: string; error: string }> = [];
    for (const d of stale) {
      try {
        await this.deleteDevice(d.id);
        deleted.push({ id: d.id, name: d.name });
      } catch (e) {
        failed.push({ id: d.id, name: d.name, error: e instanceof Error ? e.message : String(e) });
      }
    }
    return { days, deleted, failed };
  }

  /** 合并官方设备列表与本地 tailscale status；未配置凭据时退回本地 status 并返回 managed: false */
  async mergedDevices(nodes?: TailnetNodes, force = false): Promise<TailnetDeviceListWithController> {
    if (!this.isConfigured()) {
      const overview: TailnetOverviewWithController | null = nodes ? await nodes.overview(force) : null;
      const localNodes = overview ? [...(overview.self ? [overview.self] : []), ...overview.peers] : [];
      return {
        managed: false,
        tailnet: overview?.tailnet ?? '',
        devices: localNodes.map((n) => localNodeToDevice(n, overview?.version ?? '')),
        controller: overview?.controller ?? null,
        ...(overview?.error ? { error: overview.error } : {}),
      };
    }

    const [apiDevices, overview] = await Promise.all([
      this.listDevices(),
      nodes ? nodes.overview(force) : Promise.resolve<TailnetOverviewWithController | null>(null),
    ]);

    const localNodes = overview ? [...(overview.self ? [overview.self] : []), ...overview.peers] : [];
    const byNodeId = new Map<string, TailnetNode>();
    const byIp = new Map<string, TailnetNode>();
    for (const n of localNodes) {
      if (n.id) byNodeId.set(n.id, n);
      for (const ip of n.ips) if (ip) byIp.set(ip, n);
    }

    const nowMs = this.now();
    const devices: TailnetDevice[] = apiDevices.map((d) => {
      const local = (d.nodeId ? byNodeId.get(d.nodeId) : undefined)
        ?? d.addresses.map((ip) => byIp.get(ip)).find((n): n is TailnetNode => n !== undefined);
      const isSelf = local?.self ?? false;
      const keyExpiry = d.expires ?? local?.keyExpiry ?? null;
      const expired = local?.expired ?? (!d.keyExpiryDisabled && keyExpiry !== null ? Date.parse(keyExpiry) <= nowMs : false);
      return {
        id: d.id,
        nodeId: d.nodeId || local?.id || '',
        name: d.name || local?.name || d.hostname,
        dnsName: d.dnsName || local?.dns || '',
        hostName: d.hostname || local?.hostName || '',
        addresses: d.addresses.length > 0 ? d.addresses : (local?.ips ?? []),
        os: d.os || local?.os || '',
        self: isSelf,
        online: isSelf || d.online || (local?.online ?? false),
        lastSeen: d.lastSeen ?? local?.lastSeen ?? null,
        clientVersion: d.clientVersion || (isSelf ? (overview?.version ?? '') : ''),
        updateAvailable: d.updateAvailable,
        keyExpiry,
        keyExpiryDisabled: d.keyExpiryDisabled,
        expired,
        tags: d.tags,
        cosyee: local?.cosyee ?? null,
      };
    });

    devices.sort((a, b) => Number(b.self) - Number(a.self) || Number(b.online) - Number(a.online) || a.name.localeCompare(b.name));
    return {
      managed: true,
      tailnet: overview?.tailnet || extractTailnetFromDevices(apiDevices),
      devices,
      controller: overview?.controller ?? null,
    };
  }
}
