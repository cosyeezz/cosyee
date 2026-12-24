import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  acquireLock, currentLockIdentity, LockUnavailable, type LockRecord,
} from './lock.js';

async function deadPid() {
  for (let pid = 1_000_000; pid > 1; pid--) {
    try {
      process.kill(pid, 0);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ESRCH') return pid;
    }
  }
  throw new Error('找不到空闲 pid');
}

describe('acquireLock', () => {
  let home = '';
  let lock = '';

  beforeEach(async () => {
    home = await mkdtemp(path.join(tmpdir(), 'ce-egress-lock-'));
    lock = path.join(home, 'test.lock');
  });
  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
  });

  async function stale(overrides: Partial<LockRecord> = {}) {
    const identity = await currentLockIdentity();
    const record: LockRecord = { ...identity, nonce: 'old', kind: 'test', ...overrides };
    await writeFile(lock, JSON.stringify(record));
    return record;
  }

  async function refusal(fn: () => Promise<unknown>) {
    try {
      await fn();
    } catch (e) {
      expect(e).toBeInstanceOf(LockUnavailable);
      return e as LockUnavailable;
    }
    throw new Error('预期锁获取失败');
  }

  function sha(nonce: string) {
    return createHash('sha256').update(nonce).digest('hex').slice(0, 32);
  }

  it('写入完整记录并在释放后删除', async () => {
    const handle = await acquireLock(lock, 'test');
    const data = JSON.parse(await readFile(lock, 'utf8')) as LockRecord;
    expect(data).toMatchObject({ pid: process.pid, kind: 'test', nonce: handle.record.nonce });
    expect(typeof data.startedAt).toBe('number');
    expect(data.host).toBeTruthy();
    expect(data.boot).toBeTruthy();
    expect(await readdir(home)).toEqual(['test.lock']);
    await handle.release();
    await expect(readFile(lock, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await readdir(home)).toEqual([]);
  });

  it('回收死 pid 或启动时间不匹配的残留锁', async () => {
    const dead = await deadPid();
    await stale({ pid: dead });
    const first = await acquireLock(lock, 'test');
    expect(first.record.kind).toBe('test');
    await first.release();

    const identity = await currentLockIdentity();
    await stale({ pid: identity.pid, startedAt: identity.startedAt - 60_000 });
    const second = await acquireLock(lock, 'test');
    expect(second.record.pid).toBe(process.pid);
    await second.release();
    expect(await readdir(home)).toEqual([]);
  });

  it('活进程持有锁时不回收', async () => {
    const record = await stale({ nonce: 'live' });
    const error = await refusal(() => acquireLock(lock, 'test'));
    expect(error.reason).toBe('held');
    expect(JSON.parse(await readFile(lock, 'utf8'))).toEqual(record);
    expect(await readdir(home)).toEqual(['test.lock']);
  });

  it('跨机、跨系统、损坏内容和不可判定进程都不回收', async () => {
    const dead = await deadPid();
    const cases: [string, Partial<LockRecord>, string][] = [
      ['跨机', { pid: dead, host: 'other-host' }, 'held'],
      ['跨系统', { pid: dead, boot: 'other-os:1' }, 'held'],
    ];
    for (const [name, overrides, reason] of cases) {
      const record = await stale(overrides);
      const error = await refusal(() => acquireLock(lock, 'test'));
      expect(error.reason, name).toBe(reason);
      expect(JSON.parse(await readFile(lock, 'utf8')), name).toEqual(record);
    }

    for (const [name, raw] of [
      ['空旧格式', ''],
      ['坏 JSON', '{bad'],
      ['字段不完整', JSON.stringify({ pid: 1 })],
      ['kind 不符', JSON.stringify({ ...(await stale({ pid: dead })), kind: 'other' })],
    ] as const) {
      await writeFile(lock, raw);
      const error = await refusal(() => acquireLock(lock, 'test'));
      expect(error.reason, name).toBe('invalid');
      expect(await readFile(lock, 'utf8'), name).toBe(raw);
    }

    await stale({ pid: dead });
    const before = await readFile(lock, 'utf8');
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => {
      throw Object.assign(new Error('permission denied'), { code: 'EPERM' });
    });
    try {
      const error = await refusal(() => acquireLock(lock, 'test'));
      expect(error.reason).toBe('held');
    } finally {
      kill.mockRestore();
    }
    expect(await readFile(lock, 'utf8')).toBe(before);
  });

  it('damaged 锁永不被自动回收', async () => {
    const dead = await deadPid();
    await stale({ pid: dead, damaged: true });
    const error = await refusal(() => acquireLock(lock, 'test'));
    expect(error.reason).toBe('damaged');
    expect(JSON.parse(await readFile(lock, 'utf8'))).toMatchObject({ damaged: true, nonce: 'old' });

    await rm(lock);
    await rm(lock + '.damaged', { force: true });
    const handle = await acquireLock(lock, 'test');
    await handle.markDamaged();
    const marked = JSON.parse(await readFile(lock, 'utf8')) as LockRecord;
    expect(marked).toMatchObject({ damaged: true, nonce: handle.record.nonce });
    expect(await readFile(lock + '.damaged', 'utf8')).toContain('"damaged":true');
    const second = await refusal(() => acquireLock(lock, 'test'));
    expect(second.reason).toBe('damaged');
    expect(JSON.parse(await readFile(lock, 'utf8'))).toMatchObject({ damaged: true, nonce: handle.record.nonce });
  });

  it('确定性交错：判定残留后另一回收者先发布活锁，复核 nonce 后绝不删除新锁', async () => {
    const dead = await deadPid();
    await stale({ pid: dead });
    let competitor: Awaited<ReturnType<typeof acquireLock>> | undefined;
    let injected = false;
    const contender = acquireLock(lock, 'test', {
      afterStaleDecision: async () => {
        if (injected) return;
        injected = true;
        competitor = await acquireLock(lock, 'test');
      },
    });
    await expect(contender).rejects.toMatchObject({ reason: 'held' });
    expect(competitor).toBeDefined();
    const current = JSON.parse(await readFile(lock, 'utf8')) as LockRecord;
    expect(current).toEqual(competitor!.record);
    await expect(acquireLock(lock, 'test')).rejects.toMatchObject({ reason: 'held' });
    expect((await readdir(home)).filter(name => name.endsWith('.reclaim') || name.endsWith('.tmp'))).toEqual([]);
    await competitor!.release();
    expect(await readdir(home)).toEqual([]);
  });

  it('守卫本身只在持有者确认死亡时才可回收', async () => {
    const dead = await deadPid();
    const identity = await currentLockIdentity();
    await stale({ pid: dead });
    const guard = lock + '.reclaim';
    const liveGuard: LockRecord = { ...identity, nonce: 'live-guard', kind: 'test' };
    await writeFile(guard, JSON.stringify(liveGuard));
    const blocked = await refusal(() => acquireLock(lock, 'test'));
    expect(blocked.reason).toBe('held');
    expect(JSON.parse(await readFile(lock, 'utf8'))).toMatchObject({ nonce: 'old' });
    expect(JSON.parse(await readFile(guard, 'utf8'))).toEqual(liveGuard);

    await writeFile(guard, JSON.stringify({ ...liveGuard, pid: dead, nonce: 'dead-guard' }));
    const handle = await acquireLock(lock, 'test');
    expect(handle.record.kind).toBe('test');
    await handle.release();
    expect(await readdir(home)).toEqual([]);
  });

  it('跨机或跨系统的旧守卫不回收，也不进入残留判定', async () => {
    const dead = await deadPid();
    const identity = await currentLockIdentity();
    await stale({ pid: dead });
    const guard = lock + '.reclaim';
    for (const [name, overrides] of [
      ['跨机守卫', { host: 'other-host' }],
      ['跨系统守卫', { boot: 'other-os:1' }],
    ] as const) {
      const record: LockRecord = { ...identity, pid: dead, nonce: 'old-guard', kind: 'test', ...overrides };
      await writeFile(guard, JSON.stringify(record));
      let staleDecision = false;
      const error = await refusal(() => acquireLock(lock, 'test', {
        afterGuardStaleDecision: () => { staleDecision = true; },
      }));
      expect(error.reason, name).toBe('held');
      expect(staleDecision, name).toBe(false);
      expect(JSON.parse(await readFile(guard, 'utf8')), name).toEqual(record);
      expect(JSON.parse(await readFile(lock, 'utf8')), name).toMatchObject({ nonce: 'old' });
      expect((await readdir(home)).filter(n => n.includes('.recovery') || n.endsWith('.tmp')), name).toEqual([]);
    }
  });

  it('判定旧守卫残留后守卫被换成新 nonce，持恢复目录锁重读后绝不删除', async () => {
    const dead = await deadPid();
    const identity = await currentLockIdentity();
    await stale({ pid: dead });
    const guard = lock + '.reclaim';
    const oldGuard: LockRecord = { ...identity, pid: dead, nonce: 'old-guard', kind: 'test' };
    const newGuard: LockRecord = { ...identity, nonce: 'new-guard', kind: 'test' };
    await writeFile(guard, JSON.stringify(oldGuard));
    let injected = false;
    let error: LockUnavailable | undefined;
    try {
      await acquireLock(lock, 'test', {
        afterGuardStaleDecision: async () => {
          if (injected) return;
          injected = true;
          await writeFile(guard, JSON.stringify(newGuard));
        },
      });
    } catch (e) {
      expect(e).toBeInstanceOf(LockUnavailable);
      error = e as LockUnavailable;
    }
    expect(injected).toBe(true);
    expect(error?.reason).toBe('held');
    expect(JSON.parse(await readFile(guard, 'utf8'))).toEqual(newGuard);
    expect(JSON.parse(await readFile(lock, 'utf8'))).toMatchObject({ nonce: 'old' });
    expect((await readdir(home)).filter(n => n.includes('.recovery') || n.endsWith('.tmp'))).toEqual([]);
  });

  it('恢复目录锁 owner 已死时回收，存活 owner 阻断并保留现场', async () => {
    const dead = await deadPid();
    const identity = await currentLockIdentity();
    await stale({ pid: dead });
    const guard = lock + '.reclaim';
    const recovery = guard + '.recovery';
    await writeFile(guard, JSON.stringify({ ...identity, pid: dead, nonce: 'dead-guard', kind: 'test' }));
    const deadNonce = 'dead-owner';
    await mkdir(recovery);
    await writeFile(path.join(recovery, 'owner-' + sha(deadNonce)),
      JSON.stringify({ ...identity, pid: dead, nonce: deadNonce, kind: 'test' }));
    const first = await acquireLock(lock, 'test');
    await first.release();
    expect(await readdir(home)).toEqual([]);

    await stale({ pid: dead });
    await writeFile(guard, JSON.stringify({ ...identity, pid: dead, nonce: 'dead-guard-2', kind: 'test' }));
    await mkdir(recovery);
    const liveNonce = 'live-owner';
    const liveName = 'owner-' + sha(liveNonce);
    await writeFile(path.join(recovery, liveName), JSON.stringify({ ...identity, nonce: liveNonce, kind: 'test' }));
    const error = await refusal(() => acquireLock(lock, 'test'));
    expect(error.reason).toBe('held');
    expect(JSON.parse(await readFile(path.join(recovery, liveName), 'utf8'))).toMatchObject({ nonce: liveNonce });
    expect(JSON.parse(await readFile(guard, 'utf8'))).toMatchObject({ nonce: 'dead-guard-2' });
    expect(JSON.parse(await readFile(lock, 'utf8'))).toMatchObject({ nonce: 'old' });
  });

  it('回收旧守卫时清理已死进程遗留的 staging 目录，保留活进程的 staging', async () => {
    const dead = await deadPid();
    const identity = await currentLockIdentity();
    await stale({ pid: dead });
    const guard = lock + '.reclaim';
    const recovery = guard + '.recovery';
    await writeFile(guard, JSON.stringify({ ...identity, pid: dead, nonce: 'dead-guard', kind: 'test' }));
    const deadNonce = 'stage-owner-dead';
    const deadStage = recovery + '.stage-' + randomUUID();
    await mkdir(deadStage);
    await writeFile(path.join(deadStage, 'owner-' + sha(deadNonce)),
      JSON.stringify({ ...identity, pid: dead, nonce: deadNonce, kind: 'test' }));
    const liveNonce = 'stage-owner-live';
    const liveStage = recovery + '.stage-' + randomUUID();
    await mkdir(liveStage);
    await writeFile(path.join(liveStage, 'owner-' + sha(liveNonce)),
      JSON.stringify({ ...identity, nonce: liveNonce, kind: 'test' }));
    const handle = await acquireLock(lock, 'test');
    await handle.release();
    expect(await readdir(home)).toEqual([path.basename(liveStage)]);
  });

  it('回收旧守卫时清理守卫前缀遗留的临时文件，不动无关临时文件', async () => {
    const dead = await deadPid();
    const identity = await currentLockIdentity();
    await stale({ pid: dead });
    const guard = lock + '.reclaim';
    await writeFile(guard, JSON.stringify({ ...identity, pid: dead, nonce: 'dead-guard', kind: 'test' }));
    await writeFile(guard + '.' + randomUUID() + '.tmp', 'leftover');
    await writeFile(path.join(home, 'other.tmp'), 'keep');
    const handle = await acquireLock(lock, 'test');
    await handle.release();
    expect(await readdir(home)).toEqual(['other.tmp']);
  });

  it('无锁无守卫时正常获取清理已确认 owner 死亡的恢复目录锁', async () => {
    const dead = await deadPid();
    const identity = await currentLockIdentity();
    const recovery = lock + '.reclaim.recovery';
    const ownerNonce = 'dead-owner';
    await mkdir(recovery);
    await writeFile(path.join(recovery, 'owner-' + sha(ownerNonce)),
      JSON.stringify({ ...identity, pid: dead, nonce: ownerNonce, kind: 'test' }));
    const handle = await acquireLock(lock, 'test');
    await handle.release();
    expect(await readdir(home)).toEqual([]);
  });

  it('清理 unlink 残留锁后、发布新锁前被强杀遗留的死亡守卫与恢复目录锁', async () => {
    const dead = await deadPid();
    const identity = await currentLockIdentity();
    const guard = lock + '.reclaim';
    const recovery = guard + '.recovery';
    await writeFile(guard, JSON.stringify({ ...identity, pid: dead, nonce: 'dead-guard', kind: 'test' }));
    const ownerNonce = 'dead-owner';
    await mkdir(recovery);
    await writeFile(path.join(recovery, 'owner-' + sha(ownerNonce)),
      JSON.stringify({ ...identity, pid: dead, nonce: ownerNonce, kind: 'test' }));
    const handle = await acquireLock(lock, 'test');
    await handle.release();
    expect(await readdir(home)).toEqual([]);
  });

  it('无锁时正常获取清理已确认死亡的遗留守卫', async () => {
    const dead = await deadPid();
    const identity = await currentLockIdentity();
    const guard = lock + '.reclaim';
    await writeFile(guard, JSON.stringify({ ...identity, pid: dead, nonce: 'dead-guard', kind: 'test' }));
    const handle = await acquireLock(lock, 'test');
    await handle.release();
    expect(await readdir(home)).toEqual([]);
  });

  it('正常获取清理锁前缀下已死进程遗留的标准 UUID 临时文件', async () => {
    const dead = await deadPid();
    const identity = await currentLockIdentity();
    const tmp = lock + '.' + randomUUID() + '.tmp';
    await writeFile(tmp, JSON.stringify({ ...identity, pid: dead, nonce: 'dead-tmp', kind: 'test' }));
    const handle = await acquireLock(lock, 'test');
    await handle.release();
    expect(await readdir(home)).toEqual([]);
  });

  it('正常获取清理保留存活或无法判定的守卫、恢复目录与临时文件', async () => {
    const identity = await currentLockIdentity();
    const guard = lock + '.reclaim';
    const recovery = guard + '.recovery';
    const liveGuard: LockRecord = { ...identity, nonce: 'live-guard', kind: 'test' };
    await writeFile(guard, JSON.stringify(liveGuard));
    const liveNonce = 'live-owner';
    await mkdir(recovery);
    await writeFile(path.join(recovery, 'owner-' + sha(liveNonce)),
      JSON.stringify({ ...identity, nonce: liveNonce, kind: 'test' }));
    const liveTmp = lock + '.' + randomUUID() + '.tmp';
    await writeFile(liveTmp, JSON.stringify({ ...identity, nonce: 'live-tmp', kind: 'test' }));
    const badTmp = lock + '.' + randomUUID() + '.tmp';
    await writeFile(badTmp, '{bad');
    const handle = await acquireLock(lock, 'test');
    await handle.release();
    expect((await readdir(home)).sort()).toEqual([
      path.basename(guard), path.basename(recovery), path.basename(liveTmp), path.basename(badTmp),
    ].sort());
    expect(JSON.parse(await readFile(guard, 'utf8'))).toEqual(liveGuard);
    expect(JSON.parse(await readFile(path.join(recovery, 'owner-' + sha(liveNonce)), 'utf8')))
      .toMatchObject({ nonce: liveNonce });
  });

  it('release 只删除自己的锁，不删除被替换的活锁', async () => {
    const handle = await acquireLock(lock, 'test');
    const identity = await currentLockIdentity();
    const other: LockRecord = { ...identity, nonce: 'other-nonce', kind: 'test' };
    await writeFile(lock, JSON.stringify(other));
    await handle.release();
    expect(JSON.parse(await readFile(lock, 'utf8'))).toEqual(other);
    const error = await refusal(() => acquireLock(lock, 'test'));
    expect(error.reason).toBe('held');
    await rm(lock);
  });

  it('重启前异常退出留下的锁和守卫，持有者已不在时回收', async () => {
    const dead = await deadPid();
    const identity = await currentLockIdentity();
    const boot = identity.boot.split(':')[0] + ':1700000000000';
    await stale({ pid: dead, boot });
    await writeFile(lock + '.reclaim', JSON.stringify({ ...identity, pid: dead, boot, nonce: 'old-guard', kind: 'test' }));
    const first = await acquireLock(lock, 'test');
    await first.release();
    // 旧 pid 被重启后的另一个进程占用
    await stale({ boot, startedAt: identity.startedAt - 60_000 });
    const second = await acquireLock(lock, 'test');
    await second.release();
    expect(await readdir(home)).toEqual([]);
  });

  it('开机标识不同但进程仍在时不回收，并给出进程编号', async () => {
    const identity = await currentLockIdentity();
    await stale({ boot: identity.boot.split(':')[0] + ':1700000000000' });
    const error = await refusal(() => acquireLock(lock, 'test'));
    expect(error).toMatchObject({ reason: 'held', pid: process.pid });
    expect(error.message).toContain(String(process.pid));
  });

  it.runIf(process.platform === 'win32')('旧 pid 被无权限查询的系统进程复用时回收', async () => {
    // pid 4 是 Windows 的 System 进程，普通权限打不开
    await stale({ pid: 4, startedAt: 1_700_000_000_000 });
    const handle = await acquireLock(lock, 'test');
    await handle.release();
    expect(await readdir(home)).toEqual([]);
  });
});
