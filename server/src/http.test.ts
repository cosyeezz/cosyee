// 进程内起真实 HTTP + WS 服务（随机端口、临时 state / 配置目录），测鉴权、Origin、路由与静态托管。
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import zlib from 'node:zlib';
import { getProxyReadiness } from './proxy/runtime.js';
import { WebSocket } from 'ws';
import { createHandler, parseRange, parseVideoTime, sendJsonMaybeGzip, ttsAudioContentType } from './http.js';
import type { HttpDeps } from './http.js';
import { VideoFailure, type VideoApi } from './video/api.js';
import { PlatformGate } from './video/gate.js';
import type { BrowserCookie, BrowserManager } from './browser/manager.js';
import type { VideoJobView, VideoSettings, VideoStatus } from '@cosyee/shared';
import { DEFAULT_SUBAGENTS, DEFAULT_VIDEO_SETTINGS } from '@cosyee/shared';
import { registerBrowserCaller, unregisterBrowserCaller } from './browser/caller.js';
import { type Command, revealFileCommand } from './reveal.js';
import { type RunningServer, startServer } from './server.js';
import { VaultCardStore } from './vault/cards.js';
import { abortSessionSecretWaiters, vaultTools } from './vault/mcp.js';
import { BUILTIN_TYPES } from './vault/types.js';
import { HttpError } from './workspaces.js';
import { titleMaterial } from './claude/autotitle.js';
import { testSessions } from './session/sessionFixture.js';
import { LocalEngine } from './engine/runtime/engine.js';

let tmp: string;
let web: string;
let srv: RunningServer;
let base: string;
let prevEnv: string | undefined;
let prevHome: string | undefined;
let prevHost: string | undefined;

beforeAll(async () => {
  const origModels = LocalEngine.prototype.models;
  vi.spyOn(LocalEngine.prototype, 'models').mockImplementation(function (this: LocalEngine, o) {
    if (this.type === 'codex') return Promise.resolve([{ id: 'fake-codex', label: 'Fake Codex', efforts: [] }]);
    return origModels.call(this, o);
  });
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-http-'));
  web = path.join(tmp, 'web');
  fs.mkdirSync(path.join(web, 'assets'), { recursive: true });
  fs.writeFileSync(path.join(web, 'index.html'), '<html>INDEX</html>');
  fs.writeFileSync(path.join(web, 'assets', 'a.js'), 'console.log(1)');
  fs.writeFileSync(path.join(tmp, 'secret.txt'), 'SECRET');
  prevEnv = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = path.join(tmp, 'claude');
  prevHome = process.env.COSYEE_HOME;
  process.env.COSYEE_HOME = path.join(tmp, 'home');
  prevHost = process.env.COSYEE_HOST;
  delete process.env.COSYEE_HOST;
  srv = await startServer({ port: 0, webDist: web, stateFile: path.join(tmp, 'state.json') });
  base = `http://127.0.0.1:${srv.port}`;
});

afterAll(async () => {
  await srv.stop();
  vi.mocked(LocalEngine.prototype.models).mockRestore();
  if (prevEnv === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = prevEnv;
  if (prevHome === undefined) delete process.env.COSYEE_HOME;
  else process.env.COSYEE_HOME = prevHome;
  if (prevHost === undefined) delete process.env.COSYEE_HOST;
  else process.env.COSYEE_HOST = prevHost;
  fs.rmSync(tmp, { recursive: true, force: true });
});

const auth: Record<string, string> = {};

it('POST /api/proxy/monitor/handle 校验请求，重复处理返回当前视图', async () => {
  const handle = (body: unknown) => fetch(base + '/api/proxy/monitor/handle', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  for (const body of [{}, { id: ' ', action: 'direct' }, { id: 1, action: 'ignore' }, { id: 'x', action: 'other' }]) {
    expect((await handle(body)).status).toBe(400);
  }
  for (const action of ['ignore', 'direct']) {
    const res = await handle({ id: 'x', action });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ events: [], recentCount: 0 });
  }
});

it('POST /api/proxy/settings 仅在出网设置变化时要求重启', async () => {
  const url = base + '/api/proxy/settings';
  const { directDomains } = await (await fetch(url)).json();
  const save = async (domains: string[]) => {
    const res = await fetch(url, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ directDomains: domains }),
    });
    expect(res.status).toBe(200);
    return res.json();
  };
  try {
    expect(await save([...directDomains, 'local.test'])).toMatchObject({ restartRequired: true });
    expect(await save([...directDomains, 'local.test'])).toMatchObject({ restartRequired: false });
  } finally {
    await save(directDomains);
  }
});

/** fetch 不允许自定义 Host / 原始路径，穿越测试用原生 http。 */
function rawGet(p: string, headers: Record<string, string> = {}): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: srv.port, path: p, method: 'GET', headers }, (res) => {
      let b = '';
      res.on('data', (d) => (b += d));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: b }));
    });
    req.on('error', reject);
    req.end();
  });
}

describe('无 token 访问', () => {
  it('不带任何凭据的 API 请求直接 200', async () => {
    expect((await fetch(`${base}/api/bootstrap`)).status).toBe(200);
  });
  it('预览 raw 未知令牌 404', async () => {
    expect((await fetch(`${base}/api/preview/zzz/raw`)).status).toBe(404);
  });
});

describe('Origin', () => {
  it('白名单外 403，白名单内放行', async () => {
    const bad = await fetch(`${base}/api/bootstrap`, { headers: { ...auth, Origin: 'http://evil.com' } });
    expect(bad.status).toBe(403);
    const ok = await fetch(`${base}/api/bootstrap`, { headers: { ...auth, Origin: 'http://127.0.0.1:5273' } });
    expect(ok.status).toBe(200);
  });
  it('Host 非回环 403', async () => {
    const r = await rawGet('/api/bootstrap', { ...auth, Host: 'evil.com' });
    expect(r.status).toBe(403);
  });
});

