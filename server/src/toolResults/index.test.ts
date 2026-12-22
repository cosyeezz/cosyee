import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CosyeeToolCall, EngineToolOutput, HostServices } from '../engine/contract.js';
import { ToolResults } from './index.js';
import { tokensOf } from './rows.js';

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
const DAY = 86_400_000;

let home: string;
let parents: Record<string, string>;
let made: ToolResults[];
let results: ToolResults;

const create = (o: Partial<ConstructorParameters<typeof ToolResults>[0]> = {}) => {
  const value = new ToolResults({ dataHome: home, describe: () => ({ engine: 'codex', model: 'm1' }), parentOf: id => parents[id], ...o });
  made.push(value);
  return value;
};
const big = (n = 2000, extra: Record<number, string> = {}) =>
  Array.from({ length: n }, (_, i) => extra[i + 1] ?? `line ${i + 1} ordinary build output here`).join('\n');
const input = (text: string, o: Partial<EngineToolOutput> = {}): EngineToolOutput => ({ sessionId: 'main', toolName: 'Bash', content: [{ type: 'text', text }], ...o });
const run = async (text = big(), o: Partial<EngineToolOutput> = {}, from = results) => {
  const out = await from.toolResult(input(text, o));
  const first = out?.content[0];
  const shown = first?.type === 'text' ? first.text : '';
  return { out, shown, id: /id=([0-9a-f]{10})/.exec(shown)?.[1] ?? '' };
};
const ask = async (args: Record<string, unknown>, o: Partial<CosyeeToolCall> = {}, from = results) => {
  const r = await from.recall({ sessionId: 'main', name: 'tool_result_search', args, ...o });
  return { error: !!r.isError, text: r.content.map(part => part.type === 'text' ? part.text : '').join('') };
};
const folder = (session = 'main') => path.join(home, 'tool-results', session);
const files = (session = 'main') => fs.existsSync(folder(session)) ? fs.readdirSync(folder(session)) : [];
const recentFile = () => path.join(home, 'tool-results', 'index.db');
const summaryFile = () => path.join(home, 'observability', 'tool-results.db');
const rows = (file: string, table = 'results') => {
  const db = new DatabaseSync(file);
  try { return db.prepare(`SELECT * FROM ${table}`).all() as Record<string, unknown>[]; } finally { db.close(); }
};
const configure = (value: object) => fs.writeFileSync(path.join(home, 'tool-results.json'), JSON.stringify(value));

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-tool-results-'));
  parents = {};
  made = [];
  results = create();
});
afterEach(() => {
  for (const value of made) value.close();
  vi.restoreAllMocks();
  fs.rmSync(home, { recursive: true, force: true });
});

describe('回查出错', () => {
  it('查上下级关系出错、参数为空时给说明，不抛出', async () => {
    const { id } = await run();
    const broken = create({ parentOf: () => { throw new Error('boom'); } });
    expect(await ask({ id, find: 'line 9' }, {}, broken)).toEqual({ error: true, text: '查找没有完成，可以再试一次。' });
    const none = await results.recall({ sessionId: 'main', name: 'tool_result_search', args: null as never });
    expect(none.isError).toBe(true);
  });
});

