import { createHash } from 'node:crypto';
import fs from 'node:fs';
import io from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeAll, expect, it, vi } from 'vitest';
import { encodeCwd } from '../../paths.js';
import { filterHistory, filterHistoryPage } from '../../transcript.js';
import {
  legacyAdoption, readLegacySessionSource,
  type LegacyBackend, type LegacySessionInput, type LegacySourceHost,
} from './legacySessionSource.js';

// 使用原 setupFiles 为这个测试文件独占的目录，随它一起回收。
const base = process.env.COSYEE_HOME!;
if (!base || path.dirname(base) !== os.tmpdir() || fs.realpathSync.native(base) !== base) throw new Error('缺少隔离目录');
const cwd = base;
const projects = path.join(base, 'projects');
const engineProjects = path.join(base, 'engine-projects');
const delegate = path.join(base, 'delegate');
const sessions = path.join(base, 'pi');
const piFile = path.join(sessions, 'old.jsonl');
const project = (root: string) => path.join(root, encodeCwd(cwd));
const other = path.join(engineProjects, '000-other');
const id = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const file = (n: number, dir = project(engineProjects)) => path.join(dir, id(n) + '.jsonl');
const timestamp = '2024-03-01T12:00:00.000Z';
const user = (uuid: string, content: string, parentUuid: string | null = null) =>
  ({ type: 'user', uuid, parentUuid, timestamp, message: { role: 'user', content } });
// 故意混合附件与非 Claude 帧，验证旧读兼容性；旧 TranscriptStore 自身不写 queued_command。
const rows = [
  user('u1', '一'),
  { type: 'assistant', uuid: 'a1', parentUuid: 'u1', timestamp, message: {
    id: 'm1', role: 'assistant', model: 'old-model', usage: { input_tokens: 10, cache_read_input_tokens: 90 },
    content: [{ type: 'tool_use', name: 'Read', id: 'tool', input: {} }],
  } },
  { type: 'custom-title', customTitle: '旧标题' },
  user('gone', '回退前', 'a1'),
  { type: 'assistant', uuid: 'discard', parentUuid: 'gone', message: { id: 'dead', content: '旧回答' } },
  user('u2', '分叉后', 'a1'),
  { ...user('child', '旁支'), isSidechain: true },
  { type: 'attachment', uuid: 'queued', parentUuid: 'u2',
    attachment: { type: 'queued_command', commandMode: 'prompt', prompt: '追问', source_uuid: 'source' } },
  { type: 'system', subtype: 'compact_boundary', uuid: 'compact', parentUuid: null, logicalParentUuid: 'queued',
    compactMetadata: { preTokens: 80, postTokens: 10 } },
  user('u3', '最后一轮', 'compact'),
  { type: 'assistant', uuid: 'a3', parentUuid: 'u3', message: { role: 'assistant', id: 'm3', content: '完成' } },
];
const lines = rows.map(row => JSON.stringify({ ...row, sessionId: id(1), cwd }));
const single = (n: number, text: string) => JSON.stringify({ ...user('u', text), sessionId: id(n), cwd });
const spaced = [' \t', single(14, '  原文  '), '\t', '\r\r',
  JSON.stringify({ ...user('next', '第二轮', 'u'), sessionId: id(14), cwd }), ' \t\r'];