describe('REST', () => {
  it('POST /api/sessions 保存引擎，agy 回退返回 400', async () => {
    const post = (url: string, body: unknown) => fetch(base + url, {
      method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    const config = { model: 'gemini-4-hydrogen-low', effort: 'high' };
    const cwd = path.join(tmp, 'ws1');
    const created = await post('/api/sessions', { cwd, engine: 'agy', config });
    expect(created.status).toBe(200);
    const { sessionId } = await created.json() as { sessionId: string };
    const bindings = JSON.parse(fs.readFileSync(path.join(tmp, 'home', 'session-engines.json'), 'utf8'));
    expect(bindings[sessionId].engine).toBe('agy');
    expect((await post('/api/sessions/' + sessionId + '/rewind', { cwd, targetId: sessionId, config })).status).toBe(400);
    expect((await post('/api/sessions', { cwd, engine: 'agy', config: { ...config, model: '' } })).status).toBe(400);
  });

  it('GET /api/engines 返回可序列化能力和模型', async () => {
    const res = await fetch(base + '/api/engines', { headers: auth });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject([
      { id: 'claude', caps: { rewind: 'native' } },
      { id: 'agy', caps: { rewind: false, compact: 'host' }, models: expect.arrayContaining([expect.objectContaining({ id: expect.any(String) })]) },
      { id: 'codex', caps: { compact: 'host', controlRequests: ['get_context_usage', 'rename_session'] }, models: [{ id: 'fake-codex' }] },
      { id: 'pi', caps: { rewind: 'fork' } },
    ]);
    const one = await fetch(base + '/api/engines?engine=codex', { headers: auth });
    expect(one.status).toBe(200);
    expect(await one.json()).toMatchObject([{ id: 'codex', models: [{ id: 'fake-codex' }] }]);
    for (const query of ['engine=', 'engine=bad', 'engine=pi&engine=pi']) {
      expect((await fetch(base + '/api/engines?' + query, { headers: auth })).status).toBe(400);
    }
  });

  it('subagents：默认值与状态；整体提交；不合法 400；旧接口 404', async () => {
    const url = `${base}/api/subagents`;
    const writeUrl = `${base}/api/tool-profile`;
    const post = (subagents: unknown) => fetch(writeUrl, {
      method: 'POST', headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify({ apply: 'live', patch: { subagents } }),
    });
    const get = async () => (await fetch(url, { headers: auth })).json() as Promise<any>;
    const init = await get();
    expect(init.config).toEqual(DEFAULT_SUBAGENTS);
    expect(Array.isArray(init.accounts)).toBe(true);
    expect(init.routeFallbacks).toEqual(expect.any(Object));
    expect('effective' in init).toBe(false);
    expect('fallbackReason' in init).toBe(false);
    const next = {
      delegate: {
        default: { backend: 'claude', group: 'claude', model: 'haiku', effort: 'low' },
        agents: {
          Explore: { backend: 'agy', group: 'agy', model: 'gemini-4-neon', effort: 'low' },
        },
      },
      hiddenAgents: ['verify'],
    };
    const r = await (await post(next)).json() as any;
    expect(r.ok).toBe(true);
    expect(r.state.config).toEqual(next);
    expect((await get()).config).toEqual(next);
    expect((await post({ ...next, mode: 'bad' })).status).toBe(400);
    // 旧 mode='delegate' 请求兼容：native 字段忽略，有效 delegate 配置照常接受
    const legacyDelegate = await post({ ...next, mode: 'delegate', native: { model: 'x', effort: 'high' } });
    expect(legacyDelegate.status).toBe(200);
    expect(((await legacyDelegate.json()) as any).state.config).toEqual(next);
    expect((await get()).config).toEqual(next);
    // 旧 mode='native' 写请求（旧全量表单）不得重置现有 delegate 配置或隐藏名单
    const legacyNative = await post({
      mode: 'native',
      native: { model: 'opus', effort: 'high' },
      delegate: {
        default: null,
        agents: { Explore: { backend: 'claude', group: 'claude', model: 'opus', effort: 'high' } },
      },
      hiddenAgents: [],
    });
    expect(legacyNative.status).toBe(400);
    expect(((await get()).config)).toEqual(next);
    expect((await fetch(`${base}/api/agent-models`, { headers: auth })).status).toBe(404);
    expect((await fetch(`${base}/api/agent-models`, { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: '{}' })).status).toBe(404);
    expect((await fetch(`${base}/api/native-agents`, { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: '{"enabled":false}' })).status).toBe(404);
    // 非法方法（PUT / DELETE）、非法 JSON、非对象 JSON、缺字段、错误类型、超大 body
    expect((await fetch(url, { method: 'PUT', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify(next) })).status).toBe(404);
    expect((await fetch(url, { method: 'DELETE', headers: auth })).status).toBe(404);
    expect((await fetch(writeUrl, { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: '{bad json' })).status).toBe(400);
    expect((await fetch(writeUrl, { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: '' })).status).toBe(400);
    for (const bad of [
      null,
      [],
      'claude',
      123,
      { mode: 'native' },
      { ...next, delegate: [] },
      { ...next, delegate: { default: { backend: 'bad', accountId: 'default', model: null, effort: null } } },
    ]) {
      expect((await post(bad)).status).toBe(400);
    }
    expect(
      (await post({ ...next, delegate: { default: { backend: 'agy', accountId: 'agy1', model: 'x'.repeat(1024 * 1024 + 10), effort: null } } })).status,
    ).toBe(413);
    // 返回结构与 SubagentState 协议一致，且确实落盘到 state.json
    const after = await get();
    expect(after.config).toEqual(next);
    expect(Array.isArray(after.accounts)).toBe(true);
    expect(typeof after.routeFallbacks).toBe('object');
    expect('effective' in after).toBe(false);
    expect(Array.isArray(after.disabledAgents)).toBe(true);
    await srv.store.idle();
    const persisted = JSON.parse(fs.readFileSync(path.join(tmp, 'state.json'), 'utf8')) as { subagents: unknown };
    expect(persisted.subagents).toEqual(next);
  });

  it('POST /api/tool-profile 与 GET /api/subagents?sessionId：参数校验与生效方式', async () => {
    const post = (b: unknown) =>
      fetch(`${base}/api/tool-profile`, { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify(b) });

    // 非法 apply / patch / sessionId / 工具名 / 智能体名 / 委派辅助工具
    expect((await post({ patch: {}, apply: 'bad' })).status).toBe(400);
    expect((await post({ patch: null, apply: 'live' })).status).toBe(400);
    expect((await post({ patch: {}, apply: 'session' })).status).toBe(400);
    expect((await post({ patch: {}, apply: 'session', sessionId: '../evil' })).status).toBe(400);
    expect((await post({ patch: { tools: { mcp__other__x: false } }, apply: 'live' })).status).toBe(200);
    expect((await post({ patch: { tools: { mcp__other__: false } }, apply: 'live' })).status).toBe(400);
    expect((await post({ patch: { tools: { mcp__cosyee__delegate_result: false } }, apply: 'live' })).status).toBe(400);
    expect((await post({ patch: { tools: { Bash: false } }, apply: 'live' })).status).toBe(400);
    expect((await post({ patch: { tools: { mcp__cosyee__delegate: false } }, apply: 'new' })).status).toBe(400);
    expect((await post({ patch: { agents: { 'bad(name)': false } }, apply: 'live' })).status).toBe(400);
    expect((await post({ patch: { agents: { badmode: { Explore: false } } }, apply: 'live' })).status).toBe(400);
    expect((await post({ patch: { subagents: { mode: 'bad' } }, apply: 'live' })).status).toBe(400);
    // 旧分组补丁拒绝写入
    expect((await post({ patch: { agents: { native: { Explore: false } } }, apply: 'live' })).status).toBe(400);
    expect((await fetch(`${base}/api/subagents?sessionId=../evil`, { headers: auth })).status).toBe(400);

    // new 生效：未知已有会话 sessionStale = true；session 生效后变为 false
    const sid = '22222222-2222-4222-8222-222222222222';
    const rNew = await post({ patch: { tools: { NotebookEdit: false }, agents: { Explore: false } }, apply: 'new', sessionId: sid });
    expect(rNew.status).toBe(200);
    const jNew = (await rNew.json()) as { ok: boolean; disabledTools: string[]; disabledAgents: string[]; state: { sessionStale?: boolean } };
    expect(jNew.ok).toBe(true);
    expect(jNew.disabledTools).toContain('NotebookEdit');
    expect(jNew.disabledAgents).toContain('Explore');
    expect(jNew.state.sessionStale).toBe(true);

    const rSubStale = await fetch(`${base}/api/subagents?sessionId=${sid}`, { headers: auth });
    expect(rSubStale.status).toBe(200);
    const subStale = (await rSubStale.json()) as { sessionStale?: boolean };
    expect(subStale.sessionStale).toBe(true);

    const rSess = await post({ patch: {}, apply: 'session', sessionId: sid });
    expect(rSess.status).toBe(200);
    const jSess = (await rSess.json()) as { ok: boolean; state: { sessionStale?: boolean } };
    expect(jSess.ok).toBe(true);
    expect(jSess.state.sessionStale).toBeUndefined();

    // 清理：live 恢复
    const rLive = await post({ patch: { tools: { NotebookEdit: true }, agents: { Explore: true } }, apply: 'live' });
    expect(rLive.status).toBe(200);
  });
  it('subagents 端到端：老 state.json 自动迁移 + 并发快速切换保持磁盘与内存一致', async () => {
    // accounts.sqlite 与 state.json 同目录，独立服务不能只换状态文件名。
    const sf = path.join(tmp, 'subagents-e2e', 'state.json');
    fs.mkdirSync(path.dirname(sf));
    const agyDir = path.join(tmp, 'agy-e2e');
    fs.writeFileSync(
      sf,
      JSON.stringify({
        nativeAgents: false,
        agyAccounts: { list: [{ id: 'agy1', label: 'A', dir: agyDir, createdAt: 1 }], active: 'agy1' },
        agentModels: {
          claude: { model: 'opus', effort: 'high' },
          agy: { model: 'gemini-4-neon', effort: 'low' },
        },
      }),
    );
    const s = await startServer({ port: 0, webDist: null, stateFile: sf });
    try {
      const url = `http://127.0.0.1:${s.port}/api/subagents`;
      const init = (await (await fetch(url)).json()) as any;
      expect(init.config).toEqual({
        delegate: {
          default: { backend: 'agy', group: 'agy', model: 'gemini-4-neon', effort: 'low' },
          agents: DEFAULT_SUBAGENTS.delegate.agents,
        },
      });
      // 并发连续切换，验证不损坏 state.json 且 GET 与磁盘一致
      const mk = (backend: 'claude' | 'agy' = 'claude', legacyDelegate = false) => ({
        ...init.config,
        ...(legacyDelegate ? { mode: 'delegate', native: { model: 'sonnet', effort: 'medium' } } : {}),
        delegate: { ...init.config.delegate, default: { backend, group: backend, model: null, effort: null } },
      });
      const resps = await Promise.all([mk('claude', true), mk('agy'), mk('agy', true), mk('claude')].map(subagents =>
        fetch(`http://127.0.0.1:${s.port}/api/tool-profile`, {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ apply: 'live', patch: { subagents } }),
        }),
      ));
      expect(resps.every((r) => r.status === 200)).toBe(true);
      await s.store.idle();
      const got = (await (await fetch(url)).json()) as any;
      const onDisk = JSON.parse(fs.readFileSync(sf, 'utf8')) as { subagents: unknown; agentModels?: unknown; nativeAgents?: unknown };
      expect(onDisk.subagents).toEqual(got.config);
      expect(onDisk.agentModels).toBeUndefined();
      expect(onDisk.nativeAgents).toBeUndefined();
    } finally {
      await s.stop();
    }
  });
  it('bootstrap', async () => {
    const j = (await (await fetch(`${base}/api/bootstrap`, { headers: auth })).json()) as any;
    expect(j.version).toBe('0.1.0');
    expect(j.platform).toBe(process.platform);
    expect(j.defaults).toEqual({ model: 'sonnet', effort: 'medium' });
    expect(typeof j.supportsMixedPick).toBe('boolean');
  });
  it('未知接口 404；缺 cwd 400', async () => {
    expect((await fetch(`${base}/api/nope`, { headers: auth })).status).toBe(404);
    expect((await fetch(`${base}/api/sessions`, { headers: auth })).status).toBe(400);
  });
  it('工作空间：设为当前后可读回；不存在的目录 400', async () => {
    const dir = path.join(tmp, 'ws1');
    fs.mkdirSync(dir);
    const post = (p: string, body: unknown) =>
      fetch(`${base}${p}`, { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    expect((await post('/api/workspaces/current', { path: dir })).status).toBe(200);
    const j = (await (await fetch(`${base}/api/workspaces`, { headers: auth })).json()) as any;
    expect(j.current).toBe(path.normalize(dir));
    expect(j.list).toHaveLength(1);
    expect((await post('/api/workspaces/current', { path: path.join(tmp, 'missing') })).status).toBe(400);
  });
  it('会话列表：没有记录时为空数组', async () => {
    const r = await fetch(`${base}/api/sessions?cwd=${encodeURIComponent(path.join(tmp, 'ws1'))}`, { headers: auth });
    expect(await r.json()).toEqual([]);
  });
  it('GET /api/pricing 返回价格表（测试里不联网，是内置表）', async () => {
    const t = await (await fetch(`${base}/api/pricing`, { headers: auth })).json();
    expect(t.source).toBe('builtin');
    expect(t.models.some((m: { id: string }) => m.id === 'claude-opus-5-5')).toBe(true);
  });
  it('子代理花费：缺 cwd 400；会话不存在 404', async () => {
    const id = '11111111-2222-4333-8444-555555555555';
    expect((await fetch(`${base}/api/sessions/${id}/subagent-costs`, { headers: auth })).status).toBe(400);
    const cwd = encodeURIComponent(path.join(tmp, 'ws1'));
    expect((await fetch(`${base}/api/sessions/${id}/subagent-costs?cwd=${cwd}`, { headers: auth })).status).toBe(404);
  });
  it('GET /api/sessions/:id/detail：缺 cwd 400；不存在 404；正常返回且文件变更后更新', async () => {
    const id = '11111111-2222-4333-8444-888888888888';
    const ws = path.join(tmp, 'ws1');
    const cwd = encodeURIComponent(ws);
    expect((await fetch(`${base}/api/sessions/${id}/detail`, { headers: auth })).status).toBe(400);
    expect((await fetch(`${base}/api/sessions/${id}/detail?cwd=${cwd}`, { headers: auth })).status).toBe(404);

    const dir = path.join(tmp, 'claude', 'projects', 'detail-http-test');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${id}.jsonl`);
    fs.writeFileSync(file, [
      JSON.stringify({ type: 'user', uuid: 'u1', parentUuid: null, timestamp: '2026-01-01T00:00:00Z', gitBranch: 'main', message: { role: 'user', content: '你好' } }),
      JSON.stringify({ type: 'assistant', uuid: 'a1', parentUuid: 'u1', timestamp: '2026-01-01T00:00:01Z', message: { role: 'assistant', model: 'claude-sonnet-5-5', content: [{ type: 'text', text: '世界' }], usage: { input_tokens: 42 } } }),
    ].join('\n') + '\n');

    const r1 = await fetch(`${base}/api/sessions/${id}/detail?cwd=${cwd}`, { headers: auth });
    expect(r1.status).toBe(200);
    expect(await r1.json()).toMatchObject({ userMessages: 1, firstPrompt: '你好', lastPrompt: null, lastReply: '世界', model: 'claude-sonnet-5-5', branch: 'main', contextTokens: 42 });

    fs.appendFileSync(file, JSON.stringify({ type: 'user', uuid: 'u2', parentUuid: 'a1', timestamp: '2026-01-01T00:00:02Z', message: { role: 'user', content: '再问一句' } }) + '\n');
    const r2 = await fetch(`${base}/api/sessions/${id}/detail?cwd=${cwd}`, { headers: auth });
    expect(r2.status).toBe(200);
    expect(await r2.json()).toMatchObject({ userMessages: 2, firstPrompt: '你好', lastPrompt: '再问一句' });
  });
  it('context 缓存没有时为 null', async () => {
    const r = await fetch(`${base}/api/context/11111111-2222-4333-8444-555555555555`, { headers: auth });
    expect(await r.json()).toBeNull();
  });
  it('新会话草稿刷新上下文：缺 cwd / cwd 不是已打开的工作空间 400；非草稿且没有记录 404', async () => {
    const id = '11111111-2222-4333-8444-666666666666';
    const post = (p: string, body: unknown) =>
      fetch(`${base}${p}`, { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const other = path.join(tmp, 'not-a-workspace');
    fs.mkdirSync(other, { recursive: true });
    expect((await post(`/api/context/${id}/refresh`, { draft: true })).status).toBe(400);
    expect((await post(`/api/context/${id}/refresh`, { draft: true, cwd: other })).status).toBe(400);
    expect((await post(`/api/context/${id}/mcp`, { server: 's', enabled: true, draft: true, cwd: other })).status).toBe(400);
    expect((await post(`/api/context/${id}/refresh`, { cwd: path.join(tmp, 'ws1') })).status).toBe(404);
  });
  it('POST /api/exec：会话 id 不合法 400；找不到工作目录 404；在工作空间里运行代码块', async () => {
    const post = (body: unknown) =>
      fetch(`${base}/api/exec`, { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const id = '11111111-2222-4333-8444-777777777777';
    const ws = path.join(tmp, 'ws1');
    expect((await post({ session: '../x', lang: 'powershell', code: 'echo 1' })).status).toBe(400);
    expect((await post({ session: id, cwd: path.join(tmp, 'not-a-ws-exec'), lang: 'powershell', code: 'echo 1' })).status).toBe(404);
    expect((await post({ session: id, cwd: ws, lang: 'powershell', code: '  ' })).status).toBe(400);
    expect((await post({ session: id, cwd: ws, lang: 'python', code: 'print(1)' })).status).toBe(400);
    const lang = process.platform === 'win32' ? 'cmd' : 'sh';
    const r = await post({ session: id, cwd: ws, lang, code: 'echo exec-ok' });
    expect(r.status).toBe(200);
    const j = (await r.json()) as { stdout: string; exitCode: number };
    expect(j.stdout).toContain('exec-ok');
    expect(j.exitCode).toBe(0);
  }, 30_000);
  it('POST /api/exec stream：按行返回输出和结束结果', async () => {
    const id = '11111111-2222-4333-8444-777777777777';
    const ws = path.join(tmp, 'ws1');
    const lang = process.platform === 'win32' ? 'cmd' : 'sh';
    const post = (body: unknown) =>
      fetch(`${base}/api/exec`, { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    expect((await post({ session: id, cwd: ws, lang: 'python', code: 'print(1)', stream: true })).status).toBe(400);
    const r = await post({ session: id, cwd: ws, lang, code: 'echo stream-ok', stream: true });
    expect(r.status).toBe(200);
    expect(r.headers.get('content-type')).toContain('application/x-ndjson');
    const msgs = (await r.text()).trim().split('\n').map((l) => JSON.parse(l));
    expect(msgs.filter((m) => m.t === 'out').map((m) => m.data).join('')).toContain('stream-ok');
    const end = msgs[msgs.length - 1];
    expect(end.t).toBe('end');
    expect(end.result.exitCode).toBe(0);
    expect(end.result.stdout).toBe('');
  }, 30_000);
  it('请求体超过 1MB 返回 413', async () => {
    const r = await fetch(`${base}/api/workspaces/current`, {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify({ path: 'x'.repeat(1024 * 1024 + 10) }),
    });
    expect(r.status).toBe(413);
  });
  it('非法 JSON 400', async () => {
    const r = await fetch(`${base}/api/workspaces/current`, { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: '{bad' });
    expect(r.status).toBe(400);
  });
});

describe('粘贴图片 /api/pastes', () => {
  // 最小的合法文件头即可：服务端只按文件头判断类型
  const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(16, 1)]);
  const post = (body: Buffer, type = 'image/png') =>
    fetch(`${base}/api/pastes`, { method: 'POST', headers: { 'content-type': type }, body: new Uint8Array(body) });

  it('按发起粘贴的项目保存，拒绝未注册路径和指向项目外的目录链接', async () => {
    const dirs = ['paste A', 'paste B'].map(name => path.join(tmp, name));
    const paste = (cwd: string, session?: string) => fetch(`${base}/api/pastes?${new URLSearchParams({ cwd, ...(session && { session }) })}`, {
      method: 'POST', headers: { ...auth, 'content-type': 'image/png' }, body: new Uint8Array(PNG),
    });
    for (const dir of dirs) {
      fs.mkdirSync(dir);
      await registerSkillWorkspace(base, dir);
    }
    const files: string[] = [];
    for (const dir of dirs) {
      const res = await paste(dir, files.length ? '00000000-1111-4222-8333-444444444444' : undefined);
      expect(res.status).toBe(200);
      const { item } = await res.json() as any;
      expect(path.dirname(item.path)).toBe(path.join(dir, '.cosyee-attachments'));
      expect(fs.readFileSync(item.path)).toEqual(PNG);
      files.push(item.path);
    }
    const material = await titleMaterial(files.map(file => `@"${file}"`).join(' '), async () => undefined, dirs[0]);
    expect(material.images).toHaveLength(1);
    const outside = path.join(tmp, 'paste outside');
    fs.mkdirSync(outside);
    expect((await paste(outside)).status).toBe(400);
    const linked = path.join(tmp, 'paste linked');
    fs.mkdirSync(linked);
    await registerSkillWorkspace(base, linked);
    fs.symlinkSync(outside, path.join(linked, '.cosyee-attachments'), 'junction');
    expect((await paste(linked)).status).toBe(403);
    expect(fs.readdirSync(outside)).toEqual([]);
  });

  it('png 存入 pastes 目录，返回带预览令牌的图片项，且能读回', async () => {
    const r = await post(PNG);
    expect(r.status).toBe(200);
    const { item } = (await r.json()) as any;
    expect(item.kind).toBe('file');
    expect(item.isImage).toBe(true);
    expect(path.dirname(item.path)).toBe(path.join(tmp, 'home', 'pastes'));
    expect(item.path).toMatch(/paste-\d+-[0-9a-f]{12}\.png$/);
    expect(fs.readFileSync(item.path).equals(PNG)).toBe(true);
    const raw = await fetch(`${base}/api/preview/${item.previewToken}/raw`);
    expect(raw.status).toBe(200);
    expect(raw.headers.get('content-type')).toBe('image/png');
  });
  it('按文件名读回粘贴的图片（信息 + 内容）；名字不合格式 / 不存在 / 内容不是图片 404', async () => {
    const { item } = (await (await post(PNG)).json()) as any;
    const name = path.basename(item.path);
    const info = (await (await fetch(`${base}/api/pastes/${name}/info`)).json()) as any;
    expect(info).toMatchObject({ path: item.path, kind: 'file', size: PNG.length, isImage: true });
    const raw = await fetch(`${base}/api/pastes/${name}/raw`);
    expect(raw.status).toBe(200);
    expect(raw.headers.get('content-type')).toBe('image/png');
    expect(Buffer.from(await raw.arrayBuffer()).equals(PNG)).toBe(true);
    expect((await fetch(`${base}/api/pastes/${encodeURIComponent('../state.json')}/raw`)).status).toBe(404);
    expect((await fetch(`${base}/api/pastes/paste-1-000000000000.png/raw`)).status).toBe(404);
    const fake = 'paste-2-000000000000.png';
    fs.writeFileSync(path.join(tmp, 'home', 'pastes', fake), 'not an image');
    expect((await fetch(`${base}/api/pastes/${fake}/info`)).status).toBe(404);
  });
  it('不是图片 / 类型与内容不符 415', async () => {
    expect((await post(Buffer.from('hello world, not an image'), 'text/plain')).status).toBe(415);
    expect((await post(PNG, 'image/jpeg')).status).toBe(415);
  });
  it('超过 20MB 返回 413', async () => {
    const big = Buffer.concat([PNG, Buffer.alloc(20 * 1024 * 1024)]);
    expect((await post(big)).status).toBe(413);
  });
  it('白名单外的 Origin 403', async () => {
    const r = await fetch(`${base}/api/pastes`, { method: 'POST', headers: { 'content-type': 'image/png', Origin: 'http://evil.com' }, body: new Uint8Array(PNG) });
    expect(r.status).toBe(403);
  });
});

describe('从本设备上传 /api/uploads', () => {
  const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(16, 1)]);
  const up = (name: string | null, body: Buffer | Uint8Array, headers: Record<string, string> = {}) =>
    fetch(`${base}/api/uploads${name === null ? '' : `?name=${encodeURIComponent(name)}`}`, {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream', ...headers },
      body: new Uint8Array(body),
    });
  const uploads = () => path.join(tmp, 'home', 'uploads');
  const dirs = () => (fs.existsSync(uploads()) ? fs.readdirSync(uploads()) : []);

  it('任意文件存进 uploads/<子目录>/<原名>，返回带预览令牌的文件项', async () => {
    const r = await up('报错日志.txt', Buffer.from('boom'));
    expect(r.status).toBe(200);
    const { item } = (await r.json()) as any;
    expect(item).toMatchObject({ kind: 'file', isImage: false });
    expect(item.previewToken).toBeTruthy();
    expect(path.basename(item.path)).toBe('报错日志.txt');
    expect(path.dirname(path.dirname(item.path))).toBe(uploads());
    expect(path.basename(path.dirname(item.path))).toMatch(/^\d+-[0-9a-f]{12}$/);
    expect(fs.readFileSync(item.path, 'utf8')).toBe('boom');
  });
  it('危险文件名被清洗，不会写出 uploads 目录', async () => {
    const { item } = (await (await up('../../a<b>:c.txt', Buffer.from('x'))).json()) as any;
    expect(path.basename(item.path)).toBe('abc.txt');
    expect(path.dirname(path.dirname(item.path))).toBe(uploads());
  });
  it('按子目录 / 文件名读回：图片给信息和内容，非图片只给信息', async () => {
    const { item } = (await (await up('截图 1.png', PNG)).json()) as any;
    expect(item.isImage).toBe(true);
    const dir = path.basename(path.dirname(item.path));
    const at = `${base}/api/uploads/${dir}/${encodeURIComponent('截图 1.png')}`;
    expect(await (await fetch(`${at}/info`)).json()).toMatchObject({ path: item.path, kind: 'file', size: PNG.length, isImage: true });
    const raw = await fetch(`${at}/raw`);
    expect(raw.status).toBe(200);
    expect(raw.headers.get('content-type')).toBe('image/png');
    expect(Buffer.from(await raw.arrayBuffer()).equals(PNG)).toBe(true);

    const txt = (await (await up('a.txt', Buffer.from('hi'))).json()) as any;
    const tdir = path.basename(path.dirname(txt.item.path));
    expect(((await (await fetch(`${base}/api/uploads/${tdir}/a.txt/info`)).json()) as any).isImage).toBe(false);
    expect((await fetch(`${base}/api/uploads/${tdir}/a.txt/raw`)).status).toBe(404);
  });
  it('目录名不合格式 / 路径穿越 / 已清理 404', async () => {
    expect((await fetch(`${base}/api/uploads/x/a.txt/info`)).status).toBe(404);
    expect((await fetch(`${base}/api/uploads/1-000000000000/${encodeURIComponent('../a.txt')}/info`)).status).toBe(404);
    expect((await fetch(`${base}/api/uploads/${encodeURIComponent('..')}/state.json/info`)).status).toBe(404);
    const r = await fetch(`${base}/api/uploads/1-000000000000/a.txt/info`);
    expect(r.status).toBe(404);
    expect(((await r.json()) as any).error).toBe('文件已清理或不存在');
  });
  it('缺少文件名 400', async () => {
    expect((await up(null, Buffer.from('x'))).status).toBe(400);
    expect((await up('  ', Buffer.from('x'))).status).toBe(400);
  });
  it('超过 100MB 返回 413，不留半成品', async () => {
    const before = dirs().length;
    expect((await up('big.bin', Buffer.alloc(100 * 1024 * 1024 + 1))).status).toBe(413);
    expect(dirs().length).toBe(before);
  });
  it('不带长度的分块上传超限时中止，并删掉半成品目录', async () => {
    const before = dirs().length;
    const status = await new Promise<number | 'reset'>((resolve) => {
      const req = http.request(`${base}/api/uploads?name=big.bin`, { method: 'POST', agent: false, headers: { 'transfer-encoding': 'chunked' } }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.on('error', () => resolve('reset'));
      const chunk = Buffer.alloc(1024 * 1024);
      let n = 0;
      const pump = () => {
        while (n < 101) {
          n++;
          if (!req.write(chunk)) return void req.once('drain', pump);
        }
        req.end();
      };
      pump();
    });
    expect([413, 'reset']).toContain(status);
    await new Promise((r) => setTimeout(r, 100));
    expect(dirs().length).toBe(before);
  });
  it('白名单外的 Origin 403', async () => {
    expect((await up('a.txt', Buffer.from('x'), { Origin: 'http://evil.com' })).status).toBe(403);
  });
});

describe('静态托管', () => {
  it('index.html；SPA 回退；资源文件', async () => {
    const a = await fetch(`${base}/`);
    expect(a.status).toBe(200);
    expect(await a.text()).toContain('INDEX');
    const b = await fetch(`${base}/some/route`);
    expect(await b.text()).toContain('INDEX');
    const c = await fetch(`${base}/assets/a.js`);
    expect(c.headers.get('content-type')).toContain('javascript');
    expect((await fetch(`${base}/assets/missing.js`)).status).toBe(404);
  });
  it('路径里混进 #（旧客户端 #cz-carry= 被编码成 %23）仍回 index.html', async () => {
    const r = await fetch(`${base}/%23cz-carry=%7B%22cz.flowZoom%22%3Anull%7D`);
    expect(r.status).toBe(200);
    expect(await r.text()).toContain('INDEX');
  });
  it('路径穿越被拒绝', async () => {
    for (const p of ['/../secret.txt', '/%2e%2e/secret.txt', '/..%5csecret.txt', '/assets/../../secret.txt', '/%2e%2e%5csecret.txt']) {
      const r = await rawGet(p);
      expect(r.body).not.toContain('SECRET');
    }
  });
});

describe('WebSocket', () => {
  const open = (url: string, headers: Record<string, string> = {}) =>
    new Promise<{ ok: boolean; ws: WebSocket; code?: number }>((resolve) => {
      const ws = new WebSocket(url, { headers });
      ws.on('open', () => resolve({ ok: true, ws }));
      ws.on('unexpected-response', (_req, res) => resolve({ ok: false, ws, code: res.statusCode }));
      ws.on('error', () => resolve({ ok: false, ws }));
    });

  it('连接后首条消息下发当前代理就绪状态', async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${srv.port}/ws`);
    try {
      const first = await new Promise((resolve, reject) => {
        ws.once('message', data => resolve(JSON.parse(data.toString())));
        ws.once('error', reject);
      });
      expect(first).toEqual({ t: 'proxy.state', readiness: getProxyReadiness(), accountRevision: expect.any(Number) });
    } finally {
      ws.close();
    }
  });

  it('Origin 不对 403；非 /ws 路径 404', async () => {
    const wsBase = `ws://127.0.0.1:${srv.port}`;
    expect((await open(`${wsBase}/ws`, { Origin: 'http://evil.com' })).code).toBe(403);
    expect((await open(`${wsBase}/other`)).code).toBe(404);
  });

  it('连接成功后 subscribe 返回 status idle；非法消息回 error', async () => {
    const { ok, ws } = await open(`ws://127.0.0.1:${srv.port}/ws`);
    expect(ok).toBe(true);
    const msgs: any[] = [];
    ws.on('message', (d) => msgs.push(JSON.parse(d.toString())));
    ws.send(JSON.stringify({ t: 'subscribe', sessionId: '11111111-2222-4333-8444-555555555555' }));
    ws.send('not json');
    ws.send(JSON.stringify({ t: 'send', sessionId: 'bad id', cwd: 'x', text: 'x', config: { model: 'haiku', effort: 'low' }, isNew: true }));
    const start = Date.now();
    while (msgs.length < 3 && Date.now() - start < 3000) await new Promise((r) => setTimeout(r, 20));
    ws.close();
    expect(msgs.find((m) => m.t === 'status')).toMatchObject({ status: 'idle' });
    expect(msgs.filter((m) => m.t === 'error')).toHaveLength(2);
  });
});

describe('桌面版 token（StartOptions.authToken）', () => {
  const TOKEN = 'test-token-0123456789abcdef';
  let s2: RunningServer;
  let b2: string;
  beforeAll(async () => {
    s2 = await startServer({ port: 0, webDist: web, stateFile: path.join(tmp, 'desktop-token', 'state.json'), authToken: TOKEN, version: '9.9.9' });
    b2 = `http://127.0.0.1:${s2.port}`;
  });
  afterAll(async () => {
    await s2?.stop();
  });
  const h = { 'x-cosyee-token': TOKEN };

  it('不带 / 带错 token：API、静态文件都是 403', async () => {
    expect((await fetch(`${b2}/api/bootstrap`)).status).toBe(403);
    expect((await fetch(`${b2}/api/bootstrap`, { headers: { 'x-cosyee-token': 'wrong' } })).status).toBe(403);
    expect((await fetch(`${b2}/`)).status).toBe(403);
    expect((await fetch(`${b2}/api/running`)).status).toBe(403);
  });
  it('带对 token 放行；version 来自 StartOptions', async () => {
    const r = await fetch(`${b2}/api/bootstrap`, { headers: h });
    expect(r.status).toBe(200);
    expect(((await r.json()) as any).version).toBe('9.9.9');
    expect(await (await fetch(`${b2}/`, { headers: h })).text()).toContain('INDEX');
  });
  it('/api/running 返回正在执行的会话数', async () => {
    const r = await fetch(`${b2}/api/running`, { headers: h });
    expect(await r.json()).toEqual({ count: 0 });
  });
  it('token 正确但 Origin 不对仍然 403', async () => {
    expect((await fetch(`${b2}/api/bootstrap`, { headers: { ...h, Origin: 'http://evil.com' } })).status).toBe(403);
  });
  it('WS 升级：无 token 403，有 token 成功', async () => {
    const open = (headers: Record<string, string>) =>
      new Promise<{ ok: boolean; ws: WebSocket; code?: number }>((resolve) => {
        const ws = new WebSocket(`ws://127.0.0.1:${s2.port}/ws`, { headers });
        ws.on('open', () => resolve({ ok: true, ws }));
        ws.on('unexpected-response', (_q, res) => resolve({ ok: false, ws, code: res.statusCode }));
        ws.on('error', () => resolve({ ok: false, ws }));
      });
    expect((await open({})).code).toBe(403);
    expect((await open({ 'x-cosyee-token': 'nope' })).code).toBe(403);
    const good = await open(h);
    expect(good.ok).toBe(true);
    good.ws.close();
  });
});

// 向指定地址发请求，可以伪造 Host 头（fetch 不允许改 Host）
function rawGet2(opts: { host: string; port: number; headers: Record<string, string>; path?: string }): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: opts.host, port: opts.port, path: opts.path ?? '/', headers: opts.headers }, (res) => {
      let body = '';
      res.on('data', (c) => (body += c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

describe('浏览器登录（cookie）与 0.0.0.0 监听', () => {
  const TOKEN = 'cookie-token-0123456789abcdef';
  let s3: RunningServer;
  // 本机一个非回环 IPv4（没有网卡的环境里为 undefined，局域网相关断言跳过）
  const lan = Object.values(os.networkInterfaces())
    .flat()
    .find((i) => i && i.family === 'IPv4' && !i.internal)?.address;
  beforeAll(async () => {
    s3 = await startServer({ port: 0, host: '0.0.0.0', webDist: web, stateFile: path.join(tmp, 'browser-cookie', 'state.json'), authToken: TOKEN, version: '1.0.0' });
  });
  afterAll(async () => {
    await s3?.stop();
  });
  const ck = () => `cosyee_token_${s3.port}=${TOKEN}`;

  it('GET /?token=正确 -> 302 去掉查询参数 + HttpOnly / SameSite=Strict / Path=/ cookie', async () => {
    const r = await rawGet2({ host: '127.0.0.1', port: s3.port, path: `/?token=${TOKEN}`, headers: {} });
    expect(r.status).toBe(302);
    expect(r.headers.location).toBe('/');
    const sc = String(r.headers['set-cookie']);
    expect(sc).toContain(`cosyee_token_${s3.port}=${TOKEN}`);
    expect(sc).toContain('HttpOnly');
    expect(sc).toContain('SameSite=Strict');
    expect(sc).toContain('Path=/');
  });
  it('/auth?token= 同样可用；token 错误 403 且不下发 cookie', async () => {
    expect((await rawGet2({ host: '127.0.0.1', port: s3.port, path: `/auth?token=${TOKEN}`, headers: {} })).status).toBe(302);
    const bad = await rawGet2({ host: '127.0.0.1', port: s3.port, path: '/?token=wrong', headers: {} });
    expect(bad.status).toBe(403);
    expect(bad.headers['set-cookie']).toBeUndefined();
  });
  it('带 cookie 即可访问页面和 API，无 cookie / 错 cookie 403', async () => {
    const ok = await rawGet2({ host: '127.0.0.1', port: s3.port, headers: { cookie: ck() } });
    expect(ok.status).toBe(200);
    expect(ok.body).toContain('INDEX');
    expect((await rawGet2({ host: '127.0.0.1', port: s3.port, path: '/api/running', headers: { cookie: ck() } })).status).toBe(200);
    expect((await rawGet2({ host: '127.0.0.1', port: s3.port, headers: {} })).status).toBe(403);
    expect((await rawGet2({ host: '127.0.0.1', port: s3.port, headers: { cookie: `cosyee_token_${s3.port}=nope` } })).status).toBe(403);
  });
  it('WS 升级接受 cookie', async () => {
    const open = (headers: Record<string, string>) =>
      new Promise<{ ok: boolean; ws: WebSocket; code?: number }>((resolve) => {
        const ws = new WebSocket(`ws://127.0.0.1:${s3.port}/ws`, { headers });
        ws.on('open', () => resolve({ ok: true, ws }));
        ws.on('unexpected-response', (_q, res) => resolve({ ok: false, ws, code: res.statusCode }));
        ws.on('error', () => resolve({ ok: false, ws }));
      });
    expect((await open({})).code).toBe(403);
    const good = await open({ cookie: ck() });
    expect(good.ok).toBe(true);
    good.ws.close();
  });
  it('0.0.0.0：本机局域网 IP 能访问；伪造 Host 被拒', async () => {
    if (lan) {
      const r = await rawGet2({ host: lan, port: s3.port, headers: { cookie: ck() } });
      expect(r.status).toBe(200);
    }
    for (const evil of ['evil.com', `evil.com:${s3.port}`, `10.255.255.254:${s3.port}`]) {
      const r = await rawGet2({ host: '127.0.0.1', port: s3.port, headers: { cookie: ck(), host: evil } });
      expect(r.status).toBe(403);
    }
    // 登录入口也要过 Host 校验
    expect((await rawGet2({ host: '127.0.0.1', port: s3.port, path: `/?token=${TOKEN}`, headers: { host: `evil.com:${s3.port}` } })).status).toBe(403);
  });
  it('默认（127.0.0.1）监听时，局域网 IP 的 Host 被拒', async () => {
    const r = await rawGet2({ host: '127.0.0.1', port: srv.port, headers: { host: `${lan ?? '192.168.1.23'}:${srv.port}` } });
    expect(r.status).toBe(403);
  });
  it('非 IPv4 的监听地址直接报错', async () => {
    await expect(startServer({ port: 0, host: 'evil.com', webDist: web, stateFile: path.join(tmp, 'state4.json') })).rejects.toThrow('IPv4');
  });
});

describe('POST /api/shutdown（客户端停止本地服务）', () => {
  it('没传 onShutdown 时接口不存在', async () => {
    expect((await fetch(`${base}/api/shutdown`, { method: 'POST' })).status).toBe(404);
  });
  it('本机请求触发 onShutdown；GET 不触发', async () => {
    let called = 0;
    const s5 = await startServer({ port: 0, webDist: web, stateFile: path.join(tmp, 'shutdown', 'state.json'), onShutdown: () => called++ });
    try {
      const b5 = `http://127.0.0.1:${s5.port}`;
      expect((await fetch(`${b5}/api/shutdown`)).status).toBe(404);
      // 浏览器里的其它网站不能跨站把服务关掉
      expect((await fetch(`${b5}/api/shutdown`, { method: 'POST', headers: { origin: 'https://evil.com' } })).status).toBe(403);
      expect(called).toBe(0);
      const r = await fetch(`${b5}/api/shutdown`, { method: 'POST' });
      expect(r.status).toBe(200);
      await new Promise((res) => setImmediate(res));
      expect(called).toBe(1);
    } finally {
      await s5.stop();
    }
  });
});

async function registerSkillWorkspace(server: string, cwd: string) {
  const response = await fetch(`${server}/api/workspaces/current`, {
    method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify({ path: cwd }),
  });
  expect(response.status).toBe(200);
}

function skillFileFixture(root: string, name: string, content: string) {
  const dir = path.join(root, 'skills', name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), content);
  return dir;
}

describe('GET /api/skills/content', () => {
  it('按会话和调用读取原文，缺失时才回退到内置技能', async () => {
    const session = '12345678-1234-4321-8234-123456789abc';
    const cwd = path.join(tmp, 'skill-history-workspace');
    fs.mkdirSync(cwd);
    const dir = path.join(tmp, 'claude', 'projects', 'skill-history-test');
    fs.mkdirSync(dir, { recursive: true });
    const entries = [
      { type: 'user', uuid: 'u', parentUuid: null, cwd, sessionId: session, message: { role: 'user', content: '查项目' } },
      { type: 'assistant', uuid: 'a', parentUuid: 'u', message: { role: 'assistant', content: [
        { type: 'tool_use', id: 'sk', name: 'Skill', input: { skill: 'cosyee:hello' } },
      ] } },
      { type: 'user', uuid: 'r', parentUuid: 'a', isMeta: true, sourceToolUseID: 'sk',
        message: { role: 'user', content: 'Base directory for this skill: /old\n\n# 当时的正文' } },
      { type: 'user', uuid: 'u2', parentUuid: 'r', message: { role: 'user', content: '下一轮' } },
    ];
    fs.writeFileSync(path.join(dir, session + '.jsonl'), entries.map(e => JSON.stringify(e)).join('\n') + '\n');
    const query = new URLSearchParams({ name: 'cosyee:hello', cwd, session });
    const read = (id: string) => fetch(`${base}/api/skills/content?${query}&historyId=${id}`, { headers: auth });
    expect(await (await read('sk')).json()).toMatchObject({ dir: '/old', body: '# 当时的正文', fromHistory: true });
    const disk = await read('missing');
    expect(disk.status).toBe(200);
    const data = await disk.json() as { body: string; fromHistory?: boolean };
    expect(data.body).toContain('项目知识库');
    expect(data.fromHistory).toBeUndefined();
    query.set('cwd', tmp);
    expect((await read('sk')).status).toBe(409);
  });

  it('读用户级 SKILL.md（去 frontmatter）；找不到 404；名字不合法 400', async () => {
    const homedir = vi.spyOn(os, 'homedir').mockReturnValue(tmp);
    try {
      const cwd = path.join(tmp, 'skill-content-workspace');
      const dir = skillFileFixture(path.join(tmp, '.agents'), 'http-skill', '---\ndescription: 测试\n---\n# 正文\n');
      const local = skillFileFixture(path.join(cwd, '.agents'), 'http-local', '# 项目正文\n');
      const native = skillFileFixture(path.join(tmp, 'claude'), 'http-native', '原生用户');
      const legacy = skillFileFixture(path.join(cwd, '.claude'), 'http-legacy', '原生项目');
      const r = await fetch(`${base}/api/skills/content?name=http-skill`, { headers: auth });
      expect(r.status).toBe(200);
      expect(await r.json()).toEqual({ name: 'http-skill', description: '测试', body: '# 正文\n', dir });
      expect((await fetch(`${base}/api/skills/content?name=nope`, { headers: auth })).status).toBe(404);
      expect((await fetch(`${base}/api/skills/content?name=${encodeURIComponent('a b')}`, { headers: auth })).status).toBe(400);
      expect((await fetch(`${base}/api/skills/content`, { headers: auth })).status).toBe(400);
      const read = (name: string) => fetch(`${base}/api/skills/content?${new URLSearchParams({ name, cwd })}`, { headers: auth });
      expect((await read('http-local')).status).toBe(400);
      await registerSkillWorkspace(base, cwd);
      const project = await read('http-local');
      expect(project.status).toBe(200);
      expect(await project.json()).toEqual({ name: 'http-local', body: '# 项目正文\n', dir: local });
      expect((await read('http-native')).status).toBe(404);
      expect((await read('http-legacy')).status).toBe(404);
      expect(fs.readFileSync(path.join(native, 'SKILL.md'), 'utf8')).toBe('原生用户');
      expect(fs.readFileSync(path.join(legacy, 'SKILL.md'), 'utf8')).toBe('原生项目');
    } finally {
      homedir.mockRestore();
    }
  });
});

describe('POST /api/skills/reveal', () => {
  it('选中磁盘上 skill 的 SKILL.md；未知 404、非法名 400、远程头 403 且均不 spawn', async () => {
    const cwd = path.join(tmp, 'skill-reveal-workspace');
    const dir = skillFileFixture(path.join(tmp, '.agents'), 'reveal-skill', '# reveal\n');
    const skillFile = path.join(dir, 'SKILL.md');
    const local = skillFileFixture(path.join(cwd, '.agents'), 'reveal-local', '# local\n');
    const native = skillFileFixture(path.join(tmp, 'claude'), 'reveal-native', '原生用户');
    const legacy = skillFileFixture(path.join(cwd, '.claude'), 'reveal-legacy', '原生项目');
    const calls: Command[] = [];
    const s = await startServer({
      port: 0,
      webDist: null,
      stateFile: path.join(tmp, 'skill-reveal', 'state.json'),
      spawner: (cmd, args, opts) => {
        calls.push(opts ? { cmd, args, opts } : { cmd, args });
      },
    });
    const homedir = vi.spyOn(os, 'homedir').mockReturnValue(tmp);
    try {
      const url = `http://127.0.0.1:${s.port}/api/skills/reveal`;
      const post = (body: unknown, extraHeaders: Record<string, string> = {}) =>
        fetch(url, { method: 'POST', headers: { ...auth, 'content-type': 'application/json', ...extraHeaders }, body: JSON.stringify(body) });

      const ok = await post({ name: 'reveal-skill' });
      expect(ok.status).toBe(200);
      expect(await ok.json()).toEqual({ ok: true });
      expect(calls).toEqual([revealFileCommand(skillFile)]);

      calls.length = 0;
      expect((await post({ name: 'reveal-local', cwd })).status).toBe(400);
      expect(calls).toEqual([]);
      await registerSkillWorkspace(`http://127.0.0.1:${s.port}`, cwd);
      const project = await post({ name: 'reveal-local', cwd });
      expect(project.status).toBe(200);
      expect(await project.json()).toEqual({ ok: true });
      expect(calls).toEqual([revealFileCommand(path.join(local, 'SKILL.md'))]);
      calls.length = 0;
      expect((await post({ name: 'reveal-native', cwd })).status).toBe(404);
      expect((await post({ name: 'reveal-legacy', cwd })).status).toBe(404);
      expect(fs.readFileSync(path.join(native, 'SKILL.md'), 'utf8')).toBe('原生用户');
      expect(fs.readFileSync(path.join(legacy, 'SKILL.md'), 'utf8')).toBe('原生项目');
      expect((await post({ name: 'nope' })).status).toBe(404);
      expect((await post({ name: 'a b' })).status).toBe(400);
      expect((await post({})).status).toBe(400);
      expect((await post({ name: 'reveal-skill' }, { 'x-forwarded-for': '100.64.0.9' })).status).toBe(403);
      expect((await post({ name: 'reveal-skill' }, { 'tailscale-user-login': 'u@example.com' })).status).toBe(403);
      expect(calls).toEqual([]);
    } finally {
      homedir.mockRestore();
      await s.stop();
    }
  });
});

describe('POST /api/skills 与 /api/skills/remove 拒绝托管隐藏 skill', () => {
  it('被内置整合或云端不可用的 skill 返回 400', async () => {
    const post = (p: string, body: unknown) =>
      fetch(`${base}${p}`, { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify(body) });

    const r1 = await post('/api/skills', { name: 'anthropic-skills:xlsx', mode: 'on' });
    expect(r1.status).toBe(400);
    expect((await r1.json()).error).toContain('整合接管');

    const r2 = await post('/api/skills', { modes: { foo: 'off', 'anthropic-skills:computer-use': 'on' } });
    expect(r2.status).toBe(400);
    expect((await r2.json()).error).toContain('不可用');

    const r3 = await post('/api/skills/remove', { name: 'anthropic-skills:pdf' });
    expect(r3.status).toBe(400);
    expect((await r3.json()).error).toContain('整合接管');
  });
});

describe('GET/POST /api/evolve/settings、/api/evolve/growth 与内置 skill 页脚重渲染', () => {
  it('只有纳入成长且开关开启的 skill 有「上报」页脚；关闭 / 移出名单立即重渲染去掉，非法参数返回 400', async () => {
    const stateDir = path.join(tmp, 'evolve-settings-home');
    fs.mkdirSync(stateDir, { recursive: true });
    const stateFile = path.join(stateDir, 'state.json');
    const pluginSkillsDir = path.join(stateDir, 'claude-plugin', 'skills');
    const otherSkillDirs = ['browser', 'video', 'offices', 'toolkit', 'ship', '2fa', 'delegate-probe', 'evolve'];
    const readMd = (name: string) => fs.readFileSync(path.join(pluginSkillsDir, name, 'SKILL.md'), 'utf8');
    const helloW = `node "${path.join(stateDir, 'claude-plugin', 'bin', 'cosyee-hello.mjs').replace(/\\/g, '/')}"`;
    const post = (p: string, body: unknown) =>
      fetch(`http://127.0.0.1:${s.port}${p}`, { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const expectFooters = (hello: boolean) => {
      const md = readMd('hello');
      if (hello) {
        expect(md).toContain('## 上报\n\n下列情况发生时运行对应命令上报一次。');
        expect(md).toContain(`- 按读取流程查完 3 轮仍没找到相关记录：照常完成任务后运行 \`${helloW} miss --query`);
      } else {
        expect(md).not.toContain('## 上报');
      }
      for (const dirName of otherSkillDirs) {
        const other = readMd(dirName);
        expect(other, dirName).not.toContain('## 上报');
        expect(other, dirName).not.toContain('## 问题记录');
      }
    };

    const s = await startServer({ port: 0, webDist: null, stateFile });
    try {
      const url = `http://127.0.0.1:${s.port}/api/evolve/settings`;
      const getRes = await fetch(url, { headers: auth });
      expect(getRes.status).toBe(200);
      expect(await getRes.json()).toEqual({ enabled: true });

      // 非法参数返回 400
      expect((await post('/api/evolve/settings', { enabled: 'yes' })).status).toBe(400);

      // 关闭 → 触发重渲染，hello 也不含页脚
      const offRes = await post('/api/evolve/settings', { enabled: false });
      expect(offRes.status).toBe(200);
      expect(await offRes.json()).toEqual({ ok: true, enabled: false });
      expectFooters(false);

      // 重新开启 → 只有纳入的 hello 有页脚
      const onRes = await post('/api/evolve/settings', { enabled: true });
      expect(await onRes.json()).toEqual({ ok: true, enabled: true });
      expectFooters(true);

      // 纳入名单：默认出厂只有 hello
      const g = await fetch(`http://127.0.0.1:${s.port}/api/evolve/growth`, { headers: auth });
      expect(await g.json()).toEqual({ included: ['skill:cosyee:hello'] });
      expect((await post('/api/evolve/growth', { target: 'skill:cosyee:nope', included: true })).status).toBe(400);
      expect((await post('/api/evolve/growth', { target: 'skill:cosyee:hello', included: 'no' })).status).toBe(400);

      // 移出 hello → 写用户层名单并去掉页脚
      const ex = await post('/api/evolve/growth', { target: 'skill:cosyee:hello', included: false });
      expect(await ex.json()).toEqual({ ok: true, included: [] });
      expect(JSON.parse(fs.readFileSync(path.join(stateDir, 'evolve', 'growth', 'config.json'), 'utf8')).included).toEqual([]);
      expectFooters(false);

      // 纳入没有可渲染上报点的 browser：仍不加页脚
      const inc = await post('/api/evolve/growth', { target: 'skill:cosyee:browser', included: true });
      expect(await inc.json()).toEqual({ ok: true, included: ['skill:cosyee:browser'] });
      expectFooters(false);

      const back = await post('/api/evolve/growth', { target: 'skill:cosyee:hello', included: true });
      expect(await back.json()).toEqual({ ok: true, included: ['skill:cosyee:browser', 'skill:cosyee:hello'] });
      expectFooters(true);
    } finally {
      await s.stop();
    }
  });
});

describe('sendJsonMaybeGzip', () => {
  function fake(remoteAddress: string, acceptEncoding?: string) {
    const req = { headers: acceptEncoding ? { 'accept-encoding': acceptEncoding } : {}, socket: { remoteAddress } } as unknown as http.IncomingMessage;
    const out: { status?: number; headers?: Record<string, unknown>; body?: Buffer } = {};
    const res = {
      writeHead: (s: number, h: Record<string, unknown>) => ((out.status = s), (out.headers = h)),
      end: (b: string | Buffer) => (out.body = Buffer.from(b)),
    } as unknown as http.ServerResponse;
    return { req, res, out };
  }
  const big = { entries: Array.from({ length: 5000 }, (_, i) => ({ type: 'assistant', text: `第 ${i} 条消息` })) };

  it('远程客户端 + 大响应 → gzip，解压后与原 JSON 相同', async () => {
    const { req, res, out } = fake('100.64.0.2', 'gzip, deflate, br');
    await sendJsonMaybeGzip(req, res, 200, big);
    expect(out.headers?.['content-encoding']).toBe('gzip');
    expect(out.headers?.['content-length']).toBe(out.body!.length);
    expect(JSON.parse(zlib.gunzipSync(out.body!).toString('utf8'))).toEqual(big);
  });

  it('本机回环 / 不接受 gzip / 小响应 → 原样', async () => {
    for (const [addr, enc, body] of [
      ['127.0.0.1', 'gzip', big],
      ['::ffff:127.0.0.1', 'gzip', big],
      ['100.64.0.2', undefined, big],
      ['100.64.0.2', 'gzip', { ok: true }],
    ] as const) {
      const { req, res, out } = fake(addr, enc);
      await sendJsonMaybeGzip(req, res, 200, body);
      expect(out.headers?.['content-encoding']).toBeUndefined();
      expect(JSON.parse(out.body!.toString('utf8'))).toEqual(body);
    }
  });
});

describe('GET /api/tools/stats', () => {
  it('返回所有会话的工具累计调用次数', async () => {
    const dir = path.join(tmp, 'claude', 'projects', 'F--x');
    fs.mkdirSync(dir, { recursive: true });
    const line = JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'u1', name: 'Bash', input: {} }] } });
    fs.writeFileSync(path.join(dir, 'stats-test.jsonl'), `${line}\n`);
    const r = await fetch(`${base}/api/tools/stats`, { headers: auth });
    expect(r.status).toBe(200);
    const j = (await r.json()) as { counts: Record<string, number>; sessions: number };
    expect(j.counts.Bash).toBeGreaterThanOrEqual(1);
    expect(j.sessions).toBeGreaterThanOrEqual(1);
  });
});

