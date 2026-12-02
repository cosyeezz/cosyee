import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ToolCallRecord } from '@cosyee/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EvolveService, isWaitTool } from '../evolve/service.js';
import { CosyeeMcp, createReportIssueTool, REPORT_ISSUE_TOOL } from '../delegate/mcp.js';
import { DelegateJobs } from '../delegate/jobs.js';
import { Runner, toolCallSummary } from './runner.js';

const spawnMock = vi.hoisted(() => ({
  calls: [] as { cmd: string; args: string[] }[],
}));

vi.mock('node:child_process', async (importOriginal) => {
  const orig = await importOriginal<typeof import('node:child_process')>();
  return {
    ...orig,
    spawn: (cmd: string, args: string[] = []) => {
      spawnMock.calls.push({ cmd, args: [...args] });
      const proc = Object.assign(new EventEmitter(), {
        pid: 12345,
        stdin: Object.assign(new EventEmitter(), { writable: true, destroyed: false, write: () => true, end: () => {} }),
        stdout: new EventEmitter(),
        stderr: new EventEmitter(),
        kill: () => true,
      });
      return proc;
    },
  };
});

type Json = Record<string, any>;

const SESSION_ID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

let tmp: string;
let now: number;
let evolve: EvolveService;

beforeEach(() => {
  spawnMock.calls.length = 0;
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-runner-evolve-'));
  now = 1_000_000;
  evolve = new EvolveService({
    dataHome: tmp,
    sourceMode: () => false,
    broadcast: () => {},
    now: () => now,
  });
});

