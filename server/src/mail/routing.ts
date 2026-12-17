// 自定义域名邮箱转发管理（Cloudflare Email Routing）。
// Cloudflare 是域名与规则的唯一数据源；本地只保存 API Token 与各域名默认转发邮箱（见 routingStore.ts）。
import type {
  MailAliasInput,
  MailAliasPatch,
  MailRoutingAlias,
  MailRoutingDestination,
  MailRoutingDomain,
  MailRoutingOverview,
} from '@cosyee/shared';
import { HttpError } from '../workspaces.js';
import { getDefaultRoutingStore, type MailRoutingStore } from './routingStore.js';

const DEFAULT_API_BASE = 'https://api.cloudflare.com/client/v4';
const PREFIX_RE = /^[a-z0-9](?:[a-z0-9._+-]{0,62}[a-z0-9])?$/;
const RESERVED_PREFIXES = new Set([
  'postmaster',
  'abuse',
  'admin',
  'hostmaster',
  'webmaster',
  'mailer-daemon',
  'noreply',
]);
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export interface MailRoutingOptions {
  store?: MailRoutingStore;
  fetchImpl?: typeof globalThis.fetch;
  apiBase?: string;
}

interface CfZone {
  id?: unknown;
  name?: unknown;
  account?: { id?: unknown } | null;
}

interface CfRouting {
  enabled?: unknown;
  status?: unknown;
  errors?: unknown;
}

interface CfEnvelope<T = unknown> {
  success?: unknown;
  result?: T;
  errors?: unknown;
  result_info?: unknown;
}

class CloudflareApiError extends Error {
  constructor(
    readonly upstreamStatus: number,
    readonly detail: string,
  ) {
    super(detail);
    this.name = 'CloudflareApiError';
  }
}

function summarizeCfErrors(raw: unknown): string {
  if (!raw || typeof raw !== 'object') return '';
  const errors = (raw as { errors?: unknown }).errors;
  if (Array.isArray(errors)) {
    const parts: string[] = [];
    for (const item of errors) {
      if (typeof item === 'string') {
        const text = item.trim();
        if (text) parts.push(text);
      } else if (item && typeof item === 'object') {
        const rec = item as { message?: unknown; code?: unknown };
        if (typeof rec.message === 'string' && rec.message.trim()) parts.push(rec.message.trim());
        else if (typeof rec.code === 'number' || (typeof rec.code === 'string' && rec.code.trim())) parts.push(String(rec.code));
      }
    }
    if (parts.length) return parts.join('；');
  }
  const fallback = (raw as { error?: unknown; message?: unknown }).error ?? (raw as { message?: unknown }).message;
  return typeof fallback === 'string' ? fallback.trim() : '';
}

function toHttpError(e: unknown, prefix: string): HttpError {
  if (e instanceof HttpError) return e;
  if (e instanceof CloudflareApiError) {
    const detail = e.detail || `HTTP ${e.upstreamStatus}`;
    const status = e.upstreamStatus === 404 ? 404 : e.upstreamStatus >= 400 && e.upstreamStatus < 500 ? 400 : 502;
    return new HttpError(status, `${prefix}：${detail}`);
  }
  const message = e instanceof Error ? e.message : String(e);
  return new HttpError(502, `${prefix}：${message}`);
}

function normalizePrefix(raw: unknown): string {
  const prefix = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (!prefix) throw new HttpError(400, '缺少邮箱前缀');
  if (!PREFIX_RE.test(prefix)) {
    throw new HttpError(400, '邮箱前缀格式无效：需以小写字母或数字开头和结尾，仅可包含 a-z、0-9、. _ + -，最长 64 位');
  }
  if (RESERVED_PREFIXES.has(prefix)) {
    throw new HttpError(400, `邮箱前缀 ${prefix} 为系统保留地址，不能使用`);
  }
  return prefix;
}

function normalizeEmail(raw: unknown): string {
  const email = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (!email || !EMAIL_RE.test(email)) throw new HttpError(400, '请填写有效的转发邮箱');
  return email;
}

function zoneAccountId(zone: CfZone): string {
  const account = zone.account;
  return account && typeof account === 'object' && typeof account.id === 'string' ? account.id : '';
}

function actionForwardValues(value: unknown): string[] {
  if (typeof value === 'string') {
    const v = value.trim();
    return v ? [v] : [];
  }
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const v = item.trim();
    if (v) out.push(v);
  }
  return out;
}

