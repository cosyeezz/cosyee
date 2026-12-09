import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
// @ts-expect-error 零依赖 .mjs 脚本没有类型声明
import { isOrphanProfile, seedLocalState, sweepOrphanProfiles } from './assets/scripts/lib.mjs';

let tmpDir = '';

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ui-profile-test-'));
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function makeProfile(name: string, owner?: { pid: number; startedAt: number }): string {
  const dir = path.join(tmpDir, name);
  fs.mkdirSync(dir);
  if (owner) fs.writeFileSync(path.join(dir, 'ui-shot-owner.json'), JSON.stringify(owner));
  return dir;
}

describe('截图浏览器临时配置目录', () => {
  it('seedLocalState 写入密码检查缓存，修改时间为 Chromium 时间戳（1601 起的微秒）', () => {
    const now = Date.UTC(2026, 11, 9, 12, 0, 0);
    seedLocalState(tmpDir, now);
    const state = JSON.parse(fs.readFileSync(path.join(tmpDir, 'Local State'), 'utf8'));
    expect(state.password_manager.os_password_blank).toBe(false);
    expect(state.password_manager.os_password_last_changed).toBe(String(BigInt(now) * 1000n + 11644473600000000n));
  });

  it('isOrphanProfile：属主存活不算残留，属主退出、超过 6 小时、无属主超过 1 小时算残留', () => {
    const now = Date.now();
    const alive = () => true;
    const dead = () => false;
    const owned = makeProfile('ui-shot-owned', { pid: 1234, startedAt: now - 60_000 });
    expect(isOrphanProfile(owned, now, alive)).toBe(false);
    expect(isOrphanProfile(owned, now, dead)).toBe(true);
    expect(isOrphanProfile(owned, now + 7 * 3600_000, alive)).toBe(true);

    const legacy = makeProfile('ui-shot-legacy');
    expect(isOrphanProfile(legacy, now, alive)).toBe(false);
    expect(isOrphanProfile(legacy, now + 2 * 3600_000, alive)).toBe(true);
  });

  it('sweepOrphanProfiles 只删属主已退出的 ui-shot 目录，正在用的和其他目录不动', () => {
    const now = Date.now();
    const mine = makeProfile('ui-shot-mine01', { pid: process.pid, startedAt: now });
    // 进程号上限远小于这个值，必然不存在
    const orphan = makeProfile('ui-shot-dead01', { pid: 2 ** 30, startedAt: now });
    fs.writeFileSync(path.join(orphan, 'Local State'), '{}');
    const other = makeProfile('other-dir');

    const removed = sweepOrphanProfiles(tmpDir, now);

    expect(removed).toEqual([orphan]);
    expect(fs.existsSync(orphan)).toBe(false);
    expect(fs.existsSync(mine)).toBe(true);
    expect(fs.existsSync(other)).toBe(true);
  }, 30_000);
});
