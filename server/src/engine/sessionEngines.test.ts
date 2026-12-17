import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { requireKnownBinding, SessionEngines } from './sessionEngines.js';

describe('SessionEngines', () => {
  let dir: string;
  let file: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'session-engines-'));
    file = path.join(dir, 'session-engines.json');
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('无记录默认 claude，且不落盘', () => {
    const t = new SessionEngines(file);
    expect(t.get('s1')).toEqual({ engine: 'claude' });
    expect(t.has('s1')).toBe(false);
    expect(fs.existsSync(file)).toBe(false);
  });

  it('set 后落盘，重新加载可读回', () => {
    const t = new SessionEngines(file);
    t.set('s1', { engine: 'agy', nativeId: 'n-1' });
    t.set('s2', { engine: 'pi' });
    const t2 = new SessionEngines(file);
    expect(t2.get('s1')).toEqual({ engine: 'agy', nativeId: 'n-1' });
    expect(t2.get('s2')).toEqual({ engine: 'pi' });
  });

  it('delete 后回到 claude 并落盘', () => {
    const t = new SessionEngines(file);
    t.set('s1', { engine: 'agy' });
    t.delete('s1');
    expect(t.get('s1')).toEqual({ engine: 'claude' });
    expect(new SessionEngines(file).has('s1')).toBe(false);
    t.delete('nope'); // 不存在不报错
  });

  it('损坏文件按空表处理', () => {
    fs.writeFileSync(file, '{bad');
    expect(new SessionEngines(file).get('x').engine).toBe('claude');
  });

  it.each(['gpt', 'toString', ''])('未知绑定 %j 在其他会话写入和删除后仍原样保留', engine => {
    const old = { engine, accountId: 'old-account', nativeId: 'old-native' };
    fs.writeFileSync(file, JSON.stringify({ a: old }));
    const t = new SessionEngines(file);
    expect(t.has('a')).toBe(true);
    expect(t.get('a')).toEqual(old);
    expect(() => requireKnownBinding(t.get('a'))).toThrow('引擎不可用');
    t.set('b', { engine: 'pi' });
    t.delete('b');
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ a: old });
    expect(new SessionEngines(file).get('a')).toEqual(old);
  });
});