describe('语音接口（未下载模型）', () => {
  const post = (p: string, body: BodyInit, type = 'application/json') =>
    fetch(`${base}${p}`, { method: 'POST', headers: { ...auth, 'content-type': type }, body });

  it('默认 Edge 朗读就绪，关闭 Edge 后状态是 missing 且合成 / 识别返回 409', async () => {
    const s0 = (await (await fetch(`${base}/api/speech/status`, { headers: auth })).json()) as {
      tts: { phase: string };
      stt: { phase: string };
      engine: string;
    };
    expect(s0.tts.phase).toBe('ready');
    expect(s0.engine).toBe('edge');
    expect(s0.stt.phase).toBe('missing');

    await post('/api/speech/settings', JSON.stringify({ edgeEnabled: false }));
    try {
      const s = (await (await fetch(`${base}/api/speech/status`, { headers: auth })).json()) as Record<string, { phase: string }>;
      expect(s.tts!.phase).toBe('missing');
      expect(s.stt!.phase).toBe('missing');
      expect((await post('/api/tts', JSON.stringify({ text: '你好。' }))).status).toBe(409);
      expect((await post('/api/stt?rate=16000', new Uint8Array(32000), 'application/octet-stream')).status).toBe(409);
    } finally {
      await post('/api/speech/settings', JSON.stringify({ edgeEnabled: true }));
    }
  });

  it('ttsAudioContentType 按魔数判定 WAV 或 MP3', () => {
    expect(ttsAudioContentType(Buffer.from('RIFF\x24\x00\x00\x00WAVE', 'binary'))).toBe('audio/wav');
    expect(ttsAudioContentType(Buffer.from([0x49, 0x44, 0x33, 0x03]))).toBe('audio/mpeg');
    expect(ttsAudioContentType(Buffer.from([0xff, 0xf3, 0x44, 0xc4]))).toBe('audio/mpeg');
    expect(ttsAudioContentType(Buffer.alloc(2))).toBe('audio/mpeg');
  });

  it('参数校验', async () => {
    expect((await post('/api/speech/prepare', JSON.stringify({ kind: 'x' }))).status).toBe(400);
    expect((await post('/api/tts', JSON.stringify({}))).status).toBe(400);
    expect((await post('/api/stt?rate=1', new Uint8Array(4), 'application/octet-stream')).status).toBe(400);
    expect((await fetch(`${base}/api/tts/0123456789abcdef/0`, { headers: auth })).status).toBe(404);
    expect((await post('/api/speech/usage/calibrate', JSON.stringify({ kind: 'bad', remaining: 100 }))).status).toBe(400);
    expect((await post('/api/speech/usage/calibrate', JSON.stringify({ kind: 'tts3', remaining: -1 }))).status).toBe(400);
  });

  it('用量查询与控制台剩余量校准（GET /api/speech/usage & POST /api/speech/usage/calibrate）', async () => {
    const r1 = await fetch(`${base}/api/speech/usage`, { headers: auth });
    expect(r1.status).toBe(200);
    const u1 = (await r1.json()) as {
      quotaStartDate: string;
      quotaExpireDate: string;
      items: Record<string, { used: number; freeQuota: number; remaining: number; stopped: boolean }>;
      days: unknown[];
    };
    expect(u1.quotaStartDate).toBe('2026-12-02');
    expect(u1.quotaExpireDate).toBe('2027-06-02');
    expect(u1.items.tts2!.used).toBe(1506);
    expect(u1.items.tts2!.remaining).toBe(18494);
    expect(u1.items.tts3!.used).toBe(0);
    expect(u1.days).toHaveLength(30);

    const r2 = await post('/api/speech/usage/calibrate', JSON.stringify({ kind: 'tts3', remaining: 15000 }));
    expect(r2.status).toBe(200);
    const u2 = (await r2.json()) as typeof u1;
    expect(u2.items.tts3!.remaining).toBe(15000);
    expect(u2.items.tts3!.used).toBe(5000);
  });
});

