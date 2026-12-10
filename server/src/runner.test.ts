import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { appendHandoff, HANDOFF_BLOCK, type WaitingDetail } from '@cosyee/shared';
import { BUILTIN_AGENTS } from './delegate/agents.js';
import type { DelegateBackend } from './delegate/backend.js';
import { CosyeeMcp, DELEGATE_TOOL_NAMES, NATIVE_SUBAGENT_TOOLS } from './delegate/mcp.js';
import { DelegateJobs } from './delegate/jobs.js';
import { removePrivateSettings, writePrivateSettings } from './claude/bin.js';
import { REPLY_PROMPT, Runner, type RunnerStopInfo, type TurnEndInfo, WORK_PROMPT, buildArgs, cliPermissionMode, delegatePrompt, isDenied, validateConfig } from './claude/runner.js';
import { assembleMainPrompt, joinPromptSegments } from './systemPrompt/assemble.js';
import { guidanceTemplate } from './delegate/texts.js';

type Json = Record<string, any>;

const FIX = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../shared/fixtures');

/** 造一个带假进程的 Runner：不 spawn，只用 handleMessage 喂消息。 */
function make(timings: Record<string, number> = {}, expandText?: (text: string) => string) {
  const log = {
    status: [] as string[],
    phases: [] as { phase: string; toolUseId?: string }[],
    events: [] as any[],
    turnEnds: 0,
    turnEndInfos: [] as (TurnEndInfo | undefined)[],
    turnOks: 0,
    stopped: [] as RunnerStopInfo[],
    waiting: [] as (WaitingDetail | null)[],
    persistent: [] as number[],
    exits: 0,
    settings: [] as any[],
    queues: [] as any[][],
    prompts: [] as any[][],
    modes: [] as string[],
  };
  const writes: Json[] = [];
  const r = new Runner({
    sessionId: '11111111-2222-4333-8444-555555555555',
    cwd: process.cwd(),
    isNew: true,
    config: { model: 'haiku', effort: 'low' },
    expandText,
    timings: { idleMs: 60_000, limboQuietMs: 1000, limboBusyMs: 5000, interruptKillMs: 500, requestTimeoutMs: 1000, ...timings },
    hooks: {
      onEvent: (e) => log.events.push(e),
      onStatus: (s) => log.status.push(s),
      onPhase: (phase, toolUseId) => log.phases.push(toolUseId ? { phase, toolUseId } : { phase }),
      onSettings: (a) => log.settings.push(a),
      onQueue: (items) => log.queues.push(items),
      onPrompts: (items) => log.prompts.push(items),
      onMode: (mode) => log.modes.push(mode),
      onWaiting: (w) => log.waiting.push(w),
      onPersistentTasks: (n) => log.persistent.push(n),
      onStopped: (info) => log.stopped.push(info),
      onTurnOk: () => log.turnOks++,
      onTurnEnd: (info) => {
        log.turnEnds++;
        log.turnEndInfos.push(info);
      },
      onExit: () => log.exits++,
    },
  });
  const anyR = r as any;
  anyR.proc = {
    pid: undefined,
    stdin: { writable: true, destroyed: false, write: (s: string) => writes.push(JSON.parse(s)), end() {} },
  };
  return { r, anyR, log, writes };
}