function splitLiteralAddress(value: string, domainName?: string): { prefix: string; domain: string } {
  const trimmed = value.trim();
  const at = trimmed.lastIndexOf('@');
  if (at <= 0) return { prefix: trimmed.toLowerCase(), domain: domainName?.trim() ?? '' };
  const fallbackDomain = trimmed.slice(at + 1);
  const domain = domainName && domainName.trim() ? domainName.trim() : fallbackDomain;
  const suffix = `@${domain.toLowerCase()}`;
  const prefix = trimmed.toLowerCase().endsWith(suffix)
    ? trimmed.slice(0, trimmed.length - suffix.length)
    : trimmed.slice(0, at);
  return { prefix: prefix.trim().toLowerCase(), domain };
}

function aliasFromRule(raw: unknown, domainName?: string): MailRoutingAlias | null {
  if (!raw || typeof raw !== 'object') return null;
  const rule = raw as Record<string, unknown>;
  const id = typeof rule.id === 'string' ? rule.id : '';
  if (!id) return null;
  const matchers = Array.isArray(rule.matchers) ? rule.matchers : [];
  // catch-all（matcher type:'all'）不计入别名
  if (matchers.some((m) => m && typeof m === 'object' && (m as { type?: unknown }).type === 'all')) return null;
  const literals = matchers.filter(
    (m): m is Record<string, unknown> => Boolean(m && typeof m === 'object' && (m as { type?: unknown }).type === 'literal'),
  );
  const literal = literals.find((m) => m.field === 'to') ?? literals[0];
  const value = typeof literal?.value === 'string' ? literal.value.trim() : '';
  if (!value) return null;
  const { prefix, domain } = splitLiteralAddress(value, domainName);
  if (!prefix) return null;
  const actions = Array.isArray(rule.actions) ? rule.actions : [];
  const forward = actions.find(
    (a): a is Record<string, unknown> => Boolean(a && typeof a === 'object' && (a as { type?: unknown }).type === 'forward'),
  );
  return {
    id,
    prefix,
    address: domain ? `${prefix}@${domain}` : prefix,
    to: actionForwardValues(forward?.value),
    enabled: Boolean(rule.enabled),
    tag: typeof rule.name === 'string' ? rule.name : '',
  };
}

function mapRules(raw: unknown, domainName: string): MailRoutingAlias[] {
  if (!Array.isArray(raw)) return [];
  const out: MailRoutingAlias[] = [];
  for (const item of raw) {
    const alias = aliasFromRule(item, domainName);
    if (alias) out.push(alias);
  }
  return out;
}

function mapDestinations(raw: unknown): MailRoutingDestination[] {
  if (!Array.isArray(raw)) return [];
  const out: MailRoutingDestination[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as { email?: unknown; verified?: unknown };
    const email = typeof rec.email === 'string' ? rec.email.trim() : '';
    if (!email) continue;
    const key = email.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    // CF 的 verified 可能是布尔值，也可能是验证时间戳字符串（null/空串表示未验证）
    out.push({ email, verified: Boolean(rec.verified) });
  }
  return out;
}

function routingErrors(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item === 'string') {
      if (item.trim()) out.push(item.trim());
    } else if (item && typeof item === 'object') {
      const message = (item as { message?: unknown }).message;
      if (typeof message === 'string' && message.trim()) out.push(message.trim());
    }
  }
  return out;
}

function totalPagesFrom(info: unknown): number {
  if (!info || typeof info !== 'object') return 1;
  const raw = (info as { total_pages?: unknown }).total_pages;
  const value = typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() ? Number(raw) : 1;
  if (!Number.isFinite(value) || value < 1) return 1;
  return Math.floor(value);
}

function invalidTokenOverview(detail: string): MailRoutingOverview {
  return {
    configured: true,
    tokenValid: false,
    error: `Cloudflare Token 无效或权限不足：${detail}`,
    domains: [],
  };
}

function isAliasRule(rule: unknown): boolean {
  if (!rule || typeof rule !== 'object') return false;
  const matchers = (rule as { matchers?: unknown }).matchers;
  if (!Array.isArray(matchers)) return false;
  return matchers.some(
    (matcher) => Boolean(matcher && typeof matcher === 'object' && (matcher as { type?: unknown }).type === 'literal'),
  );
}

export class MailRouting {
  private readonly store: MailRoutingStore;
  private readonly fetchImpl: typeof globalThis.fetch;
  private readonly apiBase: string;