describe('截短入口', () => {
  it('可以直接当作契约里的 toolResult 用', async () => {
    const host: Pick<HostServices, 'toolResult'> = { toolResult: results.toolResult };
    expect((await host.toolResult!(input(big())))!.content).toHaveLength(1);
  });

  it('门槛以下不动，以上截短并存全文，全文与原文逐字相同', async () => {
    expect((await run('x'.repeat(10_000))).out).toBeNull();
    expect(files()).toEqual([]);
    const text = `\x1b[31mred\x1b[0m\r\n${big()}\r`;
    const { id, shown } = await run(text);
    expect(tokensOf(shown)).toBeLessThan(1_500);
    expect(files()).toEqual([`${id}.txt`]);
    expect(fs.readFileSync(path.join(folder(), `${id}.txt`), 'utf8')).toBe(text);
  });

  it('多个文字块合并，图片保留，退出码写进截短版', async () => {
    const image = { type: 'image' as const, data: 'AA', mediaType: 'image/png' };
    const out = await results.toolResult({ ...input(''), exitCode: 3, isError: true, content: [{ type: 'text', text: big(1000) }, image, { type: 'text', text: 'last' }] });
    expect(out!.content).toHaveLength(2);
    expect(out!.content[1]).toEqual(image);
    expect((out!.content[0] as { text: string }).text).toMatch(/退出码 3[\s\S]*\nlast$/);
    expect(out!.notice).toContain('退出码 3');
  });

  it('开关关闭、引擎已存全文、不处理的工具：原样返回且不落盘', async () => {
    expect((await run(big(), { storedPath: '/x' })).out).toBeNull();
    for (const toolName of ['Skill', 'Task', 'AgentResult', 'delegate_result', 'mcp__cosyee__vault_get']) expect((await run(big(), { toolName })).out).toBeNull();
    results.setSettings({ enabled: false });
    expect((await run()).out).toBeNull();
    expect(files()).toEqual([]);
  });

  it('存不进去时用原结果，只提醒一次，不带路径', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    fs.writeFileSync(path.join(home, 'tool-results'), '占位');
    expect((await run()).out).toBeNull();
    expect((await run()).out).toBeNull();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(warn.mock.calls)).not.toContain(path.basename(home));
  });

  it('会话编号不合法时用原结果', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect((await run(big(), { sessionId: '../x' })).out).toBeNull();
  });

  it('超时或取消用原结果，已存的全文会删掉', async () => {
    expect((await run(big(200_000), {}, create({ limitMs: 1 }))).out).toBeNull();
    const ac = new AbortController();
    const pending = results.toolResult(input(big(200_000)), { signal: ac.signal });
    ac.abort();
    expect(await pending).toBeNull();
    expect(await results.toolResult(input(big()), { signal: ac.signal })).toBeNull();
    await vi.waitFor(() => expect(files()).toEqual([]), { timeout: 5_000 });
  });

  it('引擎内子代理和委派会话都拿到子代理的提示', async () => {
    expect((await run(big(), { subagent: 'a1' })).shown).toContain('用 lines 分段读');
    parents.child = 'main';
    expect((await run(big(), { sessionId: 'child' })).shown).toContain('用 lines 分段读');
    expect((await run()).shown).not.toContain('用 lines 分段读');
  });
});

