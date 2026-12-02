// Tailscale 后台的网页会话：在内置浏览器后台标签里打开 login.tailscale.com/admin/machines，
// 用页面自己的 fetch（带用户登录后的 cookie）调后台网页使用的内部接口。
//
// 内部接口不公开，路径与请求格式全部集中在 ADMIN_API 里。改版或抓包修正时只改这一处。
// 已确认：未登录时 /admin/api/* 返回 403 {"status":"error","error":"forbidden - not logged in"}。
// 其余路径与字段是按后台网页的请求整理的，登录后需要实测核对（见 normalizeMachine 的兼容取值）。
//
// 保护：写操作失败不重试；会话过期返回 loggedIn=false，由界面提示用户在内置浏览器里重新登录。
import type { TailnetAdminBatchResult, TailnetAdminMachine, TailnetAdminState } from '@cosyee/shared';
import type { BackgroundTab, BackgroundTabOptions } from '../browser/cdpTab.js';

export const ADMIN_ORIGIN = 'https://login.tailscale.com';
export const CONSOLE_URL = `${ADMIN_ORIGIN}/admin/machines`;

interface Endpoint {
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  path: string;
}

export const ADMIN_API = {
  machines: (): Endpoint => ({ method: 'GET', path: '/admin/api/machines' }),
  deleteMachine: (id: string): Endpoint => ({ method: 'DELETE', path: `/admin/api/machines/${encodeURIComponent(id)}` }),
  renameMachine: (id: string): Endpoint => ({ method: 'POST', path: `/admin/api/machines/${encodeURIComponent(id)}/name` }),
  keyExpiry: (id: string): Endpoint => ({ method: 'POST', path: `/admin/api/machines/${encodeURIComponent(id)}/key` }),
  /** 访问策略原文（HuJSON） */
  getPolicy: (): Endpoint => ({ method: 'GET', path: '/admin/api/acls' }),
  setPolicy: (): Endpoint => ({ method: 'POST', path: '/admin/api/acls' }),
};

/** 页面里执行的 fetch 的结果 */
interface PageResponse {
  status: number;
  text: string;
}

export class AdminNotLoggedIn extends Error {
  constructor() {
    super('内置浏览器里没有登录 Tailscale 后台');
    this.name = 'AdminNotLoggedIn';
  }
}

/** 页面里执行：带 cookie 发请求，CSRF 令牌从 meta 标签或 cookie 里取（后台若改用别的头，在这里补） */
export function pageFetchScript(ep: Endpoint, body?: unknown): string {
  const init = {
    method: ep.method,
    body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
    contentType: typeof body === 'string' ? 'text/plain' : 'application/json',
  };
  return `(async () => {
    const init = ${JSON.stringify(init)};
    const headers = { Accept: 'application/json' };
    if (init.body !== undefined) headers['Content-Type'] = init.contentType;
    const meta = document.querySelector('meta[name="csrf-token"], meta[name="csrf"]');
    const ck = document.cookie.split('; ').find((c) => /^(csrf|xsrf|_csrf)/i.test(c));
    const token = (meta && meta.content) || (ck ? decodeURIComponent(ck.split('=').slice(1).join('=')) : '');
    if (token && init.method !== 'GET') headers['X-CSRF-Token'] = token;
    const r = await fetch(${JSON.stringify(ep.path)}, { method: init.method, headers, body: init.body, credentials: 'include' });
    return { status: r.status, text: await r.text() };
  })()`;
}

const str = (v: unknown): string => (typeof v === 'string' ? v : typeof v === 'number' ? String(v) : '');
const pick = (o: Record<string, unknown>, ...keys: string[]): unknown => {
  for (const k of keys) if (o[k] !== undefined && o[k] !== null) return o[k];
  return undefined;
};
const ZERO_TIME = /^0001-01-01/;
const timeOrNull = (v: unknown) => {
  const s = str(v);
  return s && !ZERO_TIME.test(s) ? s : null;
};

export function normalizeMachine(raw: unknown): TailnetAdminMachine | null {
  if (!raw || typeof raw !== 'object') return null;
  const m = raw as Record<string, unknown>;
  const id = str(pick(m, 'id', 'ID', 'machineId', 'nodeId', 'stableId'));
  if (!id) return null;
  const addrs = pick(m, 'addresses', 'ipAddresses', 'IPs', 'ips');
  const name = str(pick(m, 'name', 'displayName', 'hostname', 'hostName', 'Name'));
  return {
    id,
    nodeId: str(pick(m, 'nodeId', 'stableId', 'StableID', 'nodeStableId')),
    name: name.split('.')[0] ?? name,
    addresses: Array.isArray(addrs) ? addrs.map(str).filter(Boolean) : [],
    os: str(pick(m, 'os', 'OS')),
    clientVersion: str(pick(m, 'clientVersion', 'version', 'ipnVersion')),
    lastSeen: timeOrNull(pick(m, 'lastSeen', 'LastSeen')),
    online: pick(m, 'connectedToControl', 'online', 'isOnline') === true,
    keyExpiryDisabled: pick(m, 'keyExpiryDisabled', 'KeyExpiryDisabled') === true,
    expires: timeOrNull(pick(m, 'expires', 'keyExpiry', 'KeyExpiry')),
  };
}

/** 后台响应的外壳：{"status":"ok","data":...} 或直接是数据 */
export function unwrap(text: string): unknown {
  const v: unknown = text ? JSON.parse(text) : null;
  if (v && typeof v === 'object' && !Array.isArray(v)) {
    const o = v as Record<string, unknown>;
    if (o.status === 'error') throw new Error(str(o.error) || '后台返回错误');
    if ('data' in o) return o.data;
  }
  return v;
}

