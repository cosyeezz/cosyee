import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { afterEach, expect, it, vi } from 'vitest';
import type { Store } from '../../engine/runtime/store.js';
import type { EngineSession } from '../../engine/contract.js';
import { CodexProjection } from '../../engine/host/projection.js';
import { Transcripts } from '../transcripts.js';
import { appendSessionMsgFooter, AUTO_CONTINUE_TEXT, type SessionOrigin } from '@cosyee/shared';
import { HistoryFilter } from '../../engine/shared/history.js';
import { buildDirectHandoff } from './directHandoff.js';
import { HANDOFF_INSTRUCTION } from './handoffInstruction.js';

const user = (content: unknown) => ({ type: 'user', message: { content } });
const reply = (content: unknown) => ({ type: 'assistant', message: { content } });
const from = (sessionId: string): SessionOrigin => ({ kind: 'handoff', sessionId });

const { DatabaseSync }: typeof import('node:sqlite') = createRequire(import.meta.url)('node:sqlite');
const databases: InstanceType<typeof DatabaseSync>[] = [];
afterEach(() => { for (const db of databases.splice(0)) db.close(); });

function fixture(rows: Record<string, unknown[]>, origins: Record<string, SessionOrigin>) {
  const db = new DatabaseSync(':memory:');
  databases.push(db);
  db.exec(`CREATE TABLE handoffs(s, target_s, message_id, kind, state, updated_at);
    CREATE TABLE inputs(s,id); CREATE TABLE delivery_receipts(s,id);`);
  const store: Pick<Store, 'attach'> = { attach: create => create(db, work => work()) };
  for (const [id, origin] of Object.entries(origins)) {
    db.prepare("INSERT INTO handoffs VALUES(?,?,?,'handoff','done',?)").run(origin.sessionId, id, `m-${id}`, Date.now());
    db.prepare('INSERT INTO delivery_receipts VALUES(?,?)').run(id, `m-${id}`);
  }
  const read: string[] = [];
  const sessions = {
    async locate(id: string) {
      read.push(id);
      return rows[id] ? { file: `/history/${id}.jsonl`, dir: '/history' } : null;
    },
    async parsedHistory(file: string) {
      const filter = new HistoryFilter();
      for (const entry of rows[file.slice(9, -6)]!) filter.push(JSON.stringify(entry));
      return filter.parsed();
    },
  };
  return { db, store, read, sessions, sessionStore: { originOf: (id: string) => origins[id] }, cwd: '/work', notes: '' };
}

it('连续两次交接不套入上次说明；保留最初提问、跨段末三轮含未答、完整纪要及各段路径', async () => {
  const rows: Record<string, unknown[]> = {
    a: [user('首问原话'), reply('已过期回复'), user('旧问题'), user('第二阶段'), reply('第二回答')],
  };
  const env = fixture(rows, { b: from('a') });
  const previous = await buildDirectHandoff({ ...env, id: 'a', notes: '过期纪要' });
  rows.a.push({ ...user('交接后另一任务'), timestamp: '2100-01-01T00:00:00Z' });
  rows.b = [user(appendSessionMsgFooter(previous, { machine: 'local', title: '', sessionId: 'a' }, { handoff: true })),
    reply('接手后的回答'), user('第三阶段'), reply([{ type: 'text', text: '原文\n  缩进' }, { type: 'tool_use', input: '工具参数' }]),
    user([{ type: 'tool_result', content: '工具结果' }]), reply('最终答复'),
    { type: 'attachment', attachment: { type: 'queued_command', commandMode: 'prompt', prompt: '未答提问' } }];
  const notes = '长纪要'.repeat(5000) + '\n最新一条';
  const text = await buildDirectHandoff({ ...env, id: 'b', notes, delegates: '委派仍在运行' });
  expect(text.match(/首问原话/g)).toHaveLength(1);
  expect(text).toContain('第二回答\n接手后的回答');
  expect(text).toMatch(/第二阶段\n助手：第二回答[\s\S]*第三阶段\n助手：原文\n  缩进\n最终答复[\s\S]*未答提问\n助手：（未答）/);
  expect(text).not.toMatch(/旧问题|已过期回复|过期纪要|工具参数|工具结果|会话间消息|交接后另一任务/);
  expect(text).toContain(notes);
  expect(text).toContain('委派仍在运行');
  expect(text).toContain('/history/a.jsonl\nb：/history/b.jsonl');
});

