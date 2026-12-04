// 共享 key 的生成 / 轮换 / 持久化与内网开关。临时目录，不碰真实 ~/.cosyee。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ACCESS_FILE, GatewayKeyStore, KEY_PREFIX, SHARE_KEY_FILE, keyEquals, newGatewayKey } from './keys.js';

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-keys-'));
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('newGatewayKey / keyEquals', () => {
  it('cbk_ 前缀 + 48 位十六进制，每次不同', () => {
    const a = newGatewayKey();
    expect(a).toMatch(/^cbk_[0-9a-f]{48}$/);
    expect(newGatewayKey()).not.toBe(a);
  });
  it('长度不同也能安全比较', () => {
    expect(keyEquals('abc', 'abc')).toBe(true);
    expect(keyEquals('abc', 'abd')).toBe(false);
    expect(keyEquals('abc', 'abcd')).toBe(false);
    expect(keyEquals('', 'abc')).toBe(false);
  });
});

describe('GatewayKeyStore', () => {
  it('没生成过 key 时一律不通过；get 生成并落盘，重复 get 不变', () => {
    const s = new GatewayKeyStore(() => dir);
    expect(s.matches('cbk_anything')).toBe(false);
    expect(s.matches('')).toBe(false);
    const k = s.get();
    expect(k.startsWith(KEY_PREFIX)).toBe(true);
    expect(s.get()).toBe(k);
    expect(JSON.parse(fs.readFileSync(path.join(dir, SHARE_KEY_FILE), 'utf8'))).toEqual({ key: k });
    expect(s.matches(k)).toBe(true);
    expect(s.matches(k + 'x')).toBe(false);
    expect(s.matches('')).toBe(false);
  });

  it('新实例读到磁盘上的同一把 key（没调用 get 也能校验）', () => {
    const k = new GatewayKeyStore(() => dir).get();
    const again = new GatewayKeyStore(() => dir);
    expect(again.matches(k)).toBe(true);
    expect(again.get()).toBe(k);
  });

  it('rotate 换新 key，旧 key 立即失效，新实例也只认新的', () => {
    const s = new GatewayKeyStore(() => dir);
    const old = s.get();
    const fresh = s.rotate();
    expect(fresh).not.toBe(old);
    expect(s.matches(old)).toBe(false);
    expect(s.matches(fresh)).toBe(true);
    const other = new GatewayKeyStore(() => dir);
    expect(other.matches(old)).toBe(false);
    expect(other.matches(fresh)).toBe(true);
  });

  it('文件里的 key 格式不对（前缀错 / 太短 / 坏 JSON）时重新生成', () => {
    for (const content of ['{"key":"short"}', '{"key":"zzz_0123456789012345678901234"}', 'not json', '[]']) {
      fs.writeFileSync(path.join(dir, SHARE_KEY_FILE), content);
      const s = new GatewayKeyStore(() => dir);
      expect(s.matches('short')).toBe(false);
      const k = s.get();
      expect(k).toMatch(/^cbk_[0-9a-f]{48}$/);
    }
  });

  it('dataDir 每次调用时才取值', () => {
    let cur = dir;
    const s = new GatewayKeyStore(() => cur);
    const a = s.get();
    const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-keys2-'));
    try {
      cur = dir2;
      // 已缓存：同一实例继续用内存里的 key
      expect(s.get()).toBe(a);
      expect(new GatewayKeyStore(() => cur).matches(a)).toBe(false);
    } finally {
      fs.rmSync(dir2, { recursive: true, force: true });
    }
  });

  it('内网开关：默认关，设置后持久化，坏文件视为关', () => {
    const s = new GatewayKeyStore(() => dir);
    expect(s.enabled()).toBe(false);
    s.setEnabled(true);
    expect(s.enabled()).toBe(true);
    expect(new GatewayKeyStore(() => dir).enabled()).toBe(true);
    s.setEnabled(false);
    expect(s.enabled()).toBe(false);
    fs.writeFileSync(path.join(dir, ACCESS_FILE), '{"enabled":"yes"}');
    expect(s.enabled()).toBe(false);
    fs.writeFileSync(path.join(dir, ACCESS_FILE), 'garbage');
    expect(s.enabled()).toBe(false);
  });
});
