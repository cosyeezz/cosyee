import { describe, expect, it } from 'vitest';
import { cut as cutText, type CutOptions } from './cut.js';
import { toolKind } from './kind.js';
import { maskQuery } from './mask.js';
import { ROW_CHARS, rowText, tokensOf, toRows } from './rows.js';
import { keyLine } from './rules.js';
import { compile, search } from './search.js';
import { sanitizeSettings } from './settings.js';

const cut = (text: string, o: Omit<CutOptions, 'tokens'>) => cutText(text, { ...o, tokens: tokensOf(text) });
const options = (o: Partial<CutOptions> = {}): Omit<CutOptions, 'tokens'> => ({
  id: 'ab12cd34ef', kind: 'command', settings: sanitizeSettings({}), searchTool: 'tool_result_search', ...o,
});
const log = (n: number, extra: Record<number, string> = {}) =>
  Array.from({ length: n }, (_, i) => extra[i + 1] ?? `line ${i + 1} building module and doing ordinary work`).join('\n');

describe('分行', () => {
  it('去颜色码，三种换行都算一行，末尾换行不多算', () => {
    const rows = toRows('\x1b[31ma\x1b[0m\r\nb\rc\n\nd\n');
    expect(rows.lines).toEqual(['a', 'b', 'c', '', 'd']);
    expect(rows.total).toBe(5);
    expect(rows.folded).toBe(false);
  });

  it('超长单行折成多行，拼回来与原文一致，不切断表情', () => {
    const text = `${'x'.repeat(ROW_CHARS - 1)}😀${'y'.repeat(900)}`;
    const rows = toRows(`甲\n${text}\n乙`);
    expect(rows.folded).toBe(true);
    const parts = Array.from({ length: rows.total - 2 }, (_, i) => rowText(rows, i + 2));
    expect(parts.join('')).toBe(text);
    expect(parts[0]!.endsWith('😀')).toBe(true);
    expect(rowText(rows, rows.total)).toBe('乙');
  });
});