describe('回查', () => {
  it('命中带行号原文，没命中说明已查完全文，范围外说明总行数', async () => {
    const { id } = await run(big(2000, { 1000: 'needle here' }));
    const hit = await ask({ id, find: 'needle' });
    expect(hit.text).toBe('已查完全文 2,000 行，匹配 1 行。\n999- line 999 ordinary build output here\n1000: needle here\n1001- line 1001 ordinary build output here');
    expect((await ask({ id, find: 'nothing' })).text).toBe('没有匹配的行，已查完全文 2,000 行。');
    expect((await ask({ id, find: 'needle', lines: '1-10' })).text).toBe('没有匹配的行，已查完第 1–10 行。');
    expect((await ask({ id, lines: '1,000–1,001' })).text).toContain('1000: needle here\n1001: ');
    expect((await ask({ id, lines: '5000-' })).text).toBe('行号超出范围，全文共 2,000 行。');
  });

  it('命中太多：报总数和剩余数，约 1,000 Token 以内，不给下一页', async () => {
    const { id } = await run();
    const { text } = await ask({ id, find: 'ordinary' });
    expect(tokensOf(text)).toBeLessThanOrEqual(1_000);
    const left = Number(/还有 ([\d,]+) 行没有显示/.exec(text)![1]!.replace(',', ''));
    expect(left + text.split('\n').filter(line => /^\d+: /.test(line)).length).toBe(2000);
  });

  it('同一份结果主会话累计约 4,000 Token，用完提示派子代理；另一份不受影响，重启后仍有效', async () => {
    const { id } = await run();
    let spent = 0, last = await ask({ id, find: 'line' });
    for (let i = 0; i < 10 && !last.error; i++, last = await ask({ id, find: 'line' })) spent += tokensOf(last.text);
    expect(last.text).toContain('已用完');
    expect(last.text).toContain('派子代理');
    expect(spent).toBeGreaterThan(3_500);
    expect(spent).toBeLessThanOrEqual(4_000);
    expect((await ask({ id, find: 'line' }, {}, create())).text).toContain('已用完');
    expect((await ask({ id: (await run()).id, find: 'line' })).error).toBe(false);
    expect((await ask({ id, find: 'line' }, { subagent: true })).error).toBe(false);
  });

  it('并发回查合计也不超过累计上限', async () => {
    const { id } = await run();
    const all = await Promise.all(Array.from({ length: 8 }, () => ask({ id, find: 'line' })));
    expect(all.filter(r => !r.error).reduce((sum, r) => sum + tokensOf(r.text), 0)).toBeLessThanOrEqual(4_000);
    expect(all.some(r => r.error)).toBe(true);
  });

  it('子代理和委派会话单次约 10,000，不设累计', async () => {
    parents.child = 'main';
    const own = (await run(big(5000))).id, child = (await run(big(5000), { sessionId: 'child' })).id;
    for (const [id, o] of [[own, { subagent: true }], [own, { subagent: true }], [child, { sessionId: 'child' }]] as const) {
      const size = tokensOf((await ask({ id, find: 'line' }, o)).text);
      expect(size).toBeGreaterThan(9_000);
      expect(size).toBeLessThanOrEqual(10_000);
    }
  });

  it('下级会话可查；上级、平级、其他会话和编造的编号回复相同', async () => {
    parents = { child: 'main', peer: 'main', grand: 'child' };
    const own = (await run()).id, child = (await run(big(), { sessionId: 'child' })).id, grand = (await run(big(), { sessionId: 'grand' })).id;
    for (const id of [own, child, grand]) expect((await ask({ id, lines: '1' })).error).toBe(false);
    for (const [id, sessionId] of [[own, 'child'], [own, 'grand'], [child, 'grand'], [child, 'peer'], [own, 'stranger'], ['0123456789', 'main'], ['../main/x', 'main']] as const) {
      const r = await ask({ id, lines: '1' }, { sessionId });
      expect(r).toEqual({ error: true, text: `编号 ${id} 不存在或已失效（全文保留 30 天）。仍需要内容时重跑原命令。` });
    }
  });

  it('上下级关系成环也能结束', async () => {
    parents = { a: 'b', b: 'a' };
    const { id } = await run(big(), { sessionId: 'a' });
    expect((await ask({ id, lines: '1' }, { sessionId: 'b' })).error).toBe(false);
    expect((await ask({ id, lines: '1' }, { sessionId: 'c' })).error).toBe(true);
  });

  it.each([
    [{}, '缺少 id'], [{ id: 'x' }, '至少给一个'], [{ id: 'x', find: 1 }, 'find 要填字符串'], [{ id: 'x', lines: 'abc' }, '起-止'],
    [{ id: 'x', lines: '9-3' }, '起-止'], [{ id: 'x', lines: '0-3' }, '起-止'], [{ id: 'x', find: 'a'.repeat(3000) }, '太长'],
  ])('参数不对 %#', async (args, message) => {
    const r = await ask(args);
    expect(r.error).toBe(true);
    expect(r.text).toContain(message);
  });

  it('写错的正则按普通文字查并说明', async () => {
    const { id } = await run(big(2000, { 1000: 'call foo(' }));
    const { text } = await ask({ id, find: 'foo(' });
    expect(text).toContain('find 不是合法的正则，已按普通文字处理。');
    expect(text).toContain('1000: call foo(');
  });

  it('灾难性正则到时限就停，期间主线程不卡', async () => {
    configure({ searchMs: 500 });
    const { id } = await run(`${big()}\n${'a'.repeat(600)}!`);
    let longest = 0, last = performance.now();
    const timer = setInterval(() => { const now = performance.now(); longest = Math.max(longest, now - last); last = now; }, 5);
    const r = await ask({ id, find: '^(a+)+$' });
    clearInterval(timer);
    expect(r.error).toBe(true);
    expect(r.text).toContain('查找超过 0.5 秒已停止，没有查完');
    expect(longest).toBeLessThan(300);
  });

  it('取消时立即返回', async () => {
    const { id } = await run(`${big()}\n${'a'.repeat(600)}!`);
    const ac = new AbortController();
    const pending = results.recall({ sessionId: 'main', name: 'x', args: { id, find: '^(a+)+$' } }, { signal: ac.signal });
    setTimeout(() => ac.abort(), 50);
    expect(await pending).toEqual({ content: [{ type: 'text', text: '查找已取消。' }], isError: true });
  });

  it('关闭时停掉在途的回查和截短，等待中的调用正常返回，之后的调用也不再开线程', async () => {
    const { id } = await run(`${big()}\n${'a'.repeat(600)}!`);
    const stopped = vi.spyOn(Worker.prototype, 'terminate');
    const pending = [ask({ id, find: '^(a+)+$' }), ask({ id, find: '^(a+)+$' })];
    const cutting = results.toolResult(input(big(200_000)));
    await new Promise(resolve => setTimeout(resolve, 300));
    const at = performance.now();
    results.close();
    const cancelled = { error: true, text: '查找已取消。' };
    expect(await Promise.all(pending)).toEqual([cancelled, cancelled]);
    expect(performance.now() - at).toBeLessThan(500);
    expect(stopped).toHaveBeenCalledTimes(2);
    expect(await Promise.all(stopped.mock.results.map(r => r.value as Promise<number>))).toEqual([1, 1]);
    await cutting;
    expect(await ask({ id, find: 'line' })).toEqual(cancelled);
    expect((await run()).out).toBeNull();
    expect(stopped).toHaveBeenCalledTimes(2);
  });

  it('关闭时还没截完的用原结果，已存的全文删掉', async () => {
    const cutting = results.toolResult(input(big(200_000)));
    results.close();
    expect(await cutting).toBeNull();
    await vi.waitFor(() => expect(files()).toEqual([]), { timeout: 5_000 });
  });
});

