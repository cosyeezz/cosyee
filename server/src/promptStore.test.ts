import { testSessions } from './session/sessionFixture.js';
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
import { PLAN_APPROVED_NOTE } from './engine/shared/planReply.js';
import { PromptStore, toPendingPrompt } from './claude/promptStore.js';
import { DotState } from './state.js';
import { SessionStore } from './session/store.js';
import { StateStore } from './workspaces.js';
import { TestStores } from '../test-setup/state-stores.js';
import { fakeMainHost } from './engine/testing/fakeMain.js';

const SID1 = '11111111-1111-4111-8111-111111111111';
const SID2 = '22222222-2222-4222-8222-222222222222';
const PLAN_CFG: SessionConfig = { model: 'opus', effort: 'high', permissionMode: 'plan' };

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

describe('Manager 重启恢复：快照带 stale、三条回应路径、P3 planHandoff、删除会话清理', () => {
  const stores = new TestStores();
  let dir = '';
  let cwd = '';

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-pmgr-'));
    cwd = path.join(dir, 'ws');
    fs.mkdirSync(cwd, { recursive: true });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await new Promise((r) => setTimeout(r, 50));
    await stores.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function createManager(opts: { configs?: Map<string, SessionConfig> } = {}) {
    const host = fakeMainHost();
    const store = stores.track(new StateStore(path.join(dir, 'state.json')));
    const dots = new DotState(store);
    const configs = opts.configs ?? new Map<string, SessionConfig>([[SID1, { ...PLAN_CFG }]]);
    const bound: [string, string][] = [];
    const sessionStore = new SessionStore({ state: store, enginesFile: path.join(dir, 'session-engines.json') });
    for (const [k, v] of configs) sessionStore.setConfig(k, v);
    const origSetCfg = sessionStore.setConfig.bind(sessionStore);
    vi.spyOn(sessionStore, 'setConfig').mockImplementation((id, c) => { configs.set(id, c); origSetCfg(id, c); });
    const origBind = sessionStore.bind.bind(sessionStore);
    vi.spyOn(sessionStore, 'bind').mockImplementation((id, input) => {
      if (input.accountId) bound.push([id, input.accountId]);
      origBind(id, input);
    });
    const m = new Manager({
      dual: host.dual,
      dots,
      sessions: Object.assign(testSessions(dots), {
        findCwd: async () => cwd,
        locate: async () => ({ file: path.join(dir, `${SID1}.jsonl`) }),
        locateSync: () => ({ file: path.join(dir, `${SID1}.jsonl`), dir }),
      }),
      sessionStore,
      accounts: {
        resolve: () => ({ id: 'acc-1', dir: null }),
        prepare: () => {},
      },
    });
    return { m, host, dots, configs, bound, promptStore: new PromptStore(dots.stateDir) };
  }

  it('重启后订阅快照带 stale: true，且 waiting-user inflight 不自动续接', async () => {
    const store1 = stores.track(new StateStore(path.join(dir, 'state.json')));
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

  it('stale 计划 approve：续接原会话、切 auto、发批准文案、附带一次 PLAN_APPROVED_NOTE、删盘并推送新 prompts', async () => {
    const store1 = stores.track(new StateStore(path.join(dir, 'state.json')));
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

    const { m, host, configs, promptStore } = createManager();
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

    await vi.waitFor(() => expect(msgs.some(x => x.t === 'prompt.reply.result')).toBe(true));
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

    // 续接原会话并以 auto 发批准文案；批准说明只留一份，由新主会话随第一条消息带上（见 mainEngine.promptPersist.test）
    await vi.waitFor(() => expect(host.last(SID1).sends).toHaveLength(1));
    const runner = host.last(SID1);
    expect(runner.context.nativeId).toBe(SID1);
    expect(runner.sends[0]).toMatchObject({ text: STALE_PLAN_APPROVE_TEXT, config: { permissionMode: 'auto' } });
    expect(runner.sends[0]!.text.toLowerCase()).not.toContain('cosyee');
    expect(promptStore.read(SID1).notes).toEqual([PLAN_APPROVED_NOTE]);

    await m.shutdown(300);
  });

  it('stale 计划 revise：保持原权限模式，作为普通用户消息发送修改意见，删盘并推送新 prompts', async () => {
    const store1 = stores.track(new StateStore(path.join(dir, 'state.json')));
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

    await vi.waitFor(() => expect(msgs.some(x => x.t === 'prompt.reply.result')).toBe(true));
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
    const store1 = stores.track(new StateStore(path.join(dir, 'state.json')));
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

    await vi.waitFor(() => expect(msgs.some(x => x.t === 'prompt.reply.result')).toBe(true));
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
    const store1 = stores.track(new StateStore(path.join(dir, 'state.json')));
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
});
