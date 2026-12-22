import { randomUUID } from 'node:crypto';
import { copyFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { expect, it, vi } from 'vitest';
import { fixture } from './fake-adapter.js';
import { migrateWithGate } from './gate.js';
import { migrateQuota, QuotaMigrationError } from './quotaMigration.js';

const database = () => join(process.env.COSYEE_HOME!, 'cosyee-quota-perf-' + randomUUID() + '.sqlite');

it('普通冷配置仍然一次保存，只在写锁内核对一次绑定，不占闸、不迁历史', async () => {
  const f = fixture(true, { database: database() });
  try {
    const s = await (await f.registry.get(f.type)).open({ cwd: f.cwd });
    const save = vi.spyOn(f.registry.store, 'save');
    const get = vi.spyOn(f.registry.store, 'get');
    const enter = vi.spyOn(f.registry.gate, 'enter');
    const accounts = vi.spyOn(f.adapter, 'accounts');
    const migrate = vi.spyOn(f.adapter, 'migrate');
    await s.configure({ title: '普通配置', effort: null });
    expect(save).toHaveBeenCalledTimes(1);
    // 写锁内核对一次当前绑定，防止账号已在别处更换的旧会话覆盖新记录。
    expect(get).toHaveBeenCalledTimes(1);
    for (const action of [enter, accounts, migrate]) expect(action).not.toHaveBeenCalled();
    vi.restoreAllMocks();

    if (process.env.COSYEE_QUOTA_PERF) {
      const times: number[] = [];
      for (let round = -3; round < 15; round++) {
        const start = performance.now();
        for (let i = 0; i < 256; i++) await s.configure({ title: '普通配置' + i, effort: null });
        if (round >= 0) times.push((performance.now() - start) * 1000 / 256);
      }
      console.log('configure µs/op median', times.sort((a, b) => a - b)[7]);
    }
  } finally {
    vi.restoreAllMocks();
    await f.dispose();
  }
});

it('挂起复制取消后只等真实尾部，退出时双闸、驱动与投递均为零', async () => {
  const db = database();
  const f = fixture(true, { database: db });
  const { gate, store } = f.registry;
  const from = { machine: 'local', type: f.type, accountId: 'b' };
  const to = { ...from, accountId: 'a' };
  const native = { kind: 'session', id: 'id', extra: { agent: 'agent' } };
  const journal = JSON.stringify({ original: { account: to }, target: { account: 'b', model: 'two' } });
  const create = vi.spyOn(f.adapter, 'createDriver');
  try {
    store.save({ sessionId: 's', account: from, cwd: f.cwd, kind: 'chat', model: 'two',
      createdAt: 1, lastActiveAt: 1, revision: 1, native });
    store.writeQuotaJournal('s', journal);
    const s = f.registry.localSession('s')!;
    await writeFile(db + '.source', Buffer.alloc(64 * 1024, 1));
    const times = { gate: [] as number[], cold: [] as number[] };
    const tails = { gate: [] as number[], cold: [] as number[] };
    const rounds = process.env.COSYEE_QUOTA_PERF ? 40 : 1;
    for (let i = rounds === 1 ? 0 : -3; i < rounds; i++) {
      for (const mode of (i % 2 ? ['gate', 'cold'] : ['cold', 'gate']) as ('gate' | 'cold')[]) {
        const controller = new AbortController();
        let start = 0;
        let copied = 0;
        const copy = async () => {
          start = performance.now();
          controller.abort();
          await delay(5);
          await copyFile(db + '.source', db + '.dest');
          copied = performance.now();
          return native;
        };
        f.adapter.migrate = copy;
        const result = mode === 'gate' ? await migrateWithGate(gate, from, to, copy)
          : await migrateQuota(s, {
            mode, expected: { epoch: s.stream.epoch, record: structuredClone(s.record), journal },
            to, signal: controller.signal, owns: () => true,
          }).catch((e: unknown) => e);
        const end = performance.now();
        expect(copied).toBeGreaterThan(start);
        if (mode === 'cold') {
          expect(result).toBeInstanceOf(QuotaMigrationError);
          expect(result).toMatchObject({ code: 'CANCELLED', quarantine: true, committed: false });
        }
        if (i >= 0) {
          times[mode].push(end - start);
          tails[mode].push(end - copied);
        }
        expect(gate.holders(from)).toEqual([]);
        expect(gate.holders(to)).toEqual([]);
      }
    }
    expect(create).not.toHaveBeenCalled();
    expect(f.requests).toEqual([]);
    expect(store.get('s')).toStrictEqual(s.record);
    expect(s.record.account).toEqual(from);
    if (rounds > 1) {
      const stats = (ms: number[]) => {
        ms.sort((a, b) => a - b);
        return [ms[19], ms[37], ms[39]].map(n => n.toFixed(3)).join('/');
      };
      for (const mode of ['gate', 'cold'] as const) {
        console.log(mode, 'p50/p95/max ms, cancel', stats(times[mode]), 'after copy', stats(tails[mode]));
      }
    }
  } finally {
    vi.restoreAllMocks();
    await f.dispose();
  }
});
