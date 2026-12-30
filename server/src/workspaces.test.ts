import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_DELEGATE_MAX_RUNS, DEFAULT_SUBAGENTS, DEFAULT_VIDEO_SETTINGS, DELEGATE_MAX_RUNS_LIMIT } from '@cosyee/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StateStore, sanitize, parseSubagents, sanitizeAccountMaxRuns, sanitizeCollabSettings, sanitizePeerOrigin, sanitizeSubagents, sanitizeVideoSettings } from './workspaces.js';
import { DotState } from './state.js';
import { defaultCollabWorkspace } from './paths.js';
import { Pins } from './pins.js';
import { SessionStore } from './session/store.js';
import { Trash } from './trash.js';

const stores: StateStore[] = [];
function openStore(file: string, database?: string) {
  const store = new StateStore(file, { file: database });
  stores.push(store);
  return store;
}
function closeStores() {
  for (const store of stores.splice(0)) store.closeAccounts();
}

describe('video 设置校验与持久化', () => {
  let tmp: string;
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-ws-'));
  });
  afterEach(() => {
    closeStores();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('sanitizeVideoSettings：合法值保留，非法值回落默认', () => {
    expect(sanitizeVideoSettings(undefined)).toEqual(DEFAULT_VIDEO_SETTINGS);
    expect(sanitizeVideoSettings({})).toEqual(DEFAULT_VIDEO_SETTINGS);

    expect(
      sanitizeVideoSettings({ proxy: 'http://127.0.0.1:7890', maxMinutes: 60, dailyLimit: 50 }),
    ).toEqual({ maxMinutes: 60, dailyLimit: 50 });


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
    expect(sanitizeVideoSettings({ dailyLimit: 15 }, cur)).toEqual({ maxMinutes: 45, dailyLimit: 15 });
  });

  it('StateStore.getVideoSettings / setVideoSettings 持久化并在重启后还原', async () => {
    const file = path.join(tmp, 'state.json');
    const store = openStore(file);
    expect(store.getVideoSettings()).toEqual(DEFAULT_VIDEO_SETTINGS);

    const updated = store.setVideoSettings({ maxMinutes: 90, dailyLimit: 12 });
    expect(updated).toEqual({ maxMinutes: 90, dailyLimit: 12 });
    await store.idle();

    const reloaded = openStore(file);
    expect(reloaded.getVideoSettings()).toEqual(updated);

    // 磁盘里含非法值时加载自动回落默认
    fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), video: { proxy: 'bad://x', maxMinutes: 999, dailyLimit: 0 } }));
    const cleaned = openStore(file);
    await cleaned.load();
    expect(cleaned.getVideoSettings()).toEqual(DEFAULT_VIDEO_SETTINGS);
  });

  it('toolProfiles.disabledAgents 迁移：旧版数组保留单份，对象形式只取 delegate，平铺镜像用当前 profile', () => {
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
    const s1 = openStore(file);
    expect(s1.state.toolProfiles.p1.disabledAgents).toEqual(['Explore', 'Plan']);
    expect(s1.state.disabledAgents).toEqual(['Explore', 'Plan']);

    // 2. 旧版对象形式：只取 delegate 名单，native 名单忽略
    fs.writeFileSync(
      file,
      JSON.stringify({
        ...JSON.parse(fs.readFileSync(file, 'utf8')),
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
    const s2 = openStore(file);
    expect(s2.state.toolProfiles.p2.disabledAgents).toEqual(['Plan']);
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
    const s = openStore(file);
    expect(s.state.evolveEnabled).toBe(true);

    const file2 = path.join(tmp, 'state-evolve-off.json');
    fs.writeFileSync(file2, JSON.stringify({ evolveEnabled: false, evolveSkills: ['cosyee:browser'] }));
    const s2 = openStore(file2, path.join(tmp, 'second.sqlite'));
    expect(s2.state.evolveEnabled).toBe(false);
  });

  it('sendOrigins 加载时清洗原会话字段并只保留最近 2000 条', () => {
    const file = path.join(tmp, 'state-send-origins.json');
    const sendOrigins = Object.fromEntries(Array.from({ length: 2001 }, (_, i) => [`new-${i}`, { sessionId: 'source' }]));
    fs.writeFileSync(file, JSON.stringify({
      sendOrigins: { ...sendOrigins, '../bad': { sessionId: 'source' }, self: { sessionId: 'self' }, error: { sessionId: 1 } },
      handoffOrigins: { 'new-2000': { sessionId: 'handoff' } },
    }));
    const store = openStore(file);
    expect(Object.keys(store.state.sendOrigins)).toHaveLength(2000);
    expect(store.sessionOriginOf('new-0')).toBeUndefined();
    expect(store.sessionOriginOf('new-1')).toEqual({ sessionId: 'source', kind: 'send' });
    expect(store.sessionOriginOf('new-2000')).toEqual({ sessionId: 'handoff', kind: 'handoff' });
  });

  it.each(['__proto__', 'constructor', 'toString', 'valueOf', 'live'])('%s 会话删除标记与待审计划独立往返 JSON', id => {
    const state = sanitize({});
    expect(state.deleted[id]).toBeUndefined();
    expect(state.plans[id]).toBeUndefined();
    state.deleted[id] = { cwd: tmp, title: 'x', deletedAt: 1 };
    state.plans[id] = [{ promptId: 'p', status: 'pending', at: 1 }];
    const restored = sanitize(JSON.parse(JSON.stringify(state)));
    expect(Object.hasOwn(restored.deleted, id)).toBe(true);
    expect(Object.hasOwn(restored.plans, id)).toBe(true);
    expect(restored.deleted[id]).toEqual(state.deleted[id]);
    expect(restored.plans[id]).toEqual(state.plans[id]);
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

    const store = openStore(file);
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

    const store = openStore(file);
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
    const sessionStore = new SessionStore({ state: store, enginesFile: path.join(tmp, 'engines-peer.json') });
    const saveSpy = vi.spyOn(store, 'save');
    expect(sessionStore.setPeer(sidOk, { machine: 'mac-mini', sessionId: 'src-1', title: '源会话' })).toBe(false);
    expect(saveSpy).not.toHaveBeenCalled();

    expect(sessionStore.setPeer(sidOk, { machine: 'mac-mini', sessionId: 'src-1', title: '新标题' })).toBe(true);
    expect(saveSpy).toHaveBeenCalledTimes(1);
    expect(store.getSessionPeer(sidOk)).toEqual({ machine: 'mac-mini', sessionId: 'src-1', title: '新标题' });

    // collabWorkspace 存在时返回配置目录，不存在时回落 ~/.cosyee/collab-workspace
    store.setCollabSettings({ workspace: wsDir });
    expect(store.collabWorkspace()).toBe(wsDir);
    store.setCollabSettings({ workspace: path.join(tmp, 'does-not-exist') });
    expect(store.collabWorkspace()).toBe(defaultCollabWorkspace());
    store.setCollabSettings({ workspace: wsDir });
    await store.idle();

    const reloaded = openStore(file);
    const reloadedSessions = new SessionStore({ state: reloaded, enginesFile: path.join(tmp, 'engines-peer.json') });
    expect(reloaded.getSessionPeer(sidOk)).toEqual({ machine: 'mac-mini', sessionId: 'src-1', title: '新标题' });
    expect(reloaded.getCollabSettings()).toEqual({ workspace: wsDir });

    // 软删除保留 peer（可恢复），永久删除（purge）时清理 sessionPeers
    const dots = new DotState(reloaded);
    const pins = new Pins(reloaded);
    const trash = new Trash(reloaded, dots, pins, Date.now, undefined, undefined, reloadedSessions);
    trash.softDelete(sidOk, wsDir, '新标题');
    expect(reloaded.getSessionPeer(sidOk)).toEqual({ machine: 'mac-mini', sessionId: 'src-1', title: '新标题' });
    await trash.purge(sidOk, async () => null);
    expect(reloaded.getSessionPeer(sidOk)).toBeUndefined();
    pins.dispose();
    await reloaded.idle();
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

    const store = openStore(file);
    expect(store.getSessionCreatedBy(sidOk)).toBe('mac-mini');
    expect(store.getSessionCreatedBy(sidEmpty)).toBeUndefined();
    expect(store.state.sessionCreatedBy?.['../bad']).toBeUndefined();

    const sessionStore = new SessionStore({ state: store, enginesFile: path.join(tmp, 'engines-created.json') });
    const saveSpy = vi.spyOn(store, 'save');
    expect(sessionStore.setCreatedBy(sidOk, 'mac-mini')).toBe(false);
    expect(saveSpy).not.toHaveBeenCalled();
    expect(sessionStore.setCreatedBy(sidOk, 'linux-box')).toBe(true);
    expect(saveSpy).toHaveBeenCalledTimes(1);
    await store.idle();

    const reloaded = openStore(file);
    const reloadedSessions = new SessionStore({ state: reloaded, enginesFile: path.join(tmp, 'engines-created.json') });
    expect(reloaded.getSessionCreatedBy(sidOk)).toBe('linux-box');

    const dots = new DotState(reloaded);
    const pins = new Pins(reloaded);
    const trash = new Trash(reloaded, dots, pins, Date.now, undefined, undefined, reloadedSessions);
    trash.softDelete(sidOk, tmp, '跨机新建');
    expect(reloaded.getSessionCreatedBy(sidOk)).toBe('linux-box');
    await trash.purge(sidOk, async () => null);
    expect(reloaded.getSessionCreatedBy(sidOk)).toBeUndefined();
    pins.dispose();
    await reloaded.idle();
  });
});

describe('账号级委派并发上限清洗与存储', () => {
  it('sanitizeSubagents 自动丢弃旧版 delegate.maxRuns / agentMaxRuns 字段', () => {
    const base = structuredClone(DEFAULT_SUBAGENTS);
    const legacy = {
      ...base,
      delegate: {
        ...base.delegate,
        maxRuns: 8,
        agentMaxRuns: { Explore: 1, Plan: 4 },
      },
    };
    const cleaned = sanitizeSubagents(legacy);
    expect('maxRuns' in cleaned.delegate).toBe(false);
    expect('agentMaxRuns' in cleaned.delegate).toBe(false);
    expect(parseSubagents(legacy)).toEqual(cleaned);
  });

  it('sanitizeAccountMaxRuns 保留合法 1..64 非默认整数并丢弃非法项与默认值', () => {
    expect(sanitizeAccountMaxRuns(null)).toBeUndefined();
    expect(sanitizeAccountMaxRuns([])).toBeUndefined();
    expect(
      sanitizeAccountMaxRuns({
        'claude:default': 4,
        'codex:acc1': DELEGATE_MAX_RUNS_LIMIT,
        'agy:a1': DEFAULT_DELEGATE_MAX_RUNS,
        'claude:zero': 0,
        'claude:over': DELEGATE_MAX_RUNS_LIMIT + 1,
        'claude:frac': 2.5,
        'badfamily:a1': 4,
        'claude:bad id!': 4,
      }),
    ).toEqual({
      'claude:default': 4,
      'codex:acc1': DELEGATE_MAX_RUNS_LIMIT,
    });
    expect(sanitizeAccountMaxRuns({ 'claude:default': DEFAULT_DELEGATE_MAX_RUNS })).toBeUndefined();
  });

  it('StateStore 读写与清理 accountMaxRuns，设回默认值 12 或 null 删键', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-maxruns-'));
    try {
      const store = openStore(path.join(dir, 'state.json'));
      expect(store.getAccountMaxRuns('claude', 'default')).toBe(DEFAULT_DELEGATE_MAX_RUNS);
      expect(store.getAccountMaxRunsOverride('claude', 'default')).toBeUndefined();

      expect(store.setAccountMaxRuns('claude', 'default', 4)).toBe(true);
      expect(store.getAccountMaxRuns('claude', 'default')).toBe(4);
      expect(store.getAccountMaxRunsOverride('claude', 'default')).toBe(4);
      expect(store.setAccountMaxRuns('claude', 'default', 4)).toBe(false);

      // 设回默认 12 -> 删键
      expect(store.setAccountMaxRuns('claude', 'default', DEFAULT_DELEGATE_MAX_RUNS)).toBe(true);
      expect(store.getAccountMaxRuns('claude', 'default')).toBe(DEFAULT_DELEGATE_MAX_RUNS);
      expect(store.state.accountMaxRuns).toBeUndefined();

      // 写入后 clearAccountMaxRuns 清理
      store.accountDb.write([{ op: 'add', family: 'codex', account: { id: 'cod1', dir: path.join(dir, 'cod1'), label: '', createdAt: 1 } }]);
      expect(store.setAccountMaxRuns('codex', 'cod1', 2)).toBe(true);
      expect(store.clearAccountMaxRuns('codex', 'cod1')).toBe(true);
      expect(store.state.accountMaxRuns).toBeUndefined();
      expect(store.clearAccountMaxRuns('codex', 'cod1')).toBe(false);
    } finally {
      closeStores();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('sanitizeSubagents / parseSubagents 处理 hiddenAgents：去重去空、只留字符串、空数组删字段', () => {
    const c1 = sanitizeSubagents({
      mode: 'native',
      native: { model: 'sonnet', effort: 'medium' },
      delegate: { default: null },
      hiddenAgents: ['Explore', ' Plan ', '', '   ', 123, null, 'Explore', 'Plan'],
    });
    expect(c1.hiddenAgents).toEqual(['Explore', 'Plan']);

    const c2 = sanitizeSubagents({
      mode: 'native',
      native: { model: 'sonnet', effort: 'medium' },
      delegate: { default: null },
      hiddenAgents: ['', '   ', 42],
    });
    expect('hiddenAgents' in c2).toBe(false);

    // 有效新格式保留隐藏名单（去重去空）
    const parsed = parseSubagents({
      delegate: { default: null },
      hiddenAgents: ['verify', 'verify', ''],
    });
    expect(parsed).toEqual({ delegate: { default: null }, hiddenAgents: ['verify'] });
    // 旧 mode='delegate' 请求兼容，忽略 native 字段并保留隐藏名单
    expect(
      parseSubagents({
        mode: 'delegate',
        native: { model: 'sonnet', effort: 'medium' },
        delegate: { default: null },
        hiddenAgents: ['verify', ''],
      }),
    ).toEqual({ delegate: { default: null }, hiddenAgents: ['verify'] });
    // 旧 mode='native' 全量表单被拒绝，不能用它重置隐藏名单
    expect(
      parseSubagents({
        mode: 'native',
        native: { model: 'sonnet', effort: 'medium' },
        delegate: { default: null },
        hiddenAgents: ['verify', 'verify', ''],
      }),
    ).toBeNull();
    expect(
      parseSubagents({
        delegate: { default: null },
        hiddenAgents: 'not-an-array',
      }),
    ).toBeNull();
  });

  it('StateStore.inheritStageOrigins：按 planOrigins / handoffOrigins / sendOrigins 链式补登记并落盘', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-stage-origins-'));
    try {
      const file = path.join(dir, 'state-stage-origins.json');
      const a = '11111111-1111-4111-8111-111111111111';
      const b = '22222222-2222-4222-8222-222222222222';
      const c = '33333333-3333-4333-8333-333333333333';
      const d = '44444444-4444-4444-8444-444444444444';
      const e = '55555555-5555-4555-8555-555555555555';
      const other = '66666666-6666-4666-8666-666666666666';
      const mark = { target: 'skill:cosyee:ui-design', stage: 'struct' as const };
      fs.writeFileSync(
        file,
        JSON.stringify({
          skillOptSessions: { [a]: mark },
          planOrigins: { [b]: { sessionId: a } },
          handoffOrigins: { [c]: { sessionId: b } },
          sendOrigins: { [d]: { sessionId: c }, [e]: { sessionId: other } },
        }),
      );

      const store = openStore(file);
      expect(store.inheritStageOrigins()).toBe(3);
      expect(store.getSkillOptSession(b)).toEqual(mark);
      expect(store.getSkillOptSession(c)).toEqual(mark);
      expect(store.getSkillOptSession(d)).toEqual(mark);
      expect(store.getSkillOptSession(e)).toBeUndefined();
      // 幂等：再跑不再新增
      expect(store.inheritStageOrigins()).toBe(0);
      await store.idle();

      const reloaded = openStore(file);
      expect(reloaded.getSkillOptSession(b)).toEqual(mark);
      expect(reloaded.getSkillOptSession(c)).toEqual(mark);
      expect(reloaded.getSkillOptSession(d)).toEqual(mark);
      expect(reloaded.getSkillOptSession(e)).toBeUndefined();
    } finally {
      closeStores();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('StateStore persistence', () => {
  let file: string;
  beforeEach(() => {
    file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-state-')), 'state.json');
    fs.writeFileSync(file, JSON.stringify({ current: 'before' }));
  });
  afterEach(() => {
    vi.restoreAllMocks();
    closeStores();
    fs.rmSync(path.dirname(file), { recursive: true, force: true });
  });

  it('仅剩交接提醒也算会话残留，清理只删除指定会话的提醒', async () => {
    const store = openStore(file);
    store.state.handoffNotice = { first: 'r:0', second: 'r:1' };
    expect(store.hasSessionState('first')).toBe(true);
    expect(store.clearSessionState('first')).toBe(true);
    expect(store.state.handoffNotice).toEqual({ second: 'r:1' });
    expect(store.hasSessionState('first')).toBe(false);
    await store.idle();
  });

  it('boundSessionCount 只统计显式绑定，换绑和解绑立即生效', () => {
    const store = openStore(file);
    const sessions = store.state.accounts.sessions;
    store.state.unread.unbound = true;
    expect(store.boundSessionCount('default')).toBe(0);
    sessions.first = 'acc1';
    sessions.second = 'acc1';
    sessions.third = 'default';
    expect(store.boundSessionCount('acc1')).toBe(2);
    expect(store.boundSessionCount('default')).toBe(1);
    expect(store.boundSessionCount('acc2')).toBe(0);

    sessions.second = 'acc2';
    delete sessions.third;
    expect(store.boundSessionCount('acc1')).toBe(1);
    expect(store.boundSessionCount('acc2')).toBe(1);
    expect(store.boundSessionCount('default')).toBe(0);
  });

  it('boundSessionCount 保留已移除账号的历史绑定，随软删除、恢复、清理及重开更新', async () => {
    const store = openStore(file);
    const key = { family: 'claude', id: 'acc1' } as const;
    const account = { id: key.id, dir: path.join(store.dir, key.id), label: '', createdAt: 1 };
    store.accountDb.write([{ op: 'add', family: key.family, account }]);
    store.state.accounts.sessions.first = key.id;
    store.state.accounts.sessions.second = key.id;
    store.accountDb.write([{ op: 'remove', key, at: 2 }]);
    expect(store.boundSessionCount(key.id)).toBe(2);

    const pins = new Pins(store);
    const sessionStore = new SessionStore({ state: store, enginesFile: path.join(store.dir, 'engines-bound-count.json') });
    const trash = new Trash(store, new DotState(store), pins, Date.now, undefined, undefined, sessionStore);
    try {
      trash.softDelete('first', store.dir, '会话一');
      expect(store.state.accounts.sessions.first).toBe(key.id);
      expect(store.boundSessionCount(key.id)).toBe(1);
      trash.restore('first');
      expect(store.boundSessionCount(key.id)).toBe(2);
      expect(sessionStore.remove('second')).toBe(true);
      expect(store.boundSessionCount(key.id)).toBe(1);
    } finally {
      pins.dispose();
      await store.idle();
    }
    store.closeAccounts();
    const reloaded = openStore(file);
    expect(reloaded.state.accounts.sessions).toEqual({ first: key.id });
    expect(reloaded.boundSessionCount(key.id)).toBe(1);
  });

  it('读盘只保留字符串交接提醒编号，丢弃损坏值', () => {
    fs.writeFileSync(file, JSON.stringify({ handoffNotice: { valid: 'record:1', number: 1, flag: true, empty: null, list: [], bad: {} } }));
    expect(openStore(file).state.handoffNotice).toEqual({ valid: 'record:1' });
  });

  it('F01 retries EBUSY', () => {
    vi.spyOn(fs, 'readFileSync').mockImplementationOnce(() => { throw Object.assign(new Error(), { code: 'EBUSY' }); });
    expect(openStore(file).state.current).toBe('before');
  });

  it('F01 blocks overwrite after persistent EPERM', async () => {
    const read = vi.spyOn(fs, 'readFileSync').mockImplementation(() => { throw Object.assign(new Error(), { code: 'EPERM' }); });
    const store = openStore(file);
    read.mockRestore();
    store.save();
    await store.idle().catch(() => {});
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).current).toBe('before');
  });

  it('F01 preserves corrupt JSON', async () => {
    fs.writeFileSync(file, '{broken');
    const store = openStore(file);
    store.save();
    await expect(store.idle()).rejects.toThrow('禁止覆盖');
    expect(fs.readFileSync(file, 'utf8')).toBe('{broken');
    expect(() => store.accountDb).toThrow();
    const backup = fs.readdirSync(store.dir).find(n => n.startsWith('state.json.corrupt-'));
    expect(backup).toBeDefined();
    expect(fs.readFileSync(path.join(store.dir, backup!), 'utf8')).toBe('{broken');
  });

  it('F02 retries ENOSPC with latest revision', async () => {
    const store = openStore(file);
    vi.spyOn(fs.promises, 'writeFile').mockImplementationOnce(async () => {
      store.state.current = 'after';
      throw new Error('ENOSPC');
    });
    store.save();
    await store.idle();
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).current).toBe('after');
  });

  it('F02 saves changes queued during a write', async () => {
    const store = openStore(file);
    const write = fs.promises.writeFile;
    vi.spyOn(fs.promises, 'writeFile').mockImplementationOnce(async (...args) => {
      store.state.current = 'queued';
      store.save();
      await write(...args);
    });
    store.save();
    await store.idle();
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).current).toBe('queued');
  });

  it('F02 reports exhausted retries and recovers', async () => {
    const store = openStore(file);
    const write = vi.spyOn(fs.promises, 'writeFile').mockRejectedValue(new Error('ENOSPC'));
    store.save();
    await expect(store.idle()).rejects.toThrow('ENOSPC');
    expect(store).toMatchObject({ dirty: true, lastSaveError: expect.any(Error) });
    expect(write.mock.calls.length).toBeGreaterThan(1);
    write.mockRestore();
    store.save();
    await store.idle();
    expect(store).toMatchObject({ dirty: false, lastSaveError: null });
  });
});

describe('Pi 动态思考强度状态清洗与恢复', () => {
  it('保留 Pi 动态 effort（含 none/minimal/自定义安全值）与额度快照，保留 Codex 扩展档位并丢弃非法值', async () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-pi-effort-')), 'state.json');
    const sid = '11111111-1111-4111-8111-111111111111';
    const sid2 = '22222222-2222-4222-8222-222222222222';
    try {
      fs.writeFileSync(file, JSON.stringify({
        engineConfigs: {
          'pi:acc1': { engine: 'pi', model: 'provider/model', effort: 'custom-1' },
          'pi:': { engine: 'pi', model: 'provider/model', effort: 'none' },
          'pi:acc2': { engine: 'pi', model: 'provider/model', effort: 'bad value' },
          'codex:acc1': { engine: 'codex', model: 'm', effort: 'none' },
          'codex:acc2': { engine: 'codex', model: 'm', effort: 'persistent' },
          'codex:acc3': { engine: 'codex', model: 'm', effort: 'bogus' },
          'agy:acc1': { engine: 'agy', model: 'm', effort: 'none' },
        },
        sessionConfigs: {
          [sid]: { engine: 'pi', model: 'provider/model', effort: 'minimal', permissionMode: 'plan' },
          [sid2]: { engine: 'pi', model: 'provider/model', effort: 'bad value' },
          '33333333-3333-4333-8333-333333333333': { engine: 'codex', model: 'm', effort: 'none' },
          '44444444-4444-4444-8444-444444444444': { engine: 'agy', model: 'm', effort: 'none' },
        },
        handoffPrefs: {
          'pi:default': {
            organize: { account: 'default', model: 'provider/model', effort: 'custom-2' },
            target: { account: 'default', model: 'provider/model', effort: 'none' },
          },
          'codex:default': {
            organize: { account: 'default', model: 'provider/model', effort: 'persistent' },
            target: { account: 'default', model: 'provider/model', effort: 'none' },
          },
          default: {
            organize: { account: 'default', model: 'opus', effort: 'max' },
            target: { account: 'default', model: 'sonnet', effort: 'none' },
          },
        },
        stops: {
          [sid]: {
            kind: 'rate_limit', reason: 'limit', attempts: 0, state: 'compacting', at: 1,
            quotaCompact: {
              phase: 'compacting', target: { account: 'b', model: 'provider/compact' }, originalAccount: 'a',
              originalBinding: { kind: 'engine', binding: { engine: 'pi', nativeId: 'native' } },
              originalConfig: { engine: 'pi', model: 'provider/model', effort: 'custom-3' },
            },
          },
        },
      }));
      const store = openStore(file);
      expect(store.state.engineConfigs?.['pi:acc1']).toMatchObject({ effort: 'custom-1' });
      expect(store.state.engineConfigs?.['pi:']).toMatchObject({ effort: 'none' });
      expect(store.state.engineConfigs?.['pi:acc2']).toBeUndefined();
      expect(store.state.engineConfigs?.['codex:acc1']).toMatchObject({ effort: 'none' });
      expect(store.state.engineConfigs?.['codex:acc2']).toMatchObject({ effort: 'persistent' });
      expect(store.state.engineConfigs?.['codex:acc3']).toBeUndefined();
      expect(store.state.engineConfigs?.['agy:acc1']).toBeUndefined();
      expect(store.state.sessionConfigs[sid]).toMatchObject({ engine: 'pi', effort: 'minimal', permissionMode: 'plan' });
      expect(store.state.sessionConfigs[sid2]).toBeUndefined();
      expect(store.state.sessionConfigs['33333333-3333-4333-8333-333333333333']).toMatchObject({ engine: 'codex', effort: 'none' });
      expect(store.state.sessionConfigs['44444444-4444-4444-8444-444444444444']).toBeUndefined();
      expect(store.state.handoffPrefs['pi:default']?.organize.effort).toBe('custom-2');
      expect(store.state.handoffPrefs['pi:default']?.target.effort).toBe('none');
      expect(store.state.handoffPrefs['codex:default']?.organize.effort).toBe('persistent');
      expect(store.state.handoffPrefs['codex:default']?.target.effort).toBe('none');
      expect(store.state.handoffPrefs.default?.organize.effort).toBe('max');
      expect(store.state.handoffPrefs.default?.target.effort).toBeUndefined();
      expect(store.state.stops[sid]?.quotaCompact?.originalConfig.effort).toBe('custom-3');
      await store.idle();
      closeStores();
      const reloaded = openStore(file);
      expect(reloaded.state.sessionConfigs[sid]?.effort).toBe('minimal');
      expect(reloaded.state.stops[sid]?.quotaCompact?.originalConfig.effort).toBe('custom-3');
    } finally {
      closeStores();
      fs.rmSync(path.dirname(file), { recursive: true, force: true });
    }
  });
});