const notice = '<cosyee-delegate-notification>委派已完成</cosyee-delegate-notification>';
const nativeLines = [
  user('question', '原提问'),
  { type: 'assistant', uuid: 'working', parentUuid: 'question', message: { role: 'assistant', content: '执行中' } },
  { type: 'attachment', uuid: 'interruption', parentUuid: 'working', attachment: {
    type: 'queued_command', commandMode: 'prompt', source_uuid: 'queued-input',
    prompt: [{ type: 'text', text: '补充要求' }, { type: 'text', text: '继续执行' }],
  } },
  { type: 'attachment', uuid: 'notification', parentUuid: 'interruption', attachment: {
    type: 'queued_command', commandMode: 'prompt', source_uuid: 'delegate-result', prompt: notice,
  } },
  { type: 'assistant', uuid: 'done', parentUuid: 'notification', message: { role: 'assistant', content: '结束' } },
].map(row => JSON.stringify({ ...row, sessionId: id(16), timestamp, cwd }));
const host: LegacySourceHost = {
  projects, engineProjects, delegateProjects: account => account === 'old' ? delegate : undefined,
  backends: new Map<string, LegacyBackend>([
    ['claude', { kind: 'claude' }], ['pi', { kind: 'file', sessions }],
    ['agy', { kind: 'session' }], ['codex', { kind: 'thread' }],
  ]),
  accountState: (_engine, account) => account === 'old' ? 'ready' : undefined,
};
const binding = { engine: 'codex', accountId: 'old', nativeId: 'thread-1' };
const native = { engine: 'claude', accountId: 'old' };
const read = (n: number, extra: Partial<LegacySessionInput> = {}, source = host, signal?: AbortSignal) =>
  readLegacySessionSource(source, { id: id(n), cwd, binding, kind: 'chat', ...extra }, signal);

const marker = '🌊汉字';
const sample = single(8, marker);
const blockBytes = 256 * 1024;
const prefixBytes = Buffer.byteLength(sample.slice(0, sample.indexOf(marker)));
const splitContent = '0123456789abcdef'.repeat(blockBytes / 16).slice(0, blockBytes - 1 - prefixBytes) + marker;
const splitRow = single(8, splitContent);
const pageRows = Array.from({ length: 122 }, (_, i) => JSON.stringify({
  ...user('q' + i, '第' + (i + 1) + '轮', i ? 'q' + (i - 1) : null), sessionId: id(17), cwd,
}));

beforeAll(() => {
  const files: [string, string | Buffer][] = [
    [file(1), lines.join('\r\n')],
    [file(2, project(projects)), single(2, '原生')],
    [file(3, project(projects)), single(3, '共享优先')], [file(3), single(3, '其他根')],
    [file(4, other), single(4, '其他项目')], [file(4), single(4, 'cwd 优先')],
    [file(5, project(delegate)), single(5, '委派')],
    [file(6), JSON.stringify(user('u', '未记录目录'))],
    [file(7), Buffer.concat([Buffer.from(single(7, '第一行') + '\n{bad\n\n{bad\n'), Buffer.from([0xff, 10]),
      Buffer.from(single(2, '其他会话') + '\n' + JSON.stringify(user('tail', '仍可读', 'u')) + '\n{"type":"user"')])],
    [file(8), splitRow],
    [file(9), '{"type":"custom-title","customTitle":"空"}\n'],
    [file(10), single(10, '截断测试')], [file(11), single(11, '替换测试')],
    [file(12), Buffer.concat([Buffer.from(single(12, '已提交') + '\n{"type":"user","text":"'), Buffer.from([0xf0, 0x9f])])],
    [file(13, project(projects)), single(13, '共享')], [file(13, project(delegate)), single(13, '隔离')],
    [file(14), spaced.join('\n')],
    [file(15), Buffer.concat([Buffer.from(single(15, '首行') + '\n\u00a0\n\u000b\n'), Buffer.from([0xff])])],
    [file(16, project(projects)), nativeLines.join('\n')],
    [file(17), pageRows.join('\n')],
    [file(18), single(18, '保留') + '\n{"type":1}'],
    [file(19), single(19, '保留') + '\n{"type":"user"'],
    [file(20), single(20, '保留') + '\nnull'],
    [file(21), Buffer.from(single(21, splitContent)).subarray(0, blockBytes + 1)],
    [piFile, '{"type":"session"}\n'],
  ];
  for (const dir of [projects, engineProjects, delegate, sessions, project(projects), project(engineProjects),
    project(delegate), other]) fs.mkdirSync(dir);
  for (const [name, content] of files) fs.writeFileSync(name, content, { flag: 'wx' });
});
afterEach(() => { vi.restoreAllMocks(); });

