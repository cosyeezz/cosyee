import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { DecisionStore } from '../../claude/decisionStore.js';
import { cleanCompactFocus, createDecisionHost } from './decisions.js';

const beforePrompt = '即将压缩：补记遗漏，整理纪要，再用 request_compaction 写接力重点（目标、进度、下一步、未解决的问题）。';

const SID = '11111111-2222-4333-8444-555555555555';
const call = (name: string, args: Record<string, unknown>, overrides: Record<string, unknown> = {}) => ({
  name, args, sessionId: SID, accountId: 'a1', cwd: '/tmp', ...overrides,
});
const textOf = (res: { content: { type: string; text?: string }[] }) => res.content[0]?.text ?? '';

/** 旧版本留下的归档，只读保留 */
const seedArchive = () => {
  const file = store.archivePath(SID);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '## 第 1 版 · 1970-01-01T00:00:02.000Z · 3 → 2\n- 甲\n- 乙\n- 丙\n');
};

let dir: string;
let store: DecisionStore;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-decision-host-'));
  store = new DecisionStore(dir);
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

it('record_decision 只追加：校验类型、拒绝子代理，成功只回“已记录，继续”', () => {
  const onChange = vi.fn();
  const host = createDecisionHost({ store, now: () => 1000, onChange });
  for (const args of [{}, { text: 1 }]) {
    expect(host.record_decision(call('record_decision', args))).toMatchObject({
      isError: true, content: [{ text: 'text 必须是字符串' }],
    });
  }
  expect(host.record_decision(call('record_decision', { text: 'x' }, { subagent: true }))).toMatchObject({
    isError: true,
    content: [{ text: 'record_decision 只能在主会话调用，不能在子代理中调用。' }],
  });
  expect(host.record_decision(call('record_decision', { text: '   ' }))).toMatchObject({
    isError: true, content: [{ text: '内容不能为空' }],
  });
  expect(onChange).not.toHaveBeenCalled();
  expect(store.list(SID)).toEqual([]);

  expect(host.record_decision(call('record_decision', { text: '用 SQLite，单机免运维' })))
    .toEqual({ content: [{ type: 'text', text: '已记录，继续' }] });
  expect(onChange).toHaveBeenLastCalledWith(SID, store.list(SID), 0);
  expect(textOf(host.record_decision(call('record_decision', { text: '- 规则 A\n\n- 规则 B' })))).toBe('已记录，继续');
  expect(store.list(SID).map((x) => x.text)).toEqual(['用 SQLite，单机免运维', '规则 A', '规则 B']);
  expect(onChange).toHaveBeenCalledTimes(2);
});

it('传 all 时不改纪要，返回要编辑的文件位置', () => {
  const onChange = vi.fn();
  const host = createDecisionHost({ store, onChange });
  store.append(SID, '规则', 100);
  const res = host.record_decision(call('record_decision', { all: '- 只剩一条' }));
  expect(res.isError).toBe(true);
  expect(textOf(res)).toContain(store.filePath(SID).replaceAll('\\', '/'));
  expect(store.list(SID).map((x) => x.text)).toEqual(['规则']);
  expect(onChange).not.toHaveBeenCalled();
});

it('纪要超过 2,000 字时随工具结果提醒整理，每增 500 字再提醒', () => {
  const host = createDecisionHost({ store });
  const record = (n: number) => textOf(host.record_decision(call('record_decision', { text: '字'.repeat(n) })));
  expect(record(1990)).toBe('已记录，继续');
  expect(record(99)).toBe('已记录，继续\n\n纪要已 2091 字，请整理，然后继续当前任务。');
  expect(record(400)).toBe('已记录，继续');
  expect(record(99)).toBe('已记录，继续\n\n纪要已 2592 字，请整理，然后继续当前任务。');
});

it('cleanCompactFocus 折叠空白与换行', () => {
  expect(cleanCompactFocus('  keep   plan\n\tnext:\r\nstep B  ')).toBe('keep plan next: step B');
  expect(cleanCompactFocus('   \n\t  ')).toBe('');
});

it('压缩前用定稿提示，压缩后带回原文，不附归档路径', () => {
  const host = createDecisionHost({ store });
  seedArchive();
  const file = store.notes.prepare(SID).file;
  const raw = '# 需求\n- 甲\n  - 细节 #3\n\n说明段落';
  fs.writeFileSync(file, raw);
  expect(host.compactContext({ sessionId: SID, phase: 'before' })).toBe(beforePrompt);
  expect(host.compactContext({ sessionId: SID, phase: 'after' })).toBe(`【纪要】\n${raw}`);
  host.markCompacted(SID);
  expect(host.takeReminders('a1', SID)).toEqual([`【纪要】\n${raw}`]);
});