it('只查同任务交接边，普通发送、异任务和未能证明同任务的来源均不读取', async () => {
  for (const change of ['', "UPDATE handoffs SET s='unrelated'", "UPDATE handoffs SET state='prepared'",
    "UPDATE delivery_receipts SET id='wrong'", "UPDATE delivery_receipts SET s='other'"]) {
    const env = fixture({ a: [user('本任务')], x: [user('外部任务')] }, { a: change ? from('x') : { kind: 'send', sessionId: 'x' } });
    if (change) env.db.exec(change);
    const text = await buildDirectHandoff({ ...env, id: 'a' });
    expect(env.read).toEqual(['a']);
    expect(text.match(/本任务/g)).toHaveLength(1);
    expect(text).not.toContain('外部任务');
  }
});

it('来源环只读一次，缺失路径明确标注；用户及助手回放按身份去重，过滤内部整理、续接和错误帧', async () => {
  const prompt = { ...user('原话'), uuid: 'q' };
  const answer = { ...reply('回答'), uuid: 'r', parentUuid: 'q' };
  const env = fixture({ b: [prompt, prompt, answer, answer, user(AUTO_CONTINUE_TEXT),
    { ...reply('错误'), isApiErrorMessage: true }, user(HANDOFF_INSTRUCTION), reply('旧交接说明')] },
    { b: from('a'), a: from('b') });
  const text = await buildDirectHandoff({ ...env, id: 'b' });
  expect(env.read).toEqual(['a', 'b']);
  expect(text).toContain('a：原始历史文件路径缺失');
  expect(text.match(/回答/g)).toHaveLength(1);
  expect(text.match(/用户：/g)).toHaveLength(1);
  expect(text).not.toMatch(/错误|旧交接说明|本会话的剩余工作/);
  expect(text).not.toContain(AUTO_CONTINUE_TEXT);
});

it('V2 运行时投影经真实 locate 读回界面原话，排除系统和跨机帧、空委派章节', async () => {
  const temp = os.tmpdir();
  const cwd = await mkdtemp(path.join(temp, 'cosyee-direct-handoff-'));
  try {
    vi.stubEnv('COSYEE_HOME', cwd);
    vi.stubEnv('CLAUDE_CONFIG_DIR', path.join(cwd, 'claude'));
    const id = '33333333-3333-4333-8333-333333333333';
    const entries = [
      { ...user('系统帧'), source: 'system', uuid: 'system' },
      { ...user('外部帧'), source: 'peer', uuid: 'peer' },
      { ...user('附加提示\n用户提问'), meta: { displayText: '用户提问' }, uuid: 'question' },
      { ...reply([{ type: 'text', text: '助手回复' }]), uuid: 'answer' },
    ];
    const projection = new CodexProjection({ sessionId: id, history: async () => ({ entries,
      range: { startLine: 1, endLine: entries.length } }) } as unknown as EngineSession, cwd);
    await projection.sync();
    const sessions = new Transcripts(null, { titleFile: ':memory:' });
    const text = await buildDirectHandoff({ ...fixture({}, {}), id, cwd, sessions,
      notes: '【纪要】\n完整内容', delegates: '' }).finally(() => sessions.titles.close());
    expect(text).toContain(projection.file);
    expect(text).toContain('用户提问');
    expect(text).toContain('助手回复');
    expect(text).toContain('【纪要】\n完整内容');
    expect(text).not.toMatch(/系统帧|外部帧|附加提示|委派状态|【完整纪要】/);
  } finally {
    vi.unstubAllEnvs();
    expect(path.dirname(cwd)).toBe(path.resolve(temp));
    expect(path.basename(cwd)).toMatch(/^cosyee-direct-handoff-/);
    await rm(cwd, { recursive: true, force: true });
  }
});
