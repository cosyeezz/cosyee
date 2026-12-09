import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { TriggerConflicts } from './triggerConflicts.js';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) fs.rmSync(dir, { force: true, recursive: true }); });

it('去重启动，验证分票、错归属和未确认，失败保留成功快照', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trigger-conflicts-'));
  dirs.push(dir);
  const catalog = ['a', 'b', 'c'].map((name, i) => ({ name, description: '😀'.repeat([100, 101, 2301][i]!), target: 'skill:user:' + name }));
  const visible = vi.fn(async () => ({ catalog, source: 'session' as const, sessionId: 's' }));
  const scan = vi.fn(async () => JSON.stringify([
    { a: 'a', b: 'b', reason: '分票', queries: [{ query: 'split', owner: null }, { query: 'other', owner: null }] },
    { a: 'a', b: 'c', reason: '错归属', queries: [{ query: 'wrong', owner: 'c' }, { query: 'other', owner: null }] },
    { a: 'c', b: 'b', reason: '正确', queries: [{ query: 'ok', owner: 'c' }, { query: 'other', owner: null }] },
  ]));
  let split = 0;
  const route = vi.fn(async (_sys: string, prompt: string) => JSON.stringify({ skill:
    prompt.endsWith('split') ? (++split === 1 ? 'a' : 'b') : prompt.endsWith('ok') ? 'c' : null }));
  const job = new TriggerConflicts(dir, visible, scan, route);
  expect(job.start().status).toBe('running');
  expect(job.start().status).toBe('running');
  await vi.waitFor(() => expect(job.status().status).toBe('idle'));
  expect(visible).toHaveBeenCalledTimes(1);
  expect(scan).toHaveBeenCalledTimes(1);
  expect(route).toHaveBeenCalledTimes(18);
  const last = job.status().last!;
  expect(last).toMatchObject({ source: 'session', sessionId: 's', totalDescChars: 2502, totalDescLevel: 'warn', descBudget: 2500 });
  expect(last.skills.map(s => s.level)).toEqual(['ok', 'warn', 'reject']);
  expect(last.pairs.map(p => p.confirmed)).toEqual([true, true, false]);
  expect(last.pairs[0]!.queries[0]!.picks).toEqual({ a: 1, b: 2 });
  scan.mockResolvedValue('invalid');
  job.start();
  await vi.waitFor(() => expect(job.status().status).toBe('failed'));
  expect(scan).toHaveBeenCalledTimes(3);
  expect(job.status().last).toEqual(last);
  expect(new TriggerConflicts(dir, visible, scan, route).status().last).toEqual(last);
});
