// CodeBuddyGateway：key 鉴权、协议往返、换号、只在未写出字节前重试。
// 起真实本地 HTTP 服务，但上游 client / credential / catalog 全部注入假的，不发任何外部请求。
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CodeBuddyAccounts, hashUid } from '../accounts/codebuddy.js';
import { credFileIn } from '../accounts/codebuddy-env.js';
import { StateStore } from '../workspaces.js';
import { CodeBuddyGateway, requestKey, type CodeBuddyGatewayDeps, type GatewayAccount } from './gateway.js';
import type { GatewayCredential } from './credentials.js';
import * as credentials from './credentials.js';
import { GatewayKeyStore } from './keys.js';
import type { NativeStreamEvent } from './native/contracts.js';

type Script = NativeStreamEvent[];
interface Call {
  access: string;
  options: Record<string, any>;
  context: Record<string, any>;
  modelId: string;
}

const USAGE = { input: 5, output: 7, cacheRead: 0, cacheWrite: 0, totalTokens: 12 };
const failure = (category: string, message: string, extra: Record<string, unknown> = {}): Script => [
  { type: 'diagnostic', diagnostic: { type: 'codebuddy-failure', timestamp: 0, details: { category, ...extra } } },
  { type: 'error', reason: 'error', message },
];
const quota = (): Script => failure('quota', 'quota exceeded', { status: 429, businessCode: 6004 });
const okText = (text = 'hi'): Script => [
  { type: 'start' },
  { type: 'text', delta: text },
  { type: 'usage', state: 'complete', counts: USAGE },
  { type: 'done', reason: 'stop' },
];
/** 先吐出文本再报额度用尽：模拟已经写出字节之后的失败 */
const textThenQuota = (): Script => [{ type: 'start' }, { type: 'text', delta: 'partial' }, ...quota()];

let tmp: string;
let server: http.Server;
let base: string;
let calls: Call[];
let logs: string[];
/** access token → 这次调用该返回的事件；脚本按调用次序消费，用完后重复最后一个 */
let scripts: Map<string, Script[]>;
let creds: Map<string, GatewayCredential[]>;
let accounts: GatewayAccount[];
let gw: CodeBuddyGateway;
let keys: GatewayKeyStore;
let shareKey: string;

const MAIN_KEY = 'main-key-for-a';
const ok = (access: string): GatewayCredential => ({ kind: 'ok', access, refresh: 'r', expiresAt: null, uid: 'u', domain: 'www.codebuddy.cn' });

function nextOf<T>(map: Map<string, T[]>, k: string): T | undefined {
  const list = map.get(k);
  if (!list || !list.length) return undefined;
  return list.length > 1 ? list.shift() : list[0];
}

function build(over: Partial<CodeBuddyGatewayDeps> = {}) {
  gw = new CodeBuddyGateway({
    listAccounts: () => accounts,
    loggedIn: () => true,
    resolveMainKey: (k) => (k === MAIN_KEY ? 'a' : null),
    shareKey: keys,
    client: {
      stream: (args: any) => {
        calls.push({ access: args.access, options: args.options, context: args.context, modelId: args.model.id });
        const events = nextOf(scripts, args.access) ?? failure('upstream', `no script for ${args.access}`);
        return (async function* () {
          for (const e of events) yield e;
        })();
      },
    } as any,
    credential: async (dir) => nextOf(creds, dir) ?? ok(`tok-${dir}`),
    catalog: async () => [],
    log: (l) => logs.push(l),
    ...over,
  });
  server.removeAllListeners('request');
  server.on('request', (req, res) => void gw.handle(req, res, new URL(req.url ?? '/', 'http://x').pathname));
}

beforeEach(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-gw-'));
  calls = [];
  logs = [];
  scripts = new Map();
  creds = new Map();
  accounts = [
    { id: 'a', dir: 'da', label: 'A' },
    { id: 'b', dir: 'db', label: 'B' },
  ];
  keys = new GatewayKeyStore(() => tmp);
  shareKey = keys.get();
  server = http.createServer();
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  build();
});
afterEach(async () => {
  server.closeAllConnections();
  await new Promise<void>((r) => server.close(() => r()));
  fs.rmSync(tmp, { recursive: true, force: true });
});