it('对照旧消费者，保留标题镜像、真实行号、范围、压缩和缓存元数据', async () => {
  const result = await read(1, { cwd: undefined });
  expect(result.diagnostics).toEqual([]);
  const history = result.history!;
  const stat = fs.statSync(file(1));
  expect(history.version).toBe('6.' + stat.size + '.' + stat.mtimeMs);
  expect(history.page().entries).toEqual(filterHistory(lines));
  expect(history.page().entries?.at(-1)?.customTitle).toBe('旧标题');
  for (const q of [{ turns: 'all' }, { turns: 1 }, { turns: 2, before: 10 }, { limit: 1 }, { before: 6 }] as const) {
    expect(history.page(q)).toEqual({ version: history.version, ...filterHistoryPage(lines, q) });
  }
  expect(history.page({ turns: 1 }).range).toMatchObject({ startLine: 10, endLine: 11, totalTurns: 4 });
  expect(history.page({ turns: 1 }).meta).toMatchObject({ cache: [{ id: 'm1' }], compactions: [{ id: 'compact' }] });
  const since = history.version;
  expect(history.page({ since, turns: 1 })).toEqual({ version: since, unchanged: true });
  expect(history.page({ since, turns: 1, before: 10 }).range?.endLine).toBe(9);
  expect(history.page({ turns: 1, before: 10 }).meta).toBeUndefined();
  expect(result.plan).toMatchObject({
    action: { type: 'store', frameLines: [1, 2, 6, 9, 10, 11] },
    source: { origin: 'engine-projects', file: file(1), sha256: createHash('sha256').update(lines.join('\r\n')).digest('hex') },
    lastActiveAt: Date.parse(timestamp), adoption: { value: { title: '旧标题', model: 'old-model', cwd } },
  });
});

it('定位限于活动分支，不能越过回退点或 before，按目标真实提问轮补齐连续区间', async () => {
  const history = (await read(1)).history!;
  for (const locate of ['u1', 'm1', 'tool']) {
    expect(history.page({ locate, before: 10, turns: 1 }).range).toMatchObject({ startLine: 1, endLine: 9 });
  }
  expect(history.page({ locate: 'source', since: history.version }).range).toMatchObject({ startLine: 8, endLine: 11 });
  for (const locate of ['gone', 'dead', 'child', 'u3', 'm3']) {
    expect(history.page({ locate, before: 10 })).toEqual({ version: history.version, entries: [] });
  }
  expect(history.page({ turns: 'all' }).entries?.map(e => e.uuid)).toEqual(['u1', 'a1', 'u2', 'queued', 'compact', 'u3', 'a3']);
});

it('JSON 空白物理行不阻止导入，保留行号、正文与旧分页', async () => {
  const result = await read(14);
  expect(result.diagnostics).toEqual([]);
  expect(result.history!.issues).toEqual([]);
  expect(result.plan?.action).toEqual({ type: 'store', frameLines: [2, 5] });
  const history = result.history!;
  expect(history.page().entries).toEqual(filterHistory(spaced));
  for (const q of [{ turns: 1 }, { before: 5, turns: 1 }, { turns: 'all' }] as const) {
    expect(history.page(q)).toEqual({ version: history.version, ...filterHistoryPage(spaced, q) });
  }
  expect(history.page({ before: 5 }).entries?.[0].message.content).toBe('  原文  ');
});

it('非 JSON 空白及非法尾字节分别诊断，不把非法字节当成等待续写的半个字符', async () => {
  const result = await read(15);
  expect(result.diagnostics).toEqual(['damaged-history']);
  expect(result.plan).toBeUndefined();
  expect(result.history!.issues).toEqual([
    { code: 'invalid-line', line: 2, count: 2 }, { code: 'invalid-utf8', line: 4, count: 1 },
  ]);
});