it('request_compaction 首次返回清单并清洗 focus，再次返回已排期，子代理被拒', () => {
  const host = createDecisionHost({ store, now: () => 100 });
  store.append(SID, '- 采用方案 A', 100);
  const subagent = host.request_compaction(call('request_compaction', { focus: 'x' }, { subagent: true }));
  expect(subagent).toMatchObject({
    isError: true,
    content: [{ text: 'request_compaction can only be called from the main conversation, not from a subagent.' }],
  });
  expect(host.takeCompactRequest(SID)).toBeNull();

  const first = host.request_compaction(call('request_compaction', { focus: '  目标\n\t一   二  ' }));
  expect(textOf(first)).toBe(`${beforePrompt}\n\n完成后以一行状态结束本轮。`);
  expect(host.takeCompactRequest(SID)).toBe('目标 一 二');
  expect(host.takeCompactRequest(SID)).toBeNull();

  const second = host.request_compaction(call('request_compaction', { focus: '第二轮' }));
  expect(textOf(second)).toBe('Compaction scheduled. End your turn now with a one-line status.');
  expect(host.takeCompactRequest(SID)).toBe('第二轮');

  // focus 非字符串按空串处理
  host.request_compaction(call('request_compaction', { focus: 42 }));
  expect(host.takeCompactRequest(SID)).toBe('');
  host.request_compaction(call('request_compaction', {}));
  expect(host.takeCompactRequest(SID)).toBe('');
});

it('无纪要时 before 仍登记清单，after 返回 null', () => {
  const host = createDecisionHost({ store });
  expect(host.compactContext({ sessionId: SID, phase: 'before' })).toBe(beforePrompt);
  expect(host.compactContext({ sessionId: SID, phase: 'after' })).toBeNull();
  expect(host.request_compaction(call('request_compaction', {}))).toMatchObject({
    content: [{ text: expect.stringContaining('Compaction scheduled.') }],
  });
});

it('markCompacted 清除清单标记并投递一次纪要提醒；无纪要或已取走返回空', () => {
  const host = createDecisionHost({ store });
  store.append(SID, '- 结论', 1000);
  host.compactContext({ sessionId: SID, phase: 'before' });
  expect(textOf(host.request_compaction(call('request_compaction', {})))).toContain('Compaction scheduled.');
  host.markCompacted(SID);
  expect(textOf(host.request_compaction(call('request_compaction', {})))).toContain('完成后以一行状态结束本轮。');
  expect(host.takeReminders('a1', SID)).toEqual([`【纪要】\n${store.notes.raw(SID)}`]);
  expect(host.takeReminders('a1', SID)).toEqual([]);
  expect(host.takeReminders('a1', 'other-session')).toEqual([]);

  host.markCompacted('other-session');
  expect(host.takeReminders('a1', 'other-session')).toEqual([]);
  // 无纪要时提醒已被消费，之后新增纪要不会补发旧提醒
  store.append('other-session', '- 后来补充', 2000);
  expect(host.takeReminders('a1', 'other-session')).toEqual([]);
});

it('resetCycle 复位压缩周期，之后 request_compaction 重新返回清单；不丢弃未取走的压缩请求', () => {
  const host = createDecisionHost({ store });
  store.append(SID, '- 结论', 1000);
  expect(textOf(host.request_compaction(call('request_compaction', { focus: '第一次' }))))
    .toContain('完成后以一行状态结束本轮。');
  host.resetCycle(SID);
  expect(host.takeCompactRequest(SID)).toBe('第一次');
  const again = host.request_compaction(call('request_compaction', {}));
  expect(textOf(again)).toBe(`${beforePrompt}\n\n完成后以一行状态结束本轮。`);
  expect(textOf(host.request_compaction(call('request_compaction', {}))))
    .toContain('Compaction scheduled.');

  host.compactContext({ sessionId: SID, phase: 'before' });
  expect(textOf(host.request_compaction(call('request_compaction', {}))))
    .toContain('Compaction scheduled.');
  host.resetCycle(SID);
  expect(textOf(host.request_compaction(call('request_compaction', {}))))
    .toContain('完成后以一行状态结束本轮。');
});

it('returnReminders 归还已取走的提醒，下一次取走后再归还不会重复；无提醒时不投递', () => {
  const host = createDecisionHost({ store });
  store.append(SID, '- 结论', 1000);
  host.markCompacted(SID);
  const expected = [`【纪要】\n${store.notes.raw(SID)}`];
  expect(host.takeReminders('a1', SID)).toEqual(expected);
  expect(host.takeReminders('a1', SID)).toEqual([]);
  host.returnReminders('a1', SID);
  expect(host.takeReminders('a1', SID)).toEqual(expected);
  expect(host.takeReminders('a1', SID)).toEqual([]);

  host.returnReminders('a1', 'empty-session');
  expect(host.takeReminders('a1', 'empty-session')).toEqual([]);
  store.append('empty-session', '- 后来补充', 2000);
  expect(host.takeReminders('a1', 'empty-session')).toEqual([]);
});

it('snapshot 返回当前纪要与已归档条数', () => {
  const host = createDecisionHost({ store });
  expect(host.snapshot(SID)).toEqual({ items: [], archived: 0 });
  seedArchive();
  store.append(SID, '- 甲\n- 丁', 2000);
  expect(host.snapshot(SID)).toEqual({
    items: store.list(SID),
    archived: 2,
  });
});