const body = (extra: Record<string, unknown> = {}) => ({ model: 'glm-5.2', max_tokens: 100, messages: [{ role: 'user', content: 'hello' }], ...extra });
function post(p: string, payload: unknown, headers: Record<string, string> = { 'x-api-key': shareKey }) {
  return fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(payload) });
}
function parseSse(text: string) {
  return text
    .split('\n\n')
    .filter(Boolean)
    .map((c) => {
      const m = /^event: (\S+)\ndata: (.*)$/s.exec(c)!;
      return { event: m[1]!, data: JSON.parse(m[2]!) };
    });
}

describe('key 鉴权', () => {
  it('无 key / 错 key 返回 401 authentication_error', async () => {
    const bad: Record<string, string>[] = [{}, { 'x-api-key': 'wrong' }, { authorization: 'Bearer wrong' }, { authorization: 'Basic abc' }, { 'x-api-key': 'x'.repeat(600) }];
    for (const headers of bad) {
      const r = await post('/v1/messages', body(), headers);
      expect(r.status).toBe(401);
      expect(((await r.json()) as any).error.type).toBe('authentication_error');
    }
    expect(calls).toHaveLength(0);
  });

  it('共享 key 与主代理内部 key 都能通过，x-api-key 和 Bearer 都认', async () => {
    scripts.set('tok-da', [okText()]);
    const variants: Record<string, string>[] = [
      { 'x-api-key': shareKey },
      { authorization: `Bearer ${shareKey}` },
      { authorization: `bearer ${shareKey}` },
      { 'x-api-key': MAIN_KEY },
      { authorization: `Bearer ${MAIN_KEY}` },
    ];
    for (const headers of variants) {
      const r = await fetch(base + '/v1/models', { headers });
      expect(r.status).toBe(200);
    }
  });

  it('x-api-key 优先于 Authorization；requestKey 解析', () => {
    const mk = (headers: Record<string, string>) => requestKey({ headers } as any);
    expect(mk({ 'x-api-key': ' k1 ', authorization: 'Bearer k2' })).toBe('k1');
    expect(mk({ authorization: 'Bearer k2' })).toBe('k2');
    expect(mk({ authorization: 'Token k2' })).toBe('');
    expect(mk({})).toBe('');
  });

  it('共享 key 轮换后旧 key 立即 401', async () => {
    expect((await fetch(base + '/v1/models', { headers: { 'x-api-key': shareKey } })).status).toBe(200);
    const fresh = keys.rotate();
    expect((await fetch(base + '/v1/models', { headers: { 'x-api-key': shareKey } })).status).toBe(401);
    expect((await fetch(base + '/v1/models', { headers: { 'x-api-key': fresh } })).status).toBe(200);
  });
});

describe('路由', () => {
  it('GET /v1/models 列出模型', async () => {
    const j = (await (await fetch(base + '/v1/models', { headers: { 'x-api-key': shareKey } })).json()) as any;
    expect(j.has_more).toBe(false);
    expect(j.data.length).toBeGreaterThan(0);
    expect(j.data[0]).toMatchObject({ type: 'model', id: expect.any(String), display_name: expect.any(String) });
  });
  it('POST count_tokens 返回估算值', async () => {
    const j = (await (await post('/v1/messages/count_tokens', body())).json()) as any;
    expect(j.input_tokens).toBeGreaterThanOrEqual(1);
  });
  it('未知路径 404；坏 JSON 与坏请求 400', async () => {
    expect((await post('/v1/nope', {})).status).toBe(404);
    const bad = await fetch(base + '/v1/messages', { method: 'POST', headers: { 'x-api-key': shareKey }, body: '{oops' });
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as any).error.type).toBe('invalid_request_error');
    expect((await post('/v1/messages', { model: 'x', messages: [] })).status).toBe(400);
    expect(calls).toHaveLength(0);
  });
});