  constructor(opts: MailRoutingOptions = {}) {
    this.store = opts.store ?? getDefaultRoutingStore();
    this.fetchImpl = opts.fetchImpl ?? globalThis.fetch;
    this.apiBase = (opts.apiBase ?? DEFAULT_API_BASE).replace(/\/+$/, '');
  }

  private async request<T>(
    token: string,
    method: 'GET' | 'POST' | 'PUT' | 'DELETE',
    path: string,
    body?: unknown,
  ): Promise<{ result: T; status: number; resultInfo: unknown }> {
    const url = `${this.apiBase}${path}`;
    let res: Response;
    try {
      res = await this.fetchImpl(url, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/json',
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
    } catch (e) {
      throw new CloudflareApiError(0, e instanceof Error ? e.message : String(e));
    }
    let raw: unknown = null;
    try {
      raw = await res.json();
    } catch {
      raw = null;
    }
    const ok = typeof res.ok === 'boolean' ? res.ok : res.status >= 200 && res.status < 300;
    if (!ok) {
      throw new CloudflareApiError(res.status, summarizeCfErrors(raw) || `HTTP ${res.status}`);
    }
    if (raw === null || typeof raw !== 'object') {
      if (res.status === 204) return { result: undefined as T, status: res.status, resultInfo: null };
      throw new CloudflareApiError(res.status, 'Cloudflare 返回了无效响应');
    }
    const env = raw as CfEnvelope<T>;
    if (env.success === false) {
      throw new CloudflareApiError(res.status, summarizeCfErrors(env) || 'Cloudflare 请求失败');
    }
    return { result: env.result as T, status: res.status, resultInfo: env.result_info ?? null };
  }

  /** 依 result_info.total_pages 翻页，汇总全部页的 result 数组 */
  private async getAllResults(token: string, path: string): Promise<unknown[]> {
    const first = await this.request<unknown>(token, 'GET', path);
    const out: unknown[] = Array.isArray(first.result) ? [...first.result] : [];
    const totalPages = totalPagesFrom(first.resultInfo);
    for (let page = 2; page <= totalPages; page++) {
      const sep = path.includes('?') ? '&' : '?';
      const next = await this.request<unknown>(token, 'GET', `${path}${sep}page=${page}`);
      if (Array.isArray(next.result)) out.push(...next.result);
    }
    return out;
  }

  private async listZones(token: string): Promise<CfZone[]> {
    const result = await this.getAllResults(token, '/zones?per_page=50');
    return result.filter((z) => z && typeof z === 'object') as CfZone[];
  }

  private async requireZone(zoneId: string, token: string): Promise<CfZone> {
    let zones: CfZone[];
    try {
      zones = await this.listZones(token);
    } catch (e) {
      throw toHttpError(e, '读取 Cloudflare 域名失败');
    }
    const zone = zones.find((z) => typeof z.id === 'string' && z.id === zoneId);
    if (!zone) throw new HttpError(404, '未找到该域名或没有权限');
    return zone;
  }

  private async getRouting(token: string, zoneId: string): Promise<CfRouting> {
    const { result } = await this.request<unknown>(token, 'GET', `/zones/${encodeURIComponent(zoneId)}/email/routing`);
    return result && typeof result === 'object' ? (result as CfRouting) : {};
  }

  private async listRules(token: string, zoneId: string): Promise<unknown[]> {
    return this.getAllResults(
      token,
      `/zones/${encodeURIComponent(zoneId)}/email/routing/rules?per_page=100`,
    );
  }

  private async listDestinations(token: string, accountId: string): Promise<MailRoutingDestination[]> {
    const result = await this.getAllResults(
      token,
      `/accounts/${encodeURIComponent(accountId)}/email/routing/addresses?per_page=100`,
    );
    return mapDestinations(result);
  }

  async getToken(): Promise<string> {
    const stored = await this.store.get();
    return typeof stored?.apiToken === 'string' ? stored.apiToken.trim() : '';
  }

  private async requireToken(): Promise<string> {
    const token = await this.getToken();
    if (!token) throw new HttpError(400, '请先配置 Cloudflare API Token');
    return token;
  }

  /** 校验 Token（GET /user/tokens/verify，result.status 必须为 active）后保存 */
  async saveToken(token: string): Promise<void> {
    if (typeof token !== 'string' || !token.trim()) throw new HttpError(400, '缺少 Cloudflare API Token');
    const trimmed = token.trim();
    let result: unknown;
    try {
      const res = await this.request<unknown>(trimmed, 'GET', '/user/tokens/verify');
      result = res.result;
    } catch (e) {
      throw toHttpError(e, 'Token 校验失败');
    }
    const status = result && typeof result === 'object' ? (result as { status?: unknown }).status : undefined;
    if (status !== 'active') {
      throw new HttpError(400, `Token 校验失败：Token 状态为 ${typeof status === 'string' && status ? status : '未知'}`);
    }
    await this.store.setToken(trimmed);
  }

  async clearToken(): Promise<void> {
    await this.store.clearToken();
  }

  async overview(): Promise<MailRoutingOverview> {
    const stored = await this.store.get();
    const token = typeof stored?.apiToken === 'string' ? stored.apiToken.trim() : '';
    if (!token) return { configured: false, tokenValid: false, domains: [] };
    const defaults = stored?.defaults && typeof stored.defaults === 'object' ? stored.defaults : {};

    let zones: CfZone[];
    try {
      zones = await this.listZones(token);
    } catch (e) {
      if (e instanceof CloudflareApiError && (e.upstreamStatus === 401 || e.upstreamStatus === 403)) {
        return invalidTokenOverview(e.detail);
      }
      throw toHttpError(e, '读取 Cloudflare 域名失败');
    }

    // 每个 zone 并行拉取 routing 与 rules；403/404 无权限的 zone 跳过
    let contexts: Array<{ zone: CfZone; zoneId: string; routing: CfRouting; rules: unknown[] } | null>;
    try {
      contexts = await Promise.all(
        zones.map(async (zone) => {
          const zoneId = typeof zone.id === 'string' ? zone.id : '';
          if (!zoneId) return null;
          try {
            const [routing, rules] = await Promise.all([
              this.getRouting(token, zoneId),
              this.listRules(token, zoneId),
            ]);
            return { zone, zoneId, routing, rules };
          } catch (e) {
            if (e instanceof CloudflareApiError && e.upstreamStatus === 401) throw e;
            if (e instanceof CloudflareApiError && (e.upstreamStatus === 403 || e.upstreamStatus === 404)) return null;
            throw toHttpError(e, '读取 Cloudflare 邮箱转发配置失败');
          }
        }),
      );
    } catch (e) {
      if (e instanceof CloudflareApiError && e.upstreamStatus === 401) return invalidTokenOverview(e.detail);
      throw toHttpError(e, '读取 Cloudflare 邮箱转发配置失败');
    }
    const active = contexts.filter((c): c is NonNullable<typeof c> => c !== null);

    // 按 accountId 合并 destinations：每个 account 只拉一次
    const accountIds = [...new Set(active.map((c) => zoneAccountId(c.zone)).filter(Boolean))];
    const destinationsByAccount = new Map<string, MailRoutingDestination[]>();
    try {
      await Promise.all(
        accountIds.map(async (accountId) => {
          try {
            destinationsByAccount.set(accountId, await this.listDestinations(token, accountId));
          } catch (e) {
            if (e instanceof CloudflareApiError && e.upstreamStatus === 401) throw e;
            if (e instanceof CloudflareApiError && (e.upstreamStatus === 403 || e.upstreamStatus === 404)) {
              destinationsByAccount.set(accountId, []);
              return;
            }
            throw toHttpError(e, '读取已验证转发地址失败');
          }
        }),
      );
    } catch (e) {
      if (e instanceof CloudflareApiError && e.upstreamStatus === 401) return invalidTokenOverview(e.detail);
      throw toHttpError(e, '读取已验证转发地址失败');
    }

    const domains: MailRoutingDomain[] = active.map(({ zone, zoneId, routing, rules }) => {
      const accountId = zoneAccountId(zone);
      const name = typeof zone.name === 'string' ? zone.name : '';
      const rawDefault = defaults[zoneId];
      return {
        zoneId,
        accountId,
        name,
        enabled: Boolean(routing.enabled),
        status: typeof routing.status === 'string' ? routing.status : '',
        errors: routingErrors(routing.errors),
        defaultTo: typeof rawDefault === 'string' ? rawDefault : '',
        destinations: destinationsByAccount.get(accountId) ?? [],
        aliases: mapRules(rules, name),
      };
    });
    return { configured: true, tokenValid: true, domains };
  }

  async createAlias(zoneId: string, input: MailAliasInput): Promise<MailRoutingAlias> {
    const prefix = normalizePrefix(input?.prefix);
    const to = normalizeEmail(input?.to);
    if (input?.tag !== undefined && typeof input.tag !== 'string') throw new HttpError(400, '标签必须是字符串');
    const tag = typeof input?.tag === 'string' ? input.tag.trim() : '';
    const token = await this.requireToken();

    const zone = await this.requireZone(zoneId, token);
    const domainName = typeof zone.name === 'string' ? zone.name.trim() : '';
    const accountId = zoneAccountId(zone);
    if (!domainName) throw new HttpError(502, 'Cloudflare 域名缺少名称');
    if (!accountId) throw new HttpError(502, 'Cloudflare 域名缺少账户信息');

    let rules: unknown[];
    let destinations: MailRoutingDestination[];
    try {
      [rules, destinations] = await Promise.all([
        this.listRules(token, zoneId),
        this.listDestinations(token, accountId),
      ]);
    } catch (e) {
      throw toHttpError(e, '读取域名转发配置失败');
    }

    const existing = mapRules(rules, domainName);
    if (existing.some((a) => a.prefix.toLowerCase() === prefix || a.address.toLowerCase() === `${prefix}@${domainName}`.toLowerCase())) {
      throw new HttpError(400, `前缀 ${prefix} 在该域名下已存在`);
    }

    const destination = destinations.find((d) => d.email.toLowerCase() === to);
    if (!destination) {
      try {
        await this.request<unknown>(
          token,
          'POST',
          `/accounts/${encodeURIComponent(accountId)}/email/routing/addresses`,
          { email: to },
        );
      } catch (e) {
        throw toHttpError(e, '发送验证邮件失败');
      }
      throw new HttpError(400, `已向 ${to} 发送验证邮件，请先完成验证后再创建`);
    }
    if (!destination.verified) {
      throw new HttpError(400, `目的邮箱 ${to} 尚未验证，请先到 Cloudflare 完成验证后再创建`);
    }

    const ruleBody = {
      name: tag,
      enabled: true,
      matchers: [{ type: 'literal', field: 'to', value: `${prefix}@${domainName}` }],
      actions: [{ type: 'forward', value: [to] }],
    };
    let created: unknown;
    try {
      const res = await this.request<unknown>(
        token,
        'POST',
        `/zones/${encodeURIComponent(zoneId)}/email/routing/rules`,
        ruleBody,
      );
      created = res.result;
    } catch (e) {
      throw toHttpError(e, '创建别名失败');
    }
    const createdId =
      created && typeof created === 'object' && typeof (created as { id?: unknown }).id === 'string'
        ? (created as { id: string }).id
        : '';
    const alias = aliasFromRule(created, domainName) ?? {
      id: createdId,
      prefix,
      address: `${prefix}@${domainName}`,
      to: [to],
      enabled: true,
      tag,
    };

    const latest = await this.store.get();
    const currentDefault = latest?.defaults && typeof latest.defaults === 'object' ? latest.defaults[zoneId] : '';
    if (typeof currentDefault !== 'string' || !currentDefault.trim()) {
      await this.store.setDefault(zoneId, to);
    }
    return alias;
  }

  private async assertDestinationVerified(email: string, zoneId: string, token: string): Promise<void> {
    const zone = await this.requireZone(zoneId, token);
    const accountId = zoneAccountId(zone);
    if (!accountId) throw new HttpError(502, 'Cloudflare 域名缺少账户信息');
    let destinations: MailRoutingDestination[];
    try {
      destinations = await this.listDestinations(token, accountId);
    } catch (e) {
      throw toHttpError(e, '读取已验证转发地址失败');
    }
    const hit = destinations.find((d) => d.email.toLowerCase() === email.toLowerCase());
    if (!hit) {
      throw new HttpError(400, `目的邮箱 ${email} 尚未在 Cloudflare 中验证，请先添加并完成验证后再修改转发目标`);
    }
    if (!hit.verified) {
      throw new HttpError(400, `目的邮箱 ${email} 尚未验证，请先到 Cloudflare 完成验证后再修改转发目标`);
    }
  }

  async updateAlias(zoneId: string, ruleId: string, patch: MailAliasPatch): Promise<MailRoutingAlias> {
    if (!patch || typeof patch !== 'object') throw new HttpError(400, '缺少更新内容');
    if (patch.enabled !== undefined && typeof patch.enabled !== 'boolean') throw new HttpError(400, 'enabled 必须是布尔值');
    if (patch.to !== undefined && typeof patch.to !== 'string') throw new HttpError(400, '请填写有效的转发邮箱');
    if (patch.tag !== undefined && typeof patch.tag !== 'string') throw new HttpError(400, '标签必须是字符串');
    const nextTo = patch.to !== undefined ? normalizeEmail(patch.to) : undefined;
    const nextTag = patch.tag !== undefined ? patch.tag.trim() : undefined;
    const token = await this.requireToken();

    let current: unknown;
    try {
      const res = await this.request<unknown>(
        token,
        'GET',
        `/zones/${encodeURIComponent(zoneId)}/email/routing/rules/${encodeURIComponent(ruleId)}`,
      );
      current = res.result;
    } catch (e) {
      if (e instanceof CloudflareApiError && e.upstreamStatus === 404) throw new HttpError(404, '未找到该别名规则');
      throw toHttpError(e, '读取别名规则失败');
    }
    if (!current || typeof current !== 'object') throw new HttpError(502, 'Cloudflare 返回的规则数据无效');
    const rule = current as Record<string, unknown>;
    if (!isAliasRule(rule)) throw new HttpError(400, '该规则不是别名规则，无法修改');
    const next: Record<string, unknown> = { ...rule };

    if (patch.enabled !== undefined) next.enabled = patch.enabled;
    if (nextTag !== undefined) next.name = nextTag;
    if (nextTo !== undefined) {
      const actions = Array.isArray(rule.actions)
        ? rule.actions.map((a) => (a && typeof a === 'object' ? { ...(a as Record<string, unknown>) } : a))
        : [];
      const forwardIndex = actions.findIndex(
        (a) => Boolean(a && typeof a === 'object' && (a as { type?: unknown }).type === 'forward'),
      );
      const currentValues =
        forwardIndex >= 0
          ? actionForwardValues((actions[forwardIndex] as { value?: unknown }).value)
          : [];
      const changed = !currentValues.some((v) => v.toLowerCase() === nextTo);
      if (forwardIndex < 0 || changed) {
        await this.assertDestinationVerified(nextTo, zoneId, token);
      }
      if (forwardIndex >= 0) {
        actions[forwardIndex] = { ...(actions[forwardIndex] as Record<string, unknown>), value: [nextTo] };
      } else {
        actions.push({ type: 'forward', value: [nextTo] });
      }
      next.actions = actions;
    }

    let updated: unknown;
    try {
      const res = await this.request<unknown>(
        token,
        'PUT',
        `/zones/${encodeURIComponent(zoneId)}/email/routing/rules/${encodeURIComponent(ruleId)}`,
        next,
      );
      updated = res.result;
    } catch (e) {
      throw toHttpError(e, '更新别名失败');
    }
    const alias = aliasFromRule(updated) ?? aliasFromRule(next) ?? aliasFromRule(rule);
    if (!alias) throw new HttpError(502, 'Cloudflare 返回的规则数据无效');
    return alias;
  }

  async deleteAlias(zoneId: string, ruleId: string): Promise<void> {
    const token = await this.requireToken();
    let current: unknown;
    try {
      const res = await this.request<unknown>(
        token,
        'GET',
        `/zones/${encodeURIComponent(zoneId)}/email/routing/rules/${encodeURIComponent(ruleId)}`,
      );
      current = res.result;
    } catch (e) {
      if (e instanceof CloudflareApiError && e.upstreamStatus === 404) throw new HttpError(404, '未找到该别名规则');
      throw toHttpError(e, '读取别名规则失败');
    }
    if (!isAliasRule(current)) throw new HttpError(400, '该规则不是别名规则，无法删除');
    try {
      await this.request<unknown>(
        token,
        'DELETE',
        `/zones/${encodeURIComponent(zoneId)}/email/routing/rules/${encodeURIComponent(ruleId)}`,
      );
    } catch (e) {
      if (e instanceof CloudflareApiError && e.upstreamStatus === 404) throw new HttpError(404, '未找到该别名规则');
      throw toHttpError(e, '删除别名失败');
    }
  }

  /** 域级默认转发只写本地 store（仅用于新建别名预填），不调用 Cloudflare */
  async setDomainDefault(zoneId: string, email: string): Promise<void> {
    if (!zoneId || !zoneId.trim()) throw new HttpError(400, '缺少域名 ID');
    const normalized = normalizeEmail(email);
    await this.store.setDefault(zoneId, normalized);
  }
}
