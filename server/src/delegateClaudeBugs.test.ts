import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { DEFAULT_SUBAGENTS, type SubagentConfig } from '@cosyee/shared';
import { accountUseCount } from './accounts/account-purge.js';
import { findClaude } from './claude/bin.js';
import { spawnSpec } from './cli/process.js';
import { Manager } from './claude/manager.js';
import type { V2MainEngine } from './engine/host/mainEngine.js';
import { BackendError, type BackendResult, type BackendRunOptions, type DelegateBackend } from './delegate/backend.js';
import { ClaudeStreamTranslator } from './engine/host/claudeDelegateProtocol.js';
import { DelegateJobs } from './delegate/jobs.js';
import { DELEGATE_TOOL_NAME, DELEGATE_TOOL_NAMES, NATIVE_SUBAGENT_TOOLS } from './delegate/mcp.js';
import type { DelegateIdRecord, PersistedJobs } from './delegate/record.js';
import { startServer } from './server.js';
import { testDual, testSessionStore } from './engine/testing/testDual.js';


const noGit = async () => {
  throw new Error('no git');
};

describe('Bug 复现：Windows .cmd 转义 / Claude 委派 / DelegateJobs / 主会话', () => {
  let tmp: string;
  const dots = () => ({
    stateDir: tmp, takeInflight: () => [], getInflight: () => null,
    markInflight: vi.fn(), clearInflight: vi.fn(), setBackground: vi.fn(), setRunning: vi.fn(),
  }) as never;
  let fakeBin: string;

  beforeAll(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-bug- 空格 中文-'));
    const js = path.join(tmp, 'fake-claude.cjs');
    fs.writeFileSync(
      js,
      String.raw`
const args = process.argv.slice(2);
let prompt = '';
process.stdin.on('data', (d) => { prompt += d.toString('utf8'); });
process.stdin.on('end', () => {
  if (prompt === 'ECHO_ARGS') {
    process.stdout.write(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'sid-args', model: 'claude-sonnet-5-5' }) + '\n');
    process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, stop_reason: 'end_turn', session_id: 'sid-args', result: JSON.stringify({ args, prompt, configDir: process.env.CLAUDE_CONFIG_DIR ?? null }) }) + '\n');
    return;
  }
  if (prompt === 'RESULT_THEN_HANG') {
    process.stdout.write(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'sid-rhang', model: 'claude-sonnet-5-5' }) + '\n');
    process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, stop_reason: 'end_turn', session_id: 'sid-rhang', result: 'done-before-hang' }) + '\n');
    setInterval(() => {}, 1000);
    return;
  }
  if (prompt === 'STDOUT_END_THEN_HANG') {
    process.stdout.write(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'sid-ehang', model: 'claude-sonnet-5-5' }) + '\n');
    process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, stop_reason: 'end_turn', session_id: 'sid-ehang', result: 'done-eof' }) + '\n');
    process.stdout.end();
    setInterval(() => {}, 1000);
    return;
  }
  process.stdout.write(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'sid-ok', model: 'claude-sonnet-5-5' }) + '\n');
  process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, stop_reason: 'end_turn', session_id: 'sid-ok', result: 'ok:' + prompt }) + '\n');
});
`,
    );
    if (process.platform === 'win32') {
      fakeBin = path.join(tmp, 'fake-claude.cmd');
      // 模拟 npm 生成的 .cmd shim（用 %~dp0 避开 UTF-8/GBK 代码页对硬编码中文路径的影响）
      fs.writeFileSync(fakeBin, `@"${process.execPath}" "%~dp0fake-claude.cjs" %*\r\n`);
    } else {
      fakeBin = path.join(tmp, 'fake-claude.sh');
      fs.writeFileSync(fakeBin, `#!/bin/sh\nexec "${process.execPath}" "${js}" "$@"\n`, { mode: 0o755 });
    }
  });

  afterAll(async () => {
    for (let i = 0; i < 10; i++) {
      try {
        fs.rmSync(tmp, { recursive: true, force: true });
        return;
      } catch {
        await new Promise((r) => setTimeout(r, 100));
      }
    }
  });

  it('Bug 1: Windows .cmd 下 systemPrompt 含引号、&、|、>、%VAR%、^、末尾反斜杠时应原样传递且不命令注入', () => {
    const dangerousPrompt = 'Use "a & echo INJECTED" and "a | b" and "a > b" with %TEMP% ^caret \\';
    const spec = spawnSpec(fakeBin, ['--append-system-prompt', dangerousPrompt]);
    const out = spawnSync(spec.command, spec.args, {
      cwd: tmp,
      input: 'ECHO_ARGS',
      encoding: 'utf8',
      windowsHide: true,
      windowsVerbatimArguments: spec.verbatim,
    });
    expect(out.status).toBe(0);
    const lines = out.stdout.trim().split('\n').map((l) => JSON.parse(l) as { type: string; result?: string });
    const resLine = lines.find((l) => l.type === 'result');
    const parsed = JSON.parse(resLine!.result!) as { args: string[] };
    const idx = parsed.args.indexOf('--append-system-prompt');
    expect(idx).toBeGreaterThanOrEqual(0);
    // 危险字符原样保留且不触发命令注入
    expect(parsed.args[idx + 1]).toBe(dangerousPrompt);
  });

  it('Bug 1b: findClaude 在 Windows PATH 条目带双引号时仍能找到 claude', () => {
    if (process.platform !== 'win32') return;
    const binDir = path.join(tmp, 'quoted path bin');
    fs.mkdirSync(binDir, { recursive: true });
    const target = path.join(binDir, 'claude.cmd');
    fs.writeFileSync(target, '@echo off\r\n');
    const found = findClaude({ PATH: `"${binDir}"` });
    expect(found).toBe(target);
  });

  it('Bug 4: stream_event 缺少顶层 api_message_id 时，应从 message_start.message.id 去重不重复输出', () => {
    const tr = new ClaudeStreamTranslator();
    tr.push({ type: 'stream_event', event: { type: 'message_start', message: { id: 'm-no-top', model: 'claude-sonnet-5-5' } } });
    const d1 = tr.push({
      type: 'stream_event',
      event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'hello' } },
    });
    expect(d1.updates).toHaveLength(1);
    const a1 = tr.push({
      type: 'assistant',
      message: { id: 'm-no-top', content: [{ type: 'text', text: 'hello' }] },
    });
    expect(a1.updates).toEqual([]);
    expect(tr.finalText).toBe('hello');
  });

  it('Bug 5: 首轮在后端 A 未拿到 sessionId 就失败，切到后端 B 用 AgentAppend 重试后应更新记录的 backend 为 B', async () => {
    const savedIds = new Map<string, DelegateIdRecord>();
    const claudeRuns: BackendRunOptions[] = [];
    const agyRuns: BackendRunOptions[] = [];
    const claudeB: DelegateBackend = {
      id: 'claude',
      label: 'Claude',
      available: () => true,
      models: async () => ({ models: [], current: null, at: 0 }),
      run: async (o) => {
        claudeRuns.push(o);
        throw new Error('claude 首次启动失败');
      },
    };
    const agyB: DelegateBackend = {
      id: 'agy',
      label: 'Antigravity',
      available: () => true,
      models: async () => ({ models: [], current: null, at: 0 }),
      run: async (o): Promise<BackendResult> => {
        agyRuns.push(o);
        const sid = o.sessionId ?? 'agy-sess-1';
        o.onSession?.(sid, 'default');
        return { stopReason: 'end_turn', response: 'from-agy', sessionId: sid, accountId: 'default', toolCalls: 0 };
      },
    };
    const backendFor = (id: string) => (id === 'claude' ? claudeB : id === 'agy' ? agyB : null);
    const jobs = new DelegateJobs({
      git: noGit,
      ids: {
        saveId: async (id, rec) => { savedIds.set(id, { ...rec }); },
        readId: async (id) => savedIds.get(id) ?? null,
      },
    });
    const baseScope = { configDir: '', cwd: tmp, disabled: [] };

    // 1. claude 首次启动失败，未拿到 sessionId
    const r1 = await jobs.callTool(
      'AgentStart',
      { type: 'general-purpose', description: 'd', prompt: 'p1' },
      { cwd: tmp, backend: claudeB, backendFor, agents: baseScope },
      't1',
      new AbortController().signal,
    );
    expect(r1.isError).toBeUndefined();
    const cid = JSON.parse(r1.content[0].text).session_id;
    await vi.waitFor(() => expect(jobs.list()[0]?.state).toBe('error'));

    // 2. 切到 agy 后用 AgentAppend 重试，成功创建 agy 会话
    await jobs.callTool(
      'AgentAppend',
      { session_id: cid, message: 'p2' },
      { cwd: tmp, backend: agyB, backendFor, agents: baseScope },
      't2',
      new AbortController().signal,
    );
    for (let i = 0; i < 50 && jobs.list()[0]!.state === 'running'; i++) await new Promise((r) => setTimeout(r, 10));
    expect(agyRuns).toHaveLength(1);
    expect(savedIds.get(cid)?.backend).toBe('agy');
    expect(savedIds.get(cid)?.sessionId).toBe('agy-sess-1');

    // 3. 再次续接时（即使当前切回 claude），应按记录找回 agy 而不是把 agy-sess-1 传给 claude
    await jobs.callTool(
      'AgentAppend',
      { session_id: cid, message: 'p3' },
      { cwd: tmp, backend: claudeB, backendFor, agents: baseScope },
      't3',
      new AbortController().signal,
    );
    for (let i = 0; i < 50 && jobs.list()[0]!.state === 'running'; i++) await new Promise((r) => setTimeout(r, 10));
    expect(agyRuns).toHaveLength(2);
    expect(agyRuns[1]!.sessionId).toBe('agy-sess-1');
    expect(claudeRuns).toHaveLength(1);
  });

  it('Bug 7: Manager 运行中切换子代理类型（apply_flag_settings 全量替换）始终停用原生子代理工具，保留用户停用项', async () => {
    let subCfg: SubagentConfig = structuredClone(DEFAULT_SUBAGENTS);
    let userDisabled: string[] = ['SendMessage', 'NotebookEdit'];
    const okBackend = (id: string): DelegateBackend => ({
      id,
      label: id,
      available: () => true,
      models: async () => ({ models: [], current: null, at: 0 }),
      run: async () => ({ stopReason: 'end_turn', response: '', sessionId: 's', toolCalls: 0 }),
    });
    const m = new Manager({ sessionStore: testSessionStore(),
      dual: testDual(),
      dots: dots(),
      sessions: {} as never,
      delegateBackends: { claude: okBackend('claude'), agy: okBackend('agy') },
      subagents: {
        get: () => subCfg,
        set: (c) => { subCfg = structuredClone(c); },
      },
      tools: {
        get: () => userDisabled,
        set: (list) => { userDisabled = [...list]; },
      },
    });

    const pushedDenies: string[][] = [];
    const r = (m as any).createRunner('11111111-1111-4111-8111-111111111111', tmp, false, { model: 'sonnet', effort: 'medium' }, false) as V2MainEngine;
    (r as any).mcp = {};
    Object.defineProperty(r, 'alive', { get: () => true });
    r.liveApply = async (deny, profileId) => {
      pushedDenies.push(deny);
      r.profileId = profileId;
    };
    (m as any).runners.set(r.sessionId, r);

    const delegateCfg = (backend: 'claude' | 'agy'): SubagentConfig => ({
      ...structuredClone(DEFAULT_SUBAGENTS),
      delegate: { default: { backend, group: backend, model: null, effort: null } },
    });

    // 1. 切到 claude：liveApply 收到用户停用项（原生子代理工具由 V2MainEngine / appResources.nativeSubagentTools 统一合并）
    await m.applyToolProfile({ subagents: delegateCfg('claude') }, 'live');
    expect(pushedDenies.at(-1)).toEqual(['SendMessage', 'NotebookEdit']);
    expect(pushedDenies.at(-1)).not.toContain('TaskStop');
    expect(pushedDenies.at(-1)).not.toContain('Monitor');

    // 2. 切到 agy：同样保留用户停用项
    await m.applyToolProfile({ subagents: delegateCfg('agy') }, 'live');
    expect(pushedDenies.at(-1)).toEqual(['SendMessage', 'NotebookEdit']);

    // 3. 切回 claude：仍然只有固定委派一侧，用户停用项保留
    await m.applyToolProfile({ subagents: delegateCfg('claude') }, 'live');
    expect(pushedDenies.at(-1)).toEqual(['SendMessage', 'NotebookEdit']);

    // 旧快照显式停用 delegate 时：deny 保留 delegate（不回退原生）
    const profile = (m as any).profileOf(r.sessionId);
    const deniedOld = (m as any).denyForSession(r.sessionId, {
      ...profile,
      disabledTools: [...profile.disabledTools, DELEGATE_TOOL_NAME],
    });
    expect(deniedOld).toContain(DELEGATE_TOOL_NAME);
    expect(deniedOld).not.toContain('Agent(Explore)');
    expect(deniedOld).toEqual(expect.arrayContaining(['SendMessage', 'NotebookEdit']));

    // 4. 确认 NATIVE_SUBAGENT_TOOLS 导出值
    expect(NATIVE_SUBAGENT_TOOLS).toEqual(['Agent', 'Task', 'SendMessage', 'ListAgents', 'ListPeers', 'TeamCreate', 'TeamDelete']);
  });

  it('Bug 9: fetchContext 固定委派，不再上报 nativeAgents 字段（与是否注册 MCP 无关）', async () => {
    let subCfg: SubagentConfig = {
      ...structuredClone(DEFAULT_SUBAGENTS),
      delegate: { default: { backend: 'claude', group: 'claude', model: null, effort: null } },
    };
    const okBackend = (id: string): DelegateBackend => ({
      id,
      label: id,
      available: () => true,
      models: async () => ({ models: [], current: null, at: 0 }),
      run: async () => ({ stopReason: 'end_turn', response: '', sessionId: 's', toolCalls: 0 }),
    });
    const m = new Manager({ sessionStore: testSessionStore(),
      dual: testDual(),
      dots: dots(),
      sessions: {} as never,
      delegateBackends: { claude: okBackend('claude'), agy: okBackend('agy') },
      subagents: {
        get: () => subCfg,
        set: (c) => { subCfg = structuredClone(c); },
      },
    });
    const sid = '22222222-2222-4222-8222-222222222222';
    const r = (m as any).createRunner(sid, tmp, false, { model: 'sonnet', effort: 'medium' }, false) as V2MainEngine;
    // 模拟启动时未注册 cosyee MCP（如启动时 delegate 被停用或无可用后端）
    (r as any).mcp = null;
    (r as any).request = async (subtype: string) => {
      if (subtype === 'get_context_usage') return { categories: [], totalTokens: 10, maxTokens: 100, percentage: 10 };
      return null;
    };
    const usage = await (m as any).fetchContext(r);
    expect('nativeAgents' in usage).toBe(false);

    // 注册 MCP 也不改变固定委派状态
    (r as any).mcp = {};
    const usage2 = await (m as any).fetchContext(r);
    expect('nativeAgents' in usage2).toBe(false);
  });

  it('Bug 10: Manager.pushDeny 并发调用时应串行化且不让早先的调用乱序覆盖 contextCache', async () => {
    let subCfg: SubagentConfig = structuredClone(DEFAULT_SUBAGENTS);
    let userDisabled: string[] = [];
    const okBackend = (id: string): DelegateBackend => ({
      id,
      label: id,
      available: () => true,
      models: async () => ({ models: [], current: null, at: 0 }),
      run: async () => ({ stopReason: 'end_turn', response: '', sessionId: 's', toolCalls: 0 }),
    });
    const m = new Manager({ sessionStore: testSessionStore(),
      dual: testDual(),
      dots: dots(),
      sessions: {} as never,
      delegateBackends: { claude: okBackend('claude'), agy: okBackend('agy') },
      subagents: {
        get: () => subCfg,
        set: (c) => { subCfg = structuredClone(c); },
      },
      tools: {
        get: () => userDisabled,
        set: (list) => { userDisabled = [...list]; },
      },
    });

    // 一个活着但响应快慢不一的 runner，用于制造并发乱序窗口
    const sidAlive = '33333333-3333-4333-8333-333333333333';
    const rAlive = (m as any).createRunner(sidAlive, tmp, false, { model: 'sonnet', effort: 'medium' }, false) as V2MainEngine;
    (rAlive as any).mcp = {};
    Object.defineProperty(rAlive, 'alive', { get: () => true });
    const resolvers: (() => void)[] = [];
    const applyOrder: string[][] = [];
    rAlive.liveApply = (deny, profileId) => {
      applyOrder.push(deny);
      return new Promise<void>((res) => {
        resolvers.push(() => {
          rAlive.profileId = profileId;
          res();
        });
      });
    };
    (m as any).runners.set(sidAlive, rAlive);

    // 一个无活进程、但面板开着的会话（命中 contextCache 路径）
    const sidIdle = '44444444-4444-4444-8444-444444444444';
    const emitted: any[] = [];
    (m as any).subs.set(sidIdle, new Set([{ send: (msg: any) => emitted.push(msg) }]));
    (m as any).contextCache.set(sidIdle, {
      categories: [],
      totalTokens: 0,
      maxTokens: 100,
      percentage: 0,
      skills: [],
      mcpServers: [],
      disabledTools: [],
      disabledAgents: [],
    });

    // 先发起第一次切换（delegate）并等待它进入在途的 apply_flag_settings
    const p1 = m.applyToolProfile({ subagents: {
      ...structuredClone(DEFAULT_SUBAGENTS),
      delegate: { default: { backend: 'claude', group: 'claude', model: null, effort: null } },
    } }, 'live');
    await new Promise((r) => setTimeout(r, 10));
    expect(resolvers).toHaveLength(1);

    // p1 仍在 await 期间并发发起第二次切换（agy）：串行链应让 p2 排队，不并发发出第二个 request
    const p2 = m.applyToolProfile({ subagents: {
      ...structuredClone(DEFAULT_SUBAGENTS),
      delegate: { default: { backend: 'agy', group: 'agy', model: null, effort: null } },
    } }, 'live');
    await new Promise((r) => setTimeout(r, 10));
    expect(resolvers).toHaveLength(1);
    resolvers.shift()!();
    await new Promise((r) => setTimeout(r, 10));
    expect(resolvers).toHaveLength(1);
    resolvers.shift()!();
    await Promise.all([p1, p2]);

    // 最终 contextCache 不再携带 nativeAgents
    expect('nativeAgents' in (m.getContext(sidIdle) ?? {})).toBe(false);
    expect('nativeAgents' in (emitted.at(-1)?.usage ?? {})).toBe(false);
    // 两次下发严格串行，用户停用列表均为空（原生子代理工具由 V2MainEngine / appResources.nativeSubagentTools 统一合并）
    expect(applyOrder).toHaveLength(2);
    expect(applyOrder[0]).toEqual([]);
    expect(applyOrder[1]).toEqual([]);
  });

  it('Bug 11: server.ts 的 Accounts.running(id) 应计入运行中的 Claude 委派子进程（主代理无会话时禁止删除/修改该账号）', async () => {
    const srvDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-srv-accrun-'));
    const savedEnv: Record<string, string | undefined> = {};
    for (const k of ['CLAUDE_CONFIG_DIR', 'COSYEE_HOME', 'COSYEE_ACCOUNTS_DIR', 'COSYEE_SUBAGENT_ACCOUNTS_DIR', 'COSYEE_AGY_ACCOUNTS_DIR']) {
      savedEnv[k] = process.env[k];
    }
    process.env.CLAUDE_CONFIG_DIR = path.join(srvDir, 'claude-home');
    process.env.COSYEE_HOME = path.join(srvDir, 'cosyee-home');
    process.env.COSYEE_ACCOUNTS_DIR = path.join(srvDir, 'accounts');
    process.env.COSYEE_SUBAGENT_ACCOUNTS_DIR = path.join(srvDir, 'subagents');
    process.env.COSYEE_AGY_ACCOUNTS_DIR = path.join(srvDir, 'agy-accounts');
    fs.mkdirSync(process.env.CLAUDE_CONFIG_DIR, { recursive: true });

    const hangJs = path.join(srvDir, 'hang-claude.cjs');
    fs.writeFileSync(
      hangJs,
      String.raw`
if (process.argv.includes('--version')) {
  process.stdout.write('2.1.100 (Claude Code)\n');
  process.exit(0);
}
const readline = require('node:readline');
process.on('SIGTERM', () => process.exit(0));
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.type === 'control_request' && msg.request && msg.request.subtype === 'initialize') {
    process.stdout.write(JSON.stringify({
      type: 'control_response',
      response: { subtype: 'success', request_id: msg.request_id, response: { models: [{ value: 'sonnet', displayName: 'Sonnet', description: 'Sonnet' }] } },
    }) + '\n');
    process.stdout.write(JSON.stringify({
      type: 'system',
      subtype: 'init',
      session_id: 'sid-accrun',
      model: 'claude-sonnet-5-5',
    }) + '\n');
  }
});
setInterval(() => {}, 1000);
`,
    );
    const hangBin = process.platform === 'win32' ? path.join(srvDir, 'hang-claude.cmd') : path.join(srvDir, 'hang-claude.sh');
    if (process.platform === 'win32') {
      fs.writeFileSync(hangBin, `@"${process.execPath}" "%~dp0hang-claude.cjs" %*\r\n`);
    } else {
      fs.writeFileSync(hangBin, `#!/bin/sh\nexec "${process.execPath}" "${hangJs}" "$@"\n`, { mode: 0o755 });
    }

    const srv = await startServer({
      port: 0,
      webDist: null,
      stateFile: path.join(srvDir, 'state.json'),
      claudePath: hangBin,
    });
    const base = `http://127.0.0.1:${srv.port}`;
    try {
      // 添加一个 API 账号并设为 Claude 子代理账号
      const headers = { 'content-type': 'application/json', 'x-cosyee-ui-client': 'delegate-test-controlled' };
      const login = (accountId?: string) => fetch(`${base}/api/manage/logins`, {
        method: 'POST', headers, body: JSON.stringify({ kind: 'api', method: 'apiKey', route: { place: 'host' },
          accountId, label: 'SubApi', baseUrl: 'https://example.invalid', apiKey: accountId ? 'sk-test-2' : 'sk-test-1' }),
      });
      const addResp = await login();
      expect(addResp.status).toBe(200);
      const { flowId } = await addResp.json();
      let accId = '';
      await vi.waitFor(async () => {
        const view = await (await fetch(`${base}/api/manage/logins/${flowId}`, { headers })).json();
        expect(view.status).toBe('done');
        accId = view.accountId;
      });
      expect(accId).toBeTruthy();
      const setSubResp = await fetch(`${base}/api/manage/delegate-default`, {
        method: 'POST', headers, body: JSON.stringify({ group: 'api', accountId: accId }),
      });
      expect(setSubResp.status).toBe(200);
      const routeAccountId = srv.store.state.delegateDefaultAccounts.api;
      expect(routeAccountId).toBe(accId);

      // 主代理无任何会话，直接用 server 内部的 claude 委派后端启动一个委派进程
      const claudeBackend = (srv.manager as any).delegateBackends.claude as DelegateBackend & { runningCount(accountId?: string): number };
      // 登录与默认账号切换都会刷新后端，等当前账号的模型目录就绪再启动任务。
      await vi.waitFor(async () => {
        const catalog = await claudeBackend.models({ cwd: srvDir, accountId: accId });
        expect(catalog.models.length).toBeGreaterThan(0);
      }, { timeout: 6000, interval: 100 });
      const ac = new AbortController();
      let boundAccount: string | undefined;
      const runP = claudeBackend.run({
        cwd: srvDir,
        routeAccountId,
        prompt: 'wait',
        signal: ac.signal,
        onSession: (_, id) => { boundAccount = id; },
      });
      // V2 会话绑定先于委派进程登记，等两者都就绪再检查占用。
      await Promise.race([
        runP.then(() => { throw new Error('委派进程提前结束'); }),
        vi.waitFor(() => {
          expect(boundAccount).toBe(accId);
          expect(claudeBackend.runningCount(accId)).toBe(1);
        }, { timeout: 3000 }),
      ]);
      const operationCount = () => accountUseCount(srv.store.accountDb, { family: 'claude', id: accId }, 'operation');
      expect(operationCount()).toBeGreaterThan(0);

      // 运行中尝试删除账号 -> 必须返回 409 拒绝
      const delBusy = await fetch(`${base}/api/manage/accounts/api/${accId}/remove`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      });
      expect(delBusy.status).toBe(409);

      // 登录入口只受理请求，修改 API 配置的占用检查在异步流程中执行。
      const editBusy = await login(accId);
      expect(editBusy.status).toBe(200);
      const { flowId: editId } = await editBusy.json();
      await vi.waitFor(async () => {
        const view = await (await fetch(`${base}/api/manage/logins/${editId}`, { headers })).json();
        expect(view.status).toBe('failed');
        expect(view.error).toContain('正在执行');
      });

      // 取消先结束逻辑运行，子进程 close 后才释放账号占用。
      ac.abort();
      await expect(runP).rejects.toThrow('已取消');
      await vi.waitFor(() => {
        expect(claudeBackend.runningCount(accId)).toBe(0);
        expect(operationCount()).toBe(0);
      }, { timeout: 3000 });

      const delOk = await fetch(`${base}/api/manage/accounts/api/${accId}/remove`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      });
      expect(delOk.status).toBe(200);
    } finally {
      await srv.stop();
      for (const [k, v] of Object.entries(savedEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      for (let i = 0; i < 10; i++) {
        try {
          fs.rmSync(srvDir, { recursive: true, force: true });
          break;
        } catch {
          await new Promise((r) => setTimeout(r, 100));
        }
      }
    }
  }, 15_000);

  it('端到端集成：DelegateJobs 续接（sessionId）、原后端不可用、取消只发一次通知、超时、steer', async () => {
    let claudeAvail = true;
    const claudeB: DelegateBackend = {
      id: 'claude',
      label: 'Claude',
      available: () => claudeAvail,
      models: async () => ({ models: [], current: null, at: 0 }),
      run: async (o) => {
        if (!claudeAvail) throw new Error('未安装 Claude CLI');
        const sid = o.sessionId || 'claude-sess-e2e';
        o.onSession?.(sid, 'default');
        if (o.prompt.includes('SLOW_HANG')) {
          o.onUpdate?.({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'working...' } });
          return await new Promise<BackendResult>((_, reject) => {
            if (o.signal.aborted) return reject(new Error('已取消'));
            o.signal.addEventListener('abort', () => reject(new Error('已取消')), { once: true });
          });
        }
        return {
          stopReason: 'end_turn',
          response: `resumed=${String(o.sessionId ?? null)}|body=${o.prompt.split('\n').pop()}`,
          sessionId: sid,
          accountId: 'default',
          toolCalls: 0,
        };
      },
    };
    const agyB: DelegateBackend = {
      id: 'agy',
      label: 'Antigravity',
      available: () => true,
      models: async () => ({ models: [], current: null, at: 0 }),
      run: async () => ({ stopReason: 'end_turn', response: 'agy-reply', sessionId: 'agy-s', toolCalls: 0 }),
    };
    const backendFor = (id: string) => (id === 'claude' ? claudeB : id === 'agy' ? agyB : null);
    const finished: any[] = [];
    const jobs = new DelegateJobs({
      git: noGit,
      onFinish: (n) => finished.push(n),
    });
    const scope = { configDir: '', cwd: tmp, disabled: [] };

    // 1. 新建任务走 claude，随后切换默认后端为 agy，AgentAppend 仍找回 claude 并传 --resume
    const r1 = await jobs.callTool(
      'AgentStart',
      { type: 'general-purpose', description: 'first', prompt: 'STEP1' },
      { cwd: tmp, backend: claudeB, backendFor, agents: scope },
      'tu-1',
      new AbortController().signal,
    );
    expect(r1.isError).toBeUndefined();
    const cid = JSON.parse(r1.content[0].text).session_id;
    await vi.waitFor(() => expect(finished[0]?.result).toContain('resumed=null|body=STEP1'));

    const r2 = await jobs.callTool(
      'AgentAppend',
      { session_id: cid, message: 'STEP2' },
      { cwd: tmp, backend: agyB, backendFor, agents: scope },
      'tu-2',
      new AbortController().signal,
    );
    expect(r2.isError).toBeUndefined();
    await vi.waitFor(() => expect(finished[1]?.status).toBe('done'));
    expect(finished[1].result).toContain('resumed=claude-sess-e2e|body=STEP2');

    // 2. 原后端不可用时续接报错
    claudeAvail = false;
    await jobs.callTool(
      'AgentAppend',
      { session_id: cid, message: 'STEP3' },
      { cwd: tmp, backend: agyB, backendFor, agents: scope },
      'tu-3',
      new AbortController().signal,
    );
    await vi.waitFor(() => expect(finished[2]?.status).toBe('error'));
    expect(finished[2].result).toContain('当前不可用');
    claudeAvail = true;

    // 3. AgentCancel 只产生一条停止通知，重复请求返回已有终态
    const rHang = await jobs.callTool(
      'AgentStart',
      { type: 'general-purpose', description: 'hang', prompt: 'SLOW_HANG' },
      { cwd: tmp, backend: claudeB, backendFor, agents: scope },
      'tu-hang',
      new AbortController().signal,
    );
    const { session_id: hangCid, task_id } = JSON.parse(rHang.content[0].text);
    for (let i = 0; i < 100 && !jobs.list().find((j) => j.conversationId === hangCid)?.tail; i++) {
      await new Promise((r) => setTimeout(r, 20));
    }
    const target = { session_id: hangCid, task_id };
    const stop1 = await jobs.callTool('AgentCancel', target, { cwd: tmp, backend: claudeB, backendFor, agents: scope }, 'tu-s1', new AbortController().signal);
    expect(JSON.parse(stop1.content[0].text)).toMatchObject({ status: 'cancel_requested', rollback: false });
    const stop2 = await jobs.callTool('AgentCancel', target, { cwd: tmp, backend: claudeB, backendFor, agents: scope }, 'tu-s2', new AbortController().signal);
    expect(JSON.parse(stop2.content[0].text)).toMatchObject({ status: 'already_terminal', state: 'stopped' });
    expect(finished).toHaveLength(4);
    expect(finished[3]).toMatchObject({ status: 'stopped', taskId: task_id });

    // 4. 运行中 steer 打断并带 --resume 重跑
    const rSteer = await jobs.callTool(
      'AgentStart',
      { type: 'general-purpose', description: 'steer', prompt: 'SLOW_HANG' },
      { cwd: tmp, backend: claudeB, backendFor, agents: scope },
      'tu-st',
      new AbortController().signal,
    );
    const { session_id: steerCid, task_id: steerTask } = JSON.parse(rSteer.content[0].text);
    for (let i = 0; i < 100 && !jobs.list().find((j) => j.conversationId === steerCid)?.tail; i++) {
      await new Promise((r) => setTimeout(r, 20));
    }
    const sendSteer = await jobs.callTool(
      'AgentAppend',
      { session_id: steerCid, task_id: steerTask, message: 'REDIRECTED', mode: 'steer' },
      { cwd: tmp, backend: claudeB, backendFor, agents: scope },
      'tu-st2',
      new AbortController().signal,
    );
    expect(JSON.parse(sendSteer.content[0].text)).toMatchObject({ status: 'steer_requested', task_id: steerTask });
    await vi.waitFor(() => expect(finished[4]?.status).toBe('done'));
    expect(finished[4].result).toContain('working...');
    expect(finished[4].result).toContain('interrupted by a new message');
    expect(finished[4].result).toContain('resumed=claude-sess-e2e|body=REDIRECTED');

    // 5. 超时自动停止并通知（独立 DelegateJobs 设短 maxJobMs，避免并发负载下误伤前面步骤）
    const timeoutFinished: any[] = [];
    const timeoutJobs = new DelegateJobs({
      git: noGit,
      maxJobMs: 300,
      onFinish: (n) => timeoutFinished.push(n),
    });
    await timeoutJobs.callTool(
      'AgentStart',
      { type: 'general-purpose', description: 'timeout', prompt: 'SLOW_HANG' },
      { cwd: tmp, backend: claudeB, backendFor, agents: scope },
      'tu-to',
      new AbortController().signal,
    );
    for (let i = 0; i < 100 && timeoutFinished.length < 1; i++) await new Promise((r) => setTimeout(r, 20));
    expect(timeoutFinished).toHaveLength(1);
    expect(timeoutFinished[0].status).toBe('error');
    expect(timeoutFinished[0].result).toContain('超时');
  }, 15_000);

  it('AgentList 动态发现磁盘角色；AgentAppend 保留工具限制和持久化角色，禁用后拒绝续聊', async () => {
    const ws = fs.mkdtempSync(path.join(tmp, 'resume-agent-'));
    const agentsDir = path.join(ws, '.claude', 'agents');
    fs.mkdirSync(agentsDir, { recursive: true });
    fs.writeFileSync(
      path.join(agentsDir, 'narrow-reviewer.md'),
      ['---', 'name: narrow-reviewer', 'description: Restricted reviewer', 'tools: Read, Grep', 'disallowedTools: [Bash]', '---', 'Review only.'].join('\n'),
    );

    const runs: BackendRunOptions[] = [];
    const savedIds = new Map<string, DelegateIdRecord>();
    let persisted: PersistedJobs | null = null;
    const stubBackend: DelegateBackend = {
      id: 'claude',
      label: 'Claude',
      available: () => true,
      models: async () => ({ models: [], current: null, at: 0 }),
      run: async (o): Promise<BackendResult> => {
        runs.push(o);
        const sid = o.sessionId ?? 'claude-sid-resume-1';
        o.onSession?.(sid, 'default');
        return { stopReason: 'end_turn', response: 'ok', sessionId: sid, accountId: 'default', toolCalls: 0 };
      },
    };
    const jobs = new DelegateJobs({
      git: noGit,
      ids: {
        saveId: async (id, rec) => { savedIds.set(id, { ...rec }); },
        readId: async (id) => savedIds.get(id) ?? null,
      },
      persist: {
        save: async (data) => { persisted = structuredClone(data); },
        load: () => persisted,
      },
    });
    const scope = { configDir: '', cwd: ws, disabled: [] as string[] };

    const ctx = { cwd: ws, backend: stubBackend, agents: scope };
    const list = async () => {
      const result = await jobs.callTool('AgentList', {}, ctx, 'list', new AbortController().signal);
      return JSON.parse(result.content[0].text).roles as { type: string; description: string }[];
    };
    expect(await list()).toContainEqual(expect.objectContaining({ type: 'narrow-reviewer', description: expect.stringContaining('Restricted reviewer') }));
    const first = await jobs.callTool('AgentStart', {
      type: 'narrow-reviewer', description: 'first', prompt: 'p1',
    }, ctx, 'tu-1', new AbortController().signal);
    const { session_id, task_id } = JSON.parse(first.content[0].text);
    await vi.waitFor(() => expect(jobs.list()[0]?.state).toBe('done'));
    expect(savedIds.get(session_id)?.agent).toBe('narrow-reviewer');

    const next = await jobs.callTool('AgentAppend', { session_id, message: 'p2' }, ctx, 'tu-2', new AbortController().signal);
    const receipt = JSON.parse(next.content[0].text);
    expect(receipt.session_id).toBe(session_id);
    expect(receipt.task_id).not.toBe(task_id);
    await vi.waitFor(() => expect(jobs.list()[0]?.state).toBe('done'));
    expect(runs[1]!.sessionId).toBe('claude-sid-resume-1');
    expect(runs[1]!.tools).toEqual(['Read', 'Grep']);
    expect(runs[1]!.disallowedTools).toEqual(['Bash']);
    await jobs.flushPersist();
    expect(persisted!.jobs[0]).toMatchObject({ agent: 'narrow-reviewer', taskId: receipt.task_id });

    scope.disabled.push('narrow-reviewer');
    expect((await list()).map(role => role.type)).not.toContain('narrow-reviewer');
    const denied = await jobs.callTool('AgentAppend', { session_id, message: 'p3' }, ctx, 'tu-3', new AbortController().signal);
    expect(denied.isError).toBe(true);
    expect(runs).toHaveLength(2);
    expect(savedIds.get(session_id)?.agent).toBe('narrow-reviewer');

    scope.disabled.length = 0;
    fs.unlinkSync(path.join(agentsDir, 'narrow-reviewer.md'));
    expect((await list()).map(role => role.type)).not.toContain('narrow-reviewer');
  });
});