it('Claude 原生插话独立开轮，委派通知跟随该轮，缺绑定时仍可按来源定位', async () => {
  const result = await read(16, { binding: native });
  expect(result.plan?.action).toEqual({ type: 'native' });
  const history = result.history!;
  const last = history.page({ turns: 1 });
  expect(last).toEqual({ version: history.version, ...filterHistoryPage(nativeLines, { turns: 1 }) });
  expect(last.range).toMatchObject({ totalTurns: 2, startLine: 3, endLine: 5 });
  expect(last.entries).toMatchObject([
    { type: 'attachment', uuid: 'interruption', parentUuid: 'working',
      attachment: { prompt: '补充要求\n继续执行', source_uuid: 'queued-input' } },
    { type: 'attachment', uuid: 'notification', parentUuid: 'interruption',
      attachment: { prompt: notice, source_uuid: 'delegate-result' } },
    { type: 'assistant', parentUuid: 'notification' },
  ]);
  expect(history.page({ locate: 'queued-input', before: 3 }).entries).toEqual([]);
  expect(history.page({ turns: 1, before: 3 }).range).toMatchObject({ startLine: 1, endLine: 2 });
  const unbound = await read(16, { binding: undefined });
  expect(unbound.diagnostics).toEqual(['missing-binding']);
  expect(unbound.plan).toBeUndefined();
  for (const locate of ['queued-input', 'delegate-result']) {
    expect(unbound.history!.page({ locate })).toEqual(last);
  }
});

it('跨 256 KiB 拆开的四字节 UTF-8 在完整无换行尾行只出现一次', async () => {
  const bytes = Buffer.from(splitRow);
  expect(bytes.indexOf(Buffer.from(marker))).toBe(blockBytes - 1);
  expect(bytes.length).toBeGreaterThan(blockBytes);
  expect(bytes.at(-1)).toBe(0x7d);
  const result = await read(8);
  expect(result.diagnostics).toStrictEqual([]);
  const history = result.history!;
  expect(history.issues).toStrictEqual([]);
  expect(history.sha256).toBe(createHash('sha256').update(bytes).digest('hex'));
  const full = history.page();
  expect(full.entries).toHaveLength(1);
  expect(full.entries![0]!.message.content).toBe(splitContent);
  expect(full).toStrictEqual({ version: history.version, entries: filterHistory([splitRow]) });
  for (const query of [{ turns: 1 }, { limit: 1, before: 2 }, { limit: 1, before: 1 }] as const) {
    expect(history.page(query)).toStrictEqual({ version: history.version, ...filterHistoryPage([splitRow], query) });
  }
});

it('默认 120 条的分页与显式前页拼接后严格等于完整旧视图', async () => {
  const result = await read(17);
  expect(result.diagnostics).toStrictEqual([]);
  const history = result.history!;
  const full = history.page();
  expect(full).toStrictEqual({ version: history.version, entries: filterHistory(pageRows) });
  const last = history.page({ before: 123 });
  expect(last.entries).toHaveLength(120);
  expect(last).toStrictEqual({ version: history.version, ...filterHistoryPage(pageRows, { before: 123, limit: 120 }) });
  expect(last.range).toMatchObject({ startLine: 3, endLine: 122 });
  const query = { before: last.range!.startLine, limit: 2 };
  const first = history.page(query);
  expect(first).toStrictEqual({ version: history.version, ...filterHistoryPage(pageRows, query) });
  expect([...first.entries!, ...last.entries!]).toStrictEqual(full.entries);
});

it('完整但结构非法的无换行 JSON 末行与真正半行分别诊断', async () => {
  for (const [n, code] of [[18, 'invalid-line'], [20, 'invalid-line'], [19, 'incomplete-tail']] as const) {
    const result = await read(n);
    expect(result.history!.issues).toStrictEqual([{ code, line: 2, count: 1 }]);
    expect(result.history!.page().entries).toStrictEqual(filterHistory([single(n, '保留')]));
    expect(result.diagnostics).toStrictEqual(['damaged-history']);
    expect(result.plan).toBeUndefined();
  }
});

