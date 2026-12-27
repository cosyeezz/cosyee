// Claude 委派端到端：真适配器、真进程启动、真委派任务层，只有命令行是假程序。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DelegateNotification } from '@cosyee/shared';
import { DelegateJobs, type DelegateJobsOptions } from '../../delegate/jobs.js';
import type { DelegateCtx } from '../../delegate/jobTypes.js';
import { WorkspaceLimiter } from '../../delegate/limiter.js';
import { delegateQuota } from '../../delegate/quota.js';
import type { BackendRunOptions } from '../../delegate/backend.js';
import type { ApiConfig } from '../../accounts/api-config.js';
import { subagentAccountDir } from '../../paths.js';
import { encodeCwd } from '../shared/pathIds.js';
import type { Json } from '../shared/jsonLines.js';
import { createAppTools } from './appTools.js';
import { createLocalDualRuntime, type LocalDualOptions, type LocalDualRuntime } from './assemble.js';
import { bindLocalDelegates } from './bindLocalDelegates.js';
import type { DelegateBackendsOptions, GenericDelegateBackend } from './delegateBackend.js';

const cliSource = String.raw`
const fs = require('fs'), path = require('path');
const argv = process.argv.slice(2);
if (argv.includes('--version')) { console.log('2.1.351'); process.exit(0); }
const arg = n => argv.includes(n) ? argv[argv.indexOf(n) + 1] : undefined;
const send = m => process.stdout.write(JSON.stringify(m) + '\n');
const id = arg('--resume') || arg('--session-id');
const raw = arg('--settings');
const settingsFile = raw && fs.existsSync(raw) ? raw : null;
const settings = settingsFile ? JSON.parse(fs.readFileSync(raw, 'utf8')) : null;
const model = arg('--model') || 'cli-default';
const root = process.env.TEST_CLAUDE_ROOT;
const file = path.join(process.env.CLAUDE_CONFIG_DIR, 'projects', process.cwd().replace(/[^a-zA-Z0-9]/g, '-'), id + '.jsonl');
fs.appendFileSync(path.join(root, 'runs.jsonl'), JSON.stringify({ pid: process.pid, args: argv, id, settingsFile, settings,
  history: fs.existsSync(file), env: process.env }) + '\n');
if (fs.existsSync(path.join(root, 'boot-fail'))) { process.stderr.write('boot failed sk-ant-api03-abcdefghijklmnop'); process.exit(42); }
const save = m => { fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, JSON.stringify({ ...m, uuid: require('crypto').randomUUID(), sessionId: id, cwd: process.cwd() }) + '\n'); };
const say = text => { const m = { type: 'assistant', message: { role: 'assistant', id: 'm' + Math.random(), model,
  content: [{ type: 'text', text }], usage: { input_tokens: 20, output_tokens: 5 } } }; save(m); send(m); };
const done = (extra = {}) => { held = false; send({ type: 'result', subtype: 'success', is_error: false, session_id: id,
  stop_reason: 'end_turn', result: '', usage: { input_tokens: 3, output_tokens: 7 }, ...extra }); };
let held = false, stuck = false, buffer = '';
const asked = new Map();
const ask = (request, cb) => { const request_id = 'q' + asked.size; asked.set(request_id, cb); send({ type: 'control_request', request_id, request }); };
function run(text, frame) {
  save(frame);
  send({ type: 'system', subtype: 'init', session_id: id, model, tools: [] });
  if (text.startsWith('/compact')) {
    if (text.includes('NO_BOUNDARY')) return done({ local_command: 'compact' });
    send({ type: 'system', subtype: 'compact_boundary', compact_metadata: { trigger: 'manual', pre_tokens: 18723, post_tokens: 1642 } });
    return done({ local_command: 'compact', usage: { input_tokens: 12000, output_tokens: 900 } });
  }
  if (text.includes('CASE_HOLD')) { held = true; say('等待中'); return; }
  if (text.includes('CASE_CRASH')) { process.stderr.write('fatal: broke sk-ant-api03-abcdefghijklmnop'); process.exitCode = 42; return process.exit(); }
  if (text.includes('CASE_FAIL')) return done({ is_error: true, subtype: 'error_during_execution', result: '模拟失败' });
  if (text.includes('CASE_AUTH')) {
    let n = 0;
    const timer = setInterval(() => {
      if (++n === 3) { clearInterval(timer); say('刷新后成功'); return done(); }
      send({ type: 'system', subtype: 'api_retry', attempt: n, max_retries: 10, retry_delay_ms: 30, error_status: 401 });
    }, 30);
    return;
  }
  if (text.includes('CASE_BIG') || text.includes('CASE_SAVED')) {
    ask({ subtype: 'hook_callback', callback_id: 'tool-context', input: { hook_event_name: 'PostToolUse', tool_use_id: 't1', tool_name: 'Bash',
      tool_response: { stdout: 'x'.repeat(5000), stderr: '', ...(text.includes('CASE_SAVED') && { persistedOutputPath: file }) } } }, out => {
      ask({ subtype: 'mcp_message', server_name: 'cosyee', tool_use_id: 't2', message: { jsonrpc: '2.0', id: 1, method: 'tools/call',
        params: { name: 'tool_result_search', arguments: { id: 'r1', find: 'x' } } } }, found => { say(JSON.stringify([out, found])); done(); });
    });
    return;
  }
  if (text.includes('CASE_STUCK')) { stuck = true; setInterval(() => {}, 1000); }
  if (text.includes('CASE_LIMIT')) send({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed', rateLimitType: 'five_hour', utilization: 0.4, resetsAt: 4102444800 } });
  say('回复:' + text.slice(-200));
  done();
}
process.stdin.on('data', d => {
  buffer += d;
  for (let i; (i = buffer.indexOf('\n')) >= 0;) {
    const m = JSON.parse(buffer.slice(0, i)); buffer = buffer.slice(i + 1);
    if (m.type === 'user') {
      const text = m.message.content.map(c => c.text || '').join('');
      if (held && m.priority === 'next') { send({ ...m, isReplay: true }); say('收到插话:' + text.slice(-200)); done(); }
      else run(text, m);
    } else if (m.type === 'control_response') asked.get(m.response.request_id)?.(m.response.response);
    else if (m.type === 'control_request') {
      const r = m.request;
      const ok = (response = {}) => send({ type: 'control_response', response: { request_id: m.request_id, subtype: 'success', response } });
      if (r.subtype === 'initialize') ok({ models: [{ value: 'sonnet', displayName: 'Sonnet', supportedEffortLevels: ['low', 'high'] }] });
      else if (r.subtype === 'get_settings') ok({ applied: { model } });
      else if (r.subtype === 'interrupt') { ok(); if (held) setImmediate(() => done({ stop_reason: 'aborted' })); }
      else ok();
    }
  }
});
process.stdin.on('end', () => { if (!stuck) process.exit(0); });
`;

