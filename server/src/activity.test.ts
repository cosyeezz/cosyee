import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DELEGATE_BG_MARKER,
  DELEGATE_ROUTE_SUBTYPE,
  type DelegateRunRoute,
  formatDelegateNotification,
} from '@cosyee/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SessionActivityService, computeSessionActivity } from './activity.js';
import type { BackendRunOptions, DelegateBackend } from './delegate/backend.js';
import type { GitRunner } from './delegate/context.js';
import { DelegateJobs } from './delegate/jobsFixture.js';
import { DelegateRecorder, type DelegateIndexEntry } from './delegate/recordFixture.js';
import { encodeCwd } from './engine/shared/pathIds.js';
import { testSessions } from './session/sessionFixture.js';
import { DotState } from './state.js';
import { HistoryFilter, sliceHistoryPage } from './engine/shared/history.js';
import { StateStore } from './workspaces.js';
import { TestStores } from '../test-setup/state-stores.js';

const CWD = '/tmp/activity-test-proj';
const SID = '11111111-1111-4111-8111-111111111111';

function jline(obj: Record<string, unknown>): string {
  return JSON.stringify(obj);
}

function makeSessionLayout(root: string, sid = SID, cwd = CWD): { projectsDir: string; sessionFile: string; subDir: string } {
  const projectsDir = path.join(root, 'projects');
  const projDir = path.join(projectsDir, encodeCwd(cwd));
  const subDir = path.join(projDir, sid, 'subagents');
  fs.mkdirSync(subDir, { recursive: true });
  const sessionFile = path.join(projDir, `${sid}.jsonl`);
  return { projectsDir, sessionFile, subDir };
}

