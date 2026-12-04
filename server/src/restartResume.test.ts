import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionConfig } from '@cosyee/shared';
import { Manager, RESUME_STAGGER_MS, resumePromptText } from './claude/manager.js';
import { DotState } from './state.js';
import { StopStore } from './stops.js';
import { StateStore } from './workspaces.js';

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

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('同步原子写到 <state>/inflight.json，phase 不变时不重复写盘，支持 drained 与 toolUseId', () => {
    const store = new StateStore(path.join(dir, 'state.json'));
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

    const store = new StateStore(stateFile);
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
    const store = new StateStore(path.join(dir, 'state.json'));
    const dots = new DotState(store);
    dots.markInflight(SID1, dir, 'generating');
    dots.markInflight(SID2, dir, 'waiting-user');

    const taken = dots.takeInflight((r) => r.phase !== 'waiting-user');
    expect(taken.map((x) => x.id)).toEqual([SID1]);
    expect(dots.getInflight(SID1)).toBeNull();
    expect(dots.getInflight(SID2)?.phase).toBe('waiting-user');

    // 重载后 waiting-user 仍在磁盘上
    const dots2 = new DotState(new StateStore(path.join(dir, 'state.json')));
    expect(dots2.getInflight(SID2)?.phase).toBe('waiting-user');
  });
});

describe('Manager.recoverInterrupted 主会话自动续接', () => {
  let dir = '';

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-resume-'));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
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

  it('对非 waiting-user 会话按 1 秒错峰自动续跑，各 phase 文案正确，waiting-user 不续跑且保留原记录', async () => {
    vi.useFakeTimers();
    const stateFile = path.join(dir, 'state.json');
    const store1 = new StateStore(stateFile);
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
    const store2 = new StateStore(stateFile);
    const dots2 = new DotState(store2);
    const stops2 = new StopStore(store2);
    const sendSpy = vi.spyOn(Manager.prototype as any, 'sendInternal').mockImplementation(function (...args: any[]) {
      const [id, cwd, text, config, opts] = args as [string, string, string, SessionConfig, Record<string, unknown> | undefined];
      sent.push({ id, cwd, text, config, opts, at: Date.now() });
    });

    const t0 = Date.now();
    const m2 = new Manager({
      dots: dots2,
      sessions: { findCwd: async () => null } as any,
      stops: stops2,
      configs: {
        get: (id) => store2.state.sessionConfigs[id] ?? null,
        set: (id, c) => { store2.state.sessionConfigs[id] = c; },
      },
      retryPollMs: 0,
    });

    // 构造函数返回瞬间尚未触发任何发送
    expect(sent).toHaveLength(0);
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

  it('resumeExtras 扩展点（构造参数与 registerResumeExtras）向续接消息追加内容且异常隔离', async () => {
    vi.useFakeTimers();
    const stateFile = path.join(dir, 'state.json');
    const store1 = new StateStore(stateFile);
    store1.state.sessionConfigs[SID1] = CFG;
    store1.save();
    await store1.idle();
    new DotState(store1).markInflight(SID1, dir, 'tool-boundary');

    const sent: { id: string; text: string }[] = [];
    vi.spyOn(Manager.prototype as any, 'sendInternal').mockImplementation((...args: any[]) => {
      sent.push({ id: args[0], text: args[2] });
    });

    const store2 = new StateStore(stateFile);
    const m2 = new Manager({
      dots: new DotState(store2),
      sessions: { findCwd: async () => null } as any,
      configs: {
        get: (id) => store2.state.sessionConfigs[id] ?? null,
        set: () => {},
      },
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

  it('cwd 不存在或缺少 sessionConfig 时回退为补记服务重启中断 stop 并标未读', async () => {
    vi.useFakeTimers();
    const stateFile = path.join(dir, 'state.json');
    const missingCwd = path.join(dir, 'does-not-exist');
    const store1 = new StateStore(stateFile);
    // SID1 有 config 但 cwd 缺失；SID2 有 cwd 但无 config
    store1.state.sessionConfigs[SID1] = CFG;
    store1.save();
    await store1.idle();

    const dots1 = new DotState(store1);
    dots1.markInflight(SID1, missingCwd, 'generating');
    dots1.markInflight(SID2, dir, 'tool-running', 'tu_99');

    const sendSpy = vi.spyOn(Manager.prototype as any, 'sendInternal').mockImplementation(() => {});

    const T_BOOT = 1_700_000_100_000;
    const store2 = new StateStore(stateFile);
    const dots2 = new DotState(store2);
    const stops2 = new StopStore(store2, { now: () => T_BOOT });
    const m2 = new Manager({
      dots: dots2,
      sessions: { findCwd: async () => null } as any,
      stops: stops2,
      configs: {
        get: (id) => store2.state.sessionConfigs[id] ?? null,
        set: () => {},
      },
      retryPollMs: 0,
      now: () => T_BOOT,
    });

    vi.advanceTimersByTime(10_000);
    expect(sendSpy).not.toHaveBeenCalled();

    for (const sid of [SID1, SID2]) {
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
    const store1 = new StateStore(stateFile);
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

    const store2 = new StateStore(stateFile);
    const m2 = new Manager({
      dots: new DotState(store2),
      sessions: { findCwd: async () => null } as any,
      configs: {
        get: (id) => store2.state.sessionConfigs[id] ?? null,
        set: () => {},
      },
      retryPollMs: 0,
    });

    vi.advanceTimersByTime(0);
    expect(sent).toEqual([SID1]);

    await m2.shutdown(100);
    vi.advanceTimersByTime(5_000);
    expect(sent).toEqual([SID1]);
  });
});