it('跨块四字节字符被截断时不返回半条记录或导入计划', async () => {
  const bytes = fs.readFileSync(file(21));
  expect(bytes.length).toBe(blockBytes + 1);
  expect(bytes.subarray(-2)).toStrictEqual(Buffer.from(marker).subarray(0, 2));
  const result = await read(21);
  expect(result.history!.issues).toStrictEqual([{ code: 'incomplete-tail', line: 1, count: 1 }]);
  expect(result.history!.page().entries).toStrictEqual([]);
  expect(result.diagnostics).toStrictEqual(['damaged-history', 'empty-history']);
  expect(result.plan).toBeUndefined();
});

it('坏行、非法 UTF-8、其他会话和真实半行保留诊断，不移动物理行游标或生成计划', async () => {
  const result = await read(7);
  expect(result.diagnostics).toEqual(['damaged-history']);
  expect(result.plan).toBeUndefined();
  expect(result.history!.issues).toEqual([
    { code: 'invalid-line', line: 2, count: 2 }, { code: 'invalid-utf8', line: 5, count: 1 },
    { code: 'session-mismatch', line: 6, count: 1 }, { code: 'incomplete-tail', line: 8, count: 1 },
  ]);
  expect(result.history!.page({ turns: 1 }).range).toMatchObject({ startLine: 7, endLine: 7 });
  expect(result.history!.page().entries?.map(e => e.uuid)).toEqual(['u', 'tail']);
  const cut = await read(12);
  expect(cut.history!.issues).toEqual([{ code: 'incomplete-tail', line: 2, count: 1 }]);
  expect(cut.history!.page().entries).toHaveLength(1);
  expect(cut.plan).toBeUndefined();
});

it('明确绑定只向原后端和原会话提供旧参数，配置优先于扫描值', async () => {
  for (const engine of ['agy', 'codex']) {
    const state = vi.fn(() => 'ready' as const);
    const result = await read(1, { binding: { ...binding, engine }, kind: 'automation',
      model: 'configured', effort: 'high', title: '宿主标题' }, { ...host, accountState: state });
    expect(state).toHaveBeenCalledWith(engine, 'old');
    expect(legacyAdoption(result, engine, id(1))).toMatchObject({ backend: 'remote',
      value: { engine, accountId: 'old', nativeId: 'thread-1', cwd, kind: 'automation',
        model: 'configured', effort: 'high', title: '宿主标题' } });
    expect(legacyAdoption(result, 'claude', id(1))).toBeNull();
    expect(legacyAdoption(result, engine, id(2))).toBeNull();
  }
});

it('原生沿共享根读，旧委派只查明确用途和账号的独立根，全程不发布', async () => {
  const old = await read(2, { binding: native });
  expect(old.plan).toMatchObject({ action: { type: 'native' }, source: { origin: 'projects' },
    adoption: { backend: 'native', value: { accountId: 'old', cwd, kind: 'chat' } } });
  const lookup = vi.fn(host.delegateProjects!);
  const source = { ...host, delegateProjects: lookup };
  expect((await read(5, { binding: native }, source)).diagnostics).toEqual(['not-found']);
  expect((await read(5, { binding: { engine: 'claude' }, kind: 'delegate' }, source)).plan).toBeUndefined();
  expect(lookup).not.toHaveBeenCalled();
  const record = await read(5, { binding: native, kind: 'delegate' }, source);
  expect(lookup.mock.calls).toEqual([['old']]);
  expect(record.plan).toMatchObject({ action: { type: 'native' }, source: { origin: 'delegate' },
    adoption: { value: { kind: 'delegate', accountId: 'old' } } });
  expect(fs.existsSync(file(5, project(projects)))).toBe(false);
});

it('多根和同根多项目保留旧优先展示，明确绑定也不能绕过冲突', async () => {
  for (const [n, reason, text, extra] of [
    [3, 'multiple-roots', '共享优先', { binding: native }],
    [4, 'multiple-projects', 'cwd 优先', {}],
    [13, 'multiple-roots', '共享', { binding: native, kind: 'delegate' }],
  ] as const) {
    const result = await read(n, extra);
    expect(result.diagnostics).toEqual([reason]);
    expect(result.history!.page().entries?.[0]?.message.content).toBe(text);
    expect(result.plan).toBeUndefined();
  }
  const conflict = await read(3);
  expect(conflict.diagnostics).toEqual(['multiple-roots', 'binding-conflict']);
  expect(conflict.history!.page().entries?.[0]?.message.content).toBe('共享优先');
  expect(conflict.plan).toBeUndefined();
});

