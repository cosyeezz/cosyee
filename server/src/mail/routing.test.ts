import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { MailAliasInput, MailRoutingAlias } from '@cosyee/shared';
import { MailRouting } from './routing.js';
import {
  RoutingStore,
  createRoutingStore,
  type MailRoutingStore,
  type MailRoutingStored,
  type RoutingVaultHost,
} from './routingStore.js';
import { HttpError } from '../workspaces.js';

const API_BASE = 'https://api.cloudflare.com/client/v4';

interface RecordedRequest {
  method: string;
  url: string;
  path: string;
  body: unknown;
  headers: Record<string, string>;
}

interface Route {
  method?: string;
  match: RegExp;
  reply: (req: RecordedRequest) => Response | Promise<Response>;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function cfOk(result: unknown, status = 200): Response {
  return jsonResponse({ success: true, result, errors: [] }, status);
}

function cfFail(message: string, status: number): Response {
  return jsonResponse({ success: false, errors: [{ code: status, message }], result: null }, status);
}

function cfPage(result: unknown, info: { page: number; totalPages: number; perPage?: number }): Response {
  return jsonResponse({
    success: true,
    result,
    errors: [],
    result_info: { page: info.page, per_page: info.perPage ?? 100, total_pages: info.totalPages },
  });
}

function makeFetch(routes: Route[]) {
  const calls: RecordedRequest[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method ?? 'GET').toUpperCase();
    const rawHeaders = (init?.headers ?? {}) as Record<string, string>;
    const headers: Record<string, string> = {};
    for (const [key, value] of Object.entries(rawHeaders)) headers[key.toLowerCase()] = String(value);
    let body: unknown;
    if (typeof init?.body === 'string') {
      try {
        body = JSON.parse(init.body);
      } catch {
        body = init.body;
      }
    }
    const req: RecordedRequest = {
      method,
      url,
      path: url.startsWith(API_BASE) ? url.slice(API_BASE.length) : url,
      body,
      headers,
    };
    calls.push(req);
    const route = routes.find((r) => (!r.method || r.method === method) && r.match.test(req.path));
    if (!route) throw new Error(`unexpected request ${method} ${req.path}`);
    return route.reply(req);
  }) as unknown as typeof globalThis.fetch;
  return { fetchImpl, calls };
}

function memoryStore(initial: Partial<MailRoutingStored> = {}): MailRoutingStore & { data: MailRoutingStored } {
  const data: MailRoutingStored = {
    apiToken: initial.apiToken ?? '',
    defaults: { ...(initial.defaults ?? {}) },
  };
  return {
    data,
    async get() {
      return { apiToken: data.apiToken, defaults: { ...data.defaults } };
    },
    async setToken(token: string) {
      data.apiToken = token;
    },
    async clearToken() {
      data.apiToken = '';
    },
    async setDefault(zoneId: string, email: string) {
      data.defaults[zoneId] = email;
    },
  };
}

function makeRouting(opts: { store?: MailRoutingStore; routes: Route[] }): {
  routing: MailRouting;
  calls: RecordedRequest[];
  store: MailRoutingStore;
} {
  const { fetchImpl, calls } = makeFetch(opts.routes);
  const store = opts.store ?? memoryStore({ apiToken: 'secret-token' });
  return {
    routing: new MailRouting({ store, fetchImpl, apiBase: API_BASE }),
    calls,
    store,
  };
}

const z1 = { id: 'z1', name: 'example.com', account: { id: 'acc1' } };
const z3 = { id: 'z3', name: 'second.dev', account: { id: 'acc1' } };

