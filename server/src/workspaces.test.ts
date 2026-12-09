import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_DELEGATE_MAX_RUNS, DEFAULT_SUBAGENTS, DEFAULT_VIDEO_SETTINGS, DELEGATE_MAX_RUNS_LIMIT, delegateMaxRunsFor } from '@cosyee/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StateStore, parseSubagents, sanitizeCollabSettings, sanitizePeerOrigin, sanitizeSubagents, sanitizeVideoSettings } from './workspaces.js';
import { DotState } from './state.js';
import { defaultCollabWorkspace } from './paths.js';
import { Pins } from './pins.js';
import { Trash } from './trash.js';

describe('video 设置校验与持久化', () => {
  let tmp: string;
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-ws-'));
  });
  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('sanitizeVideoSettings：合法值保留，非法值回落默认', () => {
    expect(sanitizeVideoSettings(undefined)).toEqual(DEFAULT_VIDEO_SETTINGS);
    expect(sanitizeVideoSettings({})).toEqual(DEFAULT_VIDEO_SETTINGS);

    expect(
      sanitizeVideoSettings({ proxy: 'http://127.0.0.1:7890', maxMinutes: 60, dailyLimit: 50 }),
    ).toEqual({ proxy: 'http://127.0.0.1:7890', maxMinutes: 60, dailyLimit: 50 });

    expect(sanitizeVideoSettings({ proxy: 'https://proxy.example.com:8443' }).proxy).toBe('https://proxy.example.com:8443');
    expect(sanitizeVideoSettings({ proxy: 'socks5://127.0.0.1:1080' }).proxy).toBe('socks5://127.0.0.1:1080');
    expect(sanitizeVideoSettings({ proxy: 'socks5h://127.0.0.1:1080' }).proxy).toBe('socks5h://127.0.0.1:1080');
    expect(sanitizeVideoSettings({ proxy: 'system' }).proxy).toBe('system');

    // 非法 proxy 回落 system
    for (const bad of ['', 'ftp://127.0.0.1:21', '127.0.0.1:7890', 'http://', 'http://a b', 123, null]) {
      expect(sanitizeVideoSettings({ proxy: bad as unknown as string }).proxy).toBe('system');
    }

    // maxMinutes 整数 1-180
    expect(sanitizeVideoSettings({ maxMinutes: 1 }).maxMinutes).toBe(1);
    expect(sanitizeVideoSettings({ maxMinutes: 180 }).maxMinutes).toBe(180);
    for (const bad of [0, -1, 181, 1.5, NaN, '30' as unknown as number]) {
      expect(sanitizeVideoSettings({ maxMinutes: bad }).maxMinutes).toBe(DEFAULT_VIDEO_SETTINGS.maxMinutes);
    }

    // dailyLimit 整数 1-100
    expect(sanitizeVideoSettings({ dailyLimit: 1 }).dailyLimit).toBe(1);
    expect(sanitizeVideoSettings({ dailyLimit: 100 }).dailyLimit).toBe(100);
    for (const bad of [0, -5, 101, 10.5, Infinity]) {
      expect(sanitizeVideoSettings({ dailyLimit: bad }).dailyLimit).toBe(DEFAULT_VIDEO_SETTINGS.dailyLimit);
    }

    // 局部补丁保留 current 未改动字段
    const cur = { proxy: 'http://127.0.0.1:7890', maxMinutes: 45, dailyLimit: 20 };
    expect(sanitizeVideoSettings({ dailyLimit: 15 }, cur)).toEqual({ proxy: 'http://127.0.0.1:7890', maxMinutes: 45, dailyLimit: 15 });
  });

  it('StateStore.getVideoSettings / setVideoSettings 持久化并在重启后还原', async () => {
    const file = path.join(tmp, 'state.json');
    const store = new StateStore(file);
    expect(store.getVideoSettings()).toEqual(DEFAULT_VIDEO_SETTINGS);

    const updated = store.setVideoSettings({ proxy: 'socks5://127.0.0.1:1080', maxMinutes: 90, dailyLimit: 12 });
    expect(updated).toEqual({ proxy: 'socks5://127.0.0.1:1080', maxMinutes: 90, dailyLimit: 12 });
    await store.idle();

    const reloaded = new StateStore(file);
    expect(reloaded.getVideoSettings()).toEqual(updated);

    // 磁盘里含非法值时加载自动回落默认
    fs.writeFileSync(file, JSON.stringify({ video: { proxy: 'bad://x', maxMinutes: 999, dailyLimit: 0 } }));
    const cleaned = new StateStore(file);
    expect(cleaned.getVideoSettings()).toEqual(DEFAULT_VIDEO_SETTINGS);
  });

  it('toolProfiles.disabledAgents 迁移：旧版数组复制到两种模式，对象形式按模式清洗，平铺镜像取当前模式', () => {
    const file = path.join(tmp, 'state-agents.json');

    // 1. 旧版 toolProfiles.disabledAgents 为 string[]
    fs.writeFileSync(
      file,
      JSON.stringify({
        currentProfile: 'p1',
        toolProfiles: {
          p1: {
            subagents: { mode: 'native', native: { model: 'sonnet', effort: 'medium' }, delegate: { default: null } },
            disabledTools: [],
            disabledAgents: ['Explore', 'bad(name)', 'Plan'],
          },
        },
      }),
    );
    const s1 = new StateStore(file);
    expect(s1.state.toolProfiles.p1.disabledAgents).toEqual({
      native: ['Explore', 'Plan'],
      delegate: ['Explore', 'Plan'],
    });
    expect(s1.state.disabledAgents).toEqual(['Explore', 'Plan']);

    // 2. 新版对象形式：分别清洗，平铺镜像取所选模式（delegate）
    fs.writeFileSync(
      file,
      JSON.stringify({
        currentProfile: 'p2',
        toolProfiles: {
          p2: {
            subagents: { mode: 'delegate', native: { model: 'sonnet', effort: 'medium' }, delegate: { default: null } },
            disabledTools: [],
            disabledAgents: { native: ['Explore', 'bad name'], delegate: ['Plan', 'a(b)'] },
          },
        },
      }),
    );
    const s2 = new StateStore(file);
    expect(s2.state.toolProfiles.p2.disabledAgents).toEqual({
      native: ['Explore'],
      delegate: ['Plan'],
    });
    expect(s2.state.disabledAgents).toEqual(['Plan']);
  });

  it('evolveEnabled 默认为 true，可持久化为 false，并忽略旧状态里的 evolveSkills 字段', () => {
    const file = path.join(tmp, 'state-evolve.json');
    fs.writeFileSync(
      file,
      JSON.stringify({
        evolveSkills: ['cosyee:browser', 'cosyee:skill-evolve', 'cosyee:evolve'],
      }),
    );
    const s = new StateStore(file);
    expect(s.state.evolveEnabled).toBe(true);

    const file2 = path.join(tmp, 'state-evolve-off.json');
    fs.writeFileSync(file2, JSON.stringify({ evolveEnabled: false, evolveSkills: ['cosyee:browser'] }));
    const s2 = new StateStore(file2);
    expect(s2.state.evolveEnabled).toBe(false);
  });

  it('sendOrigins 加载时清洗原会话字段并只保留最近 2000 条', () => {
    const file = path.join(tmp, 'state-send-origins.json');
    const sendOrigins = Object.fromEntries(Array.from({ length: 2001 }, (_, i) => [`new-${i}`, { sessionId: 'source' }]));
    fs.writeFileSync(file, JSON.stringify({
      sendOrigins: { ...sendOrigins, '../bad': { sessionId: 'source' }, self: { sessionId: 'self' }, error: { sessionId: 1 } },
      handoffOrigins: { 'new-2000': { sessionId: 'handoff' } },
    }));
    const store = new StateStore(file);
    expect(Object.keys(store.state.sendOrigins)).toHaveLength(2000);
    expect(store.sessionOriginOf('new-0')).toBeUndefined();
    expect(store.sessionOriginOf('new-1')).toEqual({ sessionId: 'source', kind: 'send' });
    expect(store.sessionOriginOf('new-2000')).toEqual({ sessionId: 'handoff', kind: 'handoff' });
  });

  it('plans 与 planOrigins 校验清洗、单会话 20 条上限与软删除保留', async () => {
    const file = path.join(tmp, 'state-plans.json');
    const sid = '11111111-1111-4111-8111-111111111111';
    const newId = '22222222-2222-4222-8222-222222222222';
    const delId = '33333333-3333-4333-8333-333333333333';
    const many = Array.from({ length: 25 }, (_, i) => ({
      promptId: `p${i + 1}`,
      toolUseId: `tu_${i + 1}`,
      status: i % 2 === 0 ? 'approved' : 'dropped',
      at: 1000 + i,
    }));

    fs.writeFileSync(
      file,
      JSON.stringify({
        plans: {
          [sid]: [
            ...many,
            { promptId: '', status: 'pending', at: 1 }, // 空 promptId 丢弃
            { promptId: 'bad_status', status: 'unknown', at: 2 }, // 非法状态丢弃
            { promptId: 'h1', toolUseId: 'tu_h', status: 'handoff', at: 3000, handoffTo: newId },
            { promptId: 'h2', status: 'handoff', at: 3001, handoffTo: '../evil' }, // 非法 handoffTo 被剥掉
          ],
          '../bad-sid': [{ promptId: 'x', status: 'pending', at: 1 }],
          [delId]: [{ promptId: 'pd1', toolUseId: 'tu_d', status: 'approved', at: 500 }],
        },
        planOrigins: {
          [newId]: { sessionId: sid, toolUseId: 'tu_h' },
          [sid]: { sessionId: sid }, // 自环丢弃
          '../evil': { sessionId: sid }, // 非法 key 丢弃
          [delId]: { sessionId: sid, toolUseId: 'tu_d' },
        },
        handoffOrigins: {
          [newId]: { sessionId: sid },
          [sid]: { sessionId: sid },
          '../evil': { sessionId: sid },
          [delId]: { sessionId: '../x' },
        },
        deleted: {
          [delId]: { cwd: '/tmp/ws', title: 'deleted', deletedAt: 999 },
        },
        pinned: {
          [delId]: { cwd: '/tmp/ws', pinnedAt: 100 },
        },
      }),
    );

    const store = new StateStore(file);
    // 超过 20 条保留末尾 20 条（many 25 条 + h1 + h2 = 27 条合法，保留最后 20 条）
    expect(store.state.plans[sid]).toHaveLength(20);
    expect(store.state.plans[sid][0]?.promptId).toBe('p8');
    expect(store.state.plans[sid][18]).toEqual({
      promptId: 'h1',
      toolUseId: 'tu_h',
      status: 'handoff',
      at: 3000,
      handoffTo: newId,
    });
    expect(store.state.plans[sid][19]).toEqual({
      promptId: 'h2',
      status: 'handoff',
      at: 3001,
    });
    expect(store.state.plans['../bad-sid']).toBeUndefined();

    // planOrigins 合法保留、自环与非法 key 丢弃
    expect(store.state.planOrigins).toEqual({
      [newId]: { sessionId: sid, toolUseId: 'tu_h' },
      [delId]: { sessionId: sid, toolUseId: 'tu_d' },
    });

    expect(store.state.handoffOrigins).toEqual({ [newId]: { sessionId: sid } });

    // 软删除清 pinned 但不删 plans / planOrigins
    expect(store.state.pinned[delId]).toBeUndefined();
    expect(store.state.plans[delId]).toEqual([{ promptId: 'pd1', toolUseId: 'tu_d', status: 'approved', at: 500 }]);
  });

  it('sessionPeers 与 collab 设置校验清洗、持久化、内容不变不写盘、永久删除时清理', async () => {
    const file = path.join(tmp, 'state-collab.json');
    const wsDir = path.join(tmp, 'collab-ws');
    fs.mkdirSync(wsDir);
    const sidOk = '11111111-1111-4111-8111-111111111111';
    const sidBad = '22222222-2222-4222-8222-222222222222';
    const sidType = '33333333-3333-4333-8333-333333333333';

    fs.writeFileSync(
      file,
      JSON.stringify({
        sessionPeers: {
          [sidOk]: { machine: 'mac-mini', sessionId: 'src-1', title: '源会话' },
          [sidBad]: { machine: 'mac-mini', sessionId: 'src-2' }, // 缺少 title
          [sidType]: { machine: 123, sessionId: 'src-3', title: '错类型' },
          '../bad': { machine: 'mac-mini', sessionId: 'src-4', title: '非法 id' },
        },
        collab: { workspace: 12345 },
      }),
    );

    const store = new StateStore(file);
    expect(store.getSessionPeer(sidOk)).toEqual({ machine: 'mac-mini', sessionId: 'src-1', title: '源会话' });
    expect(store.getSessionPeer(sidBad)).toBeUndefined();
    expect(store.getSessionPeer(sidType)).toBeUndefined();
    expect(store.state.sessionPeers?.['../bad']).toBeUndefined();
    expect(store.getCollabSettings()).toEqual({});
    expect(store.collabWorkspace()).toBe(defaultCollabWorkspace());
    expect(fs.statSync(defaultCollabWorkspace()).isDirectory()).toBe(true);

    // sanitize helper 单测
    expect(sanitizePeerOrigin({ machine: ' ', sessionId: 's1', title: 't' })).toBeNull();
    expect(sanitizePeerOrigin({ machine: 'm', sessionId: 's1', title: '' })).toEqual({ machine: 'm', sessionId: 's1', title: '' });
    expect(sanitizeCollabSettings({ workspace: '   ' })).toEqual({});
    expect(sanitizeCollabSettings({ workspace: `  ${wsDir}  ` })).toEqual({ workspace: wsDir });

    // 内容不变不写盘；title 变化才写盘
    const saveSpy = vi.spyOn(store, 'save');
    expect(store.setSessionPeer(sidOk, { machine: 'mac-mini', sessionId: 'src-1', title: '源会话' })).toBe(false);
    expect(saveSpy).not.toHaveBeenCalled();

    expect(store.setSessionPeer(sidOk, { machine: 'mac-mini', sessionId: 'src-1', title: '新标题' })).toBe(true);
    expect(saveSpy).toHaveBeenCalledTimes(1);
    expect(store.getSessionPeer(sidOk)).toEqual({ machine: 'mac-mini', sessionId: 'src-1', title: '新标题' });

    // collabWorkspace 存在时返回配置目录，不存在时回落 ~/.cosyee/collab-workspace
    store.setCollabSettings({ workspace: wsDir });
    expect(store.collabWorkspace()).toBe(wsDir);
    store.setCollabSettings({ workspace: path.join(tmp, 'does-not-exist') });
    expect(store.collabWorkspace()).toBe(defaultCollabWorkspace());
    store.setCollabSettings({ workspace: wsDir });
    await store.idle();

    const reloaded = new StateStore(file);
    expect(reloaded.getSessionPeer(sidOk)).toEqual({ machine: 'mac-mini', sessionId: 'src-1', title: '新标题' });
    expect(reloaded.getCollabSettings()).toEqual({ workspace: wsDir });

    // 软删除保留 peer（可恢复），永久删除（purge）时清理 sessionPeers
    const dots = new DotState(reloaded);
    const pins = new Pins(reloaded);
    const trash = new Trash(reloaded, dots, pins);
    trash.softDelete(sidOk, wsDir, '新标题');
    expect(reloaded.getSessionPeer(sidOk)).toEqual({ machine: 'mac-mini', sessionId: 'src-1', title: '新标题' });
    await trash.purge(sidOk, async () => null);
    expect(reloaded.getSessionPeer(sidOk)).toBeUndefined();
    pins.dispose();
  });

  it('sessionCreatedBy 校验清洗、持久化、内容不变不写盘、永久删除时清理', async () => {
    const file = path.join(tmp, 'state-created-by.json');
    const sidOk = '44444444-4444-4444-8444-444444444444';
    const sidEmpty = '55555555-5555-4555-8555-555555555555';
    fs.writeFileSync(
      file,
      JSON.stringify({
        sessionCreatedBy: {
          [sidOk]: '  mac-mini  ',
          [sidEmpty]: '   ',
          '../bad': 'mac-mini',
        },
      }),
    );

    const store = new StateStore(file);
    expect(store.getSessionCreatedBy(sidOk)).toBe('mac-mini');
    expect(store.getSessionCreatedBy(sidEmpty)).toBeUndefined();
    expect(store.state.sessionCreatedBy?.['../bad']).toBeUndefined();

    const saveSpy = vi.spyOn(store, 'save');
    expect(store.setSessionCreatedBy(sidOk, 'mac-mini')).toBe(false);
    expect(saveSpy).not.toHaveBeenCalled();
    expect(store.setSessionCreatedBy(sidOk, 'linux-box')).toBe(true);
    expect(saveSpy).toHaveBeenCalledTimes(1);
    await store.idle();

    const reloaded = new StateStore(file);
    expect(reloaded.getSessionCreatedBy(sidOk)).toBe('linux-box');

    const dots = new DotState(reloaded);
    const pins = new Pins(reloaded);
    const trash = new Trash(reloaded, dots, pins);
    trash.softDelete(sidOk, tmp, '跨机新建');
    expect(reloaded.getSessionCreatedBy(sidOk)).toBe('linux-box');
    await trash.purge(sidOk, async () => null);
    expect(reloaded.getSessionCreatedBy(sidOk)).toBeUndefined();
    pins.dispose();
  });
});

