import { setTestRunning } from './session/sessionFixture.js';
// 侧栏相关：置顶（含自动置顶到期）、软删除 / 恢复 / 永久删除（路径校验）、工作空间排序与移除、HTTP 接口。
// 全部用临时目录（CLAUDE_CONFIG_DIR / COSYEE_HOME 指向 os.tmpdir() 下的 mkdtemp），不碰真实的 ~/.claude。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { stubFixtureHome } from '../test-setup/fixture-home.js';
import { TestStores } from '../test-setup/state-stores.js';
import { scheduler } from './scheduler/index.js';
import { encodeCwd, isSessionUuid } from './engine/shared/pathIds.js';
import { AUTO_PIN_IDLE_MS, Pins } from './pins.js';
import { revealCommand, revealFolder } from './reveal.js';
import { type RunningServer, startServer } from './server.js';
import { testSessions } from './session/sessionFixture.js';
import { DotState } from './state.js';
import { Trash } from './trash.js';
import { StateStore, Workspaces } from './workspaces.js';

const FIX = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../shared/fixtures');
const A = '356bef19-b6ff-4428-a37c-12134e4e2bfd';
const B = '11111111-2222-4333-8444-555555555555';
let CWD: string;
let CWD2: string;

let tmp: string;
const stores = new TestStores();

beforeAll(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-sidebar-'));
  stubFixtureHome(tmp);
  CWD = path.join(tmp, 'fake-ws');
  CWD2 = path.join(tmp, 'other-ws');
});

afterEach(() => stores.close());
afterAll(() => {
  vi.unstubAllEnvs();
  fs.rmSync(tmp, { recursive: true, force: true });
});

function stateFile(): string {
  return path.join(fs.mkdtempSync(path.join(tmp, 'state-')), 'state.json');
}
function newStore(file = stateFile()): StateStore {
  const store = stores.track(new StateStore(file));
  void store.accountDb; // 加载失败也会返回空状态，不能当成新建成功。
  return store;
}

/** 在临时 projects 下放一个会话：<uuid>.jsonl + <uuid>/subagents/x.jsonl */
function putSession(id: string, cwd: string): { dir: string; file: string; side: string } {
  const dir = path.join(tmp, 'claude', 'projects', encodeCwd(cwd));
  const side = path.join(dir, id);
  fs.mkdirSync(path.join(side, 'subagents'), { recursive: true });
  const file = path.join(dir, `${id}.jsonl`);
  fs.copyFileSync(path.join(FIX, 'transcript-sample.jsonl'), file);
  fs.writeFileSync(path.join(side, 'subagents', 'x.jsonl'), '{}\n');
  return { dir, file, side };
}

