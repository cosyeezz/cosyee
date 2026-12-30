import { testSessions } from './session/sessionFixture.js';
// 主会话问答与 pendingNotes 持久化、重启恢复与清理。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type PendingPrompt, type ServerMsg, type SessionConfig } from '@cosyee/shared';
import { Manager, formatStalePromptReply } from './claude/manager.js';
import { PromptStore, toPendingPrompt } from './claude/promptStore.js';
import { DotState } from './state.js';
import { SessionStore } from './session/store.js';
import { StateStore } from './workspaces.js';
import { TestStores } from '../test-setup/state-stores.js';
import { fakeMainHost } from './engine/testing/fakeMain.js';

const SID1 = '11111111-1111-4111-8111-111111111111';
const SID2 = '22222222-2222-4222-8222-222222222222';
const CONFIG: SessionConfig = { model: 'opus', effort: 'high' };
const NOTE = '普通备注';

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
      id: 'q1',
      kind: 'question',
      toolUseId: 'tu_1',
      input: { questions: [] },
      createdAt: 1000,
    });
    expect(renameSpy).toHaveBeenCalledTimes(1);
    const file = ps.filePath(SID1);
    expect(file).toBe(path.join(dir, 'prompts', `${SID1}.json`));
    expect(fs.existsSync(file)).toBe(true);
    expect(fs.readdirSync(ps.dir).filter((f) => f.endsWith('.tmp'))).toEqual([]);
    expect(ps.listSessions()).toEqual([SID1]);

    // 添加 note（去重）
    ps.addNote(SID1, NOTE);
    ps.addNote(SID1, NOTE);
    expect(ps.read(SID1)).toEqual({
      prompts: [
        {
          id: 'q1',
          kind: 'question',
          toolUseId: 'tu_1',
          input: { questions: [] },
          createdAt: 1000,
        },
      ],
      notes: [NOTE],
    });

    // 移除 prompt 但保留 note：文件仍在
    expect(ps.removePrompt(SID1, 'q1')?.id).toBe('q1');
    expect(fs.existsSync(file)).toBe(true);
    expect(ps.read(SID1)).toEqual({ prompts: [], notes: [NOTE] });

    // takeNotes 取出并清空：此时 prompts 与 notes 均空，文件删除
    expect(ps.takeNotes(SID1)).toEqual([NOTE]);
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

    expect(() => ps.recoveryPrompts(SID1)).toThrow();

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