describe('parseRange / parseVideoTime', () => {
  it('解析 bytes=a-b、bytes=a-、bytes=-n 以及非法区间', () => {
    expect(parseRange(undefined, 100)).toBeNull();
    expect(parseRange('bytes=0-9', 100)).toEqual({ start: 0, end: 9 });
    expect(parseRange('bytes=10-200', 100)).toEqual({ start: 10, end: 99 });
    expect(parseRange('bytes=50-', 100)).toEqual({ start: 50, end: 99 });
    expect(parseRange('bytes=-20', 100)).toEqual({ start: 80, end: 99 });
    expect(parseRange('bytes=-200', 100)).toEqual({ start: 0, end: 99 });
    expect(parseRange('bytes=100-105', 100)).toBe('invalid');
    expect(parseRange('bytes=20-10', 100)).toBe('invalid');
    expect(parseRange('bytes=-0', 100)).toBe('invalid');
    expect(parseRange('bytes=-', 100)).toBe('invalid');
    expect(parseRange('items=0-1', 100)).toBe('invalid');
    expect(parseRange('bytes=0-1, 2-3', 100)).toBe('invalid');
    expect(parseRange('bytes=0-0', 0)).toBe('invalid');
  });

  it('parseVideoTime 支持秒数与 MM:SS / HH:MM:SS', () => {
    expect(parseVideoTime(12.5)).toBe(12.5);
    expect(parseVideoTime('45')).toBe(45);
    expect(parseVideoTime('01:20')).toBe(80);
    expect(parseVideoTime('01:02:03.5')).toBe(3723.5);
    expect(parseVideoTime(-1)).toBeNull();
    expect(parseVideoTime('bad')).toBeNull();
    expect(parseVideoTime('')).toBeNull();
  });
});