describe('Pins：手动 / 自动置顶', () => {
  let now = 1_000_000;
  const clock = () => now;
  let store: StateStore;
  let pins: Pins;
  let expired: number;

  beforeEach(() => {
    vi.useFakeTimers();
    scheduler.startForTest();
    now = 1_000_000;
    store = newStore();
    expired = 0;
    pins = new Pins(store, { now: clock, onExpire: () => expired++ });
  });
  afterEach(async () => {
    pins.dispose();
    await scheduler.shutdown();
    vi.useRealTimers();
  });

  it('手动置顶一直保留，取消后消失', () => {
    pins.pin('a', CWD);
    now += 10 * AUTO_PIN_IDLE_MS;
    expect(pins.kind('a')).toBe('manual');
    expect(store.state.pinned.a).toEqual({ cwd: CWD, pinnedAt: 1_000_000 });
    pins.unpin('a');
    expect(pins.kind('a')).toBeNull();
    expect(store.state.pinned.a).toBeUndefined();
  });

  it('手动置顶按置顶时间正序，排在自动置顶之前', () => {
    pins.onStatus('auto1', CWD, true);
    now += 1000;
    pins.pin('m1', CWD);
    now += 1000;
    pins.pin('m2', CWD2);
    expect(pins.list().map((e) => [e.id, e.kind])).toEqual([
      ['m1', 'manual'],
      ['m2', 'manual'],
      ['auto1', 'auto'],
    ]);
  });

  it('自动置顶按进入先后排列；查看 / 状态变化不改变顺序，后进来的排在后面', () => {
    pins.autoPin('a1', CWD);
    now += 1000;
    pins.onStatus('a2', CWD, true);
    now += 1000;
    pins.touch('a1');
    pins.onStatus('a2', CWD, false);
    pins.onStatus('a1', CWD, true);
    pins.autoPin('a1', CWD);
    now += 1000;
    pins.autoPin('a3', CWD);
    expect(pins.list().map((e) => e.id)).toEqual(['a1', 'a2', 'a3']);
  });

  it('旧数据没有 since 时按 at 排，之后查看不再挪动', () => {
    store.state.autoPinned.old1 = { cwd: CWD, at: now - 2000 };
    store.state.autoPinned.old2 = { cwd: CWD, at: now - 1000 };
    pins.touch('old1');
    expect(pins.list().map((e) => e.id)).toEqual(['old1', 'old2']);
  });

  it('开始执行就自动置顶；执行期间永不过期', () => {
    expect(pins.onStatus('a', CWD, true)).toBe(true);
    expect(pins.kind('a')).toBe('auto');
    now += 5 * AUTO_PIN_IDLE_MS;
    vi.advanceTimersByTime(5 * AUTO_PIN_IDLE_MS);
    expect(pins.kind('a')).toBe('auto');
    expect(expired).toBe(0);
  });

  it('停止后从停止时刻起空闲满 15 分钟自动失效，并回调 onExpire（不需要刷新）', () => {
    pins.onStatus('a', CWD, true);
    now += 2 * AUTO_PIN_IDLE_MS; // 跑了很久
    pins.onStatus('a', CWD, false); // 此刻停止
    now += AUTO_PIN_IDLE_MS - 1000;
    vi.advanceTimersByTime(AUTO_PIN_IDLE_MS - 1000);
    expect(pins.kind('a')).toBe('auto');
    expect(expired).toBe(0);
    now += 2000;
    vi.advanceTimersByTime(2000);
    expect(pins.kind('a')).toBeNull();
    expect(expired).toBe(1);
    expect(store.state.autoPinned.a).toBeUndefined();
  });

  it('touch（回合结束）顺延到期时间', () => {
    pins.onStatus('a', CWD, true);
    pins.onStatus('a', CWD, false);
    now += AUTO_PIN_IDLE_MS - 1000;
    pins.touch('a');
    now += AUTO_PIN_IDLE_MS - 1000;
    expect(pins.kind('a')).toBe('auto');
    now += 2000;
    expect(pins.kind('a')).toBeNull();
  });

  it('取消自动置顶：即使还在执行也隐藏，下次开始执行再回来', () => {
    pins.onStatus('a', CWD, true);
    pins.unpin('a');
    expect(pins.kind('a')).toBeNull();
    expect(pins.list()).toEqual([]);
    pins.onStatus('a', CWD, false);
    expect(pins.onStatus('a', CWD, true)).toBe(true);
    expect(pins.kind('a')).toBe('auto');
  });

  it('手动置顶的会话开始执行不会产生自动置顶；手动置顶会盖掉自动置顶', () => {
    pins.pin('m', CWD);
    expect(pins.onStatus('m', CWD, true)).toBe(false);
    expect(store.state.autoPinned.m).toBeUndefined();
    pins.onStatus('x', CWD, true);
    pins.pin('x', CWD);
    expect(store.state.autoPinned.x).toBeUndefined();
    expect(pins.kind('x')).toBe('manual');
  });

  it('已删除的会话不能置顶，也不会被自动置顶', () => {
    store.state.deleted.d = { cwd: CWD, title: 't', deletedAt: 1 };
    expect(() => pins.pin('d', CWD)).toThrow(/已删除/);
    expect(pins.onStatus('d', CWD, true)).toBe(false);
    expect(pins.kind('d')).toBeNull();
  });

  it('启动后清掉已过期的自动置顶（服务重启后）；仍有状态点的不清', () => {
    store.state.autoPinned.old = { cwd: CWD, at: now - 2 * AUTO_PIN_IDLE_MS };
    store.state.autoPinned.unread = { cwd: CWD, at: now - 2 * AUTO_PIN_IDLE_MS };
    store.state.autoPinned.fresh = { cwd: CWD, at: now - 1000 };
    const p2 = new Pins(store, { now: clock, hasStatus: (id) => id === 'unread' });
    expect(p2.kind('old')).toBeNull();
    vi.advanceTimersByTime(100);
    expect(store.state.autoPinned.old).toBeUndefined();
    expect(p2.kind('unread')).toBe('auto');
    expect(p2.kind('fresh')).toBe('auto');
    p2.dispose();
  });

  it('有状态点（未读 / 需要处理）期间一直置顶；状态消失后才开始计 15 分钟', () => {
    pins.onStatus('a', CWD, true); // 执行中
    pins.onStatus('a', CWD, true); // 完成未看（蓝）：仍有状态
    now += 10 * AUTO_PIN_IDLE_MS;
    vi.advanceTimersByTime(10 * AUTO_PIN_IDLE_MS);
    expect(pins.kind('a')).toBe('auto');
    pins.onStatus('a', CWD, false); // 看过了
    now += AUTO_PIN_IDLE_MS - 1000;
    vi.advanceTimersByTime(AUTO_PIN_IDLE_MS - 1000);
    expect(pins.kind('a')).toBe('auto');
    now += 2000;
    vi.advanceTimersByTime(2000);
    expect(pins.kind('a')).toBeNull();
    expect(expired).toBe(1);
  });

  it('无状态的置顶会话被查看（touch）后顺延 15 分钟', () => {
    pins.onStatus('a', CWD, true);
    pins.onStatus('a', CWD, false);
    now += AUTO_PIN_IDLE_MS - 1000;
    vi.advanceTimersByTime(AUTO_PIN_IDLE_MS - 1000);
    pins.touch('a');
    now += AUTO_PIN_IDLE_MS - 1000;
    vi.advanceTimersByTime(AUTO_PIN_IDLE_MS - 1000);
    expect(pins.kind('a')).toBe('auto');
    expect(expired).toBe(0);
    now += 2000;
    vi.advanceTimersByTime(2000);
    expect(pins.kind('a')).toBeNull();
  });

  it('新会话（分支等）自动置顶，空闲 15 分钟后回到工作空间', () => {
    expect(pins.autoPin('n', CWD)).toBe(true);
    expect(pins.kind('n')).toBe('auto');
    now += AUTO_PIN_IDLE_MS + 1000;
    vi.advanceTimersByTime(AUTO_PIN_IDLE_MS + 1000);
    expect(pins.kind('n')).toBeNull();
  });

  it('有状态期间手动取消置顶保持隐藏，状态消失后再次出现状态才回来', () => {
    pins.onStatus('a', CWD, true);
    pins.unpin('a');
    pins.onStatus('a', CWD, true); // 运行中 → 未读，状态没断
    expect(pins.kind('a')).toBeNull();
    pins.onStatus('a', CWD, false);
    expect(pins.onStatus('a', CWD, true)).toBe(true);
    expect(pins.kind('a')).toBe('auto');
  });
});

describe('DotState：状态点优先级与变化回调', () => {
  it('需要处理（橙）> 执行中（绿）> 未读（蓝）；变化时回调 onChange', () => {
    const dots = new DotState(newStore());
    const seen: Array<[string | null, string | null]> = [];
    dots.onChange = (_id, before, after) => seen.push([before, after]);
    setTestRunning(dots, 'a', true);
    expect(dots.dot('a')).toBe('running');
    dots.setAttention('a', true);
    expect(dots.dot('a')).toBe('attention');
    dots.setAttention('a', false);
    dots.turnFinished('a', false);
    setTestRunning(dots, 'a', false);
    expect(dots.dot('a')).toBe('unread');
    // 查看不会清橙点
    dots.setAttention('a', true);
    dots.viewed('a');
    expect(dots.dot('a')).toBe('attention');
    dots.setAttention('a', false);
    expect(dots.dot('a')).toBeNull();
    expect(seen).toEqual([
      [null, 'running'],
      ['running', 'attention'],
      ['attention', 'running'],
      ['running', 'unread'],
      ['unread', 'attention'],
      ['attention', null],
    ]);
  });

  it('waiting 优先级：attention > waiting(仅 isRunning) > running > unread；setRunning(false) 自动清 waiting', () => {
    const dots = new DotState(newStore());
    const seen: Array<[string | null, string | null]> = [];
    dots.onChange = (_id, before, after) => seen.push([before, after]);

    // 未在运行时设 waiting 不显示 waiting
    expect(dots.setWaiting('a', true)).toBe(false);
    expect(dots.dot('a')).toBeNull();
    dots.markUnread('a');
    expect(dots.dot('a')).toBe('unread');
    dots.setWaiting('a', false);
    dots.viewed('a');

    // running → waiting → attention → waiting → running
    expect(setTestRunning(dots, 'a', true)).toBe(true);
    expect(dots.dot('a')).toBe('running');
    expect(dots.setWaiting('a', true)).toBe(true);
    expect(dots.dot('a')).toBe('waiting');
    expect(dots.setAttention('a', true)).toBe(true);
    expect(dots.dot('a')).toBe('attention');
    expect(dots.setAttention('a', false)).toBe(true);
    expect(dots.dot('a')).toBe('waiting');

    // setRunning(false) 顺带清 waiting；下次再 setRunning(true) 是 running 而非残留 waiting
    expect(setTestRunning(dots, 'a', false)).toBe(true);
    expect(dots.dot('a')).toBeNull();
    expect(setTestRunning(dots, 'a', true)).toBe(true);
    expect(dots.dot('a')).toBe('running');

    expect(seen).toEqual([
      [null, 'unread'],
      ['unread', null],
      [null, 'running'],
      ['running', 'waiting'],
      ['waiting', 'attention'],
      ['attention', 'waiting'],
      ['waiting', null],
      [null, 'running'],
    ]);
  });
});

