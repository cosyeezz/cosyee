import { randomUUID } from 'node:crypto';
import { copyFile, readFile, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { EngineEvent, EngineQueueItem } from '@cosyee/shared';
import { fault, type DriverEvent, type NativeSessionRef } from '../contract.js';
import { fixture } from './fake-adapter.js';
import { migrateQuota, QuotaMigrationError, type QuotaMigration } from './quotaMigration.js';
import { Session } from './session.js';
import type { RecordData } from './store.js';

const a = { machine: 'local', type: 'scripted', accountId: 'a' };
const b = { ...a, accountId: 'b' };
const original = { kind: 'session', id: 'first', extra: { agent: 'first', pendingSummary: '旧摘要' } };
const stop = { kind: 'rate_limit', state: 'compacting', at: 200, attempts: 3 };
const journal = JSON.stringify({ original: { account: a, native: original }, target: { account: 'b', model: 'two' } });
const held: EngineQueueItem = {
  messageId: 'held', content: [{ type: 'text', text: '暂存' }], mode: 'queue', at: 9, heldReason: 'compact', state: 'held',
};

const hosts: ReturnType<typeof fixture>[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const f of hosts.splice(0)) await f.dispose();
});

function file() {
  const dir = process.env.COSYEE_HOME!;
  expect(basename(dir)).toMatch(/^cosyee-/);
  return join(dir, 'cosyee-migration-' + randomUUID());
}

function host(database = ':memory:') {
  const events: EngineEvent[] = [];
  const f = fixture(true, { database, onEvent: (_, event) => events.push(event) });
  hosts.push(f);
  const drivers: ((event: DriverEvent) => void)[] = [];
  const create = f.adapter.createDriver.bind(f.adapter);
  f.adapter.createDriver = async ctx => {
    const driver = await create(ctx);
    const start = driver.start.bind(driver);
    driver.start = async (spec, emit) => {
      drivers.push(emit);
      return start(spec, emit);
    };
    return driver;
  };
  const { store } = f.registry;
  function seed(patch: Partial<RecordData> = {}, legacy = false) {
    const data: RecordData = {
      sessionId: 's', account: a, cwd: join(f.cwd, '项目 A'), kind: 'chat', revision: 7,
      createdAt: 1, lastActiveAt: 5, model: 'one', effort: 'high', native: original,
      systemPrompt: '原提示', title: '标题', unattended: true, parent: { sessionId: 'parent', taskId: 'task' },
      resources: { tools: { only: ['Read'] }, skills: { demo: 'off' }, mcp: { remove: ['demo'] } },
      ...patch,
    };
    store.save(data);
    store.writeStop(data.sessionId, stop, stop.at);
    if (!legacy) store.writeQuotaJournal(data.sessionId, journal);
    return f.registry.localSession(data.sessionId)!;
  }
  return { ...f, store, drivers, seed, events, gate: f.registry.gate };
}

function request(s: Session, mode: QuotaMigration['mode'] = 'out', options: Partial<QuotaMigration> = {}): QuotaMigration {
  return {
    mode, expected: { epoch: s.stream.epoch, record: structuredClone(s.record), live: s.live, journal },
    to: mode === 'out' ? { ...b } : { ...a },
    patch: mode === 'out' ? { model: 'two', effort: null } : { model: 'one', effort: 'high' },
    signal: new AbortController().signal, owns: () => true, ...options,
  };
}

function latch() {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { wait, release };
}

function released(f: ReturnType<typeof host>) {
  expect(f.gate.holders(a)).toEqual([]);
  expect(f.gate.holders(b)).toEqual([]);
  expect(f.requests).toEqual([]);
}

function unchanged(s: Session, before: RecordData) {
  expect(s.record).toStrictEqual(before);
  expect(s.store.get(s.sessionId)).toEqual(before);
  expect(s.store.readStop(s.sessionId)).toEqual(stop);
  expect(s.store.readQuotaState(s.sessionId)).toEqual({ value: journal, quarantine: undefined });
}

async function failure(pending: ReturnType<typeof migrateQuota>, code: string) {
  const result = await pending.catch((error: unknown) => error);
  expect(result).toBeInstanceOf(QuotaMigrationError);
  if (!(result instanceof QuotaMigrationError)) throw new Error('未上报隔离');
  expect(result).toMatchObject({ code, quarantine: true });
  return result;
}