afterEach(async () => {
  await evolve.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

function makeRunner(svc: EvolveService | undefined = evolve) {
  const writes: Json[] = [];
  const r = new Runner({
    sessionId: SESSION_ID,
    cwd: process.cwd(),
    isNew: true,
    config: { model: 'haiku', effort: 'low' },
    evolve: svc,
    now: () => now,
    hooks: {
      onEvent: () => {},
      onStatus: () => {},
      onSettings: () => {},
      onTurnEnd: () => {},
      onExit: () => {},
    },
  });
  const anyR = r as any;
  anyR.proc = {
    pid: undefined,
    stdin: { writable: true, destroyed: false, write: (s: string) => writes.push(JSON.parse(s)), end() {} },
  };
  return { r, anyR, writes };
}

function readCalls(sessionId = SESSION_ID): ToolCallRecord[] {
  const file = path.join(tmp, 'monitor', `${sessionId}.jsonl`);
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as ToolCallRecord)
    .filter((r) => r.kind === 'call');
}

describe('toolCallSummary', () => {
  it('按工具类型提取摘要并截断到 300 字符；Read 附读取范围，Bash 后台加 run_in_background 供 isWaitTool 排除', () => {
    expect(toolCallSummary('Bash', { command: 'npm run test', description: 'run' })).toBe('npm run test');
    expect(toolCallSummary('Read', { file_path: 'F:/Cosyee/a.ts' })).toBe('F:/Cosyee/a.ts');
    expect(toolCallSummary('Read', { file_path: 'F:/Cosyee/a.ts', offset: 1, limit: 100 })).toBe('F:/Cosyee/a.ts [1+100]');
    expect(toolCallSummary('Read', { file_path: 'F:/Cosyee/a.ts', offset: 101, limit: 100 })).toBe('F:/Cosyee/a.ts [101+100]');
    expect(toolCallSummary('Read', { file_path: 'F:/Cosyee/a.ts', offset: 50 })).toBe('F:/Cosyee/a.ts [50+]');
    expect(toolCallSummary('Read', { file_path: 'F:/Cosyee/a.ts', limit: 80 })).toBe('F:/Cosyee/a.ts [+80]');
    expect(toolCallSummary('Read', { file_path: 'F:/Cosyee/a.pdf', pages: '1-5' })).toBe('F:/Cosyee/a.pdf [p1-5]');
    const longRead = toolCallSummary('Read', { file_path: `${'a/'.repeat(160)}file.ts`, offset: 201, limit: 100 });
    expect(longRead.length).toBeLessThanOrEqual(300);
    expect(longRead.endsWith(' [201+100]')).toBe(true);
    expect(toolCallSummary('Edit', { file_path: 'F:/Cosyee/b.ts', old_string: 'a' })).toBe('F:/Cosyee/b.ts');
    expect(toolCallSummary('Write', { file_path: 'F:/Cosyee/c.ts', content: 'hi' })).toBe('F:/Cosyee/c.ts');
    expect(toolCallSummary('Grep', { pattern: 'foo.*bar', path: 'src' })).toBe('foo.*bar');
    expect(toolCallSummary('Agent', { description: 'Search files', prompt: 'long' })).toBe('Search files');
    expect(toolCallSummary('Custom', { title: 'My Title', other: 'x' })).toBe('My Title');
    expect(toolCallSummary('Glob', { limit: 10, pattern: '**/*.ts' })).toBe('**/*.ts');
    expect(toolCallSummary('LongTool', { description: 'x'.repeat(400) })).toHaveLength(300);

    const bg = toolCallSummary('Bash', { command: 'npm run dev', run_in_background: true });
    expect(bg).toBe('npm run dev run_in_background');
    expect(isWaitTool('Bash', bg)).toBe(true);

    const longBg = toolCallSummary('Bash', { command: 'a'.repeat(400), run_in_background: true });
    expect(longBg.length).toBeLessThanOrEqual(300);
    expect(longBg.endsWith(' run_in_background')).toBe(true);
    expect(isWaitTool('Bash', longBg)).toBe(true);

    const emptyBg = toolCallSummary('Bash', { run_in_background: true });
    expect(isWaitTool('Bash', emptyBg)).toBe(true);
  });
});

describe('Runner 主会话埋点', () => {
  it('记录 tool_use 开始与 tool_result 的 ok / error 结束与耗时', () => {
    const { r } = makeRunner();
    r.handleMessage({ type: 'system', subtype: 'init' });
    r.handleMessage({
      type: 'assistant',
      message: {
        content: [
          { type: 'tool_use', id: 'tu_1', name: 'Read', input: { file_path: 'F:/Cosyee/a.ts' } },
          { type: 'tool_use', id: 'tu_2', name: 'Bash', input: { command: 'exit 1' } },
          { type: 'tool_use', id: 'tu_3', name: 'Grep', input: { pattern: 'needle' } },
        ],
      },
    });
    expect(evolve.monitor.running().map((c) => [c.id, c.scope, c.backend, c.tool, c.summary])).toEqual([
      ['tu_1', 'main', 'claude', 'Read', 'F:/Cosyee/a.ts'],
      ['tu_2', 'main', 'claude', 'Bash', 'exit 1'],
      ['tu_3', 'main', 'claude', 'Grep', 'needle'],
    ]);

    now += 120;
    r.handleMessage({
      type: 'user',
      message: {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'tu_1', content: 'file body' },
          { type: 'tool_result', tool_use_id: 'tu_2', is_error: true, content: 'Command failed with exit code 1' },
          {
            type: 'tool_result',
            tool_use_id: 'tu_3',
            is_error: true,
            content: [{ type: 'text', text: 'bad regex' }, { type: 'text', text: 'at col 3' }],
          },
        ],
      },
    });

    expect(evolve.monitor.running()).toEqual([]);
    expect(readCalls()).toMatchObject([
      { id: 'tu_1', sessionId: SESSION_ID, scope: 'main', backend: 'claude', tool: 'Read', status: 'ok', durationMs: 120 },
      {
        id: 'tu_2',
        sessionId: SESSION_ID,
        scope: 'main',
        backend: 'claude',
        tool: 'Bash',
        status: 'error',
        durationMs: 120,
        error: 'Command failed with exit code 1',
      },
      {
        id: 'tu_3',
        sessionId: SESSION_ID,
        scope: 'main',
        backend: 'claude',
        tool: 'Grep',
        status: 'error',
        durationMs: 120,
        error: 'bad regex at col 3',
      },
    ]);
  });

  it('同一 tool_use_id 重复出现（或 replay）只 start 一次', () => {
    const { r } = makeRunner();
    r.handleMessage({ type: 'system', subtype: 'init' });
    const frame = {
      type: 'assistant',
      message: { content: [{ type: 'tool_use', id: 'tu_dup', name: 'Bash', input: { command: 'echo hi' } }] },
    };
    r.handleMessage(frame);
    now += 50;
    // 仍在运行中再次收到同一帧
    r.handleMessage(frame);
    now += 50;
    r.handleMessage({
      type: 'user',
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_dup', content: 'hi' }] },
    });
    // 结束后如果因回放再收到同一 tool_use，不得重新 start
    r.handleMessage(frame);
    // 带 isReplay 的 assistant 消息也不得 start
    r.handleMessage({
      type: 'assistant',
      isReplay: true,
      message: { content: [{ type: 'tool_use', id: 'tu_replay', name: 'Bash', input: { command: 'echo old' } }] },
    });

    expect(evolve.monitor.running()).toEqual([]);
    const calls = readCalls();
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ id: 'tu_dup', durationMs: 100, status: 'ok' });
  });

  it('本轮结束 / 中断 / 进程退出时只取消 main scope 的未结束调用，不影响同会话的委派调用', () => {
    // 先放一条同会话的委派调用在运行中
    evolve.monitor.start({
      id: 'del_open',
      sessionId: SESSION_ID,
      scope: 'delegate',
      jobId: 'job_1',
      backend: 'codex',
      tool: 'Bash',
      summary: 'npm test',
      startedAt: now,
    });

    // 1) 本轮正常结束（result）
    const { r: r1 } = makeRunner();
    r1.handleMessage({ type: 'system', subtype: 'init' });
    r1.handleMessage({
      type: 'assistant',
      message: { content: [{ type: 'tool_use', id: 'main_turn_end', name: 'Bash', input: { command: 'sleep 1' } }] },
    });
    now += 30;
    r1.handleMessage({ type: 'result', subtype: 'success' });
    expect(evolve.monitor.running().map((c) => c.id)).toEqual(['del_open']);

    // 2) 中断（interrupt）
    const { r: r2 } = makeRunner();
    r2.handleMessage({ type: 'system', subtype: 'init' });
    r2.handleMessage({
      type: 'assistant',
      message: { content: [{ type: 'tool_use', id: 'main_interrupt', name: 'Bash', input: { command: 'sleep 2' } }] },
    });
    now += 40;
    r2.interrupt();
    expect(evolve.monitor.running().map((c) => c.id)).toEqual(['del_open']);

    // 3) 进程退出（onClose）
    const { r: r3, anyR: anyR3 } = makeRunner();
    r3.handleMessage({ type: 'system', subtype: 'init' });
    r3.handleMessage({
      type: 'assistant',
      message: { content: [{ type: 'tool_use', id: 'main_exit', name: 'Read', input: { file_path: 'x.ts' } }] },
    });
    now += 50;
    anyR3.onClose(1, 'crash');
    expect(evolve.monitor.running().map((c) => c.id)).toEqual(['del_open']);

    expect(readCalls()).toMatchObject([
      { id: 'main_turn_end', scope: 'main', status: 'cancelled' },
      { id: 'main_interrupt', scope: 'main', status: 'cancelled' },
      { id: 'main_exit', scope: 'main', status: 'cancelled' },
    ]);
  });

  it('通过 mcp_message 调用 report_issue 可落库并返回 id 与计数', async () => {
    const { r, anyR, writes } = makeRunner();
    anyR.mcp = new CosyeeMcp({
      jobs: new DelegateJobs(),
      ctx: () => {
        throw new Error('unused');
      },
      extra: [createReportIssueTool(evolve, SESSION_ID)],
    });

    r.handleMessage({
      type: 'control_request',
      request_id: 'req_1',
      request: {
        subtype: 'mcp_message',
        server_name: 'cosyee',
        message: {
          jsonrpc: '2.0',
          id: 7,
          method: 'tools/call',
          params: {
            name: 'report_issue',
            arguments: {
              target: 'agent:research',
              kind: 'verify_mismatch',
              title: 'Missed config loader path',
              evidence_note: 'Checked server/src/config.ts manually',
            },
          },
        },
      },
    });
    await new Promise((res) => setTimeout(res, 10));

    const resp = writes.find((w) => w.type === 'control_response' && w.response?.request_id === 'req_1');
    expect(resp).toBeDefined();
    const text: string = resp!.response.response.mcp_response.result.content[0].text;
    const issues = evolve.issues.list('open');
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({
      target: 'agent:research',
      kind: 'verify_mismatch',
      title: 'Missed config loader path',
      count: 1,
    });
    expect(issues[0]!.evidence[0]).toMatchObject({ sessionId: SESSION_ID, note: 'Checked server/src/config.ts manually' });
    expect(text).toContain(issues[0]!.id);
    expect(text).toContain('count: 1');
    expect(REPORT_ISSUE_TOOL._meta).toBeUndefined();
  });

  it('自我优化关闭时新会话不注册 report_issue 且指引不含该句；开启时均包含，且已运行会话不受后续切换影响', async () => {
    const okBackend = { id: 'claude' as const, label: 'claude', available: () => true };
    const mkStartable = (svc: EvolveService) =>
      new Runner({
        sessionId: SESSION_ID,
        cwd: process.cwd(),
        isNew: true,
        config: { model: 'haiku', effort: 'low' },
        evolve: svc,
        delegateBackends: { claude: okBackend as never },
        subagents: () => ({
          mode: 'delegate',
          native: { model: 'sonnet', effort: 'medium' },
          delegate: { default: { backend: 'claude', group: 'claude', model: null, effort: null } },
        }),
        now: () => now,
        hooks: {
          onEvent: () => {},
          onStatus: () => {},
          onSettings: () => {},
          onTurnEnd: () => {},
          onExit: () => {},
        },
      });

    // 1. 关闭状态启动新会话：不注册 report_issue，委派指引不含 report_issue
    evolve.setEnabled(false);
    const rOff = mkStartable(evolve);
    rOff.start();
    const listOff = await (rOff as any).mcp.handle({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    const namesOff = (listOff.result.tools as { name: string }[]).map((t) => t.name);
    expect(namesOff).not.toContain('report_issue');
    const argsOff = spawnMock.calls.at(-1)!.args;
    const promptOff = argsOff[argsOff.indexOf('--append-system-prompt') + 1]!;
    expect(promptOff).toContain('mcp__cosyee__delegate');
    expect(promptOff).not.toContain('report_issue');

    // 2. 开启状态启动新会话：注册 report_issue，委派指引包含 report_issue
    evolve.setEnabled(true);
    const rOn = mkStartable(evolve);
    rOn.start();
    const listOn = await (rOn as any).mcp.handle({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    const namesOn = (listOn.result.tools as { name: string }[]).map((t) => t.name);
    expect(namesOn).toContain('report_issue');
    const argsOn = spawnMock.calls.at(-1)!.args;
    const promptOn = argsOn[argsOn.indexOf('--append-system-prompt') + 1]!;
    expect(promptOn).toContain('mcp__cosyee__report_issue');

    // 3. 运行中再关闭：已运行的会话（rOn）MCP 工具表与冻结的指引保持不变，但不再写入监控
    evolve.setEnabled(false);
    const listStill = await (rOn as any).mcp.handle({ jsonrpc: '2.0', id: 3, method: 'tools/list' });
    expect((listStill.result.tools as { name: string }[]).map((t) => t.name)).toContain('report_issue');
    rOn.handleMessage({
      type: 'assistant',
      message: { content: [{ type: 'tool_use', id: 'tu_after_off', name: 'Read', input: { file_path: 'a.ts' } }] },
    });
    rOn.handleMessage({
      type: 'user',
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_after_off', content: 'ok' }] },
    });
    expect(readCalls()).toEqual([]);
  });
});