describe('协议往返', () => {
  it('非流式：返回完整 message，请求按 native 形状送到上游', async () => {
    scripts.set('tok-da', [
      [
        { type: 'text', delta: 'Hel' },
        { type: 'text', delta: 'lo' },
        { type: 'tool-end', call: { id: 'toolu_1', name: 'Bash', arguments: { cmd: 'ls' } } },
        { type: 'usage', state: 'complete', counts: USAGE },
        { type: 'done', reason: 'toolUse' },
      ],
    ]);
    const r = await post(
      '/v1/messages',
      body({ system: 'sys', max_tokens: 999_999, tools: [{ name: 'Bash', description: 'd', input_schema: { type: 'object' } }] }),
      { 'x-api-key': MAIN_KEY },
    );
    expect(r.status).toBe(200);
    expect(r.headers.get('content-type')).toContain('application/json');
    const j = (await r.json()) as any;
    expect(j).toMatchObject({
      type: 'message',
      role: 'assistant',
      model: 'glm-5.2',
      stop_reason: 'tool_use',
      content: [
        { type: 'text', text: 'Hello' },
        { type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { cmd: 'ls' } },
      ],
      usage: { input_tokens: 5, output_tokens: 7 },
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.access).toBe('tok-da'); // 主代理 key 绑定账号 a
    expect(calls[0]!.context.systemPrompt).toBe('sys');
    expect(calls[0]!.context.tools).toHaveLength(1);
    expect(calls[0]!.options.maxTokens).toBeLessThan(999_999);
    expect(calls[0]!.options.signal).toBeInstanceOf(AbortSignal);
    expect(typeof calls[0]!.options.sessionId).toBe('string');
  });

  it('流式：SSE 事件顺序', async () => {
    scripts.set('tok-da', [
      [
        { type: 'text', delta: 'Hi' },
        { type: 'tool-start', id: 't', name: 'Bash' },
        { type: 'tool-end', call: { id: 't', name: 'Bash', arguments: {} } },
        { type: 'done', reason: 'toolUse' },
      ],
    ]);
    const r = await post('/v1/messages', body({ stream: true }));
    expect(r.status).toBe(200);
    expect(r.headers.get('content-type')).toContain('text/event-stream');
    const ev = parseSse(await r.text());
    expect(ev.map((e) => e.event)).toEqual([
      'message_start',
      'content_block_start',
      'content_block_delta',
      'content_block_stop',
      'content_block_start',
      'content_block_delta',
      'content_block_stop',
      'message_delta',
      'message_stop',
    ]);
    expect(ev[0]!.data.message.model).toBe('glm-5.2');
  });

  it('响应与记账的模型名是实际解析后的上游模型 id，不回显请求里的别名', async () => {
    scripts.set('tok-da', [okText(), okText()]);
    const j = (await (await post('/v1/messages', body({ model: 'sonnet' }))).json()) as any;
    expect(j.model).toBe('glm-5.2');
    expect(calls[0]!.modelId).toBe('glm-5.2');
    const j2 = (await (await post('/v1/messages', body({ model: 'claude-3-5-haiku-latest' }))).json()) as any;
    expect(j2.model).toBe('glm-5.3-flash');
  });

  it('haiku 请求落到快模型', async () => {
    scripts.set('tok-da', [okText()]);
    await post('/v1/messages', body({ model: 'claude-3-5-haiku-latest' }));
    expect(calls[0]!.modelId).toBe('glm-5.3-flash');
  });

  it('工具超过 128 个时记日志', async () => {
    scripts.set('tok-da', [okText()]);
    const tools = Array.from({ length: 130 }, (_, i) => ({ name: `mcp__s__t${i}`, input_schema: { type: 'object' } }));
    await post('/v1/messages', body({ tools }));
    expect(calls[0]!.context.tools).toHaveLength(128);
    expect(logs.join('\n')).toContain('丢掉了 2 个');
  });
});

describe('失败映射', () => {
  it('上下文超限 → 400，"prompt is too long" 开头，不换号', async () => {
    scripts.set('tok-da', [failure('context', 'too many tokens', { status: 400 })]);
    const r = await post('/v1/messages', body());
    expect(r.status).toBe(400);
    const j = (await r.json()) as any;
    expect(j.error.type).toBe('invalid_request_error');
    expect(j.error.message.startsWith('prompt is too long')).toBe(true);
    expect(calls.map((c) => c.access)).toEqual(['tok-da']);
  });

  it('上游 auth 失败（token 没变）→ 500 api_error，不是 401', async () => {
    accounts = [accounts[0]!];
    scripts.set('tok-da', [failure('auth', 'unauthorized', { status: 401 })]);
    const r = await post('/v1/messages', body());
    expect(r.status).toBe(500);
    const j = (await r.json()) as any;
    expect(j.error.type).toBe('api_error');
    expect(j.error.message).toContain('重新登录');
    expect(calls).toHaveLength(1);
  });

  it('其它上游错误 → 500，不换号', async () => {
    scripts.set('tok-da', [failure('upstream', 'bad gateway', { status: 502 })]);
    const r = await post('/v1/messages', body());
    expect(r.status).toBe(500);
    expect(calls.map((c) => c.access)).toEqual(['tok-da']);
  });

  it('流意外结束 → 500', async () => {
    scripts.set('tok-da', [[{ type: 'start' }]]);
    const r = await post('/v1/messages', body());
    expect(r.status).toBe(500);
    expect(((await r.json()) as any).error.message).toContain('意外结束');
  });

  it('没有账号时提示先登录；已退出的账号被排除', async () => {
    accounts = [];
    const r = await post('/v1/messages', body());
    expect(r.status).toBe(500);
    expect(((await r.json()) as any).error.message).toContain('没有已登录');
    accounts = [{ id: 'a', dir: 'da' }];
    build({ loggedIn: () => false });
    expect((await post('/v1/messages', body())).status).toBe(500);
    expect(calls).toHaveLength(0);
  });

  it('凭据不可用的账号被跳过，用下一个；全部不可用时报未登录 / 已过期', async () => {
    creds.set('da', [{ kind: 'unavailable' }]);
    scripts.set('tok-db', [okText()]);
    expect((await post('/v1/messages', body())).status).toBe(200);
    expect(calls.map((c) => c.access)).toEqual(['tok-db']);
    creds.set('da', [{ kind: 'expired' }]);
    creds.set('db', [{ kind: 'expired' }]);
    const r = await post('/v1/messages', body());
    expect(r.status).toBe(500);
    expect(((await r.json()) as any).error.message).toContain('已过期');
    creds.set('da', [{ kind: 'unsupported-domain' }]);
    creds.set('db', [{ kind: 'unsupported-domain' }]);
    expect(((await (await post('/v1/messages', body())).json()) as any).error.message).toContain('国内版');
  });
});

describe('主代理来源核对', () => {
  const headers = { 'x-api-key': MAIN_KEY };
  const send = () => post('/v1/messages', body(), headers);

  it.each(['missing', 'disabled', 'removed', 'login', 'uid', 'missing-file', 'changed', 'forged', 'legacy', 'legacy-change'])(
    '真实 SQL 与合成原址凭据 %s', async (scenario) => {
      const store = new StateStore(path.join(tmp, 'state.json'));
      await store.load();
      const db = store.accountDb;
      const acc = new CodeBuddyAccounts({ store, resolveCodeBuddy: () => null });
      const key = { family: 'codebuddy' as const, id: 'primary' };
      const dir = path.join(tmp, key.id);
      const file = credFileIn(dir);
      const save = (uid: string) => fs.writeFileSync(file, JSON.stringify({ account: { uid }, auth: { accessToken: 'mock' } }));
      const original = 'synthetic-original';
      const other = 'synthetic-different';
      try {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        if (scenario !== 'missing-file') save(scenario === 'uid' ? other : original);
        if (scenario !== 'missing') {
          db.write([{ op: 'add', family: key.family, account: { id: key.id, dir, label: '', createdAt: 1,
            ...(!scenario.startsWith('legacy') && { identityHash: hashUid(original)! }) } }]);
        }
        if (scenario === 'disabled') db.write([{ op: 'patch', key, patch: { disabled: true } }]);
        if (scenario === 'removed') db.write([{ op: 'remove', key, at: 2 }]);
        if (scenario === 'login') vi.spyOn(acc, 'isLoggingIn').mockReturnValue(true);
        const listAccounts = vi.fn(() => [{ id: key.id, dir }, { id: 'backup', dir: 'db' }]);
        const catalog = vi.fn(async () => []);
        const credential = vi.fn(async (): Promise<GatewayCredential> => {
          if (scenario === 'changed' || scenario === 'legacy-change') save(other);
          return { kind: 'ok', uid: ['forged', 'legacy-change'].includes(scenario) ? other : original,
            access: 'tok-da', refresh: 'r', expiresAt: null, domain: 'www.codebuddy.cn' };
        });
        build({
          listAccounts, credential, catalog, resolveMainKey: (k) => k === MAIN_KEY ? key.id : null,
          verifySource: (id, uid) => acc.verifySource(id, uid),
        });
        scripts.set('tok-da', [okText()]);
        const revision = db.revision;
        const r = await send();
        const response = await r.text();
        const success = scenario === 'legacy';
        expect(r.status).toBe(success ? 200 : 500);
        expect(calls).toHaveLength(success ? 1 : 0);
        expect(catalog).toHaveBeenCalledTimes(success ? 1 : 0);
        const read = ['legacy', 'changed', 'legacy-change', 'forged'].includes(scenario);
        expect(credential).toHaveBeenCalledTimes(read ? 1 : 0);
        expect(listAccounts).toHaveBeenCalledTimes(read ? 1 : 0);
        expect(db.revision).toBe(revision);
        for (const value of [original, other, dir, 'tok-da']) expect(response + logs.join('')).not.toContain(value);
      } finally {
        acc.dispose();
        store.closeAccounts();
      }
    },
  );

  it.each(['before', 'during', 'valid'])('真实目录锁和模拟刷新 %s 在请求与写回前复核原来源', async (stage) => {
    const file = credFileIn(tmp);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const save = (uid: string) => fs.writeFileSync(file, JSON.stringify({
      account: { uid }, auth: { accessToken: 'old', refreshToken: 'mock', expiresAt: 1 },
    }));
    save('original');
    accounts[0]!.dir = tmp;
    scripts.set('updated', [okText()]);
    const refresh = vi.fn(async () => {
      if (stage === 'during') save('changed');
      return { accessToken: 'updated', refreshToken: 'next', expiresAt: Date.now() + 3600_000 };
    });
    const injected = vi.spyOn(credentials, 'createRefresh').mockReturnValue(refresh);
    try {
      build({
        credential: undefined,
        verifySource: (id, uid) => {
          if (id !== 'a') return true;
          const valid = JSON.parse(fs.readFileSync(file, 'utf8')).account.uid === 'original';
          if (stage === 'before') save('changed');
          return valid && (uid === undefined || uid === 'original');
        },
      });
      const r = await send();
      expect(r.status).toBe(stage === 'valid' ? 200 : 500);
      expect(refresh).toHaveBeenCalledTimes(stage === 'before' ? 0 : 1);
      expect(calls).toHaveLength(stage === 'valid' ? 1 : 0);
      const current = JSON.parse(fs.readFileSync(file, 'utf8'));
      expect(current.account.uid).toBe(stage === 'valid' ? 'original' : 'changed');
      expect(current.auth.accessToken === 'updated').toBe(stage === 'valid');
      expect(fs.existsSync(credentials.lockDirFor(tmp))).toBe(false);
    } finally {
      injected.mockRestore();
    }
  });

  it('来源未列出或核对抛错时禁止备用请求，不回显原错', async () => {
    const credential = vi.fn(async () => ok('tok-db'));
    accounts = [accounts[1]!];
    build({ credential });
    expect((await send()).status).toBe(500);
    build({ credential, verifySource: () => { throw new Error('private-detail'); } });
    const r = await send();
    expect(r.status).toBe(500);
    expect(await r.text() + logs.join('')).not.toContain('private-detail');
    expect(credential).not.toHaveBeenCalled();
    expect(calls).toHaveLength(0);
  });

  it('主源认证重读得到不同身份，不能重试或切到备用', async () => {
    scripts.set('tok-da', [failure('auth', 'expired', { status: 401 })]);
    scripts.set('tok-db', [okText()]);
    let reads = 0;
    build({
      verifySource: (_id, uid) => uid === undefined || uid === 'u',
      credential: async () => ++reads === 1 ? ok('tok-da')
        : { kind: 'ok', uid: 'different', access: 'changed', refresh: 'r', expiresAt: null, domain: 'www.codebuddy.cn' },
    });
    expect((await send()).status).toBe(500);
    expect(calls.map((c) => c.access)).toEqual(['tok-da']);
    expect(reads).toBe(2);
  });

  it('额度失败后主源变为不可用，禁止借用备用；共享池仍可跳过该源', async () => {
    scripts.set('tok-da', [quota()]);
    scripts.set('tok-db', [okText()]);
    const credential = vi.fn(async (dir: string) => ok('tok-' + dir));
    build({ verifySource: (id) => id !== 'a' || calls.length === 0, credential });
    expect((await send()).status).toBe(500);
    expect(credential).toHaveBeenCalledTimes(1);
    expect(calls.map((c) => c.access)).toEqual(['tok-da']);
    expect((await post('/v1/messages', body())).status).toBe(200);
    expect(calls.map((c) => c.access)).toEqual(['tok-da', 'tok-db']);
  });

  it('已核实的主源暂时过期仍可回退，备用读取期间绑定改变则终止', async () => {
    scripts.set('tok-db', [okText()]);
    let valid = true;
    let interrupt = false;
    build({
      verifySource: (id) => id !== 'a' || valid,
      credential: async (dir) => {
        if (dir === 'da') return { kind: 'expired' };
        if (interrupt) valid = false;
        return ok('tok-db');
      },
    });
    expect((await send()).status).toBe(200);
    interrupt = true;
    expect((await send()).status).toBe(500);
    expect(calls.map((c) => c.access)).toEqual(['tok-db']);
  });
});

describe('换号', () => {
  it('第一个账号额度用尽（quota / 6004）→ 换到第二个成功，第一个被标记用尽', async () => {
    scripts.set('tok-da', [quota()]);
    scripts.set('tok-db', [okText('from b')]);
    const r = await post('/v1/messages', body(), { 'x-api-key': MAIN_KEY });
    expect(r.status).toBe(200);
    expect(((await r.json()) as any).content[0].text).toBe('from b');
    expect(calls.map((c) => c.access)).toEqual(['tok-da', 'tok-db']);
    expect(gw.isExhausted('a')).toBe(true);
    expect(gw.isExhausted('b')).toBe(false);
    expect(logs.join('\n')).toContain('额度用尽');
  });

  it('下一次请求直接把用尽的账号排到最后', async () => {
    gw.markExhausted('a');
    scripts.set('tok-db', [okText()]);
    await post('/v1/messages', body(), { 'x-api-key': MAIN_KEY });
    expect(calls.map((c) => c.access)).toEqual(['tok-db']);
    expect(gw.candidates({ kind: 'main', accountId: 'a' }).map((a) => a.id)).toEqual(['b', 'a']);
    expect(gw.candidates({ kind: 'share' }).map((a) => a.id)).toEqual(['b', 'a']);
    // 恢复时间已过：回到绑定账号优先
    gw.markExhausted('a', Date.now() - 1);
    expect(gw.candidates({ kind: 'main', accountId: 'a' }).map((a) => a.id)).toEqual(['a', 'b']);
  });

  it('主代理 key 绑定的账号排第一，哪怕它在列表里靠后', async () => {
    accounts = [accounts[1]!, accounts[0]!];
    expect(gw.candidates({ kind: 'main', accountId: 'a' }).map((a) => a.id)).toEqual(['a', 'b']);
    expect(gw.candidates({ kind: 'share' }).map((a) => a.id)).toEqual(['b', 'a']);
  });

  it('全部账号额度用尽 → 429 rate_limit_error', async () => {
    scripts.set('tok-da', [quota()]);
    scripts.set('tok-db', [quota()]);
    const r = await post('/v1/messages', body());
    expect(r.status).toBe(429);
    const j = (await r.json()) as any;
    expect(j.error.type).toBe('rate_limit_error');
    expect(j.error.message).toContain('所有 CodeBuddy 账号额度都已用尽');
    expect(gw.isExhausted('a')).toBe(true);
    expect(gw.isExhausted('b')).toBe(true);
  });

  it('流式请求在没写出字节前额度用尽，同样换号', async () => {
    scripts.set('tok-da', [quota()]);
    scripts.set('tok-db', [okText('b stream')]);
    const r = await post('/v1/messages', body({ stream: true }));
    expect(r.status).toBe(200);
    const ev = parseSse(await r.text());
    expect(ev[0]!.event).toBe('message_start');
    expect(ev.some((e) => e.event === 'error')).toBe(false);
    expect(ev.find((e) => e.event === 'content_block_delta')!.data.delta.text).toBe('b stream');
    expect(gw.isExhausted('a')).toBe(true);
  });

  it('auth 失败且重读凭据 token 变了：同账号重试一次', async () => {
    scripts.set('old-token', [failure('auth', 'expired', { status: 401 })]);
    scripts.set('new-token', [okText('retried')]);
    creds.set('da', [ok('old-token'), ok('new-token')]);
    const r = await post('/v1/messages', body(), { 'x-api-key': MAIN_KEY });
    expect(r.status).toBe(200);
    expect(((await r.json()) as any).content[0].text).toBe('retried');
    expect(calls.map((c) => c.access)).toEqual(['old-token', 'new-token']);
    expect(gw.isExhausted('a')).toBe(false);
  });

  it('auth 失败但重读后 token 没变：不重试同账号，换下一个', async () => {
    scripts.set('tok-da', [failure('auth', 'expired', { status: 401 })]);
    scripts.set('tok-db', [okText('b')]);
    const r = await post('/v1/messages', body(), { 'x-api-key': MAIN_KEY });
    expect(r.status).toBe(200);
    expect(calls.map((c) => c.access)).toEqual(['tok-da', 'tok-db']);
  });

  it('auth 重试最多一次：新 token 仍失败就换下一个账号', async () => {
    scripts.set('t1', [failure('auth', 'expired', { status: 401 })]);
    scripts.set('t2', [failure('auth', 'expired', { status: 401 })]);
    scripts.set('tok-db', [okText('b')]);
    creds.set('da', [ok('t1'), ok('t2'), ok('t3')]);
    const r = await post('/v1/messages', body(), { 'x-api-key': MAIN_KEY });
    expect(r.status).toBe(200);
    expect(calls.map((c) => c.access)).toEqual(['t1', 't2', 'tok-db']);
  });
});

describe('只在未写出字节前重试', () => {
  it('流式：第一个账号已吐出文本后再报 quota → 不换号，客户端收到 SSE error 事件', async () => {
    scripts.set('tok-da', [textThenQuota()]);
    scripts.set('tok-db', [okText('should not be used')]);
    const r = await post('/v1/messages', body({ stream: true }), { 'x-api-key': MAIN_KEY });
    expect(r.status).toBe(200);
    const ev = parseSse(await r.text());
    expect(ev.map((e) => e.event)).toEqual(['message_start', 'content_block_start', 'content_block_delta', 'content_block_stop', 'error']);
    expect(ev[2]!.data.delta.text).toBe('partial');
    expect(ev.at(-1)!.data).toEqual({ type: 'error', error: { type: 'rate_limit_error', message: 'quota exceeded' } });
    expect(calls.map((c) => c.access)).toEqual(['tok-da']);
    expect(calls.some((c) => c.access === 'tok-db')).toBe(false);
  });

  it('流式：已写出字节后 auth 失败也不重试同账号', async () => {
    scripts.set('old', [[{ type: 'text', delta: 'x' }, ...failure('auth', 'expired', { status: 401 })]]);
    scripts.set('new', [okText()]);
    creds.set('da', [ok('old'), ok('new')]);
    const r = await post('/v1/messages', body({ stream: true }), { 'x-api-key': MAIN_KEY });
    const ev = parseSse(await r.text());
    expect(ev.at(-1)!.event).toBe('error');
    expect(ev.at(-1)!.data.error.type).toBe('api_error');
    expect(calls.map((c) => c.access)).toEqual(['old']);
  });

  it('非流式：整个响应是在结束时才一次性写出，所以中途 quota 仍可换号', async () => {
    scripts.set('tok-da', [textThenQuota()]);
    scripts.set('tok-db', [okText('b')]);
    const r = await post('/v1/messages', body());
    expect(r.status).toBe(200);
    const j = (await r.json()) as any;
    expect(j.content).toEqual([{ type: 'text', text: 'b' }]);
    expect(calls.map((c) => c.access)).toEqual(['tok-da', 'tok-db']);
  });
});