let tmpDir: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-routing-test-'));
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('MailRouting overview', () => {
  it('未配置 Token 时返回未配置且不请求 Cloudflare', async () => {
    const { routing, calls } = makeRouting({ store: memoryStore(), routes: [] });
    await expect(routing.overview()).resolves.toEqual({ configured: false, tokenValid: false, domains: [] });
    expect(calls).toHaveLength(0);
  });

  it.each([401, 403])('Token 无效（HTTP %i）时返回 configured:true, tokenValid:false 且不回显 Token', async (status) => {
    const { routing } = makeRouting({
      store: memoryStore({ apiToken: 'secret-token' }),
      routes: [{ method: 'GET', match: /^\/zones\?per_page=50$/, reply: () => cfFail('Invalid API Token', status) }],
    });
    const overview = await routing.overview();
    expect(overview.configured).toBe(true);
    expect(overview.tokenValid).toBe(false);
    expect(overview.error).toContain('Invalid API Token');
    expect(overview.domains).toEqual([]);
    expect(JSON.stringify(overview)).not.toContain('secret-token');
  });

  it('后续子请求（routing / rules / addresses）遇 401 时统一返回 tokenValid:false', async () => {
    const cases: Array<{ name: string; routes: Route[] }> = [
      {
        name: 'routing',
        routes: [
          { method: 'GET', match: /^\/zones\?per_page=50$/, reply: () => cfOk([z1]) },
          {
            method: 'GET',
            match: /^\/zones\/z1\/email\/routing$/,
            reply: () => cfFail('Invalid API Token', 401),
          },
          {
            method: 'GET',
            match: /^\/zones\/z1\/email\/routing\/rules\?per_page=100$/,
            reply: () => cfOk([]),
          },
        ],
      },
      {
        name: 'rules',
        routes: [
          { method: 'GET', match: /^\/zones\?per_page=50$/, reply: () => cfOk([z1]) },
          {
            method: 'GET',
            match: /^\/zones\/z1\/email\/routing$/,
            reply: () => cfOk({ enabled: true, status: 'ready', errors: [] }),
          },
          {
            method: 'GET',
            match: /^\/zones\/z1\/email\/routing\/rules\?per_page=100$/,
            reply: () => cfFail('Invalid API Token', 401),
          },
        ],
      },
      {
        name: 'addresses',
        routes: [
          { method: 'GET', match: /^\/zones\?per_page=50$/, reply: () => cfOk([z1]) },
          {
            method: 'GET',
            match: /^\/zones\/z1\/email\/routing$/,
            reply: () => cfOk({ enabled: true, status: 'ready', errors: [] }),
          },
          {
            method: 'GET',
            match: /^\/zones\/z1\/email\/routing\/rules\?per_page=100$/,
            reply: () => cfOk([]),
          },
          {
            method: 'GET',
            match: /^\/accounts\/acc1\/email\/routing\/addresses\?per_page=100$/,
            reply: () => cfFail('Invalid API Token', 401),
          },
        ],
      },
    ];
    for (const item of cases) {
      const { routing } = makeRouting({ store: memoryStore({ apiToken: 'tok' }), routes: item.routes });
      const overview = await routing.overview();
      expect(overview, item.name).toMatchObject({ configured: true, tokenValid: false, domains: [] });
      expect(overview.error, item.name).toContain('Invalid API Token');
    }
  });

  it('按 result_info.total_pages 翻页拉取 zones / rules / addresses，且同账户 addresses 只拉一次', async () => {
    const z2 = { id: 'z2', name: 'second.dev', account: { id: 'acc1' } };
    const rule1 = {
      id: 'r1',
      name: '标签一',
      enabled: true,
      matchers: [{ type: 'literal', field: 'to', value: 'alice@example.com' }],
      actions: [{ type: 'forward', value: ['a@example.org'] }],
    };
    const rule2 = {
      id: 'r2',
      name: '标签二',
      enabled: true,
      matchers: [{ type: 'literal', field: 'to', value: 'bob@example.com' }],
      actions: [{ type: 'forward', value: ['b@example.org'] }],
    };
    const { routing, calls } = makeRouting({
      store: memoryStore({ apiToken: 'tok' }),
      routes: [
        {
          method: 'GET',
          match: /^\/zones\?per_page=50$/,
          reply: () => cfPage([z1], { page: 1, totalPages: 2, perPage: 50 }),
        },
        {
          method: 'GET',
          match: /^\/zones\?per_page=50&page=2$/,
          reply: () => cfPage([z2], { page: 2, totalPages: 2, perPage: 50 }),
        },
        {
          method: 'GET',
          match: /^\/zones\/z1\/email\/routing$/,
          reply: () => cfOk({ enabled: true, status: 'ready', errors: [] }),
        },
        {
          method: 'GET',
          match: /^\/zones\/z1\/email\/routing\/rules\?per_page=100$/,
          reply: () => cfPage([rule1], { page: 1, totalPages: 2 }),
        },
        {
          method: 'GET',
          match: /^\/zones\/z1\/email\/routing\/rules\?per_page=100&page=2$/,
          reply: () => cfPage([rule2], { page: 2, totalPages: 2 }),
        },
        {
          method: 'GET',
          match: /^\/zones\/z2\/email\/routing$/,
          reply: () => cfOk({ enabled: true, status: 'ready', errors: [] }),
        },
        {
          method: 'GET',
          match: /^\/zones\/z2\/email\/routing\/rules\?per_page=100$/,
          reply: () => cfOk([]),
        },
        {
          method: 'GET',
          match: /^\/accounts\/acc1\/email\/routing\/addresses\?per_page=100$/,
          reply: () => cfPage([{ email: 'a@example.org', verified: true }], { page: 1, totalPages: 2 }),
        },
        {
          method: 'GET',
          match: /^\/accounts\/acc1\/email\/routing\/addresses\?per_page=100&page=2$/,
          reply: () => cfPage([{ email: 'b@example.org', verified: true }], { page: 2, totalPages: 2 }),
        },
      ],
    });

    const overview = await routing.overview();
    expect(overview.configured).toBe(true);
    expect(overview.tokenValid).toBe(true);
    expect(overview.domains.map((d) => d.zoneId)).toEqual(['z1', 'z2']);
    expect(overview.domains[0]!.aliases.map((a) => a.id)).toEqual(['r1', 'r2']);
    expect(overview.domains[0]!.destinations.map((d) => d.email)).toEqual(['a@example.org', 'b@example.org']);
    expect(overview.domains[1]!.aliases).toEqual([]);
    expect(overview.domains[1]!.destinations).toEqual(overview.domains[0]!.destinations);

    expect(calls.filter((c) => c.path.startsWith('/zones?')).map((c) => c.path)).toEqual([
      '/zones?per_page=50',
      '/zones?per_page=50&page=2',
    ]);
    expect(
      calls
        .filter((c) => c.path.startsWith('/zones/z1/email/routing/rules'))
        .map((c) => c.path),
    ).toEqual([
      '/zones/z1/email/routing/rules?per_page=100',
      '/zones/z1/email/routing/rules?per_page=100&page=2',
    ]);
    expect(
      calls
        .filter((c) => c.path.includes('/email/routing/addresses'))
        .map((c) => c.path),
    ).toEqual([
      '/accounts/acc1/email/routing/addresses?per_page=100',
      '/accounts/acc1/email/routing/addresses?per_page=100&page=2',
    ]);
  });

  it('映射域名 / 规则 / 目的地，跳过 catch-all 与 403 zone，并按账户只拉一次地址', async () => {
    const z2 = { id: 'z2', name: 'blocked.com', account: { id: 'acc2' } };
    const store = memoryStore({ apiToken: 'tok', defaults: { z1: 'def@example.org' } });
    const { routing, calls } = makeRouting({
      store,
      routes: [
        {
          method: 'GET',
          match: /^\/zones\?per_page=50$/,
          reply: () => cfOk([z1, z2, z3]),
        },
        {
          method: 'GET',
          match: /^\/zones\/z1\/email\/routing$/,
          reply: () => cfOk({ enabled: true, status: 'ready', errors: [] }),
        },
        {
          method: 'GET',
          match: /^\/zones\/z1\/email\/routing\/rules\?per_page=100$/,
          reply: () =>
            cfOk([
              {
                id: 'catch-all',
                name: 'catch',
                enabled: true,
                matchers: [{ type: 'all' }],
                actions: [{ type: 'forward', value: ['drop@example.org'] }],
              },
              {
                id: 'r1',
                name: '购物',
                enabled: true,
                matchers: [{ type: 'literal', field: 'to', value: 'Alice@Example.com' }],
                actions: [{ type: 'forward', value: ['dest@example.org'] }],
              },
              {
                id: 'r2',
                name: null,
                enabled: false,
                matchers: [{ type: 'literal', field: 'to', value: 'bob@example.com' }],
                actions: [{ type: 'forward', value: 'dest2@example.org' }],
              },
            ]),
        },
        {
          method: 'GET',
          match: /^\/zones\/z2\/email\/routing$/,
          reply: () => cfFail('Forbidden', 403),
        },
        {
          method: 'GET',
          match: /^\/zones\/z2\/email\/routing\/rules\?per_page=100$/,
          reply: () => cfFail('Forbidden', 403),
        },
        {
          method: 'GET',
          match: /^\/zones\/z3\/email\/routing$/,
          reply: () => cfOk({ enabled: false, status: 'misconfigured', errors: [{ code: 1, message: 'SPF record missing' }] }),
        },
        {
          method: 'GET',
          match: /^\/zones\/z3\/email\/routing\/rules\?per_page=100$/,
          reply: () => cfOk([]),
        },
        {
          method: 'GET',
          match: /^\/accounts\/acc1\/email\/routing\/addresses\?per_page=100$/,
          reply: () =>
            cfOk([
              { email: 'dest@example.org', verified: '2024-01-01T00:00:00Z' },
              { email: 'pending@example.org', verified: null },
            ]),
        },
      ],
    });

    const overview = await routing.overview();
    expect(overview.configured).toBe(true);
    expect(overview.tokenValid).toBe(true);
    expect(overview.domains.map((d) => d.zoneId)).toEqual(['z1', 'z3']);

    const d1 = overview.domains[0]!;
    expect(d1).toMatchObject({
      zoneId: 'z1',
      accountId: 'acc1',
      name: 'example.com',
      enabled: true,
      status: 'ready',
      errors: [],
      defaultTo: 'def@example.org',
    });
    expect(d1.destinations).toEqual([
      { email: 'dest@example.org', verified: true },
      { email: 'pending@example.org', verified: false },
    ]);
    expect(d1.aliases).toEqual([
      {
        id: 'r1',
        prefix: 'alice',
        address: 'alice@example.com',
        to: ['dest@example.org'],
        enabled: true,
        tag: '购物',
      },
      {
        id: 'r2',
        prefix: 'bob',
        address: 'bob@example.com',
        to: ['dest2@example.org'],
        enabled: false,
        tag: '',
      },
    ]);

    const d3 = overview.domains[1]!;
    expect(d3).toMatchObject({
      zoneId: 'z3',
      accountId: 'acc1',
      name: 'second.dev',
      enabled: false,
      status: 'misconfigured',
      errors: ['SPF record missing'],
      defaultTo: '',
      aliases: [],
    });
    expect(d3.destinations).toEqual(d1.destinations);

    const addressCalls = calls.filter((c) => c.path.includes('/email/routing/addresses'));
    expect(addressCalls).toHaveLength(1);
    expect(addressCalls[0]!.path).toBe('/accounts/acc1/email/routing/addresses?per_page=100');
  });

  it('Cloudflare 错误（HTTP 500）转中文错误并保留原文摘要', async () => {
    const { routing } = makeRouting({
      store: memoryStore({ apiToken: 'tok' }),
      routes: [
        {
          method: 'GET',
          match: /^\/zones\?per_page=50$/,
          reply: () => cfFail('Internal error', 500),
        },
      ],
    });
    await expect(routing.overview()).rejects.toMatchObject({
      status: 502,
      message: expect.stringContaining('读取 Cloudflare 域名失败：Internal error'),
    });
  });

  it('zones 成功但某 zone 请求 500 时抛出中文错误', async () => {
    const { routing } = makeRouting({
      store: memoryStore({ apiToken: 'tok' }),
      routes: [
        { method: 'GET', match: /^\/zones\?per_page=50$/, reply: () => cfOk([z1]) },
        {
          method: 'GET',
          match: /^\/zones\/z1\/email\/routing$/,
          reply: () => cfOk({ enabled: true, status: 'ready', errors: [] }),
        },
        {
          method: 'GET',
          match: /^\/zones\/z1\/email\/routing\/rules\?per_page=100$/,
          reply: () => cfFail('Rate limited', 500),
        },
      ],
    });
    await expect(routing.overview()).rejects.toMatchObject({
      status: 502,
      message: expect.stringContaining('读取 Cloudflare 邮箱转发配置失败：Rate limited'),
    });
  });
});

