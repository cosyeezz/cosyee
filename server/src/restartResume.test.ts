import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionConfig } from '@cosyee/shared';
import { Manager } from './claude/manager.js';
import { resumePromptText } from './session/coordinator/recovery.js';
const RESUME_STAGGER_MS = 1_000;
import { encodeCwd } from './engine/shared/pathIds.js';
import { SessionStore } from './session/store.js';
import { seedLegacyQueue } from './engine/testing/legacyQueue.js';
import { Pins } from './pins.js';
import { testSessionPorts, testSessions } from './session/sessionFixture.js';
import { DotState } from './state.js';
import { StopStore } from './stops.js';
import { StateStore } from './workspaces.js';
import { TestStores } from '../test-setup/state-stores.js';
import { fakeMainHost } from './engine/testing/fakeMain.js';

const stores = new TestStores();

const SID1 = '11111111-1111-4111-8111-111111111111';
const SID2 = '22222222-2222-4222-8222-222222222222';
const SID3 = '33333333-3333-4333-8333-333333333333';
const SID4 = '44444444-4444-4444-8444-444444444444';
const CFG: SessionConfig = { model: 'sonnet', effort: 'medium' };

describe('inflight.json 同步原子写与旧格式兼容', () => {
  let dir = '';

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-inflight-'));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await stores.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('同步原子写到 <state>/inflight.json，phase 不变时不重复写盘，支持 drained 与 toolUseId', () => {
    const store = stores.track(new StateStore(path.join(dir, 'state.json')));
    const dots = new DotState(store);
    const renameSpy = vi.spyOn(fs, 'renameSync');

    // 首次写入 generating
    dots.markInflight(SID1, dir, 'generating');
    expect(renameSpy).toHaveBeenCalledTimes(1);
    const raw1 = JSON.parse(fs.readFileSync(dots.inflightPath, 'utf8'));
    expect(raw1[SID1]).toMatchObject({ cwd: dir, phase: 'generating' });
    expect(raw1[SID1].toolUseId).toBeUndefined();
    // 原子写完成后不残留 .tmp 文件
    expect(fs.readdirSync(dir).filter((f) => f.endsWith('.tmp'))).toEqual([]);

    // 相同 phase 不重复写盘
    dots.markInflight(SID1, dir, 'generating');
    expect(renameSpy).toHaveBeenCalledTimes(1);

    // 切到 tool-running（带 toolUseId）→ 写盘一次
    dots.markInflight(SID1, dir, 'tool-running', 'tu_1');
    expect(renameSpy).toHaveBeenCalledTimes(2);
    expect(JSON.parse(fs.readFileSync(dots.inflightPath, 'utf8'))[SID1]).toMatchObject({
      cwd: dir,
      phase: 'tool-running',
      toolUseId: 'tu_1',
    });

    // 相同 tool-running + toolUseId 不重复写盘
    dots.markInflight(SID1, dir, 'tool-running', 'tu_1');
    expect(renameSpy).toHaveBeenCalledTimes(2);

    // 切到 tool-boundary → 清除 toolUseId 并写盘
    dots.markInflight(SID1, dir, 'tool-boundary');
    expect(renameSpy).toHaveBeenCalledTimes(3);
    const rawBoundary = JSON.parse(fs.readFileSync(dots.inflightPath, 'utf8'))[SID1];
    expect(rawBoundary.phase).toBe('tool-boundary');
    expect(rawBoundary.toolUseId).toBeUndefined();

    // 切到 drained → 正常落盘
    dots.markInflight(SID1, dir, 'drained');
    expect(renameSpy).toHaveBeenCalledTimes(4);
    expect(JSON.parse(fs.readFileSync(dots.inflightPath, 'utf8'))[SID1].phase).toBe('drained');

    // clearInflight 写盘一次；重复 clear 不再写盘
    dots.clearInflight(SID1);
    expect(renameSpy).toHaveBeenCalledTimes(5);
    dots.clearInflight(SID1);
    expect(renameSpy).toHaveBeenCalledTimes(5);
    expect(JSON.parse(fs.readFileSync(dots.inflightPath, 'utf8'))).toEqual({});
  });

  it('兼容旧格式：inflight.json 缺 phase 按 generating；state.json 旧 inflight 迁移一次后删除', async () => {
    const stateFile = path.join(dir, 'state.json');
    const inflightFile = path.join(dir, 'inflight.json');
    // state.json 里有旧格式 inflight（含已删除会话）
    fs.writeFileSync(
      stateFile,
      JSON.stringify({
        inflight: {
          [SID1]: { cwd: dir, at: 1111 },
          [SID3]: { cwd: dir, at: 3333 },
        },
        deleted: {
          [SID3]: { cwd: dir, title: 'deleted', deletedAt: 4444 },
        },
      }),
      'utf8',
    );
    // inflight.json 里有一条无 phase 的旧格式记录
    fs.writeFileSync(
      inflightFile,
      JSON.stringify({
        [SID2]: { cwd: dir, at: 2222 },
      }),
      'utf8',
    );

    const store = stores.track(new StateStore(stateFile));
    const dots = new DotState(store);
    await store.idle();

    expect(dots.getInflight(SID1)).toEqual({ cwd: dir, at: 1111, phase: 'generating' });
    expect(dots.getInflight(SID2)).toEqual({ cwd: dir, at: 2222, phase: 'generating' });
    expect(dots.getInflight(SID3)).toBeNull();

    // state.json 里的旧 inflight 已被清空落盘
    const persistedState = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    expect(persistedState.inflight).toEqual({});

    // inflight.json 已包含迁移后的完整记录
    const persistedInflight = JSON.parse(fs.readFileSync(inflightFile, 'utf8'));
    expect(persistedInflight[SID1]).toEqual({ cwd: dir, at: 1111, phase: 'generating' });
    expect(persistedInflight[SID2]).toEqual({ cwd: dir, at: 2222, phase: 'generating' });
  });

  it('takeInflight(predicate) 只移除命中条目，保留 waiting-user 原记录', () => {
    const store = stores.track(new StateStore(path.join(dir, 'state.json')));
    const dots = new DotState(store);
    dots.markInflight(SID1, dir, 'generating');
    dots.markInflight(SID2, dir, 'waiting-user');

    const taken = dots.takeInflight((r) => r.phase !== 'waiting-user');
    expect(taken.map((x) => x.id)).toEqual([SID1]);
    expect(dots.getInflight(SID1)).toBeNull();
    expect(dots.getInflight(SID2)?.phase).toBe('waiting-user');

    // 重载后 waiting-user 仍在磁盘上
    const dots2 = new DotState(stores.track(new StateStore(path.join(dir, 'state.json'))));
    expect(dots2.getInflight(SID2)?.phase).toBe('waiting-user');
  });
});

