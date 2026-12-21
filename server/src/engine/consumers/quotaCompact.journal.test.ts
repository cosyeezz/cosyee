import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { expect, it, vi } from 'vitest';
import type { StopInfo } from '@cosyee/shared';
import { Store, type RecordData } from '../runtime/store.js';
import { QuotaCompact, type QuotaCompactBinding, type QuotaCompactSession } from './quotaCompact.js';
import { StopStore } from './stops.js';

// 沿用 quotaCompact.test.ts 的账号、配置和两条 held。独立夹具避免导入另一套测试及其全局钩子。
const id = 'chat';
const target = { account: 'b', model: 'small' };
const waiting: StopInfo = {
  kind: 'rate_limit', reason: 'limit', account: 'a', state: 'waiting', attempts: 2, at: 1,
  retryAt: 100, resetsAt: 1, cwd: '/repo', suggest: { account: 'b', remainPct: 85 },
  onReset: 'compact', onResetCompact: target,
};
const origin: QuotaCompactBinding = {
  account: { machine: 'test', type: 'codex', accountId: 'a' },
  binding: { kind: 'engine', binding: { engine: 'codex', accountId: 'a', nativeId: 'native' } },
  native: { kind: 'thread', id: 'native', extra: { history: [1, 2] } },
  config: { engine: 'codex', model: 'big', effort: 'high', permissionMode: 'plan', ultracode: true },
  extra: { resources: { skills: ['one'] }, systemPrompt: 'test' },
};
const borrowed: QuotaCompactBinding = {
  ...origin, account: { ...origin.account, accountId: target.account },
  binding: { kind: 'engine', binding: { engine: 'codex', accountId: 'b', nativeId: 'native' } },
  config: { ...origin.config, model: target.model },
};
const record: RecordData = { sessionId: id, kind: 'chat', cwd: '/repo', model: 'big', account: origin.account,
  createdAt: 0, lastActiveAt: 0, revision: 0 };
const original = JSON.stringify({ original: origin, target });
const snapshot = { phase: 'compacting' as const, originalAccount: 'a', originalConfig: origin.config,
  originalBinding: origin.binding, target };
const compacting: StopInfo = { ...waiting, state: 'compacting', quotaCompact: snapshot };

function tempFile() {
  const dir = realpathSync(process.env.COSYEE_HOME!);
  if (dirname(dir) !== realpathSync(tmpdir()) || !basename(dir).startsWith('cosyee-')) throw new Error('需隔离测试目录');
  return join(dir, 'quota-' + randomUUID() + '.sqlite');
}

type Mode = 'memory' | 'file' | 'sqlite';
type Journal = QuotaCompactSession['journal'];
function counters() {
  return { reads: 0, writes: 0, checks: 0, saves: 0, clears: 0, permissions: 0,
    stopMs: 0, checkMs: 0, saveMs: 0, clearMs: 0 };
}

// 只在 execute 计时区间记账。重置、断言、建库、恢复和关闭均在区间外。
class MeasuredStore extends Store {
  meter = counters();
  override readStopRow(key: string) {
    this.meter.reads++;
    const start = performance.now();
    try { return super.readStopRow(key); } finally { this.meter.stopMs += performance.now() - start; }
  }
  override writeStop(...args: Parameters<Store['writeStop']>) {
    this.meter.writes++;
    const start = performance.now();
    try { return super.writeStop(...args); } finally { this.meter.stopMs += performance.now() - start; }
  }
}

function storage(mode: Mode, file: string, db: Store, blocked: Set<string>): Journal {
  if (mode === 'sqlite') return {
    write: value => db.writeQuotaJournal(id, value),
    read() {
      const row = db.readQuotaState(id);
      if (row?.quarantine !== undefined) blocked.add(id);
      return row?.value;
    },
    clear(expected) {
      if (!db.clearQuotaJournal(id, expected, db.readQuotaRow(id)?.identity)) throw new Error('原件已变更');
      return true;
    },
  };
  // memory 只扣除原件的额外 I/O，仍逐次核对全文。file 复用旧脚本空文件表示已清理的约定。
  let value: string | undefined;
  const path = file + '.origin';
  const read = () => mode === 'memory' ? value : existsSync(path) ? readFileSync(path, 'utf8') || undefined : undefined;
  const write = (data: string | undefined) => {
    if (mode === 'memory') value = data;
    else writeFileSync(path, data ?? '');
  };
  return { read, write, clear(expected) {
    if (read() !== expected) throw new Error('原件已变更');
    write(undefined);
    return true;
  } };
}