it('缺项、未知引擎、用途、目录、原生编号和来源冲突逐项只读诊断', async () => {
  const cases: [number, Partial<LegacySessionInput>, string][] = [
    [1, { binding: undefined }, 'missing-binding'], [2, { binding: undefined }, 'missing-binding'],
    [1, { binding: { ...binding, engine: 'unregistered' } }, 'unknown-engine'],
    [1, { binding: native }, 'binding-conflict'], [2, {}, 'binding-conflict'],
    [1, { kind: undefined }, 'missing-kind'], [1, { kind: 'unclassified' }, 'missing-kind'],
    [1, { binding: { ...binding, accountId: undefined } }, 'missing-account'],
    [1, { binding: { ...binding, accountId: ' ' } }, 'missing-account'],
    [6, { cwd: undefined }, 'invalid-cwd'], [1, { cwd: 'relative' }, 'invalid-cwd'],
    [1, { cwd: cwd + path.sep + '..' }, 'invalid-cwd'],
    [1, { cwd: path.join(cwd, 'other') }, 'cwd-conflict'],
    [6, { cwd: path.join(cwd, 'other') }, 'cwd-conflict'],
    [1, { binding: { ...binding, nativeId: undefined } }, 'missing-native'],
    [1, { binding: { ...binding, nativeId: '../other' } }, 'invalid-native'],
    [2, { binding: { ...native, nativeId: id(3) } }, 'invalid-native'],
    [9, {}, 'empty-history'],
  ];
  for (const [n, patch, reason] of cases) {
    const result = await read(n, patch);
    expect(result.diagnostics).toEqual([reason]);
    expect(result.history).toBeDefined();
    expect(result.plan).toBeUndefined();
  }
});

it('账号已删、停用、待授权或状态未确认时仍可读，不能借当前默认号', async () => {
  for (const state of [undefined, 'disabled', 'auth-required', 'unknown'] as const) {
    const lookup = vi.fn((_engine: string, account: string) => account === 'current' ? 'ready' as const : state);
    const result = await read(1, {}, { ...host, accountState: lookup });
    expect(lookup.mock.calls).toEqual([['codex', 'old']]);
    expect(result.diagnostics).toEqual([state === undefined ? 'account-not-found' : 'account-unavailable']);
    expect(result.history?.title).toBe('旧标题');
    expect(legacyAdoption(result, 'codex', id(1))).toBeNull();
  }
});

it('Pi 仅交付已验证的旧原生文件或委派 UUID，不复制到账号目录', async () => {
  const pi = { engine: 'pi', accountId: 'old', nativeId: piFile };
  const result = await read(1, { binding: pi });
  expect(legacyAdoption(result, 'pi', id(1))).toMatchObject({ backend: 'acp', fileRevision: expect.any(String),
    value: { accountId: 'old', native: { kind: 'file', id: piFile } } });
  const old = await read(1, { kind: 'delegate', binding: { ...pi, nativeId: 'previous' } });
  expect(old.plan?.adoption).toMatchObject({ backend: 'acp', value: { native: { kind: 'uuid', id: 'previous' } } });
  for (const nativeId of [file(1), 'old.jsonl', sessions + path.sep + '..' + path.sep + 'old.jsonl',
    path.join(sessions, 'a..b.jsonl'), path.join(sessions, 'old.lock'), path.join(sessions, 'missing.jsonl')]) {
    const rejected = await read(1, { binding: { ...pi, nativeId } });
    expect(rejected.diagnostics).toEqual(['invalid-native']);
    expect(rejected.plan).toBeUndefined();
    expect(rejected.history?.title).toBe('旧标题');
  }
  expect(fs.readdirSync(sessions)).toEqual(['old.jsonl']);
  expect(fs.readFileSync(piFile, 'utf8')).toBe('{"type":"session"}\n');
});