describe('保留、删除和统计', () => {
  const age = (id: string, days: number) => {
    const at = new Date(Date.now() - days * DAY);
    fs.utimesSync(path.join(folder(), `${id}.txt`), at, at);
    results.close();
    results = create();
    const db = new DatabaseSync(recentFile());
    db.prepare('UPDATE results SET at=? WHERE id=?').run(at.getTime(), id);
    db.close();
  };

  it('满 30 天删全文、回查记录和查询词，统计留一行；没满的不动，重跑结果不变', async () => {
    const old = (await run()).id, fresh = (await run()).id;
    await ask({ id: old, find: 'secretword' });
    await ask({ id: old, lines: '1-3' });
    age(old, 31);
    await results.sweep();
    await results.sweep();
    expect(files()).toEqual([`${fresh}.txt`]);
    expect((await ask({ id: old, lines: '1' })).error).toBe(true);
    expect(results.stats(60).total).toMatchObject({ results: 2, recalled: 1, recalls: 2, finds: 1, ranges: 1, empty: 1 });
    results.close();
    expect(rows(recentFile(), 'recalls')).toEqual([]);
    expect(rows(recentFile()).map(r => r.id)).toEqual([fresh]);
    const kept = rows(summaryFile());
    expect(kept).toHaveLength(1);
    expect(kept[0]).toMatchObject({ id: old, engine: 'codex', model: 'm1', kind: 'command', recalls: 2 });
    expect(Object.keys(kept[0]!)).not.toContain('session');
  });

  it('全文被占用没删掉时，记录和查询词留到下次一起清理', async () => {
    const busy = (await run()).id, free = (await run()).id;
    await ask({ id: busy, find: 'x1' });
    await ask({ id: free, find: 'x2' });
    age(busy, 31);
    age(free, 31);
    const rm = fs.promises.rm.bind(fs.promises);
    const spy = vi.spyOn(fs.promises, 'rm').mockImplementation(async (file, o) => {
      if (String(file).includes(busy)) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
      await rm(file, o);
    });
    await results.sweep();
    expect(files()).toEqual([`${busy}.txt`]);
    expect(rows(recentFile())).toMatchObject([{ id: busy, session: 'main' }]);
    expect(rows(recentFile(), 'recalls').map(r => r.find)).toEqual(['x1']);
    spy.mockRestore();
    await results.sweep();
    expect(files()).toEqual([]);
    expect(rows(recentFile())).toEqual([]);
    expect(rows(recentFile(), 'recalls')).toEqual([]);
    expect(rows(summaryFile()).map(r => r.id).sort()).toEqual([busy, free].sort());
  });

  it('长期库写不进去时照样按期删全文和查询词，下次补转', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { id } = await run();
    await ask({ id, find: 'x1' });
    age(id, 31);
    fs.mkdirSync(summaryFile(), { recursive: true });
    await results.sweep();
    expect(files()).toEqual([]);
    results.close();
    expect(rows(recentFile(), 'recalls')).toEqual([]);
    expect(rows(recentFile())).toMatchObject([{ id, session: '' }]);
    fs.rmdirSync(summaryFile());
    await create().sweep();
    expect(rows(summaryFile())).toHaveLength(1);
  });

  it('永久删除会话：该会话的全文、查询词和会话编号都没了，别的会话不动', async () => {
    const { id } = await run(), other = await run(big(), { sessionId: 'other' });
    await ask({ id, find: 'queryterm' });
    fs.writeFileSync(path.join(folder('other'), 'keep.md'), '别人的文件');
    results.deleteSession('main');
    results.deleteSession('other');
    results.deleteSession('../..');
    expect(fs.existsSync(folder())).toBe(false);
    expect(files('other')).toEqual(['keep.md']);
    expect((await ask({ id: other.id, lines: '1' }, { sessionId: 'other' })).error).toBe(true);
    expect(results.stats().total.results).toBe(2);
    results.close();
    for (const file of [recentFile(), summaryFile()]) expect(fs.readFileSync(file).includes('queryterm')).toBe(false);
    expect(rows(recentFile())).toEqual([]);
  });

  it('查询词遮盖后才落盘，库里没有正文', async () => {
    const { id } = await run(big(2000, { 1000: 'BODYTEXT' }));
    await ask({ id, find: 'password=hunter22' });
    results.close();
    const bytes = fs.readFileSync(recentFile());
    expect(bytes.includes('hunter22')).toBe(false);
    expect(bytes.includes('BODYTEXT')).toBe(false);
    expect(rows(recentFile(), 'recalls')[0]!.find).toBe('password=***');
  });

  it('统计按引擎和类别分组，记触顶次数', async () => {
    const { id } = await run();
    await run(big(), { toolName: 'Read' });
    await ask({ id, find: 'line' });
    const stats = results.stats();
    expect(stats.total).toMatchObject({ results: 2, recalled: 1, recalls: 1, limited: 1, empty: 0 });
    expect(stats.total.tokens).toBeGreaterThan(stats.total.shown * 5);
    expect(stats.engines.map(g => [g.name, g.results])).toEqual([['codex', 2]]);
    expect(stats.kinds.map(g => g.name).sort()).toEqual(['command', 'read']);
  });

  it('统计库打不开时截短、回查和累计上限都照常', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    fs.mkdirSync(recentFile(), { recursive: true });
    const { id } = await run();
    expect(id).not.toBe('');
    let last = await ask({ id, find: 'line' });
    expect(last.error).toBe(false);
    for (let i = 0; i < 10 && !last.error; i++) last = await ask({ id, find: 'line' });
    expect(last.text).toContain('已用完');
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('统计库损坏时重建', async () => {
    fs.mkdirSync(path.dirname(recentFile()), { recursive: true });
    fs.writeFileSync(recentFile(), 'not a database, definitely '.repeat(100));
    await run();
    expect(results.stats().total.results).toBe(1);
  });

  it('登记启动后和每 6 小时两个清理任务，关闭时注销', () => {
    const jobs: { id: string; schedule: unknown }[] = [];
    const disposeOwner = vi.fn(() => 0);
    const value = create({ scheduler: { upsertKeyed: (job, key) => { jobs.push(job); return `${job.id}:${key}`; }, disposeOwner } });
    expect(jobs.map(job => job.schedule)).toEqual([{ kind: 'delay', delayMs: 30_000 }, { kind: 'interval', everyMs: 21_600_000 }]);
    value.close();
    expect(disposeOwner).toHaveBeenCalledTimes(1);
  });
});

describe('设置', () => {
  it('默认值、越界取默认、手工改文件立即生效', () => {
    expect(results.settings()).toMatchObject({ enabled: true, thresholdTokens: 3_000, headTokens: 250, tailTokens: 750, retentionDays: 30 });
    configure({ enabled: 'no', thresholdTokens: 10, headTokens: 500 });
    expect(results.settings()).toMatchObject({ enabled: true, thresholdTokens: 3_000, headTokens: 500 });
  });

  it('更新保留其他键；文件坏了先留一份', () => {
    configure({ tailTokens: 900, 备注: '手工加的' });
    expect(results.setSettings({ thresholdTokens: 5_000 })).toMatchObject({ thresholdTokens: 5_000, tailTokens: 900 });
    const file = path.join(home, 'tool-results.json');
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ tailTokens: 900, 备注: '手工加的', thresholdTokens: 5_000 });
    fs.writeFileSync(file, '{坏');
    results.setSettings({ enabled: false });
    expect(fs.readFileSync(`${file}.bad`, 'utf8')).toBe('{坏');
    expect(results.settings().enabled).toBe(false);
  });
});