describe('截短', () => {
  it('头约 250、尾约 750 Token，省略行号与正文对得上', async () => {
    const text = log(2000);
    const { text: short } = (await cut(text, options()))!;
    const [, a, b] = /共 2,000 行，省略第 ([\d,]+)–([\d,]+) 行/.exec(short)!;
    const from = Number(a!.replace(',', '')), to = Number(b!.replace(',', ''));
    const lines = text.split('\n');
    const head = lines.slice(0, from - 1), tail = lines.slice(to);
    expect(short).toContain(`\n\n${head.join('\n')}\n[……`);
    expect(short.endsWith(`……]\n${tail.join('\n')}`)).toBe(true);
    expect(tokensOf(head.join('\n'))).toBeLessThanOrEqual(250);
    expect(tokensOf(head.join('\n'))).toBeGreaterThan(220);
    expect(tokensOf(tail.join('\n'))).toBeLessThanOrEqual(750);
    expect(tokensOf(tail.join('\n'))).toBeGreaterThan(700);
  });

  it('提示文案：编号、三种查法、不断言不存在', async () => {
    const { text, notice } = (await cut(log(2000), options({ exitCode: 1 })))!;
    expect(text.startsWith(notice)).toBe(true);
    expect(notice).toContain('[结果不完整]');
    expect(notice).toContain('退出码 1');
    expect(notice).toContain('用 tool_result_search 查 id=ab12cd34ef：find 正则查找，exclude 排除，lines 看行号范围。');
    expect(notice).toContain('没搜过全文，不要说“不存在”或“没有其他错误”。');
    expect(notice).toContain('派子代理');
  });

  it('读文件先定位再按行号读；子代理不再让它转派', async () => {
    expect((await cut(log(2000), options({ kind: 'read' })))!.notice).toContain('先派子代理定位，只带回文件路径和起止行号');
    const sub = (await cut(log(2000), options({ kind: 'read', subagent: true })))!.notice;
    expect(sub).toContain('用 lines 分段读');
    expect(sub).not.toContain('派子代理');
  });

  it('省略部分的错误行和汇总行带行号列出，头尾里已有的不重复', async () => {
    const { notice } = (await cut(log(2000, {
      2: 'error: in head', 900: 'src/a.ts(3,5): error TS2322: bad type', 1000: ' Tests  3 failed | 20 passed (23)', 1999: 'error: in tail',
    }), options()))!;
    expect(notice).toContain('错误和汇总行 2 条，全部如下');
    expect(notice).toContain('900: src/a.ts(3,5): error TS2322: bad type');
    expect(notice).toContain('1000: Tests  3 failed | 20 passed (23)');
    expect(notice).not.toContain('in head');
    expect(notice).not.toContain('in tail');
  });

  it('错误行很多时报总数，最多 20 条、每条 200 字符、合计约 500 Token，汇总行一定在', async () => {
    const extra = Object.fromEntries(Array.from({ length: 1000 }, (_, i) => [i + 500, `error: ${i} ${'z'.repeat(i % 3 ? 10 : 400)}`]));
    const { notice } = (await cut(log(3000, { ...extra, 1600: 'Found 1000 errors in 3 files.' }), options()))!;
    expect(notice).toContain('错误和汇总行 1,001 条，部分如下');
    const listed = notice.split('\n').filter(line => /^\d+: /.test(line));
    expect(listed.length).toBeLessThanOrEqual(20);
    expect(listed.length).toBeGreaterThan(5);
    expect(tokensOf(listed.join('\n'))).toBeLessThanOrEqual(520);
    for (const line of listed) expect(line.length).toBeLessThanOrEqual(210);
    expect(listed.at(-1)).toBe('1600: Found 1000 errors in 3 files.');
    expect(listed[0]).toMatch(/^500: /);
  });

  it('超长单行：给两端，注明折行，错误行号落在对应的折行上', async () => {
    const at = 1500;
    const text = `${'a'.repeat(at)} error: boom ${'b'.repeat(40_000)}END`;
    const { text: short } = (await cut(text, options()))!;
    expect(short).toContain('过长的行已折成多行');
    expect(short.endsWith('END')).toBe(true);
    const row = Math.floor(at / ROW_CHARS) + 1;
    expect(short).toMatch(new RegExp(`\n${row}: `));
    expect(rowText(toRows(text), row)).toContain('error: boom');
  });

  it('扫描超时只给头尾和编号', async () => {
    const o = options();
    const { notice } = (await cut(log(50_000, { 20_000: 'error: x' }), { ...o, settings: { ...o.settings, scanMs: -1 } }))!;
    expect(notice).not.toContain('错误和汇总行');
    expect(notice).toContain('id=ab12cd34ef');
  });

  it('头尾已覆盖全部，或截短后不更小，返回 null', async () => {
    expect(await cut(log(20), options())).toBeNull();
    const half = Math.floor(tokensOf(log(2000)) / 2) - 10;
    expect(await cut(log(2000), options({ settings: { ...sanitizeSettings({}), headTokens: half, tailTokens: half } }))).toBeNull();
  });
});

describe('错误行和汇总行', () => {
  it.each([
    ' ✗ renders list', '× broken', 'not ok 3 - parse', 'FAIL src/a.test.ts', '--- FAIL: TestX (0.00s)', 'E   assert 1 == 2',
    'error[E0308]: mismatched types', 'fatal: not a git repository', '  12:5  error  no-unused-vars', '2026-01-01 ERROR db down', 'npm ERR! code 1',
    'TypeError: x is not a function', 'Traceback (most recent call last):', 'Caused by: java.io.IOException', '3 failed', 'errors: 2', 'failures 1',
    'Process exited with code 137', 'exit code: 2', 'bash: foo: command not found', 'open x: Permission denied', 'connect ECONNREFUSED 127.0.0.1',
    '错误：找不到文件', '编译失败',
  ])('错误：%s', line => { expect(keyLine(line)?.kind).toBe('error'); });

  it.each([
    ' Test Files  2 passed (2)', '      Tests  1 failed | 44 passed (45)', 'Tests:       3 passed, 3 total', 'ℹ pass 12', '# fail 0',
    '===== 3 passed, 1 warning in 0.12s =====', 'test result: ok. 5 passed; 0 failed', 'ok  \tgithub.com/x/y\t0.5s', 'Found 3 errors in 2 files.',
    '✖ 12 problems (3 errors, 9 warnings)', 'BUILD SUCCESSFUL in 3s', 'added 120 packages in 4s', '总计：120 个文件',
  ])('汇总：%s', line => { expect(keyLine(line)?.kind).toBe('summary'); });

  it.each(['0 failed', '0 errors', 'const handleError = () => {}', 'compiled ok', '  at foo (a.js:1:2)', 'errors: 0', 'exit code 0'])(
    '不算：%s', line => { expect(keyLine(line)).toBeNull(); });

  it('只看每行前 2,000 字符', () => {
    expect(keyLine(`${'a '.repeat(1100)}error: x`)).toBeNull();
  });
});