function host(db: MeasuredStore, file: string, mode: Mode, Machine: typeof QuotaCompact) {
  const stops = new StopStore(db);
  const blocked = new Set<string>();
  for (const key of db.quotaSessions()) {
    if (db.readQuotaState(key)?.quarantine !== undefined) blocked.add(key);
  }
  const raw = storage(mode, file, db, blocked);
  const phases: string[] = [];
  const off = stops.onChange((_, stop) => { if (stop) phases.push(stop.quotaCompact?.phase ?? stop.state); }, id);
  const log: string[] = [];
  const state = { current: true, selected: structuredClone(origin), subscriptions: 0, timers: 0 };
  function permit(allowed: () => boolean) {
    if (!allowed()) throw new Error('宿主拒绝投递');
    db.meter.permissions++;
  }
  const session: QuotaCompactSession = {
    current: () => state.current,
    idle: () => ({ hasBackground: () => false, hasRunningDelegateJobs: () => false, isCompacting: () => false }),
    read: () => state.selected,
    bound: () => state.selected.account,
    journal: {
      read() {
        db.meter.checks++;
        const start = performance.now();
        try { return raw.read(); } finally { db.meter.checkMs += performance.now() - start; }
      },
      write(data) {
        db.meter.saves++;
        const start = performance.now();
        try { raw.write(data); } finally { db.meter.saveMs += performance.now() - start; }
      },
      clear(expected) {
        db.meter.clears++;
        const start = performance.now();
        try {
          if (!state.current) return false;
          if (mode !== 'sqlite') return raw.clear(expected);
          return db.transaction(() => {
            if (db.readQuotaState(id)?.quarantine !== undefined) return false;
            return raw.clear(expected);
          });
        } finally { db.meter.clearMs += performance.now() - start; }
      },
    },
    async validate() { log.push('validate'); return waiting.cwd; },
    async migrate(mode) {
      log.push(mode);
      state.selected = structuredClone(mode === 'out' ? borrowed : origin);
    },
    startCompact(cwd, events) {
      log.push('compact ' + cwd);
      state.subscriptions++;
      events.end({ outcome: 'ok', compacted: true });
      return () => { state.subscriptions--; };
    },
    async stopTemporary() { log.push('stop'); },
    async restore(binding) { log.push('restore'); state.selected = binding; },
    quarantine() {
      db.quarantineQuotaSession(id);
      blocked.add(id);
    },
    quarantineIfCurrent(stop, expected) {
      const created = db.transaction(() => {
        if (!state.current || !isDeepStrictEqual(stops.get(id), stop)) return false;
        const row = db.readQuotaState(id);
        if (row?.quarantine !== undefined || row?.value === undefined) return false;
        if (row.value !== expected) {
          // 当前实例仍持有该操作。另一份可解析的原件交由其所有者处理。
          try { JSON.parse(row.value); return false; } catch { /* 已确认原件损坏。 */ }
        }
        db.quarantineQuotaSession(id);
        return true;
      });
      if (created) blocked.add(id);
      return created;
    },
    async resume(message, binding, allowed) {
      if (stops.get(id)?.state !== 'retrying' || !isDeepStrictEqual(binding, origin) || message.source !== 'system') {
        throw new Error('错误续接');
      }
      permit(allowed);
      log.push('resume');
      return { state: 'started' };
    },
    held: () => ['first', 'second'],
    async release(key, allowed) { permit(allowed); log.push(key); },
  };
  function captureRepair() {
    const row = db.readQuotaRow(id);
    if (row?.quarantine === undefined) throw new Error('未隔离');
    const token = row.quarantine;
    session.clearQuarantine = binding => {
      if (!state.current || !isDeepStrictEqual(state.selected, binding) || !db.releaseQuotaQuarantine(id, token, row.identity)) return false;
      blocked.delete(id);
      return true;
    };
    return token;
  }
  const quota = new Machine({
    stops, session: key => key === id ? session : undefined, now: () => 200, quarantined: key => blocked.has(key),
    schedule() { state.timers++; return () => { state.timers--; }; },
    changed: () => { log.push('changed'); },
  });
  // 显式人工修复允许保留隔离标记、按原文清除。正常收尾遇到隔离必须拒清。
  return { quota, db, stops, session, state, phases, log, off, captureRepair, repair: raw,
    execute: () => quota.execute(id, { target }) };
}
type Host = ReturnType<typeof host>;

async function withHost(file: string, work: (h: Host) => Promise<void>, mode: Mode = 'sqlite', Machine = QuotaCompact) {
  const db = new MeasuredStore(file);
  try {
    const h = host(db, file, mode, Machine);
    try { await work(h); } finally {
      h.off();
      await h.quota.close();
      expect([h.state.timers, h.state.subscriptions]).toEqual([0, 0]);
    }
  } finally { db.close(); }
}

function seed(h: Host) {
  h.db.save(record);
  h.stops.set(id, waiting);
}

function raw(db: Store) { return (db as unknown as { db: DatabaseSync }).db; }

const expectedLog = ['validate', 'out', 'compact /repo', 'stop', 'back', 'restore', 'changed', 'resume', 'first', 'second'];
const expectedPhases = ['switching-out', 'compacting', 'switching-back', 'waiting', 'retrying'];
function reset(h: Host) {
  h.stops.set(id, waiting);
  h.log.length = h.phases.length = 0;
  h.db.meter = counters();
}

function verifySuccess(h: Host) {
  expect(h.log).toEqual(expectedLog);
  expect(h.phases).toEqual(expectedPhases);
  expect(h.state).toStrictEqual({ current: true, selected: origin, timers: 0, subscriptions: 0 });
  expect(h.quota.isActive(id)).toBe(false);
  expect(h.session.journal.read()).toBeUndefined();
  expect(h.stops.get(id)).toMatchObject({ state: 'retrying', attempts: 3 });
}