describe('Range 206 / 416 与视频上传预览', () => {
  it('/api/uploads/:dir/:name/raw 支持视频与 Range 206 / 416', async () => {
    const mp4Body = Buffer.concat([
      Buffer.from([0x00, 0x00, 0x00, 0x18, ...Buffer.from('ftypisom'), 0x00, 0x00, 0x02, 0x00]),
      Buffer.from('0123456789abcdef0123456789abcdef'),
    ]);
    const up = await fetch(`${base}/api/uploads?name=demo.mp4`, {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/octet-stream' },
      body: mp4Body,
    });
    expect(up.status).toBe(200);
    const { item } = (await up.json()) as { item: { path: string; previewToken: string } };
    const dir = path.basename(path.dirname(item.path));
    const name = path.basename(item.path);

    const info = await (await fetch(`${base}/api/uploads/${dir}/${name}/info`, { headers: auth })).json() as { isVideo?: boolean };
    expect(info.isVideo).toBe(true);

    // 无 Range 返回 200 + accept-ranges: bytes
    const full = await fetch(`${base}/api/uploads/${dir}/${name}/raw`, { headers: auth });
    expect(full.status).toBe(200);
    expect(full.headers.get('accept-ranges')).toBe('bytes');
    expect(full.headers.get('content-type')).toBe('video/mp4');
    expect(Buffer.from(await full.arrayBuffer()).equals(mp4Body)).toBe(true);

    // 有 Range 返回 206 + content-range
    const part = await fetch(`${base}/api/uploads/${dir}/${name}/raw`, { headers: { ...auth, Range: 'bytes=16-25' } });
    expect(part.status).toBe(206);
    expect(part.headers.get('content-range')).toBe(`bytes 16-25/${mp4Body.length}`);
    expect(part.headers.get('accept-ranges')).toBe('bytes');
    expect(Buffer.from(await part.arrayBuffer()).toString()).toBe('0123456789');

    // 非法 Range 返回 416
    const bad = await fetch(`${base}/api/uploads/${dir}/${name}/raw`, { headers: { ...auth, Range: 'bytes=9999-10000' } });
    expect(bad.status).toBe(416);
    expect(bad.headers.get('content-range')).toBe(`bytes */${mp4Body.length}`);
  });

  it('/api/files/raw 支持 Range 206 / 416 与 accept-ranges', async () => {
    const wsDir = path.join(tmp, 'range-ws');
    fs.mkdirSync(wsDir, { recursive: true });
    const mp4 = Buffer.concat([
      Buffer.from([0x00, 0x00, 0x00, 0x18, ...Buffer.from('ftypisom'), 0x00, 0x00, 0x02, 0x00]),
      Buffer.from('ABCDEFGHIJKLMNOPQRSTUVWXYZ'),
    ]);
    fs.writeFileSync(path.join(wsDir, 'v.mp4'), mp4);
    await fetch(`${base}/api/workspaces/current`, {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify({ path: wsDir }),
    });
    const qs = `session=range-s1&cwd=${encodeURIComponent(wsDir)}&path=v.mp4`;

    const full = await fetch(`${base}/api/files/raw?${qs}`, { headers: auth });
    expect(full.status).toBe(200);
    expect(full.headers.get('accept-ranges')).toBe('bytes');
    expect(full.headers.get('content-type')).toBe('video/mp4');

    const part = await fetch(`${base}/api/files/raw?${qs}`, { headers: { ...auth, Range: 'bytes=16-21' } });
    expect(part.status).toBe(206);
    expect(part.headers.get('content-range')).toBe(`bytes 16-21/${mp4.length}`);
    expect(Buffer.from(await part.arrayBuffer()).toString()).toBe('ABCDEF');

    const suffix = await fetch(`${base}/api/files/raw?${qs}`, { headers: { ...auth, Range: 'bytes=-4' } });
    expect(suffix.status).toBe(206);
    expect(Buffer.from(await suffix.arrayBuffer()).toString()).toBe('WXYZ');

    const oob = await fetch(`${base}/api/files/raw?${qs}`, { headers: { ...auth, Range: 'bytes=999-' } });
    expect(oob.status).toBe(416);
  });
});

