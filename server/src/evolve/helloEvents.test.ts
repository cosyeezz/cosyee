import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { HelloEventStore, normalizeHelloEvent } from './helloEvents.js';

const DAY = 86_400_000;

describe('normalizeHelloEvent', () => {
  it('校验 wsKey 与 cmd', () => {
    expect(normalizeHelloEvent(null)).toBeTypeOf('string');
    expect(normalizeHelloEvent({ cmd: 'root' })).toBe('wsKey 必填');
    expect(normalizeHelloEvent({ wsKey: 'w', cmd: 'nope' })).toMatch(/^cmd 只能是/);
  });

  it('列表截断到 50 项、字符串截断到 300 字；hit 只认 true；sessionId / args 可选', () => {
    const r = normalizeHelloEvent({
      wsKey: ' w ',
      cmd: 'read',
      leaves: [...Array.from({ length: 60 }, (_, i) => `l${i}`), 3, ''],
      paths: ['x'.repeat(400)],
      hit: 'yes',
    });
    if (typeof r === 'string') throw new Error(r);
    expect(r.wsKey).toBe('w');
    expect(r.leaves).toHaveLength(50);
    expect(r.paths[0]).toHaveLength(300);
    expect(r.hit).toBe(false);
    expect(r).not.toHaveProperty('sessionId');
    expect(r).not.toHaveProperty('args');
    const r2 = normalizeHelloEvent({ wsKey: 'w', cmd: 'miss', sessionId: 's1', args: 'q', hit: true });
    expect(r2).toMatchObject({ sessionId: 's1', args: 'q', hit: true, leaves: [], paths: [] });
  });
});

describe('HelloEventStore', () => {
  let dir: string;
  let now = 0;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hello-events-'));
    now = 100 * DAY;
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('append 带时间写入，since 过滤并升序，跳过坏行', () => {
    const store = new HelloEventStore(dir, () => now);
    store.append({ wsKey: 'a', cmd: 'root', leaves: [], paths: [], hit: true });
    now += 10;
    store.append({ wsKey: 'b', cmd: 'open', leaves: [], paths: [], hit: true });
    fs.appendFileSync(path.join(dir, 'hello-events.jsonl'), 'not json\n{"at":"x"}\n');
    const all = store.since(0);
    expect(all.map((e) => e.wsKey)).toEqual(['a', 'b']);
    expect(store.since(now).map((e) => e.wsKey)).toEqual(['b']);
  });

  it('没有文件时 since 为空、prune 为 0；prune 删掉过期与坏行', () => {
    const store = new HelloEventStore(dir, () => now);
    expect(store.since(0)).toEqual([]);
    expect(store.prune()).toBe(0);
    store.append({ wsKey: 'old', cmd: 'root', leaves: [], paths: [], hit: true });
    now += 61 * DAY;
    store.append({ wsKey: 'new', cmd: 'root', leaves: [], paths: [], hit: true });
    expect(store.prune(60)).toBe(1);
    expect(store.since(0).map((e) => e.wsKey)).toEqual(['new']);
    expect(store.prune(60)).toBe(0);
  });
});