describe('MailRouting token', () => {
  it('校验成功后才保存，文件权限 0600，overview 不回显 Token', async () => {
    const file = path.join(tmpDir, 'mail', 'routing.json');
    const store = createRoutingStore({ file });
    const { fetchImpl, calls } = makeFetch([
      {
        method: 'GET',
        match: /^\/user\/tokens\/verify$/,
        reply: () => cfOk({ id: 'token-id', status: 'active' }),
      },
      { method: 'GET', match: /^\/zones\?per_page=50$/, reply: () => cfOk([]) },
    ]);
    const routing = new MailRouting({ store, fetchImpl, apiBase: API_BASE });
    await routing.saveToken('  tok-secret  ');

    expect(calls[0]).toMatchObject({
      method: 'GET',
      url: `${API_BASE}/user/tokens/verify`,
      headers: expect.objectContaining({ authorization: 'Bearer tok-secret' }),
    });
    expect((await store.get()).apiToken).toBe('tok-secret');
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    expect(raw).toEqual({ apiToken: 'tok-secret', defaults: {} });
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);

    const overview = await routing.overview();
    expect(overview).toEqual({ configured: true, tokenValid: true, domains: [] });
    expect(JSON.stringify(overview)).not.toContain('tok-secret');

    await routing.clearToken();
    expect((await store.get()).apiToken).toBe('');
  });

  it('校验失败（401 / 非 active 状态 / 网络错误 / 空 Token）不保存 Token', async () => {
    const store = memoryStore({ apiToken: 'old-token' });
    const unauthorized = makeRouting({
      store,
      routes: [{ method: 'GET', match: /^\/user\/tokens\/verify$/, reply: () => cfFail('Invalid API Token', 401) }],
    });
    await expect(unauthorized.routing.saveToken('bad-token')).rejects.toMatchObject({
      status: 400,
      message: expect.stringContaining('Token 校验失败：Invalid API Token'),
    });
    expect(store.data.apiToken).toBe('old-token');

    const disabled = makeRouting({
      store,
      routes: [
        {
          method: 'GET',
          match: /^\/user\/tokens\/verify$/,
          reply: () => cfOk({ id: 'token-id', status: 'disabled' }),
        },
      ],
    });
    await expect(disabled.routing.saveToken('disabled-token')).rejects.toMatchObject({
      status: 400,
      message: expect.stringContaining('disabled'),
    });
    expect(store.data.apiToken).toBe('old-token');

    const network = makeRouting({
      store,
      routes: [
        {
          method: 'GET',
          match: /^\/user\/tokens\/verify$/,
          reply: () => {
            throw new Error('fetch failed');
          },
        },
      ],
    });
    await expect(network.routing.saveToken('net-token')).rejects.toBeInstanceOf(HttpError);
    expect(store.data.apiToken).toBe('old-token');

    const empty = makeRouting({ store, routes: [] });
    await expect(empty.routing.saveToken('   ')).rejects.toMatchObject({ status: 400 });
  });
});