describe('额度历史迁移', () => {
  it('停稳后使用最后一次 native，切出和切回都保留新引用、配置、队列和两个账号的文件', async () => {
    const f = host(file());
    f.store.enqueue('s', held);
    const s = f.seed();
    const before = structuredClone(s.record);
    const from = file();
    const temporary = file();
    const restored = file();
    await writeFile(from, '原历史');
    const last = { kind: 'session', id: 'closed', extra: { agent: 'out', pendingSummary: '退出摘要' } };
    const compacted = { kind: 'session', id: 'compact', extra: { agent: 'new', detail: { version: 2 } } };
    const copied = vi.fn(async (m: { native: NativeSessionRef; from: string; to: string; cwd: string }) => {
      expect(f.gate.holders(a)).toEqual([{ label: '迁移会话', sessionId: undefined }]);
      expect(f.gate.holders(b)).toEqual(f.gate.holders(a));
      expect(s.live).toBeUndefined();
      await copyFile(m.from === 'a' ? from : temporary, m.to === 'b' ? temporary : restored);
      return { kind: m.native.kind, id: m.to + '-copy', extra: { moved: m.to } };
    });
    f.adapter.migrate = copied;
    await s.start();
    s.paths = { toGuest: path => path, toHost: path => path };
    vi.spyOn(f.registry.placement, 'egress').mockImplementation(ref => ({
      mode: 'direct', state: 'ok', label: ref.accountId,
    }));
    const closing = f.holdClose('s');
    const changes: unknown[] = [];
    f.registry.watch(change => {
      if (change.kind === 'session') changes.push([change.info.account, s.current.settings, f.store.get('s')?.account]);
    });
    const out = migrateQuota(s, request(s));
    await closing.entered;
    try {
      expect(copied).not.toHaveBeenCalled();
      f.drivers[0]({ kind: 'native', data: last });
    } finally { closing.release(); }
    const result = await out;
    expect(copied).toHaveBeenNthCalledWith(1, { from: 'a', to: 'b', cwd: before.cwd, native: last });
    expect(result).toEqual({ kind: 'session', id: 'b-copy', extra: { ...last.extra, moved: 'b' } });
    expect(await readFile(temporary, 'utf8')).toBe('原历史');
    expect(f.drivers).toHaveLength(1);
    expect(s.live).toBeUndefined();
    expect(s.paths).toBeUndefined();
    expect(s.current.egress?.label).toBe('b');
    expect(s.record).toEqual({ ...before, account: b, native: result, model: 'two', effort: undefined, revision: 8 });
    expect(f.store.get('s')).toEqual(s.record);
    expect(changes.at(-1)).toEqual([b, { revision: 8, model: 'two', effort: null }, b]);
    result!.extra!.agent = '不能修改记录';
    expect(s.record.native?.extra?.agent).toBe('out');
    released(f);

    // 由后续压缩调用方受控启动、停止。回程以临时进程最新回报为准，不能复用旧摘要。
    await s.start();
    f.drivers[1]({ kind: 'native', data: compacted });
    await writeFile(temporary, '压缩后');
    await s.stop();
    const back = await migrateQuota(s, request(s, 'back'));
    expect(copied).toHaveBeenNthCalledWith(2, { from: 'b', to: 'a', cwd: before.cwd, native: compacted });
    expect(back).toEqual({ kind: 'session', id: 'a-copy', extra: { ...compacted.extra, moved: 'a' } });
    expect(await readFile(from, 'utf8')).toBe('原历史');
    expect(await readFile(temporary, 'utf8')).toBe('压缩后');
    expect(await readFile(restored, 'utf8')).toBe('压缩后');
    for (const emit of f.drivers) emit({ kind: 'native', data: original });
    unchanged(s, { ...before, paths: undefined, native: back, revision: 9 });
    expect(changes.at(-1)).toEqual([a, { revision: 9, model: 'one', effort: 'high' }, a]);
    expect(s.current.egress?.label).toBe('a');
    expect(f.drivers).toHaveLength(2);
    expect(s.current.queue).toEqual([held]);
    expect(f.store.pending('s')).toEqual([held]);
    expect(f.events.filter(e => e.kind === 'settings' || e.kind === 'egress').map(e => e.kind))
      .toEqual(['settings', 'egress', 'settings', 'egress']);
    released(f);
  });

  it('文件库重开仅反迁实际临时历史，不预热、不启动、不排空同账号的另一会话', async () => {
    const db = file();
    const old = host(db);
    const initial = old.seed();
    const files = { a: file(), b: file() };
    await writeFile(files.a, '初始');
    old.adapter.migrate = async ({ native }) => {
      await copyFile(files.a, files.b);
      return { ...native, id: 'temporary' };
    };
    await migrateQuota(initial, request(initial));
    const latest = { kind: 'thread', id: 'latest', extra: { path: 'current' } };
    old.store.save({ ...initial.record, native: latest });
    await writeFile(files.b, '磁盘上最后版本');
    await old.dispose();

    const f = host(db);
    const other = f.seed({ sessionId: 'other', account: b });
    const running = await other.start();
    const close = vi.spyOn(running, 'close');
    const place = f.registry.placement;
    const prepare = vi.spyOn(place, 'prepare');
    const driver = vi.spyOn(place, 'driver');
    const site = vi.spyOn(f.adapter, 'site');
    const create = vi.spyOn(f.adapter, 'createDriver');
    const exclusive = vi.spyOn(f.gate, 'exclusive');
    const s = f.registry.localSession('s')!;
    const migrate = vi.fn(async ({ native }: { native: NativeSessionRef }) => {
      await copyFile(files.b, files.a);
      return { ...native, id: 'recovered' };
    });
    f.adapter.migrate = migrate;
    const recovered = await migrateQuota(s, request(s, 'cold'));
    expect(migrate).toHaveBeenCalledWith({ native: latest, from: 'b', to: 'a', cwd: s.record.cwd });
    expect(recovered).toEqual({ ...latest, id: 'recovered' });
    expect(await readFile(files.a, 'utf8')).toBe('磁盘上最后版本');
    expect(await readFile(files.b, 'utf8')).toBe('磁盘上最后版本');
    expect(s.record).toMatchObject({ native: recovered, account: a, model: 'one', effort: 'high' });
    expect(s.live).toBeUndefined();
    expect(other.live).toBe(running);
    for (const op of [prepare, driver, site, create, close, exclusive]) expect(op).not.toHaveBeenCalled();
    expect(f.drivers).toHaveLength(1);
    expect(f.gate.holders(b)).toEqual([{ label: '引擎会话', sessionId: 'other' }]);
    await other.stop();
    released(f);
    await f.dispose();
    const reopened = host(db);
    const saved = reopened.registry.localSession('s')!;
    unchanged(saved, s.record);
    expect(reopened.drivers).toEqual([]);
  });

  it.each(['uuid', 'file', 'thread', 'acp', 'session'])('%s 只把原生引用和历史位置交给适配器', async kind => {
    const f = host();
    const native = { kind, id: kind === 'file' ? 'id.jsonl' : 'id', extra: { custom: { value: 1 } } };
    const s = f.seed({ native });
    const old = s.record;
    f.adapter.migrate = async m => {
      expect(m).toStrictEqual({ native, cwd: old.cwd, from: 'a', to: 'b' });
      m.native.id = 'mutated';
      m.native.extra!.custom = 'mutated';
      return { kind, id: 'new' };
    };
    const next = await migrateQuota(s, request(s, 'out', { patch: undefined }));
    expect(old.native).toEqual(native);
    expect(next).toEqual({ ...native, id: 'new' });
    expect(s.record).toEqual({ ...old, native: next, account: b, revision: 8 });
    released(f);
  });

  it('没有 native 仍受双闸及账号检查约束，不要求复制能力、不生成引用', async () => {
    const f = host();
    const s = f.seed({ native: undefined, resources: undefined });
    delete f.adapter.migrate;
    const enter = vi.spyOn(f.gate, 'enter');
    const accounts = vi.spyOn(f.adapter, 'accounts');
    expect(await migrateQuota(s, request(s))).toBeUndefined();
    expect(s.record).not.toHaveProperty('native');
    expect(s.record).not.toHaveProperty('resources');
    expect(s.record.account).toEqual(b);
    expect(f.store.get('s')).toStrictEqual(s.record);
    expect(enter.mock.calls.map(([ref]) => ref)).toEqual([a, b]);
    expect(accounts).toHaveBeenCalledTimes(1);
    expect(f.drivers).toEqual([]);
    released(f);
  });

  it('普通 configure 换号继续验证启动，新账号的驱动保持运行', async () => {
    const f = host();
    const s = f.seed();
    const prepare = vi.spyOn(f.registry.placement, 'prepare');
    const migrate = vi.spyOn(f.adapter, 'migrate');
    const result = await s.configure({ account: b, title: '普通换号' });
    expect(prepare).toHaveBeenCalledWith(b);
    expect(migrate).toHaveBeenCalledWith({ native: original, from: 'a', to: 'b', cwd: s.record.cwd });
    expect(result).toMatchObject({ revision: 8, fields: { account: { effective: 'now', actual: 'b' } } });
    expect(s.record.title).toBe('普通换号');
    expect(s.live).toBeDefined();
    expect(f.drivers).toHaveLength(1);
    expect(f.gate.holders(b)).toEqual([{ label: '引擎会话', sessionId: 's' }]);
  });
});

