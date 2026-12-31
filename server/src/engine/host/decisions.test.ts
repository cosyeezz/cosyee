import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { DecisionStore } from '../../claude/decisionStore.js';
import { createDecisionHost } from './decisions.js';

const accepted = '压缩请求已受理，将在安全点压缩。请结束本轮。';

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
  vi.restoreAllMocks();
  expect(path.dirname(dir)).toBe(os.tmpdir());
  expect(path.basename(dir)).toMatch(/^cosyee-decision-host-/);
  fs.rmSync(dir, { recursive: true, force: true });
});

it('record_decision 只追加：校验类型、拒绝子代理，成功只回“已记录，继续”', () => {
  const onChange = vi.fn();
  const host = createDecisionHost({ store, now: () => 1000, onChange });
  for (const args of [{}, { text: 1 }]) {
    expect(host.record_decision(call('record_decision', args), SID)).toMatchObject({
      isError: true, content: [{ text: 'text 必须是字符串' }],
    });
  }
  expect(host.record_decision(call('record_decision', { text: 'x' }, { subagent: true }), SID)).toMatchObject({
    isError: true,
    content: [{ text: 'record_decision 只能在主会话调用，不能在子代理中调用。' }],
  });
  expect(host.record_decision(call('record_decision', { text: '   ' }), SID)).toMatchObject({
    isError: true, content: [{ text: '内容不能为空' }],
  });
  expect(onChange).not.toHaveBeenCalled();
  expect(store.list(SID)).toEqual([]);

  expect(host.record_decision(call('record_decision', { text: '用 SQLite，单机免运维' }), SID))
    .toEqual({ content: [{ type: 'text', text: '已记录，继续' }] });
  expect(onChange).toHaveBeenLastCalledWith(SID, store.list(SID), 0);
  for (const text of ['- 规则 A\n\n- 规则 B', '先做甲。再做乙。', 'One. Two.']) {
    expect(host.record_decision(call('record_decision', { text }), SID).isError).toBe(true);
  }
  expect(store.list(SID).map((x) => x.text)).toEqual(['用 SQLite，单机免运维']);
  expect(onChange).toHaveBeenCalledTimes(1);
});

it('拒绝 all 和额外字段，不改纪要也不指引改文件', () => {
  const onChange = vi.fn();
  const host = createDecisionHost({ store, onChange });
  store.append(SID, '规则', 100);
  for (const args of [{ all: '' }, { all: '替换', text: '新增' }, { text: '新增', other: true }]) {
    const res = host.record_decision(call('record_decision', args), SID);
    expect(res.isError).toBe(true);
    expect(textOf(res)).toBe('仅支持用 text 追加新记录，不支持替换旧内容。');
  }
  expect(store.list(SID).map((x) => x.text)).toEqual(['规则']);
  expect(onChange).not.toHaveBeenCalled();
});

it('共享宿主拒绝工具调用冒用另一会话，不写入也不广播', () => {
  const onChange = vi.fn();
  const host = createDecisionHost({ store, onChange });
  const forged = call('record_decision', { text: '越权' }, { sessionId: 'other' });
  expect(host.handlers.record_decision(forged, SID).isError).toBe(true);
  expect(store.list('other')).toEqual([]);
  expect(store.list(SID)).toEqual([]);
  expect(onChange).not.toHaveBeenCalled();
});

it('仅正文超过 2000 Unicode 字提醒一次，重启不重复，整理变短后可再次提醒', () => {
  let host = createDecisionHost({ store });
  const record = (n: number) => textOf(host.record_decision(call('record_decision', { text: '😀'.repeat(n) }), SID));
  const reminder = '已记录，继续\n纪要已超过 2000 字，请使用 organize_decision 工具读取并整理纪要。';
  expect(record(2000)).toBe('已记录，继续');
  expect(record(1)).toBe(reminder);
  host = createDecisionHost({ store: new DecisionStore(dir) });
  expect(record(800)).toBe('已记录，继续');
  host.organize_decision(call('organize_decision', { action: 'read' }), SID);
  expect(host.organize_decision(call('organize_decision', { action: 'organize', text: '短' }), SID).isError).toBeFalsy();
  expect(record(2000)).toBe(reminder);
});

it('整理只替换本轮已读部分，保留并发追加，不要求保留历史编号或限制字数', () => {
  const onChange = vi.fn();
  const host = createDecisionHost({ store, onChange });
  const run = (args: Record<string, unknown>, overrides = {}) => host.handlers.organize_decision(call('organize_decision', args, overrides), SID);
  const read = { action: 'read' };
  const save = { action: 'organize', text: '短\n- ' + '字'.repeat(2001) };
  store.replaceAll(SID, '- 旧 #3');
  expect(run(save).isError).toBe(true);
  expect(run(read, { subagent: true })).toMatchObject({
    isError: true, content: [{ text: 'organize_decision 只能在主会话调用，不能在子代理中调用。' }],
  });
  expect(run(read, { subagent: true, sessionId: 'other' })).toMatchObject({
    isError: true, content: [{ text: '纪要会话归属不符' }],
  });
  expect(run(read, { sessionId: 'other' }).isError).toBe(true);
  expect(textOf(run(read))).toBe('- 旧 #3\n');
  expect(run(save, { turnId: 'other' }).isError).toBe(true);
  expect(run({ action: 'organize', text: ' ' }).isError).toBe(true);
  store.append(SID, '新\n标题：');
  expect(run(save).isError).toBeFalsy();
  expect(store.list(SID).map(item => item.text)).toEqual(['短', '字'.repeat(2001), '新', '标题：']);
  expect(run(save).isError).toBe(true);
  expect(onChange).toHaveBeenCalledTimes(1);
});

