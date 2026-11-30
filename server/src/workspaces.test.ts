import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_VIDEO_SETTINGS } from '@cosyee/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { StateStore, sanitizeVideoSettings } from './workspaces.js';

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
});