it.each(['memory', 'file', 'sqlite'] as const)('原件 %s 完整三阶段、三次许可和清理', async mode => {
  const file = tempFile();
  await withHost(file, async h => {
    seed(h);
    await h.quota.recover();
    reset(h);
    expect(await h.execute()).toEqual({ ok: true });
    expect(h.db.meter).toMatchObject({ reads: 26, writes: 5, checks: 15, saves: 1, clears: 1, permissions: 3 });
    verifySuccess(h);
    expect([...h.db.quotaSessions()]).toEqual([]);
  }, mode);
});

it('原件跨重开按实际绑定冷反迁，保留原生扩展，不启动续接', async () => {
  const file = tempFile();
  await withHost(file, async h => {
    seed(h);
    h.session.startCompact = (_, events) => {
      h.state.current = false;
      events.stopped('模拟进程失去实例');
      return () => {};
    };
    expect((await h.execute()).ok).toBe(false);
    expect(h.stops.get(id)).toEqual(compacting);
    expect(h.db.readQuotaState(id)?.value).toBe(original);
    h.db.save({ ...record, account: borrowed.account, model: target.model });
  });
  await withHost(file, async h => {
    expect(h.db.get(id)?.account).toEqual(borrowed.account);
    h.state.selected = structuredClone(borrowed);
    expect(h.session.journal.read()).toBe(original);
    const restore = h.session.restore;
    h.session.restore = async binding => {
      await restore(binding);
      h.db.save({ ...record, account: binding.account, native: binding.native });
    };
    await h.quota.recover();
    expect(h.log).toEqual(['cold', 'restore', 'changed']);
    expect(h.state.selected).toStrictEqual(origin);
    expect(h.db.readQuotaState(id)).toBeUndefined();
  });
  await withHost(file, async h => {
    await h.quota.recover();
    expect(h.log).toEqual([]);
    expect(h.db.get(id)?.native).toStrictEqual(origin.native);
    expect(h.stops.get(id)).toMatchObject({ state: 'waiting', error: '服务重启已切回原账号，压缩已中断' });
    expect([...h.db.quotaSessions()]).toEqual([]);
  });
});

it('原件同 ID 删除重建不继承旧隔离，不被旧实例收尾和旧令牌清除', async () => {
  const file = tempFile();
  await withHost(file, async h => {
    seed(h);
    const work = h.execute(); // 首个 await 前已写原件和 switching-out
    expect(h.db.readQuotaState(id)?.value).toBe(original);
    h.db.quarantineQuotaSession(id);
    const stale = h.db.readQuotaRow(id)!;
    h.state.current = false;
    h.db.remove(id);
    h.db.save(record);
    expect(h.db.readQuotaState(id)).toBeUndefined();
    h.db.quarantineQuotaSession(id);
    expect(h.db.releaseQuotaQuarantine(id, stale.quarantine!, stale.identity)).toBe(false);
    h.db.writeQuotaJournal(id, original);
    h.stops.set(id, { ...waiting, reason: 'new' });
    const next = h.db.readQuotaState(id);
    expect((await work).ok).toBe(false);
    expect(h.db.meter.clears).toBe(0);
    expect(h.db.readQuotaState(id)).toEqual(next);
    expect(h.stops.get(id)?.reason).toBe('new');
  });
  await withHost(file, async h => {
    await h.quota.recover();
    expect(h.quota.isActive(id)).toBe(true);
    expect(h.session.journal.read()).toBe(original);
  });
});

it.each(['normal', 'isolated'] as const)('原件 %s 清理必须匹配实例及全文，冲突显式失败', async kind => {
  const file = tempFile();
  await withHost(file, async h => {
    seed(h);
    h.db.save({ ...record, sessionId: 'neighbor' });
    const other = new Store(file);
    try {
      h.session.journal.write(original);
      const changed = original + ' ';
      other.writeQuotaJournal(id, changed);
      other.writeQuotaJournal('neighbor', changed);
      if (kind === 'isolated') {
        h.session.quarantine();
        other.quarantineQuotaSession('neighbor');
      }
      const neighbor = other.readQuotaState('neighbor');
      const before = other.readQuotaState(id);
      const journal = kind === 'isolated' ? h.repair : h.session.journal;
      expect(() => journal.clear(original)).toThrow('原件已变更');
      expect(other.readQuotaState(id)).toEqual(before);
      journal.clear(changed);
      expect(other.readQuotaState('neighbor')).toEqual(neighbor);
      expect(other.readQuotaState(id)).toStrictEqual(kind === 'isolated'
        ? { value: undefined, quarantine: before!.quarantine } : undefined);
      expect(() => journal.clear(changed)).toThrow('原件已变更');
    } finally { other.close(); }
  });
});