describe('Manager.recoverInterrupted 主会话自动续接', () => {
  let dir = '';

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-resume-'));
  });

  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    await stores.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('resumePromptText 对各 phase 返回预期文案，不含产品品牌名，且支持 extras 拼接', () => {
    for (const p of ['generating', 'tool-boundary', 'drained'] as const) {
      const t = resumePromptText(p);
      expect(t).toBe('服务已重启，从中断处继续。');
      expect(t.toLowerCase()).not.toContain('cosyee');
    }
    const tr = resumePromptText('tool-running');
    expect(tr).toBe('服务已重启，从中断处继续。上次的工具调用在执行中被中断，结果可能不完整，先核实再继续。');
    expect(tr.toLowerCase()).not.toContain('cosyee');

    const withExtras = resumePromptText('generating', ['  ', '待投递用户消息：继续修单测', '编译重启成功']);
    expect(withExtras).toBe('服务已重启，从中断处继续。\n\n待投递用户消息：继续修单测\n\n编译重启成功');
  });

  it('未知引擎在恢复前停止，保留绑定和队列，不取凭据', async () => {
    vi.useFakeTimers();
    const store = stores.track(new StateStore(path.join(dir, 'state.json')));
    const stops = new StopStore(store);
    const file = path.join(dir, 'session-engines.json');
    const binding = { engine: 'retired', accountId: 'old', nativeId: 'native' };
    fs.writeFileSync(file, JSON.stringify({ [SID1]: binding }));
    // 由上一个进程写入；当前 DotState 的 live 标记不能当作重启遗留。
    new DotState(store).markInflight(SID1, dir, 'generating');
    const dots = new DotState(store);
    seedLegacyQueue(dots.stateDir, SID1, [{ id: SID2, text: '继续', mode: 'next', state: 'pending', createdAt: Date.now() }]);
    const resolve = vi.fn();
    const engineAccount = vi.fn();
    const build = vi.spyOn(Manager.prototype as any, 'buildRunner');
    const sessionStore = new SessionStore({ state: store, enginesFile: file });
    store.state.sessionConfigs[SID1] = CFG;
    const m = new Manager({
      dual: fakeMainHost().dual,
      store, dots, stops, sessionStore, ...testSessionPorts(dots),
      accounts: { resolve } as never, engineAccount, retryPollMs: 0,
    });
    await m.coordinator.recovery.startRecovery();
    await vi.advanceTimersByTimeAsync(RESUME_STAGGER_MS);
    expect(stops.get(SID1)).toMatchObject({ state: 'stopped', reason: '会话引擎不可用：retired' });
    await m.coordinator.recovery.resumeSession(SID1, 'deliver-only', 'restart', { cwd: dir });
    expect(m['dual'].local.mailbox.queue(SID1).map(q => q.text)).toEqual(['继续']);
    expect(new SessionStore({ state: store, enginesFile: file }).binding(SID1)).toEqual(binding);
    expect(build).not.toHaveBeenCalled();
    expect(resolve).not.toHaveBeenCalled();
    expect(engineAccount).not.toHaveBeenCalled();
    await m.shutdown(100);
    await store.idle();
  });

  it('对非 waiting-user 会话按 1 秒错峰自动续跑，各 phase 文案正确，waiting-user 不续跑且保留原记录', async () => {
    vi.useFakeTimers();
    const stateFile = path.join(dir, 'state.json');
    const store1 = stores.track(new StateStore(stateFile));
    store1.state.sessionConfigs[SID1] = CFG;
    store1.state.sessionConfigs[SID2] = CFG;
    store1.state.sessionConfigs[SID3] = CFG;
    store1.state.sessionConfigs[SID4] = CFG;
    store1.save();
    await store1.idle();

    const dots1 = new DotState(store1);
    dots1.markInflight(SID1, dir, 'generating');
    dots1.markInflight(SID2, dir, 'tool-running', 'tu_42');
    dots1.markInflight(SID3, dir, 'drained');
    dots1.markInflight(SID4, dir, 'waiting-user');

    // 模拟重启
    const sent: { id: string; cwd: string; text: string; config: SessionConfig; opts?: Record<string, unknown>; at: number }[] = [];
    const store2 = stores.track(new StateStore(stateFile));
    const dots2 = new DotState(store2);
    const stops2 = new StopStore(store2);
    const sendSpy = vi.spyOn(Manager.prototype as any, 'sendInternal').mockImplementation(function (...args: any[]) {
      const [id, cwd, text, config, opts] = args as [string, string, string, SessionConfig, Record<string, unknown> | undefined];
      sent.push({ id, cwd, text, config, opts, at: Date.now() });
    });

    const t0 = Date.now();
    const m2 = new Manager({
      dual: fakeMainHost().dual,
      dots: dots2,
      sessions: { findCwd: async () => null } as any,
      stops: stops2,
      sessionStore: new SessionStore({ state: store2, enginesFile: path.join(dir, 'session-engines.json') }),
      retryPollMs: 0,
    });

    // 构造函数返回瞬间尚未触发任何发送
    expect(sent).toHaveLength(0);
    await m2.coordinator.recovery.startRecovery();
    // waiting-user 原记录仍保留在 inflight.json，其余已取出
    expect(dots2.getInflight(SID4)?.phase).toBe('waiting-user');
    expect(dots2.getInflight(SID1)).toBeNull();
    expect(dots2.getInflight(SID2)).toBeNull();
    expect(dots2.getInflight(SID3)).toBeNull();

    // t = 0ms：第 1 个会话（generating）续跑
    vi.advanceTimersByTime(0);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ id: SID1, cwd: dir, text: '服务已重启，从中断处继续。', config: CFG, opts: { source: 'system' } });

    // t = 999ms：第 2 个尚未触发
    vi.advanceTimersByTime(RESUME_STAGGER_MS - 1);
    expect(sent).toHaveLength(1);

    // t = 1000ms：第 2 个会话（tool-running）续跑
    vi.advanceTimersByTime(1);
    expect(sent).toHaveLength(2);
    expect(sent[1]).toMatchObject({
      id: SID2,
      cwd: dir,
      text: '服务已重启，从中断处继续。上次的工具调用在执行中被中断，结果可能不完整，先核实再继续。',
      config: CFG,
      opts: { source: 'system' },
    });
    expect(sent[1]!.at - t0).toBe(RESUME_STAGGER_MS);

    // t = 2000ms：第 3 个会话（drained）续跑
    vi.advanceTimersByTime(RESUME_STAGGER_MS);
    expect(sent).toHaveLength(3);
    expect(sent[2]).toMatchObject({ id: SID3, cwd: dir, text: '服务已重启，从中断处继续。', config: CFG, opts: { source: 'system' } });
    expect(sent[2]!.at - t0).toBe(2 * RESUME_STAGGER_MS);

    // 再推进一段时间：waiting-user 仍不续跑、也不记 interrupted stop
    vi.advanceTimersByTime(5 * RESUME_STAGGER_MS);
    expect(sent).toHaveLength(3);
    expect(stops2.get(SID4)).toBeNull();
    expect(dots2.getInflight(SID4)?.phase).toBe('waiting-user');

    sendSpy.mockRestore();
    await m2.shutdown(100);
  });

  it('50 个会话启动只同步续接第一个，其余错峰', async () => {
    const times: number[] = [];
    for (let round = 0; round < 9; round++) {
      const state = stores.track(new StateStore(path.join(dir, `bench-${round}.json`)));
      const dots = new DotState(state);
      for (let i = 0; i < 50; i++) {
        const id = `11111111-1111-4111-8111-${String(i).padStart(12, '0')}`;
        state.state.sessionConfigs[id] = CFG;
        dots.markInflight(id, dir, 'generating');
      }
      const m = new Manager({ dual: fakeMainHost().dual, deferRecover: true, dots,
        sessions: { findCwd: async () => null } as any, stops: new StopStore(state),
        sessionStore: new SessionStore({ state, enginesFile: path.join(dir, 'session-engines.json') }), retryPollMs: 0 });
      const send = vi.spyOn(m as any, 'sendInternal').mockResolvedValue(undefined);
      await m.coordinator.recovery.openMailbox();
      const start = process.hrtime.bigint();
      await m.coordinator.recovery.startRecovery();
      times.push(Number(process.hrtime.bigint() - start) / 1e6);
      expect(send).toHaveBeenCalledTimes(1);
      expect(m.coordinator.recovery['pendingResume'].size).toBe(49);
      await m.shutdown(100);
    }
    console.log('resume-50-ms', times.sort((a, b) => a - b).join(','));
  });

  it('resumeExtras 扩展点（构造参数与 registerResumeExtras）向续接消息追加内容且异常隔离', async () => {
    vi.useFakeTimers();
    const stateFile = path.join(dir, 'state.json');
    const store1 = stores.track(new StateStore(stateFile));
    store1.state.sessionConfigs[SID1] = CFG;
    store1.save();
    await store1.idle();
    new DotState(store1).markInflight(SID1, dir, 'tool-boundary');

    const sent: { id: string; text: string }[] = [];
    vi.spyOn(Manager.prototype as any, 'sendInternal').mockImplementation((...args: any[]) => {
      sent.push({ id: args[0], text: args[2] });
    });

    const store2 = stores.track(new StateStore(stateFile));
    const m2 = new Manager({
      dual: fakeMainHost().dual,
      dots: new DotState(store2),
      sessions: { findCwd: async () => null } as any,
      sessionStore: new SessionStore({ state: store2, enginesFile: path.join(dir, 'session-engines.json') }),
      resumeExtras: (id) => (id === SID1 ? ['编译重启成功（abc123）'] : []),
      retryPollMs: 0,
    });
    // 异常的 provider 不影响其他 provider
    m2.registerResumeExtras(() => {
      throw new Error('boom');
    });
    const unsub = m2.registerResumeExtras((id) => (id === SID1 ? ['待投递消息：请跑测试'] : []));
    const unsubDropped = m2.registerResumeExtras(() => ['不该出现']);
    unsubDropped();
    await m2.coordinator.recovery.startRecovery();

    vi.advanceTimersByTime(0);
    expect(sent).toEqual([
      {
        id: SID1,
        text: '服务已重启，从中断处继续。\n\n编译重启成功（abc123）\n\n待投递消息：请跑测试',
      },
    ]);

    unsub();
    await m2.shutdown(100);
  });

  it('cwd 不存在时补记中断并标未读；仅缺少 sessionConfig 时用默认配置续接', async () => {
    vi.useFakeTimers();
    const stateFile = path.join(dir, 'state.json');
    const missingCwd = path.join(dir, 'does-not-exist');
    const store1 = stores.track(new StateStore(stateFile));
    // SID1 有 config 但 cwd 缺失；SID2 有 cwd 但无 config
    store1.state.sessionConfigs[SID1] = CFG;
    store1.save();
    await store1.idle();

    const dots1 = new DotState(store1);
    dots1.markInflight(SID1, missingCwd, 'generating');
    dots1.markInflight(SID2, dir, 'tool-running', 'tu_99');

    const sendSpy = vi.spyOn(Manager.prototype as any, 'sendInternal').mockImplementation(() => {});

    const T_BOOT = 1_700_000_100_000;
    const store2 = stores.track(new StateStore(stateFile));
    const dots2 = new DotState(store2);
    const stops2 = new StopStore(store2, { now: () => T_BOOT });
    const m2 = new Manager({
      dual: fakeMainHost().dual,
      dots: dots2,
      sessions: { findCwd: async () => null } as any,
      stops: stops2,
      sessionStore: new SessionStore({ state: store2, enginesFile: path.join(dir, 'session-engines.json') }),
      retryPollMs: 0,
      now: () => T_BOOT,
    });

    await m2.coordinator.recovery.startRecovery();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(sendSpy).toHaveBeenCalledTimes(1);
    expect(sendSpy.mock.calls[0].slice(0, 2)).toEqual([SID2, dir]);
    expect(sendSpy.mock.calls[0][3]).toEqual(m2.effectiveConfig(SID2));
    expect(stops2.get(SID2)).toBeNull();

    for (const sid of [SID1]) {
      expect(stops2.get(sid)).toEqual({
        kind: 'interrupted',
        reason: '服务重启，这一轮没有执行完',
        attempts: 0,
        state: 'stopped',
        at: T_BOOT,
      });
      // 中断未处理显示红点（优先于蓝点），未读标记仍在
      expect(dots2.dot(sid)).toBe('error');
      expect(store2.state.unread[sid]).toBe(true);
    }

    await m2.shutdown(100);
  });

  it('shutdown 取消尚未触发的错峰续接定时器', async () => {
    vi.useFakeTimers();
    const stateFile = path.join(dir, 'state.json');
    const store1 = stores.track(new StateStore(stateFile));
    store1.state.sessionConfigs[SID1] = CFG;
    store1.state.sessionConfigs[SID2] = CFG;
    store1.save();
    await store1.idle();

    const dots1 = new DotState(store1);
    dots1.markInflight(SID1, dir, 'generating');
    dots1.markInflight(SID2, dir, 'generating');

    const sent: string[] = [];
    vi.spyOn(Manager.prototype as any, 'sendInternal').mockImplementation((...args: any[]) => {
      sent.push(args[0]);
    });

    const store2 = stores.track(new StateStore(stateFile));
    const m2 = new Manager({
      dual: fakeMainHost().dual,
      dots: new DotState(store2),
      sessions: { findCwd: async () => null } as any,
      sessionStore: new SessionStore({ state: store2, enginesFile: path.join(dir, 'session-engines.json') }),
      retryPollMs: 0,
    });

    await m2.coordinator.recovery.startRecovery();
    vi.advanceTimersByTime(0);
    expect(sent).toEqual([SID1]);

    await m2.shutdown(100);
    vi.advanceTimersByTime(5_000);
    expect(sent).toEqual([SID1]);
  });
});