describe('state.json 读取容错', () => {
  it('缺字段 / 垃圾值都不会炸，已删除的不会同时置顶', async () => {
    const f = stateFile();
    fs.writeFileSync(
      f,
      JSON.stringify({
        workspaces: [],
        pinned: { a: { cwd: CWD, pinnedAt: 'x' }, b: 5, c: { pinnedAt: 1 } },
        autoPinned: [1, 2],
        deleted: { a: { cwd: CWD, title: 9, deletedAt: 3 } },
      }),
    );
    const s = newStore(f).state;
    expect(s.pinned).toEqual({});
    expect(s.autoPinned).toEqual({});
    expect(s.deleted).toEqual({ a: { cwd: CWD, title: '', deletedAt: 3 } });
    expect(newStore().state.deleted).toEqual({});
  });

  it('pinned / autoPinned / deleted 落盘后能读回', async () => {
    const f = stateFile();
    const st = newStore(f);
    st.state.pinned.a = { cwd: CWD, pinnedAt: 7 };
    st.state.autoPinned.b = { cwd: CWD, at: 8 };
    st.state.deleted.c = { cwd: CWD2, title: 'T', deletedAt: 9 };
    st.save();
    await stores.close();
    const back = newStore(f).state;
    expect(back.pinned.a).toEqual({ cwd: CWD, pinnedAt: 7 });
    expect(back.autoPinned.b).toEqual({ cwd: CWD, at: 8 });
    expect(back.deleted.c).toEqual({ cwd: CWD2, title: 'T', deletedAt: 9 });
  });
});

describe('Trash：软删除 / 恢复', () => {
  it('软删除不碰记录文件，清掉置顶，列表里排除，恢复后回来', async () => {
    const { file, side } = putSession(A, CWD);
    const store = newStore();
    const dots = new DotState(store);
    const pins = new Pins(store);
    const trash = new Trash(store, dots, pins, () => 5000);
    const sessions = testSessions(dots, { isDeleted: (id) => trash.isDeleted(id), pinKind: (id) => pins.kind(id) });

    pins.pin(A, CWD);
    expect((await sessions.list(CWD)).map((s) => [s.id, s.pinned])).toEqual([[A, 'manual']]);

    trash.softDelete(A, CWD, '标题快照');
    expect(fs.existsSync(file)).toBe(true);
    expect(fs.existsSync(side)).toBe(true);
    expect(await sessions.list(CWD)).toEqual([]);
    expect(await sessions.get(A, CWD)).toBeNull();
    expect(store.state.pinned[A]).toBeUndefined();
    expect(trash.list()).toEqual([{ id: A, cwd: CWD, title: '标题快照', deletedAt: 5000 }]);
    expect(store.state.deleted[A]).toEqual({ cwd: CWD, title: '标题快照', deletedAt: 5000 });

    expect(trash.restore(A)).toBe(CWD);
    expect(trash.list()).toEqual([]);
    const rows = await sessions.list(CWD);
    expect(rows.map((s) => [s.id, s.pinned])).toEqual([[A, null]]); // 恢复不会自动重新置顶
    pins.dispose();
  });

  it('执行中的会话不能删除；恢复不存在的 id 404', () => {
    const store = newStore();
    const dots = new DotState(store);
    const pins = new Pins(store);
    const trash = new Trash(store, dots, pins);
    setTestRunning(dots, A, true);
    expect(() => trash.softDelete(A, CWD, 't')).toThrow(/正在执行/);
    expect(store.state.deleted[A]).toBeUndefined();
    expect(() => trash.restore(B)).toThrow(/不在已删除列表/);
    pins.dispose();
  });

  it('批量：softDeleteMany 跳过执行中的并清掉置顶；restoreMany 忽略不在列表里的 id', () => {
    const store = newStore();
    const dots = new DotState(store);
    const pins = new Pins(store);
    const trash = new Trash(store, dots, pins, () => 7000);
    pins.pin(A, CWD);
    setTestRunning(dots, B, true);
    const r = trash.softDeleteMany([{ id: A, cwd: CWD, title: 'a' }, { id: B, cwd: CWD, title: 'b' }]);
    expect(r).toEqual({ deleted: [A], skipped: [B] });
    expect(store.state.deleted[A]).toEqual({ cwd: CWD, title: 'a', deletedAt: 7000 });
    expect(store.state.deleted[B]).toBeUndefined();
    expect(store.state.pinned[A]).toBeUndefined();
    expect(trash.restoreMany([A, B])).toEqual([A]);
    expect(trash.list()).toEqual([]);
    pins.dispose();
  });
});