describe('工具类别', () => {
  it.each([
    ['Bash', 'command'], ['exec_command', 'command'], ['run_command', 'command'], ['powershell', 'command'], ['Read', 'read'], ['view_file', 'read'],
    ['Grep', 'search'], ['find_by_name', 'search'], ['ls', 'search'], ['WebFetch', 'web'], ['search_web', 'web'], ['mcp__github__list', 'mcp'],
    ['call_mcp_tool', 'mcp'], ['update_steps', 'other'],
  ])('%s → %s', (name, kind) => { expect(toolKind(name)).toBe(kind); });
  it.each(['Skill', 'Task', 'Agent', 'AgentResult', 'delegate_result', 'mcp__cosyee__vault_get', 'vault_get', 'mcp_cosyee_delegate', 'mcp__cosyee__tool_result_search'])(
    '%s 不截短', name => { expect(toolKind(name)).toBeNull(); });
});

describe('查找', () => {
  const text = ['alpha', 'beta one', 'gamma', 'beta two', 'delta'].join('\n');
  const texts = (o: Parameters<typeof search>[1]) => search(text, o).shown.map(row => row.text);
  it('命中不多时带前后各一行，不分大小写，(?i) 前缀可用', () => {
    expect(texts({ find: '(?i)BETA one', maxTokens: 1000 })).toEqual(['1- alpha', '2: beta one', '3- gamma']);
  });
  it('exclude 和 lines 可组合，前后文不带被排除的行', () => {
    expect(texts({ find: 'beta', exclude: 'one|gamma', maxTokens: 1000 })).toEqual(['4: beta two', '5- delta']);
    expect(texts({ from: 2, to: 3, maxTokens: 1000 })).toEqual(['2: beta one', '3: gamma']);
    expect(texts({ exclude: 'beta', maxTokens: 1000 })).toEqual(['1: alpha', '3: gamma', '5: delta']);
  });
  it('写错的正则按普通文字查', () => {
    expect(compile('a(').literal).toBe(true);
    const r = search('x a( y\nb', { find: 'a(', maxTokens: 100 });
    expect([r.hits, r.literal]).toEqual([1, ['find']]);
    const flagged = search('x A( y\nb', { find: '(?i)a(', maxTokens: 100 });
    expect([flagged.hits, flagged.literal]).toEqual([1, ['find']]);
  });
  it('命中跨折行处也能找到，两行都算', () => {
    const r = search(`${'x'.repeat(ROW_CHARS - 2)}needle${'y'.repeat(900)}`, { find: 'needle', maxTokens: 5000 });
    expect(r.shown.filter(row => row.hit).map(row => row.text.split(':')[0])).toEqual(['1', '2']);
  });
  it('预算不够时先给命中行', () => {
    const r = search(`${'中'.repeat(640)}\nhit\n${'中'.repeat(640)}`, { find: 'hit', maxTokens: 802 });
    expect(r.shown.map(row => row.text)).toEqual(['2: hit']);
  });
  it('空匹配的正则不会死循环', () => {
    expect(search('x'.repeat(2000), { find: '$|^', maxTokens: 100 }).hits).toBeGreaterThan(0);
  });
});

describe('查询词遮盖', () => {
  it.each([
    'password=hunter22', 'Authorization: Bearer abcdef123456', 'ghp_abcdefghij1234567890', 'https://user:pa55word@host/x', 'me@example.com',
    'aZ3kP9qLm2Xv7Bn4Rt6Yw8', '密码：abc123',
  ])('%s', text => {
    const masked = maskQuery(text)!;
    expect(masked).toContain('***');
    for (const secret of ['hunter22', 'abcdef123456', 'abcdefghij', 'pa55word', 'me@example', 'aZ3kP9', 'abc123']) expect(masked).not.toContain(secret);
  });
  it('普通查询词原样保留', () => {
    expect(maskQuery('error TS\\d+|usage-ledger-index-v2')).toBe('error TS\\d+|usage-ledger-index-v2');
    expect(maskQuery('')).toBeNull();
  });
});
