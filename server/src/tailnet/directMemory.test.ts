import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { DirectMemory } from './directMemory.js';

const input = { scope: 'nodeA/net1|nodeB/net2', peer: 'B', title: 'verified', port: 10240, reverse: false };
let home: string;
let memory: DirectMemory;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'direct-memory-'));
  memory = new DirectMemory(home, 'account-A');
});
afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

it('isolates accounts across switches, including identical strategies and clear', () => {
  memory.record(input);
  const id = memory.list()[0].id;
  const other = new DirectMemory(home, 'account-B');
  expect(other.list()).toEqual([]);
  expect(other.match(input.scope)).toEqual([]);
  other.record(input);
  other.manage('delete', id);
  other.outcome(id, false);
  expect(other.list()[0]).toMatchObject({ failures: 0 });
  other.manage('clear');
  expect(other.list()).toEqual([]);
  expect(new DirectMemory(home, 'account-A').match(input.scope)[0].id).toBe(id);
});

it('blocks blank identity and invalid rules without touching disk', () => {
  const blank = new DirectMemory(home, '  ');
  blank.record(input);
  blank.manage('clear');
  expect(blank.list()).toEqual([]);
  for (const port of [10239, 65536, 20000.5, NaN, Infinity, '10240']) memory.record({ ...input, port: port as number });
  memory.record({ ...input, scope: ' ' });
  memory.record({ ...input, reverse: 1 as unknown as boolean });
  memory.record({ ...input, manual: null as unknown as boolean });
  expect(fs.readdirSync(home)).toEqual([]);
});

it('matches newest first by exact network pair and action, even after a rename', () => {
  memory.record(input);
  memory.record({ ...input, port: 65535 });
  memory.record({ ...input, reverse: true });
  memory.record({ ...input, peer: 'renamed' });
  expect(memory.match('nodeA/net1|nodeB/net3')).toEqual([]);
  expect(memory.match(input.scope).map(r => [r.port, r.reverse, r.successes])).toEqual([
    [10240, false, 2], [10240, true, 1], [65535, false, 1],
  ]);
  expect(memory.list()[0].peer).toBe('renamed');
  expect(memory.list()[0]).not.toHaveProperty('port');
});

it('persists consecutive failures separately from totals and respects user controls', () => {
  memory.record(input);
  const id = memory.list()[0].id;
  for (const ok of [false, false, true, false, false]) memory.outcome(id, ok);
  expect(memory.match(input.scope)).toHaveLength(1);
  memory.outcome(id, false);
  expect(memory.match(input.scope)).toEqual([]);
  expect(memory.list()[0]).toMatchObject({ enabled: false, successes: 2, failures: 5 });
  memory.manage('enable', id);
  memory.outcome(id, false);
  expect(memory.match(input.scope)).toHaveLength(1);
  memory.manage('disable', id);
  memory.record(input);
  expect(memory.match(input.scope)).toEqual([]);
  memory.manage('delete', id);
  expect(memory.list()).toEqual([]);
});

it('never replays manual entries, even when enabled', () => {
  memory.record({ ...input, manual: true });
  memory.manage('enable', memory.list()[0].id);
  expect(memory.match(input.scope)).toEqual([]);
  memory.record(input);
  expect(memory.list()).toHaveLength(2);
  expect(memory.match(input.scope)).toHaveLength(1);
});

it('hashes path components and scope, drops arbitrary actions and rejects corrupt stored rules', () => {
  const owner = '../account-A/../../other';
  const store = new DirectMemory(home, owner);
  const extra = { ...input, command: 'unexpected-action' };
  store.record(extra);
  const dir = path.join(home, 'tailnet', 'direct-experiences');
  const [name] = fs.readdirSync(dir);
  expect(name).toMatch(/^[a-f0-9]{64}\.json$/);
  const file = path.join(dir, name);
  const raw = fs.readFileSync(file, 'utf8');
  for (const text of [owner, input.scope, extra.command]) expect(raw).not.toContain(text);
  const data = JSON.parse(raw);
  data.rules[0].port = 80;
  fs.writeFileSync(file, JSON.stringify(data));
  expect(store.match(input.scope)).toEqual([]);
  fs.writeFileSync(file, '{');
  expect(store.list()).toEqual([]);
});
