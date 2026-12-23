import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { nativeEvidence, nativeFile } from './nativeEvidence.js';
import type { RecordData } from './store.js';

const dir = () => mkdtempSync(join(tmpdir(), 'cosyee-evidence-'));
function history(rows: object[], tail = '\n') {
  const file = join(dir(), 'h.jsonl');
  writeFileSync(file, rows.map(row => JSON.stringify(row)).join('\n') + tail);
  return file;
}
const claude = (uuid: string | undefined) => ({ type: 'user', uuid, message: { role: 'user', content: 'x' } });
const codex = (key: string, id: string) => ({ type: 'event_msg', payload: { type: 'user_message', [key]: id } });
const pi = (clientMessageId: string) => ({ type: 'message', message: { role: 'user', clientMessageId } });

it.each([
  ['Claude 用户行', 'claude', [claude('m')], 'present'],
  ['Claude 插话附件', 'claude', [claude('o'), { type: 'attachment', attachment: { source_uuid: 'm' } }], 'present'],
  ['Claude 完整历史里没有', 'claude', [claude('o'), { type: 'assistant', uuid: 'm' }], 'absent'],
  ['Claude 用户行缺编号', 'claude', [claude(undefined), claude('o')], 'unknown'],
  ['Claude 没有任何用户行', 'claude', [{ type: 'summary' }], 'unknown'],
  ['Claude 压缩后查不到', 'claude', [{ type: 'system', subtype: 'compact_boundary' }, claude('o')], 'unknown'],
  ['Claude 压缩后仍能查到', 'claude', [{ type: 'system', subtype: 'compact_boundary' }, claude('m')], 'present'],
  ['Codex 下划线字段', 'codex', [codex('client_user_message_id', 'm')], 'present'],
  ['Codex 驼峰字段', 'codex', [codex('clientUserMessageId', 'm')], 'present'],
  ['Codex 没查到不算没送达', 'codex', [codex('client_user_message_id', 'o')], 'unknown'],
  ['Pi 用户消息', 'pi', [pi('m')], 'present'],
  ['Pi 没查到不算没送达', 'pi', [pi('o')], 'unknown'],
])('%s', async (_, engine, rows, expected) => {
  expect(await nativeEvidence(history(rows), engine, ['m'])).toBe(expected);
});

it('同批任一条已写入就算整组送达', async () => {
  expect(await nativeEvidence(history([claude('b')]), 'claude', ['a', 'b'])).toBe('present');
});

it('末行残缺、坏行、空文件、缺文件、空编号都查不清', async () => {
  for (const file of [history([claude('o')], ''), history([claude('o')], '\n{"type":\n'), history([], ''), join(dir(), 'none'), undefined]) {
    expect(await nativeEvidence(file, 'claude', ['m'])).toBe('unknown');
  }
  expect(await nativeEvidence(history([claude('o')]), 'claude', [])).toBe('unknown');
});

it('原生文件：找到给路径，确认没有给 null，编号不合法或重名给 undefined', async () => {
  const home = dir();
  const row = (type: string, id?: string) => ({ account: { type, machine: 'local', accountId: 'a' },
    native: id && { kind: 'x', id } }) as unknown as RecordData;
  expect(await nativeFile(row('codex', 't1'), home)).toBeNull();
  const day = join(home, 'sessions', '2026', '12');
  mkdirSync(day, { recursive: true });
  writeFileSync(join(day, 'rollout-1-t1.jsonl'), '');
  writeFileSync(join(home, 'sessions', 'p.jsonl'), '');
  expect(await nativeFile(row('codex', 't1'), home)).toBe(join(day, 'rollout-1-t1.jsonl'));
  expect(await nativeFile(row('codex', 't2'), home)).toBeNull();
  writeFileSync(join(day, 'rollout-2-t1.jsonl'), '');
  expect(await nativeFile(row('codex', 't1'), home)).toBeUndefined();
  expect(await nativeFile(row('pi', 'p.jsonl'), home)).toBe(join(home, 'sessions', 'p.jsonl'));
  expect(await nativeFile(row('pi', 'q.jsonl'), home)).toBeNull();
  for (const bad of [row('pi', '../p.jsonl'), row('codex'), row('claude', 't1')]) expect(await nativeFile(bad, home)).toBeUndefined();
});