describe('绑定、原件和能力校验', () => {
  it.each([
    ['机器', { ...b, machine: 'other' }],
    ['引擎', { ...b, type: 'other' }],
    ['空账号', { ...b, accountId: '  ' }],
    ['同账号', a],
    ['夹带登录资料', { ...b, auth: 'private' }],
  ] as const)('拒绝目的端不完整或错配的%s', async (_, to) => {
    const f = host();
    const s = f.seed();
    const before = structuredClone(s.record);
    const enter = vi.spyOn(f.gate, 'enter');
    await failure(migrateQuota(s, request(s, 'out', { to })), 'INVALID_ARGUMENT');
    expect(enter).not.toHaveBeenCalled();
    unchanged(s, before);
  });

  it.each(['type', 'machine', 'accountId'] as const)('真实来源的 %s 必须与预期一致且在本机同引擎', async key => {
    const f = host();
    const s = f.seed();
    const op = request(s);
    op.expected.record.account[key] = 'other';
    await failure(migrateQuota(s, op), key === 'accountId' ? 'CONFLICT' : 'INVALID_ARGUMENT');
    expect(s.record.account).toEqual(a);
    released(f);
  });

  it('拒绝其它会话、旧 epoch、错误 cwd、配置、原生引用或不匹配的原件', async () => {
    const f = host();
    const s = f.seed();
    const other = f.seed({ sessionId: 'other' });
    const before = structuredClone(s.record);
    const migrate = vi.spyOn(f.adapter, 'migrate');
    await failure(migrateQuota(s, request(other)), 'INVALID_ARGUMENT');
    const op = request(s);
    op.expected.epoch = other.stream.epoch;
    await failure(migrateQuota(s, op), 'CONFLICT');
    for (const patch of [{ cwd: 'changed' }, { resources: {} }, { native: { ...original, extra: {} } }]) {
      const input = request(s);
      Object.assign(input.expected.record, patch);
      await failure(migrateQuota(s, input), 'CONFLICT');
    }
    for (const raw of [null, '', journal + ' ']) {
      const input = request(s);
      input.expected.journal = raw;
      await failure(migrateQuota(s, input), raw ? 'CONFLICT' : 'INVALID_ARGUMENT');
    }
    expect(migrate).not.toHaveBeenCalled();
    unchanged(s, before);
    released(f);
  });

  it('仅冷反迁接受宿主已核实的无原文旧库，空缺或隔离不能冒充旧库', async () => {
    const f = host();
    const modern = f.seed({ account: b });
    const wrong = request(modern, 'cold');
    wrong.expected.journal = null;
    await failure(migrateQuota(modern, wrong), 'CONFLICT');
    const s = f.seed({ sessionId: 'legacy', account: b }, true);
    const op = request(s, 'cold');
    op.expected.journal = null;
    await failure(migrateQuota(s, request(s, 'cold')), 'CONFLICT');
    const back = request(s, 'back');
    back.expected.journal = null;
    await failure(migrateQuota(s, back), 'INVALID_ARGUMENT');
    await migrateQuota(s, op);
    expect(s.record.account).toEqual(a);
    expect(f.store.readQuotaState('legacy')).toBeUndefined();
    const quarantined = f.seed({ sessionId: 'quarantined', account: b }, true);
    f.store.quarantineQuotaSession(quarantined.sessionId);
    const blocked = request(quarantined, 'cold');
    blocked.expected.journal = null;
    await failure(migrateQuota(quarantined, blocked), 'CONFLICT');
    expect(f.drivers).toHaveLength(0);
    released(f);
  });

  it('拒绝未知配置字段及非法模型和强度，旧绑定和资源不能由覆盖项替换', async () => {
    const f = host();
    const s = f.seed();
    const before = structuredClone(s.record);
    const overrides = [
      { model: 'two', title: 'changed' }, { model: 'two', resources: {} }, { effort: 'low', native: original },
      { effort: 'low', account: a }, { model: 'two', cwd: 'other' }, { model: '' }, { effort: ' ' },
    ];
    for (const patch of overrides) {
      await failure(migrateQuota(s, request(s, 'out', { patch })), 'INVALID_ARGUMENT');
    }
    unchanged(s, before);
    released(f);
  });

  it('缺失工作目录不借用停止记录里的路径，明确覆盖强度时只改强度', async () => {
    const f = host();
    const invalid = f.seed({ cwd: ' ' });
    await failure(migrateQuota(invalid, request(invalid)), 'INVALID_ARGUMENT');
    const s = f.seed({ sessionId: 'effort', resources: {} });
    await migrateQuota(s, request(s, 'out', { patch: { effort: 'low' } }));
    expect(s.record).toMatchObject({ model: 'one', effort: 'low', resources: {} });
    expect(f.store.get(s.sessionId)).toEqual(s.record);
    released(f);
  });

  it.each(['back', 'cold'] as const)('%s 遇到意外活句柄不代停、不复制', async mode => {
    const f = host();
    const s = f.seed({ account: b });
    const live = await s.start();
    const close = vi.spyOn(live, 'close');
    const migrate = vi.spyOn(f.adapter, 'migrate');
    await failure(migrateQuota(s, request(s, mode)), 'CONFLICT');
    expect(s.live).toBe(live);
    expect(close).not.toHaveBeenCalled();
    expect(migrate).not.toHaveBeenCalled();
    expect(f.gate.holders(b)).toHaveLength(1);
  });

  it('旧句柄的请求不能停掉同一会话后来拉起的驱动', async () => {
    const f = host();
    const s = f.seed();
    await s.start();
    const op = request(s);
    await s.stop();
    const live = await s.start();
    const close = vi.spyOn(live, 'close');
    await failure(migrateQuota(s, op), 'CONFLICT');
    expect(close).not.toHaveBeenCalled();
    expect(s.live).toBe(live);
  });

  it('已占账号但启动尚未返回句柄，不能按冷会话迁移', async () => {
    const f = host();
    const s = f.seed();
    const entered = latch();
    const done = latch();
    const accounts = await f.adapter.accounts();
    vi.spyOn(f.adapter, 'accounts').mockImplementationOnce(async () => {
      entered.release();
      await done.wait;
      return accounts;
    });
    const starting = s.start();
    await entered.wait;
    try {
      expect(s.owns(a)).toBe(true);
      expect(s.live).toBeUndefined();
      await failure(migrateQuota(s, request(s)), 'CONFLICT');
    } finally {
      done.release();
      await starting;
    }
    expect(s.record.account).toEqual(a);
  });

  it('存在原生历史而适配器缺少迁移能力时保留原进程', async () => {
    const f = host();
    const s = f.seed();
    const live = await s.start();
    const before = structuredClone(s.record);
    delete f.adapter.migrate;
    await failure(migrateQuota(s, request(s)), 'UNSUPPORTED');
    expect(s.live).toBe(live);
    unchanged(s, before);
  });

  it.each([
    ['切出目标不存在', 'out', 'b', 'missing'],
    ['反迁源已删除', 'cold', 'b', 'missing'],
    ['反迁原账号已删除', 'back', 'a', 'missing'],
    ['临时登录失效', 'cold', 'b', 'auth-required'],
    ['原账号停用', 'back', 'a', 'disabled'],
    ['临时账号尚未就绪', 'out', 'b', 'unknown'],
  ] as const)('%s 时不伪造绑定，不回退默认号', async (_, mode, id, state) => {
    const f = host();
    const s = f.seed({ account: mode === 'out' ? a : b });
    const before = structuredClone(s.record);
    const accounts = await f.adapter.accounts();
    f.adapter.accounts = async () => accounts.filter(info => info.ref.accountId !== id || state !== 'missing')
      .map(info => info.ref.accountId === id && state !== 'missing' ? { ...info, state } : info);
    const migrate = vi.spyOn(f.adapter, 'migrate');
    const fallback = vi.spyOn(f.adapter, 'defaultAccount');
    await failure(migrateQuota(s, request(s, mode)), state === 'missing' ? 'ACCOUNT_NOT_FOUND' : 'ACCOUNT_UNAVAILABLE');
    expect(migrate).not.toHaveBeenCalled();
    expect(fallback).not.toHaveBeenCalled();
    unchanged(s, before);
    released(f);
  });

  it('账号列表中同 id 的另一台机器或另一引擎不能代替本机账号', async () => {
    const f = host();
    const s = f.seed();
    const before = structuredClone(s.record);
    const accounts = await f.adapter.accounts();
    for (const ref of [{ ...b, machine: 'wrong' }, { ...b, type: 'wrong' }]) {
      f.adapter.accounts = async () => [accounts[0], { ...accounts[1], ref }];
      await failure(migrateQuota(s, request(s)), 'ACCOUNT_NOT_FOUND');
    }
    unchanged(s, before);
    released(f);
  });
});