it('原件损坏或非文本报错，不吞读错或按 legacy 修复', async () => {
  const file = tempFile();
  await withHost(file, async h => {
    seed(h);
    h.stops.set(id, compacting);
    h.session.journal.write(original);
    raw(h.db).exec("UPDATE quota_journals SET data=x'7B7D' WHERE s='chat'");
    expect(() => h.session.journal.read()).toThrow('额度压缩日志存储类型无效');
    const legacy = vi.fn(() => origin);
    h.session.journal.legacy = legacy;
    await h.quota.recover();
    expect(legacy).not.toHaveBeenCalled();
    expect(h.quota.isActive(id)).toBe(true);
    expect(h.log).toEqual([]);
    expect(h.stops.get(id)?.quotaCompact).toEqual(snapshot);
    expect(raw(h.db).prepare("SELECT quarantine IS NOT NULL AS blocked FROM quota_journals WHERE s='chat'").get()?.blocked).toBe(1);
    raw(h.db).exec("UPDATE quota_journals SET quarantine=x'00',data=NULL WHERE s='chat'");
    expect(() => h.session.journal.read()).toThrow('额度压缩日志存储类型无效');
  });
});

it.each(['empty', 'truncated', 'legacy'] as const)('原件 %s 只有已确认的旧库缺件允许补全', async kind => {
  const file = tempFile();
  const text = kind === 'empty' ? '' : '{';
  await withHost(file, async h => {
    seed(h);
    h.stops.set(id, compacting);
    if (kind !== 'legacy') h.session.journal.write(text);
  });
  await withHost(file, async h => {
    h.state.selected = structuredClone(borrowed);
    const legacy = vi.fn(() => origin);
    h.session.journal.legacy = legacy;
    await h.quota.recover();
    expect(legacy).toHaveBeenCalledTimes(kind === 'legacy' ? 1 : 0);
    expect(h.quota.isActive(id)).toBe(kind !== 'legacy');
    expect(h.log).toEqual(kind === 'legacy' ? ['cold', 'restore', 'changed'] : []);
    if (kind !== 'legacy') {
      expect(h.session.journal.read()).toBe(text);
      expect(h.db.readQuotaState(id)?.quarantine).toBeTruthy();
    }
  });
});

it('原件预载隔离，普通回合零 SQL，更新原件或再次隔离使旧令牌失效', async () => {
  const file = tempFile();
  await withHost(file, async h => {
    seed(h);
    h.session.quarantine();
    h.db.save({ ...record, sessionId: 'neighbor' });
    h.db.quarantineQuotaSession('neighbor');
  });
  await withHost(file, async h => {
    await h.quota.recover();
    const ordinary = (blocked: boolean) => {
      const sql = vi.spyOn(h.db as unknown as { sql(query: string): unknown }, 'sql');
      const exec = vi.spyOn(raw(h.db), 'exec');
      try {
        expect(h.quota.isActive(id)).toBe(blocked);
        expect(h.quota.suppressTurn(id, 'stop')).toBe(blocked);
        expect(h.quota.isActive('neighbor')).toBe(true);
        expect(h.quota.suppressTurn('other', 'ok')).toBe(false);
        expect(sql).not.toHaveBeenCalled();
        expect(exec).not.toHaveBeenCalled();
      } finally { sql.mockRestore(); exec.mockRestore(); }
    };
    ordinary(true);
    const first = h.captureRepair();
    h.session.quarantine();
    expect(h.quota.confirmRepair(id, origin, 'none')).toBe(false);
    const second = h.captureRepair();
    expect(second).not.toBe(first);
    h.session.journal.write(original);
    const { quarantine: latest, identity } = h.db.readQuotaRow(id)!;
    expect(latest).toBeTruthy();
    expect(latest).not.toBe(second);
    expect(h.db.releaseQuotaQuarantine(id, latest!, identity)).toBe(false);
    h.repair.clear(original);
    expect(h.quota.confirmRepair(id, origin, 'none')).toBe(false);
    h.captureRepair();
    expect(h.quota.confirmRepair(id, origin, 'none')).toBe(true);
    ordinary(false);
    expect(h.log).toEqual([]);
  });
  await withHost(file, async h => {
    expect([...h.db.quotaSessions()]).toEqual(['neighbor']);
    expect(h.quota.isActive(id)).toBe(false);
  });
});

it('原件清理、解除和 stop 在外层回滚后跨连接重开一致，内层只撤销自身', async () => {
  const file = tempFile();
  let mark: string | undefined;
  await withHost(file, async h => {
    seed(h);
    h.db.transaction(() => {
      h.session.journal.write(original);
      h.stops.set(id, compacting);
      expect(() => h.db.transaction(() => {
        h.session.journal.write('wrong');
        h.db.quarantineQuotaSession(id);
        throw new Error('撤销内层');
      })).toThrow('撤销内层');
      expect(h.db.readQuotaState(id)).toStrictEqual({ value: original, quarantine: undefined });
      h.db.quarantineQuotaSession(id);
    });
    mark = h.db.readQuotaState(id)!.quarantine!;
    const other = new Store(file);
    try {
      expect(() => h.db.transaction(() => {
        h.repair.clear(original);
        if (!h.db.releaseQuotaQuarantine(id, mark!, h.db.readQuotaRow(id)?.identity)) throw new Error('解除失败');
        h.stops.set(id, waiting);
        if (h.db.readQuotaState(id) || other.readQuotaState(id)?.value !== original) throw new Error('提交可见性错误');
        throw new Error('撤销外层');
      })).toThrow('撤销外层');
      expect(h.stops.get(id)).toEqual(compacting);
      expect(other.readQuotaState(id)).toStrictEqual({ value: original, quarantine: mark });
    } finally { other.close(); }
  });
  await withHost(file, async h => {
    expect(h.db.readQuotaState(id)).toStrictEqual({ value: original, quarantine: mark });
    expect(h.stops.get(id)).toEqual(compacting);
    expect(h.quota.isActive(id)).toBe(true);
  });
});