describe('DelegateRecorder index.json（不淘汰委派索引与旧会话回填）', () => {
  let tmp: string;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-delegate-index-'));
  });

  afterEach(async () => {
    await DelegateRecorder.closeAll();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it.each(['回填失败', '读中保存', '连续保存'])('活动缓存只认读取前后稳定的委派版本：%s', async mode => {
    let now = 11;
    const rec = new DelegateRecorder(tmp, undefined, { now: () => now });
    const file = path.join(tmp, 'main.jsonl');
    const timestamp = new Date().toISOString();
    fs.writeFileSync(file, [
      { type: 'user', uuid: 'u', parentUuid: null, timestamp, message: { role: 'user', content: 'u' } },
      { type: 'assistant', uuid: 'a', parentUuid: 'u', timestamp, message: { role: 'assistant', id: 'm', content: [
        { type: 'tool_use', id: 't', name: 'mcp__cosyee__delegate', input: { agent: 'Explore', description: 'd' } },
      ] } },
    ].map(jline).join('\n') + '\n');
    const save = (state: 'running' | 'done' | 'error') => rec.saveJobs(SID, { pendingNotifications: [], jobs: [{
      conversationId: 'conv', toolUseId: 't', description: 'd', agent: 'Explore', background: true, state, startedAt: 1,
      ...(state === 'running' ? {} : { endedAt: 5 }),
    }] });
    const db = rec['store']['db'];
    if (mode === '回填失败') db.exec(`CREATE TRIGGER broken BEFORE INSERT ON versions BEGIN SELECT RAISE(ABORT,'rollback'); END`);
    await save('running');
    const first = await rec.indexMtime(SID);
    let reads = 0;
    const read = rec.readIndex.bind(rec);
    rec.readIndex = async id => {
      const data = await read(id);
      reads++;
      if (reads === 1 && mode !== '回填失败') await save('done');
      if (reads === 2 && mode === '连续保存') await save('error');
      return data;
    };
    const svc = new SessionActivityService({ sessions: { locate: async () => ({ file, dir: tmp }) }, delegateRecord: rec });
    const status = async () => (await svc.get(SID, tmp)).subagents[0]?.status;
    if (mode === '回填失败') {
      expect(await status()).toBe('running');
      await save('done');
      const done = await rec.indexMtime(SID);
      expect.soft(done).toBeGreaterThan(first);
      expect.soft(await status()).toBe('done');
      now++;
      await save('done');
      expect.soft(await rec.indexMtime(SID)).toBe(done);
      db.exec('DROP TRIGGER broken');
      await rec.readIndex(SID);
      expect(await rec.indexMtime(SID)).toBeGreaterThan(done);
    } else {
      expect(await status()).toBe('done');
      expect(reads).toBe(2);
      expect(svc['cache'].size).toBe(mode === '连续保存' ? 0 : 1);
      expect(await status()).toBe(mode === '连续保存' ? 'error' : 'done');
      expect(reads).toBe(mode === '连续保存' ? 3 : 2);
    }
  });

  it('upsertIndex 原子写入、按 toolUseId 合并更新且不淘汰；deleteSession 一并删除', async () => {
    const rec = new DelegateRecorder(tmp);
    const route: DelegateRunRoute = { backend: 'codex', accountId: 'acc1', model: 'gpt-5.4', effort: 'high' };

    await rec.upsertIndex(SID, [
      {
        toolUseId: 'tu_1',
        conversationId: 'dlg_000000000000000000000001',
        description: 'first task',
        agent: 'Explore',
        background: true,
        state: 'running',
        startedAt: 1000,
        route,
      },
    ]);

    // 后续状态更新不带 route 时保留已有的 route
    await rec.upsertIndex(SID, [
      {
        toolUseId: 'tu_1',
        conversationId: 'dlg_000000000000000000000001',
        description: 'first task',
        agent: 'Explore',
        background: true,
        state: 'done',
        startedAt: 1000,
        endedAt: 2500,
      },
      {
        toolUseId: 'tu_2',
        conversationId: 'dlg_000000000000000000000002',
        description: 'second task',
        agent: 'Plan',
        background: false,
        state: 'error',
        startedAt: 3000,
        endedAt: 3500,
        error: 'boom',
        wasForeground: true,
      },
    ]);

    const entries = await rec.readIndex(SID);
    expect(entries).toHaveLength(2);
    expect(entries[0]).toMatchObject({
      toolUseId: 'tu_1',
      state: 'done',
      endedAt: 2500,
      route,
    });
    expect(entries[1]).toMatchObject({
      toolUseId: 'tu_2',
      state: 'error',
      error: 'boom',
      wasForeground: true,
    });

    const mtime = await rec.indexMtime(SID);
    expect(mtime).toBeGreaterThan(0);

    await rec.deleteSession(SID);
    expect(fs.existsSync(path.join(tmp, SID))).toBe(false);
    expect(await rec.readIndex(SID)).toEqual([]);
  });

  it('旧会话无 index.json 时首次读取用 jobs.json + <toolUseId>.jsonl 里的 cosyee_delegate_route 回填一次', async () => {
    const rec = new DelegateRecorder(tmp);
    const sidDir = path.join(tmp, SID);
    fs.mkdirSync(sidDir, { recursive: true });

    // 写入旧版 jobs.json（无 index.json）
    fs.writeFileSync(path.join(sidDir, 'jobs.json'), JSON.stringify({
      jobs: [
        {
          conversationId: 'dlg_000000000000000000000011',
          toolUseId: 'tu_legacy_1',
          description: 'legacy job',
          agent: 'Explore',
          background: true,
          state: 'done',
          startedAt: 10_000,
          endedAt: 20_000,
        },
      ],
      pendingNotifications: [],
    }));

    // 写入该任务的 .jsonl，含两次 route 事件（应取最后一条）
    fs.writeFileSync(
      path.join(sidDir, 'tu_legacy_1.jsonl'),
      [
        jline({
          type: 'system',
          subtype: DELEGATE_ROUTE_SUBTYPE,
          backend: 'codex',
          account_id: 'acc_a',
          model: 'gpt-5.3',
          timestamp: '2026-01-01T00:00:10.000Z',
        }),
        jline({
          type: 'system',
          subtype: DELEGATE_ROUTE_SUBTYPE,
          backend: 'codex',
          account_id: 'acc_b',
          model: 'gpt-5.4',
          effort: 'medium',
          timestamp: '2026-01-01T00:00:15.000Z',
        }),
      ].join('\n') + '\n',
    );

    // 另外放一条已被旧版 MAX_JOBS 淘汰、但 .jsonl 仍在的记录
    fs.writeFileSync(
      path.join(sidDir, 'tu_evicted_old.jsonl'),
      [
        jline({
          type: 'system',
          subtype: DELEGATE_ROUTE_SUBTYPE,
          backend: 'agy',
          account_id: 'default',
          model: 'gemini-3-pro',
          timestamp: '2026-01-01T00:00:01.000Z',
        }),
        jline({
          type: 'assistant',
          timestamp: '2026-01-01T00:00:05.000Z',
          message: { id: 'm1', role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
        }),
      ].join('\n') + '\n',
    );

    const indexPath = path.join(sidDir, 'index.json');
    expect(fs.existsSync(indexPath)).toBe(false);

    const list = await rec.readIndex(SID);
    expect(fs.existsSync(indexPath)).toBe(false);
    expect(await new DelegateRecorder(tmp).readIndex(SID)).toEqual(list);
    expect(list).toHaveLength(2);

    const legacy = list.find((e) => e.toolUseId === 'tu_legacy_1');
    expect(legacy).toMatchObject({
      conversationId: 'dlg_000000000000000000000011',
      description: 'legacy job',
      agent: 'Explore',
      background: true,
      state: 'done',
      startedAt: 10_000,
      endedAt: 20_000,
      route: { backend: 'codex', accountId: 'acc_b', model: 'gpt-5.4', effort: 'medium' },
    });

    const evicted = list.find((e) => e.toolUseId === 'tu_evicted_old');
    expect(evicted).toMatchObject({
      toolUseId: 'tu_evicted_old',
      state: 'done',
      route: { backend: 'agy', accountId: 'default', model: 'gemini-3-pro' },
      startedAt: Date.parse('2026-01-01T00:00:01.000Z'),
      endedAt: Date.parse('2026-01-01T00:00:05.000Z'),
    });

    // 删掉 .jsonl 后再次读取仍直接命中 index.json，不丢数据
    fs.unlinkSync(path.join(sidDir, 'tu_legacy_1.jsonl'));
    const list2 = await rec.readIndex(SID);
    expect(list2.find((e) => e.toolUseId === 'tu_legacy_1')?.route?.model).toBe('gpt-5.4');
  });

  it('DelegateJobs 超过 50 条委派时 jobs.json 仍受 MAX_JOBS=50 限制，但 index.json 完整保留全部条目', async () => {
    const rec = new DelegateRecorder(tmp);
    const backend = {
      id: 'codex',
      label: 'Codex',
      run: async (_opts: BackendRunOptions) => ({
        sessionId: 'b_sess',
        text: 'done',
        stopReason: 'end_turn',
      }),
      models: async () => ({ models: [], at: 0 }),
    } as unknown as DelegateBackend;

    const jobs = new DelegateJobs({
      sessionId: SID,
      git: (async () => { throw new Error('no git'); }) as GitRunner,
      persist: rec.ports(SID).persist,
    });

    const total = 55;
    for (let i = 1; i <= total; i++) {
      await jobs.callTool(
        'delegate',
        { description: `task-${i}`, prompt: `do ${i}`, agent: 'Explore', run_in_background: false },
        { cwd: CWD, backend, agents: { cwd: CWD, configDir: tmp, disabled: [] } },
        `tu_many_${i}`,
        new AbortController().signal,
      );
    }
    await jobs.flushPersist();

    const persisted = rec.readJobs(SID);
    expect(persisted?.jobs.length).toBe(50);

    const indexed = await rec.readIndex(SID);
    expect(indexed.length).toBe(total);
    expect(indexed[0]?.toolUseId).toBe('tu_many_1');
    expect(indexed[total - 1]?.toolUseId).toBe(`tu_many_${total}`);
    expect(indexed.every((e) => e.state === 'done')).toBe(true);

  });
});

describe('SessionActivity 计算与缓存', () => {
  let tmp: string;
  let prevEnv: string | undefined;
  const stores = new TestStores();
  let store: StateStore;
  let dots: DotState;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-activity-'));
    prevEnv = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = tmp;
    store = stores.track(new StateStore(path.join(tmp, 'state.json')));
    dots = new DotState(store);
  });

  afterEach(async () => {
    if (prevEnv === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = prevEnv;
    await stores.close();
    await DelegateRecorder.closeAll();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('多轮子代理 / Skill / MCP 统计、turn 序号与分页 startTurn 一致，并排除 rewind 废弃分支与 cosyee 内置 MCP', async () => {
    const { sessionFile, subDir } = makeSessionLayout(tmp);
    const delegateRec = new DelegateRecorder(path.join(tmp, 'delegates'));

    const lines = [
      // Turn 0: 用户消息 + 原生 Agent + Skill(loaded) + Skill(error) + 外部 MCP + cosyee 内置 MCP
      jline({
        type: 'user',
        uuid: 'u0',
        parentUuid: null,
        timestamp: '2026-01-01T00:00:00.000Z',
        message: { role: 'user', content: '第一轮问题' },
      }),
      jline({
        type: 'assistant',
        uuid: 'a0',
        parentUuid: 'u0',
        timestamp: '2026-01-01T00:00:01.000Z',
        message: {
          id: 'msg_0',
          role: 'assistant',
          content: [
            { type: 'tool_use', id: 'tu_read_0', name: 'Read', input: { file_path: 'a.ts' } },
            { type: 'tool_use', id: 'tu_mcp_1', name: 'mcp__github__list_issues', input: {} },
            { type: 'tool_use', id: 'tu_mcp_2', name: 'mcp__github__list_issues', input: {} },
            { type: 'tool_use', id: 'tu_mcp_3', name: 'mcp__linear__get_issue', input: {} },
            { type: 'tool_use', id: 'tu_cosyee_aux', name: 'mcp__cosyee__delegate_result', input: { result_id: 'res_1' } },
            { type: 'tool_use', id: 'tu_skill_ok', name: 'Skill', input: { skill: 'cosyee:hello' } },
            { type: 'tool_use', id: 'tu_skill_err', name: 'Skill', input: { skill: 'broken-skill' } },
            { type: 'tool_use', id: 'tu_agent_0', name: 'Agent', input: { description: '探索代码', subagent_type: 'Explore', model: 'sonnet' } },
          ],
        },
      }),
      jline({
        type: 'user',
        uuid: 'tr0',
        parentUuid: 'a0',
        timestamp: '2026-01-01T00:00:05.000Z',
        toolUseResult: { agentId: 'a_native_0' },
        message: {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 'tu_read_0', content: 'ok' },
            { type: 'tool_result', tool_use_id: 'tu_skill_ok', content: 'Base directory for this skill: /hello\n\n# Original hello' },
            { type: 'tool_result', tool_use_id: 'tu_skill_err', content: '<tool_use_error>not found</tool_use_error>', is_error: true },
            { type: 'tool_result', tool_use_id: 'tu_agent_0', content: 'done\nagentId: a_native_0' },
          ],
        },
      }),
      // 被 rewind 废弃的分支（从 u0 分叉出去的另一条用户消息），不应计入统计
      jline({
        type: 'user',
        uuid: 'u_dead',
        parentUuid: 'tr0',
        timestamp: '2026-01-01T00:00:06.000Z',
        message: { role: 'user', content: '被撤回的提问' },
      }),
      jline({
        type: 'assistant',
        uuid: 'a_dead',
        parentUuid: 'u_dead',
        timestamp: '2026-01-01T00:00:07.000Z',
        message: {
          id: 'msg_dead',
          role: 'assistant',
          content: [
            { type: 'tool_use', id: 'tu_dead_mcp', name: 'mcp__ghost__ping', input: {} },
            { type: 'tool_use', id: 'tu_dead_skill', name: 'Skill', input: { skill: 'ghost-skill' } },
          ],
        },
      }),
      // Turn 1: 本地命令 /compact（仍占一个 turnOpener，但不是 user skill）
      jline({
        type: 'user',
        uuid: 'u1',
        parentUuid: 'tr0',
        timestamp: '2026-01-01T00:00:10.000Z',
        message: { role: 'user', content: '<command-name>/compact</command-name>' },
      }),
      // Turn 2: 用户手动触发 /deploy 技能 + 后台委派子代理 + 旧版 Task 工具
      jline({
        type: 'user',
        uuid: 'u2',
        parentUuid: 'u1',
        timestamp: '2026-01-01T00:00:20.000Z',
        message: { role: 'user', content: '<command-name>/deploy</command-name><command-args>prod</command-args>' },
      }),
      jline({
        type: 'user',
        uuid: 'u2_meta',
        parentUuid: 'u2',
        isMeta: true,
        timestamp: '2026-01-01T00:00:20.500Z',
        message: { role: 'user', content: 'Base directory for this skill: /skills/deploy\n\n# Deploy steps' },
      }),
      jline({
        type: 'assistant',
        uuid: 'a2',
        parentUuid: 'u2_meta',
        timestamp: '2026-01-01T00:00:21.000Z',
        message: {
          id: 'msg_2',
          role: 'assistant',
          content: [
            { type: 'tool_use', id: 'tu_del_bg', name: 'mcp__cosyee__delegate', input: { description: '后台实现', agent: 'general-purpose' } },
            { type: 'tool_use', id: 'tu_task_legacy', name: 'Task', input: { description: '旧版任务', subagent_type: 'Plan' } },
          ],
        },
      }),
      jline({
        type: 'user',
        uuid: 'tr2',
        parentUuid: 'a2',
        timestamp: '2026-01-01T00:00:22.000Z',
        message: {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 'tu_del_bg', content: `${DELEGATE_BG_MARKER}\nconversation_id: dlg_bg1` },
            { type: 'tool_result', tool_use_id: 'tu_task_legacy', content: 'ok' },
          ],
        },
      }),
      // 后台委派完成通知（落盘在主会话里，随后会被索引 / 实时态覆盖）
      jline({
        type: 'user',
        uuid: 'u2_note',
        parentUuid: 'tr2',
        timestamp: '2026-01-01T00:00:30.000Z',
        message: {
          role: 'user',
          content: formatDelegateNotification({
            conversationId: 'dlg_bg1',
            toolUseId: 'tu_del_bg',
            status: 'done',
            description: '后台实现',
            result: 'all good',
          }),
        },
      }),
    ];
    fs.writeFileSync(sessionFile, lines.join('\n') + '\n');

    // 原生子代理 meta.json 与 jsonl（含工具调用和 Skill 调用，以及一条失败 Skill）
    fs.writeFileSync(
      path.join(subDir, 'agent-a_native_0.meta.json'),
      JSON.stringify({
        toolUseId: 'tu_agent_0',
        agentType: 'Explore',
        description: '探索代码',
        pickedEffortModel: 'claude-haiku-4-5',
        requestShape: 'foreground',
        finished: true,
      }),
    );
    fs.writeFileSync(
      path.join(subDir, 'agent-a_native_0.jsonl'),
      [
        jline({
          type: 'user',
          timestamp: '2026-01-01T00:00:01.200Z',
          message: { role: 'user', content: 'explore' },
        }),
        jline({
          type: 'assistant',
          timestamp: '2026-01-01T00:00:02.000Z',
          effort: 'low',
          message: {
            id: 'sub_m1',
            role: 'assistant',
            model: 'claude-sonnet-4-6',
            content: [
              { type: 'tool_use', id: 'sub_t1', name: 'Read', input: { file_path: 'b.ts' } },
              { type: 'tool_use', id: 'sub_t2', name: 'Grep', input: { pattern: 'foo' } },
              { type: 'tool_use', id: 'sub_sk1', name: 'Skill', input: { skill: 'sub-skill' } },
              { type: 'tool_use', id: 'sub_sk_err', name: 'Skill', input: { skill: 'sub-bad' } },
            ],
          },
        }),
        jline({
          type: 'user',
          timestamp: '2026-01-01T00:00:04.800Z',
          message: {
            role: 'user',
            content: [
              { type: 'tool_result', tool_use_id: 'sub_sk1', content: 'ok' },
              { type: 'tool_result', tool_use_id: 'sub_sk_err', content: 'err', is_error: true },
            ],
          },
        }),
      ].join('\n') + '\n',
    );

    // 委派索引写入路由与状态
    const delRoute: DelegateRunRoute = { backend: 'codex', accountId: 'acc_main', model: 'gpt-5.4', effort: 'high' };
    await delegateRec.upsertIndex(SID, [
      {
        toolUseId: 'tu_del_bg',
        conversationId: 'dlg_bg1',
        description: '后台实现',
        agent: 'general-purpose',
        background: true,
        state: 'done',
        startedAt: Date.parse('2026-01-01T00:00:21.000Z'),
        endedAt: Date.parse('2026-01-01T00:00:29.000Z'),
        route: delRoute,
      },
    ]);

    // 先验证 turn 序号与 sliceHistoryPage 的 range.startTurn 一致
    const hf = new HistoryFilter();
    lines.forEach((l, i) => hf.push(l, i + 1));
    const parsed = hf.parsed();
    const lastPage = sliceHistoryPage(parsed, { limit: 1 });
    expect(lastPage.range.startTurn).toBe(2); // Turn 0=第一轮, Turn 1=/compact, Turn 2=/deploy

    const sessions = testSessions(dots);
    let liveList: DelegateIndexEntry[] = [];
    const svc = new SessionActivityService({
      sessions,
      delegateRecord: delegateRec,
      liveDelegateIndex: () => liveList,
    });

    const act = await svc.get(SID, CWD);

    // 子代理列表（按出现顺序，turn 序号与全量活跃分支一致）
    expect(act.subagents).toHaveLength(3);
    expect(act.subagents[0]).toMatchObject({
      toolUseId: 'tu_agent_0',
      title: '探索代码',
      subagentType: 'Explore',
      status: 'done',
      taskId: 'a_native_0',
      model: 'claude-sonnet-4-6', // jsonl 实际模型优先于 meta.pickedEffortModel
      effort: 'low',
      startedAt: Date.parse('2026-01-01T00:00:01.200Z'),
      endedAt: Date.parse('2026-01-01T00:00:04.800Z'),
      turn: 0,
    });
    expect(act.subagents[1]).toMatchObject({
      toolUseId: 'tu_del_bg',
      title: '后台实现',
      subagentType: 'general-purpose',
      delegate: true,
      background: true,
      status: 'done',
      route: delRoute,
      model: 'gpt-5.4',
      effort: 'high',
      turn: 2,
    });
    expect(act.subagents[2]).toMatchObject({
      toolUseId: 'tu_task_legacy',
      title: '旧版任务',
      subagentType: 'Plan',
      status: 'done',
      turn: 2,
    });

    // 技能列表（仅主会话，按时间顺序；/compact 不算技能；被 rewind 的 ghost-skill 不计入）
    expect(act.skills).toEqual([
      { name: 'cosyee:hello', historyId: 'tu_skill_ok', source: 'model', status: 'loaded', turn: 0, at: Date.parse('2026-01-01T00:00:01.000Z') },
      { name: 'broken-skill', source: 'model', status: 'error', turn: 0, at: Date.parse('2026-01-01T00:00:01.000Z') },
      { name: 'deploy', historyId: 'user:u2_meta', source: 'user', status: 'loaded', turn: 2, at: Date.parse('2026-01-01T00:00:20.500Z') },
    ]);
    expect(JSON.stringify(act)).not.toContain('Original hello');
    expect(await svc.skillContent(SID, CWD, 'cosyee:hello', 'tu_skill_ok')).toMatchObject({ body: '# Original hello', fromHistory: true });
    expect(await svc.skillContent(SID, CWD, 'deploy', 'user:u2_meta')).toMatchObject({ body: '# Deploy steps' });
    expect(await svc.skillContent(SID, CWD, 'deploy', 'tu_skill_ok')).toBeNull();

    // skillCalls：失败的不计；包含原生子代理里的 sub-skill（sub-bad 失败不计）
    expect(act.skillCalls).toEqual({
      'cosyee:hello': { model: 1, user: 0, sub: 0 },
      deploy: { model: 0, user: 1, sub: 0 },
      'sub-skill': { model: 0, user: 0, sub: 1 },
    });

    // MCP：不含 mcp__cosyee__*，不含废弃分支的 ghost
    expect(act.mcp).toEqual([
      { server: 'github', tool: 'list_issues', calls: 2 },
      { server: 'linear', tool: 'get_issue', calls: 1 },
    ]);

    // toolCalls：Agent 与 Task 统一记为 Agent.main；delegate 记为 mcp__cosyee__delegate.main；原生子代理工具记入 sub
    expect(act.toolCalls).toEqual({
      Read: { main: 1, sub: 1 },
      Grep: { main: 0, sub: 1 },
      mcp__github__list_issues: { main: 2, sub: 0 },
      mcp__linear__get_issue: { main: 1, sub: 0 },
      mcp__cosyee__delegate_result: { main: 1, sub: 0 },
      Skill: { main: 2, sub: 2 },
      Agent: { main: 2, sub: 0 },
      mcp__cosyee__delegate: { main: 1, sub: 0 },
    });

    // 缓存命中：文件与索引 mtime 未变，返回同一引用
    const actCached = await svc.get(SID, CWD);
    expect(actCached).toBe(act);

    // 叠加内存 Manager 实时状态（resuming → status='running' + delegateState='resuming'）
    liveList = [
      {
        toolUseId: 'tu_del_bg',
        conversationId: 'dlg_bg1',
        description: '后台实现',
        agent: 'general-purpose',
        background: true,
        state: 'resuming',
        startedAt: Date.parse('2026-01-01T00:00:21.000Z'),
        route: delRoute,
      },
    ];
    const actLive = await svc.get(SID, CWD);
    expect(actLive.subagents[1]).toMatchObject({
      toolUseId: 'tu_del_bg',
      status: 'running',
      delegateState: 'resuming',
    });
    expect(actLive.subagents[1]?.endedAt).toBeUndefined();

    // 更新 index.json 后缓存失效，版本变化
    liveList = [];
    // 确保 mtimeMs 前进
    await new Promise((r) => setTimeout(r, 20));
    await delegateRec.upsertIndex(SID, [
      {
        toolUseId: 'tu_del_bg',
        conversationId: 'dlg_bg1',
        description: '后台实现',
        agent: 'general-purpose',
        background: true,
        state: 'paused',
        startedAt: Date.parse('2026-01-01T00:00:21.000Z'),
        route: delRoute,
      },
    ]);
    const actUpdated = await svc.get(SID, CWD);
    expect(actUpdated).not.toBe(act);
    expect(actUpdated.version).not.toBe(act.version);
    expect(actUpdated.subagents[1]).toMatchObject({
      toolUseId: 'tu_del_bg',
      status: 'running',
      delegateState: 'paused',
    });
  });

  it('纯函数 computeSessionActivity 支持超过 50 条委派且保留完整 turn 与索引路由', () => {
    const lines: string[] = [];
    const index: DelegateIndexEntry[] = [];
    const total = 55;
    for (let i = 0; i < total; i++) {
      const tu = `tu_d_${i}`;
      const ts = new Date(1_700_000_000_000 + i * 1000).toISOString();
      lines.push(
        jline({
          type: 'user',
          uuid: `u_${i}`,
          parentUuid: i === 0 ? null : `a_${i - 1}`,
          timestamp: ts,
          message: { role: 'user', content: `轮次 ${i}` },
        }),
        jline({
          type: 'assistant',
          uuid: `a_${i}`,
          parentUuid: `u_${i}`,
          timestamp: ts,
          message: {
            id: `m_${i}`,
            role: 'assistant',
            content: [{ type: 'tool_use', id: tu, name: 'mcp__cosyee__delegate', input: { description: `d-${i}`, agent: 'Explore' } }],
          },
        }),
      );
      index.push({
        toolUseId: tu,
        conversationId: `dlg_${String(i).padStart(24, '0')}`,
        description: `d-${i}`,
        agent: 'Explore',
        background: true,
        state: i === total - 1 ? 'running' : 'done',
        startedAt: 1_700_000_000_000 + i * 1000,
        ...(i === total - 1 ? {} : { endedAt: 1_700_000_000_500 + i * 1000 }),
        route: { backend: 'codex', accountId: 'default', model: 'gpt-5.4' },
      });
    }
    const hf = new HistoryFilter();
    lines.forEach((l, i) => hf.push(l, i + 1));
    const act = computeSessionActivity(hf.parsed(), { version: '5.100.1.1', delegateIndex: index });
    expect(act.subagents).toHaveLength(total);
    expect(act.subagents[0]).toMatchObject({ toolUseId: 'tu_d_0', turn: 0, status: 'done', owned: true });
    const fork = computeSessionActivity(hf.parsed(), { version: 'fork', delegateIndex: [] });
    expect(fork.subagents[54]).toMatchObject({ owned: false, status: 'done', delegateState: 'stopped' });
    expect(act.subagents[54]).toMatchObject({ toolUseId: 'tu_d_54', turn: 54, status: 'running' });
    expect(act.toolCalls['mcp__cosyee__delegate']).toEqual({ main: total, sub: 0 });
  });

  it('真实 fixture（transcript-sample.jsonl + subagent-transcript）可正确合并原生子代理 meta 与时间戳', async () => {
    const FIX = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../shared/fixtures');
    const fixSid = '356bef19-b6ff-4428-a37c-12134e4e2bfd';
    const { sessionFile, subDir } = makeSessionLayout(tmp, fixSid, CWD);
    fs.copyFileSync(path.join(FIX, 'transcript-sample.jsonl'), sessionFile);
    fs.copyFileSync(path.join(FIX, 'subagent-transcript.jsonl'), path.join(subDir, 'agent-afixture0000000001.jsonl'));
    // 主转录里 Agent 的 tool_use id 是 toolu_01FIXTUREAGENT0001，meta 夹具来自另一会话，这里对齐 toolUseId
    const meta = JSON.parse(fs.readFileSync(path.join(FIX, 'subagent-transcript.meta.json'), 'utf8')) as Record<string, unknown>;
    meta.toolUseId = 'toolu_01FIXTUREAGENT0001';
    fs.writeFileSync(path.join(subDir, 'agent-afixture0000000001.meta.json'), JSON.stringify(meta));

    const sessions = testSessions(dots);
    const svc = new SessionActivityService({ sessions });
    const act = await svc.get(fixSid, CWD);
    const sub = act.subagents.find((s) => s.toolUseId === 'toolu_01FIXTUREAGENT0001');
    expect(sub).toBeDefined();
    expect(sub).toMatchObject({
      toolUseId: 'toolu_01FIXTUREAGENT0001',
      taskId: 'afixture0000000001',
      subagentType: 'general-purpose',
      background: true,
      status: 'done',
    });
    expect(sub?.startedAt).toBeGreaterThan(0);
    expect(sub?.endedAt).toBeGreaterThanOrEqual(sub!.startedAt!);
  });
});