describe('MailRouting createAlias', () => {
  const validRoutes = (destinations: unknown[] = [{ email: 'dest@example.org', verified: true }]): Route[] => [
    { method: 'GET', match: /^\/zones\?per_page=50$/, reply: () => cfOk([z1]) },
    { method: 'GET', match: /^\/zones\/z1\/email\/routing\/rules\?per_page=100$/, reply: () => cfOk([]) },
    {
      method: 'GET',
      match: /^\/accounts\/acc1\/email\/routing\/addresses\?per_page=100$/,
      reply: () => cfOk(destinations),
    },
  ];

  it('校验非法前缀 / 保留前缀 / 邮箱格式，且不发网络请求', async () => {
    const { routing, calls } = makeRouting({ routes: [] });
    const badInputs: Array<[string, string]> = [
      ['Bad!', 'dest@example.org'],
      ['-lead', 'dest@example.org'],
      ['trail.', 'dest@example.org'],
      ['a'.repeat(65), 'dest@example.org'],
      ['postmaster', 'dest@example.org'],
      ['ABUSE', 'dest@example.org'],
      ['alice', 'not-an-email'],
      ['alice', 'user@localhost'],
    ];
    for (const [prefix, to] of badInputs) {
      await expect(routing.createAlias('z1', { prefix, to })).rejects.toMatchObject({ status: 400 });
    }
    await expect(routing.createAlias('z1', {} as unknown as MailAliasInput)).rejects.toMatchObject({ status: 400 });
    await expect(
      routing.createAlias('z1', { prefix: 'alice', to: 'dest@example.org', tag: 1 as unknown as string }),
    ).rejects.toMatchObject({ status: 400 });
    expect(calls).toHaveLength(0);
  });

  it('同域名已有 literal 别名（忽略大小写）时拒绝重复创建', async () => {
    const routes: Route[] = [
      { method: 'GET', match: /^\/zones\?per_page=50$/, reply: () => cfOk([z1]) },
      {
        method: 'GET',
        match: /^\/zones\/z1\/email\/routing\/rules\?per_page=100$/,
        reply: () =>
          cfOk([
            {
              id: 'r1',
              name: '',
              enabled: true,
              matchers: [{ type: 'literal', field: 'to', value: 'alice@example.com' }],
              actions: [{ type: 'forward', value: ['dest@example.org'] }],
            },
          ]),
      },
      {
        method: 'GET',
        match: /^\/accounts\/acc1\/email\/routing\/addresses\?per_page=100$/,
        reply: () => cfOk([{ email: 'dest@example.org', verified: true }]),
      },
    ];
    const { routing, calls } = makeRouting({ routes });
    await expect(routing.createAlias('z1', { prefix: 'ALICE', to: 'dest@example.org' })).rejects.toMatchObject({
      status: 400,
      message: expect.stringContaining('已存在'),
    });
    expect(calls.some((c) => c.method === 'POST')).toBe(false);
  });

  it('目的地不在 addresses 时先 POST addresses 触发验证邮件并报错', async () => {
    const routes: Route[] = [
      ...validRoutes([]),
      {
        method: 'POST',
        match: /^\/accounts\/acc1\/email\/routing\/addresses$/,
        reply: () => cfOk({ email: 'new@example.org', verified: null }, 201),
      },
    ];
    const { routing, calls } = makeRouting({ routes });
    await expect(routing.createAlias('z1', { prefix: 'new', to: 'new@example.org' })).rejects.toMatchObject({
      status: 400,
      message: '已向 new@example.org 发送验证邮件，请先完成验证后再创建',
    });
    const posts = calls.filter((c) => c.method === 'POST');
    expect(posts).toHaveLength(1);
    expect(posts[0]!.path).toBe('/accounts/acc1/email/routing/addresses');
    expect(posts[0]!.body).toEqual({ email: 'new@example.org' });
    expect(calls.some((c) => c.path.endsWith('/rules'))).toBe(false);
  });

  it('目的地在 addresses 但未验证时直接报错且不重复发送邮件', async () => {
    const routes = validRoutes([{ email: 'pending@example.org', verified: false }]);
    const { routing, calls } = makeRouting({ routes });
    await expect(routing.createAlias('z1', { prefix: 'pending', to: 'pending@example.org' })).rejects.toMatchObject({
      status: 400,
      message: expect.stringContaining('尚未验证'),
    });
    expect(calls.some((c) => c.method === 'POST')).toBe(false);
  });

  it('创建成功后返回新别名，并在无默认转发时写入默认转发', async () => {
    const rules: Route = {
      method: 'POST',
      match: /^\/zones\/z1\/email\/routing\/rules$/,
      reply: (req) => cfOk({ id: 'rule-new', ...(req.body as Record<string, unknown>) }),
    };
    const store = memoryStore({ apiToken: 'tok' });
    const { routing, calls } = makeRouting({ store, routes: [...validRoutes(), rules] });
    const alias = await routing.createAlias('z1', { prefix: 'Alice', to: 'Dest@Example.org', tag: ' 购物 ' });
    expect(alias).toEqual<MailRoutingAlias>({
      id: 'rule-new',
      prefix: 'alice',
      address: 'alice@example.com',
      to: ['dest@example.org'],
      enabled: true,
      tag: '购物',
    });
    const post = calls.find((c) => c.method === 'POST')!;
    expect(post.path).toBe('/zones/z1/email/routing/rules');
    expect(post.body).toEqual({
      name: '购物',
      enabled: true,
      matchers: [{ type: 'literal', field: 'to', value: 'alice@example.com' }],
      actions: [{ type: 'forward', value: ['dest@example.org'] }],
    });
    expect(store.data.defaults.z1).toBe('dest@example.org');
  });

  it('域名已有默认转发时创建别名不覆盖', async () => {
    const rules: Route = {
      method: 'POST',
      match: /^\/zones\/z1\/email\/routing\/rules$/,
      reply: (req) => cfOk({ id: 'rule-new', ...(req.body as Record<string, unknown>) }),
    };
    const store = memoryStore({ apiToken: 'tok', defaults: { z1: 'keep@example.org' } });
    const { routing } = makeRouting({ store, routes: [...validRoutes(), rules] });
    await routing.createAlias('z1', { prefix: 'alice', to: 'dest@example.org' });
    expect(store.data.defaults.z1).toBe('keep@example.org');
  });

  it('没有配置 Token 时操作报错', async () => {
    const { routing, calls } = makeRouting({ store: memoryStore(), routes: [] });
    await expect(routing.createAlias('z1', { prefix: 'alice', to: 'dest@example.org' })).rejects.toMatchObject({
      status: 400,
      message: expect.stringContaining('Token'),
    });
    expect(calls).toHaveLength(0);
  });
});

