// 主会话待回应请求（AskUserQuestion / ExitPlanMode）与 pendingNotes 持久化与重启恢复单测：
// 覆盖 PromptStore 原子写与空删、Runner 落盘同步、P4 shutdown 写 deny 且保留磁盘记录、
// 重启快照带 stale: true、stale approve / revise / 问答回答三条路径、P5 notes 注入一次、
// P3 planHandoff 从磁盘取正文、forgetSession 删除文件。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { planHandoffMessage, type PendingPrompt, type ServerMsg, type SessionConfig } from '@cosyee/shared';
import { Manager, STALE_PLAN_APPROVE_TEXT, formatStalePromptReply } from './claude/manager.js';
import { PLAN_APPROVED_NOTE } from './claude/notices.js';
import { PromptStore, toPendingPrompt } from './claude/promptStore.js';
import { Runner, SHUTDOWN_PROMPT_DENY_MESSAGE } from './claude/runner.js';
import { DotState } from './state.js';
import { StateStore } from './workspaces.js';

const SID1 = '11111111-1111-4111-8111-111111111111';
const SID2 = '22222222-2222-4222-8222-222222222222';
const PLAN_CFG: SessionConfig = { model: 'opus', effort: 'high', permissionMode: 'plan' };

/**
 * 可控假 CLI：
 * - 记录命令行参数（ARGS）、收到的用户消息（USER）、收到的 control_response（CRESP）；
 * - 收到 control_request 时一律回 success；
 * - 收到 user 消息时先发 UserPromptSubmit hook_callback（request_id = hook-prompt-<n>），
 *   把宿主回传的 additionalContext 记录到 HOOK_CTX，随后回 init + assistant + result。
 */
const FAKE_CLI = String.raw`
const fs = require('fs');
const logFile = process.env.FAKE_LOG;
fs.appendFileSync(logFile, 'ARGS ' + JSON.stringify(process.argv.slice(2)) + '\n');
let buf = '';
let seq = 0;

function out(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n');
}

process.stdin.on('data', (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i);
    buf = buf.slice(i + 1);
    let m;
    try { m = JSON.parse(line); } catch { continue; }

    if (m.type === 'control_request') {
      out({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: {} } });
      continue;
    }

    if (m.type === 'control_response') {
      fs.appendFileSync(logFile, 'CRESP ' + JSON.stringify(m.response) + '\n');
      continue;
    }

    if (m.type !== 'user') continue;
    const rawContent = m.message && m.message.content;
    const text = typeof rawContent === 'string'
      ? rawContent
      : Array.isArray(rawContent)
        ? rawContent.map((b) => (b && typeof b.text === 'string' ? b.text : '')).join('')
        : '';
    fs.appendFileSync(logFile, 'USER ' + JSON.stringify({ uuid: m.uuid || '', text }) + '\n');

    seq++;
    out({
      type: 'control_request',
      request_id: 'hook-prompt-' + seq,
      request: { subtype: 'hook_callback', callback_id: 'prompt-notice', input: {} },
    });
    out({ type: 'system', subtype: 'init', tools: ['Bash', 'Read'] });
    if (text.includes('HOLD_TURN')) {
      out({ type: 'assistant', message: { content: [{ type: 'text', text: 'waiting' }] } });
    } else {
      out({ type: 'assistant', message: { content: [{ type: 'text', text: 'ok' }] } });
      out({ type: 'result', subtype: 'success', is_error: false });
    }
  }
});
`;

function makeFakeCli(dir: string): string {
  const js = path.join(dir, 'fake-prompt-cli.cjs');
  fs.writeFileSync(js, FAKE_CLI);
  if (process.platform === 'win32') {
    const cmd = path.join(dir, 'fake-prompt-cli.cmd');
    fs.writeFileSync(cmd, `@"${process.execPath}" "${js}" %*\r\n`);
    return cmd;
  }
  const sh = path.join(dir, 'fake-prompt-cli.sh');
  fs.writeFileSync(sh, `#!/bin/sh\nexec "${process.execPath}" "${js}" "$@"\n`, { mode: 0o755 });
  return sh;
}

function readLogKind<T>(logFile: string, prefix: string): T[] {
  if (!fs.existsSync(logFile)) return [];
  return fs
    .readFileSync(logFile, 'utf8')
    .split('\n')
    .filter((l) => l.startsWith(prefix + ' '))
    .map((l) => JSON.parse(l.slice(prefix.length + 1)) as T);
}