describe('失败证据与回滚', () => {
  it('适配器写了部分文件再抛错，旧绑定、原历史、部分副本和原文都可核查', async () => {
    const f = host(file());
    const s = f.seed({ account: b });
    const before = structuredClone(s.record);
    const src = file();
    const dest = file();
    await writeFile(src, '临时历史');
    f.adapter.migrate = async m => {
      await copyFile(src, dest);
      m.native.extra!.agent = '写坏的参数';
      throw fault('SESSION_NOT_FOUND', '不应外露的路径');
    };
    const error = await failure(migrateQuota(s, request(s, 'cold')), 'SESSION_NOT_FOUND');
    expect(error).toMatchObject({ stage: 'migrate', committed: false, migrated: undefined });
    expect(JSON.stringify(error)).not.toContain('不应外露');
    expect(await readFile(src, 'utf8')).toEqual('临时历史');
    expect(await readFile(dest, 'utf8')).toEqual('临时历史');
    unchanged(s, before);
    expect(f.events).toEqual([]);
    released(f);
  });

  it.each([
    { kind: '', id: 'new' },
    { kind: 'thread', id: ' ' },
    { kind: 'thread', id: 'new', extra: { nested: { access_token: '禁止落盘' } } },
    { kind: 'thread', id: 'new', extra: { bad: Number.NaN } },
  ])('拒绝无效或夹带凭据的原生结果 %#', async native => {
    const f = host();
    const s = f.seed();
    const before = structuredClone(s.record);
    f.adapter.migrate = async () => native;
    const save = vi.spyOn(f.store, 'save');
    const error = await failure(migrateQuota(s, request(s)), 'INVALID_ARGUMENT');
    expect(error.migrated).toBeUndefined();
    expect(save).not.toHaveBeenCalled();
    unchanged(s, before);
    released(f);
  });

  it('原生附加数据不是对象时不得按数字键写入', async () => {
    const f = host();
    const s = f.seed();
    const before = structuredClone(s.record);
    const bad: NativeSessionRef = { kind: 'session', id: 'copy' };
    Object.assign(bad, { extra: ['value'] });
    f.adapter.migrate = async () => bad;
    await failure(migrateQuota(s, request(s)), 'INVALID_ARGUMENT');
    unchanged(s, before);
  });

  it.each(['写后异常', '没有实际写入', '写入中取消'] as const)('%s 回滚，保留旧回调隔离和新引用证据', async reason => {
    const f = host(file());
    const s = f.seed();
    await s.start();
    const before = structuredClone(s.record);
    const controller = new AbortController();
    const copied = { ...original, id: 'private-copy' };
    f.adapter.migrate = async () => copied;
    const save = f.store.save.bind(f.store);
    vi.spyOn(f.store, 'save').mockImplementation(row => {
      if (reason === '没有实际写入') return;
      save(row);
      if (reason === '写后异常') throw new Error('private-failure');
      controller.abort();
    });
    const code = reason === '写后异常' ? 'INTERNAL' : reason === '写入中取消' ? 'CANCELLED' : 'CONFLICT';
    const error = await failure(migrateQuota(s, request(s, 'out', { signal: controller.signal })), code);
    expect(error).toMatchObject({ stage: 'save', committed: false, migrated: copied });
    expect(JSON.stringify(error)).not.toContain('private');
    expect(f.events.filter(e => e.kind === 'settings' || e.kind === 'egress')).toEqual([]);
    f.drivers[0]({ kind: 'native', data: { kind: 'session', id: 'late' } });
    unchanged(s, before);
    expect(s.live).toBeUndefined();
    released(f);
  });

  it('原进程关闭未确认，保留旧句柄和它的正常回报，不能继续复制', async () => {
    const f = host();
    const s = f.seed();
    const live = await s.start();
    const migrate = vi.spyOn(f.adapter, 'migrate');
    vi.spyOn(live, 'close').mockRejectedValueOnce(new Error('未退出'));
    const error = await failure(migrateQuota(s, request(s)), 'INTERNAL');
    expect(error.stage).toBe('stop');
    expect(migrate).not.toHaveBeenCalled();
    expect(s.live).toBe(live);
    const latest = { kind: 'session', id: 'after' };
    f.drivers[0]({ kind: 'native', data: latest });
    expect(f.store.get('s')).toMatchObject({ account: a, native: latest });
    await s.stop();
    released(f);
  });

  it.each(['settings', 'egress'] as const)('%s 通知重入后不再发布旧会话变更，不回写旧快照', async kind => {
    const f = host();
    const s = f.seed({ account: b });
    const changes = vi.fn();
    f.registry.watch(changes);
    const copied = { ...original, id: 'copied' };
    f.adapter.migrate = async () => copied;
    let owned = true;
    const observed: string[] = [];
    f.registry.options.onEvent = (_, event) => {
      observed.push(event.kind);
      if (event.kind === kind) owned = false;
    };
    const error = await failure(migrateQuota(s, request(s, 'back', { owns: () => owned })), 'CONFLICT');
    expect(error).toMatchObject({ stage: 'notify', committed: true, migrated: copied });
    expect(changes).not.toHaveBeenCalled();
    expect(observed).toEqual(kind === 'settings' ? ['settings'] : ['settings', 'egress']);
    expect(s.record).toMatchObject({ account: a, native: copied });
    expect(f.store.get('s')).toEqual(s.record);
    expect(f.store.readQuotaState('s')?.value).toBe(journal);
    released(f);
  });
});

