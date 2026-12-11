import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import {
  DEFAULT_PROMPT_COUNTDOWN,
  type Decision,
  type PendingPrompt,
  type PromptCountdownSettings,
} from '@cosyee/shared';
import { DecisionStore, MAX_DECISIONS_PER_SESSION, renderDecisions } from './claude/decisionStore.js';
import { Runner } from './claude/runner.js';
import {
  CONFIRM_INTENT_TOOL,
  CosyeeMcp,
  MCP_SERVER,
  RECORD_DECISION_TOOL,
} from './delegate/mcp.js';
import { DelegateJobs } from './delegate/jobs.js';
import { startServer } from './server.js';
import { sanitizePromptCountdown, StateStore } from './workspaces.js';

type Json = Record<string, any>;

const SID = '11111111-2222-4333-8444-555555555555';
const cfg = { model: 'haiku', effort: 'low' } as const;

function makeTempDir(prefix = 'cosyee-intent-'): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeRunner(opts: {
  stateDir?: string;
  countdown?: () => PromptCountdownSettings;
  now?: () => number;
} = {}) {
  const stateDir = opts.stateDir ?? makeTempDir();
  const decisionStore = new DecisionStore(stateDir);
  const log = {
    prompts: [] as PendingPrompt[][],
    decisions: [] as Decision[][],
    modes: [] as string[],
    planAutoApproved: [] as { promptId: string; toolUseId?: string }[],
  };
  const writes: Json[] = [];
  const r = new Runner({
    sessionId: SID,
    cwd: process.cwd(),
    isNew: true,
    config: { ...cfg },
    decisionStore,
    promptCountdown: opts.countdown,
    now: opts.now,
    hooks: {
      onEvent: () => {},
      onStatus: () => {},
      onSettings: () => {},
      onTurnEnd: () => {},
      onExit: () => {},
      onPrompts: (items) => log.prompts.push(items),
      onDecisions: (items) => log.decisions.push(items),
      onMode: (mode) => log.modes.push(mode),
      onPlanAutoApproved: (promptId, toolUseId) => log.planAutoApproved.push({ promptId, toolUseId }),
    },
  });
  const anyR = r as any;
  anyR.proc = {
    pid: undefined,
    stdin: {
      writable: true,
      destroyed: false,
      write: (s: string) => writes.push(JSON.parse(s)),
      end() {},
    },
  };
  anyR._status = 'running';
  anyR.mcp = new CosyeeMcp({
    jobs: new DelegateJobs(),
    ctx: () => {
      throw new Error('no backend');
    },
    extra: [
      {
        def: CONFIRM_INTENT_TOOL,
        call: (args, meta) => anyR.handleConfirmIntent(args ?? {}, meta),
      },
      {
        def: RECORD_DECISION_TOOL,
        call: async (args, meta) => anyR.handleRecordDecision(args ?? {}, meta),
      },
    ],
  });
  return { r, anyR, log, writes, decisionStore, stateDir };
}

function callMcpTool(r: Runner, requestId: string, name: string, args: Json, toolUseId?: string): void {
  r.handleMessage({
    type: 'control_request',
    request_id: requestId,
    request: {
      subtype: 'mcp_message',
      server_name: MCP_SERVER,
      message: {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name,
          arguments: args,
          ...(toolUseId ? { _meta: { 'claudecode/toolUseId': toolUseId } } : {}),
        },
      },
    },
  });
}