describe('PromptStore 同步原子落盘与基本操作', () => {
  let dir = '';

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-pstore-'));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('使用 writeJsonAtomicSync 同步原子落盘到 <state>/prompts/<sessionId>.json，空时删文件', () => {
    const ps = new PromptStore(dir);
    const renameSpy = vi.spyOn(fs, 'renameSync');

    ps.upsertPrompt(SID1, {
      id: 'req-plan-1',
      kind: 'plan',
      toolUseId: 'tu_1',
      input: { plan: '# 方案一', planFilePath: '/tmp/plan.md' },
      createdAt: 1000,
    });
    expect(renameSpy).toHaveBeenCalledTimes(1);
    const file = ps.filePath(SID1);
    expect(file).toBe(path.join(dir, 'prompts', `${SID1}.json`));
    expect(fs.existsSync(file)).toBe(true);
    expect(fs.readdirSync(ps.dir).filter((f) => f.endsWith('.tmp'))).toEqual([]);
    expect(ps.listSessions()).toEqual([SID1]);

    // 添加 note（去重）
    ps.addNote(SID1, PLAN_APPROVED_NOTE);
    ps.addNote(SID1, PLAN_APPROVED_NOTE);
    expect(ps.read(SID1)).toEqual({
      prompts: [
        {
          id: 'req-plan-1',
          kind: 'plan',
          toolUseId: 'tu_1',
          input: { plan: '# 方案一', planFilePath: '/tmp/plan.md' },
          createdAt: 1000,
        },
      ],
      notes: [PLAN_APPROVED_NOTE],
    });

    // 移除 prompt 但保留 note：文件仍在
    expect(ps.removePrompt(SID1, 'req-plan-1')?.id).toBe('req-plan-1');
    expect(fs.existsSync(file)).toBe(true);
    expect(ps.read(SID1)).toEqual({ prompts: [], notes: [PLAN_APPROVED_NOTE] });

    // takeNotes 取出并清空：此时 prompts 与 notes 均空，文件删除
    expect(ps.takeNotes(SID1)).toEqual([PLAN_APPROVED_NOTE]);
    expect(fs.existsSync(file)).toBe(false);
    expect(ps.listSessions()).toEqual([]);
  });

  it('损坏 JSON 容错返回空结构，非法 sessionId 被拦截，toPendingPrompt 正确转换 stale', () => {
    const ps = new PromptStore(dir);
    fs.mkdirSync(ps.dir, { recursive: true });
    fs.writeFileSync(ps.filePath(SID1), '{broken-json', 'utf8');
    expect(ps.read(SID1)).toEqual({ prompts: [], notes: [] });
    expect(() => ps.filePath('../evil')).toThrow();
    expect(ps.read('../evil')).toEqual({ prompts: [], notes: [] });

    const planPending = toPendingPrompt(
      { id: 'p1', kind: 'plan', toolUseId: 'tu_p', input: { plan: '正文', planFilePath: '/a/b.md' }, createdAt: 42 },
      { stale: true },
    );
    expect(planPending).toEqual({
      kind: 'plan',
      id: 'p1',
      toolUseId: 'tu_p',
      plan: '正文',
      planFilePath: '/a/b.md',
      at: 42,
      stale: true,
    });

    const qPending = toPendingPrompt(
      {
        id: 'q1',
        kind: 'question',
        toolUseId: 'tu_q',
        input: { questions: [{ question: '选哪个？', options: [{ label: 'A' }, { label: 'B', description: '选B' }] }] },
        createdAt: 99,
      },
      { stale: true },
    );
    expect(qPending).toEqual({
      kind: 'question',
      id: 'q1',
      toolUseId: 'tu_q',
      questions: [{ question: '选哪个？', options: [{ label: 'A' }, { label: 'B', description: '选B' }] }],
      at: 99,
      stale: true,
    });
  });
});