describe('异步失效与排空', () => {
  it.each(['turn', 'request', 'compaction', 'background'] as const)('%s 仍在运行时不能借号', async activity => {
    const f = host();
    const s = f.seed();
    const live = await s.start();
    const emit = f.drivers[0];
    if (activity === 'turn') emit({ kind: 'turn.start', data: {
      turnId: 'active', startedAt: 5, startedBy: 'engine', messageIds: [],
    } });
    if (activity === 'request') emit({ kind: 'request', data: { kind: 'plan', requestId: 'r', plan: 'plan', at: 5 } });
    if (activity === 'compaction') emit({ kind: 'compaction', data: { phase: 'running', trigger: 'manual' } });
    if (activity === 'background') emit({ kind: 'background', data: { tasks: [{ taskId: 't', state: 'running' }] } });
    await failure(migrateQuota(s, request(s)), 'CONFLICT');
    expect(s.live).toBe(live);
    expect(s.record.account).toEqual(a);
  });

  it('未登记的同 id 句柄、临时会话和缺行均不得创建替身记录', async () => {
    const f = host();
    const s = f.seed();
    const ghost = new Session(s.engine, structuredClone(s.record));
    await failure(migrateQuota(ghost, request(ghost)), 'CONFLICT');
    const ephemeral = f.registry.add(s.engine, {
      sessionId: 'temporary', account: a, cwd: s.record.cwd, model: 'one', ephemeral: true,
    });
    await failure(migrateQuota(ephemeral, request(ephemeral)), 'INVALID_ARGUMENT');
    expect(f.store.get(ephemeral.sessionId)).toBeUndefined();
    const op = request(s);
    f.store.remove('s');
    await failure(migrateQuota(s, op), 'CONFLICT');
    expect(f.store.get('s')).toBeUndefined();
    released(f);
  });

  it('关闭尚在等待时取消，等进程确实退出再返回，不进迁移闸门', async () => {
    const f = host();
    const s = f.seed();
    await s.start();
    const before = structuredClone(s.record);
    const enter = vi.spyOn(f.gate, 'enter');
    const closing = f.holdClose('s');
    const controller = new AbortController();
    const pending = migrateQuota(s, request(s, 'out', { signal: controller.signal }));
    await closing.entered;
    try {
      controller.abort();
      expect(f.gate.holders(a)).toHaveLength(1);
    } finally { closing.release(); }
    await failure(pending, 'CANCELLED');
    expect(enter).not.toHaveBeenCalled();
    unchanged(s, before);
    released(f);
  });

  it('等待第二闸时来源被排空，闸门拒绝旧操作', async () => {
    const f = host();
    const s = f.seed();
    const target = latch();
    const blocked = latch();
    const exclusive = f.gate.exclusive(b, '测试换号', async () => {
      blocked.release();
      await target.wait;
    });
    await blocked.wait;
    const migrate = vi.spyOn(f.adapter, 'migrate');
    const op = migrateQuota(s, request(s));
    try {
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(f.gate.holders(a)).toHaveLength(1);
      await f.gate.exclusive(a, '来源排空', async () => {});
    } finally {
      target.release();
      await exclusive;
    }
    await failure(op, 'ACCOUNT_UNAVAILABLE');
    expect(migrate).not.toHaveBeenCalled();
    released(f);
  });

  it('等闸期间被抢占，放行后不再查询账号', async () => {
    const f = host();
    const s = f.seed();
    const hold = latch();
    const blocked = latch();
    const exclusive = f.gate.exclusive(a, '测试换号', async () => { blocked.release(); await hold.wait; });
    await blocked.wait;
    let owns = true;
    const accounts = vi.spyOn(f.adapter, 'accounts');
    const pending = migrateQuota(s, request(s, 'out', { owns: () => owns }));
    owns = false;
    hold.release();
    await exclusive;
    await failure(pending, 'CONFLICT');
    expect(accounts).not.toHaveBeenCalled();
    released(f);
  });

  it('账号查询挂起时取消或失去占用不复制，等待期间不能把目标或覆盖项偷换掉', async () => {
    for (const action of ['cancel', 'lost', 'mutate']) {
      const f = host();
      const s = f.seed();
      const started = latch();
      const end = latch();
      const controller = new AbortController();
      let owns = true;
      const accounts = await f.adapter.accounts();
      f.adapter.accounts = async () => { started.release(); await end.wait; return accounts; };
      const migrate = vi.spyOn(f.adapter, 'migrate');
      const op = request(s, 'out', { signal: controller.signal, owns: () => owns });
      const pending = migrateQuota(s, op);
      await started.wait;
      if (action === 'cancel') controller.abort();
      if (action === 'lost') { owns = false; op.owns = () => true; }
      if (action === 'mutate') {
        op.to.accountId = 'wrong';
        op.patch!.model = 'wrong';
        op.expected.record.account.accountId = 'wrong';
      }
      end.release();
      if (action === 'mutate') {
        await pending;
        expect(s.record).toMatchObject({ account: b, model: 'two' });
        expect(migrate).toHaveBeenCalledWith({ from: 'a', to: 'b', cwd: s.record.cwd, native: original });
      } else {
        await failure(pending, action === 'cancel' ? 'CANCELLED' : 'CONFLICT');
        expect(migrate).not.toHaveBeenCalled();
        expect(s.record.account).toEqual(a);
      }
      released(f);
    }
  });

  it('复制期间取消仍等文件操作收尾，两个账号的排空均须等待', async () => {
    const f = host();
    const s = f.seed();
    const before = structuredClone(s.record);
    const entered = latch();
    const end = latch();
    const controller = new AbortController();
    const copied = { ...original, id: 'late' };
    const order: string[] = [];
    f.adapter.migrate = async () => { entered.release(); await end.wait; order.push('copy'); return copied; };
    const pending = migrateQuota(s, request(s, 'out', { signal: controller.signal }));
    await entered.wait;
    const drained = [a, b].map(ref => f.gate.exclusive(ref, '测试排空', async () => { order.push(ref.accountId); }));
    try {
      controller.abort();
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(order).toEqual([]);
      expect(f.gate.holders(a)).toHaveLength(1);
      expect(f.gate.holders(b)).toHaveLength(1);
    } finally { end.release(); }
    const error = await failure(pending, 'CANCELLED');
    expect(error.migrated).toEqual(copied);
    await Promise.all(drained);
    expect(order[0]).toBe('copy');
    expect(order.slice(1).sort()).toEqual(['a', 'b']);
    unchanged(s, before);
    released(f);
  });
});

