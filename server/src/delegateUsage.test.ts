import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BUILTIN_PRICES, COSYEE_USAGE_SUBTYPE, type CachePoint, type DelegateNotification, ZERO_COST, addCost, cosyeeUsageEvent, isCosyeeUsageEvent, parseDelegateNotification, requestCost, uncachedCost } from '@cosyee/shared';
import { afterEach, beforeEach, describe, expect, it, onTestFinished } from 'vitest';
import type { BackendRunOptions, DelegateBackend } from './delegate/backend.js';
import { DelegateJobs, type DelegateProgressNotice } from './delegate/jobsFixture.js';
import { delegateToolId } from './delegate/progress.js';
import { DelegateRecorder } from './delegate/recordFixture.js';
import { ClaudeUsageAdapter } from './delegate/usage/claudeUsage.js';
import { encodeCwd } from './engine/shared/pathIds.js';
import { testSessions } from './session/sessionFixture.js';
import { DotState } from './state.js';
import { filterHistory } from './engine/shared/history.js';
import { type Json } from './engine/shared/jsonLines.js';
import { StateStore } from './workspaces.js';
import { TestStores } from '../test-setup/state-stores.js';

describe('ClaudeUsageAdapter', () => {
  it('同 message.id 跨帧去重合并 tools 与 output，result.modelUsage 覆盖窗口', () => {
    const adapter = new ClaudeUsageAdapter();

    // 1. message_start
    const p1 = adapter.push({
      type: 'stream_event',
      event: {
        type: 'message_start',
        message: {
          id: 'msg_01A',
          model: 'claude-sonnet-4-5-20250929',
          usage: { input_tokens: 100, cache_creation_input_tokens: 500, cache_read_input_tokens: 1400, output_tokens: 5 },
          content: [],
        },
      },
    });
    expect(p1).toHaveLength(1);
    expect(adapter.window()).toBe(200_000);
    expect(p1[0]).toMatchObject({
      id: 'msg_01A',
      turn: 0,
      input: 100,
      create: 500,
      read: 1400,
      rate: 70,
      output: 5,
      model: 'claude-sonnet-4-5-20250929',
    });

    // 2. content_block_start (tool_use) + assistant 分段帧（带 tool_use，较低 output 不回退）
    const p2 = adapter.push({
      type: 'stream_event',
      event: { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'toolu_a', name: 'Read' } },
    });
    expect(p2).toHaveLength(1);
    expect(p2[0]!.tools).toEqual(['toolu_a']);

    // 3. message_delta 带来最终 output_tokens
    const p3 = adapter.push({
      type: 'stream_event',
      event: { type: 'message_delta', usage: { output_tokens: 120 } },
    });
    expect(p3).toHaveLength(1);
    expect(p3[0]!.output).toBe(120);
    expect(p3[0]!.tools).toEqual(['toolu_a']);

    // 4. assistant 帧带第二个 tool_use，但 usage.output_tokens 更小（50 < 120），output 应取较大值
    const p4 = adapter.push({
      type: 'assistant',
      message: {
        id: 'msg_01A',
        model: 'claude-sonnet-4-5-20250929',
        usage: { input_tokens: 100, cache_creation_input_tokens: 500, cache_read_input_tokens: 1400, output_tokens: 50 },
        content: [
          { type: 'tool_use', id: 'toolu_a', name: 'Read', input: {} },
          { type: 'tool_use', id: 'toolu_b', name: 'Grep', input: {} },
        ],
      },
    });
    expect(p4).toHaveLength(1);
    expect(p4[0]!.output).toBe(120);
    expect(p4[0]!.tools).toEqual(['toolu_a', 'toolu_b']);

    // 完全相同的 assistant 帧再推一次不重复发出
    const p4dup = adapter.push({
      type: 'assistant',
      message: {
        id: 'msg_01A',
        model: 'claude-sonnet-4-5-20250929',
        usage: { input_tokens: 100, cache_creation_input_tokens: 500, cache_read_input_tokens: 1400, output_tokens: 50 },
        content: [{ type: 'tool_use', id: 'toolu_a', name: 'Read', input: {} }],
      },
    });
    expect(p4dup).toEqual([]);

    // 5. result 帧带 1M 上下文窗口：window() 更新并重发最近一点通知前端新窗口
    const p5 = adapter.push({
      type: 'result',
      modelUsage: { 'claude-sonnet-4-5-20250929': { contextWindow: 1_000_000 } },
    });
    expect(adapter.window()).toBe(1_000_000);
    expect(p5).toHaveLength(1);
    expect(p5[0]!.id).toBe('msg_01A');
  });
});