const cfg = { model: 'haiku', effort: 'low' } as const;
const U1 = '11111111-1111-4111-8111-111111111111';
const U2 = '22222222-2222-4222-8222-222222222222';
const U3 = '33333333-3333-4333-8333-333333333333';
const life = (id: string, state: string) => ({ type: 'command_lifecycle', command_uuid: id, state });
const echo = (id: string, text = 'x') => ({ type: 'user', message: { role: 'user', content: text }, uuid: id, isReplay: true });
/** 等 send 内部的串行写入链跑完 */
const flush = () => new Promise((res) => setTimeout(res, 0));
/** 给最近一个 subtype 的 control_request 回成功响应 */
function respond(r: Runner, writes: Json[], subtype: string, response: Json): void {
  const req = [...writes].reverse().find((w) => w.type === 'control_request' && w.request?.subtype === subtype);
  if (!req) throw new Error('没有找到 control_request ' + subtype);
  r.handleMessage({ type: 'control_response', response: { subtype: 'success', request_id: req.request_id, response } });
}
/** 读 shared/fixtures 里的 stdout 帧 */
function fixture(name: string): Json[] {
  return fs.readFileSync(path.join(FIX, name + '.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
}
/** 读 spike 里记录的 stdin：按发送顺序的 user 消息 uuid */
function sentUuids(name: string): string[] {
  const sent = JSON.parse(fs.readFileSync(path.join(FIX, '../../spike', name + '.sent.json'), 'utf8')) as { o: Json }[];
  return sent.filter((x) => x.o.type === 'user').map((x) => x.o.uuid);
}
const users = (events: any[]) => events.filter((e) => e.type === 'cosyee_user');

const init = { type: 'system', subtype: 'init' };
const asst = { type: 'assistant', message: { content: [] } };
const result = { type: 'result', subtype: 'success' };

afterEach(() => vi.useRealTimers());

describe('writePrivateSettings', () => {
  it.skipIf(process.platform === 'win32')('目录 0700、文件 0600，用完删掉', () => {
    const home = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'cosyee-run-'));
    vi.stubEnv('COSYEE_HOME', home);
    try {
      const f = writePrivateSettings('t', { env: { ANTHROPIC_API_KEY: 'sk-x' } });
      expect(fs.statSync(path.dirname(f)).mode & 0o777).toBe(0o700);
      expect(fs.statSync(f).mode & 0o777).toBe(0o600);
      expect(JSON.parse(fs.readFileSync(f, 'utf8'))).toEqual({ env: { ANTHROPIC_API_KEY: 'sk-x' } });
      removePrivateSettings(f);
      expect(fs.existsSync(f)).toBe(false);
    } finally {
      vi.unstubAllEnvs();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('buildArgs / validateConfig', () => {
  it('新会话用 --session-id，恢复用 --resume', () => {
    const a = buildArgs('sid', true, { model: 'haiku', effort: 'low' });
    expect(a).toContain('--session-id');
    expect(a).not.toContain('--resume');
    expect(a.slice(a.indexOf('--model'), a.indexOf('--model') + 4)).toEqual(['--model', 'haiku', '--effort', 'low']);
    expect(a).not.toContain('--dangerously-skip-permissions');
    expect(a).toContain('--allow-dangerously-skip-permissions');
    const b = buildArgs('sid', false, { model: 'sonnet', effort: 'high', ultracode: true });
    expect(b.slice(-2)).toEqual(['--resume', 'sid']);
    expect(b).toContain('--settings');
    expect(a).not.toContain('--settings');
    const c = buildArgs('sid', true, { model: 'haiku', effort: 'low', ultracode: true }, { skillOverrides: { pdf: 'off' } });
    expect(JSON.parse(c[c.indexOf('--settings') + 1]!)).toEqual({ skillOverrides: { pdf: 'off' }, ultracode: true });
  });
  it('给了 settingsFile 时 --settings 传文件路径而不是 JSON（含密钥的 env 不上命令行）', () => {
    let got: Record<string, unknown> | null = null;
    const a = buildArgs('sid', true, { model: 'haiku', effort: 'low' }, { env: { ANTHROPIC_API_KEY: 'sk-secret' } }, {
      settingsFile: (st) => {
        got = st;
        return '/tmp/private.json';
      },
    });
    expect(a[a.indexOf('--settings') + 1]).toBe('/tmp/private.json');
    expect(a.join(' ')).not.toContain('sk-secret');
    expect(got).toEqual({ env: { ANTHROPIC_API_KEY: 'sk-secret' } });
  });
  it('新建与恢复、任意模型默认追加【回复】与【工作方式】；停用 EnterPlanMode 时工作方式不含计划模式与方案格式', () => {
    const baseExpected = joinPromptSegments(
      assembleMainPrompt({ planMode: true, intentTools: false, delegate: null, global: '', caveman: null, peer: '', report: '' }),
    );
    for (const isNew of [true, false]) {
      for (const model of ['opus', 'sonnet', 'claude-haiku-5-5']) {
        const a = buildArgs('sid', isNew, { model, effort: 'low' });
        const p = a[a.indexOf('--append-system-prompt') + 1]!;
        expect(p).toBe(baseExpected);
      }
    }
    const denied = buildArgs('sid', true, { model: 'sonnet', effort: 'low' }, { permissions: { deny: ['EnterPlanMode'] } });
    const deniedPrompt = denied[denied.indexOf('--append-system-prompt') + 1]!;
    expect(deniedPrompt).toBe(
      joinPromptSegments(
        assembleMainPrompt({ planMode: false, intentTools: false, delegate: null, global: '', caveman: null, peer: '', report: '' }),
      ),
    );
    expect(deniedPrompt).not.toContain('计划模式');
    expect(deniedPrompt).not.toContain('方案格式');
    expect(REPLY_PROMPT).toContain('[文件名](路径)');
    expect(REPLY_PROMPT).toContain('```powershell');
    expect(REPLY_PROMPT).not.toMatch(/delegat|subagent|sonnet/i);
    expect(WORK_PROMPT.planNoIntent).toContain('计划模式');
    expect(WORK_PROMPT.planNoIntent).not.toMatch(/cosyee/i);
    // flattenSystemPrompt=true 时换行全部压成空格（Windows .cmd/.bat 兜底）
    const flat = buildArgs('sid', true, { model: 'sonnet', effort: 'low' }, {}, { flattenSystemPrompt: true });
    expect(flat[flat.indexOf('--append-system-prompt') + 1]!).not.toMatch(/[\r\n]/);
  });
  it('权限模式：缺省 / auto 为 bypassPermissions，plan 为 plan；始终带 --permission-prompt-tool stdio', () => {
    const val = (a: string[], f: string) => a[a.indexOf(f) + 1];
    for (const c of [{ model: 'haiku', effort: 'low' }, { model: 'haiku', effort: 'low', permissionMode: 'auto' }] as const) {
      const a = buildArgs('sid', true, c);
      expect(val(a, '--permission-mode')).toBe('bypassPermissions');
      expect(val(a, '--permission-prompt-tool')).toBe('stdio');
    }
    const p = buildArgs('sid', false, { model: 'haiku', effort: 'low', permissionMode: 'plan' });
    expect(val(p, '--permission-mode')).toBe('plan');
    expect(val(p, '--permission-prompt-tool')).toBe('stdio');
    expect(cliPermissionMode('plan')).toBe('plan');
    expect(cliPermissionMode()).toBe('bypassPermissions');
  });
  it('非法 permissionMode 抛错', () => {
    expect(() => validateConfig({ model: 'haiku', effort: 'low', permissionMode: 'yolo' as any })).toThrow();
    expect(() => validateConfig({ model: 'haiku', effort: 'low', permissionMode: 'plan' })).not.toThrow();
    expect(() => validateConfig({ model: 'haiku', effort: 'low', permissionMode: 'auto' })).not.toThrow();
  });
  it('非法配置抛错', () => {
    expect(() => validateConfig({ model: 'a b', effort: 'low' })).toThrow();
    expect(() => validateConfig({ model: 'haiku', effort: 'huge' as any })).toThrow();
    expect(() => validateConfig({ model: 'claude-haiku-5-5', effort: 'max' })).not.toThrow();
  });
});

describe('Runner 回合状态机', () => {
  it('idle 时收到 init 视作新一轮，result 后回 idle 并清空缓冲', () => {
    const { r, log } = make();
    r.handleMessage(init);
    expect(r.status).toBe('running');
    r.handleMessage(asst);
    expect(r.snapshot().events).toHaveLength(2);
    r.handleMessage(result);
    expect(r.status).toBe('idle');
    expect(log.turnEnds).toBe(1);
    expect(r.snapshot().events).toHaveLength(0);
    expect(log.status).toEqual(['running', 'idle']);
    expect(log.events).toHaveLength(3);
  });

  it('空闲时的零散事件（切权限模式的 system/status）照常广播但不进缓冲', () => {
    const { r, log } = make();
    r.handleMessage(init);
    r.handleMessage(result);
    r.handleMessage({ type: 'system', subtype: 'status', status: null, permissionMode: 'plan' });
    expect(r.status).toBe('idle');
    expect(log.events).toHaveLength(3);
    expect(r.snapshot().events).toHaveLength(0);
    // 同时按 CLI 实际模式兜底同步
    expect(log.modes).toEqual(['plan']);
  });

  it('CLI system/status.permissionMode 兜底同步：plan 只触发一次，退出 plan 回 auto', () => {
    const { r, anyR, log } = make();
    r.handleMessage(init);
    const status = (mode: string, extra: Json = {}) => ({ type: 'system', subtype: 'status', status: null, permissionMode: mode, ...extra });
    r.handleMessage(status('plan'));
    expect(anyR.applied.permissionMode).toBe('plan');
    expect(anyR.handoffNoted).toBe(true);
    expect(log.modes).toEqual(['plan']);
    r.handleMessage(status('plan'));
    expect(log.modes).toEqual(['plan']);
    r.handleMessage(status('bypassPermissions'));
    expect(anyR.applied.permissionMode).toBe('auto');
    expect(anyR.handoffNoted).toBe(false);
    expect(log.modes).toEqual(['plan', 'auto']);
    // 已是 auto 时 default / acceptEdits 不再触发
    r.handleMessage(status('default'));
    r.handleMessage(status('acceptEdits'));
    expect(log.modes).toEqual(['plan', 'auto']);
  });

  it('CLI status 同步忽略子代理 status、缺字段的 status 和 set_permission_mode 回显', async () => {
    const { r, anyR, writes, log } = make();
    r.handleMessage(init);
    r.handleMessage({ type: 'system', subtype: 'status', status: null, permissionMode: 'plan', parent_tool_use_id: 'tu_p' });
    r.handleMessage({ type: 'system', subtype: 'status', status: 'compacting' });
    expect(log.modes).toEqual([]);
    // 手动切 plan：请求进行中收到回显不处理，回应后 applied=plan，也不发 onMode
    r.setConfig({ ...cfg, permissionMode: 'plan' });
    await flush();
    expect(writes.at(-1)).toMatchObject({ request: { subtype: 'set_permission_mode', mode: 'plan' } });
    r.handleMessage({ type: 'system', subtype: 'status', status: null, permissionMode: 'plan' });
    expect(log.modes).toEqual([]);
    respond(r, writes, 'set_permission_mode', { mode: 'plan' });
    await flush();
    expect(anyR.applied.permissionMode).toBe('plan');
    expect(anyR.modeRequests).toBe(0);
    // 手动切回 auto：回显 bypassPermissions 同样不处理
    r.setConfig({ ...cfg, permissionMode: 'auto' });
    await flush();
    r.handleMessage({ type: 'system', subtype: 'status', status: null, permissionMode: 'bypassPermissions' });
    respond(r, writes, 'set_permission_mode', { mode: 'bypassPermissions' });
    await flush();
    expect(anyR.applied.permissionMode).toBe('auto');
    expect(log.modes).toEqual([]);
  });

  it('starting 状态下第一个事件切到 running', () => {
    const { r, anyR, log } = make();
    anyR._status = 'starting';
    r.handleMessage(init);
    expect(log.status).toEqual(['running']);
  });

  it('control_response 不当作事件广播，也不改变状态', () => {
    const { r, log } = make();
    r.handleMessage({ type: 'control_response', response: { subtype: 'success', request_id: 'x', response: {} } });
    expect(log.events).toHaveLength(0);
    expect(r.status).toBe('idle');
  });

  it('CLI 其它反向 control_request（hook / mcp 等）统一回错误', () => {
    const { r, writes } = make();
    r.handleMessage({ type: 'control_request', request_id: 'q1', request: { subtype: 'hook_callback' } });
    expect(writes).toHaveLength(1);
    expect(writes[0]!.response).toMatchObject({ subtype: 'error', request_id: 'q1' });
  });

  it('后台任务未完成（awaited）：result 后保持 running，任务结束后续轮再 result 才 idle', () => {
    const { r, log } = make();
    r.handleMessage(init);
    r.handleMessage({ type: 'system', subtype: 'background_tasks_changed', tasks: [{ task_id: 't1', task_type: 'local_agent' }] });
    r.handleMessage(result);
    expect(r.status).toBe('running');
    expect(log.turnEnds).toBe(0);
    // CLI 在子代理完成后自动续轮
    r.handleMessage({ type: 'system', subtype: 'task_notification', task_id: 't1', status: 'completed' });
    r.handleMessage(init);
    r.handleMessage(asst);
    r.handleMessage(result);
    expect(r.status).toBe('idle');
    expect(log.turnEnds).toBe(1);
  });

  it('后台任务 task_started / task_updated 也被跟踪', () => {
    const { r } = make();
    r.handleMessage(init);
    r.handleMessage({ type: 'system', subtype: 'task_started', task_id: 't9', tool_use_id: 'x', task_type: 'local_agent' });
    r.handleMessage(result);
    expect(r.status).toBe('running');
    r.handleMessage({ type: 'system', subtype: 'task_updated', task_id: 't9', patch: { status: 'completed' } });
    r.handleMessage(init);
    r.handleMessage(result);
    expect(r.status).toBe('idle');
  });

  it('后台任务变化通过 onBackgroundTasks 通知（仅计 awaited）；limbo 期间新开轮不丢失未结束的后台任务', () => {
    const counts: number[] = [];
    const { r, anyR } = make();
    anyR.hooks.onBackgroundTasks = (n: number) => counts.push(n);
    r.send('m1', cfg, U1);
    r.handleMessage(init);
    r.handleMessage({ type: 'system', subtype: 'task_started', task_id: 't1', tool_use_id: 'x1', task_type: 'local_agent' });
    expect(counts).toEqual([1]);
    // 后台任务仍在跑时排队发新消息，第 1 轮 result → limbo → 排队消息开第 2 轮
    r.send('m2', cfg, U2, 'later');
    r.handleMessage(result);
    r.handleMessage(life(U2, 'started'));
    r.handleMessage(init);
    // 第 2 轮结束时 t1 仍在跑，不应提前变成 idle
    r.handleMessage(result);
    expect(r.status).toBe('running');
    // t1 结束后通知 0，续轮 result 才 idle
    r.handleMessage({ type: 'system', subtype: 'task_notification', task_id: 't1', status: 'completed' });
    expect(counts).toEqual([1, 0]);
    r.handleMessage(init);
    r.handleMessage(result);
    expect(r.status).toBe('idle');
  });

  it('只剩常驻任务（如 npm run dev）：result 后立即 idle，不触发 onBackgroundTasks，且跨轮保留直到退出', () => {
    const counts: number[] = [];
    const { r, anyR, log } = make();
    anyR.hooks.onBackgroundTasks = (n: number) => counts.push(n);
    r.handleMessage(init);
    r.handleMessage({
      type: 'assistant',
      message: { id: 'm1', content: [{ type: 'tool_use', id: 'tu_dev', name: 'Bash', input: { command: 'npm run dev' } }] },
    });
    r.handleMessage({ type: 'system', subtype: 'task_started', task_id: 'dev1', tool_use_id: 'tu_dev', task_type: 'local_bash' });
    r.handleMessage({ type: 'system', subtype: 'background_tasks_changed', tasks: [{ task_id: 'dev1', task_type: 'local_bash' }] });
    r.handleMessage(result);
    expect(r.status).toBe('idle');
    expect(log.turnEnds).toBe(1);
    expect(counts).toEqual([]);
    // 常驻任务跨轮保留：下一轮 result 依然直接 idle；如果常驻任务退出触发 CLI 自动续轮，idle → running 照常工作
    r.handleMessage(init);
    r.handleMessage(result);
    expect(r.status).toBe('idle');
    expect(log.turnEnds).toBe(2);
    r.handleMessage({ type: 'system', subtype: 'task_notification', task_id: 'dev1', status: 'failed' });
    r.handleMessage(init);
    expect(r.status).toBe('running');
    r.handleMessage(result);
    expect(r.status).toBe('idle');
  });

  it('Bash 有终点命令（如 gh run watch）与 Monitor 归为 awaited：result 后保持 running', () => {
    const counts: number[] = [];
    const { r, anyR } = make();
    anyR.hooks.onBackgroundTasks = (n: number) => counts.push(n);
    r.handleMessage(init);
    r.handleMessage({
      type: 'assistant',
      message: {
        id: 'm1',
        content: [
          { type: 'tool_use', id: 'tu_gh', name: 'Bash', input: { command: 'gh run watch 46124140079 --exit-status' } },
          { type: 'tool_use', id: 'tu_mon', name: 'Monitor', input: { command: 'tail -f app.log' } },
        ],
      },
    });
    // 即使 background_tasks_changed 先到、task_started 后到，也能按 tool_use 正确更新分类
    r.handleMessage({
      type: 'system',
      subtype: 'background_tasks_changed',
      tasks: [{ task_id: 'gh1', task_type: 'local_bash' }],
    });
    r.handleMessage({ type: 'system', subtype: 'task_started', task_id: 'gh1', tool_use_id: 'tu_gh', task_type: 'local_bash' });
    r.handleMessage({ type: 'system', subtype: 'task_started', task_id: 'mon1', tool_use_id: 'tu_mon', task_type: 'local_bash' });
    expect(counts).toEqual([1, 2]);
    r.handleMessage(result);
    expect(r.status).toBe('running');
    r.handleMessage({ type: 'system', subtype: 'task_notification', task_id: 'gh1', status: 'completed' });
    r.handleMessage({ type: 'system', subtype: 'task_notification', task_id: 'mon1', status: 'completed' });
    expect(counts).toEqual([1, 2, 1, 0]);
    r.handleMessage(init);
    r.handleMessage(result);
    expect(r.status).toBe('idle');
  });

  it('混合任务（常驻 + awaited）：awaited 在跑时保持 running，awaited 完成后即使常驻仍在也回 idle', () => {
    const counts: number[] = [];
    const { r, anyR } = make();
    anyR.hooks.onBackgroundTasks = (n: number) => counts.push(n);
    r.handleMessage(init);
    r.handleMessage({
      type: 'assistant',
      message: {
        id: 'm1',
        content: [
          { type: 'tool_use', id: 'tu_dev', name: 'Bash', input: { command: 'pnpm dev' } },
          { type: 'tool_use', id: 'tu_test', name: 'Bash', input: { command: 'pnpm build && pnpm test' } },
        ],
      },
    });
    r.handleMessage({ type: 'system', subtype: 'task_started', task_id: 'dev1', tool_use_id: 'tu_dev', task_type: 'local_bash' });
    r.handleMessage({ type: 'system', subtype: 'task_started', task_id: 'tst1', tool_use_id: 'tu_test', task_type: 'local_bash' });
    expect(counts).toEqual([1]);
    r.handleMessage(result);
    expect(r.status).toBe('running');
    // tst1 结束，只剩 dev1 常驻
    r.handleMessage({ type: 'system', subtype: 'task_notification', task_id: 'tst1', status: 'completed' });
    r.handleMessage({
      type: 'system',
      subtype: 'background_tasks_changed',
      tasks: [{ task_id: 'dev1', task_type: 'local_bash' }],
    });
    expect(counts).toEqual([1, 0]);
    r.handleMessage(init);
    r.handleMessage(result);
    expect(r.status).toBe('idle');
  });

  it('limbo 兜底：后台任务一直没动静，超时后结束本轮', () => {
    vi.useFakeTimers();
    const { r, log } = make({ limboBusyMs: 3000 });
    r.handleMessage(init);
    r.handleMessage({ type: 'system', subtype: 'background_tasks_changed', tasks: [{ task_id: 't1', task_type: 'local_agent' }] });
    r.handleMessage(result);
    vi.advanceTimersByTime(2000);
    expect(r.status).toBe('running');
    // 期间有输出会重新计时
    r.handleMessage({ type: 'system', subtype: 'task_progress', task_id: 't1' });
    vi.advanceTimersByTime(2000);
    expect(r.status).toBe('running');
    vi.advanceTimersByTime(1500);
    expect(r.status).toBe('idle');
    expect(log.turnEnds).toBe(1);
  });

  it('排队的消息：第一个 result 不结束，等 lifecycle started 后第二个 result 才 idle', () => {
    const { r, log } = make();
    r.send('m1', cfg, U1);
    r.send('m2', cfg, U2, 'later'); // 运行中又发了一条
    r.handleMessage(init);
    r.handleMessage(result);
    expect(r.status).toBe('running');
    expect(log.turnEnds).toBe(0);
    r.handleMessage(life(U2, 'started'));
    r.handleMessage(init);
    r.handleMessage(result);
    expect(r.status).toBe('idle');
    expect(log.turnEnds).toBe(1);
  });

  it('interrupt 后的 result（error_during_execution）直接收尾，进程仍然在', () => {
    const { r, anyR, log, writes } = make();
    r.handleMessage(init);
    r.interrupt();
    expect(writes[0]!.request).toEqual({ subtype: 'interrupt' });
    expect(anyR.interrupting).toBe(true);
    r.handleMessage({ type: 'result', subtype: 'error_during_execution' });
    expect(r.status).toBe('idle');
    expect(log.turnEnds).toBe(1);
    expect(r.alive).toBe(true);
    expect(anyR.interrupting).toBe(false);
  });

  it('idle 时 interrupt 无效', () => {
    const { r, writes } = make();
    r.interrupt();
    expect(writes).toHaveLength(0);
  });

  it('有排队消息时 interrupt 不被 limbo 拖住', () => {
    const { r } = make();
    r.send('m1', cfg, U1);
    r.send('m2', cfg, U2, 'later');
    r.send('m3', cfg, U3, 'later');
    r.handleMessage(init);
    r.interrupt();
    r.handleMessage({ type: 'result', subtype: 'error_during_execution' });
    expect(r.status).toBe('idle');
  });
});

describe('Runner 待回应请求（can_use_tool）', () => {
  const ask = (id = 'a1') => ({
    type: 'control_request',
    request_id: id,
    request: {
      subtype: 'can_use_tool',
      tool_name: 'AskUserQuestion',
      tool_use_id: 'toolu_1',
      input: {
        questions: [
          { question: 'Pick?', header: 'H', multiSelect: false, junk: 1, options: [{ label: 'A', description: 'da', x: 1 }, { nolabel: true }] },
          { question: 'bad', options: 'nope' },
          null,
        ],
      },
    },
  });
  const plan = (id = 'p1') => ({
    type: 'control_request',
    request_id: id,
    request: { subtype: 'can_use_tool', tool_name: 'ExitPlanMode', tool_use_id: 'toolu_2', input: { plan: '# P', planFilePath: '/x/p.md' } },
  });
  const resp = (w: Json) => w.response.response as Json;

  it('非交互工具自动放行，原样回传 input', () => {
    const { r, writes, log } = make();
    r.handleMessage({ type: 'control_request', request_id: 'w1', request: { subtype: 'can_use_tool', tool_name: 'Write', input: { file_path: 'a' } } });
    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatchObject({ type: 'control_response', response: { subtype: 'success', request_id: 'w1', response: { behavior: 'allow', updatedInput: { file_path: 'a' } } } });
    expect(r.promptItems()).toEqual([]);
    expect(log.prompts).toHaveLength(0);
  });

  it('AskUserQuestion 成为待回应请求（输入被清洗），并通知 onPrompts', () => {
    const { r, writes, log } = make();
    r.handleMessage(ask());
    expect(writes).toHaveLength(0);
    expect(log.prompts).toHaveLength(1);
    const items = r.promptItems();
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      kind: 'question',
      id: 'a1',
      toolUseId: 'toolu_1',
      questions: [{ question: 'Pick?', header: 'H', multiSelect: false, options: [{ label: 'A', description: 'da' }] }],
    });
    expect(JSON.stringify(items[0])).not.toContain('junk');
  });

  it('回答：写 allow 且 updatedInput 带 answers，清除待回应', () => {
    const { r, writes, log } = make();
    r.handleMessage(ask());
    expect(r.reply('a1', { kind: 'answer', answers: { 'Pick?': 'A' } })).toBe(true);
    expect(resp(writes[0]!)).toMatchObject({ behavior: 'allow', updatedInput: { answers: { 'Pick?': 'A' } } });
    expect(resp(writes[0]!).updatedInput.questions).toHaveLength(3); // 原始输入原样保留
    expect(r.promptItems()).toEqual([]);
    expect(log.prompts.at(-1)).toEqual([]);
    expect(r.reply('a1', { kind: 'skip' })).toBe(false); // 已回应
  });

  it('跳过：写 deny', () => {
    const { r, writes } = make();
    r.handleMessage(ask());
    expect(r.reply('a1', { kind: 'skip' })).toBe(true);
    expect(resp(writes[0]!).behavior).toBe('deny');
    expect(resp(writes[0]!).message).toContain('chose not to answer');
  });

  it('类型不符 / 未知 id / answers 不合法：返回 false 且不写', () => {
    const { r, writes } = make();
    r.handleMessage(ask());
    r.handleMessage(plan());
    expect(r.reply('a1', { kind: 'approve' })).toBe(false);
    expect(r.reply('p1', { kind: 'answer', answers: {} })).toBe(false);
    expect(r.reply('nope', { kind: 'skip' })).toBe(false);
    expect(r.reply('a1', { kind: 'answer', answers: { q: 1 } as any })).toBe(false);
    expect(writes).toHaveLength(0);
    expect(r.promptItems()).toHaveLength(2);
  });

  it('ExitPlanMode 批准：写 allow，再发 set_permission_mode bypassPermissions', async () => {
    const { r, anyR, writes } = make();
    anyR.applied.permissionMode = 'plan';
    anyR.handoffNoted = true;
    r.handleMessage(plan());
    expect(r.promptItems()[0]).toMatchObject({ kind: 'plan', id: 'p1', plan: '# P', planFilePath: '/x/p.md' });
    expect(r.reply('p1', { kind: 'approve' })).toBe(true);
    expect(resp(writes[0]!)).toMatchObject({ behavior: 'allow', updatedInput: { plan: '# P' } });
    expect(anyR.applied.permissionMode).toBe('auto');
    expect(anyR.handoffNoted).toBe(false); // 之后再进计划模式会重新附交接要求
    await flush();
    expect(writes[1]).toMatchObject({ type: 'control_request', request: { subtype: 'set_permission_mode', mode: 'bypassPermissions' } });
    expect(r.promptItems()).toEqual([]);
  });

  it('ExitPlanMode 修改意见：写 deny 带上反馈，不切模式', async () => {
    const { r, writes } = make();
    r.handleMessage(plan());
    expect(r.reply('p1', { kind: 'revise', feedback: ' 加上测试 ' })).toBe(true);
    expect(resp(writes[0]!).behavior).toBe('deny');
    expect(resp(writes[0]!).message).toBe('The user did not approve the plan. Their feedback:\n加上测试');
    r.handleMessage(plan('p2'));
    r.reply('p2', { kind: 'revise', feedback: '  ' });
    expect(resp(writes[1]!).message).toContain('did not approve');
    await flush();
    expect(writes).toHaveLength(2);
  });

  it('ExitPlanMode 修改意见带 @"路径"：提示模型用 Read 读附件', () => {
    const { r, writes } = make();
    r.handleMessage(plan());
    r.reply('p1', { kind: 'revise', feedback: '参考 @"/tmp/a.png"' });
    const msg = resp(writes[0]!).message as string;
    expect(msg.startsWith('The user did not approve the plan. Their feedback:\n参考 @"/tmp/a.png"')).toBe(true);
    expect(msg).toContain('Read tool');
  });

  it('EnterPlanMode PreToolUse 钩子：主线程非 plan 返回 ask；子代理 / 已是 plan / 排空 / 被 gate 停用不返回 ask', () => {
    const { r, anyR, writes } = make();
    const enterHook = (id: string, input: Json = {}) => ({
      type: 'control_request',
      request_id: id,
      request: {
        subtype: 'hook_callback',
        callback_id: 'enter-plan-confirm',
        input: { hook_event_name: 'PreToolUse', tool_name: 'EnterPlanMode', tool_use_id: 'tu_ep', tool_input: {}, ...input },
      },
    });
    // 主线程 auto 模式：返回 ask
    r.handleMessage(enterHook('ep1'));
    expect(resp(writes[0]!)).toMatchObject({
      hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'ask' },
    });
    // 子代理（parent_tool_use_id 非空）：不干预
    r.handleMessage(enterHook('ep2', { parent_tool_use_id: 'tu_parent' }));
    expect(resp(writes[1]!)).toEqual({});
    // 已是 plan 模式：不重复 ask
    anyR.applied.permissionMode = 'plan';
    r.handleMessage(enterHook('ep3'));
    expect(resp(writes[2]!)).toEqual({});
    // 排空中：不返回 ask
    anyR.applied.permissionMode = 'auto';
    anyR._draining = true;
    r.handleMessage(enterHook('ep4'));
    expect(resp(writes[3]!)).toEqual({});
    // gate 停用了 EnterPlanMode：不返回 ask
    anyR._draining = false;
    anyR._startSnapshot = { profileId: 'p0', inputs: {} };
    anyR.liveBaseDeny = ['EnterPlanMode'];
    r.handleMessage(enterHook('ep5'));
    expect(resp(writes[4]!)).toEqual({});
  });

  it('EnterPlanMode can_use_tool 确认：放行、切 applied.permissionMode=plan、附 HANDOFF_BLOCK 并触发 onMode', () => {
    const { r, anyR, writes, log } = make();
    r.handleMessage({
      type: 'control_request',
      request_id: 'ep_ok',
      request: { subtype: 'can_use_tool', tool_name: 'EnterPlanMode', tool_use_id: 'tu_ep1', input: { reason: 'Ready to draft plan' } },
    });
    expect(r.promptItems()[0]).toMatchObject({ kind: 'enterPlan', id: 'ep_ok', toolUseId: 'tu_ep1', reason: 'Ready to draft plan' });
    expect(r.reply('ep_ok', { kind: 'enterPlan' })).toBe(true);
    expect(resp(writes[0]!)).toMatchObject({ behavior: 'allow', updatedInput: { reason: 'Ready to draft plan' } });
    expect(anyR.applied.permissionMode).toBe('plan');
    expect(anyR.handoffNoted).toBe(true);
    expect(log.modes).toEqual(['plan']);
    expect(r.promptItems()).toEqual([]);

    // 同轮 PostToolUse 应把 HANDOFF_BLOCK 作为 additionalContext 送出
    r.handleMessage({
      type: 'control_request',
      request_id: 'post_ep',
      request: { subtype: 'hook_callback', callback_id: 'post-tool-notice', input: { tool_use_id: 'tu_ep1' } },
    });
    expect(resp(writes[1]!).hookSpecificOutput?.additionalContext).toContain(HANDOFF_BLOCK);

    // 已是 plan 模式时再收到 EnterPlanMode can_use_tool 直接放行，不弹确认卡
    r.handleMessage({
      type: 'control_request',
      request_id: 'ep_dup',
      request: { subtype: 'can_use_tool', tool_name: 'EnterPlanMode', tool_use_id: 'tu_ep2', input: {} },
    });
    expect(r.promptItems()).toEqual([]);
    expect(resp(writes[2]!)).toMatchObject({ behavior: 'allow', updatedInput: {} });
  });

  it('EnterPlanMode can_use_tool 拒绝：写 deny 并保持 auto，不发 onMode', () => {
    const { r, anyR, writes, log } = make();
    r.handleMessage({
      type: 'control_request',
      request_id: 'ep_no',
      request: { subtype: 'can_use_tool', tool_name: 'EnterPlanMode', tool_use_id: 'tu_ep3', input: {} },
    });
    expect(r.promptItems()[0]).toMatchObject({ kind: 'enterPlan', id: 'ep_no' });
    expect(r.reply('ep_no', { kind: 'declinePlan' })).toBe(true);
    expect(resp(writes[0]!)).toEqual({
      behavior: 'deny',
      message: 'The user chose not to enter plan mode yet. Continue the discussion in plain text.',
    });
    expect(anyR.applied.permissionMode).not.toBe('plan');
    expect(log.modes).toEqual([]);
    expect(r.promptItems()).toEqual([]);
  });

  it('EnterPlanMode 拒绝时带上主输入框的话：原话随 deny 交给模型，含 @"路径" 时提示自己读', () => {
    const { r, writes, log } = make();
    r.handleMessage({
      type: 'control_request',
      request_id: 'ep_fb',
      request: { subtype: 'can_use_tool', tool_name: 'EnterPlanMode', tool_use_id: 'tu_ep4', input: {} },
    });
    expect(r.reply('ep_fb', { kind: 'declinePlan', feedback: '  还要聊下缓存 @"C:/a.png"  ' })).toBe(true);
    const out = resp(writes[0]!);
    expect(out.behavior).toBe('deny');
    expect(out.message).toContain('wants to keep discussing. Their message:\n还要聊下缓存 @"C:/a.png"');
    expect(out.message).toContain('read them with the Read tool');
    expect(log.modes).toEqual([]);
  });

  it('control_cancel_request 丢掉对应的待回应请求', () => {
    const { r, log } = make();
    r.handleMessage(ask('a1'));
    r.handleMessage(ask('a2'));
    r.handleMessage({ type: 'control_cancel_request', request_id: 'a1' });
    expect(r.promptItems().map((p) => p.id)).toEqual(['a2']);
    expect(log.prompts.at(-1)).toHaveLength(1);
    r.handleMessage({ type: 'control_cancel_request', request_id: 'zzz' }); // 不存在：无通知
    expect(log.prompts).toHaveLength(3);
  });

  it('interrupt 先拒绝所有待回应请求再发中断', () => {
    const { r, writes, log } = make();
    r.handleMessage(init);
    r.handleMessage(ask());
    r.interrupt();
    expect(resp(writes[0]!)).toMatchObject({ behavior: 'deny', message: 'The user interrupted.' });
    expect(writes[1]!.request).toEqual({ subtype: 'interrupt' });
    expect(r.promptItems()).toEqual([]);
    expect(log.prompts.at(-1)).toEqual([]);
  });

  it('回合结束 / 进程退出时清除待回应请求', () => {
    const a = make();
    a.r.handleMessage(init);
    a.r.handleMessage(ask());
    a.r.handleMessage(result);
    expect(a.r.promptItems()).toEqual([]);
    const b = make();
    b.r.handleMessage(ask());
    b.anyR.onClose(1);
    expect(b.r.promptItems()).toEqual([]);
    expect(b.log.prompts.at(-1)).toEqual([]);
  });

  it('配置里的 permissionMode 变化时发 set_permission_mode', async () => {
    const { r, writes } = make();
    r.setConfig({ ...cfg, permissionMode: 'plan' });
    await flush();
    expect(writes[0]).toMatchObject({ type: 'control_request', request: { subtype: 'set_permission_mode', mode: 'plan' } });
    respond(r, writes, 'set_permission_mode', { mode: 'plan' });
    await flush();
    r.setConfig({ ...cfg, permissionMode: 'plan' }); // 没变：不再发
    await flush();
    expect(writes.filter((w) => w.request?.subtype === 'set_permission_mode')).toHaveLength(1);
  });
});

describe('Runner 设置与请求', () => {
  it('get_settings 的 applied 只取四个字段', async () => {
    const { r, log, writes } = make();
    const p = r.refreshSettings();
    const id = writes[0]!.request_id;
    r.handleMessage({
      type: 'control_response',
      response: {
        subtype: 'success',
        request_id: id,
        response: { applied: { model: 'claude-haiku-5-5', effort: 'low', ultracode: false, ultracodeAvailable: false, apiKey: 'secret' }, other: 1 },
      },
    });
    await p;
    expect(log.settings).toEqual([{ model: 'claude-haiku-5-5', effort: 'low', ultracode: false, ultracodeAvailable: false }]);
  });

  it('启动时开启思考摘要：只发 thinking_display，不改思考预算', () => {
    const { anyR, writes } = make();
    anyR.enableThinkingSummaries();
    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatchObject({ type: 'control_request', request: { subtype: 'set_max_thinking_tokens', thinking_display: 'summarized' } });
    expect(writes[0]!.request).not.toHaveProperty('max_thinking_tokens');
  });

  it('旧版 CLI 不支持思考摘要时回错误：静默忽略，不影响后续', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { r, anyR, writes } = make();
    anyR.enableThinkingSummaries();
    r.handleMessage({
      type: 'control_response',
      response: { subtype: 'error', request_id: writes[0]!.request_id, error: 'Unsupported control request subtype', error_code: 'unsupported_request' },
    });
    await new Promise((res) => setTimeout(res, 0));
    expect(warn).toHaveBeenCalledTimes(1);
    expect(r.status).toBe('idle');
    warn.mockRestore();
  });

  it('request 在进程不在时直接失败', async () => {
    const { r, anyR } = make();
    anyR.proc = null;
    await expect(r.request('get_context_usage')).rejects.toThrow();
  });
});

describe('排队消息（steering / follow-up / 撤回 / 立即发送 / 回退）', () => {
  it('空闲时发送：带 uuid、不带 priority，立即发 cosyee_user mode:start，回显与 lifecycle 不转发', async () => {
    const { r, log, writes } = make();
    r.send('hi', cfg, U1, 'later'); // 空闲时 mode 被忽略
    await flush();
    expect(users(log.events)).toEqual([{ type: 'cosyee_user', text: 'hi', at: expect.any(Number), id: U1, mode: 'start' }]);
    const w = writes.find((x) => x.type === 'user')!;
    expect(w.uuid).toBe(U1);
    expect(w).not.toHaveProperty('priority');
    r.handleMessage(life(U1, 'queued'));
    r.handleMessage(life(U1, 'started'));
    r.handleMessage(init);
    r.handleMessage(echo(U1, 'hi'));
    expect(log.events.map((e) => e.type)).toEqual(['cosyee_user', 'system']);
    expect(log.queues).toEqual([]);
  });

  it('expandText 只改写给 CLI 的文字：界面与排队用原文，系统通知不改写，改写出错发原文', async () => {
    const run = async (fn: (t: string) => string) => {
      const { r, log, writes } = make({}, fn);
      r.send('开轮', cfg, U1);
      r.send('插话', cfg, U2);
      r.inject('通知', cfg);
      await flush();
      expect(users(log.events).map((e) => e.text)).toEqual(['开轮']);
      expect(log.queues.at(-1)!.map((q) => q.text)).toEqual(['插话']);
      return writes.filter((w) => w.type === 'user').map((w) => w.message.content[0].text);
    };
    expect(await run((t) => `${t}+`)).toEqual(['开轮+', '插话+', '通知']);
    expect(await run(() => { throw new Error('x'); })).toEqual(['开轮', '插话', '通知']);
  });

  it('计划模式：只在进入后的第一条消息末尾附交接要求，界面 / 排队 / 注入用原文；离开后再进入重新附', async () => {
    const plan = { ...cfg, permissionMode: 'plan' } as const;
    const { r, anyR, log, writes } = make();
    const sent = () => writes.filter((w) => w.type === 'user').map((w) => w.message.content[0].text);
    // 已处于对应模式（不触发 set_permission_mode，假进程不回控制请求）
    anyR.applied.permissionMode = 'plan';
    r.send('规划', plan, U1);
    r.send('补充', plan, U2);
    r.inject('通知', plan);
    await flush();
    expect(sent()).toEqual([appendHandoff('规划'), '补充', '通知']);
    expect(users(log.events).map((e) => e.text)).toEqual(['规划']);
    expect(log.queues.at(-1)!.map((q) => q.text)).toEqual(['补充']);
    // auto 不附，并且清掉标记：再进计划模式重新附
    anyR.applied.permissionMode = 'auto';
    r.send('执行', cfg, U3);
    await flush();
    anyR.applied.permissionMode = 'plan';
    r.send('再规划', plan, '44444444-4444-4444-8444-444444444444');
    await flush();
    expect(sent().slice(3)).toEqual(['执行', appendHandoff('再规划')]);
  });

  it('运行中发送：写入带 priority（缺省 next），进排队列表，不发 cosyee_user', async () => {
    const { r, log, writes } = make();
    r.send('m1', cfg, U1);
    r.handleMessage(init);
    r.send('m2', cfg, U2);
    r.send('m3', cfg, U3, 'later');
    await flush();
    const ws = writes.filter((x) => x.type === 'user');
    expect(ws.map((x) => [x.uuid, x.priority])).toEqual([[U1, undefined], [U2, 'next'], [U3, 'later']]);
    expect(users(log.events)).toHaveLength(1);
    expect(r.queueItems().map((q) => [q.id, q.text, q.mode])).toEqual([[U2, 'm2', 'next'], [U3, 'm3', 'later']]);
    expect(log.queues).toHaveLength(2);
  });

  it('A steering：回显时发 cosyee_user mode:next，lifecycle 移出队列，一个 result 后 idle', () => {
    const [u1, u2] = sentUuids('queue-a') as [string, string];
    const { r, log } = make();
    r.send('M1', cfg, u1);
    r.send('M2 steer', cfg, u2, 'next');
    expect(r.queueItems()).toHaveLength(1);
    let userAtEcho = -1;
    for (const m of fixture('queue-a')) {
      r.handleMessage(m);
      if (m.type === 'user' && m.isReplay && m.uuid === u2) userAtEcho = users(log.events).length;
    }
    expect(userAtEcho).toBe(2); // 回显那一刻就发出了
    const us = users(log.events);
    expect(us.map((u) => [u.text, u.id, u.mode])).toEqual([['M1', u1, 'start'], ['M2 steer', u2, 'next']]);
    expect(log.events.some((e) => e.type === 'command_lifecycle' || e.isReplay)).toBe(false);
    expect(r.queueItems()).toEqual([]);
    expect(log.queues.at(-1)).toEqual([]);
    expect(log.events.filter((e) => e.type === 'result')).toHaveLength(1);
    expect(r.status).toBe('idle');
    expect(log.turnEnds).toBe(1);
    expect(log.status).toEqual(['running', 'idle']);
  });

  it('B follow-up：两个 result 之间不回 idle，started 时发 cosyee_user mode:later 并开新一轮', () => {
    const [u1, u2] = sentUuids('queue-b') as [string, string];
    const { r, log } = make();
    r.send('M1', cfg, u1);
    r.send('M2 later', cfg, u2, 'later');
    const frames = fixture('queue-b');
    const firstResult = frames.findIndex((m) => m.type === 'result');
    for (const m of frames.slice(0, firstResult + 1)) r.handleMessage(m);
    expect(r.status).toBe('running');
    expect(log.turnEnds).toBe(0);
    expect(r.queueItems().map((q) => q.id)).toEqual([u2]);
    for (const m of frames.slice(firstResult + 1)) {
      r.handleMessage(m);
      if (m.type === 'command_lifecycle' && m.state === 'started') {
        // 第二轮开始：缓冲已清空，只剩 cosyee_user
        expect(r.snapshot().events.map((e: any) => e.type)).toEqual(['cosyee_user']);
      }
    }
    expect(users(log.events).map((u) => [u.id, u.mode])).toEqual([[u1, 'start'], [u2, 'later']]);
    expect(log.status).toEqual(['running', 'idle']);
    expect(log.turnEnds).toBe(1);
    expect(r.queueItems()).toEqual([]);
  });

  it('started 之后到的回显不会重复发 cosyee_user', () => {
    const { r, log } = make();
    r.send('M1', cfg, U1);
    r.send('M2', cfg, U2, 'later');
    r.handleMessage(init);
    r.handleMessage(result);
    r.handleMessage(life(U2, 'started'));
    r.handleMessage(init);
    r.handleMessage(echo(U2, 'M2'));
    expect(users(log.events)).toHaveLength(2);
  });

  it('source:system 在空闲开轮与运行中排队开始执行时都会带入 cosyee_user，普通用户消息不带', async () => {
    const { r, log } = make();
    // 1. 空闲开轮带 source: 'system'
    r.send('【自动重试】继续', cfg, U1, undefined, undefined, 'system');
    await flush();
    expect(users(log.events)[0]).toMatchObject({ type: 'cosyee_user', text: '【自动重试】继续', id: U1, mode: 'start', source: 'system' });

    // 2. 运行中排队：一条普通用户消息、一条 system 消息
    r.handleMessage(init);
    r.send('用户补充', cfg, U2, 'next');
    r.send('系统通知', cfg, U3, 'later', undefined, 'system');
    expect(r.queueItems().map((q) => q.id)).toEqual([U2, U3]);
    expect(r.queueItems().every((q) => !('source' in q))).toBe(true);

    // steering 回显触发：普通用户消息不带 source
    r.handleMessage(echo(U2, '用户补充'));
    const u2Ev = users(log.events).find((e) => e.id === U2)!;
    expect(u2Ev).toMatchObject({ type: 'cosyee_user', text: '用户补充', id: U2, mode: 'next' });
    expect('source' in u2Ev).toBe(false);

    // follow-up started 触发：system 排队消息带 source: 'system'
    r.handleMessage(result);
    r.handleMessage(life(U3, 'started'));
    const u3Ev = users(log.events).find((e) => e.id === U3)!;
    expect(u3Ev).toMatchObject({ type: 'cosyee_user', text: '系统通知', id: U3, mode: 'later', source: 'system' });
  });

  it('D 撤回：cancel_async_message 成功返回原文，队列移除，随后 result 直接 idle', async () => {
    const [u1, u2] = sentUuids('queue-d') as [string, string];
    const { r, log, writes } = make();
    r.send('M1', cfg, u1);
    r.send('M2 later', cfg, u2, 'later');
    const frames = fixture('queue-d');
    const cancelledAt = frames.findIndex((m) => m.type === 'command_lifecycle' && m.state === 'cancelled');
    for (const m of frames.slice(0, cancelledAt - 1)) r.handleMessage(m); // 到 queued(M2) 之前
    r.handleMessage(frames[cancelledAt - 1]!); // queued(M2)
    expect(r.queueItems()).toHaveLength(1);
    const p = r.cancelQueued(u2);
    await flush();
    expect(writes.at(-1)!.request).toEqual({ subtype: 'cancel_async_message', message_uuid: u2 });
    r.handleMessage(frames[cancelledAt]!); // cancelled（先于 control_response）
    expect(r.queueItems()).toEqual([]);
    respond(r, writes, 'cancel_async_message', { cancelled: true, message_uuid: u2 });
    expect(await p).toEqual({ ok: true, text: 'M2 later' });
    for (const m of frames.slice(cancelledAt + 1)) {
      if (m.type === 'control_response') continue; // 已手动回复
      r.handleMessage(m);
    }
    expect(users(log.events)).toHaveLength(1);
    expect(r.status).toBe('idle');
    expect(log.queues.at(-1)).toEqual([]);
  });

  it('撤回失败（cancelled:false）：ok:false，队列不变', async () => {
    const { r, writes } = make();
    r.send('M1', cfg, U1);
    r.send('M2', cfg, U2, 'later');
    const p = r.cancelQueued(U2);
    await flush();
    respond(r, writes, 'cancel_async_message', { cancelled: false });
    expect(await p).toEqual({ ok: false });
    expect(r.queueItems()).toHaveLength(1);
  });

  it('只剩被撤回的消息在等续轮时（limbo），撤回后本轮收尾', () => {
    const { r, log } = make();
    r.send('M1', cfg, U1);
    r.send('M2', cfg, U2, 'later');
    r.handleMessage(init);
    r.handleMessage(result);
    expect(r.status).toBe('running');
    r.handleMessage(life(U2, 'cancelled'));
    expect(r.status).toBe('idle');
    expect(log.turnEnds).toBe(1);
  });

  it('E send_now：发 interrupt{send_now}，被中断的 result 不当错误，下一轮 cosyee_user 发出', async () => {
    const [u1, u2] = sentUuids('queue-e') as [string, string];
    const { r, log, writes } = make();
    r.send('M1', cfg, u1);
    r.send('M2 now', cfg, u2, 'later');
    const frames = fixture('queue-e');
    const ctl = frames.findIndex((m) => m.type === 'control_response');
    for (const m of frames.slice(0, ctl)) r.handleMessage(m);
    const p = r.sendNow(u2);
    await flush();
    expect(writes.at(-1)!.request).toEqual({ subtype: 'interrupt', send_now: true, message_uuid: u2 });
    respond(r, writes, 'interrupt', { still_queued: [u2], send_now: 'stopped' });
    expect(await p).toEqual({ ok: true, state: 'stopped' });
    const abortedAt = frames.findIndex((m) => m.type === 'result');
    for (const m of frames.slice(ctl + 1, abortedAt + 1)) r.handleMessage(m);
    // 被中断那一轮的 result：转发给前端，但状态仍是 running（下一轮紧接着开始），也没有 error
    const res = log.events.find((e) => e.type === 'result')!;
    expect(res.terminal_reason).toBe('aborted_tools');
    expect(r.status).toBe('running');
    expect(log.turnEnds).toBe(0);
    expect(r.queueItems()).toHaveLength(1);
    for (const m of frames.slice(abortedAt + 1)) {
      if (m.type === 'control_response') continue;
      r.handleMessage(m);
    }
    expect(users(log.events).map((u) => [u.id, u.mode])).toEqual([[u1, 'start'], [u2, 'later']]);
    expect(log.status).toEqual(['running', 'idle']);
    expect(log.status).not.toContain('error');
    expect(log.turnEnds).toBe(1);
    expect(r.queueItems()).toEqual([]);
  });

  it('send_now 时消息已不在排队：nothing_waiting → ok:false', async () => {
    const { r, writes } = make();
    const p = r.sendNow(U2);
    await flush();
    respond(r, writes, 'interrupt', { still_queued: [], send_now: 'nothing_waiting' });
    expect(await p).toEqual({ ok: false, state: 'nothing_waiting' });
  });

  it('rewind 执行中：带 interrupt_if_running，中断 result 直接收尾，成功后清空排队列表', async () => {
    const { r, log, writes } = make();
    r.send('M1', cfg, U1);
    r.send('M2', cfg, U2, 'later');
    r.handleMessage(init);
    const p = r.rewind(U1);
    await flush();
    expect(writes.at(-1)!.request).toEqual({ subtype: 'rewind_conversation', target_message_uuid: U1, interrupt_if_running: true });
    // 中断序列先于响应到达；排队里还有 M2，但回退要中断一切，不等续轮
    r.handleMessage({ type: 'result', subtype: 'error_during_execution', terminal_reason: 'aborted_tools', is_error: true });
    expect(r.status).toBe('idle');
    respond(r, writes, 'rewind_conversation', { rewound: true, targetMessageUuid: U1, prefillText: 'M1' });
    expect(await p).toMatchObject({ rewound: true, prefillText: 'M1' });
    expect(r.queueItems()).toEqual([]);
    expect(log.turnEnds).toBe(1);
  });

  it('rewind 空闲时：不带 interrupt_if_running；失败返回内层错误', async () => {
    const { r, writes } = make();
    const p = r.rewind(U1);
    await flush();
    expect(writes.at(-1)!.request).toEqual({ subtype: 'rewind_conversation', target_message_uuid: U1 });
    respond(r, writes, 'rewind_conversation', { rewound: false, error: 'target not found', reason: 'target_not_found' });
    expect(await p).toMatchObject({ rewound: false, reason: 'target_not_found' });
  });

  it('进程退出时清空排队列表', () => {
    const { r, anyR, log } = make();
    r.send('M1', cfg, U1);
    r.send('M2', cfg, U2, 'later');
    anyR.onClose(1, undefined);
    expect(r.queueItems()).toEqual([]);
    expect(log.queues.at(-1)).toEqual([]);
  });
});

describe('子代理默认模型 / 强度（PreToolUse hook）', () => {
  const hook = (tool_input: Json, callback_id = 'agent-defaults') => ({
    type: 'control_request', request_id: 'h1',
    request: { subtype: 'hook_callback', callback_id, input: { hook_event_name: 'PreToolUse', tool_name: 'Agent', tool_use_id: 'toolu_a', tool_input } },
  });
  const run = (tool_input: Json, d: Json | null = { native: { model: 'sonnet', effort: 'medium' } }) => {
    const { r, anyR, writes, log } = make();
    anyR.accountDir = path.join(os.tmpdir(), 'cosyee-runner-test-no-agents');
    anyR.agentDefaults = () => d;
    r.handleMessage(hook(tool_input));
    expect(writes[0]).toMatchObject({ type: 'control_response', response: { subtype: 'success', request_id: 'h1' } });
    return { res: writes[0]!.response.response, events: log.events.filter((e) => e.subtype === 'cosyee_agent_params') };
  };
  it('没写的补上，点名的不动，不带 permissionDecision；并告诉前端实际值', () => {
    const a = run({ description: 'd', prompt: 'p', subagent_type: 'Explore' });
    expect(a.res).toEqual({ hookSpecificOutput: { hookEventName: 'PreToolUse', updatedInput: { description: 'd', prompt: 'p', subagent_type: 'Explore', model: 'sonnet', effort: 'medium' } } });
    expect(a.events).toEqual([{ type: 'system', subtype: 'cosyee_agent_params', tool_use_id: 'toolu_a', model: 'sonnet', effort: 'medium' }]);
    const b = run({ prompt: 'p', model: 'opus', effort: 'max' });
    expect(b.res.hookSpecificOutput.updatedInput).toEqual({ prompt: 'p', model: 'opus', effort: 'max' });
  });
  it('fork / 没有配置：不介入；只配了强度就只补强度', () => {
    expect(run({ prompt: 'p', subagent_type: 'fork' })).toEqual({ res: {}, events: [] });
    expect(run({ prompt: 'p' }, null)).toEqual({ res: {}, events: [] });
    expect(run({ prompt: 'p' }, { native: { effort: 'low' } }).res.hookSpecificOutput.updatedInput).toEqual({ prompt: 'p', effort: 'low' });
  });
  it('SessionStart(compact)：有委派状态就作为 additionalContext 返回，没有则不介入', () => {
    const compact = { type: 'control_request', request_id: 'c1', request: { subtype: 'hook_callback', callback_id: 'delegate-compact', input: { hook_event_name: 'SessionStart', source: 'compact' } } };
    const a = make();
    a.anyR.mcp = {};
    a.anyR.delegateJobs = { compactNote: () => 'NOTE' };
    a.r.handleMessage(compact);
    expect(a.writes[0]).toEqual({ type: 'control_response', response: { subtype: 'success', request_id: 'c1', response: { hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: 'NOTE' } } } });
    const b = make();
    b.anyR.mcp = {};
    b.anyR.delegateJobs = { compactNote: () => null };
    b.r.handleMessage(compact);
    expect(b.writes[0]!.response.response).toEqual({});
  });
  it('SessionStart(compact)：计划模式下补交接要求（没有委派也注册、也补），和委派状态用空行连接', () => {
    const compact = { type: 'control_request', request_id: 'c1', request: { subtype: 'hook_callback', callback_id: 'delegate-compact', input: { hook_event_name: 'SessionStart', source: 'compact' } } };
    const ctx = (w: Json) => w.response.response.hookSpecificOutput?.additionalContext;
    const a = make();
    a.anyR.applied.permissionMode = 'plan';
    a.r.handleMessage(compact);
    expect(ctx(a.writes[0]!)).toBe(HANDOFF_BLOCK);
    const b = make();
    b.anyR.mcp = {};
    b.anyR.delegateJobs = { compactNote: () => 'NOTE' };
    b.anyR.applied.permissionMode = 'plan';
    b.r.handleMessage(compact);
    expect(ctx(b.writes[0]!)).toBe(`NOTE

${HANDOFF_BLOCK}`);
    const c = make();
    c.r.handleMessage(compact);
    expect(c.writes[0]!.response.response).toEqual({});
  });
  it('不认识的 hook 回错误', () => {
    const { r, writes } = make();
    r.handleMessage(hook({}, 'other'));
    expect(writes[0]).toMatchObject({ response: { subtype: 'error', request_id: 'h1' } });
  });

  it('PreToolUse gate / UserPromptSubmit / PostToolUse / liveApply(E6) / request_compaction / canReset', async () => {
    const { CompactAdvisor } = await import('./claude/compactAdvisor.js');
    const { PLAN_APPROVED_NOTE } = await import('./claude/notices.js');
    const { CosyeeMcp, REQUEST_COMPACTION_TOOL } = await import('./delegate/mcp.js');
    let now = 1000;
    const advisor = new CompactAdvisor({
      limits: () => ({ autoAt: 100_000, window: 200_000 }),
      now: () => now,
    });
    const { r, anyR, writes } = make();
    anyR.advisor = advisor;
    anyR.now = () => now;
    const { captureInputs } = await import('./claude/startInputs.js');
    // 模拟 native 启动快照 + init.tools
    anyR.startBaseDeny = ['Read'];
    anyR.startMode = 'native';
    anyR.startDelegatePrompt = '';
    anyR.liveMode = 'native';
    anyR.liveBaseDeny = ['Read'];
    anyR.desiredBaseDeny = ['Read'];
    anyR.desiredMode = 'native';
    anyR.desiredDelegatePrompt = '';
    anyR._startSnapshot = { profileId: 'p0', inputs: captureInputs(anyR.startInputSources()) };
    anyR.setAnnounced({ mode: 'native', deny: ['Read'], disabledAgents: [], delegatePromptSent: false });
    r.handleMessage({ type: 'system', subtype: 'init', tools: ['Bash', 'WebFetch', 'Agent'] });
    expect(r.wireTools?.has('WebFetch')).toBe(true);

    // 1. liveApply：运行中停用 WebFetch（在 wire 上）+ 尝试放开启动时停用的 Read（不在 wire 上）
    anyR.request = async () => ({});
    now = 2000;
    await r.liveApply(['WebFetch'], 'p1');
    expect(r.liveDisabled).toEqual(['WebFetch']);
    expect(r.resetPending).toBe(true);
    expect(r.liveChangedAt).toBe(2000);
    expect(r.profileId).toBe('p1');

    // PreToolUse gate 拦截 WebFetch 并返回清晰英文理由
    writes.length = 0;
    r.handleMessage({
      type: 'control_request',
      request_id: 'g1',
      request: { subtype: 'hook_callback', callback_id: 'tool-gate', input: { tool_name: 'WebFetch', tool_input: {} } },
    });
    expect(writes[0]?.response.response.hookSpecificOutput).toMatchObject({
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: 'WebFetch is disabled in this session.',
    });

    // UserPromptSubmit 附带增量变更通知（只提 WebFetch 停用，不提不在 wire 上的 Read）
    writes.length = 0;
    r.handleMessage({
      type: 'control_request',
      request_id: 'p1',
      request: { subtype: 'hook_callback', callback_id: 'prompt-notice', input: {} },
    });
    const promptCtx = writes[0]?.response.response.hookSpecificOutput?.additionalContext as string;
    expect(promptCtx).toContain('WebFetch');
    expect(promptCtx).not.toContain('Read');

    // 2. 跨过压缩提醒阈值 + 计划批准提示 → 子代理 PostToolUse 不触发，主线程 PostToolUse 触发
    r.handleMessage({
      type: 'assistant',
      parent_tool_use_id: 'sub_parent',
      message: { content: [{ type: 'tool_use', id: 'tu_sub', name: 'Bash', input: {} }], usage: { input_tokens: 90_000 } },
    });
    expect(advisor.used).toBe(0); // 子代理 usage 不计入主线程
    r.handleMessage({
      type: 'assistant',
      message: { content: [{ type: 'tool_use', id: 'tu_main', name: 'Bash', input: {} }], usage: { input_tokens: 70_000 } },
    });
    expect(advisor.used).toBe(70_000);
    anyR.pendingNotes.push(PLAN_APPROVED_NOTE);

    writes.length = 0;
    r.handleMessage({
      type: 'control_request',
      request_id: 'pt_sub',
      request: { subtype: 'hook_callback', callback_id: 'post-tool-notice', input: { tool_use_id: 'tu_sub' } },
    });
    expect(writes[0]?.response.response).toEqual({});

    writes.length = 0;
    r.handleMessage({
      type: 'control_request',
      request_id: 'pt_main',
      request: { subtype: 'hook_callback', callback_id: 'post-tool-notice', input: { tool_use_id: 'tu_main' } },
    });
    const postCtx = writes[0]?.response.response.hookSpecificOutput?.additionalContext as string;
    expect(postCtx).toContain('request_compaction');
    expect(postCtx).toContain(PLAN_APPROVED_NOTE);

    // 3. CosyeeMcp extra request_compaction：拒绝子代理、接受主线程
    const mcp = new CosyeeMcp({
      jobs: new DelegateJobs(),
      ctx: () => { throw new Error('no backend'); },
      extra: [
        {
          def: REQUEST_COMPACTION_TOOL,
          call: async (args, meta) => {
            const tu = meta.toolUseId ? anyR.toolUses.get(meta.toolUseId) : undefined;
            if (tu && !tu.mainThread) return { content: [{ type: 'text', text: 'main only' }], isError: true };
            advisor.request(String(args.focus ?? ''));
            return { content: [{ type: 'text', text: 'Compaction scheduled. End your turn now with a one-line status.' }] };
          },
        },
      ],
    });
    const subCall = await mcp.handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'request_compaction', arguments: { focus: 'f' }, _meta: { 'claudecode/toolUseId': 'tu_sub' } } });
    expect(subCall.result.isError).toBe(true);
    expect(advisor.requested).toBe(false);

    const mainCall = await mcp.handle({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'request_compaction', arguments: { focus: 'keep goal' }, _meta: { 'claudecode/toolUseId': 'tu_main' } } });
    expect(mainCall.result.isError).toBeUndefined();
    expect(advisor.takeRequest()).toBe('keep goal');

    // 4. compact_boundary 更新 compactedAt 并清空 advisor；canReset 检查 status === 'idle' 和 tasks.size（含常驻任务）
    now = 3000;
    r.handleMessage({ type: 'system', subtype: 'compact_boundary' });
    expect(r.compactedAt).toBe(3000);
    expect(r.canReset()).toBe(false); // 仍在 running
    r.handleMessage({ type: 'result', subtype: 'success' });
    expect(r.canReset()).toBe(true);
    r.handleMessage({ type: 'system', subtype: 'task_started', task_id: 'bg1', task_type: 'local_bash' });
    expect(r.canReset()).toBe(false);
    r.handleMessage({ type: 'system', subtype: 'task_notification', task_id: 'bg1' });
    expect(r.canReset()).toBe(true);

    // 5. send 支持 origin 字段
    const { r: r2, log: log2 } = make();
    r2.send('/compact focus', cfg, U1, undefined, 'compact-request');
    expect(log2.events[0]).toMatchObject({ type: 'cosyee_user', origin: 'compact-request' });
  });
});