describe('MailRouting updateAlias / deleteAlias / setDomainDefault', () => {
  const currentRule = {
    id: 'r1',
    name: '旧标签',
    enabled: true,
    priority: 10,
    tag: 'keep-field',
    matchers: [{ type: 'literal', field: 'to', value: 'alice@example.com' }],
    actions: [
      { type: 'forward', value: ['dest@example.org'] },
      { type: 'keep' },
    ],
  };

  it('启停与改标签时保留 matcher 及其他字段并 PUT 完整规则', async () => {
    const { routing, calls } = makeRouting({
      routes: [
        {
          method: 'GET',
          match: /^\/zones\/z1\/email\/routing\/rules\/r1$/,
          reply: () => cfOk(currentRule),
        },
        {
          method: 'PUT',
          match: /^\/zones\/z1\/email\/routing\/rules\/r1$/,
          reply: (req) => cfOk(req.body),
        },
      ],
    });
    const alias = await routing.updateAlias('z1', 'r1', { enabled: false, tag: '新标签' });
    expect(alias).toEqual({
      id: 'r1',
      prefix: 'alice',
      address: 'alice@example.com',
      to: ['dest@example.org'],
      enabled: false,
      tag: '新标签',
    });
    expect(calls).toHaveLength(2);
    const put = calls[1]!;
    expect(put.method).toBe('PUT');
    expect(put.body).toMatchObject({
      id: 'r1',
      name: '新标签',
      enabled: false,
      priority: 10,
      tag: 'keep-field',
      matchers: currentRule.matchers,
      actions: currentRule.actions,
    });
  });

  it('改转发目标时先校验已验证目的地，并保留 matcher', async () => {
    const { routing, calls } = makeRouting({
      routes: [
        { method: 'GET', match: /^\/zones\/z1\/email\/routing\/rules\/r1$/, reply: () => cfOk(currentRule) },
        { method: 'GET', match: /^\/zones\?per_page=50$/, reply: () => cfOk([z1]) },
        {
          method: 'GET',
          match: /^\/accounts\/acc1\/email\/routing\/addresses\?per_page=100$/,
          reply: () => cfOk([{ email: 'new@example.org', verified: true }]),
        },
        { method: 'PUT', match: /^\/zones\/z1\/email\/routing\/rules\/r1$/, reply: (req) => cfOk(req.body) },
      ],
    });
    const alias = await routing.updateAlias('z1', 'r1', { to: 'New@Example.org' });
    expect(alias.to).toEqual(['new@example.org']);
    expect(alias.address).toBe('alice@example.com');
    const put = calls.find((c) => c.method === 'PUT')!;
    const body = put.body as Record<string, unknown>;
    expect(body.matchers).toEqual(currentRule.matchers);
    expect(body.actions).toEqual([
      { type: 'forward', value: ['new@example.org'] },
      { type: 'keep' },
    ]);
    expect(calls.some((c) => c.method === 'POST')).toBe(false);
  });

  it('改到未验证 / 不在 addresses 的目的地时报错且不 PUT、不自动发送验证邮件', async () => {
    for (const [destinations, pattern] of [
      [[], /尚未在 Cloudflare 中验证/],
      [[{ email: 'new@example.org', verified: false }], /尚未验证/],
    ] as const) {
      const { routing, calls } = makeRouting({
        routes: [
          { method: 'GET', match: /^\/zones\/z1\/email\/routing\/rules\/r1$/, reply: () => cfOk(currentRule) },
          { method: 'GET', match: /^\/zones\?per_page=50$/, reply: () => cfOk([z1]) },
          {
            method: 'GET',
            match: /^\/accounts\/acc1\/email\/routing\/addresses\?per_page=100$/,
            reply: () => cfOk(destinations),
          },
        ],
      });
      await expect(routing.updateAlias('z1', 'r1', { to: 'new@example.org' })).rejects.toMatchObject({
        status: 400,
        message: expect.stringMatching(pattern),
      });
      expect(calls.some((c) => c.method === 'PUT')).toBe(false);
      expect(calls.some((c) => c.method === 'POST')).toBe(false);
    }
  });

  it('校验 patch 字段与规则不存在', async () => {
    const bad = makeRouting({ routes: [] });
    await expect(
      bad.routing.updateAlias('z1', 'r1', { enabled: 'yes' as unknown as boolean }),
    ).rejects.toMatchObject({ status: 400 });
    await expect(bad.routing.updateAlias('z1', 'r1', { to: 'bad-email' })).rejects.toMatchObject({ status: 400 });
    expect(bad.calls).toHaveLength(0);

    const missing = makeRouting({
      routes: [
        { method: 'GET', match: /^\/zones\/z1\/email\/routing\/rules\/r1$/, reply: () => cfFail('Not found', 404) },
      ],
    });
    await expect(missing.routing.updateAlias('z1', 'r1', { enabled: false })).rejects.toMatchObject({ status: 404 });
  });

  it('catch-all 等非别名规则拒绝修改和删除', async () => {
    const catchAllRule = {
      id: 'catch-all',
      name: 'catch-all',
      enabled: true,
      matchers: [{ type: 'all' }],
      actions: [{ type: 'forward', value: ['drop@example.org'] }],
    };

    const upd = makeRouting({
      routes: [
        {
          method: 'GET',
          match: /^\/zones\/z1\/email\/routing\/rules\/catch-all$/,
          reply: () => cfOk(catchAllRule),
        },
      ],
    });
    await expect(upd.routing.updateAlias('z1', 'catch-all', { enabled: false })).rejects.toMatchObject({
      status: 400,
      message: expect.stringContaining('不是别名规则'),
    });
    expect(upd.calls.map((c) => c.method)).toEqual(['GET']);

    const del = makeRouting({
      routes: [
        {
          method: 'GET',
          match: /^\/zones\/z1\/email\/routing\/rules\/catch-all$/,
          reply: () => cfOk(catchAllRule),
        },
      ],
    });
    await expect(del.routing.deleteAlias('z1', 'catch-all')).rejects.toMatchObject({
      status: 400,
      message: expect.stringContaining('不是别名规则'),
    });
    expect(del.calls.map((c) => c.method)).toEqual(['GET']);
  });

  it('删除别名与删除失败', async () => {
    const ok = makeRouting({
      routes: [
        {
          method: 'GET',
          match: /^\/zones\/z1\/email\/routing\/rules\/r1$/,
          reply: () => cfOk(currentRule),
        },
        {
          method: 'DELETE',
          match: /^\/zones\/z1\/email\/routing\/rules\/r1$/,
          reply: () => cfOk({ id: 'r1' }),
        },
      ],
    });
    await expect(ok.routing.deleteAlias('z1', 'r1')).resolves.toBeUndefined();
    expect(ok.calls.map((c) => c.method)).toEqual(['GET', 'DELETE']);
    expect(ok.calls[1]).toMatchObject({
      method: 'DELETE',
      url: `${API_BASE}/zones/z1/email/routing/rules/r1`,
      headers: expect.objectContaining({ authorization: 'Bearer secret-token' }),
    });

    const missing = makeRouting({
      routes: [
        {
          method: 'GET',
          match: /^\/zones\/z1\/email\/routing\/rules\/r1$/,
          reply: () => cfOk(currentRule),
        },
        {
          method: 'DELETE',
          match: /^\/zones\/z1\/email\/routing\/rules\/r1$/,
          reply: () => cfFail('Not found', 404),
        },
      ],
    });
    await expect(missing.routing.deleteAlias('z1', 'r1')).rejects.toMatchObject({ status: 404 });

    const missingRule = makeRouting({
      routes: [
        {
          method: 'GET',
          match: /^\/zones\/z1\/email\/routing\/rules\/missing$/,
          reply: () => cfFail('Not found', 404),
        },
      ],
    });
    await expect(missingRule.routing.deleteAlias('z1', 'missing')).rejects.toMatchObject({ status: 404 });
  });

  it('设置域名默认转发只写本地 store，不请求 Cloudflare', async () => {
    const store = memoryStore({ apiToken: 'tok' });
    const { routing, calls } = makeRouting({ store, routes: [] });
    await routing.setDomainDefault('z1', 'Dest@Example.org');
    expect(store.data.defaults.z1).toBe('dest@example.org');
    await expect(routing.setDomainDefault('z1', 'bad-email')).rejects.toMatchObject({ status: 400 });
    await expect(routing.setDomainDefault('', 'dest@example.org')).rejects.toMatchObject({ status: 400 });
    expect(calls).toHaveLength(0);
  });
});

