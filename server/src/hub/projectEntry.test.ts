import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { PassThrough } from 'node:stream';
import { tmpdir } from 'node:os';
import { createHandler, type HttpDeps } from '../http.js';
import { createLocalHubSession } from './localSession.js';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { createEngineRunnerFactory } from '../engine/host/oneshotRunner.js';
import { createKit } from '../engine/host/oneshotTestKit.js';
import { frontTextSystemPrompt, type FrontTextBinding, type FrontTextDeps } from './frontText.js';
import { openProjectHub } from './projectHost.js';

it('桌面项目真实装配：手动复核后仅创建一次，首信到分析员，冷开不重发待决定任务', async () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'hub-project-entry-')));
  const workspace = join(base, 'repo'), home = join(base, 'private');
  let hub: ReturnType<typeof openProjectHub>;
  try {
    mkdirSync(workspace); mkdirSync(home);
    const git = (...args: string[]) => execFileSync('git', args, { cwd: workspace, env: { PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null' } });
    git('init', '-q', '--template='); writeFileSync(join(workspace, 'sample'), 'base'); git('add', 'sample');
    git('-c', 'user.name=test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'base');
    const kit = createKit([{ type: 'codex', accounts: [{ id: 'target' }] }]);
    const binding: FrontTextBinding = { backend: 'codex', group: 'codex', model: 'small', accountId: 'target', generation: 2,
      machine: 'local', placement: 'host', tools: false };
    const deps: FrontTextDeps = { binding, authorize: () => binding, signal: new AbortController().signal, timeoutMs: 5000,
      systemPrompt: frontTextSystemPrompt, onUsage: vi.fn(), textFactory: pin => createEngineRunnerFactory({ registry: kit.registry,
        cwd: base, frontOnly: true, candidates: () => [pin], executionGeneration: () => 2 }) };
    let selected = deps;
    const open = () => openProjectHub(home, { list: () => ({ current: workspace, list: [{ path: workspace, name: 'project' }] }) }, workspace, () => selected);
    for (const reply of [{ kind: 'new' }, { name: 'hub_ask', args: { decision: { kind: 'behavior', question: '选择标题位置', options: [
      { id: 'top', label: '顶栏', effect: '始终可见' }, { id: 'side', label: '侧栏', effect: '收起时隐藏' }] } } }]) {
      kit.plan('codex', 'target', ctx => { ctx.assistant(JSON.stringify(reply)); ctx.ok(); });
    }
    const handler = createHandler({ host: '127.0.0.1', port: () => 12345, authToken: '', agentToken: 'agent',
      hubLocalSession: createLocalHubSession(), hubProject: (init: boolean) => init ? (hub ??= open()) : hub,
    } as unknown as HttpDeps);
    let cookie = '', scope = '';
    async function http(path: string, body?: object) {
      const req = Object.assign(new PassThrough(), { method: body ? 'POST' : 'GET', url: '/api/hub' + path,
        socket: { remoteAddress: '127.0.0.1' }, headers: { host: '127.0.0.1:12345', 'sec-fetch-site': 'same-origin',
          ...(body && { origin: 'http://127.0.0.1:12345', cookie, 'x-cosyee-hub-scope': scope }) } });
      let status = 0;
      const res = { req, setHeader(name: string, value: string) { if (name === 'Set-Cookie') cookie = value.split(';')[0]; },
        writeHead(code: number) { status = code; }, end(raw: string) {
          const result = JSON.parse(raw);
          if (!body) scope = result.scope;
          else expect(result.scope).toBe(scope);
        } };
      req.end(JSON.stringify(body));
      await handler(req as unknown as IncomingMessage, res as unknown as ServerResponse);
      expect(status).toBe(200);
    }
    await http('');
    expect(cookie && scope).toBeTruthy();
    expect(hub).toBeDefined();
    const read = () => hub!.handle('GET', '/api/hub', {}).body as { flow: { kind: string; key: string; workspaceIds: string[] }[]; items: unknown[] };
    const route = () => read().flow.find(e => e.kind === 'route');
    const action = (clientId: string, args: object) => http('/action', { clientId, action: { type: 'route', ...args } });
    await http('/send', { clientId: 'request', text: '增加标题', target: { kind: 'auto' } });
    await vi.waitFor(() => expect(route()?.workspaceIds).toHaveLength(1));
    const { key, workspaceIds } = route()!;
    await action('pick', { key, op: 'pick', target: { kind: 'new', workspaceId: workspaceIds[0] } });
    expect(read().items).toHaveLength(0);
    const review = { key: route()!.key, op: 'confirm' };
    await action('confirm', review);
    await action('confirm', review);
    await vi.waitFor(() => expect(JSON.stringify(read().flow)).toContain('选择标题位置'), { timeout: 6000 });
    expect(read().items).toHaveLength(1);
    expect(kit.starts).toHaveLength(2);
    for (const start of kit.starts) expect(start.spec.resources).toMatchObject({ tools: { only: [] }, skills: [], mcp: [], cosyeeTools: [] });
    await hub!.close(); hub = open(); await hub!.recover();
    expect(JSON.stringify(read().flow)).toContain('选择标题位置');
    expect(kit.starts).toHaveLength(2);
    for (const reply of [{ name: 'hub_baseline', args: { baseline: { goal: '增加标题', criteria: ['顶栏可见'], scope: ['顶栏'],
      simpleFix: false, singleModule: true, unchangedContract: true, rationale: '新增功能需要设计' } } },
      { name: 'hub_ask', args: { decision: { kind: 'behavior', question: '窄屏如何展示标题', options: [
        { id: 'wrap', label: '换行', effect: '占两行' }, { id: 'clip', label: '截断', effect: '仅保留一行' }] } } }]) {
      kit.plan('codex', 'target', ctx => { ctx.assistant(JSON.stringify(reply)); ctx.ok(); });
    }
    const decision = read().flow.find(e => e.kind === 'decide')!;
    expect(hub!.handle('POST', '/api/hub/action', { clientId: 'answer', action: { type: 'decide', key: decision.key, optionId: 'top' } }).status).toBe(200);
    await vi.waitFor(() => expect(read().flow.some(e => e.kind === 'intent')).toBe(true), { timeout: 5000 });
    expect(kit.starts).toHaveLength(3);
    const intent = read().flow.find(e => e.kind === 'intent')!;
    expect(hub!.handle('POST', '/api/hub/action', { clientId: 'intent', action: { type: 'intent', key: intent.key, op: 'confirm' } }).status).toBe(200);
    await vi.waitFor(() => expect(JSON.stringify(read().flow)).toContain('窄屏如何展示标题'), { timeout: 5000 });
    expect(kit.starts).toHaveLength(4);
    for (const start of kit.starts.slice(2)) expect(start.spec.resources).toMatchObject({ tools: { only: [] }, skills: [], mcp: [], cosyeeTools: [] });
    const changed = { ...binding, accountId: 'other' };
    selected = { ...deps, binding: changed, authorize: () => changed };
    expect(hub!.handle('POST', '/api/hub/send', { clientId: 'switched', text: '追问', target: { kind: 'auto' } }).status).toBe(503);
    expect(kit.starts).toHaveLength(4);
    expect(git('status', '--porcelain').toString()).toBe('');
  } finally { await hub?.close(); rmSync(base, { recursive: true, force: true }); }
}, 20000);