describe('computeSessionActivity：会话间消息', () => {
  it('收集收到的消息（含一条用户消息里拼了两条）、发出的消息与成功 / 失败 / 送达失败', async () => {
    const { buildSessionMsgFooter } = await import('@cosyee/shared');
    const PEER = '22222222-2222-4222-8222-222222222222';
    const footer = buildSessionMsgFooter({ title: '对方', machine: 'pc-b', sessionId: PEER });
    const ts = (s: number) => new Date(1_700_000_000_000 + s * 1000).toISOString();
    const lines = [
      jline({ type: 'user', uuid: 'u0', parentUuid: null, timestamp: ts(0), message: { role: 'user', content: '开始' } }),
      jline({
        type: 'assistant', uuid: 'a0', parentUuid: 'u0', timestamp: ts(1),
        message: { id: 'm0', role: 'assistant', content: [
          { type: 'tool_use', id: 'tu_ok', name: 'mcp__cosyee__session_send', input: { session_id: PEER, machine: 'pc-b', message: '你好', mode: 'queue' } },
          { type: 'tool_use', id: 'tu_bad', name: 'mcp__cosyee__session_send', input: { session_id: PEER, message: '再问一次' } },
        ] },
      }),
      jline({
        type: 'user', uuid: 'r0', parentUuid: 'a0', timestamp: ts(2),
        message: { role: 'user', content: [
          { type: 'tool_result', tool_use_id: 'tu_ok', content: '消息 id：aaaaaaaa-0000-4000-8000-000000000001' },
          { type: 'tool_result', tool_use_id: 'tu_bad', content: '目标会话不存在', is_error: true },
        ] },
      }),
      jline({ type: 'user', uuid: 'u1', parentUuid: 'r0', timestamp: ts(10), message: { role: 'user', content: `第一条\n\n${footer}\n第二条\n\n${footer}` } }),
      jline({
        type: 'user', uuid: 'u2', parentUuid: 'u1', timestamp: ts(20),
        message: { role: 'user', content: `⟦会话间消息送达失败｜消息 id: aaaaaaaa-0000-4000-8000-000000000001｜目标 sessionId: ${PEER}｜原因：对端离线⟧` },
      }),
    ];
    const hf = new HistoryFilter();
    lines.forEach((l, i) => hf.push(l, i + 1));
    const act = computeSessionActivity(hf.parsed(), { version: 'v' });
    const msgs = act.sessionMsgs!;
    expect(msgs.map((m) => [m.dir, m.text, m.status ?? null, m.turn])).toEqual([
      ['out', '你好', 'failed', 0],
      ['out', '再问一次', 'failed', 0],
      ['in', '第一条', null, 1],
      ['in', '第二条', null, 1],
    ]);
    expect(msgs[0]).toMatchObject({ peer: PEER, machine: 'pc-b', mode: 'queue', msgId: 'aaaaaaaa-0000-4000-8000-000000000001', error: '对端离线' });
    expect(msgs[1]).toMatchObject({ mode: 'steer', error: '目标会话不存在' });
    expect(msgs[2]).toMatchObject({ peer: PEER, machine: 'pc-b', title: '对方' });
  });

  it('session_send 不传 session_id（新建会话）也收集，对方 id 取自结果文本', async () => {
    const NEW_ID = 'bbbbbbbb-0000-4000-8000-000000000002';
    const ts = (s: number) => new Date(1_700_000_000_000 + s * 1000).toISOString();
    const lines = [
      jline({ type: 'user', uuid: 'u0', parentUuid: null, timestamp: ts(0), message: { role: 'user', content: '开始' } }),
      jline({
        type: 'assistant', uuid: 'a0', parentUuid: 'u0', timestamp: ts(1),
        message: { id: 'm0', role: 'assistant', content: [
          { type: 'tool_use', id: 'tu_new', name: 'mcp__cosyee__session_send', input: { message: '开个新会话' } },
        ] },
      }),
      jline({
        type: 'user', uuid: 'r0', parentUuid: 'a0', timestamp: ts(2),
        message: { role: 'user', content: [
          { type: 'tool_result', tool_use_id: 'tu_new', content: `消息 id：aaaaaaaa-0000-4000-8000-000000000009；已新建会话，sessionId：${NEW_ID}` },
        ] },
      }),
    ];
    const hf = new HistoryFilter();
    lines.forEach((l, i) => hf.push(l, i + 1));
    const act = computeSessionActivity(hf.parsed(), { version: 'v' });
    const msgs = act.sessionMsgs!;
    expect(msgs).toHaveLength(1);
    expect(msgs[0]).toMatchObject({ dir: 'out', peer: NEW_ID, text: '开个新会话', status: 'sent', msgId: 'aaaaaaaa-0000-4000-8000-000000000009' });
  });
});