it('非法 ID、根越界和链接在打开历史前拒绝，访问错误不改用其他根', async () => {
  const open = vi.spyOn(io, 'open');
  expect((await read(1, { id: '../bad' })).diagnostics).toEqual(['invalid-id']);
  expect((await read(1, {}, { ...host, projects: projects + path.sep + '..' })).diagnostics).toEqual(['unsafe-path']);
  // 用本轮目录的身份模拟链接位，不在测试机建立任何链接。
  const dir = fs.lstatSync(projects, { bigint: true });
  vi.spyOn(io, 'lstat').mockResolvedValueOnce(Object.assign(dir, { isSymbolicLink: () => true }));
  expect((await read(1)).diagnostics).toEqual(['unsafe-path']);
  expect(open).not.toHaveBeenCalled();
  open.mockRejectedValueOnce(Object.assign(new Error('denied'), { code: 'EACCES' }));
  expect(await read(3)).toEqual({ diagnostics: ['multiple-roots', 'source-unavailable'] });
  expect(open).toHaveBeenCalledTimes(1);
});

it('检查后打开了另一实例时不读取，短读不返回部分历史，句柄全部关闭', async () => {
  const replaced = await io.open(file(11), 'r');
  const unexpected = vi.spyOn(replaced, 'read');
  const open = vi.spyOn(io, 'open').mockResolvedValueOnce(replaced);
  expect(await read(1)).toEqual({ diagnostics: ['source-changed'] });
  expect(unexpected).not.toHaveBeenCalled();
  expect(replaced.fd).toBe(-1);
  const short = await io.open(file(1), 'r');
  vi.spyOn(short, 'read').mockResolvedValueOnce({ bytesRead: 0, buffer: Buffer.alloc(0) });
  open.mockResolvedValueOnce(short);
  expect(await read(1)).toEqual({ diagnostics: ['source-changed'] });
  expect(short.fd).toBe(-1);
});

it('末块已读出后真实截断也不交付旧快照', async () => {
  const handle = await io.open(file(10), 'r');
  const original = handle.read.bind(handle);
  vi.spyOn(handle, 'read').mockImplementationOnce(async (...params) => {
    const chunk = await original(...params);
    fs.truncateSync(file(10), 0);
    return chunk;
  });
  vi.spyOn(io, 'open').mockResolvedValueOnce(handle);
  expect(await read(10)).toEqual({ diagnostics: ['source-changed'] });
  expect(fs.statSync(file(10)).size).toBe(0);
  expect(handle.fd).toBe(-1);
});

it('异步取消透传原原因，停止后续读块并关闭描述符', async () => {
  const controller = new AbortController();
  const reason = new Error('取消读取');
  const handle = await io.open(file(8), 'r');
  const original = handle.read.bind(handle);
  const reading = vi.spyOn(handle, 'read').mockImplementationOnce(async (...params) => {
    const chunk = await original(...params);
    controller.abort(reason);
    return chunk;
  });
  vi.spyOn(io, 'open').mockResolvedValueOnce(handle);
  await expect(read(8, {}, host, controller.signal)).rejects.toBe(reason);
  expect(reading).toHaveBeenCalledTimes(1);
  expect(handle.fd).toBe(-1);
  await expect(read(1, {}, host, controller.signal)).rejects.toBe(reason);
});

it('两个根为空，等待最后一次 readdir 时取消不能降为 not-found', async () => {
  const controller = new AbortController();
  const reason = new Error('取消末根枚举');
  const list = vi.spyOn(io, 'readdir').mockResolvedValueOnce([]).mockImplementationOnce(async () => {
    await Promise.resolve();
    controller.abort(reason);
    return [];
  });
  const open = vi.spyOn(io, 'open');
  await expect(read(1, {}, host, controller.signal)).rejects.toBe(reason);
  expect(list.mock.calls.map(([name]) => name)).toEqual([projects, engineProjects]);
  expect(open).not.toHaveBeenCalled();
});