describe('DelegateJobs + DelegateRecorder + 历史接口', () => {
  let tmp: string;
  let prevConfigDir: string | undefined;
  const stores = new TestStores();
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-du-'));
    prevConfigDir = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = path.join(tmp, 'claude');
  });
  afterEach(async () => {
    await stores.close();
    if (prevConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = prevConfigDir;
    await DelegateRecorder.closeAll();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const SID = '22222222-2222-4222-8222-222222222222';
  const TOOL_USE_ID = 'toolu_delegate_1';

  const stubBackend: DelegateBackend = {
    id: 'agy',
    label: 'Antigravity',
    available: () => true,
    models: async () => ({ models: [], current: null, at: 0 }),
    run: async () => ({ stopReason: 'end_turn', response: 'ok', sessionId: 's1', toolCalls: 0 }),
  };

  it('缺少任务元数据时，Pi 有无请求编号的用量都能认出来源', async () => {
    const recorder = new DelegateRecorder(path.join(tmp, 'records'));
    const point = (id: string) => ({ id, turn: 1, input: 17, create: 0, read: 0, rate: 0 });
    recorder.write(SID, ['pi-anon:s:t1:1', 'pi:s:t1:1'].map((id, i) => ({
      type: 'system', subtype: COSYEE_USAGE_SUBTYPE, parent_tool_use_id: `tool_${i}`, point: point(id),
    })));
    expect((await recorder.listUsage(SID)).map(r => r.source)).toEqual(['pi', 'pi']);
  });

  it('jobs 把 onUsage 转成 cosyee_usage（含 tools id 换算）、落盘并由历史接口原样返回', async () => {
    const recDir = path.join(tmp, 'records');
    const cwd = path.join(tmp, 'ws');
    fs.mkdirSync(cwd, { recursive: true });
    // 准备一个主会话 jsonl 让 Transcripts.locate 能找到会话
    const projDir = path.join(tmp, 'claude', 'projects', encodeCwd(cwd));
    fs.mkdirSync(projDir, { recursive: true });
    fs.writeFileSync(path.join(projDir, `${SID}.jsonl`), JSON.stringify({ type: 'user', cwd, message: { role: 'user', content: 'hi' } }) + '\n');

    const recorder = new DelegateRecorder(recDir);
    const emitted: Json[] = [];
    const jobs = new DelegateJobs({
      onEvents: (evs) => {
        emitted.push(...evs);
        recorder.write(SID, evs);
      },
      run: async (o: BackendRunOptions) => {
        o.onUpdate?.({ sessionUpdate: 'tool_call', toolCallId: 'call_1', name: 'Read', rawInput: { path: 'a.ts' } });
        o.onUsage?.(
          { id: 'req_1', turn: 0, input: 1000, create: 0, read: 500, rate: (500 / 1500) * 100, output: 80, model: 'gpt-5.4', tools: ['call_1'] },
          272000,
        );
        o.onUpdate?.({ sessionUpdate: 'tool_call_update', toolCallId: 'call_1', status: 'completed', rawOutput: 'done' });
        return { stopReason: 'end_turn', response: '完成', sessionId: 'b_sess_1', toolCalls: 1 };
      },
    });

    await jobs.callTool(
      'delegate',
      { agent: 'general-purpose', prompt: '检查文件', run_in_background: false },
      { cwd, backend: stubBackend, agents: { cwd, configDir: tmp, disabled: [] } },
      TOOL_USE_ID,
      new AbortController().signal,
    );

    const usageEvs = emitted.filter(isCosyeeUsageEvent);
    expect(usageEvs).toHaveLength(1);
    expect(usageEvs[0]).toEqual({
      type: 'system',
      subtype: COSYEE_USAGE_SUBTYPE,
      parent_tool_use_id: TOOL_USE_ID,
      point: {
        id: 'req_1',
        turn: 0,
        input: 1000,
        create: 0,
        read: 500,
        rate: (500 / 1500) * 100,
        output: 80,
        model: 'gpt-5.4',
        at: expect.any(Number),
        tools: [delegateToolId(TOOL_USE_ID, 'call_1')],
      },
      window: 272000,
    });

    // 与 AcpProgress 产出的 tool_use.id 完全一致
    const toolUseEv = emitted.find((e) => e.type === 'assistant' && e.message?.content?.[0]?.type === 'tool_use');
    expect(toolUseEv?.message.content[0].id).toBe(usageEvs[0]!.point.tools![0]);

    // 落盘后用新 DelegateRecorder 实例与 Transcripts.subagent 读回
    await recorder.read(SID, TOOL_USE_ID);
    const freshRec = new DelegateRecorder(recDir);
    const sessions = testSessions(new DotState(stores.track(new StateStore(path.join(tmp, 'state.json')))), {
      isDeleted: () => false,
      pinKind: () => null,
      delegateEntries: (sid, tid) => freshRec.read(sid, tid),
    });
    onTestFinished(() => sessions.transcripts.titles.close());
    const entries = await sessions.subagent(SID, TOOL_USE_ID, cwd);
    const diskUsage = entries.filter(isCosyeeUsageEvent);
    expect(diskUsage).toHaveLength(1);
    expect(diskUsage[0]!.point).toEqual(usageEvs[0]!.point);
    expect(diskUsage[0]!.window).toBe(272000);
  });

  it('HistoryFilter 放行 cosyee_usage 且保留原生子代理 assistant 的 usage / id / model / tool_use', () => {
    const lines = [
      JSON.stringify({
        type: 'system',
        subtype: COSYEE_USAGE_SUBTYPE,
        parent_tool_use_id: TOOL_USE_ID,
        point: { id: 'p1', turn: 0, input: 10, create: 0, read: 90, rate: 90, output: 5 },
        window: 200000,
      }),
      JSON.stringify({
        type: 'assistant',
        message: {
          id: 'msg_sub_1',
          model: 'claude-sonnet-4-5-20250929',
          usage: {
            input_tokens: 100,
            output_tokens: 40,
            cache_creation_input_tokens: 200,
            cache_read_input_tokens: 700,
            cache_creation: { ephemeral_1h_input_tokens: 50 },
            speed: 'fast',
            inference_geo: 'us',
            extra_ignored: 123,
          },
          content: [{ type: 'tool_use', id: 'toolu_sub_1', name: 'Read', input: { file_path: 'a.ts' } }],
        },
      }),
    ];
    const filtered = filterHistory(lines);
    expect(filtered).toHaveLength(2);
    expect(isCosyeeUsageEvent(filtered[0])).toBe(true);
    expect(filtered[1]!.message).toEqual({
      id: 'msg_sub_1',
      model: 'claude-sonnet-4-5-20250929',
      usage: {
        input_tokens: 100,
        output_tokens: 40,
        cache_creation_input_tokens: 200,
        cache_read_input_tokens: 700,
        cache_creation: { ephemeral_1h_input_tokens: 50 },
        speed: 'fast',
        inference_geo: 'us',
      },
      content: [{ type: 'tool_use', id: 'toolu_sub_1', name: 'Read', input: { file_path: 'a.ts' } }],
    });
  });

  it('subagentCosts：委派记录计价/去重/source、原生返回 points 跨行合并 tools、forkChain 沿源会话查找', async () => {
    const recDir = path.join(tmp, 'records');
    const cwd = path.join(tmp, 'ws-costs');
    fs.mkdirSync(cwd, { recursive: true });
    const projDir = path.join(tmp, 'claude', 'projects', encodeCwd(cwd));
    const SRC_SID = '33333333-3333-4333-8333-333333333333';
    const FORK_SID = '44444444-4444-4444-8444-444444444444';
    const subDir = path.join(projDir, SRC_SID, 'subagents');
    fs.mkdirSync(subDir, { recursive: true });
    fs.writeFileSync(path.join(projDir, `${SRC_SID}.jsonl`), JSON.stringify({ type: 'user', cwd, message: { role: 'user', content: 'src' } }) + '\n');
    fs.writeFileSync(path.join(projDir, `${FORK_SID}.jsonl`), JSON.stringify({ type: 'user', cwd, message: { role: 'user', content: 'fork' } }) + '\n');

    // 原生子代理放在源会话里：同 message.id 分两行，各自带一个 tool_use，第二行带来更大 output
    fs.writeFileSync(path.join(subDir, 'agent-n1.meta.json'), JSON.stringify({ toolUseId: 'toolu_native_1', agentType: 'Explore' }));
    fs.writeFileSync(
      path.join(subDir, 'agent-n1.jsonl'),
      [
        JSON.stringify({
          type: 'assistant', timestamp: new Date(1000).toISOString(),
          message: {
            id: 'msg_n1',
            model: 'claude-sonnet-4-5-20250929',
            usage: { input_tokens: 1000, output_tokens: 20, cache_creation_input_tokens: 0, cache_read_input_tokens: 4000 },
            content: [{ type: 'tool_use', id: 'tu_1', name: 'Read', input: {} }],
          },
        }),
        JSON.stringify({
          type: 'assistant', timestamp: new Date(1100).toISOString(),
          message: {
            id: 'msg_n1',
            model: 'claude-sonnet-4-5-20250929',
            usage: { input_tokens: 1000, output_tokens: 150, cache_creation_input_tokens: 0, cache_read_input_tokens: 4000 },
            content: [{ type: 'tool_use', id: 'tu_2', name: 'Grep', input: {} }],
          },
        }),
      ].join('\n') + '\n',
    );

    const recorder = new DelegateRecorder(recDir);
    // 源会话里的 codex 委派（有 jobs.json + ids 映射；同 id 两条事件后到覆盖）
    fs.appendFileSync(path.join(subDir, 'agent-n1.jsonl'), JSON.stringify({ type: 'assistant', timestamp: new Date(3000).toISOString(),
      message: { id: 'msg_n1', usage: { input_tokens: 9000, output_tokens: 900 } } }) + '\n');
    const convCodex = 'dlg_aaaaaaaaaaaaaaaaaaaaaaaa';
    recorder.createId(convCodex, { backend: 'codex', agent: 'code-reviewer', cwd, createdAt: 1 }, SRC_SID);
    await recorder.saveJobs(SRC_SID, {
      jobs: [{ conversationId: convCodex, toolUseId: 'toolu_dlg_codex', description: 'review', agent: 'code-reviewer', background: true, state: 'done', startedAt: 1 }],
      pendingNotifications: [],
    });
    recorder.write(SRC_SID, [
      cosyeeUsageEvent('toolu_dlg_codex', { at: 1000, id: 'codex:t1:turn1:1', turn: 0, input: 500, create: 0, read: 500, rate: 50, output: 10, model: 'gpt-5.4', tools: ['agy_toolu_dlg_codex_c1'] }, 272000),
      // 同 id 重发：更新 output 与 tools
      cosyeeUsageEvent('toolu_dlg_codex', { at: 2000, id: 'codex:t1:turn1:1', turn: 0, input: 500, create: 0, read: 500, rate: 50, output: 80, model: 'gpt-5.4', tools: ['agy_toolu_dlg_codex_c2'] }, 272000),
    ]);

    for (const tid of ['toolu_dlg_codex', 'new_delegate']) recorder.write(SRC_SID, [
      cosyeeUsageEvent(tid, { id: 'codex:t1:turn1:1', at: 3000, turn: 0, input: 8000, output: 800, create: 0, read: 0, rate: 0 }),
      cosyeeUsageEvent(tid, { id: 'late', at: 3001, turn: 0, input: 7000, create: 0, read: 0, rate: 0 }),
    ]);

    // 分支会话里的 agy 委派（没有 jobs.json：agentId 回退 toolUseId，source 从 point.id 前缀推算）
    recorder.write(FORK_SID, [
      cosyeeUsageEvent('toolu_dlg_agy', { id: 'agy:s1:t1:1', turn: 0, input: 10000, create: 0, read: 0, rate: 0, output: 0, model: 'gemini-2.5-pro', estimated: true }, 1048576),
      // PromptResponse 分摊后同 id 覆盖，单次请求去掉 estimated
      cosyeeUsageEvent('toolu_dlg_agy', { id: 'agy:s1:t1:1', turn: 0, input: 2000, create: 0, read: 7500, rate: (7500 / 9500) * 100, output: 500, model: 'gemini-2.5-pro' }, 1048576),
    ]);

    const sessions = testSessions(new DotState(stores.track(new StateStore(path.join(tmp, 'state.json')))), {
      isDeleted: () => false,
      pinKind: () => null,
      forkOf: (sid) => sid === FORK_SID ? { src: SRC_SID, at: 3000, until: 2000 } : undefined,
      delegateEntries: (sid, tid) => recorder.read(sid, tid),
      delegateUsages: (sid, until) => recorder.listUsage(sid, until),
    });

    onTestFinished(() => sessions.transcripts.titles.close());
    const items = await sessions.subagentCosts(FORK_SID, cwd, BUILTIN_PRICES);
    expect(items).toHaveLength(3);
    expect((await sessions.usage(FORK_SID, cwd)).subs.total.input).toBe(3500);
    expect(JSON.stringify(items)).not.toContain(convCodex);

    // 1. 原生子代理（从源会话继承）：source='native'，points 合并了 tu_1 / tu_2，output 取 150
    const nat = items.find((i) => i.agentId === 'n1')!;
    expect(nat).toMatchObject({
      agentId: 'n1',
      toolUseId: 'toolu_native_1',
      agentType: 'Explore',
      source: 'native',
      requests: 1,
      unpriced: 0,
      models: ['claude-sonnet-4-5-20250929'],
    });
    expect(nat.points).toHaveLength(1);
    expect(nat.points![0]).toMatchObject({ id: 'msg_n1', turn: 0, input: 1000, create: 0, read: 4000, output: 150, tools: ['tu_1', 'tu_2'] });
    const natReq = { model: 'claude-sonnet-4-5-20250929', input: 1000, create: 0, create1h: 0, read: 4000, output: 150 };
    expect(nat.cost).toEqual(requestCost(BUILTIN_PRICES, natReq));

    // 2. 源会话里的 codex 委派：去重后 1 条请求，source='codex'，agentType='code-reviewer'
    const cdx = items.find((i) => i.toolUseId === 'toolu_dlg_codex')!;
    expect(cdx).toMatchObject({
      agentId: 'toolu_dlg_codex',
      toolUseId: 'toolu_dlg_codex',
      agentType: 'code-reviewer',
      source: 'codex',
      requests: 1,
      models: ['gpt-5.4'],
    });
    expect(cdx.points).toHaveLength(1);
    expect(cdx.points![0]).toMatchObject({ id: 'codex:t1:turn1:1', output: 80, tools: ['agy_toolu_dlg_codex_c1', 'agy_toolu_dlg_codex_c2'] });
    const cdxReq = { model: 'gpt-5.4', input: 500, create: 0, create1h: 0, read: 500, output: 80 };
    const cdxCost = requestCost(BUILTIN_PRICES, cdxReq);
    if (cdxCost) {
      expect(cdx.cost).toEqual(addCost(ZERO_COST, cdxCost));
      expect(cdx.uncached).toBeCloseTo(uncachedCost(BUILTIN_PRICES, cdxReq)!, 12);
    } else {
      expect(cdx.unpriced).toBe(1);
    }

    // 3. 分支会话里的 agy 委派：后到覆盖，source='agy'，agentId=toolUseId，无 agentType
    const agy = items.find((i) => i.toolUseId === 'toolu_dlg_agy')!;
    expect(agy).toMatchObject({
      agentId: 'toolu_dlg_agy',
      toolUseId: 'toolu_dlg_agy',
      source: 'agy',
      requests: 1,
      models: ['gemini-2.5-pro'],
    });
    expect(agy.agentType).toBeUndefined();
    expect(agy.points).toHaveLength(1);
    expect(agy.points![0]).toMatchObject({ id: 'agy:s1:t1:1', input: 2000, read: 7500, output: 500 });
    expect(agy.points![0]!.estimated).toBeUndefined();
  });
});

describe('DelegateJobs 用量页脚与进度提醒', () => {
  const backend: DelegateBackend = {
    id: 'fake',
    label: 'Fake',
    available: () => true,
    models: async () => ({ models: [], current: null, at: 0 }),
    run: async () => ({ stopReason: 'end_turn', response: 'ok', sessionId: 's1', toolCalls: 0 }),
  };
  const ctx = { cwd: '/work', backend, agents: { cwd: '', configDir: '', disabled: [] } };
  const noGit = async () => {
    throw new Error('no git');
  };
  const done = (usage?: Json) => ({ stopReason: 'end_turn', response: 'ok', sessionId: 's1', toolCalls: 1, ...(usage ? { usage } : {}) });
  const pt = (id: string, over: Partial<CachePoint> = {}): CachePoint => ({ id, turn: 0, input: 0, create: 0, read: 0, rate: 0, output: 0, ...over });
  const call = async (jobs: DelegateJobs, background = false): Promise<string> =>
    (await jobs.callTool('delegate', { agent: 'general-purpose', description: '查 日志', prompt: 'p', run_in_background: background }, ctx, 'toolu_u', new AbortController().signal))
      .content[0].text;
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

  it('<usage> 按点 id 累计：估算点换精确值 / 流式补全是覆盖，优先于后端整轮合计', async () => {
    let t = 1000;
    const jobs = new DelegateJobs({
      git: noGit,
      now: () => t,
      run: async (o: BackendRunOptions) => {
        // 两个估算点随后被分摊值同 id 替换
        o.onUsage?.(pt('a', { input: 10273, estimated: true }), null);
        o.onUsage?.(pt('b', { input: 11198, estimated: true }), null);
        o.onUsage?.(pt('a', { input: 6000, read: 3900, output: 300, estimated: true, allocated: true }), null);
        o.onUsage?.(pt('b', { input: 6865, read: 4014, output: 392, estimated: true, allocated: true }), null);
        // 同一消息分段到达：输出只增不减
        o.onUsage?.(pt('c', { input: 100, create: 500, read: 1400, output: 120 }), null);
        o.onUsage?.(pt('c', { input: 100, create: 500, read: 1400, output: 50 }), null);
        t = 1500;
        return done({ totalTokens: 7 });
      },
    });
    expect(await call(jobs)).toContain(
      '<usage>input_tokens: 12965\ncache_read_tokens: 9314\ncache_write_tokens: 500\noutput_tokens: 812\ntotal_tokens: 23591\ntool_uses: 1\nduration_ms: 500</usage>',
    );
  });

  it('后端不报 token（没有点或只报 credits）时四个字段缺省', async () => {
    const jobs = new DelegateJobs({
      git: noGit,
      now: () => 0,
      run: async (o: BackendRunOptions) => {
        o.onUsage?.(pt('kiro', { credits: 0.05 }), null);
        return done();
      },
    });
    expect(await call(jobs)).toContain('<usage>tool_uses: 1\nduration_ms: 0</usage>');
  });

  it('token 阈值按最近一次请求的上下文计，与时间阈值各只提醒一次，不打断任务；续跑重新计', async () => {
    const notices: DelegateProgressNotice[] = [];
    const finished: DelegateNotification[] = [];
    let finish!: () => void;
    let opts!: BackendRunOptions;
    const jobs = new DelegateJobs({
      git: noGit,
      warnTokens: 1000,
      warnAfterMs: 20,
      onProgress: (n) => notices.push(n),
      onFinish: (n) => finished.push(n),
      run: (o: BackendRunOptions) => {
        opts = o;
        o.onSession?.('s1');
        return new Promise((r) => (finish = () => r(done())));
      },
    });
    await call(jobs, true);
    for (let i = 0; i < 400 && !opts; i++) await wait(5);
    opts.onUsage?.(pt('a', { input: 900 }), null);
    opts.onUsage?.(pt('a', { input: 900 }), null);
    expect(notices.filter((n) => n.kind === 'tokens')).toHaveLength(0);
    // 上下文只有 200：按累计口径（1101）会越线，按单次上下文不越线
    opts.onUsage?.(pt('b', { read: 200, output: 1 }), null);
    expect(notices.filter((n) => n.kind === 'tokens')).toHaveLength(0);
    opts.onUsage?.(pt('c', { input: 5000 }), null);
    for (let i = 0; i < 400 && notices.length < 2; i++) await wait(5);
    await wait(60);
    expect(notices.map((n) => n.kind).sort()).toEqual(['time', 'tokens']);
    const cid = jobs.list()[0]!.conversationId;
    const byTokens = notices.find((n) => n.kind === 'tokens')!;
    expect(byTokens).toMatchObject({ conversationId: cid, toolUseId: 'toolu_u', description: '查 日志', contextTokens: 5000 });
    expect(byTokens.text).toContain(`conversation_id: ${cid}`);
    expect(byTokens.text).toContain('description: 查 日志');
    expect(byTokens.text).toContain('context_tokens: 5000');
    expect(byTokens.text).toMatch(/elapsed_ms: \d+/);
    expect(byTokens.text).toContain('delegate_send');
    expect(byTokens.text).toContain('delegate_stop');
    for (const n of notices) {
      expect(n.text).not.toMatch(/cosyee/i);
      // 不能被认成完成通知
      expect(parseDelegateNotification(n.text)).toBeNull();
    }
    expect(jobs.list()[0]!.state).toBe('running');
    expect(opts.signal.aborted).toBe(false);
    expect(finished).toHaveLength(0);
    finish();
    for (let i = 0; i < 400 && !finished.length; i++) await wait(5);
    expect(finished).toHaveLength(1);

    // 续跑是新的一次运行
    notices.length = 0;
    await jobs.callTool('delegate_send', { conversation_id: cid, message: 'more' }, ctx, 'toolu_u2', new AbortController().signal);
    for (let i = 0; i < 400 && !notices.length; i++) await wait(5);
    expect(notices.map((n) => n.kind)).toEqual(['time']);
    expect(notices[0]!.contextTokens).toBeUndefined();
    expect(notices[0]!.text).toContain('context_tokens: unknown');
    finish();
  });

  it('前台委派不提醒；任务提前结束后时间提醒不再触发', async () => {
    const notices: DelegateProgressNotice[] = [];
    const make = (ms: number) =>
      new DelegateJobs({
        git: noGit,
        warnTokens: 10,
        warnAfterMs: 20,
        onProgress: (n) => notices.push(n),
        run: async (o: BackendRunOptions) => {
          o.onUsage?.(pt('a', { input: 100 }), null);
          await wait(ms);
          return done();
        },
      });
    await call(make(50));
    expect(notices).toHaveLength(0);

    const quick = make(0);
    await call(quick, true);
    for (let i = 0; i < 400 && quick.list()[0]!.state === 'running'; i++) await wait(5);
    await wait(50);
    expect(notices.map((n) => n.kind)).toEqual(['tokens']);
  });
});