function mcpResultOf(writes: Json[], requestId: string): Json | undefined {
  const w = writes.find((x) => x.type === 'control_response' && x.response?.request_id === requestId);
  return w?.response?.response?.mcp_response?.result;
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

afterEach(() => {
  vi.useRealTimers();
});

describe('DecisionStore 与 renderDecisions', () => {
  it('读写、自增编号、replaces、编辑、删除与原子落盘', () => {
    const dir = makeTempDir();
    try {
      const store = new DecisionStore(dir);
      expect(store.list(SID)).toEqual([]);

      const r1 = store.add(SID, { decision: '采用方案 A', reason: '维护成本低', source: 'model', at: 100 });
      expect(r1.ok).toBe(true);
      if (!r1.ok) return;
      expect(r1.item).toEqual({ n: 1, at: 100, decision: '采用方案 A', reason: '维护成本低', source: 'model' });

      const badRep = store.add(SID, { decision: 'X', reason: 'Y', replaces: 99, source: 'model' });
      expect(badRep.ok).toBe(false);

      const r2 = store.add(SID, { decision: '改用方案 B', reason: '性能更好', replaces: 1, source: 'model', at: 200 });
      expect(r2.ok).toBe(true);
      if (!r2.ok) return;
      expect(r2.item.n).toBe(2);
      expect(r2.item.replaces).toBe(1);

      // 磁盘持久化可读回
      const store2 = new DecisionStore(dir);
      expect(store2.list(SID)).toHaveLength(2);

      // 编辑置 edited
      const upd = store.update(SID, 2, { decision: '改用方案 B+', reason: '性能更好且稳定' });
      expect(upd.ok).toBe(true);
      if (!upd.ok) return;
      expect(upd.item.edited).toBe(true);
      expect(upd.item.decision).toBe('改用方案 B+');

      // 删除条目；删空后删除文件
      expect(store.remove(SID, 1).ok).toBe(true);
      expect(store.remove(SID, 2).ok).toBe(true);
      expect(store.list(SID)).toEqual([]);
      expect(fs.existsSync(store.filePath(SID))).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('每会话上限 200 条与长度校验', () => {
    const dir = makeTempDir();
    try {
      const store = new DecisionStore(dir);
      expect(store.add(SID, { decision: 'a'.repeat(1001), reason: 'ok', source: 'model' }).ok).toBe(false);
      expect(store.add(SID, { decision: 'ok', reason: 'b'.repeat(301), source: 'model' }).ok).toBe(false);
      for (let i = 1; i <= MAX_DECISIONS_PER_SESSION; i++) {
        const res = store.add(SID, { decision: `结论 ${i}`, reason: '理由', source: 'model' });
        expect(res.ok).toBe(true);
      }
      const over = store.add(SID, { decision: '超出', reason: '理由', source: 'model' });
      expect(over.ok).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('renderDecisions：省略被取代条目，格式精确', () => {
    expect(renderDecisions([])).toBe('');
    const items: Decision[] = [
      { n: 1, at: 1, decision: '保留结论', reason: '理由一', source: 'model' },
      { n: 2, at: 2, decision: '旧结论', reason: '旧理由', source: 'model' },
      { n: 3, at: 3, decision: '新结论', reason: '新理由', replaces: 2, source: 'model' },
    ];
    expect(renderDecisions(items)).toBe(
      [
        '【讨论定稿】（压缩前记录的结论，仍然有效；被取代的已省略）',
        '#1 保留结论（理由一）',
        '#3 新结论（新理由；取代 #2）',
      ].join('\n'),
    );
  });
});

describe('promptCountdown 设置', () => {
  it('校验范围 10-1800 及 0，持久化读写', async () => {
    expect(sanitizePromptCountdown(undefined)).toEqual(DEFAULT_PROMPT_COUNTDOWN);
    expect(sanitizePromptCountdown({ intentSeconds: 0, planSeconds: 1800 })).toEqual({ intentSeconds: 0, planSeconds: 1800 });
    expect(sanitizePromptCountdown({ intentSeconds: 9, planSeconds: 1801 })).toEqual(DEFAULT_PROMPT_COUNTDOWN);
    expect(sanitizePromptCountdown({ intentSeconds: 12.5, planSeconds: -1 })).toEqual(DEFAULT_PROMPT_COUNTDOWN);

    const dir = makeTempDir();
    try {
      const store = new StateStore(path.join(dir, 'state.json'));
      expect(store.getPromptCountdown()).toEqual({ intentSeconds: 60, planSeconds: 180 });
      expect(store.setPromptCountdown({ intentSeconds: 30 })).toEqual({ intentSeconds: 30, planSeconds: 180 });
      await store.idle();
      const reloaded = new StateStore(path.join(dir, 'state.json'));
      expect(reloaded.getPromptCountdown()).toEqual({ intentSeconds: 30, planSeconds: 180 });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Runner：confirm_intent / record_decision / 计划卡倒计时 / EnterPlanMode', () => {
  it('confirm_intent：用户确认返回 confirmed', async () => {
    const { r, log, writes, stateDir } = makeRunner({ countdown: () => ({ intentSeconds: 60, planSeconds: 180 }) });
    try {
      callMcpTool(r, 'mcp_1', 'confirm_intent', { understanding: '目标：做 A' }, 'tu_1');
      await flushMicrotasks();

      const last = log.prompts.at(-1);
      expect(last).toHaveLength(1);
      const p = last![0]!;
      expect(p.kind).toBe('intent');
      if (p.kind !== 'intent') return;
      expect(p.understanding).toBe('目标：做 A');
      expect(p.seconds).toBe(60);
      expect(p.deadline).toBeTypeOf('number');
      expect(p.held).toBe(false);

      expect(r.reply(p.id, { kind: 'intentConfirm' })).toBe(true);
      await flushMicrotasks();

      const res = mcpResultOf(writes, 'mcp_1');
      expect(res?.content?.[0]?.text).toBe('confirmed：用户确认，按以上理解执行。');
      expect(r.promptItems()).toEqual([]);
    } finally {
      r.shutdown();
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it('confirm_intent：用户纠正返回 corrected 并自动记一条 correction 决策（截 500 字）', async () => {
    const { r, log, writes, decisionStore, stateDir } = makeRunner();
    try {
      callMcpTool(r, 'mcp_2', 'confirm_intent', { understanding: '原理解' });
      await flushMicrotasks();
      const p = log.prompts.at(-1)![0]!;
      const longText = '纠'.repeat(600);
      expect(r.reply(p.id, { kind: 'intentCorrect', text: longText })).toBe(true);
      await flushMicrotasks();

      const res = mcpResultOf(writes, 'mcp_2');
      expect(res?.content?.[0]?.text).toBe(`corrected：用户纠正如下，按纠正执行：\n${longText}`);

      const items = decisionStore.list(SID);
      expect(items).toHaveLength(1);
      expect(items[0]).toMatchObject({
        n: 1,
        decision: '纠'.repeat(500),
        reason: '意图确认时用户纠正',
        source: 'correction',
      });
      expect(log.decisions.at(-1)).toHaveLength(1);
    } finally {
      r.shutdown();
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it('confirm_intent：倒计时超时自动 resolve timeout；hold 暂停后不超时，恢复后按剩余毫秒超时', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
    const { r, log, writes, stateDir } = makeRunner({ countdown: () => ({ intentSeconds: 10, planSeconds: 180 }) });
    try {
      callMcpTool(r, 'mcp_3', 'confirm_intent', { understanding: '理解内容' });
      await flushMicrotasks();
      const p = log.prompts.at(-1)![0]!;
      expect(p.kind === 'intent' && p.deadline).toBe(20_000);

      // 过了 4 秒，还剩 6 秒，暂停
      vi.advanceTimersByTime(4_000);
      expect(r.holdPrompt(p.id, true)).toBe(true);
      const heldPrompt = log.prompts.at(-1)![0]!;
      expect(heldPrompt.kind === 'intent' && heldPrompt.held).toBe(true);
      expect(heldPrompt.kind === 'intent' && heldPrompt.deadline).toBeNull();

      // 暂停状态下推进 30 秒也不超时
      vi.advanceTimersByTime(30_000);
      await flushMicrotasks();
      expect(mcpResultOf(writes, 'mcp_3')).toBeUndefined();

      // 恢复倒计时，新 deadline 应为 now + 6000
      expect(r.holdPrompt(p.id, false)).toBe(true);
      const resumed = log.prompts.at(-1)![0]!;
      expect(resumed.kind === 'intent' && resumed.held).toBe(false);
      expect(resumed.kind === 'intent' && resumed.deadline).toBe(Date.now() + 6_000);

      vi.advanceTimersByTime(5_999);
      await flushMicrotasks();
      expect(mcpResultOf(writes, 'mcp_3')).toBeUndefined();

      vi.advanceTimersByTime(1);
      await flushMicrotasks();
      expect(mcpResultOf(writes, 'mcp_3')?.content?.[0]?.text).toBe('timeout：倒计时结束用户未反馈，按以上理解执行。');
    } finally {
      r.shutdown();
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it('confirm_intent：interrupt 时清计时并 resolve cancelled', async () => {
    vi.useFakeTimers();
    const { r, log, writes, stateDir } = makeRunner({ countdown: () => ({ intentSeconds: 60, planSeconds: 180 }) });
    try {
      callMcpTool(r, 'mcp_4', 'confirm_intent', { understanding: '待中断' });
      await flushMicrotasks();
      expect(log.prompts.at(-1)).toHaveLength(1);

      r.interrupt();
      await flushMicrotasks();

      expect(mcpResultOf(writes, 'mcp_4')?.content?.[0]?.text).toBe('cancelled：本轮已中断。');
      expect(r.promptItems()).toEqual([]);
    } finally {
      r.shutdown();
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it('record_decision 与 onCompactHook 定稿重注入', async () => {
    const { r, writes, stateDir } = makeRunner();
    try {
      callMcpTool(r, 'rd_1', 'record_decision', { decision: '用 SQLite', reason: '单机免运维' });
      await flushMicrotasks();
      expect(mcpResultOf(writes, 'rd_1')?.content?.[0]?.text).toBe('已记录 #1。接着写回复，不必提及记录。');

      callMcpTool(r, 'rd_2', 'record_decision', { decision: '改用 JSON', reason: '更轻量', replaces: 1 });
      await flushMicrotasks();
      expect(mcpResultOf(writes, 'rd_2')?.content?.[0]?.text).toBe('已记录 #2。接着写回复，不必提及记录。');

      callMcpTool(r, 'rd_bad', 'record_decision', { decision: '坏取代', reason: '无', replaces: 99 });
      await flushMicrotasks();
      expect(mcpResultOf(writes, 'rd_bad')?.isError).toBe(true);

      // 触发 compact hook
      r.handleMessage({
        type: 'control_request',
        request_id: 'cmp_1',
        request: { subtype: 'hook_callback', callback_id: 'delegate-compact' },
      });
      const cmpResp = writes.find((w) => w.type === 'control_response' && w.response?.request_id === 'cmp_1');
      const ctx = cmpResp?.response?.response?.hookSpecificOutput?.additionalContext as string;
      expect(ctx).toContain('【讨论定稿】');
      expect(ctx).not.toContain('#1 用 SQLite');
      expect(ctx).toContain('#2 改用 JSON（更轻量；取代 #1）');
    } finally {
      r.shutdown();
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it('计划卡倒计时：到点自动 approve，支持 hold 暂停/恢复', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(50_000);
    const { r, log, writes, stateDir } = makeRunner({ countdown: () => ({ intentSeconds: 60, planSeconds: 20 }) });
    try {
      r.handleMessage({
        type: 'control_request',
        request_id: 'plan_1',
        request: { subtype: 'can_use_tool', tool_name: 'ExitPlanMode', tool_use_id: 'tu_plan', input: { plan: '步骤1' } },
      });
      const p = log.prompts.at(-1)![0]!;
      expect(p.kind).toBe('plan');
      if (p.kind !== 'plan') return;
      expect(p.seconds).toBe(20);
      expect(p.deadline).toBe(70_000);
      expect(p.held).toBe(false);

      vi.advanceTimersByTime(5_000);
      expect(r.holdPrompt('plan_1', true)).toBe(true);
      vi.advanceTimersByTime(60_000);
      expect(writes.some((w) => w.type === 'control_response' && w.response?.request_id === 'plan_1')).toBe(false);

      expect(r.holdPrompt('plan_1', false)).toBe(true);
      vi.advanceTimersByTime(15_000);
      await flushMicrotasks();

      const resp = writes.find((w) => w.type === 'control_response' && w.response?.request_id === 'plan_1');
      expect(resp?.response?.response?.behavior).toBe('allow');
      expect(log.planAutoApproved).toEqual([{ promptId: 'plan_1', toolUseId: 'tu_plan' }]);
      expect(log.modes).toContain('auto');
      expect(r.promptItems()).toEqual([]);
    } finally {
      r.shutdown();
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it('无论是否通过 confirm_intent，EnterPlanMode 都直接放行并切 plan、不产生 prompts', async () => {
    const { r, anyR, log, writes, stateDir } = makeRunner();
    try {
      // 1. 未调用 confirm_intent：直接放行并切到 plan，不产生 prompts
      r.handleMessage({
        type: 'control_request',
        request_id: 'ep_1',
        request: { subtype: 'can_use_tool', tool_name: 'EnterPlanMode', input: { reason: '设计方案' } },
      });
      expect(r.promptItems()).toEqual([]);
      const resp1 = writes.find((w) => w.type === 'control_response' && w.response?.request_id === 'ep_1');
      expect(resp1?.response?.response?.behavior).toBe('allow');
      expect(anyR.applied.permissionMode).toBe('plan');
      expect(log.modes).toEqual(['plan']);

      // 2. 切回 auto 并通过 confirm_intent 后再次 EnterPlanMode：同样直接放行并切 plan
      anyR.applied.permissionMode = 'auto';
      callMcpTool(r, 'ci_1', 'confirm_intent', { understanding: '做功能 X' });
      await flushMicrotasks();
      const ciPrompt = r.promptItems().find((p) => p.kind === 'intent')!;
      r.reply(ciPrompt.id, { kind: 'intentConfirm' });
      await flushMicrotasks();

      r.handleMessage({
        type: 'control_request',
        request_id: 'ep_2',
        request: { subtype: 'can_use_tool', tool_name: 'EnterPlanMode', input: {} },
      });
      expect(r.promptItems()).toEqual([]);
      const resp2 = writes.find((w) => w.type === 'control_response' && w.response?.request_id === 'ep_2');
      expect(resp2?.response?.response?.behavior).toBe('allow');
      expect(anyR.applied.permissionMode).toBe('plan');
      expect(log.modes).toEqual(['plan', 'plan']);

      // 3. 切回 auto 并开始新用户轮（send）后再次 EnterPlanMode：依然直接放行并切 plan
      anyR.applied.permissionMode = 'auto';
      anyR._status = 'idle';
      r.send('下一轮新需求', cfg, '11111111-1111-4111-8111-111111111111');
      r.handleMessage({
        type: 'control_request',
        request_id: 'ep_3',
        request: { subtype: 'can_use_tool', tool_name: 'EnterPlanMode', input: {} },
      });
      expect(r.promptItems()).toEqual([]);
      const resp3 = writes.find((w) => w.type === 'control_response' && w.response?.request_id === 'ep_3');
      expect(resp3?.response?.response?.behavior).toBe('allow');
      expect(anyR.applied.permissionMode).toBe('plan');
      expect(log.modes).toEqual(['plan', 'plan', 'plan']);
    } finally {
      r.shutdown();
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });
});

describe('HTTP REST 与 WS prompt.reply / prompt.hold', () => {
  it('REST /api/bootstrap、/api/prompt-countdown、/api/sessions/:id/decisions 与 WS 校验', async () => {
    const tmp = makeTempDir('cosyee-intent-http-');
    const web = path.join(tmp, 'web');
    fs.mkdirSync(web, { recursive: true });
    fs.writeFileSync(path.join(web, 'index.html'), '<html></html>');
    const prevEnv = process.env.CLAUDE_CONFIG_DIR;
    const prevHome = process.env.COSYEE_HOME;
    process.env.CLAUDE_CONFIG_DIR = path.join(tmp, 'claude');
    process.env.COSYEE_HOME = path.join(tmp, 'home');
    const srv = await startServer({ port: 0, webDist: web, stateFile: path.join(tmp, 'state.json') });
    const base = `http://127.0.0.1:${srv.port}`;

    try {
      // 1. Bootstrap 带 promptCountdown 默认值
      const boot = (await (await fetch(`${base}/api/bootstrap`)).json()) as Json;
      expect(boot.promptCountdown).toEqual(DEFAULT_PROMPT_COUNTDOWN);

      // 2. GET / POST /api/prompt-countdown + WS 广播
      const ws = new WebSocket(`ws://127.0.0.1:${srv.port}/ws`);
      const wsMsgs: Json[] = [];
      await new Promise<void>((resolve, reject) => {
        ws.on('open', () => resolve());
        ws.on('error', reject);
      });
      ws.on('message', (d) => wsMsgs.push(JSON.parse(String(d))));

      const pc1 = await (await fetch(`${base}/api/prompt-countdown`)).json();
      expect(pc1).toEqual({ intentSeconds: 60, planSeconds: 180 });

      const pc2 = await (
        await fetch(`${base}/api/prompt-countdown`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ intentSeconds: 45, planSeconds: 0 }),
        })
      ).json();
      expect(pc2).toEqual({ intentSeconds: 45, planSeconds: 0 });

      await new Promise((r) => setTimeout(r, 30));
      expect(wsMsgs.some((m) => m.t === 'promptCountdown' && m.value?.intentSeconds === 45 && m.value?.planSeconds === 0)).toBe(true);

      // 3. REST /api/sessions/:id/decisions CRUD
      const d0 = await (await fetch(`${base}/api/sessions/${SID}/decisions`)).json();
      expect(d0).toEqual({ items: [] });

      const addRes = await fetch(`${base}/api/sessions/${SID}/decisions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ decision: '手动定稿', reason: '用户决定' }),
      });
      expect(addRes.status).toBe(200);
      const addBody = (await addRes.json()) as Json;
      expect(addBody.item).toMatchObject({ n: 1, decision: '手动定稿', reason: '用户决定', source: 'user' });

      const putRes = await fetch(`${base}/api/sessions/${SID}/decisions/1`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ decision: '修改后的定稿' }),
      });
      expect(putRes.status).toBe(200);
      expect(((await putRes.json()) as Json).item).toMatchObject({ n: 1, decision: '修改后的定稿', edited: true });

      const put404 = await fetch(`${base}/api/sessions/${SID}/decisions/99`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ decision: '不存在' }),
      });
      expect(put404.status).toBe(404);

      const delRes = await fetch(`${base}/api/sessions/${SID}/decisions/1`, { method: 'DELETE' });
      expect(delRes.status).toBe(200);
      expect(((await delRes.json()) as Json).items).toEqual([]);

      // 4. WS prompt.reply 新 kind 校验（intentConfirm / intentCorrect 合法进入 stale；非法 text 报 error）
      wsMsgs.length = 0;
      ws.send(JSON.stringify({ t: 'prompt.reply', sessionId: SID, id: 'p1', reply: { kind: 'intentConfirm' }, reqId: 'r1' }));
      ws.send(JSON.stringify({ t: 'prompt.reply', sessionId: SID, id: 'p2', reply: { kind: 'intentCorrect', text: '改一下' }, reqId: 'r2' }));
      ws.send(JSON.stringify({ t: 'prompt.reply', sessionId: SID, id: 'p3', reply: { kind: 'intentCorrect', text: 123 }, reqId: 'r3' }));
      ws.send(JSON.stringify({ t: 'prompt.hold', sessionId: SID, id: 'p1', hold: 'yes' }));

      await new Promise((r) => setTimeout(r, 50));
      expect(wsMsgs.some((m) => m.t === 'prompt.reply.result' && m.reqId === 'r1' && m.ok === false && m.reason === 'stale')).toBe(true);
      expect(wsMsgs.some((m) => m.t === 'prompt.reply.result' && m.reqId === 'r2' && m.ok === false && m.reason === 'stale')).toBe(true);
      expect(wsMsgs.some((m) => m.t === 'error' && m.message === 'text 不合法')).toBe(true);
      expect(wsMsgs.some((m) => m.t === 'error' && m.message === 'hold 不合法')).toBe(true);

      ws.close();
    } finally {
      await srv.stop();
      if (prevEnv === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = prevEnv;
      if (prevHome === undefined) delete process.env.COSYEE_HOME;
      else process.env.COSYEE_HOME = prevHome;
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