it('原件会话已失效拒绝占用，不能留下无主原件和隔离', async () => {
  await withHost(tempFile(), async h => {
    h.stops.set(id, waiting);
    expect(await h.execute()).toEqual({ ok: false, error: '找不到持久会话' });
    expect(() => h.session.quarantine()).toThrow('找不到持久会话');
    expect([...h.db.quotaSessions()]).toEqual([]);
    expect(h.log).toEqual([]);
  });
});

it('原件收尾遇到其它连接改写，适配器抛错且保留新版，不重复投递', async () => {
  const file = tempFile();
  await withHost(file, async h => {
    seed(h);
    await h.quota.recover();
    const other = new Store(file);
    try {
      const clear = h.session.journal.clear;
      let failure: unknown;
      h.session.journal.clear = expected => {
        other.writeQuotaJournal(id, expected + ' ');
        try { clear(expected); } catch (error) {
          failure = error;
          throw error;
        }
      };
      const result = await h.execute();
      expect(failure).toEqual(new Error('原件已变更'));
      expect(other.readQuotaState(id)?.value).toBe(original + ' ');
      expect(h.log).toEqual(expectedLog);
      expect(h.db.meter.permissions).toBe(3);
      expect(result).toEqual({ ok: false, accepted: true, cleanup: 'unconfirmed', error: '已续接但原件清理未确认，不可重发' });
      expect(h.quota.isActive(id)).toBe(true);
      expect(h.db.meter.clears).toBe(1);
      expect(h.stops.get(id)).toMatchObject({ state: 'retrying', attempts: 3 });
      expect(other.readQuotaState(id)?.quarantine).toBeUndefined();
    } finally { other.close(); }
  });
});

it('原件在首条 held 接收后被改写，复核实际库并隔离剩余投递', async () => {
  const file = tempFile();
  await withHost(file, async h => {
    seed(h);
    await h.quota.recover();
    const other = new Store(file);
    try {
      const release = h.session.release;
      h.session.release = async (key, allowed) => {
        await release(key, allowed);
        if (key === 'first') other.writeQuotaJournal(id, '{');
      };
      expect((await h.execute()).ok).toBe(false);
      expect(h.log).toEqual(expectedLog.slice(0, -1));
      expect(h.db.meter.permissions).toBe(2);
      expect(h.quota.isActive(id)).toBe(true);
      expect(other.readQuotaState(id)?.value).toBe('{');
      expect(other.readQuotaState(id)?.quarantine).toBeTruthy();
    } finally { other.close(); }
  });
  await withHost(file, async h => {
    await h.quota.recover();
    expect(h.quota.isActive(id)).toBe(true);
    expect(h.log).toEqual([]);
    expect(h.session.journal.read()).toBe('{');
  });
});

const ordinaryRepeats = 64;
function percentile(series: number[], rank = 0.5) {
  const sorted = [...series].sort((a, b) => a - b);
  return sorted[Math.ceil(sorted.length * rank) - 1];
}

function ordinary(h: Host, ids: string[]) {
  h.db.meter = counters();
  let occupied = 0;
  const start = performance.now();
  for (let pass = 0; pass < ordinaryRepeats; pass++) {
    for (const key of ids) {
      if (h.quota.isActive(key)) occupied++;
      if (h.quota.suppressTurn(key, 'stop')) occupied++;
    }
  }
  const ns = (performance.now() - start) * 1e6 / (ids.length * ordinaryRepeats);
  expect(occupied).toBe(0);
  expect(h.db.meter).toEqual(counters());
  return ns;
}

async function sample(h: Host) {
  reset(h);
  const start = performance.now();
  const result = await h.execute();
  const ms = performance.now() - start;
  const { reads, writes, checks, saves, clears, permissions, stopMs, checkMs, saveMs, clearMs } = h.db.meter;
  expect(result).toEqual({ ok: true });
  verifySuccess(h);
  return { ms, stopMs, checkMs, saveMs, clearMs, journalMs: checkMs + saveMs + clearMs,
    counts: [reads, writes, checks, saves, clears, permissions] };
}
type Sample = Awaited<ReturnType<typeof sample>>;

function report(samples: Sample[]) {
  const median = (metric: keyof Omit<Sample, 'counts'>) => percentile(samples.map(s => s[metric]));
  return {
    n: samples.length, p50: median('ms'), p95: percentile(samples.map(s => s.ms), 0.95),
    stop: median('stopMs'), journal: median('journalMs'), check: median('checkMs'),
    save: median('saveMs'), clear: median('clearMs'),
  };
}