describe('delegate（cosyee MCP）', () => {
  it('buildArgs delegate：带 --mcp-config 与追加提示词；delegatePrompt 为 null 时只挂 MCP 不加委派提示词；默认不带', () => {
    const full = delegatePrompt(new Set(['research', 'verify', 'implement']));
    const baseWithIntent = joinPromptSegments(
      assembleMainPrompt({ planMode: true, intentTools: true, delegate: null, global: '', caveman: null, peer: '', report: '' }),
    );
    const a = buildArgs('sid', true, cfg, {}, { delegate: true });
    expect(JSON.parse(a[a.indexOf('--mcp-config') + 1]!)).toEqual({ mcpServers: { cosyee: { type: 'sdk', name: 'cosyee' } } });
    const p = a[a.indexOf('--append-system-prompt') + 1]!;
    expect(p).toBe(`${baseWithIntent}\n\n${full}`);
    const b = buildArgs('sid', true, cfg, {}, { delegate: true, delegatePrompt: null });
    expect(b).toContain('--mcp-config');
    expect(b[b.indexOf('--append-system-prompt') + 1]).toBe(baseWithIntent);
    expect(buildArgs('sid', true, cfg)).not.toContain('--mcp-config');
  });
  it('delegatePrompt：按启用类型生成中文分工句，无禁止词', () => {
    const full = delegatePrompt(new Set(['research', 'verify', 'implement']));
    expect(full).toContain('【委派】');
    expect(full).toContain('mcp__cosyee__delegate');
    expect(full).toContain(
      '- 分派：主动用 mcp__cosyee__delegate；调研派 research，运行检查派 verify，改动派 implement；派 implement 前把 research 的 file:line 结论写进任务；互不依赖的并行。',
    );
    expect(full).toContain('ui-design skill');
    expect(full).not.toMatch(/Antigravity|Gemini|\bagy\b|Claude|subagent|sonnet|opus|haiku|effort/i);
    expect(full).not.toMatch(/delegate_(result|stop|status|agents)|result_id|conversation_id|background/);
    expect(buildArgs('sid', true, cfg, {}, { delegate: true }).join(' ').length).toBeLessThan(8191);

    const noResearch = delegatePrompt(new Set(['verify', 'implement']));
    expect(noResearch).toContain('运行检查派 verify，改动派 implement；互不依赖的并行。');
    expect(noResearch).not.toContain('派 implement 前');

    const noImpl = delegatePrompt(new Set(['research', 'verify']));
    expect(noImpl).toContain('调研派 research，运行检查派 verify；互不依赖的并行。');
    expect(noImpl).not.toContain('派 implement 前');

    const onlyImpl = delegatePrompt(new Set(['implement']));
    expect(onlyImpl).toContain('改动派 implement；互不依赖的并行。');
    expect(onlyImpl).not.toContain('派 implement 前');

    const none = delegatePrompt(new Set());
    expect(none).toContain('- 分派：主动用 mcp__cosyee__delegate；互不依赖的并行。');
    expect(none).not.toContain('调研派 research');
    expect(none).not.toContain('派 implement 前');
  });
  it('委派模式下关闭 research 后 desiredDelegatePrompt 变化触发 resetPending', async () => {
    let delegateDisabled: string[] = [];
    const { r, anyR } = make();
    const okBackend = { id: 'claude', label: 'claude', available: () => true };
    anyR.backends = { claude: okBackend };
    anyR.subagents = () => ({
      mode: 'delegate',
      native: { model: 'sonnet', effort: 'medium' },
      delegate: { default: { backend: 'claude', group: 'claude', model: null, effort: null } },
    });
    anyR.disabledAgents = (m: string) => (m === 'delegate' ? delegateDisabled : []);
    anyR.request = async () => ({});
    const { captureInputs } = await import('./claude/startInputs.js');
    const startPrompt = delegatePrompt(new Set(['research', 'verify', 'implement']));
    anyR.startBaseDeny = [];
    anyR.startMode = 'delegate';
    anyR.startDelegatePrompt = startPrompt;
    anyR.liveMode = 'delegate';
    anyR.desiredBaseDeny = [];
    anyR.desiredMode = 'delegate';
    anyR.desiredDelegatePrompt = startPrompt;
    anyR._startSnapshot = { profileId: 'p0', inputs: captureInputs(anyR.startInputSources()) };
    expect(r.resetPending).toBe(false);

    delegateDisabled = ['research'];
    await r.liveApply([], 'p1');
    expect(r.resetPending).toBe(true);
    expect(anyR.desiredDelegatePrompt).toBe(delegatePrompt(new Set(['verify', 'implement'])));
  });

  it('buildArgs 拼接 globalPrompt；未传或空串时保持原样', () => {
    const cfg = { model: 'sonnet', effort: 'medium' } as const;
    const baseExpected = joinPromptSegments(
      assembleMainPrompt({ planMode: true, intentTools: false, delegate: null, global: '', caveman: null, peer: '', report: '' }),
    );
    const base = buildArgs('sid', true, cfg);
    expect(base[base.indexOf('--append-system-prompt') + 1]).toBe(baseExpected);

    const withGlobal = buildArgs('sid', true, cfg, {}, { globalPrompt: '【用户偏好】\n- 简洁回复' });
    expect(withGlobal[withGlobal.indexOf('--append-system-prompt') + 1]).toBe(`${baseExpected}\n\n【用户偏好】\n- 简洁回复`);

    const delSet = new Set(['research']);
    const baseWithIntent = joinPromptSegments(
      assembleMainPrompt({ planMode: true, intentTools: true, delegate: null, global: '', caveman: null, peer: '', report: '' }),
    );
    const withBoth = buildArgs('sid', true, cfg, {}, { delegate: true, delegatePrompt: { enabled: delSet, template: guidanceTemplate() }, globalPrompt: 'GLOB' });
    expect(withBoth[withBoth.indexOf('--append-system-prompt') + 1]).toBe(
      `${baseWithIntent}\n\n${delegatePrompt(delSet)}\n\nGLOB`,
    );

    const withEmpty = buildArgs('sid', true, cfg, {}, { globalPrompt: '' });
    expect(withEmpty[withEmpty.indexOf('--append-system-prompt') + 1]).toBe(baseExpected);
  });

  it('buildArgs 拼接 caveman：关闭/null 不追加，lite/full 并入【回复】块', async () => {
    const { cavemanLine } = await import('./toolkit/caveman.js');
    const cfg = { model: 'sonnet', effort: 'medium' } as const;
    const baseExpected = joinPromptSegments(
      assembleMainPrompt({ planMode: true, intentTools: false, delegate: null, global: '', caveman: null, peer: '', report: '' }),
    );
    const off = buildArgs('sid', true, cfg, {}, { caveman: null });
    expect(off[off.indexOf('--append-system-prompt') + 1]).toBe(baseExpected);

    const lite = buildArgs('sid', true, cfg, {}, { globalPrompt: 'GLOB', caveman: 'lite' });
    const litePrompt = lite[lite.indexOf('--append-system-prompt') + 1]!;
    expect(litePrompt).toContain(`${REPLY_PROMPT}\n${cavemanLine('lite')}`);
    expect(litePrompt.endsWith('\n\nGLOB')).toBe(true);

    const full = buildArgs('sid', true, cfg, {}, { caveman: 'full' });
    expect(full[full.indexOf('--append-system-prompt') + 1]).toContain(`${REPLY_PROMPT}\n${cavemanLine('full')}`);
  });

  it('buildArgs 拼接 peerPrompt：空串不追加，非空追加在用户偏好之后', () => {
    const cfg = { model: 'sonnet', effort: 'medium' } as const;
    const baseExpected = joinPromptSegments(
      assembleMainPrompt({ planMode: true, intentTools: false, delegate: null, global: '', caveman: null, peer: '', report: '' }),
    );
    const off = buildArgs('sid', true, cfg, {}, { peerPrompt: '' });
    expect(off[off.indexOf('--append-system-prompt') + 1]).toBe(baseExpected);

    const peerText = '本会话的消息来自 mac-a 上的 agent 委派，不是本机用户直接输入；你每一轮的最后一条回复会自动作为结果送回对方，请在结尾给出完整结论。';
    const on = buildArgs('sid', true, cfg, {}, { globalPrompt: 'GLOB', caveman: 'lite', peerPrompt: peerText });
    expect(on[on.indexOf('--append-system-prompt') + 1]).toBe(
      joinPromptSegments(
        assembleMainPrompt({ planMode: true, intentTools: false, delegate: null, global: 'GLOB', caveman: 'lite', peer: peerText, report: '' }),
      ),
    );
  });

  it('global.md 改动后 resetPending 为真，markInputsChanged 更新 liveChangedAt', async () => {
    const { captureInputs } = await import('./claude/startInputs.js');
    const { setUserAssetsRoot } = await import('./evolve/userAssets.js');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-global-'));
    try {
      setUserAssetsRoot(dir);
      let now = 1000;
      const { r, anyR } = make();
      anyR.now = () => now;
      anyR.startBaseDeny = [];
      anyR.startMode = 'native';
      anyR.startDelegatePrompt = '';
      anyR.desiredBaseDeny = [];
      anyR.desiredMode = 'native';
      anyR.desiredDelegatePrompt = '';
      anyR._startSnapshot = { profileId: 'p0', inputs: captureInputs(anyR.startInputSources()) };
      expect(r.resetPending).toBe(false);
      r.markInputsChanged();
      expect(r.liveChangedAt).toBe(0);

      fs.mkdirSync(path.join(dir, 'hello'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'hello', 'global.md'), '## 偏好\n- [主子] 简洁中文\n', 'utf8');
      expect(r.resetPending).toBe(true);
      now = 2500;
      r.markInputsChanged();
      expect(r.liveChangedAt).toBe(2500);
    } finally {
      setUserAssetsRoot(null);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
  it('withSubagentDeny：三种类型互斥；后端不可用或 delegate 被停用时退回 native；不重复', () => {
    const { anyR } = make();
    const okBackend = (id: string) => ({ id, label: id, available: () => true });
    const badBackend = (id: string) => ({ id, label: id, available: () => false });
    const mkCfg = (kind: 'native' | 'claude' | 'agy') =>
      kind === 'native'
        ? { mode: 'native' as const, native: { model: 'sonnet' as const, effort: 'medium' as const }, delegate: { default: null } }
        : {
            mode: 'delegate' as const,
            native: { model: 'sonnet' as const, effort: 'medium' as const },
            delegate: { default: { backend: kind, group: kind, model: null, effort: null } },
          };
    const allDelegate = [
      'mcp__cosyee__delegate',
      'mcp__cosyee__delegate_send',
      'mcp__cosyee__delegate_stop',
      'mcp__cosyee__delegate_result',
      'mcp__cosyee__delegate_agents',
    ];
    // 始终注册 cosyee MCP：claude / agy 可用时停用全部原生子代理相关工具（不含 TaskStop / Monitor），永不停用 request_compaction
    anyR.backends = { claude: okBackend('claude'), agy: okBackend('agy') };
    anyR.subagents = () => mkCfg('claude');
    expect(NATIVE_SUBAGENT_TOOLS).toEqual(['Agent', 'SendMessage', 'ListAgents', 'TeamCreate', 'TeamDelete']);
    expect(NATIVE_SUBAGENT_TOOLS).not.toContain('TaskStop');
    expect(NATIVE_SUBAGENT_TOOLS).not.toContain('Monitor');
    expect(anyR.withSubagentDeny(['Glob', 'mcp__cosyee__request_compaction'])).toEqual(['Glob', ...NATIVE_SUBAGENT_TOOLS]);
    // 用户自己停用了其中某些项时去重不重复
    expect(anyR.withSubagentDeny(['Agent', 'SendMessage'])).toEqual(['Agent', 'SendMessage', 'ListAgents', 'TeamCreate', 'TeamDelete']);
    anyR.subagents = () => mkCfg('agy');
    expect(anyR.withSubagentDeny(['Glob'])).toEqual(['Glob', ...NATIVE_SUBAGENT_TOOLS]);

    // native：放行原生子代理工具，停用全部 delegate 系列工具；用户自己停用的 SendMessage / Agent 仍保留不误放
    anyR.subagents = () => mkCfg('native');
    expect(anyR.withSubagentDeny(['Glob'])).toEqual(['Glob', ...allDelegate]);
    expect(anyR.withSubagentDeny(['SendMessage', 'Glob'])).toEqual(['SendMessage', 'Glob', ...allDelegate]);
    expect(anyR.withSubagentDeny(['mcp__cosyee__delegate'])).toEqual(allDelegate);

    // 选中的后端不可用：退回 native 行为
    anyR.backends = { claude: okBackend('claude'), agy: badBackend('agy') };
    anyR.subagents = () => mkCfg('agy');
    expect(anyR.withSubagentDeny(['Glob'])).toEqual(['Glob', ...allDelegate]);

    // 用户手动停用了 delegate：退回 native 行为（不加原生子代理工具）
    anyR.subagents = () => mkCfg('claude');
    expect(anyR.withSubagentDeny(['mcp__cosyee__delegate'])).toEqual(allDelegate);
  });
  it('isDenied：permissions.deny 里整条停用 delegate 才算（启动时据此不注册 cosyee MCP）', () => {
    expect(isDenied({ permissions: { deny: ['Bash', 'mcp__cosyee__delegate'] } }, 'mcp__cosyee__delegate')).toBe(true);
    expect(isDenied({ permissions: { deny: ['Agent(mcp__cosyee__delegate)'] } }, 'mcp__cosyee__delegate')).toBe(false);
    expect(isDenied({}, 'mcp__cosyee__delegate')).toBe(false);
  });
  const mcpReq = (message: Json) => ({ type: 'control_request', request_id: 'm1', request: { subtype: 'mcp_message', server_name: 'cosyee', message } });
  it('mcp_message 交给 CosyeeMcp 并回 control_response', async () => {
    const { r, anyR, writes } = make();
    const fakeBackend: DelegateBackend = {
      id: 'fake',
      label: 'Fake',
      available: () => true,
      models: async () => ({ models: [], current: null, at: 0 }),
      run: async () => ({ stopReason: 'end_turn', response: 'r', sessionId: 'conv-x', toolCalls: 0 }),
    };
    const jobs = new DelegateJobs({ run: fakeBackend.run });
    anyR.mcp = new CosyeeMcp({
      jobs,
      agents: BUILTIN_AGENTS,
      ctx: () => ({ cwd: process.cwd(), backend: fakeBackend, agents: { configDir: '', cwd: process.cwd(), disabled: [] } }),
    });
    r.handleMessage(mcpReq({ jsonrpc: '2.0', id: 1, method: 'tools/list' }));
    await flush();
    expect(writes).toHaveLength(1);
    const w = writes[0]!;
    expect(w.type).toBe('control_response');
    expect(w.response.subtype).toBe('success');
    expect(w.response.request_id).toBe('m1');
    expect(w.response.response.mcp_response.id).toBe(1);
    expect(w.response.response.mcp_response.result.tools[0].name).toBe('delegate');
  });
  it('没有 mcp 时 mcp_message 仍回错误', async () => {
    const { r, writes } = make();
    r.handleMessage(mcpReq({ jsonrpc: '2.0', id: 1, method: 'tools/list' }));
    await flush();
    expect(writes).toEqual([{ type: 'control_response', response: { subtype: 'error', request_id: 'm1', error: 'not supported by host' } }]);
  });
});

describe('inject（委派任务完成通知）', () => {
  const frames = (writes: Json[]) => writes.filter((w) => w.type === 'user');
  const text = (w: Json) => w.message.content[0].text;

  it('空闲且进程在：只写入 stdin，不进排队列表、不发 cosyee_user；CLI 开轮后才 running', async () => {
    const { r, log, writes } = make();
    r.inject('<delegate-notification>x</delegate-notification>', cfg);
    await flush();
    const fs_ = frames(writes);
    expect(fs_).toHaveLength(1);
    expect(text(fs_[0]!)).toContain('delegate-notification');
    expect(fs_[0]!.priority).toBeUndefined();
    expect(r.queueItems()).toEqual([]);
    expect(log.queues).toEqual([]);
    expect(users(log.events)).toEqual([]);
    expect(r.status).toBe('idle');
    // 回显 / lifecycle 对未知（注入的）uuid 照样被忽略，不产生 cosyee_user
    r.handleMessage(life(fs_[0]!.uuid, 'started'));
    r.handleMessage(echo(fs_[0]!.uuid));
    expect(users(log.events)).toEqual([]);
    expect(r.status).toBe('idle');
    // CLI 因此开了一轮
    r.handleMessage(init);
    expect(r.status).toBe('running');
    r.handleMessage(asst);
    expect(r.snapshot().events).toHaveLength(2);
    r.handleMessage(result);
    expect(r.status).toBe('idle');
    expect(users(log.events)).toEqual([]);
  });

  it('运行中：priority next；result 先到时不闪 idle，等注入消息开轮', async () => {
    const { r, log, writes } = make();
    r.send('go', cfg, U1);
    await flush();
    r.handleMessage(init);
    r.inject('NOTE', cfg);
    await flush();
    const inj = frames(writes).find((w) => text(w) === 'NOTE')!;
    expect(inj.priority).toBe('next');
    expect(r.queueItems()).toEqual([]);
    expect(log.queues).toEqual([]);
    // 第一个 result：注入的消息还没进对话，保持 running
    r.handleMessage(result);
    expect(r.status).toBe('running');
    expect(log.turnEnds).toBe(0);
    // 它开始执行（回显）：新一轮，没有 cosyee_user
    r.handleMessage(echo(inj.uuid));
    expect(r.status).toBe('running');
    expect(users(log.events).map((e) => e.id)).toEqual([U1]);
    r.handleMessage(init);
    r.handleMessage(asst);
    r.handleMessage(result);
    expect(r.status).toBe('idle');
    expect(log.turnEnds).toBe(1);
  });

  it('运行中：注入的消息已并入当前轮（回显先于 result）则 result 正常结束', async () => {
    const { r, writes } = make();
    r.send('go', cfg, U1);
    await flush();
    r.handleMessage(init);
    r.inject('NOTE', cfg);
    await flush();
    const inj = frames(writes).find((w) => text(w) === 'NOTE')!;
    r.handleMessage(echo(inj.uuid));
    r.handleMessage(result);
    expect(r.status).toBe('idle');
  });

  it('运行中：注入的消息被取消，result 之后在等它的 limbo 直接收尾', async () => {
    const { r, writes } = make();
    r.send('go', cfg, U1);
    await flush();
    r.handleMessage(init);
    r.inject('NOTE', cfg);
    await flush();
    const inj = frames(writes).find((w) => text(w) === 'NOTE')!;
    r.handleMessage(result);
    expect(r.status).toBe('running');
    r.handleMessage(life(inj.uuid, 'cancelled'));
    expect(r.status).toBe('idle');
  });

  it('没有进程：像 send 一样启动并开轮（starting），不发 cosyee_user', async () => {
    const { r, anyR, log, writes } = make();
    anyR.proc = null;
    anyR.probeMode = true;
    anyR.start = function () {
      this.proc = { pid: undefined, stdin: { writable: true, destroyed: false, write: (x: string) => writes.push(JSON.parse(x)), end() {} } };
      this.closed = false;
      this.intentional = false;
      if (!this.probeMode) this.setStatus('starting');
    };
    r.inject('NOTE', cfg);
    await flush();
    expect(r.status).toBe('starting');
    expect(frames(writes).map(text)).toEqual(['NOTE']);
    expect(users(log.events)).toEqual([]);
    expect(r.queueItems()).toEqual([]);
    r.handleMessage(init);
    expect(r.status).toBe('running');
    expect(r.snapshot().events).toHaveLength(1);
  });

  it('进程正在关闭时抛错', () => {
    const { r, anyR } = make();
    anyR.intentional = true;
    expect(() => r.inject('x', cfg)).toThrow();
  });

  it('pushExternal 与 CLI 事件同路径：回合内进缓冲并广播', () => {
    const { r, log } = make();
    r.handleMessage(init);
    r.pushExternal({ type: 'system', subtype: 'x' });
    expect(log.events).toHaveLength(2);
    expect(r.snapshot().events).toHaveLength(2);
  });

  it('空闲回收：有后台委派任务时不回收，没有了才回收', () => {
    vi.useFakeTimers();
    const { r, anyR } = make({ idleMs: 1000 });
    let bg = false;
    anyR.delegateJobs = { hasBackground: () => bg };
    r.handleMessage(init);
    r.handleMessage(result); // finishTurn → armIdle(1000)
    expect(r.status).toBe('idle');
    bg = true; // 空闲期间又有后台委派（例如 delegate_send 续跑）
    vi.advanceTimersByTime(3500);
    expect(anyR.intentional).toBe(false);
    expect(r.alive).toBe(true);
    bg = false;
    vi.advanceTimersByTime(1000);
    expect(anyR.intentional).toBe(true);
  });
});

describe('等后台委派：整轮保持进行中，完成通知续轮后只收尾一次', () => {
  const frames = (writes: Json[]) => writes.filter((w) => w.type === 'user');
  const text = (w: Json) => w.message.content[0].text;
  it('result 时有后台委派：不回 idle；委派一直在跑就一直等（不受 limbo 超时影响）', () => {
    vi.useFakeTimers();
    const { r, anyR, log } = make();
    let bg = true;
    anyR.delegateJobs = { hasBackground: () => bg };
    r.handleMessage(init);
    r.handleMessage(result);
    expect(r.status).toBe('running');
    vi.advanceTimersByTime(60_000); // 远超 limboBusyMs
    expect(r.status).toBe('running');
    expect(log.turnEnds).toBe(0);
    // 委派结束却没有续轮（例如通知注入失败）：下一次轮询收尾
    bg = false;
    vi.advanceTimersByTime(1000);
    expect(r.status).toBe('idle');
    expect(log.turnEnds).toBe(1);
  });

  it('委派完成后注入通知：CLI 续轮仍算同一轮，续轮 result 后收尾', async () => {
    vi.useFakeTimers();
    const { r, anyR, log, writes } = make();
    let bg = true;
    anyR.delegateJobs = { hasBackground: () => bg };
    r.send('go', cfg, U1);
    await vi.advanceTimersByTimeAsync(0);
    r.handleMessage(init);
    r.handleMessage(result);
    expect(r.status).toBe('running');
    bg = false;
    r.inject('NOTE', cfg);
    await vi.advanceTimersByTimeAsync(0);
    const inj = frames(writes).find((w) => text(w) === 'NOTE')!;
    expect(inj.priority).toBe('next');
    // 注入后、开轮前轮询到期也不收尾
    await vi.advanceTimersByTimeAsync(1000);
    expect(r.status).toBe('running');
    r.handleMessage(echo(inj.uuid));
    r.handleMessage(init);
    r.handleMessage(asst);
    expect(r.status).toBe('running');
    r.handleMessage(result);
    expect(r.status).toBe('idle');
    expect(log.turnEnds).toBe(1);
    expect(users(log.events).map((e) => e.id)).toEqual([U1]);
  });

  it('本轮请求过压缩：照常收尾让压缩流程走', () => {
    const { r, anyR, log } = make();
    anyR.delegateJobs = { hasBackground: () => true };
    r.handleMessage(init);
    anyR.turnCompactRequested = true;
    r.handleMessage(result);
    expect(r.status).toBe('idle');
    expect(log.turnEnds).toBe(1);
  });

  it('等待期间用户中断：中断确认后收尾', async () => {
    const { r, anyR, log, writes } = make();
    anyR.delegateJobs = { hasBackground: () => true };
    r.handleMessage(init);
    r.handleMessage(result);
    expect(r.status).toBe('running');
    r.interrupt();
    respond(r, writes, 'interrupt', {});
    await flush();
    expect(r.status).toBe('idle');
    expect(log.turnEnds).toBe(1);
  });
});

describe('内置浏览器插件', () => {
  it('buildArgs 带 --plugin-dir；没有时不带', () => {
    const a = buildArgs('sid', true, cfg, {}, { pluginDir: '/x/claude-plugin' });
    expect(a[a.indexOf('--plugin-dir') + 1]).toBe('/x/claude-plugin');
    expect(buildArgs('sid', true, cfg)).not.toContain('--plugin-dir');
    expect(buildArgs('sid', true, cfg, {}, { pluginDir: null })).not.toContain('--plugin-dir');
  });
});

describe('执行阶段上报 (onPhase)', () => {
  it('完整轮次：generating → tool-running(toolUseId) → tool-boundary → generating → 回合结束清零', () => {
    const { r, log } = make();
    r.send('hi', cfg, U1);
    expect(r.phase).toBe('generating');
    expect(log.phases).toEqual([{ phase: 'generating' }]);

    // 主线程发起 tool_use → tool-running（带 toolUseId）
    r.handleMessage({
      type: 'assistant',
      message: { content: [{ type: 'tool_use', id: 'tu_bash_1', name: 'Bash', input: { command: 'echo 1' } }] },
    });
    expect(r.phase).toBe('tool-running');
    expect(r.phaseToolUseId).toBe('tu_bash_1');
    expect(log.phases).toEqual([
      { phase: 'generating' },
      { phase: 'tool-running', toolUseId: 'tu_bash_1' },
    ]);

    // 收到 tool_result → tool-boundary（清掉 toolUseId）
    r.handleMessage({
      type: 'user',
      message: { content: [{ type: 'tool_result', tool_use_id: 'tu_bash_1', content: '1' }] },
    });
    expect(r.phase).toBe('tool-boundary');
    expect(r.phaseToolUseId).toBeUndefined();

    // 模型继续流式输出 → generating
    r.handleMessage({ type: 'stream_event', event: { type: 'content_block_delta' } });
    expect(r.phase).toBe('generating');

    // 重复收到 stream_event / 纯文本 assistant 不重复上报
    const countBefore = log.phases.length;
    r.handleMessage({ type: 'stream_event', event: { type: 'content_block_delta' } });
    r.handleMessage({ type: 'assistant', message: { content: [{ type: 'text', text: 'done' }] } });
    expect(log.phases.length).toBe(countBefore);

    // 本轮结束 → phase 清空
    r.handleMessage(result);
    expect(r.status).toBe('idle');
    expect(r.phase).toBeNull();
    expect(r.phaseToolUseId).toBeUndefined();
  });

  it('并行工具调用：全部 tool_result 回来后才进入 tool-boundary；子代理 tool_use 不影响主线程阶段', () => {
    const { r, log } = make();
    r.send('parallel', cfg, U1);

    // 子代理的 tool_use（带 parent_tool_use_id）不触发主线程 tool-running
    r.handleMessage({
      type: 'assistant',
      parent_tool_use_id: 'tu_agent_parent',
      message: { content: [{ type: 'tool_use', id: 'tu_sub_1', name: 'Read', input: {} }] },
    });
    expect(r.phase).toBe('generating');

    // 主线程一次发两个 tool_use
    r.handleMessage({
      type: 'assistant',
      message: {
        content: [
          { type: 'tool_use', id: 'tu_a', name: 'Read', input: {} },
          { type: 'tool_use', id: 'tu_b', name: 'Read', input: {} },
        ],
      },
    });
    expect(r.phase).toBe('tool-running');
    expect(r.phaseToolUseId).toBe('tu_b');

    // 先回 tu_b，仍剩 tu_a → 仍为 tool-running，toolUseId 切到 tu_a
    r.handleMessage({
      type: 'user',
      message: { content: [{ type: 'tool_result', tool_use_id: 'tu_b', content: 'ok' }] },
    });
    expect(r.phase).toBe('tool-running');
    expect(r.phaseToolUseId).toBe('tu_a');

    // 再回 tu_a → 全部完成，进入 tool-boundary
    r.handleMessage({
      type: 'user',
      message: { content: [{ type: 'tool_result', tool_use_id: 'tu_a', content: 'ok' }] },
    });
    expect(r.phase).toBe('tool-boundary');
    expect(log.phases.map((x) => x.phase)).toEqual(['generating', 'tool-running', 'tool-running', 'tool-boundary']);
  });

  it('待用户回应的 prompt（ExitPlanMode / AskUserQuestion）上报 waiting-user，回应后恢复 tool-running / tool-boundary', () => {
    const { r, log } = make();
    r.send('plan it', cfg, U1);

    r.handleMessage({
      type: 'assistant',
      message: { content: [{ type: 'tool_use', id: 'tu_plan', name: 'ExitPlanMode', input: { plan: 'step 1' } }] },
    });
    expect(r.phase).toBe('tool-running');

    // CLI 发 can_use_tool 请求用户确认计划 → waiting-user
    r.handleMessage({
      type: 'control_request',
      request_id: 'req_plan_1',
      request: { subtype: 'can_use_tool', tool_name: 'ExitPlanMode', tool_use_id: 'tu_plan', input: { plan: 'step 1' } },
    });
    expect(r.phase).toBe('waiting-user');
    expect(r.phaseToolUseId).toBeUndefined();

    // 用户批准后，tool_result 尚未到达 → 回到 tool-running
    expect(r.reply('req_plan_1', { kind: 'approve' })).toBe(true);
    expect(r.phase).toBe('tool-running');
    expect(r.phaseToolUseId).toBe('tu_plan');

    // tool_result 到达 → tool-boundary
    r.handleMessage({
      type: 'user',
      message: { content: [{ type: 'tool_result', tool_use_id: 'tu_plan', content: 'approved' }] },
    });
    expect(r.phase).toBe('tool-boundary');
    expect(log.phases).toEqual([
      { phase: 'generating' },
      { phase: 'tool-running', toolUseId: 'tu_plan' },
      { phase: 'waiting-user' },
      { phase: 'tool-running', toolUseId: 'tu_plan' },
      { phase: 'tool-boundary' },
    ]);
  });
});

describe('limbo waiting 明细、常驻任务与缺陷修复 (a)(b)', () => {
  it('limbo 时触发 onWaiting 明细并去重，变化时更新，续轮 / 收尾时清 null', async () => {
    vi.useFakeTimers();
    const { r, anyR, log, writes } = make({ limboQuietMs: 1000, limboBusyMs: 5000 });
    let jobs = [
      { state: 'running', background: true },
      { state: 'resuming', background: true },
      { state: 'done', background: true },
      { state: 'running', background: false },
    ];
    anyR.delegateJobs = {
      hasBackground: () => jobs.some((j) => (j.state === 'running' || j.state === 'resuming') && j.background),
      list: () => jobs,
    };

    r.handleMessage(init);
    r.handleMessage({ type: 'system', subtype: 'task_started', task_id: 't1', task_type: 'local_agent' });
    expect(r.waitingDetail()).toBeNull();
    expect(log.waiting).toEqual([]);

    // 进入 limbo：2 个运行中后台委派 + 1 个 awaited 子代理
    r.handleMessage(result);
    expect(r.waitingDetail()).toEqual({ delegates: 2, awaited: 1, queued: 0 });
    expect(log.waiting).toEqual([{ delegates: 2, awaited: 1, queued: 0 }]);

    // 注入通知：queued 变为 1
    r.inject('done', cfg);
    await vi.advanceTimersByTimeAsync(0);
    const inj = writes.find((w) => w.type === 'user' && w.message?.content?.[0]?.text === 'done')!;
    expect(log.waiting).toEqual([
      { delegates: 2, awaited: 1, queued: 0 },
      { delegates: 2, awaited: 1, queued: 1 },
    ]);

    // awaited 清零：awaited 变为 0（仍有委派与注入，不收尾）
    r.handleMessage({ type: 'system', subtype: 'task_notification', task_id: 't1' });
    expect(log.waiting[log.waiting.length - 1]).toEqual({ delegates: 2, awaited: 0, queued: 1 });

    // CLI 消费注入通知并开始续轮 → 退出 limbo，onWaiting(null)
    r.handleMessage(echo(inj.uuid));
    r.handleMessage(asst);
    expect(r.waitingDetail()).toBeNull();
    expect(log.waiting[log.waiting.length - 1]).toBeNull();

    // 续轮 result 时只剩 1 个委派 → 再次进入 limbo；委派数不变时 armLimbo 轮询去重不重复发
    jobs = [{ state: 'running', background: true }];
    r.handleMessage(result);
    const countAfterEnter = log.waiting.length;
    expect(log.waiting[countAfterEnter - 1]).toEqual({ delegates: 1, awaited: 0, queued: 0 });
    vi.advanceTimersByTime(1000);
    expect(log.waiting.length).toBe(countAfterEnter); // 相同值去重

    // 委派全部结束 → 下一次轮询 finishTurn → onWaiting(null)
    jobs = [];
    vi.advanceTimersByTime(1000);
    expect(r.status).toBe('idle');
    expect(log.waiting[log.waiting.length - 1]).toBeNull();
  });

  it('常驻任务触发 onPersistentTasks，但不阻塞 result 收尾', () => {
    const { r, log } = make();
    r.handleMessage(init);
    r.handleMessage({
      type: 'assistant',
      message: { content: [{ type: 'tool_use', id: 'tu_dev', name: 'Bash', input: { command: 'npm run dev' } }] },
    });
    r.handleMessage({ type: 'system', subtype: 'task_started', task_id: 'dev1', task_type: 'local_bash', tool_use_id: 'tu_dev' });
    expect(log.persistent).toEqual([1]);

    r.handleMessage(result);
    expect(r.status).toBe('idle');
    expect(log.waiting).toEqual([]);

    r.handleMessage({ type: 'system', subtype: 'task_notification', task_id: 'dev1' });
    expect(log.persistent).toEqual([1, 0]);
  });

  it('缺陷(a)：limbo 中 awaited 清零后经 500ms grace 收尾，不等 limboQuietMs', () => {
    vi.useFakeTimers();
    const { r, log } = make({ limboQuietMs: 20_000, limboBusyMs: 60_000, limboGraceMs: 500 });
    r.handleMessage(init);
    r.handleMessage({ type: 'system', subtype: 'task_started', task_id: 'a1', task_type: 'local_agent' });
    r.handleMessage(result);
    expect(r.status).toBe('running');
    expect(r.waitingDetail()).toEqual({ delegates: 0, awaited: 1, queued: 0 });

    // awaited 任务结束，清零
    r.handleMessage({ type: 'system', subtype: 'task_notification', task_id: 'a1' });
    vi.advanceTimersByTime(499);
    expect(r.status).toBe('running');
    expect(log.turnEnds).toBe(0);

    // 满 500ms 仍无续轮 → 收尾
    vi.advanceTimersByTime(1);
    expect(r.status).toBe('idle');
    expect(log.turnEnds).toBe(1);
    expect(r.waitingDetail()).toBeNull();
    expect(log.waiting[log.waiting.length - 1]).toBeNull();
  });

  it('缺陷(a)：500ms grace 期间 CLI 自动续轮则取消收尾', () => {
    vi.useFakeTimers();
    const { r, log } = make({ limboQuietMs: 20_000, limboBusyMs: 60_000, limboGraceMs: 500 });
    r.handleMessage(init);
    r.handleMessage({ type: 'system', subtype: 'task_started', task_id: 'a1', task_type: 'local_agent' });
    r.handleMessage(result);
    r.handleMessage({ type: 'system', subtype: 'task_notification', task_id: 'a1' });

    vi.advanceTimersByTime(200);
    r.handleMessage(asst); // CLI 续轮
    vi.advanceTimersByTime(1000);
    expect(r.status).toBe('running');
    expect(log.turnEnds).toBe(0);

    r.handleMessage(result);
    expect(r.status).toBe('idle');
    expect(log.turnEnds).toBe(1);
  });

  it('缺陷(b)：limbo 中已收到成功 result 后进程崩溃退出：turnInfo.ok=true、不触发 onStopped、状态仍 exited', () => {
    const { r, anyR, log } = make();
    anyR.delegateJobs = {
      hasBackground: () => true,
      list: () => [{ state: 'running', background: true }],
    };
    r.handleMessage(init);
    r.handleMessage(result); // 成功 result 进入 limbo
    expect(r.status).toBe('running');

    anyR.onClose(1); // 进程异常退出
    expect(r.status).toBe('exited');
    expect(log.turnEnds).toBe(1);
    expect(log.turnEndInfos[0]?.ok).toBe(true);
    expect(log.stopped).toEqual([]);
    expect(log.turnOks).toBe(1);
    expect(log.waiting[log.waiting.length - 1]).toBeNull();
  });

  it('缺陷(b)对照：未收到成功 result 时进程崩溃仍按 processExit 触发 onStopped', () => {
    const { r, anyR, log } = make();
    r.handleMessage(init);
    anyR.onClose(1);
    expect(r.status).toBe('exited');
    expect(log.turnEndInfos[0]?.ok).toBe(false);
    expect(log.stopped).toHaveLength(1);
    expect(log.turnOks).toBe(0);
  });
});

describe('Runner.spawn：会话文件不存在时回退 --session-id', () => {
  it('首次早退未写 jsonl 时同 runner 重启仍用 --session-id，文件落盘后切回 --resume', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-runner-spawn-'));
    try {
      const logFile = path.join(tmp, 'spawns.log');
      const js = path.join(tmp, 'fake.cjs');
      fs.writeFileSync(
        js,
        `const fs = require('fs');\n` +
          `fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(process.argv.slice(2)) + '\\n');\n` +
          `process.exit(1);\n`,
      );
      let claudePath: string;
      if (process.platform === 'win32') {
        claudePath = path.join(tmp, 'fake.cmd');
        fs.writeFileSync(claudePath, `@"${process.execPath}" "${js}" %*\r\n`);
      } else {
        claudePath = path.join(tmp, 'fake.sh');
        fs.writeFileSync(claudePath, `#!/bin/sh\nexec "${process.execPath}" "${js}" "$@"\n`, { mode: 0o755 });
      }

      let exists = false;
      let exitResolve: (() => void) | null = null;
      const waitExit = () => new Promise<void>((res) => { exitResolve = res; });

      const r = new Runner({
        sessionId: U1,
        cwd: tmp,
        isNew: true,
        sessionExists: () => exists,
        config: { model: 'haiku', effort: 'low' },
        claudePath,
        timings: { idleMs: 60_000, limboQuietMs: 1000, limboBusyMs: 5000, interruptKillMs: 500, requestTimeoutMs: 1000 },
        hooks: {
          onEvent: () => {},
          onStatus: () => {},
          onSettings: () => {},
          onTurnEnd: () => {},
          onExit: () => {
            const fn = exitResolve;
            exitResolve = null;
            fn?.();
          },
        },
      });

      // 第 1 次启动：isNew=true，早退未落盘
      let exited = waitExit();
      r.send('first', cfg);
      await exited;

      // 第 2 次同 runner 重启：initArgs.isNew 已被置为 false，但文件仍不存在 → 仍应 --session-id
      exited = waitExit();
      r.send('second', cfg);
      await exited;

      // 第 3 次：文件已存在 → 应 --resume
      exists = true;
      exited = waitExit();
      r.send('third', cfg);
      await exited;

      const spawns = fs.readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as string[]);
      expect(spawns).toHaveLength(3);
      expect(spawns[0]).toContain('--session-id');
      expect(spawns[0]).not.toContain('--resume');
      expect(spawns[1]).toContain('--session-id');
      expect(spawns[1]).not.toContain('--resume');
      expect(spawns[2]).toContain('--resume');
      expect(spawns[2]).not.toContain('--session-id');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
