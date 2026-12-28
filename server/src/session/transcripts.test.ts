import { readJsonlPoints } from './transcripts.js';
import { SessionStore } from './store.js';
import { DelegateRecorder } from '../delegate/recordFixture.js';
import { setTestRunning } from './sessionFixture.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { BUILTIN_PRICES, requestCost, uncachedCost, addCost, ZERO_COST } from '@cosyee/shared';
import { stubFixtureHome } from '../../test-setup/fixture-home.js';
import { TestStores } from '../../test-setup/state-stores.js';
import { cosyeeHome } from '../paths.js';
import { encodeCwd, encodeCwdCandidates, isSafeId } from '../engine/shared/pathIds.js';
import { runningPins, testSessions, type TestSessions } from './sessionFixture.js';
import { DotState } from '../state.js';
import { StateStore } from '../workspaces.js';
import { planLabel, nameFromOauth } from '../account.js';

const FIX = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../shared/fixtures');
const SID = '356bef19-b6ff-4428-a37c-12134e4e2bfd';
const CWD = 'F:\\Cosyee\\spike\\fake-ws';

let tmp: string;
let sessions: TestSessions;
let dots: DotState;
const stores = new TestStores();

function newDots(name: string): DotState {
  // 独立状态各有自己的账号库；同名重开沿用原 state.json 的迁移标记。
  const store = stores.track(new StateStore(path.join(tmp, name, 'state.json')));
  void store.accountDb;
  return new DotState(store);
}

beforeAll(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-sess-'));
  stubFixtureHome(tmp);
  vi.stubEnv('CLAUDE_CONFIG_DIR', tmp);
  const dir = path.join(tmp, 'projects', encodeCwd(CWD));
  fs.mkdirSync(path.join(dir, SID, 'subagents'), { recursive: true });
  fs.copyFileSync(path.join(FIX, 'transcript-sample.jsonl'), path.join(dir, `${SID}.jsonl`));
  fs.copyFileSync(path.join(FIX, 'subagent-transcript.jsonl'), path.join(dir, SID, 'subagents', 'agent-a49bbf4470cede9cd.jsonl'));
  fs.copyFileSync(path.join(FIX, 'subagent-transcript.meta.json'), path.join(dir, SID, 'subagents', 'agent-a49bbf4470cede9cd.meta.json'));
  // 一个没有消息的空会话，应被跳过
  fs.writeFileSync(path.join(dir, '99999999-0000-4000-8000-000000000000.jsonl'), '{"type":"mode","mode":"normal"}\n');
  dots = newDots('shared');
  sessions = testSessions(dots);
});

it('locate 合并扫描、校验命中，按 cwd 和根优先级查找且删除后回退', async () => {
  const id = 'locate-cache';
  const root = path.join(tmp, 'projects');
  const engine = path.join(cosyeeHome(), 'engine-projects', 'cache-test');
  const other = path.join(root, 'cache-test');
  const fast = path.join(root, encodeCwd(CWD));
  const file = (dir: string) => path.join(dir, id + '.jsonl');
  for (const dir of [engine, other]) {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file(dir), '');
  }
  const scan = vi.spyOn(fs.promises, 'readdir');
  const batch = () => Promise.all(Array.from({ length: 8 }, () => sessions.locate(id)));
  try {
    expect((await batch()).every(r => r?.file === file(other))).toBe(true);
    await batch();
    expect(scan).toHaveBeenCalledTimes(1);
    fs.writeFileSync(file(fast), '');
    expect((await sessions.locate(id, CWD))?.file).toBe(file(fast));
    fs.unlinkSync(file(fast));
    fs.unlinkSync(file(other));
    expect((await batch()).every(r => r?.file === file(engine))).toBe(true);
    await batch();
    expect(scan.mock.calls.filter(([dir]) => dir === root)).toHaveLength(2);
    expect(scan).toHaveBeenCalledTimes(3);
  } finally {
    scan.mockRestore();
    for (const dir of [engine, other, fast]) fs.rmSync(file(dir), { force: true });
  }
});