describe('视频理解路由与 Agent 令牌范围', () => {
  it('服务端已接入 video：状态接口返回设置、平台与组件', async () => {
    const r1 = await fetch(`${base}/api/video/status`, { headers: auth });
    expect(r1.status).toBe(200);
    const body = await r1.text();
    expect(body).toContain('platforms');
    expect(body).toContain('bilibili');
  });

  it('agent 令牌可访问 /api/video/agent/* 与 /api/2fa/agent/*，拒绝其它路由；视频接口与 VideoFailure 映射正确', async () => {
    let settings: VideoSettings = { ...DEFAULT_VIDEO_SETTINGS };
    let cleared = 0;
    let lastFramesReq: unknown = null;
    const job1: VideoJobView = {
      id: 'j1',
      key: 'file:abc',
      source: '/tmp/a.mp4',
      platform: 'file',
      sessionId: 's1',
      stage: 'done',
      createdAt: 1,
      updatedAt: 2,
    };
    const fakeStatus: VideoStatus = {
      settings,
      platforms: [], sites: [],
      components: { ffmpeg: true, ytdlp: true },
      cacheBytes: 1234,
      jobs: [job1],
    };
    const fakeVideo: VideoApi = {
      inspect: (input, opts) => {
        if (input === 'blocked') throw new VideoFailure('SECURITY_BLOCK', '触发平台风控', '请在内置浏览器手动确认');
        return { ...job1, source: input, sessionId: opts.sessionId ?? null };
      },
      job: (id) => (id === 'j1' ? job1 : null),
      result: (id) => (id === 'j1' ? { key: 'file:abc', dir: '/tmp/cache', indexPath: '/tmp/cache/index.md', sheets: ['/tmp/cache/s1.jpg'] } : null),
      wait: async (id, _ms) => (id === 'j1' ? job1 : null),
      frames: async (req) => {
        lastFramesReq = req;
        if (req.key === 'missing') throw new VideoFailure('EMPTY_RESULT', '缓存不存在');
        return { dir: '/tmp/cache/zoom', frames: [{ path: '/tmp/cache/zoom/1.jpg', time: req.from }] };
      },
      status: async () => ({ ...fakeStatus, settings }),
      cancel: (id) => id === 'j1',
      clearCache: async () => { cleared++; },
      settings: () => settings,
      setSettings: (patch) => {
        settings = { ...settings, ...patch };
        return settings;
      },
    };

    const AUTH = 'main-secret-token';
    const AGENT = 'agent-secret-token';
    let port = 0;
    const handler = createHandler({
      port: () => port,
      version: '0.0.0',
      webDist: null,
      authToken: AUTH,
      agentToken: AGENT,
      video: fakeVideo,
      twoFa: { getSyncStatus: () => ({ configured: false, syncing: false }) } as unknown as HttpDeps['twoFa'],
    } as unknown as HttpDeps);
    const server = http.createServer((req, res) => void handler(req, res));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as { port: number }).port;
    const u = `http://127.0.0.1:${port}`;

    try {
      // Agent token 鉴权边界
      expect((await fetch(`${u}/api/video/agent/status`, { headers: { 'x-cosyee-agent-token': AGENT } })).status).toBe(200);
      expect((await fetch(`${u}/api/2fa/agent/status`, { headers: { 'x-cosyee-agent-token': AGENT } })).status).toBe(200);
      expect((await fetch(`${u}/api/video/agent/status`, { headers: { 'x-cosyee-agent-token': 'wrong' } })).status).toBe(403);
      expect((await fetch(`${u}/api/video/status`, { headers: { 'x-cosyee-agent-token': AGENT } })).status).toBe(403);
      expect((await fetch(`${u}/api/bootstrap`, { headers: { 'x-cosyee-agent-token': AGENT } })).status).toBe(403);

      // Agent: inspect 成功 + done 时带 result
      const ins = await fetch(`${u}/api/video/agent/inspect`, {
        method: 'POST',
        headers: { 'x-cosyee-agent-token': AGENT, 'content-type': 'application/json' },
        body: JSON.stringify({ input: '/tmp/a.mp4', mode: 'screen', transcript: false, sessionId: 's1' }),
      });
      expect(ins.status).toBe(200);
      expect(await ins.json()).toMatchObject({
        ok: true,
        data: { job: { id: 'j1', stage: 'done' }, result: { key: 'file:abc', indexPath: '/tmp/cache/index.md' } },
      });

      // Agent: VideoFailure → { ok: false, error: { code, message, hint } }
      const blk = await fetch(`${u}/api/video/agent/inspect`, {
        method: 'POST',
        headers: { 'x-cosyee-agent-token': AGENT, 'content-type': 'application/json' },
        body: JSON.stringify({ input: 'blocked' }),
      });
      expect(blk.status).toBe(403);
      expect(await blk.json()).toEqual({
        ok: false,
        error: { code: 'SECURITY_BLOCK', message: '触发平台风控', hint: '请在内置浏览器手动确认' },
      });

      // Agent: job + wait
      const jb = await fetch(`${u}/api/video/agent/job?id=j1&wait=500`, { headers: { 'x-cosyee-agent-token': AGENT } });
      expect(jb.status).toBe(200);
      expect(await jb.json()).toMatchObject({ ok: true, data: { job: { id: 'j1' }, result: { key: 'file:abc' } } });

      // Agent: frames 支持 HH:MM:SS 字符串
      const fr = await fetch(`${u}/api/video/agent/frames`, {
        method: 'POST',
        headers: { 'x-cosyee-agent-token': AGENT, 'content-type': 'application/json' },
        body: JSON.stringify({ key: 'file:abc', from: '00:01:20', to: '00:01:40', fps: 2, maxEdge: 1280 }),
      });
      expect(fr.status).toBe(200);
      expect(lastFramesReq).toEqual({ key: 'file:abc', from: 80, to: 100, fps: 2, maxEdge: 1280 });
      expect(await fr.json()).toMatchObject({ ok: true, data: { frames: [{ time: 80 }] } });

      // Agent: cancel
      const cn = await fetch(`${u}/api/video/agent/cancel`, {
        method: 'POST',
        headers: { 'x-cosyee-agent-token': AGENT, 'content-type': 'application/json' },
        body: JSON.stringify({ id: 'j1' }),
      });
      expect(cn.status).toBe(200);
      expect(await cn.json()).toEqual({ ok: true, data: { cancelled: true } });

      // UI 路由（普通会话鉴权）
      const uiAuth = { 'x-cosyee-token': AUTH };
      expect((await fetch(`${u}/api/video/status`, { headers: uiAuth })).status).toBe(200);
      const stRes = await fetch(`${u}/api/video/settings`, {
        method: 'POST',
        headers: { ...uiAuth, 'content-type': 'application/json' },
        body: JSON.stringify({ maxMinutes: 45 }),
      });
      expect(stRes.status).toBe(200);
      expect(await stRes.json()).toMatchObject({ maxMinutes: 45 });

      const uiCancel = await fetch(`${u}/api/video/cancel`, {
        method: 'POST',
        headers: { ...uiAuth, 'content-type': 'application/json' },
        body: JSON.stringify({ id: 'j1' }),
      });
      expect(uiCancel.status).toBe(200);
      expect(await uiCancel.json()).toEqual({ ok: true });

      const uiClear = await fetch(`${u}/api/video/cache/clear`, { method: 'POST', headers: uiAuth });
      expect(uiClear.status).toBe(200);
      expect(await uiClear.json()).toEqual({ ok: true });
      expect(cleared).toBe(1);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('浏览器 tabs 路由验证代理令牌并隔离面板移交权限', async () => {
    const auth = { 'x-cosyee-token': 'panel-test' };
    const agent = { 'x-cosyee-agent-token': 'agent-test' };
    const targetId = 'A'.repeat(32);
    const to = 'tabs-test-recipient';
    registerBrowserCaller({ caller: to, kind: 'delegate', label: '接收方', conversationId: 'tabs-conv' });
    const setOwner = vi.fn(async () => {});
    const closeTab = vi.fn(async () => {});
    const agentListTabs = vi.fn(async () => []);
    const handoff = vi.fn(async () => ({ targetId, from: 'main', to, changed: true, bound: false }));
    const agentViewTab = vi.fn(async () => ({ targetId, mode: 'text', content: 'page' }));
    let port = 0;
    const handler = createHandler({
      port: () => port, version: '0.0.0', webDist: null, authToken: auth['x-cosyee-token'], agentToken: agent['x-cosyee-agent-token'],
      browser: { session: () => ({ setOwner, closeTab, agentListTabs, handoff, agentViewTab }) },
    } as unknown as HttpDeps);
    const httpServer = http.createServer((req, res) => void handler(req, res));
    await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
    port = (httpServer.address() as { port: number }).port;
    const get = (p: string, headers?: Record<string, string>) => fetch(`http://127.0.0.1:${port}/api/browser/${p}`, { headers });
    const post = (p: string, headers: Record<string, string>, body: object) =>
      fetch(`http://127.0.0.1:${port}/api/browser/${p}`, {
        method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify(body),
      });
    try {
      expect((await get('agent/tabs')).status).toBe(403);
      expect((await get('agent/tabs', auth)).status).toBe(403);
      expect((await get('agent/tabs', { 'x-cosyee-agent-token': 'wrong' })).status).toBe(403);
      expect(await (await get('agent/tabs', agent)).json()).toEqual({ profile: 'default', caller: 'main', tabs: [] });
      expect(agentListTabs).toHaveBeenCalledWith('main');
      expect((await post('tab', { ...auth, ...agent }, { action: 'give', targetId, to })).status).toBe(403);
      const give = await (await post('agent/tabs/give', agent, { targetId, to: 'tabs-conv' })).json();
      expect(give).toMatchObject({ ok: true, targetId, to, bound: false, hint: expect.stringContaining(`cosyee-browser tab ${targetId}`) });
      expect(handoff).toHaveBeenLastCalledWith(targetId, to, 'main', { action: 'give', viaAgent: true });
      expect((await post('agent/tabs/take', agent, { targetId })).status).toBe(200);
      expect(handoff).toHaveBeenLastCalledWith(targetId, 'main', 'main', { action: 'take', viaAgent: true });
      expect((await post('tab', auth, { action: 'give', targetId, to })).status).toBe(200);
      expect(handoff).toHaveBeenLastCalledWith(targetId, to, 'main', { action: 'give' });
      expect((await post('tab', auth, { action: 'close', targetId })).status).toBe(200);
      expect(closeTab).toHaveBeenCalledWith(targetId);
      expect((await post('control', auth, { targetId, owner: 'user' })).status).toBe(200);
      expect(setOwner).toHaveBeenCalledWith('user', targetId);
      expect((await post('agent/tabs/view', agent, { targetId })).status).toBe(200);
      expect(agentViewTab).toHaveBeenCalledWith('main', targetId, 'text', undefined);
    } finally {
      unregisterBrowserCaller(to);
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    }
  });

  it('agent 令牌可访问 /api/browser/agent/sites 与 /api/browser/agent/sites/block，共享冷却且不泄露 cookie 值', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cz-http-sites-'));
    const now = 1_700_000_000_000;
    const gate = new PlatformGate({ file: path.join(tmpDir, 'gate.json'), now: () => now });
    const SECRET_COOKIE = 'super-secret-sessdata-value';
    const cookiesByProfile: Record<string, BrowserCookie[] | 'fail'> = {
      default: [
        { name: 'SESSDATA', value: SECRET_COOKIE, domain: '.bilibili.com', path: '/', expires: -1, httpOnly: true, secure: true },
        { name: 'web_session', value: 'guest', domain: '.xiaohongshu.com', path: '/', expires: -1, httpOnly: true, secure: true },
      ],
      deadbeef: [
        { name: 'id_token', value: 'xhs-logged-in', domain: '.xiaohongshu.com', path: '/', expires: -1, httpOnly: true, secure: true },
      ],
      broken: 'fail',
    };
    const fakeBrowser = {
      status: () => ({ installed: true, profiles: Object.keys(cookiesByProfile).map(id => ({ id, name: id })) }),
      session: (id = 'default') => {
        if (!(id in cookiesByProfile)) throw new HttpError(404, '没有这个浏览器身份');
        return {
          status: () => ({ running: true }),
          cookies: async () => {
            const c = cookiesByProfile[id];
            if (c === 'fail') throw new Error('cdp offline');
            return c;
          },
        };
      },
    } as unknown as BrowserManager;

    const AUTH = 'main-secret-token';
    const AGENT = 'agent-secret-token';
    let port = 0;
    const handler = createHandler({
      port: () => port,
      version: '0.0.0',
      webDist: null,
      authToken: AUTH,
      agentToken: AGENT,
      browser: fakeBrowser,
      siteGate: gate,
      keepLogin: { listView: async (profile?: string) => {
        if (!profile || profile === 'broken') return [];
        return ['bilibili.com', 'xiaohongshu.com'].map(siteId => ({
          profile, siteId, attemptAt: now, status: (profile === 'default') === (siteId === 'bilibili.com') ? 'in' : 'out',
        }));
      } },
    } as unknown as HttpDeps);
    const server = http.createServer((req, res) => void handler(req, res));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as { port: number }).port;
    const u = `http://127.0.0.1:${port}`;

    try {
      // 鉴权边界：agentToken 不能访问非 agent 浏览器接口，错误 token 403
      expect((await fetch(`${u}/api/browser`, { headers: { 'x-cosyee-agent-token': AGENT } })).status).toBe(403);
      expect((await fetch(`${u}/api/browser/agent/sites`, { headers: { 'x-cosyee-agent-token': 'wrong' } })).status).toBe(403);

      // 默认身份：bilibili 已登录、xiaohongshu 未登录，且响应体绝不含 cookie 值
      const r1 = await fetch(`${u}/api/browser/agent/sites`, { headers: { 'x-cosyee-agent-token': AGENT } });
      expect(r1.status).toBe(200);
      const raw1 = await r1.text();
      expect(raw1).not.toContain(SECRET_COOKIE);
      const d1 = JSON.parse(raw1) as { profile: string; sites: Array<{ platform: string; name: string; home: string; loggedIn: boolean | null; cooldownUntil: number | null; cooldownReason?: string }> };
      expect(d1.profile).toBe('default');
      expect(d1.sites).toHaveLength(8);
      expect(d1.sites.find((s) => s.platform === 'wechat-mp')).toMatchObject({ category: 'community', login: 'none', loggedIn: null });
      expect(d1.sites.find((s) => s.platform === 'bilibili')).toMatchObject({ category: 'video', source: 'keepLogin', checkedAt: now });
      expect(d1.sites.find((s) => s.platform === 'bilibili')).toMatchObject({ name: 'B站', loggedIn: true, cooldownUntil: null });
      expect(d1.sites.find((s) => s.platform === 'xiaohongshu')).toMatchObject({ name: '小红书', loggedIn: false, cooldownUntil: null });

      const resolve = (query: string) => fetch(`${u}/api/browser/agent/profiles/resolve?${query}`, { headers: { 'x-cosyee-agent-token': AGENT } });
      expect((await resolve('url=file:///tmp')).status).toBe(400);
      const result = await (await resolve('url=https://www.bilibili.com&format=json')).json();
      expect(result).toMatchObject({ host: 'www.bilibili.com', recommended: null, candidates: [] });
      expect(JSON.stringify(result)).not.toContain(SECRET_COOKIE);
      const text = await (await resolve('url=https://www.bilibili.com&account=missing&format=text')).text();
      expect(text).toContain('无候选身份');
      expect(text).toContain('隐私库已锁定或未启用');

      // POST /api/browser/agent/sites/block：非法平台 400
      const bad = await fetch(`${u}/api/browser/agent/sites/block`, {
        method: 'POST',
        headers: { 'x-cosyee-agent-token': AGENT, 'content-type': 'application/json' },
        body: JSON.stringify({ platform: 'generic', reason: '测试' }),
      });
      expect(bad.status).toBe(400);
      // 新站点合法，未知站点非法
      const okNew = await fetch(`${u}/api/browser/agent/sites/block`, {
        method: 'POST',
        headers: { 'x-cosyee-agent-token': AGENT, 'content-type': 'application/json' },
        body: JSON.stringify({ platform: 'linuxdo', reason: '测试' }),
      });
      expect(okNew.status).toBe(200);

      // POST /api/browser/agent/sites/block：标记小红书风控冷却
      const blk = await fetch(`${u}/api/browser/agent/sites/block`, {
        method: 'POST',
        headers: { 'x-cosyee-agent-token': AGENT, 'content-type': 'application/json' },
        body: JSON.stringify({ platform: 'xiaohongshu', reason: '出现滑块验证码' }),
      });
      expect(blk.status).toBe(200);
      expect(await blk.json()).toEqual({
        ok: true,
        platform: 'xiaohongshu',
        cooldownUntil: now + 60 * 60 * 1000,
        cooldownReason: '出现滑块验证码',
      });

      // 切换身份 deadbeef：小红书已登录，且共享同一份风控冷却
      const r2 = await fetch(`${u}/api/browser/agent/sites?profile=deadbeef`, { headers: { 'x-cosyee-agent-token': AGENT } });
      expect(r2.status).toBe(200);
      const d2 = (await r2.json()) as typeof d1;
      expect(d2.profile).toBe('deadbeef');
      expect(d2.sites.find((s) => s.platform === 'xiaohongshu')).toMatchObject({
        loggedIn: true,
        cooldownUntil: now + 60 * 60 * 1000,
        cooldownReason: '出现滑块验证码',
      });
      expect(d2.sites.find((s) => s.platform === 'bilibili')?.loggedIn).toBe(false);

      // 没有登记的账号时不能靠 Cookie 推断，冷却仍正常返回
      const r3 = await fetch(`${u}/api/browser/agent/sites?profile=broken`, { headers: { 'x-cosyee-agent-token': AGENT } });
      expect(r3.status).toBe(200);
      const d3 = (await r3.json()) as typeof d1;
      expect(d3.sites.every((s) => s.loggedIn === null)).toBe(true);
      expect(d3.sites.find((s) => s.platform === 'xiaohongshu')?.cooldownUntil).toBe(now + 60 * 60 * 1000);

      // 不存在的身份返回 404
      expect((await fetch(`${u}/api/browser/agent/sites?profile=nope`, { headers: { 'x-cosyee-agent-token': AGENT } })).status).toBe(404);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('未注入 browser 或 siteGate 时 /api/browser/agent/sites* 返回 404 / 503', async () => {
    const AGENT = 'agent-secret-token';
    const fakeBrowser = {
      session: () => ({ cookies: async () => [] }),
    } as unknown as BrowserManager;

    let p1 = 0;
    const hNoBrowser = createHandler({ port: () => p1, version: '0.0.0', webDist: null, agentToken: AGENT } as unknown as HttpDeps);
    const s1 = http.createServer((req, res) => void hNoBrowser(req, res));
    await new Promise<void>((resolve) => s1.listen(0, '127.0.0.1', resolve));
    p1 = (s1.address() as { port: number }).port;

    let p2 = 0;
    const hNoGate = createHandler({ port: () => p2, version: '0.0.0', webDist: null, agentToken: AGENT, browser: fakeBrowser } as unknown as HttpDeps);
    const s2 = http.createServer((req, res) => void hNoGate(req, res));
    await new Promise<void>((resolve) => s2.listen(0, '127.0.0.1', resolve));
    p2 = (s2.address() as { port: number }).port;

    try {
      expect((await fetch(`http://127.0.0.1:${p1}/api/browser/agent/sites`, { headers: { 'x-cosyee-agent-token': AGENT } })).status).toBe(404);
      expect((await fetch(`http://127.0.0.1:${p2}/api/browser/agent/sites`, { headers: { 'x-cosyee-agent-token': AGENT } })).status).toBe(200);
      expect((await fetch(`http://127.0.0.1:${p2}/api/browser/agent/sites/block`, {
        method: 'POST',
        headers: { 'x-cosyee-agent-token': AGENT, 'content-type': 'application/json' },
        body: JSON.stringify({ platform: 'bilibili', reason: '验证码' }),
      })).status).toBe(503);
    } finally {
      await new Promise<void>((resolve) => s1.close(() => resolve()));
      await new Promise<void>((resolve) => s2.close(() => resolve()));
    }
  });
});

describe('GET /api/sessions/:id/history 会话文件还没写出来', () => {
  it('进程在跑按空历史返回 200；没有进程仍 404', async () => {
    const LIVE = 'aaaaaaaa-0000-4000-8000-000000000001';
    const GONE = 'aaaaaaaa-0000-4000-8000-000000000002';
    let port = 0;
    const handler = createHandler({
      port: () => port,
      version: '0.0.0',
      webDist: null,
      authToken: 'main-token',
      sessions: Object.assign(testSessions({} as never, { hasLiveRunner: id => id === LIVE }), {
        historyVersioned: async () => { throw new HttpError(404, '会话不存在'); },
      }),
    } as unknown as HttpDeps);
    const server = http.createServer((req, res) => void handler(req, res));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as { port: number }).port;
    const u = `http://127.0.0.1:${port}`;
    const cwd = encodeURIComponent(os.tmpdir());
    const headers = { 'x-cosyee-token': 'main-token' };
    try {
      const live = await fetch(`${u}/api/sessions/${LIVE}/history?cwd=${cwd}&turns=20`, { headers });
      expect(live.status).toBe(200);
      expect(await live.json()).toEqual({ entries: [] });
      expect((await fetch(`${u}/api/sessions/${GONE}/history?cwd=${cwd}&turns=20`, { headers })).status).toBe(404);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

it('备忘录卡片回复要求同源界面解锁并核对会话', async () => {
  const vaultCards = new VaultCardStore(tmp);
  const item = {
    id: 'item', title: '登录', tags: [], types: ['login'], note: '', params: {},
    ui: { source: 'manual', pendingSecrets: ['login.password'] },
  };
  const vault = {
    listTypes: () => BUILTIN_TYPES, getItem: () => item, listItems: () => [item], putItem: vi.fn(() => item),
    unlockStatus: (token: string) => ({ masterSet: true, unlocked: token === 'open' }),
  };
  const tools = vaultTools({ vault, cards: vaultCards, immediate: false, sessionId: 'chat', currentTurnUserId: () => 'turn' });
  const request = tools.find(t => t.def.name === 'vault_request_secret')!;
  const pending = request.call({ id: item.id, keys: ['login.password'] }, { toolUseId: undefined });
  const card = vaultCards.list('chat')[0]!;
  let port = 0;
  const handler = createHandler({
    port: () => port, agentToken: 'agent',
    vault, manager: { vaultCards },
  } as unknown as HttpDeps);
  const server = http.createServer(handler);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as { port: number }).port;
  const values = { 'login.password': 'form-only' };
  const post = (headers: Record<string, string>, sessionId = 'chat') =>
    fetch('http://127.0.0.1:' + port + '/api/vault/secret-requests/' + card.id + '/reply?sessionId=' + sessionId, {
      method: 'POST', headers: { 'sec-fetch-site': 'same-origin', ...headers }, body: JSON.stringify({ values }),
    });
  try {
    const locked = await post({});
    expect(locked.status).toBe(403);
    expect(await locked.json()).toMatchObject({ code: 'vault_locked' });
    const unlocked = { 'x-cosyee-vault-unlock': 'open' };
    expect((await post({ ...unlocked, 'x-cosyee-agent-token': 'agent' })).status).toBe(403);
    expect((await post(unlocked, 'other')).status).toBe(404);
    expect(vault.putItem).not.toHaveBeenCalled();
    expect(await (await post(unlocked)).json()).toEqual({ ok: true });
    expect(vault.putItem).toHaveBeenCalledWith(item.id, {}, { secrets: values });
    expect(JSON.stringify(await pending)).not.toContain('form-only');
    expect(vaultCards.list('chat')[0]?.state).toBe('done');
  } finally {
    abortSessionSecretWaiters('chat');
    vaultCards.flush();
    server.close();
  }
});