describe('Trash：永久删除的路径校验', () => {
  function setup() {
    const store = newStore();
    const dots = new DotState(store);
    const pins = new Pins(store);
    const trash = new Trash(store, dots, pins);
    const sessions = testSessions(dots);
    const locate = (id: string, cwd: string) => sessions.locate(id, cwd);
    return { store, dots, pins, trash, locate };
  }

  it('isSessionUuid 只认标准 UUID', () => {
    expect(isSessionUuid(A)).toBe(true);
    expect(isSessionUuid('../' + A)).toBe(false);
    expect(isSessionUuid(A + '/x')).toBe(false);
    expect(isSessionUuid('toolu_01Lv5LVynpaCKUoaWAvGFGoP')).toBe(false);
    expect(isSessionUuid('')).toBe(false);
    expect(isSessionUuid(undefined)).toBe(false);
  });

  it('只允许已在 deleted 里的 id：未删除的会话文件原样保留', async () => {
    const { file } = putSession(A, CWD);
    const { trash, locate } = setup();
    await expect(trash.purge(A, locate)).rejects.toMatchObject({ status: 404 });
    expect(fs.existsSync(file)).toBe(true);
  });

  it('id 不是 UUID 直接 400，即使它在 deleted 里', async () => {
    const { store, trash, locate } = setup();
    store.state.deleted['..'] = { cwd: CWD, title: 't', deletedAt: 1 };
    store.state.deleted['a/b'] = { cwd: CWD, title: 't', deletedAt: 1 };
    await expect(trash.purge('..', locate)).rejects.toMatchObject({ status: 400 });
    await expect(trash.purge('a/b', locate)).rejects.toMatchObject({ status: 400 });
  });

  it('删除 <id>.jsonl 与同名目录，不动同目录其它会话；并清掉 deleted / unread / pinned', async () => {
    const a = putSession(A, CWD);
    const b = putSession(B, CWD);
    const other = putSession(A.replace('3', '4'), CWD2); // 别的工作空间的会话
    const { store, trash, pins, locate } = setup();
    store.state.deleted[A] = { cwd: CWD, title: 't', deletedAt: 1 };
    store.state.unread[A] = true;
    store.state.pinned[A] = { cwd: CWD, pinnedAt: 1 }; // 异常数据：已删除却还有置顶，也要清掉

    await trash.purge(A, locate);
    expect(fs.existsSync(a.file)).toBe(false);
    expect(fs.existsSync(a.side)).toBe(false);
    expect(fs.existsSync(b.file)).toBe(true);
    expect(fs.existsSync(b.side)).toBe(true);
    expect(fs.existsSync(other.file)).toBe(true);
    expect(fs.existsSync(a.dir)).toBe(true); // 项目目录本身保留
    expect(store.state.deleted[A]).toBeUndefined();
    expect(store.state.unread[A]).toBeUndefined();
    expect(store.state.pinned[A]).toBeUndefined();
    pins.dispose();
  });

  it('执行中拒绝；文件已不在时只清记录', async () => {
    const a = putSession(A, CWD);
    const { store, dots, trash, pins, locate } = setup();
    store.state.deleted[A] = { cwd: CWD, title: 't', deletedAt: 1 };
    setTestRunning(dots, A, true);
    await expect(trash.purge(A, locate)).rejects.toMatchObject({ status: 409 });
    expect(fs.existsSync(a.file)).toBe(true);
    setTestRunning(dots, A, false);
    fs.rmSync(a.file);
    fs.rmSync(a.side, { recursive: true });
    await trash.purge(A, locate);
    expect(store.state.deleted[A]).toBeUndefined();
    pins.dispose();
  });

  it('定位结果不在 projects 的直接子目录下时拒绝，文件原样保留', async () => {
    const outside = path.join(tmp, 'outside');
    fs.mkdirSync(path.join(outside, A), { recursive: true });
    const victim = path.join(outside, `${A}.jsonl`);
    fs.writeFileSync(victim, 'x');
    const nested = path.join(tmp, 'claude', 'projects', 'p', 'nested');
    fs.mkdirSync(nested, { recursive: true });
    const nestedFile = path.join(nested, `${A}.jsonl`);
    fs.writeFileSync(nestedFile, 'x');
    const { store, trash, pins } = setup();
    store.state.deleted[A] = { cwd: CWD, title: 't', deletedAt: 1 };

    await expect(trash.purge(A, async () => ({ file: victim, dir: outside }))).rejects.toMatchObject({ status: 400 });
    await expect(trash.purge(A, async () => ({ file: nestedFile, dir: nested }))).rejects.toMatchObject({ status: 400 });
    // 用 .. 绕出 projects
    const sneaky = path.join(tmp, 'claude', 'projects', '..', 'outside');
    await expect(trash.purge(A, async () => ({ file: path.join(sneaky, `${A}.jsonl`), dir: sneaky }))).rejects.toMatchObject({ status: 400 });
    // 文件名与 id 不符
    const real = putSession(B, CWD);
    await expect(trash.purge(A, async () => ({ file: real.file, dir: real.dir }))).rejects.toMatchObject({ status: 400 });
    expect(fs.existsSync(victim)).toBe(true);
    expect(fs.existsSync(nestedFile)).toBe(true);
    expect(fs.existsSync(real.file)).toBe(true);
    expect(store.state.deleted[A]).toBeDefined();
    pins.dispose();
  });

  it('purgeMany：逐个校验，单个失败不影响其它', async () => {
    const a = putSession(A, CWD);
    const b = putSession(B, CWD);
    const { store, trash, pins, locate } = setup();
    store.state.deleted[A] = { cwd: CWD, title: 't', deletedAt: 1 };
    // B 不在已删除列表里 → 404，文件保留
    const r = await trash.purgeMany([B, A], locate);
    expect(r.purged).toEqual([A]);
    expect(r.failed.map((f) => f.id)).toEqual([B]);
    expect(fs.existsSync(a.file)).toBe(false);
    expect(fs.existsSync(b.file)).toBe(true);
    pins.dispose();
  });
});

describe('Workspaces：移到最前 / 从列表移除', () => {
  function make() {
    const file = stateFile();
    const store = newStore(file);
    const ws = new Workspaces(store);
    const dirs = ['w1', 'w2', 'w3'].map((n) => {
      const d = path.join(tmp, 'ws', n);
      fs.mkdirSync(d, { recursive: true });
      fs.writeFileSync(path.join(d, 'keep.txt'), 'x');
      return d;
    });
    for (const d of dirs) ws.add(d);
    return { file, ws, dirs };
  }

  it('moveToTop 持久化新顺序；不在列表里 404', async () => {
    const { file, ws, dirs } = make();
    ws.moveToTop(dirs[2]!);
    expect(ws.list().list.map((w) => w.name)).toEqual(['w3', 'w1', 'w2']);
    await stores.close();
    expect(new Workspaces(newStore(file)).list().list.map((w) => w.name)).toEqual(['w3', 'w1', 'w2']);
    expect(() => ws.moveToTop(path.join(tmp, 'ws', 'zzz'))).toThrow(/不在列表/);
  });

  it('remove 只改列表，不动磁盘；移除当前工作空间时切到下一个，没有下一个切到上一个，都没有则为 null', () => {
    const { ws, dirs } = make();
    ws.setCurrent(dirs[1]!);
    ws.remove(dirs[1]!);
    expect(ws.list().current).toBe(dirs[2]);
    expect(fs.existsSync(path.join(dirs[1]!, 'keep.txt'))).toBe(true);
    ws.remove(dirs[2]!);
    expect(ws.list().current).toBe(dirs[0]);
    ws.remove(dirs[0]!);
    expect(ws.list()).toEqual({ current: null, list: [] });
    expect(() => ws.remove(dirs[0]!)).toThrow(/不在列表/);
    for (const d of dirs) expect(fs.existsSync(path.join(d, 'keep.txt'))).toBe(true);
  });

  it('移除非当前工作空间不改 current', () => {
    const { ws, dirs } = make();
    ws.setCurrent(dirs[0]!);
    ws.remove(dirs[2]!);
    expect(ws.list().current).toBe(dirs[0]);
  });
});

