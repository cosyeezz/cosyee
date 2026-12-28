import { describe, expect, it } from 'vitest';
import type { DelegateJobInfo, SessionActivity, SkillLoad, SubagentRun, Turn } from '@cosyee/shared';
import { applyEvents, initState } from '../../core/reducer';
import { collectActivity, mergeActivitySummary } from './sessionActivity';

const mkTurn = (over: Partial<Turn> = {}): Turn => ({
  id: 't1',
  userText: 'hi',
  attachments: [],
  status: 'done',
  statusText: '',
  steps: [],
  answer: '',
  subagents: [],
  startedAt: 1,
  ...over,
});

const mkRun = (toolUseId: string, over: Partial<SubagentRun> = {}): SubagentRun => ({
  toolUseId,
  title: `任务 ${toolUseId}`,
  status: 'done',
  turn: mkTurn({ id: `sub-${toolUseId}` }),
  ...over,
});

const mkSkill = (id: string, name: string, over: Partial<SkillLoad> = {}): SkillLoad => ({
  id,
  name,
  source: 'model',
  status: 'loaded',
  ...over,
});

describe('collectActivity', () => {
  it('子代理按 toolUseId 去重：保留首次出现顺序，内容与 turnId 取最后一份', () => {
    const t1 = mkTurn({
      id: 't1',
      subagents: [
        mkRun('A1', { status: 'error', title: '旧标题' }),
        mkRun('A2', { status: 'done', title: '第二个' }),
      ],
    });
    const t2 = mkTurn({
      id: 't2',
      status: 'running',
      subagents: [
        mkRun('A1', { status: 'running', title: '恢复后' }),
        mkRun('A3', { status: 'running', title: '第三个' }),
      ],
    });
    const res = collectActivity([t1, t2], []);
    expect(res.runs.map((r) => [r.run.toolUseId, r.turnId, r.run.status, r.run.title])).toEqual([
      ['A1', 't2', 'running', '恢复后'],
      ['A2', 't1', 'done', '第二个'],
      ['A3', 't2', 'running', '第三个'],
    ]);
  });

  it('技能跨轮拼接；已结束轮里的 loading 按 loaded 处理，进行中轮保持 loading', () => {
    const t1 = mkTurn({
      id: 't1',
      status: 'interrupted',
      skills: [mkSkill('s1', 'verify', { status: 'loading' })],
    });
    const tErr = mkTurn({
      id: 'tErr',
      status: 'error',
      skills: [mkSkill('sErr', 'plan', { status: 'loading' })],
      steps: [{ kind: 'tool', id: 'mErr', name: 'mcp__err__ping', input: {}, summary: '' }],
    });
    const t2 = mkTurn({
      id: 't2',
      status: 'running',
      skills: [mkSkill('s2', 'debug', { status: 'loading' })],
    });
    const res = collectActivity([t1, tErr, t2], []);
    expect(res.skills.map((s) => [s.name, s.status])).toEqual([
      ['verify', 'loaded'],
      ['plan', 'loaded'],
      ['debug', 'loading'],
    ]);
    expect(res.mcp[0].running).toBe(false);
    expect(res.mcp[0].tools[0].running).toBe(false);
  });

  it('MCP 跨轮按服务器与工具合并：calls 拼接、callCount 累加、failed 取或；已结束轮不算 running', () => {
    const t1 = mkTurn({
      id: 't1',
      status: 'done',
      steps: [
        { kind: 'tool', id: 'm1', name: 'mcp__pw__nav', input: { u: 1 }, summary: '', result: { content: 'ok', isError: false } },
        // 已结束的轮里没等到结果的调用不算 running
        { kind: 'tool', id: 'm2', name: 'mcp__docs__search', input: { q: 'a' }, summary: '' },
      ],
    });
    const t2 = mkTurn({
      id: 't2',
      status: 'running',
      steps: [
        { kind: 'tool', id: 'm3', name: 'mcp__pw__nav', input: { u: 2 }, summary: '', result: { content: 'err', isError: true } },
        { kind: 'tool', id: 'm4', name: 'mcp__pw__click', input: {}, summary: '' },
      ],
    });
    const res = collectActivity([t1, t2], ['pw', 'docs']);
    expect(res.mcp).toHaveLength(2);
    const [pw, docs] = res.mcp;
    expect(pw.server).toBe('pw');
    expect(pw.callCount).toBe(3);
    expect(pw.failed).toBe(true);
    expect(pw.running).toBe(true);
    expect(pw.tools.map((t) => [t.tool, t.calls.length, t.failed, t.running])).toEqual([
      ['nav', 2, true, false],
      ['click', 1, false, true],
    ]);
    expect(docs.server).toBe('docs');
    expect(docs.callCount).toBe(1);
    expect(docs.running).toBe(false);
    expect(docs.tools[0].running).toBe(false);
  });

  it('mcpServers 变化时缓存失效，按新服务器列表重新拆名', () => {
    const t = mkTurn({
      id: 't1',
      status: 'done',
      steps: [{ kind: 'tool', id: 'm1', name: 'mcp__foo__bar__baz', input: {}, summary: '', result: { content: 'ok', isError: false } }],
    });
    const first = collectActivity([t], []);
    expect(first.mcp[0].server).toBe('foo');
    expect(first.mcp[0].tools[0].tool).toBe('bar__baz');

    const second = collectActivity([t], ['foo__bar']);
    expect(second.mcp[0].server).toBe('foo__bar');
    expect(second.mcp[0].tools[0].tool).toBe('baz');
  });

  it('经 reducer 回放：新用户消息与 compact_boundary 之后仍保留旧子代理', () => {
    const s = applyEvents(
      initState(),
      [
        { type: 'cosyee_user', text: '第一问', at: 1 },
        {
          type: 'assistant',
          parent_tool_use_id: null,
          message: { id: 'm1', role: 'assistant', content: [{ type: 'tool_use', id: 'A1', name: 'Agent', input: { description: '旧调研', prompt: 'p' } }] },
        },
        {
          type: 'user',
          parent_tool_use_id: null,
          message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'A1', content: [{ type: 'text', text: '完成' }] }] },
        },
        { type: 'result', subtype: 'success', is_error: false, result: '' },
        { type: 'system', subtype: 'compact_boundary', compact_metadata: { trigger: 'manual', pre_tokens: 10000 } },
        { type: 'cosyee_user', text: '压缩后的新问题', at: 2 },
        { type: 'assistant', parent_tool_use_id: null, message: { id: 'm2', role: 'assistant', content: [{ type: 'text', text: '好的' }] } },
        { type: 'result', subtype: 'success', is_error: false, result: '' },
      ],
      100,
    );
    const act = collectActivity(s.turns, []);
    expect(act.runs).toHaveLength(1);
    expect(act.runs[0].run).toMatchObject({ toolUseId: 'A1', title: '旧调研', status: 'done' });
  });
});

