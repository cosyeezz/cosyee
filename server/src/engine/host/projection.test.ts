import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { EngineSession } from '../contract.js';
import { CcShaper } from '../adapters/codex/common/frames.js';
import { handoffNote } from '../../session/coordinator/handoffNote.js';
import { CodexProjection } from './projection.js';

type Entry = { uuid: string; type: string };
let root: string, file: string, entries: Entry[], pending: boolean;
let projection: CodexProjection;
const entry = (uuid: string): Entry => ({ uuid, type: 'user' });
const range = (from: number, to: number, tag = 'm') => Array.from({ length: to - from + 1 }, (_, i) => entry(tag + (from + i)));
const invoke = vi.fn(async (_cap: string, _op: string, { messageId }: { messageId: string }) => {
  entries = entries.slice(0, entries.findIndex(e => e.uuid === messageId));
  return { prefill: [] };
});
const session = {
  sessionId: '33333333-3333-4333-8333-333333333333', invoke,
  async history({ before = Infinity, limit = 200 } = {}) {
    const end = Math.min(entries.length, before - 1);
    const start = Math.max(1, end - limit + 1);
    return { version: 'v', entries: entries.slice(start - 1, end), range: { startLine: start, endLine: end } };
  },
} as unknown as EngineSession;
const open = () => new CodexProjection(session, root, { pending: () => pending, done: () => { pending = false; } });
const rows = () => fs.readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line) as Record<string, unknown>);
const ids = () => rows().map(r => r.uuid);

beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-projection-'));
  vi.stubEnv('COSYEE_HOME', root);
  vi.stubEnv('CLAUDE_CONFIG_DIR', path.join(root, 'claude'));
  entries = range(1, 600);
  pending = false;
  invoke.mockClear();
  projection = open();
  file = projection.file;
  await projection.sync();
});
afterEach(() => { vi.unstubAllEnvs(); });

it('Codex 同一显示块的两条消息：投影不拆行，交接只取末条', async () => {
  const shaper = new CcShaper({ source: 'codex', sessionId: session.sessionId, cwd: root, model: 'test' });
  shaper.push({ type: 'turnStart' });
  shaper.push({ type: 'textDelta', text: '先查', itemId: 'a' });
  shaper.push({ type: 'textDelta', text: '说明', itemId: 'b' });
  entries.push(...shaper.push({ type: 'turnEnd', stopReason: 'stop' }).filter(e => e.type === 'assistant') as Entry[]);
  await projection.sync();
  const projected = rows().slice(600);
  expect(projected).toMatchObject([{ message: { content: [{ text: '先查说明' }] } }]);
  expect(handoffNote({ ok: true, interrupted: false, turnEvents: projected })).toEqual({ ok: true, text: '说明' });
});

/** 行号、父子关系和引擎库完全一致 */
function check() {
  expect(ids()).toEqual(entries.map(e => e.uuid));
  rows().forEach((r, i, all) => {
    expect(r.v2Line).toBe(i + 1);
    expect(r.parentUuid).toBe(i ? all[i - 1].uuid : null);
  });
}

it.each([1, 2, 300, 599])('引擎库回退到第 %i 行又写了新内容：截到共同部分再补写', async keep => {
  entries = [...entries.slice(0, keep), ...range(1, 700, 'n')];
  await open().sync();
  check();
});
it('文件比引擎库多出几行：截掉', async () => {
  entries = entries.slice(0, 597);
  await projection.sync();
  check();
});
it('一行都对不上：没有回退过就不动文件，回退过才清空重写', async () => {
  const before = fs.readFileSync(file);
  entries = range(1, 3, 'n');
  await expect(open().sync()).rejects.toThrow('投影与会话分支不一致');
  expect(fs.readFileSync(file).equals(before)).toBe(true);
  pending = true;
  await open().sync();
  check();
  expect(pending).toBe(false);
});
it('末行写到一半断电：截掉残行后补写', async () => {
  const line = Buffer.from('{"uuid":"x","text":"中文');
  fs.appendFileSync(file, line.subarray(0, line.length - 1));
  entries.push(entry('m601'));
  await open().sync();
  check();
});
it('旧历史的残行补不回来：不动文件', async () => {
  fs.writeFileSync(file, '{"uuid":"old","type":"user"}\n{"uuid":"o');
  const before = fs.readFileSync(file, 'utf8');
  await expect(open().sync()).rejects.toThrow('末行不完整');
  expect(fs.readFileSync(file, 'utf8')).toBe(before);
});
it('回退：文件跟着截断，前面的旧历史保留', async () => {
  const old = '{"uuid":"old","type":"user"}\n';
  fs.writeFileSync(file, old);
  const p = open();
  await p.sync();
  await p.rewind('m10');
  expect(ids()).toEqual(['old', ...range(1, 9).map(e => e.uuid)]);
  entries.push(entry('n1'));
  await p.sync();
  expect(rows().at(-1)).toMatchObject({ uuid: 'n1', parentUuid: 'm9', v2Line: 10 });
});
it('回退和读事件同时来同步：不重复写', async () => {
  const task = projection.rewind('m500');
  await Promise.all([task, projection.sync(), projection.sync()]);
  check();
});
it('文件换行不支持截断或找不到目标：不执行回退', async () => {
  await expect(projection.rewind('nope')).rejects.toThrow('锚点');
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replaceAll('\n', '\r\n'));
  await expect(open().rewind('m10')).rejects.toThrow('换行格式');
  expect(invoke).not.toHaveBeenCalled();
});
it('引擎拒绝回退：文件不变，之后照常写', async () => {
  invoke.mockRejectedValueOnce(Error('拒绝'));
  await expect(projection.rewind('m10')).rejects.toThrow('拒绝');
  entries.push(entry('m601'));
  await projection.sync();
  check();
});