describe('reveal：在文件管理器中打开', () => {
  it('各平台用参数数组，不经过 shell', () => {
    expect(revealCommand('C:\\a b', 'win32')).toEqual({ cmd: 'explorer.exe', args: ['C:\\a b'] });
    expect(revealCommand('/x', 'darwin')).toEqual({ cmd: 'open', args: ['/x'] });
    expect(revealCommand('/x', 'linux')).toEqual({ cmd: 'xdg-open', args: ['/x'] });
  });
  it('目录不存在时不 spawn', () => {
    const calls: string[][] = [];
    expect(revealFolder(path.join(tmp, 'nope'), (c, a) => calls.push([c, ...a]))).toBe(false);
    expect(calls).toEqual([]);
    expect(revealFolder(tmp, (c, a) => calls.push([c, ...a]))).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]![1]).toBe(tmp);
  });
});

describe('HTTP 接口', () => {
  let srv: RunningServer;
  let base: string;
  let wsDir: string;
  let revealed: string[][];
  const post = (p: string, body?: unknown) =>
    fetch(`${base}${p}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body ?? {}) });
  const get = async (p: string) => (await fetch(`${base}${p}`)).json() as Promise<any>; // eslint-disable-line @typescript-eslint/no-explicit-any

  beforeAll(async () => {
    revealed = [];
    wsDir = path.join(tmp, 'http-ws');
    fs.mkdirSync(wsDir, { recursive: true });
    putSession(A, wsDir);
    putSession(B, wsDir);
    srv = await startServer({
      port: 0,
      webDist: null,
      stateFile: stateFile(),
      spawner: (c, a) => revealed.push([c, ...a]),
    });
    base = `http://127.0.0.1:${srv.port}`;
    srv.workspaces.add(wsDir);
  });
  afterAll(async () => {
    await srv.stop();
  });

  it('置顶 → /api/pins → 取消置顶', async () => {
    expect((await post(`/api/sessions/${A}/pin`, { cwd: wsDir })).status).toBe(200);
    const pins = await get('/api/pins');
    expect(pins.map((s: { id: string; pinned: string }) => [s.id, s.pinned])).toEqual([[A, 'manual']]);
    const list = await get(`/api/sessions?cwd=${encodeURIComponent(wsDir)}`);
    expect(list.find((s: { id: string }) => s.id === A).pinned).toBe('manual');
    expect(list.find((s: { id: string }) => s.id === B).pinned).toBeNull();
    expect((await post(`/api/sessions/${A}/unpin`, { cwd: wsDir })).status).toBe(200);
    expect(await get('/api/pins')).toEqual([]);
  });

  it('执行中的新会话（记录文件还没写出来）在 /api/pins 里有占位行，停止后不再返回', async () => {
    const C = '22222222-3333-4444-8555-666666666666';
    srv.pins.onStatus(C, wsDir, true);
    const pins = await get('/api/pins');
    expect(pins).toHaveLength(1);
    expect(pins[0]).toMatchObject({ id: C, cwd: wsDir, title: '', pinned: 'auto' });
    srv.pins.onStatus(C, wsDir, false);
    expect(await get('/api/pins')).toEqual([]);
    srv.pins.clear(C);
  });

  it('置顶不存在的会话 404', async () => {
    expect((await post(`/api/sessions/${'0'.repeat(8)}-0000-4000-8000-000000000000/pin`, { cwd: wsDir })).status).toBe(404);
  });

  it('软删除 → /api/deleted → 恢复；记录文件不动', async () => {
    const file = path.join(tmp, 'claude', 'projects', encodeCwd(wsDir), `${B}.jsonl`);
    expect((await post(`/api/sessions/${B}/delete`, { cwd: wsDir })).status).toBe(200);
    expect(fs.existsSync(file)).toBe(true);
    const del = await get('/api/deleted');
    expect(del).toHaveLength(1);
    expect(del[0]).toMatchObject({ id: B, cwd: wsDir });
    expect(typeof del[0].title).toBe('string');
    const list = await get(`/api/sessions?cwd=${encodeURIComponent(wsDir)}`);
    expect(list.map((s: { id: string }) => s.id)).toEqual([A]);
    expect((await post(`/api/sessions/${B}/restore`)).status).toBe(200);
    expect(await get('/api/deleted')).toEqual([]);
    expect((await post(`/api/sessions/${B}/restore`)).status).toBe(404);
  });

  it('永久删除只对已删除的会话生效', async () => {
    const dir = path.join(tmp, 'claude', 'projects', encodeCwd(wsDir));
    expect((await post(`/api/sessions/${B}/purge`)).status).toBe(404);
    expect(fs.existsSync(path.join(dir, `${B}.jsonl`))).toBe(true);
    await post(`/api/sessions/${B}/delete`, { cwd: wsDir });
    expect((await post(`/api/sessions/${B}/purge`)).status).toBe(200);
    expect(fs.existsSync(path.join(dir, `${B}.jsonl`))).toBe(false);
    expect(fs.existsSync(path.join(dir, B))).toBe(false);
    expect(fs.existsSync(path.join(dir, `${A}.jsonl`))).toBe(true);
    expect(await get('/api/deleted')).toEqual([]);
    expect((await post('/api/sessions/not-a-uuid/purge')).status).toBe(400);
  });

  it('批量删除 → 批量恢复 → 批量永久删除', async () => {
    const C = '33333333-4444-4555-8666-777777777777';
    putSession(C, wsDir);
    const dir = path.join(tmp, 'claude', 'projects', encodeCwd(wsDir));
    // 不存在的 id 忽略；只删给出的那些
    const r = await (await post('/api/sessions/delete-many', { cwd: wsDir, ids: [A, C, 'nope'] })).json();
    expect(r).toMatchObject({ deleted: 2, skipped: 0 });
    expect(r.deletedIds.sort()).toEqual([A, C].sort());
    expect((await get(`/api/sessions?cwd=${encodeURIComponent(wsDir)}`)).map((s: { id: string }) => s.id)).not.toContain(A);
    expect((await get('/api/deleted')).map((d: { id: string }) => d.id).sort()).toEqual([A, C].sort());

    expect(await (await post('/api/deleted/restore', { ids: [A] })).json()).toEqual({ restored: 1 });
    expect((await get('/api/deleted')).map((d: { id: string }) => d.id)).toEqual([C]);

    // A 未删除 → 失败计数；C 被永久删除
    const p = await (await post('/api/deleted/purge', { ids: [A, C] })).json();
    expect(p).toMatchObject({ purgedIds: [C], purged: 1, failed: 1 });
    expect(fs.existsSync(path.join(dir, `${C}.jsonl`))).toBe(false);
    expect(fs.existsSync(path.join(dir, `${A}.jsonl`))).toBe(true);
    expect(await get('/api/deleted')).toEqual([]);

    expect((await post('/api/deleted/purge', { ids: [] })).status).toBe(400);
    expect((await post('/api/deleted/restore', { ids: ['../x'] })).status).toBe(400);
    expect((await post('/api/sessions/delete-many', { ids: [A] })).status).toBe(400);
  });

  it('批量删除能删自我优化阶段会话（隐藏会话不在 list 里）', async () => {
    const S = '44444444-5555-4666-8777-888888888888';
    putSession(S, wsDir);
    srv.store.setSkillOptSession(S, { target: 'skill:cosyee:hello', stage: 'struct' });
    expect((await get(`/api/sessions?cwd=${encodeURIComponent(wsDir)}`)).map((s: { id: string }) => s.id)).not.toContain(S);
    expect(await (await post('/api/sessions/delete-preview', { cwd: wsDir, ids: [S] })).json()).toEqual({ related: 0 });
    const r = await (await post('/api/sessions/delete-many', { cwd: wsDir, ids: [S] })).json();
    expect(r).toMatchObject({ deleted: 1, skipped: 0, deletedIds: [S] });
    expect((await get('/api/deleted')).map((d: { id: string }) => d.id)).toContain(S);
    await post('/api/deleted/purge', { ids: [S] });
  });

  it('打开文件夹：只接受工作空间列表里的路径', async () => {
    expect((await post('/api/workspaces/reveal', { path: tmp })).status).toBe(404);
    expect(revealed).toEqual([]);
    expect((await post('/api/workspaces/reveal', { path: wsDir })).status).toBe(200);
    expect(revealed).toHaveLength(1);
    expect(revealed[0]![1]).toBe(wsDir);
    expect((await post('/api/workspaces/reveal', {})).status).toBe(400);
  });

  it('分支：新会话落到同一目录并记进 state，源记录一字不改', async () => {
    const dir = path.join(tmp, 'claude', 'projects', encodeCwd(wsDir));
    const srcFile = path.join(dir, `${A}.jsonl`);
    const before = fs.readFileSync(srcFile);
    const target = 'a1111111-0000-4000-8000-000000000004'; // 固定记录里的第 2 条用户消息

    const r = await post(`/api/sessions/${A}/fork`, { cwd: wsDir, targetId: target });
    expect(r.status).toBe(200);
    const { sessionId } = (await r.json()) as { sessionId: string };
    expect(isSessionUuid(sessionId)).toBe(true);

    // 新记录只保留分支点之前的对话行（+ 追加的标题两行），源记录逐字节不变
    expect(fs.readFileSync(srcFile)).toEqual(before);
    const lines = fs.readFileSync(path.join(dir, `${sessionId}.jsonl`), 'utf8').trim().split('\n');
    expect(lines.some((l) => l.includes(target))).toBe(false);
    expect(lines.every((l) => !l.includes(`"sessionId":"${A}"`))).toBe(true);

    // state 里登记了来源，侧栏能看到带「分支 ·」前缀的新会话
    expect(srv.store.state.forks[sessionId]).toMatchObject({ cwd: wsDir, src: A });
    expect(typeof srv.store.state.forks[sessionId]!.at).toBe('number');
    const list = await get(`/api/sessions?cwd=${encodeURIComponent(wsDir)}`);
    expect(list.find((s: { id: string }) => s.id === sessionId).title).toBe('分支 · 示例标题');

    // 参数 / 目标校验
    expect((await post(`/api/sessions/${A}/fork`, { cwd: wsDir, targetId: 123 })).status).toBe(400); // 不传 targetId 是分叉整个会话
    expect((await post(`/api/sessions/${A}/fork`, { cwd: wsDir, targetId: 'nope' })).status).toBe(400);
    expect((await post(`/api/sessions/${A}/fork`, { cwd: wsDir, targetId: '85e776ee-fc2e-4522-aecd-38504e5fa9f3' })).status).toBe(400);
    expect((await post(`/api/sessions/${A}/fork`, { cwd: wsDir, targetId: '0'.repeat(8) + '-0000-4000-8000-000000000000' })).status).toBe(404);
    expect((await post(`/api/sessions/${'9'.repeat(8)}-0000-4000-8000-000000000000/fork`, { cwd: wsDir, targetId: target })).status).toBe(404);
    expect((await post(`/api/sessions/${encodeURIComponent('../x')}/fork`, { cwd: wsDir, targetId: target })).status).toBe(400);

    // 清掉，免得影响后面的用例
    fs.rmSync(path.join(dir, `${sessionId}.jsonl`));
    delete srv.store.state.forks[sessionId];
  });

  it('移到最前 / 移除', async () => {
    const extra = path.join(tmp, 'http-ws-2');
    fs.mkdirSync(extra, { recursive: true });
    srv.workspaces.add(extra);
    const top = await (await post('/api/workspaces/top', { path: extra })).json();
    expect(top.list[0].path).toBe(extra);
    const removed = await (await post('/api/workspaces/remove', { path: extra })).json();
    expect(removed.list.map((w: { path: string }) => w.path)).toEqual([wsDir]);
    expect(fs.existsSync(extra)).toBe(true);
    expect((await post('/api/workspaces/remove', { path: extra })).status).toBe(404);
  });

  it('跨工作空间级联软删除、恢复和永久删除，共享来源只操作一次', async () => {
    const a = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const b = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const c = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    const otherDir = path.join(tmp, 'origin-ws');
    fs.mkdirSync(otherDir, { recursive: true });
    const old = putSession(a, otherDir);
    const bFiles = putSession(b, wsDir);
    const cFiles = putSession(c, wsDir);
    const transcript = fs.readFileSync(old.file, 'utf8').trimEnd().split('\n').map((line) => {
      const row = JSON.parse(line);
      return JSON.stringify({ ...row, cwd: otherDir });
    });
    fs.writeFileSync(old.file, transcript.join('\n') + '\n');
    srv.store.state.sendOrigins[b] = { sessionId: a };
    srv.store.state.handoffOrigins[c] = { sessionId: a };

    const batch = (ids: string[], excludeOrigins?: string[]) =>
      post('/api/sessions/delete-many', { cwd: wsDir, ids, excludeOrigins });
    const dots = srv.manager['dots'];
    const notifications: string[] = [];
    const client = { send: (m: { t: string }) => notifications.push(m.t) };
    srv.manager.addClient(client);
    try {
      dots.setAttention(a, true);
      srv.manager.changes.flush();
      notifications.length = 0;
      dots.setBackground(a, 1, 'delegate');
      expect(dots.dot(a)).toBe('attention');
      srv.manager.changes.flush();
      expect(notifications).toContain('sessions.changed');
      expect((await get(`/api/sessions?cwd=${encodeURIComponent(otherDir)}`))[0])
        .toMatchObject({ id: a, dot: 'attention', running: true });
      expect((await post(`/api/sessions/${c}/delete`, { cwd: wsDir })).status).toBe(409);
      expect(await (await batch([b, c])).json()).toEqual({ deleted: 1, skipped: 1, deletedIds: [b] });
      expect(await get('/api/deleted')).toMatchObject([{ id: b, origin: { sessionId: a, kind: 'send' } }]);
      expect((await post(`/api/sessions/${b}/restore`)).status).toBe(200);
      srv.manager.changes.flush();
      notifications.length = 0;
      dots.setBackground(a, 0, 'delegate');
      expect(dots.dot(a)).toBe('attention');
      srv.manager.changes.flush();
      expect(notifications).toContain('sessions.changed');
    } finally {
      srv.manager.removeClient(client);
    }

    expect(await (await post('/api/sessions/delete-preview', { cwd: wsDir, ids: [b, c] })).json()).toEqual({ related: 1 });
    expect(await (await post('/api/sessions/delete-preview', { cwd: wsDir, ids: [b], single: true })).json()).toEqual({ related: 1 });
    expect(await (await post('/api/sessions/delete-preview', { cwd: wsDir, ids: [c], excludeOrigins: [a] })).json())
      .toEqual({ related: 0 });
    expect(await get('/api/deleted')).toEqual([]);

    expect(await (await batch([c], [a])).json()).toEqual({ deleted: 1, skipped: 0, deletedIds: [c] });
    expect((await post(`/api/sessions/${c}/restore`)).status).toBe(200);
    expect(await (await post(`/api/sessions/${b}/delete`, { cwd: wsDir })).json())
      .toEqual({ ok: true, deletedIds: [b, a] });
    expect((await get(`/api/sessions?cwd=${encodeURIComponent(wsDir)}`)).find((row: { id: string }) => row.id === c))
      .toMatchObject({ origin: { sessionId: a, kind: 'handoff' } });
    expect(await (await batch([c])).json()).toEqual({ deleted: 1, skipped: 0, deletedIds: [c] });
    const deleted = await get('/api/deleted');
    expect(deleted).toHaveLength(3);
    expect(deleted).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: a, cwd: otherDir }),
      expect.objectContaining({ id: b, origin: { sessionId: a, kind: 'send' } }),
      expect.objectContaining({ id: c, origin: { sessionId: a, kind: 'handoff' } }),
    ]));
    expect(await (await post('/api/deleted/restore', { ids: [b, c] })).json()).toEqual({ restored: 3 });

    expect(await (await batch([b, c])).json()).toMatchObject({ deleted: 3, skipped: 0 });
    expect((await post(`/api/sessions/${b}/restore`)).status).toBe(200);
    expect(await get('/api/deleted')).toMatchObject([{ id: c }]);
    expect(await (await batch([b])).json()).toMatchObject({ deleted: 2, skipped: 0 });
    expect(await (await post('/api/deleted/purge', { ids: [b, c, a] })).json())
      .toEqual({ purgedIds: expect.arrayContaining([a, b, c]), purged: 3, failed: 0, error: null });
    for (const item of [old, bFiles, cFiles]) expect(fs.existsSync(item.file)).toBe(false);
    expect(srv.store.state.sendOrigins[b]).toBeUndefined();
    expect(srv.store.state.handoffOrigins[c]).toBeUndefined();
  });

  it('永久删除清掉 state.json 里该会话的全部键且不影响其他会话', async () => {
    const target = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
    const other = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
    putSession(target, wsDir);
    putSession(other, wsDir);

    const fill = (id: string) => {
      const st = srv.store.state;
      st.unread[id] = true;
      st.pinned[id] = { cwd: wsDir, pinnedAt: 100 };
      st.autoPinned[id] = { cwd: wsDir, at: 100, since: 100 };
      st.sessionConfigs[id] = { model: 'sonnet', effort: 'medium' };
      st.forks[id] = { cwd: wsDir, src: A, at: 100 };
      st.replies = st.replies ?? {};
      st.replies[id] = { m1: [{ msgId: 'm0', exact: 'hi' }] };
      st.sessionProfiles[id] = 'prof-1';
      st.accounts.sessions[id] = 'acc-1';
      st.stops[id] = { kind: 'fatal', reason: 'boom', attempts: 0, state: 'stopped', at: 100 };
      st.inflight[id] = { cwd: wsDir, at: 100 };
      st.plans[id] = [{
        promptId: 'p1',
        toolUseId: 'tu-1',
        status: 'approved',
        at: 100,
      }];
      st.planOrigins[id] = { sessionId: A, toolUseId: 'tu-1' };
      st.handoffOrigins[id] = { sessionId: A };
      st.sendOrigins[id] = { sessionId: A };
      st.sessionPeers = st.sessionPeers ?? {};
      st.sessionPeers[id] = { machine: 'm1', sessionId: A, title: 't' };
      st.sessionCreatedBy = st.sessionCreatedBy ?? {};
      st.sessionCreatedBy[id] = 'peer-1';
    };
    fill(target);
    fill(other);
    srv.store.save();

    expect((await post(`/api/sessions/${target}/delete`, { cwd: wsDir })).status).toBe(200);
    // skillOptSessions 会隐藏会话，软删除后补上以验证永久删除一并清理
    srv.store.state.skillOptSessions = srv.store.state.skillOptSessions ?? {};
    srv.store.state.skillOptSessions[target] = { target: 'skill-1', stage: 'improve' };
    srv.store.state.skillOptSessions[other] = { target: 'skill-1', stage: 'improve' };

    expect((await post(`/api/sessions/${target}/purge`)).status).toBe(200);

    const st = srv.store.state;
    const maps = [
      st.unread,
      st.pinned,
      st.autoPinned,
      st.deleted,
      st.sessionConfigs,
      st.forks,
      st.replies!,
      st.sessionProfiles,
      st.accounts.sessions,
      st.stops,
      st.inflight,
      st.plans,
      st.planOrigins,
      st.handoffOrigins,
      st.sendOrigins,
      st.sessionPeers!,
      st.sessionCreatedBy!,
      st.skillOptSessions!,
    ] as Record<string, unknown>[];

    for (const m of maps) expect(m[target]).toBeUndefined();
    for (const m of maps) {
      if (m === st.deleted) continue;
      expect(m[other]).toBeDefined();
    }

    // 清理 other，避免污染后续共享 srv 的用例
    srv.manager.forgetSession(other, { notify: false });
  });

  it('幽灵会话：delete-preview 不报错，单删和 delete-many 清理状态并正常返回，草稿和无记录不误判', async () => {
    const ghost1 = '12121212-1212-4121-8121-121212121212';
    const ghost2 = '23232323-2323-4232-8232-232323232323';
    const realId = '34343434-3434-4343-8343-343434343434';
    const unknownId = '45454545-4545-4454-8454-454545454545';
    const draftId = '56565656-5656-4565-8565-565656565656';

    putSession(realId, wsDir);
    const seedGhost = (id: string) => {
      const stop = { kind: 'fatal' as const, reason: 'No conversation found', attempts: 0, state: 'stopped' as const, at: 100 };
      srv.store.state.autoPinned[id] = { cwd: wsDir, at: 100, since: 100 };
      srv.store.state.stops[id] = stop;
      srv.store.state.sessionConfigs[id] = { model: 'sonnet', effort: 'medium' };
      srv.store.state.accounts.sessions[id] = 'acc-1';
      srv.manager['dots'].setStop(id, stop);
    };
    seedGhost(ghost1);
    seedGhost(ghost2);

    // 侧栏置顶接口返回幽灵会话占位行
    const pinsBefore = await get('/api/pins');
    expect(pinsBefore.map((p: { id: string }) => p.id)).toContain(ghost1);

    // delete-preview 对幽灵 id 不报错
    expect(await (await post('/api/sessions/delete-preview', { cwd: wsDir, ids: [ghost1], single: true })).json())
      .toEqual({ related: 0 });
    expect(await (await post('/api/sessions/delete-preview', { cwd: wsDir, ids: [ghost1, ghost2] })).json())
      .toEqual({ related: 0 });

    // 单删幽灵会话：不报 404，返回正常删除形状，状态全清且不进回收站
    const del1 = await post(`/api/sessions/${ghost1}/delete`, { cwd: wsDir });
    expect(del1.status).toBe(200);
    expect(await del1.json()).toEqual({ ok: true, deletedIds: [ghost1] });
    expect(srv.store.state.autoPinned[ghost1]).toBeUndefined();
    expect(srv.store.state.stops[ghost1]).toBeUndefined();
    expect(srv.store.state.sessionConfigs[ghost1]).toBeUndefined();
    expect(srv.store.state.accounts.sessions[ghost1]).toBeUndefined();
    expect(srv.manager['dots'].dot(ghost1)).toBeNull();
    expect((await get('/api/pins')).map((p: { id: string }) => p.id)).not.toContain(ghost1);
    expect(await get('/api/deleted')).toEqual([]);

    // 批量 delete-many：真实会话进回收站、幽灵会话直接清理并计入 deleted/deletedIds、纯不存在的 id 忽略
    const delMany = await post('/api/sessions/delete-many', { cwd: wsDir, ids: [realId, ghost2, 'nope'] });
    expect(delMany.status).toBe(200);
    const delManyBody = await delMany.json();
    expect(delManyBody.deleted).toBe(2);
    expect(delManyBody.skipped).toBe(0);
    expect(delManyBody.deletedIds).toHaveLength(2);
    expect(delManyBody.deletedIds).toEqual(expect.arrayContaining([realId, ghost2]));
    expect(srv.store.state.autoPinned[ghost2]).toBeUndefined();
    expect(srv.store.state.stops[ghost2]).toBeUndefined();
    expect((await get('/api/deleted')).map((d: { id: string }) => d.id)).toEqual([realId]);

    // 纯粹不存在且无状态记录的 id 仍返回 404
    expect((await post(`/api/sessions/${unknownId}/delete`, { cwd: wsDir })).status).toBe(404);

    // 草稿会话（尚无 jsonl）不当作幽灵
    (srv.manager as unknown as { drafts: Set<string> }).drafts.add(draftId);
    srv.store.state.sessionConfigs[draftId] = { model: 'sonnet', effort: 'medium' };
    expect((await post(`/api/sessions/${draftId}/delete`, { cwd: wsDir })).status).toBe(404);
    expect(srv.store.state.sessionConfigs[draftId]).toBeDefined();
    (srv.manager as unknown as { drafts: Set<string> }).drafts.delete(draftId);
  });

  it('超长消息会话（两条 164KB user 夹 custom-title）：列表正常显示并可软删除，空记录仍按规则返回 404', async () => {
    const longId = '67676767-6767-4676-8676-676767676767';
    const normalId = '78787878-7878-4787-8787-787878787878';
    const emptyBigId = '89898989-8989-4898-8898-898989898989';
    const dir = path.join(tmp, 'claude', 'projects', encodeCwd(wsDir));
    fs.mkdirSync(dir, { recursive: true });
    const pad164k = 'a'.repeat(164 * 1024);

    const longFile = path.join(dir, `${longId}.jsonl`);
    fs.writeFileSync(
      longFile,
      [
        JSON.stringify({ type: 'user', uuid: 'u1', cwd: wsDir, timestamp: '2026-01-01T00:00:00Z', message: { role: 'user', content: `首条超长 ${pad164k}` } }),
        JSON.stringify({ type: 'custom-title', customTitle: '超长会话可删除', sessionId: longId }),
        JSON.stringify({ type: 'user', uuid: 'u2', cwd: wsDir, timestamp: '2026-01-01T00:01:00Z', message: { role: 'user', content: `末条超长 ${pad164k}` } }),
      ].join('\n') + '\n',
    );
    putSession(normalId, wsDir);
    const emptyBigFile = path.join(dir, `${emptyBigId}.jsonl`);
    fs.writeFileSync(
      emptyBigFile,
      [
        JSON.stringify({ type: 'mode', mode: 'normal', pad: pad164k }),
        JSON.stringify({ type: 'mode', mode: 'plan', pad: pad164k }),
      ].join('\n') + '\n',
    );

    const listBefore = await get(`/api/sessions?cwd=${encodeURIComponent(wsDir)}`);
    expect(listBefore.find((s: { id: string }) => s.id === longId)).toMatchObject({ id: longId, title: '超长会话可删除' });
    expect(listBefore.find((s: { id: string }) => s.id === normalId)).toMatchObject({ id: normalId, title: '示例标题' });
    expect(listBefore.find((s: { id: string }) => s.id === emptyBigId)).toBeUndefined();

    // 软删除超长消息会话：成功返回 200 并进入回收站，源文件保留
    const delRes = await post(`/api/sessions/${longId}/delete`, { cwd: wsDir });
    expect(delRes.status).toBe(200);
    expect(await delRes.json()).toEqual({ ok: true, deletedIds: [longId] });
    expect(fs.existsSync(longFile)).toBe(true);
    const listAfter = await get(`/api/sessions?cwd=${encodeURIComponent(wsDir)}`);
    expect(listAfter.some((s: { id: string }) => s.id === longId)).toBe(false);
    const deleted = await get('/api/deleted');
    expect(deleted.find((d: { id: string }) => d.id === longId)).toMatchObject({ id: longId, title: '超长会话可删除' });

    // 空记录文件存在但无消息：仍遵循原有删除规则返回 404
    expect((await post(`/api/sessions/${emptyBigId}/delete`, { cwd: wsDir })).status).toBe(404);
  });

});