describe('幽灵会话：启动对账与发消息回退 --session-id', () => {
  let dir = '';

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-ghost-'));
    vi.stubEnv('CLAUDE_CONFIG_DIR', path.join(dir, 'claude'));
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    await stores.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function writeJsonl(rootDir: string, cwd: string, id: string) {
    const p = path.join(rootDir, 'projects', encodeCwd(cwd), `${id}.jsonl`);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, '{"type":"user","message":{"role":"user","content":"hi"}}\n');
    return p;
  }

  it('启动对账清理 stops 和 autoPinned 里的幽灵会话，保留真实会话、cwd 缺失项和非两类来源的记录', async () => {
    const ws = path.join(dir, 'ws');
    const missingWs = path.join(dir, 'unmounted-ws');
    fs.mkdirSync(ws, { recursive: true });

    const ghostStop = '10101010-1010-4101-8101-101010101010';
    const ghostAutoPin = '20202020-2020-4202-8202-202020202020';
    const realStop = '30303030-3030-4303-8303-303030303030';
    const unmountedGhost = '40404040-4040-4404-8404-404040404040';
    const configOnly = '50505050-5050-4505-8505-505050505050';
    const deletedStop = '60606060-6060-4606-8606-606060606060';

    writeJsonl(path.join(dir, 'claude'), ws, realStop);

    const store = stores.track(new StateStore(path.join(dir, 'state.json')));
    const st = store.state;
    // 1. stops + autoPinned 幽灵（cwd 存在，无 jsonl）→ 清理
    st.stops[ghostStop] = { kind: 'fatal', reason: 'No conversation found', attempts: 0, state: 'stopped', at: 100 };
    st.autoPinned[ghostStop] = { cwd: ws, at: 100, since: 100 };
    st.sessionConfigs[ghostStop] = CFG;
    st.accounts.sessions[ghostStop] = 'acc-1';
    // 2. 仅 autoPinned 幽灵（cwd 存在，无 jsonl）→ 清理
    st.autoPinned[ghostAutoPin] = { cwd: ws, at: 100, since: 100 };
    st.sessionConfigs[ghostAutoPin] = CFG;
    // 3. 有真实 jsonl 的 stop → 保留
    st.stops[realStop] = { kind: 'fatal', reason: 'err', attempts: 0, state: 'stopped', at: 100 };
    st.autoPinned[realStop] = { cwd: ws, at: 100, since: 100 };
    // 4. cwd 目录本身不存在（盘未挂上）→ 跳过不清理
    st.stops[unmountedGhost] = { kind: 'fatal', reason: 'err', attempts: 0, state: 'stopped', at: 100 };
    st.autoPinned[unmountedGhost] = { cwd: missingWs, at: 100, since: 100 };
    // 5. 仅在 sessionConfigs / pinned 里（不在 stops 或 autoPinned）→ 不误删
    st.sessionConfigs[configOnly] = CFG;
    st.pinned[configOnly] = { cwd: ws, pinnedAt: 100 };
    // 6. 已在回收站 deleted 里 → 跳过
    st.stops[deletedStop] = { kind: 'fatal', reason: 'err', attempts: 0, state: 'stopped', at: 100 };
    st.deleted[deletedStop] = { cwd: ws, title: 'del', deletedAt: 100 };

    const dots = new DotState(store);
    const stops = new StopStore(store);
    const pins = new Pins(store, { hasStatus: (id) => dots.dot(id) !== null });
    const sessions = testSessions(dots);

    const m = new Manager({
      dual: fakeMainHost().dual,
      dots,
      sessions,
      stops,
      pins,
      store,
      sessionStore: new SessionStore({ state: store, enginesFile: path.join(dir, 'session-engines.json') }),
      retryPollMs: 0,
    });

    await m.coordinator.recovery.startRecovery();
    // 两个幽灵被清理
    expect(st.stops[ghostStop]).toBeUndefined();
    expect(st.autoPinned[ghostStop]).toBeUndefined();
    expect(st.sessionConfigs[ghostStop]).toBeUndefined();
    expect(st.accounts.sessions[ghostStop]).toBeUndefined();
    expect(dots.dot(ghostStop)).toBeNull();

    expect(st.autoPinned[ghostAutoPin]).toBeUndefined();
    expect(st.sessionConfigs[ghostAutoPin]).toBeUndefined();

    // 真实会话、未挂载 cwd、仅 config/pinned、已进回收站均保留
    expect(st.stops[realStop]).toBeDefined();
    expect(dots.dot(realStop)).toBe('error');
    expect(st.stops[unmountedGhost]).toBeDefined();
    expect(st.autoPinned[unmountedGhost]).toBeDefined();
    expect(st.sessionConfigs[configOnly]).toBeDefined();
    expect(st.pinned[configOnly]).toBeDefined();
    expect(st.stops[deletedStop]).toBeDefined();
    expect(st.deleted[deletedStop]).toBeDefined();

    pins.dispose();
    await m.shutdown(100);
  });

  it('jsonl 不存在时按新会话启动，落在额外账号目录下时按原会话续接', async () => {
    const ws = path.join(dir, 'ws');
    const altAccountDir = path.join(dir, 'alt-account');
    fs.mkdirSync(ws, { recursive: true });
    fs.mkdirSync(altAccountDir, { recursive: true });

    const host = fakeMainHost();
    const store = stores.track(new StateStore(path.join(dir, 'state.json')));
    const dots = new DotState(store);
    const sessions = testSessions(dots);
    const m = new Manager({
      dual: host.dual,
      dots,
      sessions,
      store,
      accounts: {
        resolve: (id: string) => (id === SID2 ? { id: 'alt', dir: altAccountDir } : { id: 'default', dir: null }),
        prepare: () => {},
        isKiro: () => false,
      } as any,
      sessionStore: new SessionStore({ state: store, enginesFile: path.join(dir, 'session-engines.json') }),
      retryPollMs: 0,
    });

    const client = { send: () => {} };

    // SID1 无 jsonl，即使 isNew=false 也按新会话启动
    m.handle(client, { t: 'send', id: '00000000-0000-4000-8000-000000000001', sessionId: SID1, cwd: ws, text: 'hi', isNew: false });
    await vi.waitFor(() => expect(host.runners).toHaveLength(1));
    expect(host.last(SID1).init.isNew).toBe(true);
    expect(host.last(SID1).context.nativeId).toBeUndefined();

    // SID2 jsonl 在额外账号目录下，续接原会话
    writeJsonl(altAccountDir, ws, SID2);
    m.handle(client, { t: 'send', id: '00000000-0000-4000-8000-000000000002', sessionId: SID2, cwd: ws, text: 'hi', isNew: false });
    await vi.waitFor(() => expect(host.runners).toHaveLength(2));
    expect(host.last(SID2).init.isNew).toBe(false);
    expect(host.last(SID2).context.nativeId).toBe(SID2);

    await m.shutdown(100);
  });
});