describe('RoutingStore', () => {
  it('未启用 vault 时以 0600 文件保存 Token 与默认转发，清理 Token 保留默认转发', async () => {
    const file = path.join(tmpDir, 'mail', 'routing.json');
    const store: RoutingStore = createRoutingStore({ file });
    await expect(store.get()).resolves.toEqual({ apiToken: '', defaults: {} });

    await store.setToken('tok-file');
    await store.setDefault('z1', 'dest@example.org');
    await expect(store.get()).resolves.toEqual({
      apiToken: 'tok-file',
      defaults: { z1: 'dest@example.org' },
    });
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);

    await store.clearToken();
    await expect(store.get()).resolves.toEqual({
      apiToken: '',
      defaults: { z1: 'dest@example.org' },
    });

    fs.writeFileSync(file, 'not json');
    await expect(store.get()).resolves.toEqual({ apiToken: '', defaults: {} });
  });

  it('vault 启用时迁移本地文件，Token 存 secrets 字段而不进 params', async () => {
    const file = path.join(tmpDir, 'mail', 'routing.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ apiToken: 'tok-migrate', defaults: { z1: 'dest@example.org' } }));

    let item: { id: string; title: string; types: string[]; params: Record<string, unknown> } | null = null;
    const secrets = new Map<string, string | null>();
    let enabledHook: (() => void) | null = null;
    const vault = {
      isEnabled: () => true,
      onEnabled: (fn: () => void) => {
        enabledHook = fn;
        return () => {
          enabledHook = null;
        };
      },
      getItem: (id: string) => (item && item.id === id ? item : null),
      putItem: (
        id: string,
        patch: { f?: { title?: string }; t?: Record<string, unknown>; p?: Record<string, unknown> },
        opts?: { secrets?: Record<string, string | null> },
      ) => {
        item = {
          id,
          title: patch.f?.title ?? '',
          types: Object.keys(patch.t ?? {}),
          params: { ...(item?.params ?? {}), ...(patch.p ?? {}) },
        };
        if (opts?.secrets) {
          for (const [key, value] of Object.entries(opts.secrets)) secrets.set(key, value);
        }
        return item;
      },
      revealParam: (_id: string, key: string) => secrets.get(key) ?? null,
    } as unknown as RoutingVaultHost;

    const store = createRoutingStore({ file, vault });
    await expect(store.get()).resolves.toEqual({
      apiToken: 'tok-migrate',
      defaults: { z1: 'dest@example.org' },
    });
    expect(fs.existsSync(file)).toBe(false);
    expect(secrets.get('mail.routing.apiToken')).toBe('tok-migrate');
    expect(JSON.stringify(item)).not.toContain('tok-migrate');
    const storedItem = item as { types: string[]; params: Record<string, unknown> } | null;
    expect(storedItem?.types).toContain('mail-routing');

    await store.setToken('tok-vault');
    expect(secrets.get('mail.routing.apiToken')).toBe('tok-vault');
    expect(JSON.stringify(item)).not.toContain('tok-vault');

    await store.clearToken();
    await store.setDefault('z2', 'other@example.org');
    await expect(store.get()).resolves.toEqual({
      apiToken: '',
      defaults: { z1: 'dest@example.org', z2: 'other@example.org' },
    });
    expect(enabledHook).toBeTypeOf('function');
  });
});