describe('mergeActivitySummary（懒加载下以服务端汇总为准）', () => {
  it('汇总失败或尚未到达时，后台历史不计时、不进未结束列表', () => {
    const turns = [mkTurn({ subagents: [mkRun('old', { delegate: true, background: true, status: 'running' })] })];
    for (const missing of [null, undefined]) {
      const merged = mergeActivitySummary(collectActivity(turns, []), turns, missing, { turnOffset: 0, mcpServers: [] });
      expect(merged.live.runs).toBe(false);
      expect(merged.runs[0]?.run).toMatchObject({ status: 'done', delegateState: 'stopped', background: false });
    }
  });

  it('状态行只等待合并后仍运行的委派，执行前拒绝保留错误', async () => {
    const { getStatusLine } = await import('./format');
    const { canOpenSubagent, mergeDelegateRun, resolveDelegateState } = await import('../../core/delegateState');
    const live = { state: 'running' } as DelegateJobInfo;
    expect(canOpenSubagent(true, false, live)).toBe(false);
    expect(resolveDelegateState(mkRun('old', { delegate: true, owned: true, status: 'done' }), live)).toBe('running');
    const run = mkRun('fresh', { delegate: true, status: 'running', title: '新建' });
    const turn = mkTurn({ status: 'running', subagents: [run] });
    expect(getStatusLine(turn, 100, []).meta).not.toContain('子代理');
    expect(getStatusLine(turn, 100, []).text).toContain('委派子代理');
    turn.waitingTasks = [{ id: 'fresh', kind: 'awaited', description: '新建' }];
    for (const state of ['error', 'done', 'stopped'] as const) {
      const merged = mergeDelegateRun(run, undefined, { state } as DelegateJobInfo);
      expect(getStatusLine(turn, 100, [merged]).text).not.toMatch(/等待|委派/);
      expect(getStatusLine(turn, 100, [merged]).meta).not.toContain('子代理');
    }
    expect(getStatusLine(turn, 100, []).text).not.toMatch(/等待|委派/);
    expect(getStatusLine(turn, 100, [run]).text).toContain('等待后台');
    const rejected = mergeDelegateRun({ ...run, status: 'error', turn: { ...run.turn, answer: '拒绝派发' } });
    expect(resolveDelegateState(rejected)).toBe('error');
    expect(rejected.turn.answer).toBe('拒绝派发');
  });

  it('新建委派先收到工具卡再收到任务快照，不闪已结束', () => {
    const { turns } = applyEvents(initState(), [
      { type: 'cosyee_user', text: '执行', at: 1 },
      { type: 'assistant', parent_tool_use_id: null, message: { id: 'm', role: 'assistant', content: [{ type: 'tool_use', id: 'fresh', name: 'mcp__cosyee__delegate', input: { description: '新建' } }] } },
    ], 100);
    const local = collectActivity(turns, []);
    expect(local.runs[0]?.run.delegate).toBe(true);
    const opts = { turnOffset: 0, mcpServers: [] };
    expect(mergeActivitySummary(local, turns, null, opts).runs).toEqual([]);
    const delegates = [{ toolUseId: 'fresh', state: 'running' } as DelegateJobInfo];
    expect(mergeActivitySummary(local, turns, null, { ...opts, delegates }).runs[0]?.run.status).toBe('running');
  });

  const summary = (over: Partial<SessionActivity> = {}): SessionActivity => ({
    version: 'v1', subagents: [], skills: [], mcp: [], toolCalls: {}, skillCalls: {}, ...over,
  });

  it('未加载轮的子代理建占位行，已加载的用实时 run，汇总之后新出现的排在最后；委派占位行以任务快照状态为准', () => {
    const live = mkRun('tu-live', { status: 'running' });
    const fresh = mkRun('tu-fresh');
    const turns = [mkTurn({ id: 't5', subagents: [live, fresh] })];
    const local = collectActivity(turns, []);
    const merged = mergeActivitySummary(local, turns, summary({
      subagents: [
        { toolUseId: 'tu-old', title: '早先的委派', delegate: true, background: true, status: 'running', turn: 1 },
        { toolUseId: 'tu-native', title: '原生', subagentType: 'Explore', status: 'done', turn: 2 },
        { toolUseId: 'tu-live', title: '实时', status: 'running', turn: 5 },
      ],
    }), {
      turnOffset: 5,
      mcpServers: [],
      delegates: [{ toolUseId: 'tu-old', state: 'paused' } as DelegateJobInfo],
    });
    expect(merged.runs.map((r) => r.run.toolUseId)).toEqual(['tu-old', 'tu-native', 'tu-live', 'tu-fresh']);
    expect(merged.runs[0]).toMatchObject({ turnId: 't1', placeholder: true, run: { status: 'running', delegateState: 'paused' } });
    expect(merged.runs[1]).toMatchObject({ turnId: 't2', placeholder: true, run: { status: 'done' } });
    expect(merged.runs[2]!.run).toBe(live);
    expect(merged.live.runs).toBe(true);
  });

  it('技能：早于已加载第一轮的从汇总补在前面；MCP：汇总次数减去已加载已结束轮次的差额记为 hidden', () => {
    const step = (id: string, name: string) => ({ kind: 'tool', id, name, input: {}, result: { content: 'ok' } }) as unknown as Turn['steps'][number];
    const turns = [mkTurn({ id: 't3', steps: [step('s1', 'mcp__github__list_issues')], skills: [mkSkill('k1', 'pdf')] })];
    const local = collectActivity(turns, ['github']);
    const merged = mergeActivitySummary(local, turns, summary({
      skills: [
        { name: 'hello', source: 'model', status: 'loaded', turn: 0, historyId: 'old-call' },
        { name: 'pdf', source: 'model', status: 'loaded', turn: 3 },
      ],
      mcp: [
        { server: 'github', tool: 'list_issues', calls: 4 },
        { server: 'linear', tool: 'get_issue', calls: 2 },
      ],
    }), { turnOffset: 3, mcpServers: ['github'] });
    expect(merged.skills.map((s) => s.name)).toEqual(['hello', 'pdf']);
    expect(merged.skills[0]?.historyId).toBe('old-call');
    const gh = merged.mcp.find((g) => g.server === 'github')!;
    expect(gh.tools[0]).toMatchObject({ tool: 'list_issues', hidden: 3 });
    expect(gh.callCount).toBe(4);
    const linear = merged.mcp.find((g) => g.server === 'linear')!;
    expect(linear.tools[0]).toMatchObject({ tool: 'get_issue', calls: [], hidden: 2 });
  });

  it('已加载的委派缺路线时用汇总补上路线与模型；已有路线或原生子代理不动', () => {
    const route = { backend: 'codex' as const, accountId: 'cx-1', model: 'gpt-6.2-sol', effort: 'medium' };
    const bare = mkRun('tu-bare', { delegate: true });
    const routed = mkRun('tu-routed', { delegate: true, route: { backend: 'dsh', accountId: 'd1' } });
    const native = mkRun('tu-native');
    const turns = [mkTurn({ id: 't0', subagents: [bare, routed, native] })];
    const local = collectActivity(turns, []);
    const merged = mergeActivitySummary(local, turns, summary({
      subagents: [
        { toolUseId: 'tu-bare', title: 'b', delegate: true, subagentType: 'verify', status: 'done', route, model: route.model, effort: route.effort, turn: 0 },
        { toolUseId: 'tu-routed', title: 'r', delegate: true, status: 'done', route, turn: 0 },
        { toolUseId: 'tu-native', title: 'n', status: 'done', route, turn: 0 },
      ],
    }), { turnOffset: 0, mcpServers: [] });
    expect(merged.runs[0]!.run).toMatchObject({ toolUseId: 'tu-bare', route, model: 'gpt-6.2-sol', effort: 'medium', subagentType: 'verify' });
    expect(merged.runs[1]!.run).toBe(routed);
    expect(merged.runs[2]!.run).toBe(native);
  });

  it('没有汇总时原样返回本地统计', () => {
    const turns = [mkTurn({ subagents: [mkRun('a')] })];
    const local = collectActivity(turns, []);
    expect(mergeActivitySummary(local, turns, null, { turnOffset: 0, mcpServers: [] })).toBe(local);
  });
});