it('末根最后一份文件检查返回缺失时，取消保留原原因', async () => {
  const controller = new AbortController();
  const reason = new Error('取消末次检查');
  const lstat = io.lstat;
  vi.spyOn(io, 'lstat').mockImplementation(async (...args) => {
    if (args[0] === file(5, project(delegate))) {
      await Promise.resolve();
      controller.abort(reason);
      throw Object.assign(new Error('缺失'), { code: 'ENOENT' });
    }
    return lstat(...args);
  });
  await expect(read(5, {}, { ...host, engineProjects: delegate }, controller.signal)).rejects.toBe(reason);
});

it('已有候选在关闭文件和 Pi 原生定位完成时取消，均不交付计划', async () => {
  const controller = new AbortController();
  const reason = new Error('取消关闭');
  const handle = await io.open(file(1), 'r');
  const close = handle.close.bind(handle);
  vi.spyOn(handle, 'close').mockImplementationOnce(async () => {
    await close();
    controller.abort(reason);
  });
  vi.spyOn(io, 'open').mockResolvedValueOnce(handle);
  const state = vi.fn(host.accountState);
  await expect(read(1, {}, { ...host, accountState: state }, controller.signal)).rejects.toBe(reason);
  expect(handle.fd).toBe(-1);
  expect(state).not.toHaveBeenCalled();

  const pi = new AbortController();
  const stop = new Error('取消原生定位');
  const realpath = io.realpath;
  vi.spyOn(io, 'realpath').mockImplementation(async (...args) => {
    const resolved = await realpath(...args);
    if (args[0] === piFile) pi.abort(stop);
    return resolved;
  });
  await expect(read(1, { binding: { engine: 'pi', accountId: 'old', nativeId: piFile } }, host, pi.signal))
    .rejects.toBe(stop);
});

it('目录映射回调取消优先于非法 cwd 诊断', async () => {
  const controller = new AbortController();
  const reason = new Error('取消目录映射');
  const state = vi.fn(host.accountState);
  const toHost = vi.fn(() => {
    controller.abort(reason);
    return 'relative';
  });
  await expect(read(1, { cwd: undefined }, { ...host, toHost, accountState: state }, controller.signal))
    .rejects.toBe(reason);
  expect(toHost).toHaveBeenCalledWith(cwd);
  expect(state).not.toHaveBeenCalled();
});

it('目录映射回调取消且无映射时不再查询账号菜单', async () => {
  const controller = new AbortController();
  const reason = new Error('取消回退');
  const state = vi.fn(host.accountState);
  const toHost = () => {
    controller.abort(reason);
    return null;
  };
  await expect(read(1, {}, { ...host, toHost, accountState: state }, controller.signal)).rejects.toBe(reason);
  expect(state).not.toHaveBeenCalled();
});

for (const status of [undefined, 'disabled'] as const) {
  it('账号菜单回调取消优先于状态诊断 ' + String(status), async () => {
    const controller = new AbortController();
    const reason = new Error('取消账号查询');
    const accountState = vi.fn(() => {
      controller.abort(reason);
      return status;
    });
    await expect(read(1, {}, { ...host, accountState }, controller.signal)).rejects.toBe(reason);
    expect(accountState.mock.calls).toStrictEqual([['codex', 'old']]);
  });
}

it('账号菜单回调取消后不启动 Pi 原生文件检查', async () => {
  const controller = new AbortController();
  const reason = new Error('取消原生检查');
  const stat = vi.spyOn(io, 'lstat');
  let count = -1;
  const accountState = () => {
    count = stat.mock.calls.length;
    controller.abort(reason);
    return 'ready' as const;
  };
  await expect(read(1, { binding: { engine: 'pi', accountId: 'old', nativeId: piFile } },
    { ...host, accountState }, controller.signal)).rejects.toBe(reason);
  expect(count).toBeGreaterThan(0);
  expect(stat).toHaveBeenCalledTimes(count);
});