// 每轮各模式有相同的 4097 条 stop。轮内每个样本换序，各模式各用一个全新的文件库。
async function compare(lanes: Host[], full: boolean) {
  const modes = ['memory', 'file', 'sqlite', 'control'];
  const orders = lanes.length === 4
    ? [[0, 1, 3, 2], [2, 3, 1, 0], [1, 2, 0, 3], [3, 0, 2, 1]]
    : [[0, 1, 2], [2, 1, 0], [1, 2, 0], [0, 2, 1], [2, 0, 1], [1, 0, 2]];
  const ids = Array.from({ length: 4096 }, (_, index) => 'idle-' + index);
  for (const h of lanes) {
    seed(h);
    h.db.transaction(() => { for (const key of ids) h.stops.set(key, waiting); });
    await h.quota.recover();
    expect(h.stops.list()).toHaveLength(4097);
    expect(raw(h.db).prepare('PRAGMA journal_mode').get()?.journal_mode).toBe('wal');
    expect(raw(h.db).prepare('PRAGMA synchronous').get()?.synchronous).toBe(1);
  }
  const warm = full ? 3 : 1;
  const rounds = full ? 11 : 3;
  const size = full ? 64 : 8;
  const results = lanes.map(() => [] as Sample[]);
  const normal = lanes.map(() => [] as number[]);
  const paired = lanes.map(() => [] as number[]);
  const signature = [26, 5, 15, 1, 1, 3]; // stop 读写，原件读写清，宿主投递许可。
  for (let round = -warm; round < rounds; round++) {
    const group = lanes.map(() => [] as Sample[]);
    const ns: number[] = [];
    for (const i of orders[(round + warm) % orders.length]) ns[i] = ordinary(lanes[i], ids);
    for (let n = 0; n < size; n++) {
      for (const i of orders[((round + warm) * size + n) % orders.length]) {
        const value = await sample(lanes[i]);
        expect(value.counts).toEqual(signature);
        group[i].push(value);
      }
    }
    if (round < 0) continue;
    for (let i = 0; i < lanes.length; i++) {
      normal[i].push(ns[i]);
      results[i].push(...group[i]);
      const delta = percentile(group[i].map((s, n) => s.ms - group[0][n].ms));
      const vsControl = group[3] && percentile(group[i].map((s, n) => s.ms - group[3][n].ms));
      paired[i].push(delta);
      console.log('QJ_ROUND', JSON.stringify({ round: round + 1, mode: modes[i], ns: ns[i],
        counts: signature, delta, vsControl, ...report(group[i]) }));
    }
  }
  for (let i = 0; i < lanes.length; i++) {
    const h = lanes[i];
    expect(results[i]).toHaveLength(rounds * size);
    expect(h.stops.list()).toHaveLength(4097);
    expect([...h.db.quotaSessions()]).toEqual([]);
    expect(h.db.pending(id)).toEqual([]);
    console.log('QJ_SUM', JSON.stringify({ mode: modes[i], warm, rounds, size, ns: percentile(normal[i]),
      counts: signature, paired: percentile(paired[i]), ...report(results[i]) }));
  }
}

const bench = process.env.COSYEE_QUOTA_BENCH;
if (bench === 'pilot' || bench === '704') {
  it('原件分项计时', async () => {
    const run = (control?: Host) => withHost(tempFile(), memory =>
      withHost(tempFile(), file =>
        withHost(tempFile(), sqlite => compare(control ? [memory, file, sqlite, control] : [memory, file, sqlite],
          bench === '704'), 'sqlite'), 'file'), 'memory');
    const expected = process.env.COSYEE_QUOTA_CONTROL;
    if (!expected) return run();
    // 独立配置仅对这个固定模块提供经过哈希校验的合并前源码。缺少对照时不能落回当前实现。
    const reference = './quotaCompact.ts?before-read-merge';
    const prior = await import(/* @vite-ignore */ reference);
    expect(prior.controlHash).toBe(expected);
    expect(prior.QuotaCompact).not.toBe(QuotaCompact);
    await withHost(tempFile(), run, 'sqlite', prior.QuotaCompact);
  }, 120_000);
}