describe('子代理委派并发上限清洗与计算', () => {
  it('sanitizeSubagents / parseSubagents 保留合法 1..64 整数并丢弃非法值', () => {
    const base = structuredClone(DEFAULT_SUBAGENTS);
    const valid = {
      ...base,
      delegate: {
        ...base.delegate,
        maxRuns: 8,
        agentMaxRuns: { Explore: 1, Plan: DELEGATE_MAX_RUNS_LIMIT },
      },
    };
    expect(sanitizeSubagents(valid).delegate.maxRuns).toBe(8);
    expect(sanitizeSubagents(valid).delegate.agentMaxRuns).toEqual({ Explore: 1, Plan: DELEGATE_MAX_RUNS_LIMIT });
    expect(parseSubagents(valid)).toEqual(valid);

    // 非法 maxRuns（0 / 负 / 超上界 / 小数 / 非数字）删除字段
    for (const bad of [0, -2, DELEGATE_MAX_RUNS_LIMIT + 1, 2.5, Number.NaN, '4', null]) {
      const s = sanitizeSubagents({ ...base, delegate: { default: null, maxRuns: bad } });
      expect('maxRuns' in s.delegate).toBe(false);
    }

    // agentMaxRuns 里非法项与非法名删掉，剩合法项
    const mixed = sanitizeSubagents({
      ...base,
      delegate: {
        default: null,
        agentMaxRuns: {
          Explore: 4,
          zero: 0,
          over: DELEGATE_MAX_RUNS_LIMIT + 1,
          frac: 1.5,
          str: '3',
          'bad name!': 2,
        },
      },
    });
    expect(mixed.delegate.agentMaxRuns).toEqual({ Explore: 4 });

    // 全部非法或空对象时删掉 agentMaxRuns 字段
    const empty1 = sanitizeSubagents({ ...base, delegate: { default: null, agentMaxRuns: {} } });
    expect('agentMaxRuns' in empty1.delegate).toBe(false);
    const empty2 = sanitizeSubagents({ ...base, delegate: { default: null, agentMaxRuns: { Explore: 0, Plan: 99 } } });
    expect('agentMaxRuns' in empty2.delegate).toBe(false);

    // parseSubagents 拒绝非 plain object 的 agentMaxRuns
    expect(parseSubagents({ ...base, delegate: { default: null, agentMaxRuns: [] } })).toBeNull();
    expect(parseSubagents({ ...base, delegate: { default: null, agentMaxRuns: null } })).toBeNull();
  });

  it('delegateMaxRunsFor 优先级：类型单独值 > 默认值 > DEFAULT_DELEGATE_MAX_RUNS', () => {
    expect(delegateMaxRunsFor(null, 'Explore')).toBe(DEFAULT_DELEGATE_MAX_RUNS);
    expect(delegateMaxRunsFor(undefined, 'Explore')).toBe(DEFAULT_DELEGATE_MAX_RUNS);
    const cfg = {
      ...structuredClone(DEFAULT_SUBAGENTS),
      delegate: {
        default: null,
        maxRuns: 6,
        agentMaxRuns: { Explore: 2 },
      },
    };
    expect(delegateMaxRunsFor(cfg, 'Explore')).toBe(2);
    expect(delegateMaxRunsFor(cfg, 'Plan')).toBe(6);
    expect(delegateMaxRunsFor({ ...cfg, delegate: { default: null } }, 'Plan')).toBe(DEFAULT_DELEGATE_MAX_RUNS);
  });
});