describe('提交点的实例与持久行', () => {
  it('删除后重建完全相同的 id、记录和原文，迟到的复制结果不能写进新实例', async () => {
    const f = host(file());
    const s = f.seed();
    const copying = latch();
    const done = latch();
    f.adapter.migrate = async () => {
      copying.release();
      await done.wait;
      return { ...original, id: 'late' };
    };
    const pending = migrateQuota(s, request(s));
    await copying.wait;
    await s.remove();
    const next = f.seed();
    const before = structuredClone(next.record);
    const save = vi.spyOn(f.store, 'save');
    done.release();
    const error = await failure(pending, 'SESSION_CLOSED');
    expect(error.migrated?.id).toBe('late');
    expect(save).not.toHaveBeenCalled();
    expect(f.registry.peekLocal('s')).toBe(next);
    unchanged(next, before);
    released(f);
  });

  it('注册中心停机中不再访问已关库，重开后仍为原账号', async () => {
    const db = file();
    const f = host(db);
    const s = f.seed();
    const before = structuredClone(s.record);
    const copying = latch();
    const done = latch();
    f.adapter.migrate = async ({ native }) => { copying.release(); await done.wait; return native; };
    const pending = migrateQuota(s, request(s));
    await copying.wait;
    await f.dispose();
    const write = vi.spyOn(f.store, 'transaction');
    done.release();
    await failure(pending, 'SESSION_CLOSED');
    expect(write).not.toHaveBeenCalled();
    const current = host(db).registry.localSession('s')!;
    unchanged(current, before);
    released(f);
  });

  it.each(['行', '删除', '内存', '等值替换', '原件', '隔离', '占用'] as const)('复制期间%s发生变化不覆盖', async kind => {
    const f = host();
    const s = f.seed();
    const before = structuredClone(s.record);
    let owns = true;
    f.adapter.migrate = async ({ native }) => {
      if (kind === '行') f.store.save({ ...s.record, cwd: '新工作目录' });
      if (kind === '删除') f.store.remove('s');
      if (kind === '内存') s.record.title = '新版';
      if (kind === '等值替换') s.record = structuredClone(s.record);
      if (kind === '原件') f.store.writeQuotaJournal('s', journal + ' ');
      if (kind === '隔离') f.store.quarantineQuotaSession('s');
      if (kind === '占用') owns = false;
      return { ...native, id: 'copied' };
    };
    const error = await failure(migrateQuota(s, request(s, 'out', { owns: () => owns })), 'CONFLICT');
    expect(error.migrated?.id).toBe('copied');
    expect(error.committed).toBe(false);
    expect(s.record.account).toEqual(a);
    expect(f.store.get('s')).toEqual(kind === '删除' ? undefined : kind === '行' ? { ...before, cwd: '新工作目录' } : before);
    if (kind === '内存') expect(s.record.title).toBe('新版');
    if (kind === '原件') expect(f.store.readQuotaState('s')?.value).toBe(journal + ' ');
    if (kind === '隔离') expect(f.store.readQuotaState('s')?.quarantine).toBeTruthy();
    expect(f.events).toEqual([]);
    released(f);
  });

  it('取消早于入口或发生在同步判定内部，均不能停原进程', async () => {
    const f = host();
    const s = f.seed();
    const live = await s.start();
    for (const during of [false, true]) {
      const controller = new AbortController();
      const owns = vi.fn(() => { controller.abort(); return true; });
      if (!during) controller.abort();
      await failure(migrateQuota(s, request(s, 'out', { signal: controller.signal, owns })), 'CANCELLED');
      expect(owns).toHaveBeenCalledTimes(during ? 1 : 0);
      expect(s.live).toBe(live);
    }
  });

  it('提交后侧栏回调替换了记录，必须上报已提交且不能覆盖更新', async () => {
    const f = host();
    const s = f.seed();
    f.registry.watch(change => {
      if (change.kind === 'session') s.record = structuredClone(s.record);
    });
    const error = await failure(migrateQuota(s, request(s)), 'CONFLICT');
    expect(error.committed).toBe(true);
    expect(f.store.get('s')?.account).toEqual(b);
    released(f);
  });

  it('提交后通知替换持久原件，保留新版并要求隔离', async () => {
    const f = host();
    const s = f.seed();
    f.registry.watch(change => {
      if (change.kind === 'session') f.store.writeQuotaJournal('s', journal + ' ');
    });
    const error = await failure(migrateQuota(s, request(s)), 'CONFLICT');
    expect(error.committed).toBe(true);
    expect(f.store.readQuotaState('s')?.value).toBe(journal + ' ');
    released(f);
  });
});