it.each([undefined, 'turn-1'])('同轮重读复用首次边界，不覆盖读取后追加的内容（%s）', turnId => {
  const host = createDecisionHost({ store });
  const run = (args: Record<string, unknown>) => host.organize_decision(call('organize_decision', args, { turnId }), SID);
  store.append(SID, '甲😀');
  const first = run({ action: 'read' });
  expect(textOf(first)).toBe('- 甲😀\n');
  store.append(SID, '乙');
  expect(run({ action: 'read' })).toEqual(first);
  store.append(SID, '丙');
  expect(run({ action: 'organize', text: '整理甲' }).isError).toBeFalsy();
  expect(store.notes.raw(SID)).toBe('- 整理甲\n- 乙\n- 丙\n');
  expect(textOf(run({ action: 'read' }))).toBe(store.notes.raw(SID));
});

it('重读时原件被替换，拒绝续用或自动扩大旧边界', () => {
  const host = createDecisionHost({ store });
  const run = (args: Record<string, unknown>) => host.organize_decision(call('organize_decision', args), SID);
  store.append(SID, '甲');
  run({ action: 'read' });
  store.replaceAll(SID, '- 甲\n- 乙');
  expect(run({ action: 'read' }).isError).toBe(true);
  expect(run({ action: 'organize', text: '整理甲' }).isError).toBe(true);
  expect(textOf(run({ action: 'read' }))).toBe('- 甲\n- 乙\n');
});

it('拒绝过期边界，原子替换失败不改原件也不广播', () => {
  const onChange = vi.fn();
  const host = createDecisionHost({ store, onChange });
  const read = () => host.organize_decision(call('organize_decision', { action: 'read' }), SID);
  const save = () => host.organize_decision(call('organize_decision', { action: 'organize', text: '整理' }), SID);
  store.append(SID, '旧');
  read();
  host.resetCycle(SID);
  expect(save().isError).toBe(true);
  read();
  store.replaceAll(SID, '新');
  expect(save().isError).toBe(true);
  read();
  vi.spyOn(fs, 'renameSync').mockImplementation(() => { throw new Error('busy'); });
  expect(save().isError).toBe(true);
  expect(store.notes.raw(SID)).toBe('- 新\n');
  expect(onChange).not.toHaveBeenCalled();
});

it('压缩前无清单，压缩后只给原件位置和先读指引，不附正文和归档', () => {
  const host = createDecisionHost({ store });
  seedArchive();
  const file = store.notes.prepare(SID).file;
  const raw = '# 需求\n- 甲\n  - 细节 #3\n\n说明段落';
  fs.writeFileSync(file, raw);
  expect(host.compactContext({ sessionId: SID, phase: 'before' })).toBeNull();
  expect(host.compactContext({ sessionId: SID, phase: 'after' })).toBeNull();
  expect(host.compactContext({ sessionId: SID, phase: 'after', recordAllowed: false })).toBeNull();
  const hint = host.compactContext({ sessionId: SID, phase: 'after', recordAllowed: true });
  expect(hint).toContain(file);
  expect(hint).toContain('读完核心纪要');
  expect(hint).toContain('暂停依赖它的操作');
  expect(hint).toContain('用户最新明确要求和决定优先');
  expect(hint).toContain('不要重复委派');
  expect(hint).not.toMatch(/需求|细节 #3|第 1 版/);
});

it('request_compaction 只登记无参请求，子代理被拒', () => {
  const host = createDecisionHost({ store, now: () => 100 });
  store.append(SID, '- 采用方案 A', 100);
  const subagent = host.request_compaction(call('request_compaction', { focus: 'x' }, { subagent: true }));
  expect(subagent).toMatchObject({
    isError: true,
    content: [{ text: 'request_compaction can only be called from the main conversation, not from a subagent.' }],
  });
  expect(host.takeCompactRequest(SID)).toBeNull();

  expect(host.request_compaction(call('request_compaction', { focus: '重点' }))).toMatchObject({
    isError: true, content: [{ text: 'request_compaction 不接受参数。' }],
  });
  expect(host.takeCompactRequest(SID)).toBeNull();
  expect(textOf(host.request_compaction(call('request_compaction', {})))).toBe(accepted);
  expect(host.takeCompactRequest(SID)).toBe('');
  expect(host.takeCompactRequest(SID)).toBeNull();
});

it('无纪要时只解析会话位置，不创建文件', () => {
  const host = createDecisionHost({ store });
  const file = store.notes.filePath(SID);
  expect(host.compactContext({ sessionId: SID, phase: 'before' })).toBeNull();
  expect(host.compactContext({ sessionId: SID, phase: 'after', recordAllowed: true })).toContain(file);
  expect(fs.existsSync(file)).toBe(false);
});

it('resetCycle 不丢弃未取走的压缩请求，也不恢复旧清单', () => {
  const host = createDecisionHost({ store });
  expect(textOf(host.request_compaction(call('request_compaction', {})))).toBe(accepted);
  host.resetCycle(SID);
  expect(host.takeCompactRequest(SID)).toBe('');
  expect(textOf(host.request_compaction(call('request_compaction', {})))).toBe(accepted);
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