it.each(['both', 'partial'] as const)('清理事务 %s 撤销后跨重开保留证据，只由宿主核对并解除', async delivery => {
  const file = tempFile();
  await withHost(file, async h => {
    seed(h);
    await h.quota.recover();
    const observer = new Store(file);
    try {
      const clear = h.session.journal.clear;
      let clearedInside = false;
      let outside: string | undefined;
      h.session.journal.clear = expected => h.db.transaction(() => {
        clearedInside = clear(expected) === true && !h.db.readQuotaState(id);
        outside = observer.readQuotaState(id)?.value;
        throw new Error('回滚详情不允许回传');
      });
      const release = h.session.release;
      h.session.release = async (key, permit) => {
        if (delivery === 'partial' && key === 'second') throw new Error('第二条暂存未接收');
        await release(key, permit);
      };
      expect(await h.execute()).toEqual({ ok: false, accepted: true, cleanup: 'unconfirmed',
        error: delivery === 'both' ? '已续接但原件清理未确认，不可重发' : '第二条暂存未接收' });
      expect(clearedInside).toBe(true);
      expect(outside).toBe(original);
      expect(observer.readQuotaState(id)).toStrictEqual({ value: original, quarantine: undefined });
      expect(observer.readStop(id)).toMatchObject({ state: 'retrying', attempts: 3 });
      expect(h.quota.isActive(id)).toBe(true);
      expect((await h.execute()).ok).toBe(false);
      expect(h.log).toEqual(delivery === 'both' ? expectedLog : expectedLog.slice(0, -1));
      expect(h.db.meter.permissions).toBe(delivery === 'both' ? 3 : 2);
      expect(h.db.meter.clears).toBe(1);
    } finally { observer.close(); }
  });
  await withHost(file, async h => {
    // 宿主启动时合并遗留原件和 stop。retrying 已被 StopStore 转成 waiting，不能推断未发送。
    expect([...h.db.quotaSessions()]).toEqual([id]);
    expect(h.stops.get(id)?.state).toBe('waiting');
    h.session.quarantine();
    const mark = h.captureRepair();
    const previous = h.db.readQuotaRow(id)!.identity;
    await h.quota.recover();
    expect(h.quota.isActive(id)).toBe(true);
    expect((await h.execute()).ok).toBe(false);
    expect(h.quota.confirmRepair(id, origin, 'none')).toBe(false);
    expect(h.session.journal.read()).toBe(original);
    // 独立投递凭据由后续接线提供。此处模拟人工确认已由原号接收，未误发，已处理旧排期。
    h.stops.clear(id);
    h.repair.clear(original);
    const cleared = h.db.readQuotaRow(id)!;
    expect(cleared.quarantine).toBe(mark);
    expect(cleared.value).toBeUndefined();
    expect(cleared.identity).not.toEqual(previous);
    expect(h.quota.confirmRepair(id, origin, 'none')).toBe(false);
    // 清原件轮换了操作身份，人工复核后重新捕获同一隔离标记。
    expect(h.captureRepair()).toBe(mark);
    expect(h.quota.confirmRepair(id, origin, 'unknown')).toBe(false);
    expect(h.quota.confirmRepair(id, origin, 'misdirected')).toBe(false);
    expect(h.quota.confirmRepair(id, origin, 'none')).toBe(true);
    expect(h.quota.isActive(id)).toBe(false);
    expect(h.db.readQuotaState(id)).toBeUndefined();
    expect(h.log).toEqual([]);
  });
  await withHost(file, async h => {
    await h.quota.recover();
    expect([...h.db.quotaSessions()]).toEqual([]);
    expect(h.quota.isActive(id)).toBe(false);
    expect(h.log).toEqual([]);
  });
});

it('清理事务 另一连接已有隔离时不删原文、不轮换令牌', async () => {
  const file = tempFile();
  await withHost(file, async h => {
    seed(h);
    await h.quota.recover();
    const other = new Store(file);
    try {
      const clear = h.session.journal.clear;
      let prior: string | undefined;
      h.session.journal.clear = expected => {
        other.quarantineQuotaSession(id);
        prior = other.readQuotaState(id)?.quarantine;
        return clear(expected);
      };
      const isolate = vi.spyOn(h.session, 'quarantine');
      expect(await h.execute()).toEqual({ ok: false, accepted: true, cleanup: 'unconfirmed', error: '已续接但原件清理未确认，不可重发' });
      expect(prior).toBeTruthy();
      expect(other.readQuotaState(id)?.quarantine === prior).toBe(true);
      expect(other.readQuotaState(id)?.value).toBe(original);
      expect(isolate).not.toHaveBeenCalled();
      expect(h.quota.isActive(id)).toBe(true);
      expect(h.db.meter.clears).toBe(1);
      expect(h.db.meter.permissions).toBe(3);
    } finally { other.close(); }
  });
});

it.each(['marked', 'other', 'stale'] as const)('清理事务 %s 在途许可失效不会覆盖更新的隔离或新原件', async mode => {
  const file = tempFile();
  await withHost(file, async h => {
    seed(h);
    await h.quota.recover();
    const other = new Store(file);
    try {
      const isolate = vi.spyOn(h.session, 'quarantine');
      const conditional = vi.spyOn(h.session, 'quarantineIfCurrent');
      const next = original + ' ';
      const fresh = { ...waiting, reason: '另一次操作' };
      let prior: string | undefined;
      h.session.resume = async () => {
        other.writeQuotaJournal(id, next);
        if (mode === 'marked') other.quarantineQuotaSession(id);
        if (mode === 'stale') other.writeStop(id, fresh, 250);
        prior = other.readQuotaState(id)?.quarantine;
        throw new Error('拒绝');
      };
      expect((await h.execute()).ok).toBe(false);
      expect(isolate).not.toHaveBeenCalled();
      expect(conditional).toHaveBeenCalledTimes(mode === 'other' ? 1 : 0);
      expect(other.readQuotaState(id)?.quarantine === prior).toBe(true);
      expect(other.readQuotaState(id)?.value).toBe(next);
      if (mode === 'stale') expect(h.stops.get(id)).toEqual(fresh);
      expect(h.db.meter.permissions).toBe(0);
      expect(h.db.meter.clears).toBe(0);
      expect(h.quota.isActive(id)).toBe(true);
    } finally { other.close(); }
  });
});