it('引擎 cwd 快路径命中后复用正缓存，过期后重新判定同 ID 的根优先级', async () => {
  const id = 'locate-engine-cwd';
  const engine = path.join(cosyeeHome(), 'engine-projects', encodeCwd(CWD));
  const claude = path.join(tmp, 'projects', 'cache-test');
  const file = (dir: string) => path.join(dir, id + '.jsonl');
  for (const dir of [engine, claude]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(file(engine), '');
  const scan = vi.spyOn(fs.promises, 'readdir');
  const clock = vi.spyOn(Date, 'now').mockReturnValue(1000);
  try {
    expect((await sessions.locate(id, CWD))?.file).toBe(file(engine));
    expect((await sessions.locate(id, CWD))?.file).toBe(file(engine));
    expect(scan).toHaveBeenCalledOnce();
    fs.writeFileSync(file(claude), '');
    clock.mockReturnValue(6000);
    expect((await sessions.locate(id, CWD))?.file).toBe(file(claude));
  } finally {
    clock.mockRestore();
    scan.mockRestore();
    for (const dir of [engine, claude]) fs.rmSync(file(dir), { force: true });
  }
});

it('引擎和 Claude 回退扫描命中后，新出现的更优目录在缓存失效后生效', async () => {
  const id = 'locate-priority';
  const root = path.join(tmp, 'projects');
  const dirs = [path.join(cosyeeHome(), 'engine-projects', 'priority'), path.join(root, 'z-late'), path.join(root, '000-first')];
  const file = (dir: string) => path.join(dir, id + '.jsonl');
  try {
    for (const dir of dirs) {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(file(dir), '');
      await vi.waitFor(async () => {
        expect((await sessions.locate(id))?.file).toBe(file(dir));
      }, { timeout: 6500 });
    }
    fs.unlinkSync(file(dirs[2]!));
    await vi.waitFor(async () => {
      expect((await sessions.locate(id))?.file).toBe(file(dirs[1]!));
    }, { timeout: 6500 });
  } finally {
    for (const dir of dirs) fs.rmSync(file(dir), { force: true });
  }
}, 30_000);

it('已有目录内新增同 ID 文件后按扫描顺序重新定位', async () => {
  const id = 'locate-existing-priority';
  const root = path.join(tmp, 'projects');
  const first = path.join(root, 'a-existing');
  const last = path.join(root, 'z-existing');
  for (const dir of [first, last]) fs.mkdirSync(dir, { recursive: true });
  const file = (dir: string) => path.join(dir, id + '.jsonl');
  fs.writeFileSync(file(last), '');
  try {
    expect((await sessions.locate(id))?.file).toBe(file(last));
    fs.writeFileSync(file(first), '');
    await vi.waitFor(async () => {
      expect((await sessions.locate(id))?.file).toBe(file(first));
    }, { timeout: 6500 });
  } finally {
    for (const dir of [first, last]) fs.rmSync(file(dir), { force: true });
  }
});

it('未找到的会话写入已有目录后立即可见', async () => {
  const id = 'locate-created';
  const file = path.join(tmp, 'projects', encodeCwd(CWD), id + '.jsonl');
  expect(await sessions.locate(id)).toBeNull();
  fs.writeFileSync(file, '');
  try {
    expect((await sessions.locate(id))?.file).toBe(file);
  } finally {
    fs.unlinkSync(file);
  }
});

afterAll(async () => {
  try { await stores.close(); } finally {
    vi.unstubAllEnvs();
    expect(path.dirname(tmp)).toBe(path.resolve(os.tmpdir()));
    expect(path.basename(tmp)).toMatch(/^cosyee-sess-/);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

it('合并 engine-projects 与 Claude 会话', async () => {
  const previousHome = cosyeeHome();
  const home = path.join(tmp, 'home');
  vi.stubEnv('COSYEE_HOME', home);
  try {
    const dir = path.join(home, 'engine-projects', encodeCwd(CWD));
    const id = '33333333-3333-4333-8333-333333333333';
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, id + '.jsonl'), fs.readFileSync(path.join(FIX, 'transcript-sample.jsonl'), 'utf8').replaceAll(SID, id));
    expect((await sessions.list(CWD)).map(row => row.id)).toEqual(expect.arrayContaining([SID, id]));
  } finally {
    vi.stubEnv('COSYEE_HOME', previousHome);
  }
});

describe('cwd 编码', () => {
  it('非字母数字字符各换成一个 -', () => {
    expect(encodeCwd('F:\\Cosyee')).toBe('F--Cosyee');
    expect(encodeCwd('C:\\a b\\中文')).toBe('C--a-b---');
    expect(encodeCwd('/home/u/proj.x')).toBe('-home-u-proj-x');
  });
  it('候选包含盘符大小写变体', () => {
    const c = encodeCwdCandidates('f:\\Cosyee');
    expect(c).toContain('f--Cosyee');
    expect(c).toContain('F--Cosyee');
  });
  it('isSafeId', () => {
    expect(isSafeId(SID)).toBe(true);
    expect(isSafeId('toolu_01Lv5LVynpaCKUoaWAvGFGoP')).toBe(true);
    expect(isSafeId('../x')).toBe(false);
    expect(isSafeId('a/b')).toBe(false);
    expect(isSafeId('')).toBe(false);
  });
});

describe('Transcripts', () => {
  it('list：跳过 0 消息会话，标题与时间正确', async () => {
    const rows = await sessions.list(CWD);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: SID, cwd: CWD, title: '示例标题', dot: null });
    expect(rows[0]!.lastActiveAt).toBeGreaterThan(0);
    expect(rows[0]!.lastActiveAt).toBeLessThanOrEqual(Date.now());
  });

  it('list：目录不存在返回 []', async () => {
    expect(await sessions.list('F:\\nope\\nothing')).toEqual([]);
  });

  it('dot 随 DotState 变化', async () => {
    setTestRunning(dots, SID, true);
    expect((await sessions.list(CWD))[0]!.dot).toBe('running');
    setTestRunning(dots, SID, false);
    dots.turnFinished(SID, false);
    expect((await sessions.list(CWD))[0]!.dot).toBe('unread');
    expect(dots.viewed(SID)).toBe(true);
    expect((await sessions.list(CWD))[0]!.dot).toBeNull();
  });

  it('dot：主进程 idle 但有后台任务时仍为 running，全部结束后无订阅者呈 unread', async () => {
    // 主轮次结束时仍有后台委派任务在跑（无订阅者）
    setTestRunning(dots, SID, true);
    dots.setBackground(SID, 1, 'delegate');
    dots.setBackground(SID, 1, 'claude');
    expect(setTestRunning(dots, SID, false)).toBe(false);
    dots.turnFinished(SID, false);
    expect(dots.isRunning(SID)).toBe(true);
    expect((await sessions.list(CWD))[0]!.dot).toBe('running');

    // 进程退出清掉 claude 后台任务，delegate 仍在跑 → 保持 running
    expect(dots.setBackground(SID, 0, 'claude')).toBe(false);
    expect(dots.isRunning(SID)).toBe(true);
    expect((await sessions.list(CWD))[0]!.dot).toBe('running');

    // 后台委派全部结束 → 不再是 running，露出 unread 蓝点
    expect(dots.setBackground(SID, 0, 'delegate')).toBe(true);
    expect(dots.isRunning(SID)).toBe(false);
    expect((await sessions.list(CWD))[0]!.dot).toBe('unread');

    // 查看后清除蓝点；有订阅者场景下后台任务结束后应为 null
    expect(dots.viewed(SID)).toBe(true);
    expect(dots.setBackground(SID, 1, 'claude')).toBe(true);
    expect((await sessions.list(CWD))[0]!.dot).toBe('running');
    expect(dots.setBackground(SID, 0, 'claude')).toBe(true);
    dots.turnFinished(SID, true);
    expect((await sessions.list(CWD))[0]!.dot).toBeNull();
  });

  it('history 过滤个人信息条目', async () => {
    const h = (await sessions.history(SID, CWD)).entries!;
    const s = JSON.stringify(h);
    expect(s).not.toContain('accountUuid');
    expect(h.some((e) => e.type === 'attachment' && e.attachment?.type !== 'queued_command')).toBe(false);
    expect(h.length).toBeGreaterThan(3);
  });

  it('history：会话不存在抛 404；路径穿越的 id 被拒绝', async () => {
    await expect(sessions.history('00000000-0000-4000-8000-0000000000ff', CWD)).rejects.toMatchObject({ status: 404 });
    await expect(sessions.history('../../x', CWD)).rejects.toMatchObject({ status: 404 });
  });

  it('historyVersioned：版本没变只回 unchanged；文件追加后版本变化并返回条目', async () => {
    const a = await sessions.historyVersioned(SID, CWD);
    expect(a.entries).toEqual((await sessions.history(SID, CWD)).entries);
    expect(a.version).toMatch(/^\d+\.\d+\./);
    expect(a.replies).toEqual({});
    expect(await sessions.historyVersioned(SID, CWD, a.version)).toEqual({ version: a.version, unchanged: true, replies: {}, translations: {} });
    expect((await sessions.historyVersioned(SID, CWD, 'stale')).entries).toEqual(a.entries);

    const EMPTY = '99999999-0000-4000-8000-000000000000';
    const b = await sessions.historyVersioned(EMPTY, CWD);
    fs.appendFileSync(path.join(tmp, 'projects', encodeCwd(CWD), `${EMPTY}.jsonl`), '{"type":"mode","mode":"plan"}\n');
    const c = await sessions.historyVersioned(EMPTY, CWD, b.version);
    expect(c.version).not.toBe(b.version);
    expect(c.unchanged).toBeUndefined();
    expect(c.entries).toEqual([]);
    await expect(sessions.historyVersioned('00000000-0000-4000-8000-0000000000ff', CWD)).rejects.toMatchObject({ status: 404 });
  });

  it('旧末端改写并变长后分页与全新解析一致', async () => {
    const id = '88888888-0000-4000-8000-000000000003';
    const file = path.join(tmp, 'projects', encodeCwd(CWD), `${id}.jsonl`);
    const write = (text: string) => fs.writeFileSync(file, [
      { type: 'user', uuid: 'u', message: { role: 'user', content: 'p'.repeat(5500) } },
      { type: 'assistant', uuid: 'a', parentUuid: 'u', message: { id: 'm', role: 'assistant', content: [{ type: 'text', text }] } },
    ].map(row => JSON.stringify(row)).join('\n') + '\n');
    const read = async (s: TestSessions) => (await s.historyVersioned(id, CWD, null, { turns: 1 })).entries;
    try {
      write('old');
      await read(sessions);
      write('new-longer-answer');
      expect(await read(sessions)).toEqual(await read(testSessions(dots)));
      const stamp = new Date(1_700_000_000_000);
      fs.utimesSync(file, stamp, stamp);
      await read(sessions);
      write('same-size-rewrite');
      fs.utimesSync(file, stamp, stamp);
      sessions.transcripts.invalidateHistory(file);
      expect(await read(sessions)).toEqual(await read(testSessions(dots)));
    } finally {
      fs.unlinkSync(file);
    }
  });

  it('locate 按消息和工具定位并保留到 before 的连续范围', async () => {
    const id = '88888888-0000-4000-8000-000000000002';
    const file = path.join(tmp, 'projects', encodeCwd(CWD), `${id}.jsonl`);
    const rows = [1, 2, 3, 4].flatMap(i => [
      { type: 'user', uuid: 'u' + i, parentUuid: i > 1 ? 'a' + (i - 1) : null, message: { role: 'user', content: '问题' } },
      { type: 'assistant', uuid: 'a' + i, parentUuid: 'u' + i, message: { id: 'm' + i, role: 'assistant', content: [{ type: 'tool_use', id: 'tool' + i, name: 'Read', input: {} }] } },
    ]);
    fs.writeFileSync(file, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
    for (const locate of ['u2', 'tool2', 'm2']) {
      const page = await sessions.historyVersioned(id, CWD, null, { turns: 1, locate, before: 7 });
      expect(page.range).toMatchObject({ startLine: 3, endLine: 6, startTurn: 1, endTurn: 3 });
      expect(page.hasMore).toBe(true);
    }
    fs.unlinkSync(file);
  });

  it('historyVersioned 分页：返回 range/hasMore/meta；before 指定时不触发 since unchanged', async () => {
    const PAGED = '88888888-0000-4000-8000-000000000001';
    const file = path.join(tmp, 'projects', encodeCwd(CWD), `${PAGED}.jsonl`);
    const lines = [
      JSON.stringify({ type: 'user', uuid: 'u1', parentUuid: null, timestamp: '2026-01-01T00:00:00Z', message: { role: 'user', content: '一' } }),
      JSON.stringify({ type: 'assistant', uuid: 'a1', parentUuid: 'u1', timestamp: '2026-01-01T00:00:01Z', message: { id: 'm1', role: 'assistant', content: [{ type: 'text', text: '答一' }], usage: { input_tokens: 10, cache_read_input_tokens: 90 } } }),
      JSON.stringify({ type: 'user', uuid: 'u2', parentUuid: 'a1', timestamp: '2026-01-01T00:01:00Z', message: { role: 'user', content: '二' } }),
      JSON.stringify({ type: 'assistant', uuid: 'a2', parentUuid: 'u2', timestamp: '2026-01-01T00:01:01Z', message: { id: 'm2', role: 'assistant', content: [{ type: 'text', text: '答二' }], usage: { input_tokens: 20, cache_read_input_tokens: 180 } } }),
    ];
    fs.writeFileSync(file, lines.join('\n') + '\n');

    const p1 = await sessions.historyVersioned(PAGED, CWD, null, { limit: 1 });
    expect(p1.hasMore).toBe(true);
    expect(p1.entries?.map((e) => e.uuid)).toEqual(['u2', 'a2']);
    expect(p1.range?.startLine).toBe(3);
    expect(p1.range?.startTurn).toBe(1);
    expect(p1.range?.totalTurns).toBe(2);
    expect(p1.meta?.cache).toHaveLength(2);

    // 首页带相同 since → unchanged
    expect(await sessions.historyVersioned(PAGED, CWD, p1.version, { limit: 1 })).toEqual({
      version: p1.version,
      unchanged: true,
      replies: {},
      translations: {},
    });

    // 翻页带相同 since + before → 必须返回更早的条目而不是 unchanged
    const p2 = await sessions.historyVersioned(PAGED, CWD, p1.version, { limit: 2, before: p1.range!.startLine });
    expect(p2.unchanged).toBeUndefined();
    expect(p2.hasMore).toBe(false);
    expect(p2.entries?.map((e) => e.uuid)).toEqual(['u1', 'a1']);
    expect(p2.range?.startTurn).toBe(0);
    expect(p2.meta).toBeUndefined();

    // 按轮分页（turns=1 与 turns='all'）
    const t1 = await sessions.historyVersioned(PAGED, CWD, null, { turns: 1 });
    expect(t1.hasMore).toBe(true);
    expect(t1.entries?.map((e) => e.uuid)).toEqual(['u2', 'a2']);
    const tAll = await sessions.historyVersioned(PAGED, CWD, t1.version, { turns: 'all', before: t1.range!.startLine });
    expect(tAll.unchanged).toBeUndefined();
    expect(tAll.hasMore).toBe(false);
    expect(tAll.entries?.map((e) => e.uuid)).toEqual(['u1', 'a1']);
  });

  it('subagent：按 meta.json 的 toolUseId 找到记录', async () => {
    const entries = await sessions.subagent(SID, 'toolu_01Lv5LVynpaCKUoaWAvGFGoP', CWD);
    expect(entries.length).toBeGreaterThan(0);
    await expect(sessions.subagent(SID, 'toolu_nope', CWD)).rejects.toMatchObject({ status: 404 });
  });

  it('subagent：委派的过程记录优先；没有记录照旧找 claude 的子代理', async () => {
    const own = [{ type: 'assistant', message: { content: [] } }];
    const s = testSessions(dots, {
      isDeleted: () => false,
      pinKind: () => null,
      delegateEntries: async (id, tid) => (id === SID && tid === 'toolu_agy' ? own : null),
    });
    expect(await s.subagent(SID, 'toolu_agy', CWD)).toEqual(own);
    expect((await s.subagent(SID, 'toolu_01Lv5LVynpaCKUoaWAvGFGoP', CWD)).length).toBeGreaterThan(0);
    await expect(s.subagent(SID, 'toolu_nope', CWD)).rejects.toMatchObject({ status: 404 });
  });

  it('appendTitle：追加两行后标题变化，文件仍以换行结尾', async () => {
    await sessions.transcripts.appendTitle(SID, CWD, '新标题');
    const file = path.join(tmp, 'projects', encodeCwd(CWD), `${SID}.jsonl`);
    const text = fs.readFileSync(file, 'utf8');
    expect(text.endsWith('\n')).toBe(true);
    const last = text.trim().split('\n').slice(-2).map((l) => JSON.parse(l));
    expect(last).toEqual([
      { type: 'custom-title', customTitle: '新标题', sessionId: SID },
      { type: 'agent-name', agentName: '新标题', sessionId: SID },
    ]);
    expect((await sessions.list(CWD))[0]!.title).toBe('新标题');
  });

  it('appendTitle：文件末尾没有换行时先补一个', async () => {
    const id = 'aaaaaaaa-0000-4000-8000-000000000001';
    const file = path.join(tmp, 'projects', encodeCwd(CWD), `${id}.jsonl`);
    fs.writeFileSync(file, JSON.stringify({ type: 'user', message: { role: 'user', content: 'hi' } }));
    await sessions.transcripts.appendTitle(id, CWD, 'T');
    const lines = fs.readFileSync(file, 'utf8').trim().split('\n');
    expect(lines).toHaveLength(3);
    expect(JSON.parse(lines[0]!).type).toBe('user');
  });

  it('findCwd 从会话头部读出 cwd 或返回 null', async () => {
    expect(await sessions.findCwd('00000000-0000-4000-8000-0000000000ff')).toBeNull();
    const v = await sessions.findCwd(SID);
    expect(v === null || typeof v === 'string').toBe(true);
  });
});

describe('fork', () => {
  const SRC = 'dddddddd-0000-4000-8000-000000000004';
  const U1 = '11111111-0000-4000-8000-0000000000a1';
  const U2 = '11111111-0000-4000-8000-0000000000a2';
  const U3 = '11111111-0000-4000-8000-0000000000a3';
  const NL = String.fromCharCode(10);
  let dir: string;
  /** 两轮对话：每轮「user + 它的 attachment + assistant」，中间夹着元数据行 */
  const lines = () => [
    { type: 'session-owner', sessionId: SRC },
    { type: 'user', uuid: U1, parentUuid: null, sessionId: SRC, cwd: CWD, message: { role: 'user', content: '第一问' } },
    { type: 'attachment', uuid: 'att-1', parentUuid: U1, sessionId: SRC },
    { type: 'assistant', uuid: 'asst-1', parentUuid: 'att-1', sessionId: SRC, message: { role: 'assistant', content: [] } },
    { type: 'last-prompt', sessionId: SRC },
    { type: 'attachment', uuid: 'att-2', parentUuid: 'asst-1', sessionId: SRC },
    { type: 'atis-latch', sessionId: SRC },
    { type: 'user', uuid: U2, parentUuid: 'att-2', sessionId: SRC, cwd: CWD, message: { role: 'user', content: '第二问' } },
    { type: 'assistant', uuid: 'asst-2', parentUuid: U2, sessionId: SRC, message: { role: 'assistant', content: [] } },
    { type: 'user', uuid: U3, parentUuid: 'asst-2', sessionId: SRC, cwd: CWD, message: { role: 'user', content: '第三问' } },
    { type: 'assistant', uuid: 'asst-3', parentUuid: U3, sessionId: SRC, message: { role: 'assistant', content: [] } },
    { type: 'custom-title', customTitle: '源标题', sessionId: SRC },
    { type: 'tools-used', sessionId: SRC },
  ];

  beforeAll(() => {
    dir = path.join(tmp, 'projects', encodeCwd(CWD));
    fs.writeFileSync(path.join(dir, `${SRC}.jsonl`), lines().map((l) => JSON.stringify(l)).join(NL) + NL);
  });

  const read = (id: string) =>
    fs.readFileSync(path.join(dir, `${id}.jsonl`), 'utf8').trim().split(NL).map((l) => JSON.parse(l));

  it('保留目标消息之前的内容，丢掉只服务于它的附属行；sessionId 换成新 id', async () => {
    const { sessionId } = await sessions.transcripts.fork(SRC, CWD, U2);
    const out = read(sessionId);
    // 最后一条对话消息（asst-1）之后的附属行（last-prompt / att-2 / atis-latch）只服务于目标消息，一并丢掉；
    // 末尾两行标题是分支自己追加的
    expect(out.map((e) => e.type)).toEqual([
      'session-owner', 'user', 'attachment', 'assistant', 'custom-title', 'agent-name',
    ]);
    expect(out.every((e) => e.sessionId === sessionId)).toBe(true);
    expect(out.find((e) => e.type === 'user')!.uuid).toBe(U1);
    expect(out.find((e) => e.type === 'custom-title')!.customTitle).toBe('分支 · 源标题');
  });

  it('源会话一字不改', async () => {
    const before = fs.readFileSync(path.join(dir, `${SRC}.jsonl`), 'utf8');
    await sessions.transcripts.fork(SRC, CWD, U2);
    expect(fs.readFileSync(path.join(dir, `${SRC}.jsonl`), 'utf8')).toBe(before);
  });

  it('分支出的会话能出现在列表里，标题是「分支 · 源标题」', async () => {
    const { sessionId } = await sessions.transcripts.fork(SRC, CWD, U2);
    const row = (await sessions.list(CWD)).find((r) => r.id === sessionId);
    expect(row?.title).toBe('分支 · 源标题');
  });

  it('再从分支里分支：标题不重复堆前缀', async () => {
    const a = await sessions.transcripts.fork(SRC, CWD, U3);
    const b = await sessions.transcripts.fork(a.sessionId, CWD, U2);
    expect(read(b.sessionId).find((e) => e.type === 'custom-title')!.customTitle).toBe('分支 · 源标题');
    expect(read(b.sessionId).filter((e) => e.type === 'user').map((e) => e.uuid)).toEqual([U1]);
  });

  it('第一条消息之前没有内容：400，且不留下残文件', async () => {
    const before = fs.readdirSync(dir).length;
    await expect(sessions.transcripts.fork(SRC, CWD, U1)).rejects.toMatchObject({ status: 400 });
    expect(fs.readdirSync(dir).length).toBe(before);
  });

  it('预检后目标被抢占：409，不覆盖对方文件，释放自己的临时文件', async () => {
    const id = 'dddddddd-0000-4000-8000-000000000031';
    const file = path.join(dir, `${id}.jsonl`);
    await sessions.transcripts.scan(SRC, CWD);
    const open = fs.createReadStream;
    const spy = vi.spyOn(fs, 'createReadStream').mockImplementationOnce((source, opts) => {
      fs.writeFileSync(file, 'other', { flag: 'wx' });
      return open(source, opts);
    });
    try {
      await expect(sessions.transcripts.fork(SRC, CWD, U2, id)).rejects.toMatchObject({ status: 409 });
      expect(fs.readFileSync(file, 'utf8')).toBe('other');
      expect(fs.existsSync(`${file}.tmp`)).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });

  it('同卷发布瞬间目标首次可见即为带标题的完整历史，不再打开目标写入', async () => {
    const id = 'dddddddd-0000-4000-8000-000000000039';
    const file = path.join(dir, `${id}.jsonl`);
    const link = fs.promises.link;
    const open = vi.spyOn(fs.promises, 'open');
    const publish = vi.spyOn(fs.promises, 'link').mockImplementationOnce(async (from, to) => {
      expect([from, to]).toEqual([`${file}.tmp`, file]);
      expect(fs.existsSync(file)).toBe(false);
      const bytes = fs.readFileSync(from);
      await link(from, to);
      expect(fs.readFileSync(file)).toEqual(bytes);
      expect(fs.statSync(file, { bigint: true }).ino).toBe(fs.statSync(from, { bigint: true }).ino);
      expect(read(id).map(row => row.type)).toEqual([
        'session-owner', 'user', 'attachment', 'assistant', 'custom-title', 'agent-name',
      ]);
    });
    try {
      await sessions.transcripts.fork(SRC, CWD, U2, id);
      expect(publish).toHaveBeenCalledOnce();
      expect(open.mock.calls.some(([name]) => name === file)).toBe(false);
      expect(fs.existsSync(`${file}.tmp`)).toBe(false);
    } finally {
      publish.mockRestore();
      open.mockRestore();
    }
  });

  it.each(['EEXIST', 'EIO'])('发布失败 %s 不回退复制、不删对方文件', async code => {
    const id = code === 'EEXIST' ? 'dddddddd-0000-4000-8000-000000000040' : 'dddddddd-0000-4000-8000-000000000041';
    const file = path.join(dir, `${id}.jsonl`);
    const open = vi.spyOn(fs.promises, 'open');
    const publish = vi.spyOn(fs.promises, 'link').mockImplementationOnce(async () => {
      fs.writeFileSync(file, 'other', { flag: 'wx' });
      throw Object.assign(new Error(code), { code });
    });
    try {
      await expect(sessions.transcripts.fork(SRC, CWD, U2, id)).rejects.toMatchObject(code === 'EEXIST' ? { status: 409 } : { code });
      expect(open.mock.calls.some(([name]) => name === file)).toBe(false);
      expect(fs.readFileSync(file, 'utf8')).toBe('other');
      expect(fs.existsSync(`${file}.tmp`)).toBe(false);
    } finally {
      publish.mockRestore();
      open.mockRestore();
    }
  });

  it('链接后目标被替换：拒绝登记，保留替换文件，仅释放原临时名', async () => {
    const id = 'dddddddd-0000-4000-8000-000000000043';
    const file = path.join(dir, `${id}.jsonl`);
    const link = fs.promises.link;
    const publish = vi.spyOn(fs.promises, 'link').mockImplementationOnce(async (from, to) => {
      expect([from, to]).toEqual([`${file}.tmp`, file]);
      await link(from, to);
      fs.renameSync(file, `${file}.moved`);
      fs.writeFileSync(file, 'other', { flag: 'wx' });
    });
    try {
      await expect(sessions.transcripts.fork(SRC, CWD, U2, id)).rejects.toMatchObject({ status: 409 });
      expect(sessions.transcripts.titles.lookup(id, CWD)).toBeUndefined();
      expect(fs.readFileSync(file, 'utf8')).toBe('other');
      expect(fs.existsSync(`${file}.tmp`)).toBe(false);
    } finally {
      publish.mockRestore();
    }
  });

  it('无硬链接权限时仍可独占复制完整分支', async () => {
    const id = 'dddddddd-0000-4000-8000-000000000042';
    const publish = vi.spyOn(fs.promises, 'link').mockRejectedValueOnce(Object.assign(new Error(), { code: 'EPERM' }));
    try {
      await sessions.transcripts.fork(SRC, CWD, U2, id);
      expect(publish).toHaveBeenCalledOnce();
      expect(read(id).map(row => row.type)).toEqual([
        'session-owner', 'user', 'attachment', 'assistant', 'custom-title', 'agent-name',
      ]);
      expect(fs.existsSync(path.join(dir, `${id}.jsonl.tmp`))).toBe(false);
    } finally {
      publish.mockRestore();
    }
  });

  it('源读取失败回收临时文件，不发布目标', async () => {
    const id = 'dddddddd-0000-4000-8000-000000000038';
    const file = path.join(dir, `${id}.jsonl`);
    await sessions.transcripts.scan(SRC, CWD);
    const open = fs.createReadStream;
    const spy = vi.spyOn(fs, 'createReadStream').mockImplementationOnce(() => open(`${file}.missing`));
    try {
      await expect(sessions.transcripts.fork(SRC, CWD, U2, id)).rejects.toMatchObject({ code: 'ENOENT' });
      expect(fs.existsSync(file)).toBe(false);
      expect(fs.existsSync(`${file}.tmp`)).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });

  it.each([['title', '35'], ['copy', '36'], ['replace', '37']])('写出故障 %s：不留孤儿，保留替换后的临时文件', async (stage, suffix) => {
    const id = `dddddddd-0000-4000-8000-0000000000${suffix}`;
    const file = path.join(dir, `${id}.jsonl`);
    const publish = stage === 'copy'
      ? vi.spyOn(fs.promises, 'link').mockRejectedValueOnce(Object.assign(new Error(), { code: 'ENOTSUP' }))
      : undefined;
    const open = fs.promises.open;
    const spy = vi.spyOn(fs.promises, 'open').mockImplementation(async (name, flags, mode) => {
      const handle = await open(name, flags, mode);
      if (name === file && stage === 'copy') {
        vi.spyOn(handle, 'writeFile').mockRejectedValueOnce(new Error('copy failed'));
      } else if (name === `${file}.tmp` && stage !== 'copy') {
        const write = handle.writeFile.bind(handle);
        vi.spyOn(handle, 'writeFile').mockImplementation(async (data, opts) => {
          if (String(data).includes('"agent-name"')) {
            if (stage === 'replace') {
              fs.renameSync(`${file}.tmp`, `${file}.moved`);
              fs.writeFileSync(`${file}.tmp`, 'other', { flag: 'wx' });
            }
            throw new Error('title failed');
          }
          return write(data, opts);
        });
      }
      return handle;
    });
    try {
      await expect(sessions.transcripts.fork(SRC, CWD, U2, id)).rejects.toThrow(stage === 'copy' ? 'copy failed' : 'title failed');
      expect(fs.existsSync(file)).toBe(false);
      if (stage === 'replace') expect(fs.readFileSync(`${file}.tmp`, 'utf8')).toBe('other');
      else expect(fs.existsSync(`${file}.tmp`)).toBe(false);
    } finally {
      publish?.mockRestore();
      spy.mockRestore();
    }
  });

  it('同编号并发只发布一份完整分支，另一方返回 409', async () => {
    const id = 'dddddddd-0000-4000-8000-000000000032';
    const results = await Promise.allSettled([U2, U3].map(target => sessions.transcripts.fork(SRC, CWD, target, id)));
    const winner = results.findIndex(r => r.status === 'fulfilled');
    expect(winner).not.toBe(-1);
    expect(results[1 - winner]).toMatchObject({ status: 'rejected', reason: { status: 409 } });
    const rows = read(id);
    expect(rows.filter(r => r.type === 'user').map(r => r.uuid)).toEqual(winner === 0 ? [U1] : [U1, U2]);
    expect(rows.slice(-2)).toEqual([
      { type: 'custom-title', customTitle: '分支 · 源标题', sessionId: id },
      { type: 'agent-name', agentName: '分支 · 源标题', sessionId: id },
    ]);
    expect(fs.existsSync(path.join(dir, `${id}.jsonl.tmp`))).toBe(false);
  });

  it.each([false, true])('标题登记失败只回收本次文件（目标已替换：%s）', async replaced => {
    const id = replaced ? 'dddddddd-0000-4000-8000-000000000033' : 'dddddddd-0000-4000-8000-000000000034';
    const file = path.join(dir, `${id}.jsonl`);
    const spy = vi.spyOn(sessions.transcripts.titles, 'seed').mockImplementationOnce(() => {
      if (replaced) {
        fs.renameSync(file, `${file}.moved`);
        fs.writeFileSync(file, 'other', { flag: 'wx' });
      }
      throw new Error('seed failed');
    });
    try {
      await expect(sessions.transcripts.fork(SRC, CWD, U2, id)).rejects.toThrow('seed failed');
      expect(fs.existsSync(`${file}.tmp`)).toBe(false);
      if (replaced) expect(fs.readFileSync(file, 'utf8')).toBe('other');
      else expect(fs.existsSync(file)).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });

  it('插话不能作为分支起点，不发布目标或留下临时文件', async () => {
    const SRC2 = 'dddddddd-0000-4000-8000-000000000005';
    const S1 = '11111111-0000-4000-8000-0000000000b1';
    const rows = [
      { type: 'user', uuid: U1, parentUuid: null, sessionId: SRC2, cwd: CWD, message: { role: 'user', content: '第一问' } },
      { type: 'assistant', uuid: 'asst-1', parentUuid: U1, sessionId: SRC2, message: { role: 'assistant', content: [] } },
      { type: 'user', uuid: 'tr-1', parentUuid: 'asst-1', sessionId: SRC2, message: { role: 'user', content: [{ type: 'tool_result' }] } },
      { type: 'attachment', uuid: 'snap-1', parentUuid: 'tr-1', sessionId: SRC2, attachment: { type: 'prompt_snapshot' } },
      { type: 'attachment', uuid: 'q-1', parentUuid: 'snap-1', sessionId: SRC2, attachment: { type: 'queued_command', commandMode: 'prompt', prompt: '插话', source_uuid: S1 } },
      { type: 'assistant', uuid: 'asst-2', parentUuid: 'q-1', sessionId: SRC2, message: { role: 'assistant', content: [] } },
    ];
    fs.writeFileSync(path.join(dir, `${SRC2}.jsonl`), rows.map((l) => JSON.stringify(l)).join(NL) + NL);
    const before = fs.readdirSync(dir);
    await expect(sessions.transcripts.fork(SRC2, CWD, S1)).rejects.toMatchObject({ status: 400, message: '插话不能作为分支起点' });
    expect(fs.readdirSync(dir)).toEqual(before);
  });

  it('消息 id 不存在 404、格式不合法 400、会话不存在 404', async () => {
    await expect(sessions.transcripts.fork(SRC, CWD, '11111111-0000-4000-8000-0000000000ff')).rejects.toMatchObject({ status: 404 });
    await expect(sessions.transcripts.fork(SRC, CWD, 'not-a-uuid')).rejects.toMatchObject({ status: 400 });
    await expect(sessions.transcripts.fork('00000000-0000-4000-8000-0000000000ff', CWD, U1)).rejects.toMatchObject({ status: 404 });
  });

  it('原生费用包含截止毫秒，不包含后一毫秒', async () => {
    const file = path.join(tmp, 'native-cost.jsonl');
    fs.writeFileSync(file, [1999, 2000].map(at => JSON.stringify({ type: 'assistant', timestamp: new Date(at).toISOString(),
      message: { id: String(at), model: 'claude-sonnet-4-5', usage: { input_tokens: 10, output_tokens: 5 } } })).join(NL));
    expect((await readJsonlPoints(file, { until: 1999 })).map(p => p.at)).toEqual([1999]);
  });

  it('两级实际分支只复制文字，委派不继承，费用逐级截止', async () => {
    const state = stores.track(new StateStore(path.join(tmp, 'fork-test', 'state.json')));
    await state.load();
    const store = new SessionStore({ state, enginesFile: path.join(tmp, 'fork-test', 'engines.json') });
    const rec = new DelegateRecorder(path.join(tmp, 'fork-test', 'delegates'));
    const cid = `dlg_${'b'.repeat(24)}`;
    const rid = `res_${'b'.repeat(32)}`;
    rec.ports(SRC).ids.createId(cid, { backend: 'fake', agent: 'general-purpose', cwd: CWD, createdAt: 1 });
    await rec.ports(SRC).persist.save({ jobs: [], pendingNotifications: [] }, { results: [{ id: rid, conversationId: cid, text: '仅来源可见' }] });
    const calls = vi.fn(async (_id: string, _until?: number) => []);
    const chain = testSessions(dots, { forkOf: id => store.forkOf(id), delegateUsages: calls,
      delegateEntries: async id => id === SRC ? [{ type: 'assistant' }] : null });
    try {
      const source = lines().map(e => e.uuid === U3 ? { ...e, timestamp: new Date(3000).toISOString() } : e);
      fs.writeFileSync(path.join(dir, `${SRC}.jsonl`), source.map(e => JSON.stringify(e)).join(NL) + NL);
      const first = await chain.transcripts.fork(SRC, CWD, U3);
      expect(first.until).toBe(2999);
      expect((await chain.transcripts.fork(SRC, CWD, U3, first.sessionId, true, 4000)).until).toBe(2999);
      expect((await chain.transcripts.fork(SRC, CWD, U3, first.sessionId, true)).until).toBe(0);
      const future = await chain.transcripts.fork(SRC, CWD, U3, undefined, false, 2200);
      expect(future.until).toBe(2200);
      expect((await chain.transcripts.fork(SRC, CWD, U3, future.sessionId, true, 2200)).until).toBe(2200);
      store.setFork(first.sessionId, CWD, SRC, first.until);
      store.setFork(first.sessionId, CWD, SRC, 0);
      expect(store.forkOf(first.sessionId)?.until).toBe(2999);
      expect(store.forkOf(first.sessionId)?.at).toBeGreaterThan(2999);
      const second = await chain.transcripts.fork(first.sessionId, CWD);
      store.setFork(second.sessionId, CWD, first.sessionId, second.until);
      for (const id of [first.sessionId, second.sessionId]) {
        expect(read(id).some(e => e.uuid === U1)).toBe(true);
        expect(read(id).some(e => e.uuid === U3)).toBe(false);
        expect(await rec.ports(id).ids.readId(cid)).toBeNull();
        expect(await rec.ports(id).results.readResult(rid)).toBeNull();
        await expect(chain.subagent(id, 'toolu_delegate', CWD)).rejects.toMatchObject({ status: 404 });
      }
      await chain.usage(second.sessionId, CWD);
      expect(calls.mock.calls).toEqual([[second.sessionId, undefined], [first.sessionId, second.until], [SRC, 2999]]);
      expect(await rec.ports(SRC).results.readResult(rid)).toBe('仅来源可见');
      // 下游再向前截断时，祖先也只能看到较早的边界。
      state.state.forks[second.sessionId]!.until = 1999;
      calls.mockClear();
      await chain.usage(second.sessionId, CWD);
      expect(calls.mock.calls).toEqual([[second.sessionId, undefined], [first.sessionId, 1999], [SRC, 1999]]);
      state.state.forks[first.sessionId] = { cwd: CWD, src: SRC, at: 4000 };
      calls.mockClear();
      await chain.usage(first.sessionId, CWD);
      await chain.subagentCosts(first.sessionId, CWD, BUILTIN_PRICES);
      expect(calls.mock.calls.map(([id]) => id)).toEqual([first.sessionId, first.sessionId]);
    } finally { chain.transcripts.titles.close(); await DelegateRecorder.closeAll(); }
  });

  it('分支点之前的子代理：顺着 forkOf 到来源会话目录下找', async () => {
    const { sessionId } = await sessions.transcripts.fork(SRC, CWD, U2);
    // 分支自己没有 subagents 目录
    await expect(sessions.subagent(sessionId, 'toolu_01Lv5LVynpaCKUoaWAvGFGoP', CWD)).rejects.toMatchObject({ status: 404 });
    // 来源链只用于原生子代理，不能拿来读取来源委派。
    const withFork = testSessions(dots, {
      isDeleted: () => false,
      pinKind: () => null,
      forkOf: (id) => id === sessionId ? { src: SID, at: Date.now() } : undefined,
    });
    const delegated = testSessions(dots, {
      isDeleted: () => false, pinKind: () => null, forkOf: id => id === sessionId ? { src: SID, at: Date.now() } : undefined,
      delegateEntries: async id => id === SID ? [{ type: 'assistant', message: { content: [] } }] : null,
    });
    await expect(delegated.subagent(sessionId, 'toolu_delegate', CWD)).rejects.toMatchObject({ status: 404 });
    const entries = await withFork.subagent(sessionId, 'toolu_01Lv5LVynpaCKUoaWAvGFGoP', CWD);
    expect(entries.length).toBeGreaterThan(0);
  });

  it('省略 targetId：复制整份对话记录，替换 sessionId、丢掉末尾附属行、源文件不变并追加分支标题', async () => {
    const before = fs.readFileSync(path.join(dir, `${SRC}.jsonl`), 'utf8');
    const { sessionId } = await sessions.transcripts.fork(SRC, CWD);
    expect(fs.readFileSync(path.join(dir, `${SRC}.jsonl`), 'utf8')).toBe(before);

    const out = read(sessionId);
    // 末尾的 custom-title / tools-used 没有后续对话行带出，被丢弃；最后两行是新追加的分支标题
    expect(out.map((e) => e.type)).toEqual([
      'session-owner',
      'user', 'attachment', 'assistant',
      'last-prompt', 'attachment', 'atis-latch',
      'user', 'assistant',
      'user', 'assistant',
      'custom-title', 'agent-name',
    ]);
    expect(out.every((e) => e.sessionId === sessionId)).toBe(true);
    expect(out.filter((e) => e.type === 'user').map((e) => e.uuid)).toEqual([U1, U2, U3]);
    expect(out.find((e) => e.type === 'custom-title')!.customTitle).toBe('分支 · 源标题');
  });

  it('省略 targetId 时空会话（无对话行）报 400 且不留下残文件', async () => {
    const emptyId = 'dddddddd-0000-4000-8000-000000000099';
    fs.writeFileSync(
      path.join(dir, `${emptyId}.jsonl`),
      JSON.stringify({ type: 'session-owner', sessionId: emptyId }) + NL,
    );
    const before = fs.readdirSync(dir).length;
    await expect(sessions.transcripts.fork(emptyId, CWD)).rejects.toMatchObject({
      status: 400,
      message: '会话里还没有可分支的内容',
    });
    expect(fs.readdirSync(dir).length).toBe(before);
  });
});

describe('account 辅助', () => {
  it('planLabel', () => {
    expect(planLabel('pro')).toBe('Pro');
    expect(planLabel('max')).toBe('Max');
    expect(planLabel('claude_max_5x')).toBe('Max');
    expect(planLabel('')).toBeNull();
    expect(planLabel(null)).toBeNull();
  });
  it('nameFromOauth：含 @ 的不用', () => {
    expect(nameFromOauth({ displayName: 'Alice' })).toBe('Alice');
    expect(nameFromOauth({ displayName: 'a@b.com', fullName: 'Full Name' })).toBe('Full Name');
    expect(nameFromOauth({ displayName: 'a@b.com' })).toBeNull();
    expect(nameFromOauth(null)).toBeNull();
  });
});

describe('subagentCosts', () => {
  const SID2 = 'bbbbbbbb-0000-4000-8000-000000000002';
  const NL = String.fromCharCode(10);
  const asst = (id: string, model: string, usage: object) =>
    JSON.stringify({ type: 'assistant', message: { id, role: 'assistant', model, content: [], usage } });
  const u1 = { input_tokens: 10, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };
  const u1Final = { input_tokens: 1000, output_tokens: 500, cache_creation_input_tokens: 2000, cache_read_input_tokens: 30000, cache_creation: { ephemeral_1h_input_tokens: 1500, ephemeral_5m_input_tokens: 500 } };
  const u2 = { input_tokens: 200, output_tokens: 100, cache_creation_input_tokens: 0, cache_read_input_tokens: 5000, speed: 'fast', inference_geo: 'us' };

  beforeAll(() => {
    const dir = path.join(tmp, 'projects', encodeCwd(CWD));
    const sub = path.join(dir, SID2, 'subagents');
    fs.mkdirSync(sub, { recursive: true });
    fs.writeFileSync(path.join(dir, `${SID2}.jsonl`), JSON.stringify({ type: 'user', message: { role: 'user', content: 'hi' } }) + NL);
    // agent a1：同一个 message.id 写了两次（中途 + 最终），外加一条 <synthetic>
    fs.writeFileSync(path.join(sub, 'agent-a1.jsonl'), [
      asst('m1', 'claude-sonnet-4-5-20250929', u1),
      asst('m1', 'claude-sonnet-4-5-20250929', u1Final),
      asst('m2', '<synthetic>', u1),
      '坏行',
    ].join(NL) + NL);
    fs.writeFileSync(path.join(sub, 'agent-a1.meta.json'), JSON.stringify({ agentType: 'Explore', toolUseId: 'toolu_x1' }));
    // agent a2：一个 opus 5.5（fast + 美国境内）、一个不认识的模型；没有 meta
    fs.writeFileSync(path.join(sub, 'agent-a2.jsonl'), [asst('m3', 'claude-opus-5-5', u2), asst('m4', 'gpt-x', u1)].join(NL) + NL);
  });

  it('按 message.id 去重（取最后一次）、跳过 synthetic、未知模型计入 unpriced', async () => {
    const items = await sessions.subagentCosts(SID2, CWD, BUILTIN_PRICES);
    expect(items.map((i) => i.agentId)).toEqual(['a1', 'a2']);
    const [a1, a2] = items as [typeof items[0], typeof items[0]];

    const r1 = { model: 'claude-sonnet-4-5-20250929', input: 1000, create: 2000, create1h: 1500, read: 30000, output: 500 };
    expect(a1).toMatchObject({ toolUseId: 'toolu_x1', agentType: 'Explore', requests: 1, unpriced: 0, models: ['claude-sonnet-4-5-20250929'] });
    expect(a1.cost).toEqual(requestCost(BUILTIN_PRICES, r1));
    expect(a1.uncached).toBeCloseTo(uncachedCost(BUILTIN_PRICES, r1)!, 12);

    const r2 = { model: 'claude-opus-5-5', input: 200, create: 0, create1h: 0, read: 5000, output: 100, fast: true, usGeo: true };
    expect(a2).toMatchObject({ toolUseId: null, requests: 2, unpriced: 1, models: ['claude-opus-5-5', 'gpt-x'] });
    expect(a2.agentType).toBeUndefined();
    expect(a2.cost).toEqual(addCost(ZERO_COST, requestCost(BUILTIN_PRICES, r2)!));
    expect(a2.uncached).toBeCloseTo(uncachedCost(BUILTIN_PRICES, r2)!, 12);
  });

  it('没有 subagents 目录返回空；会话不存在报 404', async () => {
    expect(await sessions.subagentCosts('99999999-0000-4000-8000-000000000000', CWD, BUILTIN_PRICES)).toEqual([]);
    await expect(sessions.subagentCosts('cccccccc-0000-4000-8000-000000000003', CWD, BUILTIN_PRICES)).rejects.toMatchObject({ status: 404 });
  });
});

describe('detail', () => {
  const DID = 'eeeeeeee-0000-4000-8000-000000000005';
  const NL = String.fromCharCode(10);

  it('返回详情、命中缓存、文件变化后缓存失效，并发请求合并', async () => {
    const dir = path.join(tmp, 'projects', encodeCwd(CWD));
    const file = path.join(dir, `${DID}.jsonl`);
    const line1 = JSON.stringify({
      type: 'user', uuid: 'u1', parentUuid: null, timestamp: '2026-01-01T00:00:00Z', gitBranch: 'main',
      message: { role: 'user', content: '第一个问题' },
    });
    const line2 = JSON.stringify({
      type: 'assistant', uuid: 'a1', parentUuid: 'u1', timestamp: '2026-01-01T00:00:02Z', gitBranch: 'main',
      message: { role: 'assistant', model: 'claude-sonnet-5-5', content: [{ type: 'text', text: '第一次回答' }], usage: { input_tokens: 123 } },
    });
    fs.writeFileSync(file, [line1, line2].join(NL) + NL);

    // 并发请求返回相同对象引用（合并为一次读取）
    const [r1, r2] = await Promise.all([sessions.detail(DID, CWD), sessions.detail(DID, CWD)]);
    expect(r1).toBe(r2);
    expect(r1).toMatchObject({
      userMessages: 1,
      firstPrompt: '第一个问题',
      lastPrompt: null,
      lastReply: '第一次回答',
      model: 'claude-sonnet-5-5',
      branch: 'main',
      contextTokens: 123,
    });
    // 命中缓存
    expect(await sessions.detail(DID, CWD)).toBe(r1);

    // 追加内容后（size 变化），缓存失效并返回新结果
    const line3 = JSON.stringify({
      type: 'user', uuid: 'u2', parentUuid: 'a1', timestamp: '2026-01-01T00:01:00Z', gitBranch: 'feat/x',
      message: { role: 'user', content: '第二个问题' },
    });
    fs.appendFileSync(file, line3 + NL);
    const r3 = await sessions.detail(DID, CWD);
    expect(r3).not.toBe(r1);
    expect(r3.userMessages).toBe(2);
    expect(r3.lastPrompt).toBe('第二个问题');
    expect(r3.branch).toBe('feat/x');
  });

  it('会话不存在或非法 id 抛 404；已软删除但文件仍在的会话仍可读', async () => {
    await expect(sessions.detail('00000000-0000-4000-8000-0000000000ff', CWD)).rejects.toMatchObject({ status: 404 });
    await expect(sessions.detail('../../x', CWD)).rejects.toMatchObject({ status: 404 });

    const withDeleted = testSessions(dots, { isDeleted: () => true, pinKind: () => null });
    const d = await withDeleted.detail(SID, CWD);
    expect(d.userMessages).toBe(1);
    expect(d.firstPrompt).toBe('只回复 ok');
  });

  it('summarize 与 placeholder 透传会话引擎', async () => {
    const sessions = testSessions(dots, {
      isDeleted: () => false,
      pinKind: () => null,
      engineOf: (id) => id === SID ? 'pi' : 'agy',
      pins: runningPins(CWD, 'draft'),
    });
    expect((await sessions.get(SID, CWD))?.engine).toBe('pi');
    expect((await sessions.pins())[0]?.engine).toBe('agy');
  });

  it('placeholder 标出退回草稿的会话，其他会话不带该键', async () => {
    const sessions = testSessions(dots, { pins: runningPins(CWD, 'draft', SID), isDraft: id => id === 'draft' });
    vi.spyOn(sessions, 'locate').mockResolvedValue(null);
    const [draft, other] = await sessions.pins();
    expect(draft?.draft).toBe(true);
    expect(other).not.toHaveProperty('draft');
  });

  it('summarize 与 placeholder 透传 peer 字段（无 peer 时不带该键）', async () => {
    const peer = { machine: 'mac-mini', sessionId: 'src-session-1', title: '来源会话' };
    const withPeer = testSessions(dots, {
      pins: runningPins(CWD, SID, 'other-session-id'),
      isDeleted: () => false,
      pinKind: () => null,
      peerOf: (id) => (id === SID ? peer : undefined),
    });

    const rows = await withPeer.list(CWD);
    const withRow = rows.find((r) => r.id === SID);
    const withoutRow = rows.find((r) => r.id !== SID);
    expect(withRow?.peer).toEqual(peer);
    if (withoutRow) expect('peer' in withoutRow).toBe(false);

    const got = await withPeer.get(SID, CWD);
    expect(got?.peer).toEqual(peer);

    vi.spyOn(withPeer, 'locate').mockResolvedValue(null);
    const [phWith, phWithout] = await withPeer.pins();
    expect(phWith?.peer).toEqual(peer);
    expect(phWithout).not.toBeNull();
    expect('peer' in phWithout!).toBe(false);
  });

  it('detail(full=true) 额外返回完整未截断的多行 lastReplyFull，默认不带该字段', async () => {
    const FID = '00000000-0000-4000-8000-0000000000f1';
    const dir = path.join(tmp, 'projects', encodeCwd(CWD));
    const file = path.join(dir, `${FID}.jsonl`);
    const longReply = `第一行结论\n\n第二行明细：${'甲乙丙丁'.repeat(80)}\n第三行收尾`;
    const lines = [
      JSON.stringify({
        type: 'user', uuid: 'u1', parentUuid: null, timestamp: '2026-01-01T00:00:00Z',
        message: { role: 'user', content: '请给出完整结论' },
      }),
      JSON.stringify({
        type: 'assistant', uuid: 'a1', parentUuid: 'u1', timestamp: '2026-01-01T00:00:05Z',
        message: { model: 'claude-sonnet-5-5', content: [{ type: 'text', text: longReply }] },
      }),
    ];
    fs.writeFileSync(file, lines.join('\n') + '\n');

    const compact = await sessions.detail(FID, CWD);
    expect('lastReplyFull' in compact).toBe(false);
    expect(compact.lastReply).not.toBe(longReply);
    expect(compact.lastReply).not.toContain('\n');

    const full = await sessions.detail(FID, CWD, { full: true });
    expect(full.lastReply).toBe(compact.lastReply);
    expect(full.lastReplyFull).toBe(longReply);
  });

  it('hiddenOf 标记的阶段会话：从 list() 排除，get() 摘要带 hidden:true 与 skillOpt', async () => {
    const withHidden = testSessions(newDots('hidden'), {
      isDeleted: () => false,
      pinKind: () => null,
      hiddenOf: (id) => (id === SID ? { target: 'skill:cosyee:browser', stage: 'struct' } : undefined),
    });
    const list = await withHidden.list(CWD);
    expect(list.some((s) => s.id === SID)).toBe(false);

    const got = await withHidden.get(SID, CWD);
    expect(got).not.toBeNull();
    expect(got?.hidden).toBe(true);
    expect(got?.skillOpt).toEqual({ target: 'skill:cosyee:browser', stage: 'struct' });
  });

  it('talk 标记：识别 session_send 工具调用、收到会话间消息（含大文件中间区间）与普通文本不误报，并带出 createdBy / hasTalk', async () => {
    const dir = path.join(tmp, 'projects', encodeCwd(CWD));
    const sendId = '00000000-0000-4000-8000-0000000000a1';
    const recvId = '00000000-0000-4000-8000-0000000000a2';
    const plainId = '00000000-0000-4000-8000-0000000000a3';
    const bigId = '00000000-0000-4000-8000-0000000000a4';

    // 1. 调用了 mcp__cosyee__session_send 工具
    fs.writeFileSync(
      path.join(dir, `${sendId}.jsonl`),
      [
        JSON.stringify({ type: 'user', uuid: 'u1', message: { role: 'user', content: '通知另一个会话' } }),
        JSON.stringify({
          type: 'assistant', uuid: 'a1',
          message: { role: 'assistant', content: [{ type: 'tool_use', id: 'tu1', name: 'mcp__cosyee__session_send', input: { message: 'hi' } }] },
        }),
      ].join('\n') + '\n',
    );
    // 2. 收到了会话间消息（用户消息末尾含来源行）
    fs.writeFileSync(
      path.join(dir, `${recvId}.jsonl`),
      JSON.stringify({
        type: 'user', uuid: 'u1',
        message: { role: 'user', content: '请处理\n\n⟦会话间消息｜来自会话「主会话」｜machine: win-a｜sessionId: 11111111-1111-4111-8111-111111111111⟧' },
      }) + '\n',
    );
    // 3. 普通会话仅在正文里提及关键字，不应误报为 talk
    fs.writeFileSync(
      path.join(dir, `${plainId}.jsonl`),
      [
        JSON.stringify({ type: 'user', uuid: 'u1', message: { role: 'user', content: '解释一下 mcp__cosyee__session_send 和 ⟦会话间消息｜ 的用法' } }),
        JSON.stringify({ type: 'assistant', uuid: 'a1', message: { role: 'assistant', content: [{ type: 'text', text: 'mcp__cosyee__session_send 用于发消息' }] } }),
      ].join('\n') + '\n',
    );
    // 4. 大文件（> 128KB），session_send 出现在中间（头尾 64KB 窗口之外）
    const fillerLine = JSON.stringify({ type: 'assistant', uuid: 'pad', message: { role: 'assistant', content: [{ type: 'text', text: 'x'.repeat(4000) }] } });
    const padBlock = Array.from({ length: 18 }, () => fillerLine);
    fs.writeFileSync(
      path.join(dir, `${bigId}.jsonl`),
      [
        JSON.stringify({ type: 'user', uuid: 'u1', message: { role: 'user', content: '大文件开头' } }),
        ...padBlock,
        JSON.stringify({
          type: 'assistant', uuid: 'a1',
          message: { role: 'assistant', content: [{ type: 'tool_use', id: 'tu2', name: 'mcp__cosyee__session_send', input: { message: 'mid' } }] },
        }),
        ...padBlock,
        JSON.stringify({ type: 'assistant', uuid: 'a2', message: { role: 'assistant', content: [{ type: 'text', text: '大文件结尾' }] } }),
      ].join('\n') + '\n',
    );

    const cacheFile = path.join(tmp, 'scan-cache-talk.json');
    const sess = testSessions(
      newDots('talk'),
      {
        isDeleted: () => false,
        pinKind: () => null,
        createdByOf: (id) => (id === recvId ? 'mac-mini' : undefined),
        hasTalk: (id) => id === 'placeholder-talk-id',
        pins: runningPins(CWD, 'placeholder-talk-id', recvId),
      },
      cacheFile,
    );

    const sendSum = await sess.get(sendId, CWD);
    const recvSum = await sess.get(recvId, CWD);
    const plainSum = await sess.get(plainId, CWD);
    const bigSum = await sess.get(bigId, CWD);
    expect(sendSum?.talk).toBe(true);
    expect(recvSum?.talk).toBe(true);
    expect(recvSum?.createdBy).toBe('mac-mini');
    expect(plainSum?.talk).toBeUndefined();
    expect(bigSum?.talk).toBe(true);

    // 占位摘要也能带出 createdBy 与 hasTalk
    vi.spyOn(sess, 'locate').mockResolvedValue(null);
    const [ph, ph2] = await sess.pins();
    expect(ph?.talk).toBe(true);
    expect(ph2?.createdBy).toBe('mac-mini');

    // 落盘缓存后重载应直接命中 talk: true
    await sess.transcripts.flushScanCache();
    const reloaded = testSessions(newDots('talk2'), null, cacheFile);
    expect((await reloaded.get(bigId, CWD))?.talk).toBe(true);
    expect((await reloaded.get(plainId, CWD))?.talk).toBeUndefined();
  });

  it('增量解析：追加、截断、半行、头部改写结果均与整份重读完全一致，且超上限会话照常返回', async () => {
    const dir = path.join(tmp, 'projects', encodeCwd(CWD));
    fs.mkdirSync(dir, { recursive: true });
    const sid = 'aaaaaaaa-0000-4000-8000-000000000099';
    const file = path.join(dir, `${sid}.jsonl`);

    const makeTurn = (i: number, parentUuid: string | null, padLen = 0): { lines: string[]; lastUuid: string } => {
      const u = `u_${i}`;
      const a = `a_${i}`;
      const pad = padLen > 0 ? ' ' + 'p'.repeat(padLen) : '';
      return {
        lines: [
          JSON.stringify({
            type: 'user',
            uuid: u,
            parentUuid,
            timestamp: new Date(1_700_000_000_000 + i * 2000).toISOString(),
            message: { role: 'user', content: `问题 ${i}${pad}` },
          }),
          JSON.stringify({
            type: 'assistant',
            uuid: a,
            parentUuid: u,
            timestamp: new Date(1_700_000_000_000 + i * 2000 + 500).toISOString(),
            message: {
              id: `m_${i}`,
              role: 'assistant',
              model: 'claude-sonnet-4-6',
              usage: { input_tokens: 10 + i, cache_creation_input_tokens: 0, cache_read_input_tokens: 100, output_tokens: 20 },
              content: [{ type: 'text', text: `回答 ${i}${pad}` }],
            },
          }),
        ],
        lastUuid: a,
      };
    };

    const sess = testSessions(newDots('inc'));
    const freshCheck = async () => {
      const fresh = testSessions(newDots('inc-fresh'));
      const [got, expected] = await Promise.all([
        sess.historyVersioned(sid, CWD, null, { turns: 'all' }),
        fresh.historyVersioned(sid, CWD, null, { turns: 'all' }),
      ]);
      expect(got).toEqual(expected);
      expect(await sess.parsedHistory(file)).toEqual(await fresh.parsedHistory(file));
      return got;
    };

    // 1) 初始写入（< 4KB）后追加并跨过 4KB 头部指纹边界
    const t0 = makeTurn(0, null, 200);
    fs.writeFileSync(file, t0.lines.join('\n') + '\n');
    const r0 = await freshCheck();
    expect(r0.entries).toHaveLength(2);

    await new Promise((r) => setTimeout(r, 15));
    const t1 = makeTurn(1, t0.lastUuid, 3000);
    fs.appendFileSync(file, t1.lines.join('\n') + '\n');
    const r1 = await freshCheck();
    expect(r1.entries).toHaveLength(4);

    // 2) 半行（末尾无换行且 JSON 未写完）→ 再补齐后半行 + 换行
    await new Promise((r) => setTimeout(r, 15));
    const t2 = makeTurn(2, t1.lastUuid);
    const halfCut = Math.floor(t2.lines[0]!.length / 2);
    fs.appendFileSync(file, t2.lines[0]!.slice(0, halfCut));
    const rHalf = await freshCheck();
    expect(rHalf.entries).toHaveLength(4); // 半行未提交

    await new Promise((r) => setTimeout(r, 15));
    fs.appendFileSync(file, t2.lines[0]!.slice(halfCut) + '\n' + t2.lines[1]!); // 末尾是完整 JSON 但无换行
    const rNoNl = await freshCheck();
    expect(rNoNl.entries).toHaveLength(6);

    await new Promise((r) => setTimeout(r, 15));
    const t3 = makeTurn(3, t2.lastUuid);
    fs.appendFileSync(file, '\n' + t3.lines.join('\n') + '\n');
    const r3 = await freshCheck();
    expect(r3.entries).toHaveLength(8);

    // 3) 头部改写（文件整体变大，但前 4KB 内容变化 → 必须退回整份重读）
    await new Promise((r) => setTimeout(r, 15));
    const t0Edited = makeTurn(0, null, 260); // 首行内容变化且更长
    const rewritten = [
      ...t0Edited.lines,
      ...t1.lines,
      ...t2.lines,
      ...t3.lines,
    ].join('\n') + '\n';
    expect(Buffer.byteLength(rewritten)).toBeGreaterThan(fs.statSync(file).size);
    fs.writeFileSync(file, rewritten);
    const rHead = await freshCheck();
    expect(rHead.entries).toHaveLength(8);

    // 4) 截断（文件变小 → 必须退回整份重读）
    await new Promise((r) => setTimeout(r, 15));
    fs.writeFileSync(file, t0.lines.join('\n') + '\n');
    const rTrunc = await freshCheck();
    expect(rTrunc.entries).toHaveLength(2);

    // 5) 单会话超过字节上限时照常返回（不缓存、不报错）
    const tinySess = testSessions(newDots('tiny'), null, null, {
      pagedHistoryCacheMaxBytes: 1,
    });
    const rTiny = await tinySess.historyVersioned(sid, CWD, null, { turns: 'all' });
    expect(rTiny.entries).toHaveLength(2);
  });

  it('竞态：解析进行中文件又追加时，后续并发请求不会拿旧 inflight 结果贴新 version', async () => {
    const dir = path.join(tmp, 'projects', encodeCwd(CWD));
    fs.mkdirSync(dir, { recursive: true });
    const sid = 'aaaaaaaa-0000-4000-8000-00000000009a';
    const file = path.join(dir, `${sid}.jsonl`);

    const lineU0 = JSON.stringify({
      type: 'user',
      uuid: 'u_0',
      parentUuid: null,
      timestamp: '2026-01-01T00:00:00.000Z',
      message: { role: 'user', content: '第一轮' },
    });
    const lineA0 = JSON.stringify({
      type: 'assistant',
      uuid: 'a_0',
      parentUuid: 'u_0',
      timestamp: '2026-01-01T00:00:01.000Z',
      message: { id: 'm_0', role: 'assistant', content: [{ type: 'text', text: '回答 0' }] },
    });
    const lineU1 = JSON.stringify({
      type: 'user',
      uuid: 'u_1',
      parentUuid: 'a_0',
      timestamp: '2026-01-01T00:00:02.000Z',
      message: { role: 'user', content: '第二轮追加' },
    });
    const lineA1 = JSON.stringify({
      type: 'assistant',
      uuid: 'a_1',
      parentUuid: 'u_1',
      timestamp: '2026-01-01T00:00:03.000Z',
      message: { id: 'm_1', role: 'assistant', content: [{ type: 'text', text: '回答 1' }] },
    });
    fs.writeFileSync(file, [lineU0, lineA0].join('\n') + '\n');

    const sess = testSessions(newDots('race'));

    // 拦截第一次 open：在 fh.stat() 捕获旧 size 后的首次 read 处暂停，制造「解析进行中文件又追加」窗口
    let signalFirstRead!: () => void;
    const firstReadStarted = new Promise<void>((r) => {
      signalFirstRead = r;
    });
    let releaseFirstRead!: () => void;
    const gate = new Promise<void>((r) => {
      releaseFirstRead = r;
    });

    const origOpen = fs.promises.open.bind(fs.promises);
    let intercepted = false;
    const openSpy = vi.spyOn(fs.promises, 'open').mockImplementation(async (p, ...rest) => {
      const fh = await origOpen(p, ...(rest as Parameters<typeof fs.promises.open> extends [unknown, ...infer R] ? R : never));
      if (!intercepted && String(p) === file) {
        intercepted = true;
        const origRead = fh.read.bind(fh);
        let pausedOnce = false;
        fh.read = (async (...args: Parameters<typeof fh.read>) => {
          if (!pausedOnce) {
            pausedOnce = true;
            signalFirstRead();
            await gate;
          }
          return origRead(...args);
        }) as typeof fh.read;
      }
      return fh;
    });

    try {
      const pA = sess.historyVersioned(sid, CWD, null, { turns: 'all' });
      await firstReadStarted;

      // 在 A 的 inflight 仍在进行时追加新轮次
      await new Promise((r) => setTimeout(r, 20));
      fs.appendFileSync(file, [lineU1, lineA1].join('\n') + '\n');
      const stAfter = fs.statSync(file);

      // B 带着新 stat 并发进入，会先命中 A 的 inflight
      const pB = sess.historyVersioned(sid, CWD, null, { turns: 'all' });
      // 给 B 一点时间挂到 inflight 上再放行 A
      await new Promise((r) => setTimeout(r, 15));
      releaseFirstRead();

      const [resA, resB] = await Promise.all([pA, pB]);
      expect(resA.entries).toHaveLength(2);
      expect(resB.version).toBe(`6.${stAfter.size}.${stAfter.mtimeMs}`);
      expect(resB.entries).toHaveLength(4);
      expect(resB.entries![3]).toMatchObject({ uuid: 'a_1' });

      // 下一次带 B 的 version 请求返回 unchanged，且 B 已包含完整 4 条，不会永久漏掉追加内容
      const resSince = await sess.historyVersioned(sid, CWD, resB.version, { turns: 'all' });
      expect(resSince.unchanged).toBe(true);
    } finally {
      openSpy.mockRestore();
    }
  });

  it('超长消息会话（两条 164KB user 夹 custom-title）：识别消息与中间标题、自动恢复旧错误缓存、保留普通快路径与空记录过滤', async () => {
    const dir = path.join(tmp, 'projects', encodeCwd(CWD));
    fs.mkdirSync(dir, { recursive: true });
    const longId = 'aaaaaaaa-0000-4000-8000-0000000000c1';
    const longTalkId = 'aaaaaaaa-0000-4000-8000-0000000000c2';
    const normalId = 'aaaaaaaa-0000-4000-8000-0000000000c3';
    const emptyBigId = 'aaaaaaaa-0000-4000-8000-0000000000c4';

    const longFile = path.join(dir, `${longId}.jsonl`);
    const longTalkFile = path.join(dir, `${longTalkId}.jsonl`);
    const normalFile = path.join(dir, `${normalId}.jsonl`);
    const emptyBigFile = path.join(dir, `${emptyBigId}.jsonl`);

    const pad164k = 'x'.repeat(164 * 1024);
    try {
      // 1) 两条 164KB user 夹一条 custom-title（头尾 64KiB 窗口都会把跨界行丢掉）
      fs.writeFileSync(
        longFile,
        [
          JSON.stringify({ type: 'user', uuid: 'u1', cwd: CWD, timestamp: '2026-01-01T00:00:00Z', message: { role: 'user', content: `首条超长消息 ${pad164k}` } }),
          JSON.stringify({ type: 'custom-title', customTitle: '中间自定义标题', sessionId: longId }),
          JSON.stringify({ type: 'user', uuid: 'u2', cwd: CWD, timestamp: '2026-01-01T00:01:00Z', message: { role: 'user', content: `第二条超长消息 ${pad164k}` } }),
        ].join('\n') + '\n',
      );

      // 2) 两条 164KB user 夹 custom-title，且第二条含会话间消息（验证提前停止后已有 talk 回退仍有效）
      fs.writeFileSync(
        longTalkFile,
        [
          JSON.stringify({ type: 'user', uuid: 'u1', cwd: CWD, timestamp: '2026-01-01T00:00:00Z', message: { role: 'user', content: `首条 ${pad164k}` } }),
          JSON.stringify({ type: 'custom-title', customTitle: '超长互动会话', sessionId: longTalkId }),
          JSON.stringify({
            type: 'user', uuid: 'u2', cwd: CWD, timestamp: '2026-01-01T00:01:00Z',
            message: { role: 'user', content: `第二条 ${pad164k}\n\n⟦会话间消息｜来自会话「主会话」｜machine: win-a｜sessionId: 11111111-1111-4111-8111-111111111111⟧` },
          }),
        ].join('\n') + '\n',
      );

      // 3) 普通大文件（头尾都在 64KiB 内，走原有快路径）
      const smallPad = JSON.stringify({ type: 'assistant', uuid: 'pad', message: { role: 'assistant', content: [{ type: 'text', text: 'y'.repeat(4000) }] } });
      fs.writeFileSync(
        normalFile,
        [
          JSON.stringify({ type: 'user', uuid: 'u1', cwd: CWD, timestamp: '2026-01-01T00:00:00Z', message: { role: 'user', content: '普通大文件首问' } }),
          ...Array.from({ length: 36 }, () => smallPad),
          JSON.stringify({ type: 'assistant', uuid: 'a-last', timestamp: '2026-01-01T00:02:00Z', message: { role: 'assistant', model: 'claude-sonnet-4-6', content: [{ type: 'text', text: '普通结尾' }] } }),
        ].join('\n') + '\n',
      );

      // 4) 超大但无主线程消息的空记录（仅元数据 / sidechain，超过 128KB，仍应被过滤）
      fs.writeFileSync(
        emptyBigFile,
        [
          JSON.stringify({ type: 'progress', payload: pad164k }),
          JSON.stringify({ type: 'user', isSidechain: true, message: { role: 'user', content: pad164k } }),
        ].join('\n') + '\n',
      );

      // 预置旧版（v: 2）缓存：超长会话为错误条目（size > 128KiB 且 hasMessages: false），普通大文件为正常有效条目
      const stLong = fs.statSync(longFile);
      const stNormal = fs.statSync(normalFile);
      expect(stNormal.size).toBeGreaterThan(128 * 1024);
      const cacheFile = path.join(tmp, 'scan-cache-old-v2.json');
      fs.writeFileSync(
        cacheFile,
        JSON.stringify({
          v: 2,
          entries: {
            [longFile]: { mtimeMs: stLong.mtimeMs, size: stLong.size, scan: { hasMessages: false } },
            [normalFile]: { mtimeMs: stNormal.mtimeMs, size: stNormal.size, scan: { hasMessages: true, firstPrompt: '普通大文件首问' } },
          },
        }),
      );

      const sess = testSessions(newDots('long'), null, cacheFile);

      // 正常大文件直接命中 v2 缓存，不重新打开 jsonl
      const v2OpenSpy = vi.spyOn(fs.promises, 'open');
      try {
        const normalRow = await sess.get(normalId, CWD);
        expect(normalRow?.title).toBe('普通大文件首问');
        expect(v2OpenSpy).not.toHaveBeenCalled();
      } finally {
        v2OpenSpy.mockRestore();
      }

      // 旧错误缓存自动跳过并恢复识别
      const longRow = await sess.get(longId, CWD);
      expect(longRow).not.toBeNull();
      expect(longRow?.title).toBe('中间自定义标题');
      const longScan = await sess.transcripts.scan(longId, CWD);
      expect(longScan?.hasMessages).toBe(true);
      expect(longScan?.customTitle).toBe('中间自定义标题');
      expect(longScan?.firstPrompt?.startsWith('首条超长消息')).toBe(true);

      // 提前停止后仍能通过 talk 回退识别会话间消息
      const talkRow = await sess.get(longTalkId, CWD);
      expect(talkRow).not.toBeNull();
      expect(talkRow?.title).toBe('超长互动会话');
      expect(talkRow?.talk).toBe(true);

      // 超大空记录仍被过滤
      expect(await sess.get(emptyBigId, CWD)).toBeNull();

      const list = await sess.list(CWD);
      const listedIds = list.map((r) => r.id);
      expect(listedIds).toContain(longId);
      expect(listedIds).toContain(longTalkId);
      expect(listedIds).toContain(normalId);
      expect(listedIds).not.toContain(emptyBigId);

      // 落盘后新实例直接命中恢复后的新版缓存，不再重复读 jsonl
      await sess.transcripts.flushScanCache();
      const persisted = JSON.parse(fs.readFileSync(cacheFile, 'utf8')) as { v: number; entries: Record<string, { scan: { hasMessages: boolean } }> };
      expect(persisted.v).toBe(3);
      expect(persisted.entries[longFile]?.scan.hasMessages).toBe(true);

      const openSpy = vi.spyOn(fs.promises, 'open');
      try {
        const reloaded = testSessions(newDots('long2'), null, cacheFile);
        const reloadedRow = await reloaded.get(longId, CWD);
        expect(reloadedRow?.title).toBe('中间自定义标题');
        expect(openSpy).not.toHaveBeenCalled();
      } finally {
        openSpy.mockRestore();
      }
    } finally {
      for (const f of [longFile, longTalkFile, normalFile, emptyBigFile]) {
        if (fs.existsSync(f)) fs.unlinkSync(f);
      }
    }
  });
});
