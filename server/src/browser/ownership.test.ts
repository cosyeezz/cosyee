import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sessionCallerOf, USER_BROWSER_CALLER } from './caller.js';
import { MAX_RESTORE_URLS, TabOwnership } from './ownership.js';

const id = (n: number) => n.toString(16).toUpperCase().padStart(32, '0');
const T1 = id(1);
const T2 = id(2);
const T3 = id(3);
const POP1 = id(4);
const POP2 = id(5);
const POP3 = id(6);

describe('TabOwnership', () => {
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cz-owners-'));
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('未登记的页签默认归用户 main；claim 登记归属与当前页', () => {
    const o = new TabOwnership();
    const sA = sessionCallerOf('session-a');
    expect(o.ownerOf(T1)).toBe(USER_BROWSER_CALLER);
    expect(o.recordOf(T1)).toBeNull();
    expect(o.isNonUser(T1)).toBe(false);

    o.claim(T1, sA, 'https://a.test');
    expect(o.ownerOf(T1)).toBe(sA);
    expect(o.recordOf(T1)).toEqual({ owner: sA, url: 'https://a.test' });
    expect(o.isNonUser(T1)).toBe(true);
    expect(o.currentOf(sA)).toBe(T1);
    expect(o.tabsOf(sA)).toEqual([T1]);

    // 同一调用方多页签 + touch 更新当前页
    o.claim(T2, sA, 'https://a2.test');
    expect(o.currentOf(sA)).toBe(T2);
    expect(o.tabsOf(sA)).toEqual([T1, T2]);
    o.touch(sA, T1);
    expect(o.currentOf(sA)).toBe(T1);

    // 别人 touch 不影响归属和当前页
    const sB = sessionCallerOf('session-b');
    o.touch(sB, T1);
    expect(o.currentOf(sB)).toBeNull();
    expect(o.ownerOf(T1)).toBe(sA);
  });

  it('弹窗按 openerId 继承归属，支持多级弹窗；用户页签的弹窗仍归用户', () => {
    const o = new TabOwnership();
    const sA = sessionCallerOf('session-a');
    o.claim(T1, sA, 'https://a.test');

    // 同步单级继承
    expect(o.inherit(POP1, T1, 'https://pop1.test')).toBe(sA);
    expect(o.ownerOf(POP1)).toBe(sA);
    // 多级继承（弹窗里再弹窗）
    expect(o.inherit(POP2, POP1, 'https://pop2.test')).toBe(sA);
    expect(o.ownerOf(POP2)).toBe(sA);

    // 批量多级继承（乱序输入也能沿链追完）
    const changed = o.inheritFromTargets([
      { targetId: POP3, openerId: POP2, url: 'https://pop3.test' },
      { targetId: T3, openerId: T2, url: 'https://user-pop.test' }, // T2 归用户，不继承
    ]);
    expect(changed).toBe(true);
    expect(o.ownerOf(POP3)).toBe(sA);
    expect(o.ownerOf(T3)).toBe(USER_BROWSER_CALLER);
  });

  it('移交 transfer：支持记录与清除 origin，移交给用户时删除记录并维护当前页', () => {
    const o = new TabOwnership();
    const sA = sessionCallerOf('session-a');
    o.claim(T1, sA, 'https://a.test');
    o.claim(T2, sA, 'https://a2.test');
    expect(o.currentOf(sA)).toBe(T2);

    // 主会话借给委派：记录 origin
    const r1 = o.transfer(T2, 'dlg-1', { recordOrigin: true });
    expect(r1).toEqual({ from: sA, to: 'dlg-1', origin: sA });
    expect(o.recordOf(T2)).toEqual({ owner: 'dlg-1', origin: sA, url: 'https://a2.test' });
    expect(o.currentOf('dlg-1')).toBe(T2);
    // 原主人当前页自动回退到剩余页签 T1
    expect(o.currentOf(sA)).toBe(T1);

    // 委派之间转交且继续记录 origin：保留原始借出方 sA
    const r2 = o.transfer(T2, 'dlg-2', { recordOrigin: true });
    expect(r2).toEqual({ from: 'dlg-1', to: 'dlg-2', origin: sA });
    expect(o.recordOf(T2)?.origin).toBe(sA);
    expect(o.currentOf('dlg-1')).toBeNull();

    // 归还给原主人（不记录 origin）：清除 origin
    const r3 = o.transfer(T2, sA);
    expect(r3).toEqual({ from: 'dlg-2', to: sA });
    expect(o.recordOf(T2)).toEqual({ owner: sA, url: 'https://a2.test' });

    // 移交给用户：记录移除，ownerOf 回到 main
    const r4 = o.transfer(T2, USER_BROWSER_CALLER);
    expect(r4).toEqual({ from: sA, to: USER_BROWSER_CALLER });
    expect(o.recordOf(T2)).toBeNull();
    expect(o.ownerOf(T2)).toBe(USER_BROWSER_CALLER);
    expect(o.currentOf(USER_BROWSER_CALLER)).toBe(T2);
  });

  it('见过的弹窗移交给用户后，重启前后均不再继承代理归属', () => {
    const filePath = path.join(dir, 'agent-popup.json');
    const o = new TabOwnership({ filePath });
    o.claim(T1, 'agent');
    o.inherit(POP1, T1);
    o.transfer(POP1, USER_BROWSER_CALLER);
    const targets = [{ targetId: T1 }, { targetId: POP1, openerId: T1 }];
    o.inheritFromTargets(targets);
    expect(o.ownerOf(POP1)).toBe(USER_BROWSER_CALLER);
    o.saveSync();
    const restored = new TabOwnership({ filePath });
    restored.load();
    restored.inheritFromTargets(targets);
    expect(restored.ownerOf(POP1)).toBe(USER_BROWSER_CALLER);
    restored.forget(POP1);
    expect(restored.hasSeen(POP1)).toBe(false);
    restored.dispose();
  });

  it('用户页签移交给代理后，旧用户弹窗重启前后仍归用户', () => {
    const filePath = path.join(dir, 'user-popup.json');
    const o = new TabOwnership({ filePath });
    const targets = [{ targetId: T1 }, { targetId: POP1, openerId: T1 }];
    o.inheritFromTargets(targets);
    o.transfer(T1, 'agent');
    o.inheritFromTargets(targets);
    expect(o.ownerOf(POP1)).toBe(USER_BROWSER_CALLER);
    o.saveSync();
    const restored = new TabOwnership({ filePath });
    restored.load();
    restored.inheritFromTargets(targets);
    expect(restored.ownerOf(POP1)).toBe(USER_BROWSER_CALLER);
    restored.prune(new Set([T1]));
    expect(restored.hasSeen(POP1)).toBe(false);
    restored.dispose();
  });

  it('旧快照不删除后来 claim、inherit 或 transfer 的记录与已见状态', () => {
    const o = new TabOwnership();
    o.claim(T1, 'agent');
    o.claim(T2, 'agent');
    o.markSeen(POP3);
    const revision = o.snapshotRevision();
    o.claim(T3, 'agent');
    o.inherit(POP1, T3);
    o.transfer(T2, 'main');
    o.prune(new Set(), revision);
    expect(o.hasSeen(T1)).toBe(false);
    expect(o.hasSeen(POP3)).toBe(false);
    expect(o.hasSeen(T2)).toBe(true);
    expect(o.ownerOf(T3)).toBe('agent');
    expect(o.ownerOf(POP1)).toBe('agent');
  });

  it('落盘恢复：同一 Chrome 实例按 targetId 完整恢复，换新 Chrome 仅保留主会话网址清单（最多 5 条 http/https）', () => {
    const file = path.join(dir, 'owners', 'default.json');
    const sA = sessionCallerOf('session-a');
    const o1 = new TabOwnership({ filePath: file, debounceMs: 10 });
    o1.bindChromeInstance('ws://127.0.0.1:9222/devtools/browser/chrome-1');

    // 主会话有 6 个 http/https + 1 个 about:blank，委派有 1 个 http
    for (let i = 1; i <= 6; i++) {
      o1.claim(id(i), sA, `https://s${i}.example.com`);
    }
    o1.claim(id(7), sA, 'about:blank');
    o1.touch(sA, id(3)); // 当前页是 s3
    o1.claim(id(8), 'dlg-1', 'https://delegate.example.com');
    o1.transfer(id(8), 'dlg-1', { recordOrigin: true });
    o1.saveSync();

    // 场景 1：服务重启，Chrome 仍是同一个实例 → targetId、origin、current 全部恢复
    const o2 = new TabOwnership({ filePath: file, debounceMs: 10 });
    o2.load();
    expect(o2.bindChromeInstance('ws://127.0.0.1:9222/devtools/browser/chrome-1')).toBe('same');
    expect(o2.ownerOf(id(3))).toBe(sA);
    expect(o2.currentOf(sA)).toBe(id(3));
    expect(o2.ownerOf(id(8))).toBe('dlg-1');

    // 场景 2：Chrome 退出后换了新实例 → 清空旧 targetId，仅保留主会话网址清单（当前页排第一，最多 5 条，过滤非 http/https，不含委派）
    const o3 = new TabOwnership({ filePath: file, debounceMs: 10 });
    o3.load();
    expect(o3.bindChromeInstance('ws://127.0.0.1:9333/devtools/browser/chrome-2')).toBe('new');
    expect(o3.hasNonUserTabs()).toBe(false);
    expect(o3.ownerOf(id(3))).toBe(USER_BROWSER_CALLER);
    expect(o3.pendingRestoreUrls('dlg-1')).toEqual([]);

    const urls = o3.pendingRestoreUrls(sA);
    expect(urls).toHaveLength(MAX_RESTORE_URLS);
    expect(urls[0]).toBe('https://s3.example.com');
    expect(urls.every((u) => u.startsWith('https://'))).toBe(true);

    // 消费后不再重复返回
    expect(o3.consumeRestoreUrls(sA)).toEqual(urls);
    expect(o3.pendingRestoreUrls(sA)).toEqual([]);
  });

  it('暂停随原 target 落盘，关闭、释放和实例切换都清理旧 target', () => {
    const filePath = path.join(dir, 'default.json');
    const caller = sessionCallerOf('restore');
    const store = new TabOwnership({ filePath });
    store.bindChromeInstance('first');
    store.claim(T1, caller, 'https://same.test');
    store.claim(T2, caller, 'https://same.test');
    store.claim(T3, 'delegate');
    for (const tid of [T1, T3, POP1, POP2]) store.pause(tid);
    store.forget(POP1);
    store.release('delegate');
    store.saveSync();
    store.load();
    expect([...store.paused.keys()]).toEqual([T1, POP2]);
    store.prune(new Set([T1, T2]));
    expect([...store.paused.keys()]).toEqual([T1]);
    store.bindChromeInstance('second');
    expect(store.paused.size).toBe(0);
    store.load();
    expect(store.pendingTabs(caller)).toEqual([
      { source: T2, url: 'https://same.test', paused: false },
      { source: T1, url: 'https://same.test', paused: true },
    ]);
  });

  it('旧网址没有接管证据时照常重建，新格式暂停字段未知时保守暂停', () => {
    const filePath = path.join(dir, 'legacy.json');
    const caller = sessionCallerOf('legacy');
    fs.writeFileSync(filePath, JSON.stringify({ sessionUrls: {
      [caller]: ['https://old.test', { url: 'https://new.test', source: T1 }],
    } }));
    const store = new TabOwnership({ filePath });
    store.load();
    expect(store.pendingTabs(caller)).toEqual([
      { url: 'https://old.test' }, { url: 'https://new.test', source: T1, paused: true },
    ]);
  });

  it('坏文件容错：损坏的 JSON 或非法结构静默回退为空状态且可正常继续写入', () => {
    const file = path.join(dir, 'owners', 'broken.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{not valid json!!!', 'utf8');

    const o = new TabOwnership({ filePath: file, debounceMs: 10 });
    expect(() => o.load()).not.toThrow();
    expect(o.hasNonUserTabs()).toBe(false);

    const sA = sessionCallerOf('session-a');
    o.claim(T1, sA, 'https://ok.test');
    o.saveSync();

    const o2 = new TabOwnership({ filePath: file });
    o2.load();
    expect(o2.ownerOf(T1)).toBe(sA);
  });

  it('防抖写与 prune / forget / release', async () => {
    const file = path.join(dir, 'owners', 'debounce.json');
    const o = new TabOwnership({ filePath: file, debounceMs: 25 });
    const sA = sessionCallerOf('session-a');
    o.claim(T1, sA, 'https://1.test');
    o.claim(T2, sA, 'https://2.test');
    expect(fs.existsSync(file)).toBe(false); // 防抖尚未落盘
    await vi.waitFor(() => expect(fs.existsSync(file)).toBe(true));
    expect(Object.keys(JSON.parse(fs.readFileSync(file, 'utf8')).tabs).sort()).toEqual([T1, T2]);

    expect(o.prune(new Set([T1]))).toEqual([T2]);
    expect(o.tabsOf(sA)).toEqual([T1]);
    expect(o.currentOf(sA)).toBe(T1);

    const released = o.release(sA);
    expect(released).toEqual([{ targetId: T1, owner: sA, url: 'https://1.test' }]);
    expect(o.tabsOf(sA)).toEqual([]);
    expect(o.currentOf(sA)).toBeNull();
    o.dispose();
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    expect(saved.tabs).toEqual({});
    expect(saved.current).toEqual({});
  });

  it('防抖异步写盘串行合并最新状态且不残留临时文件', async () => {
    const file = path.join(dir, 'owners', 'async.json');
    const o = new TabOwnership({ filePath: file, debounceMs: 5 });
    const sA = sessionCallerOf('async-a');
    try {
      for (let n = 1; n <= 20; n++) {
        o.claim(id(n), sA, `https://${n}.test`);
        o.touch(sA, id(n));
      }
      o.prune(new Set([id(20)]), o.snapshotRevision());
      await vi.waitFor(() => {
        const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
        expect(Object.keys(saved.tabs)).toEqual([id(20)]);
        expect(saved.current[sA]).toBe(id(20));
      });
      expect(fs.readdirSync(path.dirname(file)).filter(name => name.endsWith('.tmp'))).toEqual([]);
    } finally {
      o.dispose();
    }
  });

  it('异步写盘期间发生同步落盘时旧快照不覆盖新状态并清理 tmp', async () => {
    const file = path.join(dir, 'owners', 'race.json');
    const o = new TabOwnership({ filePath: file, debounceMs: 5 });
    const sA = sessionCallerOf('race-a');
    let releaseWrite!: () => void;
    let markStarted!: () => void;
    let markWritten!: () => void;
    const gate = new Promise<void>(resolve => { releaseWrite = resolve; });
    const started = new Promise<void>(resolve => { markStarted = resolve; });
    const written = new Promise<void>(resolve => { markWritten = resolve; });
    let first = true;
    const writeFile = fs.promises.writeFile.bind(fs.promises);
    const spy = vi.spyOn(fs.promises, 'writeFile').mockImplementation(async (p, data, opts) => {
      if (first && String(p).startsWith(file + '.')) {
        first = false;
        markStarted();
        await gate;
        await writeFile(p, data, opts);
        markWritten();
        return;
      }
      return writeFile(p, data, opts);
    });
    try {
      o.claim(T1, sA, 'https://old.test');
      await started;
      o.claim(T2, sA, 'https://new.test');
      o.dispose();
      expect(JSON.parse(fs.readFileSync(file, 'utf8')).tabs[T2]?.url).toBe('https://new.test');
      releaseWrite();
      await written;
      await vi.waitFor(() =>
        expect(fs.readdirSync(path.dirname(file)).filter(name => name.endsWith('.tmp'))).toEqual([]));
      const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
      expect(saved.tabs[T1]?.url).toBe('https://old.test');
      expect(saved.tabs[T2]?.url).toBe('https://new.test');
    } finally {
      releaseWrite();
      spy.mockRestore();
    }
  });

  it('异步写盘进行中再次请求只补写最新快照', async () => {
    const file = path.join(dir, 'owners', 'queued.json');
    const o = new TabOwnership({ filePath: file, debounceMs: 5 });
    const sA = sessionCallerOf('queued-a');
    let releaseWrite!: () => void;
    let markStarted!: () => void;
    const gate = new Promise<void>(resolve => { releaseWrite = resolve; });
    const started = new Promise<void>(resolve => { markStarted = resolve; });
    let first = true;
    const writeFile = fs.promises.writeFile.bind(fs.promises);
    const spy = vi.spyOn(fs.promises, 'writeFile').mockImplementation(async (p, data, opts) => {
      if (first && String(p).startsWith(file + '.')) {
        first = false;
        markStarted();
        await gate;
      }
      return writeFile(p, data, opts);
    });
    try {
      o.claim(T1, sA, 'https://one.test');
      await started;
      o.claim(T2, sA, 'https://two.test');
      const queued = o.saveAsync();
      releaseWrite();
      await queued;
      const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
      expect(saved.tabs[T1]?.url).toBe('https://one.test');
      expect(saved.tabs[T2]?.url).toBe('https://two.test');
      expect(fs.readdirSync(path.dirname(file)).filter(name => name.endsWith('.tmp'))).toEqual([]);
    } finally {
      releaseWrite();
      spy.mockRestore();
    }
  });
});