it('清理事务 同 ID 重建后清理失败仅属于旧实例，旧原文相同也不能强清', async () => {
  const file = tempFile();
  await withHost(file, async h => {
    seed(h);
    await h.quota.recover();
    const fresh = { ...waiting, reason: '新实例' };
    const clear = h.session.journal.clear;
    h.session.journal.clear = expected => {
      h.state.current = false;
      h.db.remove(id);
      h.db.save({ ...record, revision: 2 });
      h.db.writeQuotaJournal(id, expected);
      h.stops.set(id, fresh);
      return clear(expected);
    };
    expect(await h.execute()).toEqual({ ok: false, accepted: true, cleanup: 'unconfirmed', error: '已续接但原件清理未确认，不可重发' });
    expect(h.db.readQuotaState(id)).toStrictEqual({ value: original, quarantine: undefined });
    expect(h.quota.isActive(id)).toBe(false);
    expect(h.stops.get(id)).toEqual(fresh);
    expect(h.db.meter.clears).toBe(1);
    expect(h.log).toEqual(expectedLog);
  });
});

it('清理事务 原文未变但投递期间新增隔离，读回同步索引后不放第二条', async () => {
  const file = tempFile();
  await withHost(file, async h => {
    seed(h);
    await h.quota.recover();
    const other = new Store(file);
    try {
      let token: string | undefined;
      const release = h.session.release;
      h.session.release = async (key, allowed) => {
        await release(key, allowed);
        if (key === 'first') {
          other.quarantineQuotaSession(id);
          token = other.readQuotaState(id)?.quarantine;
        }
      };
      const isolate = vi.spyOn(h.session, 'quarantineIfCurrent');
      const result = await h.execute();
      expect(h.log).toEqual(expectedLog.slice(0, -1));
      expect(result).toEqual({ ok: false, accepted: true, error: '停止记录已变更', cleanup: 'unconfirmed' });
      expect(h.db.meter.clears).toBe(0);
      expect(isolate).not.toHaveBeenCalled();
      expect(other.readQuotaState(id)?.quarantine === token).toBe(true);
      expect(other.readQuotaState(id)?.value).toBe(original);
      expect(h.quota.isActive(id)).toBe(true);
    } finally { other.close(); }
  });
});

it('安全基线 恢复前拒绝与正常执行仅合并连续读，恢复后完整边界仍在', async () => {
  await withHost(tempFile(), async h => {
    seed(h);
    h.db.meter = counters();
    expect((await h.quota.execute(id, { due: { ...waiting, at: 99 } })).ok).toBe(false);
    expect(h.db.meter.reads).toBe(1);
    h.stops.set(id, compacting);
    h.db.meter = counters();
    expect(await h.execute()).toEqual({ ok: false, error: '会话正在执行中，无法压缩' });
    expect(h.db.meter.reads).toBe(1);
    reset(h);
    expect(await h.execute()).toEqual({ ok: true });
    expect(h.db.meter).toMatchObject({ reads: 26, writes: 5, checks: 15, saves: 1, clears: 1, permissions: 3 });
    await h.quota.recover();
    reset(h);
    expect(await h.execute()).toEqual({ ok: true });
    expect(h.db.meter).toMatchObject({ reads: 26, writes: 5, checks: 15, saves: 1, clears: 1, permissions: 3 });
    verifySuccess(h);
  });
});

it('清理事务 提交和回滚命令均失败，不能用本连接的空读冒充已清理', async () => {
  const file = tempFile();
  await withHost(file, async h => {
    seed(h);
    await h.quota.recover();
    const observer = new Store(file);
    const engine = raw(h.db);
    const exec = engine.exec.bind(engine);
    const faults: string[] = [];
    const clear = h.session.journal.clear;
    h.session.journal.clear = expected => {
      const spy = vi.spyOn(engine, 'exec').mockImplementation(sql => {
        if (sql === 'COMMIT' || sql === 'ROLLBACK') {
          faults.push(sql);
          throw new Error('清理事务故障详情不可透传');
        }
        exec(sql);
      });
      try { return clear(expected); } finally { spy.mockRestore(); }
    };
    try {
      const result = await h.execute();
      expect(faults).toEqual(['COMMIT', 'ROLLBACK']);
      expect(h.db.readQuotaState(id)).toBeUndefined(); // 仅故障连接可见未提交的删除。
      expect(observer.readQuotaState(id)).toStrictEqual({ value: original, quarantine: undefined });
      expect(result).toEqual({ ok: false, accepted: true, cleanup: 'unconfirmed', error: '已续接但原件清理未确认，不可重发' });
      expect(h.quota.isActive(id)).toBe(true);
      expect(await h.execute()).toEqual({ ok: false, error: '会话正在执行中，无法压缩' });
      expect(h.db.meter.clears).toBe(1);
      expect(h.log).toEqual(expectedLog);
      expect(observer.readStop(id)).toMatchObject({ state: 'retrying', attempts: 3 });
    } finally { observer.close(); }
    // 故障连接直接交由 withHost 关闭，不在该连接上继续提交业务。
  });
  await withHost(file, async h => {
    expect(h.session.journal.read()).toBe(original);
    expect(h.stops.get(id)?.state).toBe('waiting');
    expect(h.log).toEqual([]);
  });
});