describe('Runner 落盘同步、P4 关闭写 deny 且保留记录、P5 notes 注入一次', () => {
  let dir = '';
  let cwd = '';
  let logFile = '';
  let claudePath = '';
  let activeRunner: Runner | null = null;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-prunner-'));
    cwd = path.join(dir, 'ws');
    fs.mkdirSync(cwd, { recursive: true });
    logFile = path.join(dir, 'cli.log');
    claudePath = makeFakeCli(dir);
  });

  afterEach(async () => {
    if (activeRunner) {
      activeRunner.killSync();
      activeRunner = null;
    }
    vi.restoreAllMocks();
    await new Promise((r) => setTimeout(r, 50));
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('P4：shutdown() 先对挂起 prompt 写 deny（不含品牌名），且磁盘上的 prompt 记录保留', async () => {
    expect(SHUTDOWN_PROMPT_DENY_MESSAGE.toLowerCase()).not.toContain('cosyee');

    const ps = new PromptStore(dir);
    const exited = new Promise<void>((resolve) => {
      const runner = new Runner({
        sessionId: SID1,
        cwd,
        isNew: true,
        config: PLAN_CFG,
        claudePath,
        extraEnv: () => ({ FAKE_LOG: logFile }),
        promptStore: ps,
        hooks: {
          onEvent: () => {},
          onStatus: () => {},
          onSettings: () => {},
          onTurnEnd: () => {},
          onExit: () => resolve(),
        },
      });
      activeRunner = runner;
    });

    activeRunner!.send('HOLD_TURN 制定计划', PLAN_CFG);
    await vi.waitFor(() => {
      expect(readLogKind(logFile, 'USER')).toHaveLength(1);
    }, { timeout: 5000 });

    // 模拟 CLI 发出 ExitPlanMode can_use_tool 请求
    activeRunner!.handleMessage({
      type: 'control_request',
      request_id: 'plan-req-1',
      request: {
        subtype: 'can_use_tool',
        tool_name: 'ExitPlanMode',
        tool_use_id: 'tu_plan_1',
        input: { plan: '# 执行计划\n1. 改代码', planFilePath: '/tmp/p.md' },
      },
    });

    // 立即同步落盘
    expect(ps.read(SID1).prompts).toHaveLength(1);
    expect(ps.read(SID1).prompts[0]).toMatchObject({
      id: 'plan-req-1',
      kind: 'plan',
      toolUseId: 'tu_plan_1',
      input: { plan: '# 执行计划\n1. 改代码', planFilePath: '/tmp/p.md' },
    });

    // 优雅关闭：应先写 deny 收尾，再关 stdin，但磁盘记录必须保留
    activeRunner!.shutdown(1000);
    await exited;
    activeRunner = null;

    const responses = readLogKind<{ request_id: string; response: { behavior?: string; message?: string } }>(logFile, 'CRESP');
    const denyResp = responses.find((r) => r.request_id === 'plan-req-1');
    expect(denyResp).toBeDefined();
    expect(denyResp!.response).toEqual({
      behavior: 'deny',
      message: SHUTDOWN_PROMPT_DENY_MESSAGE,
    });

    // 进程退出后磁盘上的 prompt 记录依然完整保留
    const persisted = ps.read(SID1);
    expect(persisted.prompts).toHaveLength(1);
    expect(persisted.prompts[0]!.id).toBe('plan-req-1');
    expect(persisted.prompts[0]!.input).toEqual({ plan: '# 执行计划\n1. 改代码', planFilePath: '/tmp/p.md' });
  });

  it('control_cancel_request 撤销与正常 reply 时同步更新磁盘（approve 写入 PLAN_APPROVED_NOTE）', async () => {
    const ps = new PromptStore(dir);
    const runner = new Runner({
      sessionId: SID1,
      cwd,
      isNew: true,
      config: PLAN_CFG,
      claudePath,
      extraEnv: () => ({ FAKE_LOG: logFile }),
      promptStore: ps,
      hooks: {
        onEvent: () => {},
        onStatus: () => {},
        onSettings: () => {},
        onTurnEnd: () => {},
        onExit: () => {},
      },
    });
    activeRunner = runner;

    runner.send('HOLD_TURN', PLAN_CFG);
    await vi.waitFor(() => {
      expect(readLogKind(logFile, 'USER')).toHaveLength(1);
    }, { timeout: 5000 });

    // 1. 收到问答并被 CLI 撤销 -> 磁盘清空删文件
    runner.handleMessage({
      type: 'control_request',
      request_id: 'q-cancel',
      request: {
        subtype: 'can_use_tool',
        tool_name: 'AskUserQuestion',
        tool_use_id: 'tu_q1',
        input: { questions: [{ question: '方向？', options: [{ label: '左' }] }] },
      },
    });
    expect(ps.read(SID1).prompts.map((p) => p.id)).toEqual(['q-cancel']);
    runner.handleMessage({ type: 'control_cancel_request', request_id: 'q-cancel' });
    expect(fs.existsSync(ps.filePath(SID1))).toBe(false);

    // 2. 收到计划并批准 -> prompt 从磁盘删除，PLAN_APPROVED_NOTE 写入磁盘 notes
    runner.handleMessage({
      type: 'control_request',
      request_id: 'p-approve',
      request: {
        subtype: 'can_use_tool',
        tool_name: 'ExitPlanMode',
        tool_use_id: 'tu_p2',
        input: { plan: '# 计划二' },
      },
    });
    expect(runner.reply('p-approve', { kind: 'approve' })).toBe(true);
    expect(ps.read(SID1)).toEqual({
      prompts: [],
      notes: [PLAN_APPROVED_NOTE],
    });
  });

  it('P5：重启后磁盘残留的 pendingNotes 在下一次发消息时注入一次，注入后删除磁盘文件', async () => {
    const ps = new PromptStore(dir);
    // 模拟上次批准计划后立即重启，磁盘残留 PLAN_APPROVED_NOTE
    ps.addNote(SID1, PLAN_APPROVED_NOTE);
    expect(fs.existsSync(ps.filePath(SID1))).toBe(true);

    const runner = new Runner({
      sessionId: SID1,
      cwd,
      isNew: false,
      config: { model: 'opus', effort: 'high', permissionMode: 'auto' },
      claudePath,
      extraEnv: () => ({ FAKE_LOG: logFile }),
      promptStore: ps,
      hooks: {
        onEvent: () => {},
        onStatus: () => {},
        onSettings: () => {},
        onTurnEnd: () => {},
        onExit: () => {},
      },
    });
    activeRunner = runner;

    // 第一次发消息：CLI 触发 UserPromptSubmit hook，应注入 PLAN_APPROVED_NOTE 并删除磁盘文件
    runner.send('继续执行', { model: 'opus', effort: 'high', permissionMode: 'auto' });
    await vi.waitFor(() => {
      const resps = readLogKind<{ request_id: string; response: { hookSpecificOutput?: { additionalContext?: string } } }>(logFile, 'CRESP');
      expect(resps.some((r) => r.request_id === 'hook-prompt-1')).toBe(true);
    }, { timeout: 5000 });

    const firstHook = readLogKind<{ request_id: string; response: { hookSpecificOutput?: { additionalContext?: string } } }>(logFile, 'CRESP')
      .find((r) => r.request_id === 'hook-prompt-1');
    expect(firstHook?.response.hookSpecificOutput?.additionalContext).toContain(PLAN_APPROVED_NOTE);
    expect(fs.existsSync(ps.filePath(SID1))).toBe(false);

    // 第二次发消息：不再重复注入 PLAN_APPROVED_NOTE
    runner.send('第二步', { model: 'opus', effort: 'high', permissionMode: 'auto' });
    await vi.waitFor(() => {
      const resps = readLogKind<{ request_id: string }>(logFile, 'CRESP');
      expect(resps.some((r) => r.request_id === 'hook-prompt-2')).toBe(true);
    }, { timeout: 5000 });

    const secondHook = readLogKind<{ request_id: string; response: { hookSpecificOutput?: { additionalContext?: string } } }>(logFile, 'CRESP')
      .find((r) => r.request_id === 'hook-prompt-2');
    expect(secondHook?.response.hookSpecificOutput?.additionalContext ?? '').not.toContain(PLAN_APPROVED_NOTE);
  });
});