export function parseMachines(text: string): TailnetAdminMachine[] {
  const d = unwrap(text);
  const list = Array.isArray(d) ? d : d && typeof d === 'object' ? (pick(d as Record<string, unknown>, 'machines', 'nodes', 'devices') ?? []) : [];
  return (Array.isArray(list) ? list : []).map(normalizeMachine).filter((m): m is TailnetAdminMachine => m !== null);
}

// ───────── 对端中继 grant：只增删带 // cosyee-relay 标记的那一行 ─────────

export const RELAY_MARK = '// cosyee-relay';

export function relayGrantLine(ip: string): string {
  return `{"src": ["autogroup:member"], "dst": ["${ip}"], "app": {"tailscale.com/cap/relay": []}}, ${RELAY_MARK}`;
}

const isOurLine = (line: string, ip: string) => line.includes(RELAY_MARK) && line.includes(`"${ip}"`);

/** 在 grants 数组开头插入；没有 grants 时在顶层对象开头新建。已有时原样返回 */
export function addRelayGrant(policy: string, ip: string): string {
  if (policy.split('\n').some((l) => isOurLine(l, ip))) return policy;
  const grants = /"grants"\s*:\s*\[/.exec(policy);
  if (grants) {
    const at = grants.index + grants[0].length;
    return `${policy.slice(0, at)}\n    ${relayGrantLine(ip)}${policy.slice(at)}`;
  }
  const top = policy.indexOf('{');
  if (top < 0) throw new Error('访问策略格式不认识');
  return `${policy.slice(0, top + 1)}\n  "grants": [\n    ${relayGrantLine(ip)}\n  ],${policy.slice(top + 1)}`;
}

export function removeRelayGrant(policy: string, ip: string): string {
  return policy
    .split('\n')
    .filter((l) => !isOurLine(l, ip))
    .join('\n');
}

// ───────── 会话 ─────────

/** 未登录时后台页会跳到 /login 或 /start */
export function onLoginPage(url: string): boolean {
  try {
    return /^\/(login|start)\b/.test(new URL(url).pathname);
  } catch {
    return false;
  }
}

export type TabRunner = <T>(url: string, fn: (tab: BackgroundTab) => Promise<T>, o?: BackgroundTabOptions) => Promise<T>;

export class TailnetAdmin {
  constructor(private readonly runTab: TabRunner) {}

  private async session<T>(fn: (call: (ep: Endpoint, body?: unknown) => Promise<string>) => Promise<T>): Promise<T> {
    return this.runTab(
      CONSOLE_URL,
      async (tab) => {
        if (onLoginPage(await tab.url())) throw new AdminNotLoggedIn();
        const call = async (ep: Endpoint, body?: unknown): Promise<string> => {
          const r = await tab.evaluate<PageResponse>(pageFetchScript(ep, body));
          if (r.status === 401 || r.status === 403) throw new AdminNotLoggedIn();
          if (r.status < 200 || r.status >= 300) {
            let msg = `后台返回 HTTP ${r.status}`;
            try {
              unwrap(r.text);
            } catch (e) {
              msg = e instanceof Error ? e.message : msg;
            }
            throw new Error(msg);
          }
          return r.text;
        };
        return fn(call);
      },
      { timeoutMs: 60_000, dwellMs: [300, 600] },
    );
  }

  async state(): Promise<TailnetAdminState> {
    try {
      const machines = await this.session(async (call) => parseMachines(await call(ADMIN_API.machines())));
      return { loggedIn: true, machines, consoleUrl: CONSOLE_URL };
    } catch (e) {
      if (e instanceof AdminNotLoggedIn) return { loggedIn: false, machines: [], consoleUrl: CONSOLE_URL };
      return { loggedIn: true, machines: [], consoleUrl: CONSOLE_URL, error: e instanceof Error ? e.message : String(e) };
    }
  }

  /** 逐个删除，遇到第一个失败就停（不重试） */
  async deleteMachines(ids: string[]): Promise<TailnetAdminBatchResult> {
    return this.session(async (call) => {
      const done: string[] = [];
      for (const id of ids) {
        try {
          await call(ADMIN_API.deleteMachine(id));
          done.push(id);
        } catch (e) {
          if (e instanceof AdminNotLoggedIn) throw e;
          return { done, failed: { id, error: e instanceof Error ? e.message : String(e) } };
        }
      }
      return { done };
    });
  }

  async rename(id: string, name: string): Promise<void> {
    await this.session((call) => call(ADMIN_API.renameMachine(id), { name }));
  }

  async setKeyExpiryDisabled(id: string, disabled: boolean): Promise<void> {
    await this.session((call) => call(ADMIN_API.keyExpiry(id), { keyExpiryDisabled: disabled }));
  }

  /** 读策略 → 增删我们那一行 → 写回；内容没变就不写 */
  async setRelayGrant(ip: string, enabled: boolean): Promise<void> {
    await this.session(async (call) => {
      const raw = await call(ADMIN_API.getPolicy());
      let policy: string;
      try {
        const d = unwrap(raw);
        policy = typeof d === 'string' ? d : d && typeof d === 'object' ? str(pick(d as Record<string, unknown>, 'acl', 'policy', 'hujson')) : '';
      } catch {
        policy = raw;
      }
      if (!policy) throw new Error('读不到访问策略');
      const next = enabled ? addRelayGrant(policy, ip) : removeRelayGrant(policy, ip);
      if (next === policy) return;
      try {
        await call(ADMIN_API.setPolicy(), next);
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        // 策略由 GitOps 管理时后台拒绝在线修改
        throw new Error(/gitops|managed externally|locked/i.test(msg) ? '访问策略由 GitOps 管理，后台不允许在线修改，请在仓库里加这条 grant' : msg);
      }
    });
  }
}