const kiroMap = { alias: { sonnet: { id: 'claude-sonnet-4.5' }, haiku: { id: 'claude-haiku-4.5' } } };
type Run = { pid: number; args: string[]; id: string; settingsFile: string | null; settings: Json | null; history: boolean; env: Record<string, string> };

let root: string, base: string, cwd: string;
let runtime: LocalDualRuntime, backend: GenericDelegateBackend;
let unbind: (() => void) | undefined;
let leases: Map<string, number>;
let generation: number | undefined;
let accountIds: string[];
let claudeWatchers: Set<() => void>;
const toolResults = { toolResult: vi.fn(), recall: vi.fn() };
let jobsList: DelegateJobs[];
const configs = new Map<string, ApiConfig>();
const legacy = new Map<string, { backend: string; sessionId: string; accountId: string; cwd: string }>();
const events: Json[] = [];
const finished: DelegateNotification[] = [];

const runs = (): Run[] => fs.existsSync(path.join(root, 'runs.jsonl'))
  ? fs.readFileSync(path.join(root, 'runs.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l) as Run) : [];
const sessions = () => runs().filter(r => r.id);
const last = () => sessions().at(-1)!;
const arg = (r: Run, name: string) => r.args.includes(name) ? r.args[r.args.indexOf(name) + 1] : undefined;
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const until = (check: () => unknown) => vi.waitFor(() => { if (!check()) throw Error('尚未满足'); }, { timeout: 15_000, interval: 10 });
const signal = () => new AbortController().signal;
const run = (o: Partial<BackendRunOptions> = {}) => backend.run({ cwd, prompt: '你好', routeAccountId: 'a',
  parentSessionId: 'parent', taskId: 'dlg_1', signal: signal(), ...o } as BackendRunOptions);
/** 占住一轮，拿到会话号后再操作。 */
async function hold(o: Partial<BackendRunOptions> = {}) {
  let id = '';
  const result = run({ prompt: 'CASE_HOLD', onSession: s => { id = s; }, onUpdate: () => {}, ...o });
  result.catch(() => {});
  await until(() => id && backend.runningCount() === 1 && fs.readFileSync(historyFile(id), 'utf8').includes('等待中'));
  return { id, result };
}
const historyFile = (id: string, home = base) => path.join(home, 'projects', encodeCwd(cwd), id + '.jsonl');

beforeEach(async () => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-claude-delegate-')));
  base = path.join(root, 'base');
  cwd = path.join(root, 'work');
  for (const dir of [base, cwd, path.join(root, 'a'), path.join(root, 'b')]) fs.mkdirSync(dir);
  // 与真实账号目录一致，历史经链接共用。
  fs.mkdirSync(path.join(base, 'projects'));
  for (const id of ['a', 'b']) fs.symlinkSync(path.join(base, 'projects'), path.join(root, id, 'projects'), 'junction');
  const js = path.join(root, 'cli.cjs');
  fs.writeFileSync(js, cliSource);
  const win = process.platform === 'win32';
  const bin = path.join(root, win ? 'claude.cmd' : 'claude');
  fs.writeFileSync(bin, win ? `@"${process.execPath}" "%~dp0cli.cjs" %*\r\n` : `#!/bin/sh\nexec "${process.execPath}" "${js}" "$@"\n`, { mode: 0o755 });
  for (const [key, value] of Object.entries({ COSYEE_CLAUDE: bin, TEST_CLAUDE_ROOT: root, CLAUDE_CONFIG_DIR: base,
    COSYEE_HOME: path.join(root, 'state'), COSYEE_SUBAGENT_ACCOUNTS_DIR: path.join(root, 'old'),
    COSYEE_TASK_ID: '父任务', COSYEE_SESSION_ID: '父会话', COSYEE_BROWSER_CALLER: '父调用者' })) vi.stubEnv(key, value);
  leases = new Map();
  generation = 1;
  accountIds = ['a', 'b'];
  claudeWatchers = new Set();
  toolResults.toolResult.mockReset().mockResolvedValue({ content: [{ type: 'text', text: '截短版' }] });
  toolResults.recall.mockReset().mockResolvedValue({ content: [{ type: 'text', text: '回查命中' }] });
  jobsList = [];
  for (const store of [configs, legacy]) store.clear();
  events.length = finished.length = 0;
  const accounts = {
    listAsync: async () => ({ list: accountIds.map(id => ({ id, label: id.toUpperCase(), loggedIn: true, active: id === 'a', api: configs.has(id) })) }),
    dirFor: (id: string) => accountIds.includes(id) ? path.join(root, id) : undefined,
    activeId: () => 'a', subagentClaudeId: () => 'a', sessionAccountState: () => ({ id: 'a', missing: false }),
    resolveApi: (id: string) => configs.get(id) ?? null,
  };
  runtime = createLocalDualRuntime({ accounts, createAppTools, toolResults, database: path.join(root, 'engine.db'),
    watchClaudeAccounts(cb: () => void) { claudeWatchers.add(cb); return () => { claudeWatchers.delete(cb); }; },
    codexAccounts: { list: () => ({ list: [] }), accountFor: () => null } } as unknown as LocalDualOptions);
  const table = {} as Parameters<typeof bindLocalDelegates>[1];
  const options: DelegateBackendsOptions = { readId: async id => legacy.get(id) ?? null, claude: {
    apiConfigFor: id => configs.get(id) ?? null, accountLabel: id => id.toUpperCase(), subagentAccountId: () => 'a',
    claudeGeneration: () => generation,
    useAccount(id) {
      if (id === 'a' && leases.has('拒绝')) return null;
      leases.set(id, (leases.get(id) ?? 0) + 1);
      if (leases.has('启动中重登')) generation = 2;
      return { release: () => { leases.set(id, leases.get(id)! - 1); } };
    },
  } };
  unbind = await bindLocalDelegates(runtime.registry, table, options);
  backend = table.claude as GenericDelegateBackend;
});
afterEach(async () => {
  for (const jobs of jobsList) jobs.forget?.();
  unbind?.();
  await runtime.dispose();
  delegateQuota.reset();
  vi.unstubAllEnvs();
  expect(path.dirname(root)).toBe(fs.realpathSync.native(os.tmpdir()));
  expect(path.basename(root)).toMatch(/^cosyee-claude-delegate-/);
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});

function useJobs(more: Partial<DelegateJobsOptions> = {}) {
  const routeDeps = {
    backendFor: (id: string) => id === 'claude' ? backend : null,
    accountsForGroup: () => ['a', 'b'], defaultAccountForGroup: () => 'a', cachedModels: () => null,
  } as unknown as NonNullable<DelegateJobsOptions['routeDeps']>;
  const jobs = new DelegateJobs({ git: async () => { throw Error('没有 git'); }, limiter: new WorkspaceLimiter(12), routeDeps,
    sessionId: 'parent', retryDelaysMs: [0, 0, 0], tailThrottleMs: 0, persistDebounceMs: 1,
    onEvents: e => events.push(...e), onFinish: n => finished.push(n), ...more });
  jobsList.push(jobs);
  const ctx = { cwd, backend, backendFor: routeDeps.backendFor, routeDeps, agents: { configDir: '', cwd: '', disabled: [] },
    route: () => ({ backend, accountId: 'a', group: 'claude', route: { backend: 'claude', group: 'claude', model: null, effort: null },
      defaults: { model: null, effort: null } }) } as unknown as DelegateCtx;
  let n = 0;
  const call = async (name: string, input: Json) => {
    const res = await jobs.callTool(name, input, ctx, 'tool-' + ++n, signal()) as Json;
    return String(res.content?.[0]?.text ?? '');
  };
  return { jobs, call, async start(prompt: string) {
    const text = await call('delegate', { agent: 'general-purpose', description: '测试', prompt, run_in_background: true });
    return /conversation_id:\s*(dlg_[0-9a-f]+)/.exec(text)![1];
  } };
}

describe('Claude 委派接入新引擎：任务层', () => {
  it('新开、完成通知、续接同一会话', async () => {
    const { call, start } = useJobs();
    const id = await start('第一步');
    await until(() => finished.length === 1);
    expect(finished[0]).toMatchObject({ status: 'done' });
    expect(finished[0].result).toContain('第一步');
    expect(last().env).toMatchObject({ COSYEE_TASK_ID: id, COSYEE_SESSION_ID: 'parent' });
    await call('delegate_send', { conversation_id: id, message: '第二步', run_in_background: true });
    await until(() => finished.length === 2);
    expect(finished[1].result).toContain('第二步');
    const [first, second] = sessions();
    expect(arg(first, '--session-id')).toBe(first.id);
    expect(arg(second, '--resume')).toBe(first.id);
    expect(second.history).toBe(true);
  });

  it('运行中插话打断当前轮先投递，排队消息随后执行', async () => {
    const { call, start } = useJobs();
    const id = await start('CASE_HOLD');
    await until(() => sessions().length === 1 && fs.existsSync(historyFile(last().id)) && fs.readFileSync(historyFile(last().id), 'utf8').includes('等待中'));
    await call('delegate_send', { conversation_id: id, message: '排队内容', mode: 'queue' });
    await call('delegate_send', { conversation_id: id, message: '插话内容', mode: 'steer' });
    const replies = () => fs.readFileSync(historyFile(last().id), 'utf8').split('\n').filter(l => l.includes('回复:'));
    await until(() => finished.length > 0 && replies().some(l => l.includes('排队内容')));
    expect(replies().findIndex(l => l.includes('插话内容'))).toBe(0);
    expect(new Set(sessions().map(r => r.id)).size).toBe(1);
  });

  it('停止任务会结束真实进程并归还账号', async () => {
    const { call, start } = useJobs();
    const id = await start('CASE_HOLD');
    await until(() => backend.runningCount('a') === 1 && sessions().length === 1);
    const { pid } = last();
    await call('delegate_stop', { conversation_id: id });
    await until(() => !alive(pid) && backend.runningCount() === 0 && leases.get('a') === 0);
  });
});

describe('Claude 委派接入新引擎：启动环境', () => {
  it('换成任务自己的身份，配置只活到进程退出', async () => {
    await run();
    const r = last();
    expect(r.env).toMatchObject({ COSYEE_TASK_ID: 'dlg_1', COSYEE_SESSION_ID: 'parent', CLAUDE_CONFIG_DIR: path.join(root, 'a') });
    expect(r.env.COSYEE_BROWSER_CALLER).toContain('dlg_1');
    expect(r.settings).toMatchObject({ autoCompactEnabled: true, autoMemoryEnabled: false, outputStyle: 'default' });
    expect(arg(r, '--setting-sources')).toBe('project,local');
    expect(r.settingsFile).toBeTruthy();
    expect(fs.existsSync(r.settingsFile!)).toBe(false);
  });

  it('没有任务编号时不带父进程的身份', async () => {
    await run({ taskId: undefined, parentSessionId: undefined });
    for (const key of ['COSYEE_TASK_ID', 'COSYEE_SESSION_ID', 'COSYEE_BROWSER_CALLER']) expect(last().env[key]).toBeUndefined();
  });

  it('模型和强度按路线、主会话的顺序取，写法原样传；都没有就不传', async () => {
    const pick = async (defaults: Json, effort?: string) => {
      await run({ defaults, effort } as unknown as Partial<BackendRunOptions>);
      return [arg(last(), '--model'), arg(last(), '--effort')];
    };
    const parent = { parentModel: 'claude-opus-5-5[1m]', parentEffort: 'medium' };
    expect(await pick({ model: 'haiku', effort: 'low', ...parent }, 'high')).toEqual(['haiku', 'low']);
    expect(await pick({ model: null, effort: null, ...parent }, 'high')).toEqual(['claude-opus-5-5[1m]', 'high']);
    expect(last().settings!.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe('933000');
    expect(await pick({ model: null, effort: null, ...parent })).toEqual(['claude-opus-5-5[1m]', 'medium']);
    expect(await pick({ model: null, effort: null })).toEqual([undefined, undefined]);
    expect(last().settings!.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBeUndefined();
  });

  it('只读只靠提示词；自定义工具按旧写法收窄，提问和子代理工具始终停用', async () => {
    await run({ readOnly: true, tools: ['Read', 'Bash(git:*)', 'mcp__x__y'], disallowedTools: ['WebFetch'], systemPrompt: '只读规则' });
    const r = last();
    const deny = r.settings!.permissions.deny as string[];
    expect(arg(r, '--tools')!.split(',').sort()).toEqual(['Bash', 'Read']);
    expect(deny).toEqual(expect.arrayContaining(['Workflow', 'Skill', 'WebFetch', 'AskUserQuestion']));
    expect(arg(r, '--append-system-prompt')).toContain('只读规则');
    await run({ readOnly: true, tools: ['*'] });
    expect(arg(last(), '--tools')).toBeUndefined();
    expect(last().settings!.permissions.deny).not.toContain('Edit');
    expect(last().settings!.permissions.deny).toContain('Skill');
  });

  it('API 账号的登录信息随环境和临时配置传入，不读用户设置', async () => {
    const api: ApiConfig = { baseUrl: 'http://127.0.0.1:1', apiKey: 'test-key', authType: 'apiKey' };
    configs.set('a', api);
    fs.writeFileSync(path.join(root, 'a', 'cosyee-api.json'), JSON.stringify(api));
    await run();
    expect(last().env).toMatchObject({ ANTHROPIC_API_KEY: 'test-key', ANTHROPIC_BASE_URL: 'http://127.0.0.1:1' });
    expect(last().settings!.env).toMatchObject({ ANTHROPIC_API_KEY: 'test-key' });
    expect(arg(last(), '--setting-sources')).toBe('');
  });
});

describe('Claude 委派接入新引擎：进程与失败', () => {
  it('账号占用到进程真正退出；按账号停止会杀掉进程', async () => {
    const { result } = await hold();
    const { pid } = last();
    expect([backend.runningCount('a'), backend.runningCount('b'), leases.get('a')]).toEqual([1, 0, 1]);
    backend.stopAccount('b');
    expect(alive(pid)).toBe(true);
    backend.stopAccount('a');
    await expect(result).rejects.toThrow();
    expect(alive(pid)).toBe(false);
    expect([backend.runningCount(), leases.get('a')]).toEqual([0, 0]);
  });

  it('预先取消不启动进程，运行中取消按已取消结束', async () => {
    const done = new AbortController();
    done.abort();
    await expect(run({ signal: done.signal })).rejects.toThrow('已取消');
    expect(runs()).toEqual([]);
    const stop = new AbortController();
    const { result } = await hold({ signal: stop.signal });
    stop.abort();
    await expect(result).rejects.toThrow('已取消');
    await until(() => backend.runningCount() === 0 && !alive(last().pid));
  });

  it('崩溃与启动失败带退出码和遮蔽后的错误输出，不残留占用和配置', async () => {
    const check = async (error: Error) => {
      expect(error.message).toContain('退出码 42');
      expect(error.message).not.toContain('abcdefghijklmnop');
      expect(leases.get('a')).toBe(0);
      expect(fs.existsSync(last().settingsFile!)).toBe(false);
    };
    const crash = await run({ prompt: 'CASE_CRASH' }).catch(e => e);
    expect(crash.message).toContain('fatal: broke');
    await check(crash);
    fs.writeFileSync(path.join(root, 'boot-fail'), '');
    const boot = await run().catch(e => e);
    expect(boot.message).toContain('boot failed');
    await check(boot);
  });

  it('账号配置不可用时不启动会话进程', async () => {
    leases.set('拒绝', 1);
    await expect(run()).rejects.toThrow('账号配置不可用');
    expect(sessions()).toEqual([]);
  });

  it('命令行答完不退出也会被收走，账号随真实退出归还', async () => {
    expect((await run({ prompt: 'CASE_STUCK' })).response).toContain('CASE_STUCK');
    await until(() => !alive(last().pid) && leases.get('a') === 0 && backend.runningCount() === 0);
  });

  it('限流事件只在账号代次没变时更新额度', async () => {
    const quota = vi.spyOn(delegateQuota, 'noteClaudeRateLimitEvent').mockReturnValue(null);
    try {
      await run({ prompt: 'CASE_LIMIT' });
      expect(quota).toHaveBeenCalledTimes(1);
      leases.set('启动中重登', 1);
      await run({ prompt: 'CASE_LIMIT' });
      expect(quota).toHaveBeenCalledTimes(1);
    } finally { quota.mockRestore(); }
  });

  it('大结果给截短版并能回查；命令行自己存过文件、或没有回查工具时用原结果', async () => {
    const [out, found] = JSON.parse((await run({ prompt: 'CASE_BIG' })).response!) as Json[];
    expect(out.hookSpecificOutput.updatedToolOutput.stdout).toBe('截短版');
    expect(JSON.stringify(found)).toContain('回查命中');
    expect(toolResults.toolResult.mock.calls[0][0]).toMatchObject({ sessionId: last().id, toolName: 'Bash' });
    expect(toolResults.recall.mock.calls[0][0]).toMatchObject({ sessionId: last().id, args: { id: 'r1', find: 'x' } });
    for (const o of [{ prompt: 'CASE_SAVED' }, { prompt: 'CASE_BIG', tools: ['Bash'] }]) {
      expect(JSON.parse((await run(o)).response!)[0]).toEqual({});
    }
    expect(toolResults.toolResult).toHaveBeenCalledTimes(1);
  });

  it('错误结果保留会话号和账号', async () => {
    await expect(run({ prompt: 'CASE_FAIL' })).rejects.toMatchObject({ sessionId: expect.any(String), accountId: 'a' });
  });

  it('API 账号第 2 次 401 就结束，订阅账号等命令行刷新登录', async () => {
    expect((await run({ prompt: 'CASE_AUTH' })).response).toContain('刷新后成功');
    configs.set('a', { baseUrl: 'http://127.0.0.1:1', apiKey: 'test-key', authType: 'apiKey' });
    await expect(run({ prompt: 'CASE_AUTH' })).rejects.toThrow(/API 账号 A 认证失败（401）/);
    expect(backend.runningCount()).toBe(0);
  });
});

describe('Claude 委派接入新引擎：旧会话与压缩', () => {
  it('引擎内插话进当前轮', async () => {
    const { id, result } = await hold();
    expect(await backend.steer(id, '补一句')).toBeTruthy();
    expect((await result).response).toContain('收到插话:补一句');
    expect(sessions()).toHaveLength(1);
  });

  it('Kiro 没有所选模型时不启动；沿用主会话的模型没有时换成账号默认', async () => {
    // 只测启动前检查，桥接由账号适配器另测。
    configs.set('a', { baseUrl: 'http://127.0.0.1:1', apiKey: 'k', authType: 'apiKey', models: kiroMap,
      kiro: { method: 'kiroCli', credentialId: 1, keyId: 1 } } as ApiConfig);
    await expect(run({ defaults: { model: 'opus', effort: null } })).rejects.toThrow(/Kiro 账号 A 没有 opus 模型（可用：sonnet、haiku）/);
    expect(runs()).toEqual([]);
    expect(backend.cachedModels('a')).toMatchObject({ current: { model: 'sonnet', effort: null } });
    expect(await backend.models({ cwd, accountId: 'a' })).toMatchObject({ current: { model: 'sonnet' } });
  });

  it('旧独立目录里的会话可续接，原文件不变；归属不符不认领', async () => {
    const id = crypto.randomUUID();
    const file = historyFile(id, subagentAccountDir('a'));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ type: 'user', uuid: crypto.randomUUID(), parentUuid: null, sessionId: id, cwd,
      message: { role: 'user', content: '旧内容' } }) + '\n');
    const before = fs.readFileSync(file, 'utf8');
    await expect(run({ sessionId: id, accountId: 'a' })).rejects.toThrow();
    legacy.set('dlg_1', { backend: 'claude', sessionId: id, accountId: 'b', cwd });
    await expect(run({ sessionId: id, accountId: 'a' })).rejects.toThrow();
    expect(sessions()).toEqual([]);
    legacy.set('dlg_1', { backend: 'claude', sessionId: id, accountId: 'a', cwd });
    expect(await run({ sessionId: id, accountId: 'a', prompt: '接着做' })).toMatchObject({ sessionId: id, accountId: 'a' });
    expect(arg(last(), '--resume')).toBe(id);
    expect(last().history).toBe(true);
    expect(fs.readFileSync(file, 'utf8')).toBe(before);
  });

  it('分支续接：Claude 进程使用本次来源，换号和压缩不改变持久归属', async () => {
    const { sessionId } = await run({ parentSessionId: 'A' });
    const check = (id: string) => {
      expect(last().env).toMatchObject({ COSYEE_SESSION_ID: id, COSYEE_TASK_ID: 'dlg_1', COSYEE_BROWSER_CALLER: 'dlg_1' });
      expect(runtime.registry.store.get(sessionId!)?.parent).toEqual({ sessionId: 'A', taskId: 'dlg_1' });
    };
    check('A');
    const opts = { cwd, sessionId: sessionId!, taskId: 'dlg_1', parentSessionId: 'B' };
    expect(await backend.migrate({ ...opts, fromAccountId: 'a', toAccountId: 'b' })).toEqual({ ok: true, sessionId });
    expect((await run({ ...opts, accountId: 'b' })).sessionId).toBe(sessionId);
    check('B');
    expect(await backend.compact({ ...opts, accountId: 'b', signal: signal() })).toMatchObject({ ok: true });
    check('B');
    expect((await run({ sessionId, accountId: 'b', parentSessionId: 'A' })).sessionId).toBe(sessionId);
    check('A');
  });

  it('换号后用新账号续接同一会话', async () => {
    const { sessionId } = await run();
    const moved = await backend.migrate({ sessionId: sessionId!, fromAccountId: 'a', toAccountId: 'b', cwd,
      taskId: 'dlg_1', parentSessionId: 'parent' } as Parameters<typeof backend.migrate>[0]);
    expect(moved).toEqual({ ok: true, sessionId });
    expect(await run({ sessionId, accountId: 'b', prompt: '换号后' })).toMatchObject({ sessionId, accountId: 'b' });
    expect(last().env.CLAUDE_CONFIG_DIR).toBe(path.join(root, 'b'));
    expect(leases.get('b')).toBe(0);
  });

  it('压缩用同一套环境，报告前后大小和用量；没有压缩边界算失败', async () => {
    const { sessionId } = await run();
    const usage: unknown[] = [];
    const compact = (instructions?: string) => backend.compact({ cwd, sessionId: sessionId!, accountId: 'a', instructions,
      parentSessionId: 'parent', taskId: 'dlg_1', signal: signal(), onUsage: p => usage.push(p) } as Parameters<typeof backend.compact>[0]);
    expect(await compact('保留结论')).toMatchObject({ ok: true });
    const r = sessions().find(s => !s.args.includes('--disable-slash-commands'))!;
    expect(arg(r, '--resume')).toBe(sessionId);
    expect(r.env).toMatchObject({ COSYEE_TASK_ID: 'dlg_1', CLAUDE_CONFIG_DIR: path.join(root, 'a') });
    expect(usage.length).toBeGreaterThan(0);
    const failed = await compact('NO_BOUNDARY');
    expect(failed.ok).toBe(false);
    await until(() => backend.runningCount() === 0 && leases.get('a') === 0);
  });

  it('运行期间新增 Claude 账号后，触发 watchClaudeAccounts 通知使 accountAvailability 变为 ok', async () => {
    expect(backend.accountAvailability('c')).toEqual({ ok: false, reason: '账号不存在' });
    fs.mkdirSync(path.join(root, 'c'));
    accountIds.push('c');
    for (const cb of claudeWatchers) cb();
    await vi.waitFor(() => {
      expect(backend.accountAvailability('c')).toEqual({ ok: true });
    });
  });
});