describe('Manager 重启恢复：问答可恢复、旧记录不阻塞、删除会话清理', () => {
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
    const configs = opts.configs ?? new Map<string, SessionConfig>([[SID1, { ...CONFIG }]]);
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
        locateSync: (id: string) => {
          const file = path.join(dir, `${id}.jsonl`);
          return fs.existsSync(file) ? { file, dir } : null;
        },
      }),
      sessionStore,
      accounts: {
        resolve: () => ({ id: 'acc-1', dir: null }),
        prepare: () => {},
      },
    });
    return { m, host, dots, configs, bound, promptStore: new PromptStore(dots.stateDir) };
  }

  it('重启后订阅只下发 stale 问答，且 waiting-user inflight 不自动续接', async () => {
    const store1 = stores.track(new StateStore(path.join(dir, 'state.json')));
    const dots1 = new DotState(store1);
    dots1.markInflight(SID1, cwd, 'waiting-user');
    const ps1 = new PromptStore(dots1.stateDir);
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

  it('恢复时忽略旧计划与批准提示，但其他损坏记录仍阻止自动恢复', async () => {
    const { m, promptStore } = createManager();
    fs.mkdirSync(promptStore.dir, { recursive: true });
    const legacy = { id: 'p', kind: 'plan', input: {}, createdAt: 1000 };
    const file = promptStore.filePath(SID1);
    fs.writeFileSync(file, JSON.stringify({ prompts: [legacy], notes: [NOTE,
      'The plan was approved. Permission mode is now auto: you can edit files and run commands.',
    ] }));
    expect(promptStore.hasRetiredPrompt(SID1, 1000)).toBe(true);
    expect(promptStore.hasRetiredPrompt(SID1, 1001)).toBe(false);
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).prompts).toEqual([legacy]);
    expect(promptStore.recoveryPrompts(SID1)).toEqual([]);
    expect(m['hasPendingPrompt'](SID1)).toBe(false);
    expect(promptStore.takeNotes(SID1)).toEqual([NOTE]);
    fs.writeFileSync(file, JSON.stringify({ prompts: [], notes: [
      'The plan was approved. Permission mode is now auto: you can edit files and run commands.',
    ] }));
    const modified = fs.statSync(file).mtimeMs;
    expect(promptStore.hasRetiredPrompt(SID1, modified)).toBe(true);
    expect(promptStore.hasRetiredPrompt(SID1, modified + 1)).toBe(false);
    expect(promptStore.takeNotes(SID1)).toEqual([]);
    fs.writeFileSync(file, JSON.stringify({ prompts: [legacy, { kind: 'unknown' }] }));
    expect(() => promptStore.recoveryPrompts(SID1)).toThrow('待答记录损坏');
    await m.shutdown(300);
  });

  const question = {
    id: 'q', kind: 'question' as const, createdAt: 1000,
    input: { questions: [{ question: '选哪个？', options: [{ label: 'A' }, { label: 'B' }] }] },
  };
  const answer = { kind: 'answer' as const, answers: { '选哪个？': 'A' } };

  it('旧计划与同号 stale 问答共存时仍能回答问答', async () => {
    const { m, dots, promptStore } = createManager();
    dots.markInflight(SID1, cwd, 'waiting-user');
    fs.mkdirSync(promptStore.dir, { recursive: true });
    fs.writeFileSync(promptStore.filePath(SID1), JSON.stringify({ prompts: [{ id: question.id, kind: 'plan' }, question] }));
    expect(promptStore.recoveryPrompts(SID1)).toEqual([question]);
    const send = vi.spyOn(m as any, 'sendInternal').mockResolvedValue(undefined);
    const msgs: ServerMsg[] = [];
    const client = { send: (msg: ServerMsg) => msgs.push(msg) };
    m.addClient(client);
    m.handle(client, { t: 'prompt.reply', sessionId: SID1, id: question.id, reply: answer });
    await vi.waitFor(() => expect(msgs.find(x => x.t === 'prompt.reply.result')).toMatchObject({ ok: true }));
    expect(send).toHaveBeenCalledTimes(1);
    expect(promptStore.read(SID1).prompts).toEqual([]);
    await m.shutdown(300);
  });

  it.each([
    { ...question, createdAt: question.createdAt + 1 },
    { ...question, toolUseId: 'new-tool' },
  ])('stale 问答入箱期间不消费同号新卡 $kind', async (replacement) => {
    const { m, dots, promptStore } = createManager();
    dots.markInflight(SID1, cwd, 'waiting-user');
    promptStore.upsertPrompt(SID1, question);
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    const send = vi.spyOn(m as any, 'sendInternal').mockReturnValue(pending);
    const msgs: ServerMsg[] = [];
    const client = { send: (msg: ServerMsg) => msgs.push(msg) };
    m.addClient(client);
    m.handle(client, { t: 'prompt.reply', sessionId: SID1, id: question.id, reply: answer });
    expect(send).toHaveBeenCalledTimes(1);
    promptStore.upsertPrompt(SID1, replacement);
    finish();
    await vi.waitFor(() => expect(msgs.find(x => x.t === 'prompt.reply.result')).toMatchObject({ ok: true }));
    expect(promptStore.read(SID1).prompts).toEqual([replacement]);
    expect(dots.getInflight(SID1)?.phase).toBe('waiting-user');
    await m.shutdown(300);
  });

  it('磁盘待答记录损坏，答复不入箱、不删卡', async () => {
    const { m, dots, promptStore } = createManager();
    try {
      dots.markInflight(SID1, cwd, 'waiting-user');
      promptStore.upsertPrompt(SID1, question);
      fs.writeFileSync(promptStore.filePath(SID1), JSON.stringify({ prompts: [question, null] }));
      const send = vi.spyOn(m as any, 'sendInternal').mockResolvedValue(undefined);
      const msgs: ServerMsg[] = [];
      const client = { send: (msg: ServerMsg) => msgs.push(msg) };
      m.addClient(client);
      m.handle(client, { t: 'prompt.reply', sessionId: SID1, id: question.id, reply: answer });
      await vi.waitFor(() => expect(msgs.find(x => x.t === 'prompt.reply.result')).toMatchObject({ ok: false, reason: 'stale' }));
      expect(send).not.toHaveBeenCalled();
      expect(promptStore.read(SID1).prompts).toEqual([question]);
      expect(dots.getInflight(SID1)?.phase).toBe('waiting-user');
    } finally { await m.shutdown(300); }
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

    expect(sent).toHaveLength(1);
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

  it('删除会话（forgetSession）时清理对应的 prompt 持久化文件', async () => {
    const { m, promptStore } = createManager();
    promptStore.upsertPrompt(SID2, question);
    promptStore.addNote(SID2, NOTE);
    expect(fs.existsSync(promptStore.filePath(SID2))).toBe(true);

    m.forgetSession(SID2);
    expect(fs.existsSync(promptStore.filePath(SID2))).toBe(false);

    await m.shutdown(200);
  });
});