describe('Manager 重启恢复：快照带 stale、三条回应路径、P3 planHandoff、删除会话清理', () => {
  let dir = '';
  let cwd = '';
  let logFile = '';
  let claudePath = '';

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-pmgr-'));
    cwd = path.join(dir, 'ws');
    fs.mkdirSync(cwd, { recursive: true });
    logFile = path.join(dir, 'cli.log');
    claudePath = makeFakeCli(dir);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await new Promise((r) => setTimeout(r, 50));
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function createManager(opts: { useFakeCli?: boolean; configs?: Map<string, SessionConfig> } = {}) {
    const store = new StateStore(path.join(dir, 'state.json'));
    const dots = new DotState(store);
    const configs = opts.configs ?? new Map<string, SessionConfig>([[SID1, { ...PLAN_CFG }]]);
    const bound: [string, string][] = [];
    const m = new Manager({
      dots,
      sessions: {
        findCwd: async () => cwd,
        locate: async () => ({ file: path.join(dir, `${SID1}.jsonl`) }),
      } as any,
      configs: {
        get: (id: string) => configs.get(id) ?? null,
        set: (id: string, c: SessionConfig) => { configs.set(id, c); },
      },
      accounts: {
        resolve: () => ({ id: 'acc-1', dir: null }),
        prepare: () => {},
        bind: (id: string, acc: string) => { bound.push([id, acc]); },
      },
      ...(opts.useFakeCli ? { claudePath, extraEnv: () => ({ FAKE_LOG: logFile }) } : {}),
    });
    return { m, dots, configs, bound, promptStore: new PromptStore(dots.stateDir) };
  }

  it('重启后订阅快照带 stale: true，且 waiting-user inflight 不自动续接', async () => {
    const store1 = new StateStore(path.join(dir, 'state.json'));
    const dots1 = new DotState(store1);
    dots1.markInflight(SID1, cwd, 'waiting-user');
    const ps1 = new PromptStore(dots1.stateDir);
    ps1.upsertPrompt(SID1, {
      id: 'p-stale-1',
      kind: 'plan',
      toolUseId: 'tu_p1',
      input: { plan: '# 计划正文', planFilePath: '/tmp/plan.md' },
      createdAt: 1234,
    });
    ps1.upsertPrompt(SID1, {
      id: 'q-stale-1',
      kind: 'question',
      toolUseId: 'tu_q1',
      input: { questions: [{ question: '要哪种？', options: [{ label: '方案A' }, { label: '方案B' }] }] },
      createdAt: 1235,
    });

    const { m, dots } = createManager();
    // waiting-user 不续接，保留在 inflight 中
    expect(dots.getInflight(SID1)?.phase).toBe('waiting-user');

    const msgs: ServerMsg[] = [];
    const client = { send: (msg: ServerMsg) => msgs.push(msg) };
    m.addClient(client);
    m.handle(client, { t: 'subscribe', sessionId: SID1 });

    await vi.waitFor(() => {
      expect(msgs.some((x) => x.t === 'prompts')).toBe(true);
    });
    const promptMsg = msgs.find((x): x is Extract<ServerMsg, { t: 'prompts' }> => x.t === 'prompts')!;
    expect(promptMsg.items).toEqual<PendingPrompt[]>([
      { kind: 'plan', id: 'p-stale-1', toolUseId: 'tu_p1', plan: '# 计划正文', planFilePath: '/tmp/plan.md', at: 1234, stale: true },
      {
        kind: 'question',
        id: 'q-stale-1',
        toolUseId: 'tu_q1',
        questions: [{ question: '要哪种？', options: [{ label: '方案A' }, { label: '方案B' }] }],
        at: 1235,
        stale: true,
      },
    ]);
    await m.shutdown(200);
  });

  it('stale 计划 approve：--resume 拉起、切 auto、发批准文案、附带一次 PLAN_APPROVED_NOTE、删盘并推送新 prompts', async () => {
    const store1 = new StateStore(path.join(dir, 'state.json'));
    const dots1 = new DotState(store1);
    dots1.markInflight(SID1, cwd, 'waiting-user');
    const ps1 = new PromptStore(dots1.stateDir);
    ps1.upsertPrompt(SID1, {
      id: 'p-approve-1',
      kind: 'plan',
      toolUseId: 'tu_p',
      input: { plan: '# 待批准计划' },
      createdAt: 1000,
    });
    // 预先放一条相同的 PLAN_APPROVED_NOTE 验证不重复注入
    ps1.addNote(SID1, PLAN_APPROVED_NOTE);

    const { m, configs, promptStore } = createManager({ useFakeCli: true });
    const msgs: ServerMsg[] = [];
    const client = { send: (msg: ServerMsg) => msgs.push(msg) };
    m.addClient(client);

    m.handle(client, {
      t: 'prompt.reply',
      sessionId: SID1,
      id: 'p-approve-1',
      reqId: 'req-approve',
      reply: { kind: 'approve' },
    });

    // 回执 ok、配置切到 auto、磁盘 prompt 已删、推送空 prompts
    expect(msgs.find((x) => x.t === 'prompt.reply.result')).toEqual({
      t: 'prompt.reply.result',
      sessionId: SID1,
      id: 'p-approve-1',
      reqId: 'req-approve',
      ok: true,
    });
    expect(configs.get(SID1)?.permissionMode).toBe('auto');
    expect(promptStore.read(SID1).prompts).toEqual([]);
    const promptPush = msgs.find((x): x is Extract<ServerMsg, { t: 'prompts' }> => x.t === 'prompts');
    expect(promptPush?.items).toEqual([]);

    // 验证 fake CLI 用 --resume 和 --permission-mode bypassPermissions 启动，收到批准文案，并经 hook 收到恰好一次 PLAN_APPROVED_NOTE
    await vi.waitFor(() => {
      const resps = readLogKind<{ request_id: string }>(logFile, 'CRESP');
      expect(resps.some((r) => r.request_id === 'hook-prompt-1')).toBe(true);
    }, { timeout: 5000 });

    const argsList = readLogKind<string[]>(logFile, 'ARGS');
    expect(argsList[0]).toContain('--resume');
    expect(argsList[0]).toContain(SID1);
    const pmIdx = argsList[0]!.indexOf('--permission-mode');
    expect(argsList[0]![pmIdx + 1]).toBe('bypassPermissions');

    const users = readLogKind<{ text: string }>(logFile, 'USER');
    expect(users[0]!.text).toBe(STALE_PLAN_APPROVE_TEXT);
    expect(users[0]!.text.toLowerCase()).not.toContain('cosyee');

    const hookResp = readLogKind<{ request_id: string; response: { hookSpecificOutput?: { additionalContext?: string } } }>(logFile, 'CRESP')
      .find((r) => r.request_id === 'hook-prompt-1');
    const ctx = hookResp?.response.hookSpecificOutput?.additionalContext ?? '';
    expect(ctx.split(PLAN_APPROVED_NOTE).length - 1).toBe(1);
    // 消费后磁盘文件已删除
    expect(fs.existsSync(promptStore.filePath(SID1))).toBe(false);

    await m.shutdown(300);
  });

  it('stale 计划 revise：保持原权限模式，作为普通用户消息发送修改意见，删盘并推送新 prompts', async () => {
    const store1 = new StateStore(path.join(dir, 'state.json'));
    const dots1 = new DotState(store1);
    dots1.markInflight(SID1, cwd, 'waiting-user');
    const ps1 = new PromptStore(dots1.stateDir);
    ps1.upsertPrompt(SID1, {
      id: 'p-revise-1',
      kind: 'plan',
      input: { plan: '# 旧计划' },
      createdAt: 1000,
    });

    const { m, configs, promptStore } = createManager();
    const sent: any[] = [];
    vi.spyOn(m as any, 'sendInternal').mockImplementation((...args: any[]) => sent.push(args));

    const msgs: ServerMsg[] = [];
    const client = { send: (msg: ServerMsg) => msgs.push(msg) };
    m.addClient(client);

    m.handle(client, {
      t: 'prompt.reply',
      sessionId: SID1,
      id: 'p-revise-1',
      reqId: 'req-revise',
      reply: { kind: 'revise', feedback: '把第二步拆细一点' },
    });

    expect(msgs.find((x) => x.t === 'prompt.reply.result')).toEqual({
      t: 'prompt.reply.result',
      sessionId: SID1,
      id: 'p-revise-1',
      reqId: 'req-revise',
      ok: true,
    });
    expect(configs.get(SID1)?.permissionMode).toBe('plan');
    expect(sent).toHaveLength(1);
    const [sid, sentCwd, text, cfg, opts] = sent[0];
    expect([sid, sentCwd, opts]).toEqual([SID1, cwd, { isNew: false }]);
    expect(cfg).toEqual(PLAN_CFG);
    expect(text).toContain('把第二步拆细一点');
    expect(text.toLowerCase()).not.toContain('cosyee');
    expect(fs.existsSync(promptStore.filePath(SID1))).toBe(false);
    expect(msgs.find((x) => x.t === 'prompts')).toEqual({ t: 'prompts', sessionId: SID1, items: [] });

    await m.shutdown(200);
  });

  it('stale 问答回答：格式化为可读文本作为普通用户消息发送，删盘并推送新 prompts', async () => {
    const store1 = new StateStore(path.join(dir, 'state.json'));
    const dots1 = new DotState(store1);
    dots1.markInflight(SID1, cwd, 'waiting-user');
    const ps1 = new PromptStore(dots1.stateDir);
    ps1.upsertPrompt(SID1, {
      id: 'q-ans-1',
      kind: 'question',
      input: {
        questions: [
          { question: '使用哪种存储？', options: [{ label: 'JSON' }, { label: 'SQLite' }] },
          { question: '需要并发锁吗？', options: [{ label: '需要' }, { label: '不需要' }] },
        ],
      },
      createdAt: 1000,
    });

    const { m, promptStore } = createManager();
    const sent: any[] = [];
    vi.spyOn(m as any, 'sendInternal').mockImplementation((...args: any[]) => sent.push(args));

    const msgs: ServerMsg[] = [];
    const client = { send: (msg: ServerMsg) => msgs.push(msg) };
    m.addClient(client);

    m.handle(client, {
      t: 'prompt.reply',
      sessionId: SID1,
      id: 'q-ans-1',
      reqId: 'req-q',
      reply: {
        kind: 'answer',
        answers: {
          '使用哪种存储？': 'JSON',
          '需要并发锁吗？': '不需要',
        },
      },
    });

    expect(msgs.find((x) => x.t === 'prompt.reply.result')).toEqual({
      t: 'prompt.reply.result',
      sessionId: SID1,
      id: 'q-ans-1',
      reqId: 'req-q',
      ok: true,
    });
    expect(sent).toHaveLength(1);
    const [, , text] = sent[0];
    expect(text).toContain('使用哪种存储？');
    expect(text).toContain('JSON');
    expect(text).toContain('需要并发锁吗？');
    expect(text).toContain('不需要');
    expect(text.toLowerCase()).not.toContain('cosyee');
    expect(fs.existsSync(promptStore.filePath(SID1))).toBe(false);
    expect(msgs.find((x) => x.t === 'prompts')).toEqual({ t: 'prompts', sessionId: SID1, items: [] });

    // formatStalePromptReply 对 skip 也不含品牌名
    const skipRes = formatStalePromptReply(
      { id: 'q2', kind: 'question', input: { questions: [] }, createdAt: 1 },
      { kind: 'skip' },
    );
    expect(skipRes?.text).toBeTruthy();
    expect(skipRes?.text.toLowerCase()).not.toContain('cosyee');

    await m.shutdown(200);
  });

  it('P3：planHandoff 在内存无 runner 时从磁盘取计划正文，正常执行新会话交接并清理原记录', async () => {
    const store1 = new StateStore(path.join(dir, 'state.json'));
    const dots1 = new DotState(store1);
    dots1.markInflight(SID1, cwd, 'waiting-user');
    const ps1 = new PromptStore(dots1.stateDir);
    ps1.upsertPrompt(SID1, {
      id: 'p-disk-handoff',
      kind: 'plan',
      toolUseId: 'tu_h',
      input: { plan: '# 磁盘里的计划', planFilePath: '/p/plan.md' },
      createdAt: 1000,
    });

    const { m, dots, bound, promptStore } = createManager();
    const sent: any[] = [];
    vi.spyOn(m as any, 'sendInternal').mockImplementation((...args: any[]) => sent.push(args));

    const msgs: ServerMsg[] = [];
    const client = { send: (msg: ServerMsg) => msgs.push(msg) };
    m.addClient(client);
    m.handle(client, { t: 'subscribe', sessionId: SID1 });
    await vi.waitFor(() => {
      expect(msgs.some((x) => x.t === 'prompts')).toBe(true);
    });
    msgs.length = 0;

    const res = await m.planHandoff(SID1, 'p-disk-handoff');
    expect(res.cwd).toBe(cwd);
    expect(res.sessionId).not.toBe(SID1);
    expect(bound).toEqual([[res.sessionId, 'acc-1']]);
    expect(sent).toHaveLength(1);
    const [newId, newCwd, text, cfg, opts] = sent[0];
    expect([newId, newCwd, opts]).toEqual([res.sessionId, cwd, { isNew: true, msgId: expect.any(String) }]);
    expect(cfg).toEqual({ model: 'opus', effort: 'high' });
    expect(text).toBe(
      planHandoffMessage({
        plan: '# 磁盘里的计划',
        planFilePath: '/p/plan.md',
        transcript: path.join(dir, `${SID1}.jsonl`),
      }),
    );

    // 磁盘 prompt 已删除，推送空 prompts，且 waiting-user inflight 已清除
    expect(fs.existsSync(promptStore.filePath(SID1))).toBe(false);
    expect(msgs.find((x) => x.t === 'prompts')).toEqual({ t: 'prompts', sessionId: SID1, items: [] });
    expect(dots.getInflight(SID1)).toBeNull();

    await m.shutdown(200);
  });

  it('删除会话（forgetSession）时清理对应的 prompt 持久化文件', async () => {
    const { m, promptStore } = createManager();
    promptStore.upsertPrompt(SID2, {
      id: 'p-del',
      kind: 'plan',
      input: { plan: '# 将被删除' },
      createdAt: 1000,
    });
    promptStore.addNote(SID2, PLAN_APPROVED_NOTE);
    expect(fs.existsSync(promptStore.filePath(SID2))).toBe(true);

    m.forgetSession(SID2);
    expect(fs.existsSync(promptStore.filePath(SID2))).toBe(false);

    await m.shutdown(200);
  });

  it('enterPlan 持久化恢复、formatStalePromptReply 与 stale 确认切到 plan 并广播 mode', async () => {
    const ps = new PromptStore(dir);
    ps.upsertPrompt(SID1, {
      id: 'ep-stale-1',
      kind: 'enterPlan',
      toolUseId: 'tu_ep',
      input: { reason: '方案已清晰，进入计划模式' },
      createdAt: 1234,
    });
    const persisted = ps.read(SID1).prompts[0]!;
    expect(toPendingPrompt(persisted, { stale: true })).toEqual({
      kind: 'enterPlan',
      id: 'ep-stale-1',
      toolUseId: 'tu_ep',
      reason: '方案已清晰，进入计划模式',
      at: 1234,
      stale: true,
    });
    expect(formatStalePromptReply(persisted, { kind: 'enterPlan' })).toEqual({
      text: '确认进入计划模式，请开始制定计划。',
      switchToAuto: false,
      switchToPlan: true,
    });
    expect(formatStalePromptReply(persisted, { kind: 'declinePlan' })).toEqual({
      text: '暂不进入计划模式，请继续用普通文字讨论。',
      switchToAuto: false,
    });
    expect(formatStalePromptReply(persisted, { kind: 'declinePlan', feedback: ' 先聊下缓存 ' })).toEqual({
      text: '先聊下缓存',
      switchToAuto: false,
    });
    expect(formatStalePromptReply(persisted, { kind: 'approve' })).toBeNull();

    const { m, configs, promptStore } = createManager();
    configs.set(SID1, { model: 'opus', effort: 'high', permissionMode: 'auto' });
    const sent: any[] = [];
    vi.spyOn(m as any, 'sendInternal').mockImplementation((...args: any[]) => sent.push(args));

    const msgs: ServerMsg[] = [];
    const client = { send: (msg: ServerMsg) => msgs.push(msg) };
    m.addClient(client);
    m.handle(client, { t: 'subscribe', sessionId: SID1 });
    await vi.waitFor(() => {
      expect(msgs.some((x) => x.t === 'prompts')).toBe(true);
    });
    msgs.length = 0;

    m.handle(client, { t: 'prompt.reply', sessionId: SID1, id: 'ep-stale-1', reqId: 'req-ep', reply: { kind: 'enterPlan' } });
    await vi.waitFor(() => {
      expect(msgs.some((x) => x.t === 'prompt.reply.result')).toBe(true);
    });

    expect(configs.get(SID1)?.permissionMode).toBe('plan');
    expect(sent).toHaveLength(1);
    expect(sent[0][3]).toMatchObject({ permissionMode: 'plan' });
    expect(promptStore.read(SID1).prompts).toEqual([]);
    expect(msgs).toContainEqual({ t: 'mode', sessionId: SID1, permissionMode: 'plan' });
    expect(msgs).toContainEqual({ t: 'prompt.reply.result', sessionId: SID1, id: 'ep-stale-1', reqId: 'req-ep', ok: true });

    await m.shutdown(200);
  });
});
