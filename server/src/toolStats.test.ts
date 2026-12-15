import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ToolStatsStore, countToolUses, summarizeInput } from './toolStats.js';

let tmp: string;
let root: string;
let cacheFile: string;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cz-toolstats-'));
  root = path.join(tmp, 'projects');
  cacheFile = path.join(tmp, 'home', 'tool-stats.json');
  fs.mkdirSync(path.join(root, 'proj'), { recursive: true });
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

const use = (id: string, name: string) => ({ type: 'tool_use', id, name, input: {} });
const assistant = (...blocks: object[]) => JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: blocks } });
/** 请求体副本：里面也有 assistant 消息与 tool_use，不能重复计数 */
const blob = (...blocks: object[]) =>
  JSON.stringify({ type: 'api-request-blob', body: { messages: [{ role: 'assistant', content: blocks }] } });
const user = () => JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'x', content: 'ok' }] } });

const write = (rel: string, lines: string[]) => {
  const f = path.join(root, rel);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, lines.map((l) => `${l}\n`).join(''));
  return f;
};

describe('countToolUses', () => {
  it('只数 assistant 行里的 tool_use，同一 id 只算一次，忽略请求体副本', () => {
    const counts: Record<string, number> = {};
    const seen = new Set<string>();
    countToolUses(
      [
        assistant(use('a', 'Bash'), { type: 'text', text: 'hi' }, use('b', 'Read')),
        blob(use('a', 'Bash'), use('b', 'Read')),
        assistant(use('a', 'Bash')),
        user(),
        'not json "tool_use" "assistant"',
        '',
      ],
      counts,
      seen,
    );
    expect(counts).toEqual({ Bash: 1, Read: 1 });
  });


  it('传了 skills 时按 skill 名计数：Skill 工具的 input.skill 与用户的 /名字（isMeta 注入正文不算）', () => {
    const counts: Record<string, number> = {};
    const skills: Record<string, number> = {};
    const cmd = (name: string, meta = false) =>
      JSON.stringify({ type: 'user', ...(meta ? { isMeta: true } : {}), message: { role: 'user', content: `<command-message>${name}</command-message>
<command-name>/${name}</command-name>` } });
    countToolUses(
      [
        assistant({ type: 'tool_use', id: 's1', name: 'Skill', input: { skill: 'anthropic-skills:pdf' } }),
        assistant({ type: 'tool_use', id: 's2', name: 'Skill', input: { skill: 'pdf', args: 'x' } }),
        assistant({ type: 'tool_use', id: 's1', name: 'Skill', input: { skill: 'anthropic-skills:pdf' } }),
        cmd('frontend-design'),
        cmd('frontend-design', true),
        JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: '<command-name>/clear</command-name>' }] } }),
      ],
      counts,
      new Set(),
      skills,
    );
    expect(counts).toEqual({ Skill: 2 });
    expect(skills).toEqual({ 'anthropic-skills:pdf': 1, pdf: 1, 'frontend-design': 1, clear: 1 });
  });

  it('带 rawTool 的工具按真实原生名独立计数，Cosyee 桥工具归一化，无 rawTool 兼容 name', () => {
    const counts: Record<string, number> = {};
    const recent = { tools: {}, skills: {} };
    countToolUses(
      [
        assistant(
          { type: 'tool_use', id: 't1', name: 'Read', rawTool: 'read_file', input: { file_path: 'a.ts' } },
          { type: 'tool_use', id: 't2', name: 'Read', rawTool: 'read', input: { file_path: 'b.ts' } },
          { type: 'tool_use', id: 't3', name: 'Read', input: { file_path: 'c.ts' } },
          { type: 'tool_use', id: 't4', name: 'mcp__cosyee__record_decision', rawTool: 'mcp_cosyee_record_decision', input: {} },
        ),
      ],
      counts,
      new Set(),
      undefined,
      recent,
    );
    expect(counts).toEqual({
      read_file: 1,
      read: 1,
      Read: 1,
      mcp__cosyee__record_decision: 1,
    });
    expect(Object.keys(recent.tools).sort()).toEqual(['Read', 'mcp__cosyee__record_decision', 'read', 'read_file']);
  });
});

describe('ToolStatsStore', () => {
  it('合计所有会话与子智能体记录；增量读新增行，结果落盘后新实例接着用', async () => {
    const main = write('proj/s1.jsonl', [assistant(use('a', 'Bash')), user()]);
    write('proj/s1/subagents/agent-1.jsonl', [assistant(use('c', 'Read'), use('d', 'Read'))]);
    write('proj/s2.jsonl', [assistant(use('e', 'Agent'))]);
    // 子目录里不是 subagents 的东西不算
    write('proj/s2/other/x.jsonl', [assistant(use('f', 'Glob'))]);

    const store = new ToolStatsStore(() => root, cacheFile);
    const first = await store.get();
    expect(first.counts).toEqual({ Bash: 1, Read: 2, Agent: 1 });
    expect(first.sessions).toBe(2);
    expect(fs.existsSync(cacheFile)).toBe(true);

    // 追加一行完整的 + 半行（还没写完的行不计，下次补齐后再计）
    const half = assistant(use('g', 'Grep'));
    fs.appendFileSync(main, `${assistant(use('h', 'Bash'))}\n${half.slice(0, 20)}`);
    expect((await store.get()).counts).toEqual({ Bash: 2, Read: 2, Agent: 1 });
    fs.appendFileSync(main, `${half.slice(20)}\n`);
    expect((await store.get()).counts).toEqual({ Bash: 2, Read: 2, Agent: 1, Grep: 1 });

    // 新实例从缓存继续：缓存里的偏移有效时不会重新计数
    const again = new ToolStatsStore(() => root, cacheFile);
    expect((await again.get()).counts).toEqual({ Bash: 2, Read: 2, Agent: 1, Grep: 1 });
  });

  it('文件变短就从头重扫；文件删除后它的计数去掉', async () => {
    const f = write('proj/s1.jsonl', [assistant(use('a', 'Bash')), assistant(use('b', 'Bash'))]);
    const g = write('proj/s2.jsonl', [assistant(use('c', 'Read'))]);
    const store = new ToolStatsStore(() => root, cacheFile);
    expect((await store.get()).counts).toEqual({ Bash: 2, Read: 1 });

    fs.writeFileSync(f, `${assistant(use('z', 'Glob'))}\n`);
    fs.rmSync(g);
    const s = await store.get();
    expect(s.counts).toEqual({ Glob: 1 });
    expect(s.sessions).toBe(1);
  });

  it('并发请求共用同一次扫描；目录不存在时返回空', async () => {
    const store = new ToolStatsStore(() => path.join(tmp, 'missing'), cacheFile);
    const [a, b] = [store.get(), store.get()];
    expect(a).toBe(b);
    expect(await a).toMatchObject({ counts: {}, sessions: 0 });
  });

  it('recent 每文件截 5 条、跨文件合并按 at 倒序并受 limit 限制', async () => {
    const mk = (ts: number, id: string, name: string, input: Record<string, unknown>) =>
      JSON.stringify({
        type: 'assistant',
        timestamp: new Date(ts).toISOString(),
        message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input }] },
      });

    // s1 里 Bash 调用 7 次，只保留最近 5 条（t3..t7）
    const s1Lines = [1, 2, 3, 4, 5, 6, 7].map((i) => mk(i * 1000, `b${i}`, 'Bash', { command: `cmd-${i}` }));
    write('proj-a/s1.jsonl', s1Lines);
    // s2 里 Bash 调用 2 次，时间穿插在中间和最新
    write('proj-b/s2.jsonl', [
      mk(4500, 'c1', 'Bash', { command: 'mid-cmd' }),
      mk(9000, 'c2', 'Bash', { command: 'latest-cmd' }),
    ]);

    const store = new ToolStatsStore(() => root, cacheFile);
    const all = await store.recent('tool', 'Bash', 10);
    expect(all.name).toBe('Bash');
    expect(all.kind).toBe('tool');
    expect(all.total).toBe(9);
    // 跨文件合并后共 5 + 2 = 7 条，按 at 倒序
    expect(all.items).toEqual([
      { at: 9000, summary: 'latest-cmd', sessionId: 's2', project: 'proj-b' },
      { at: 7000, summary: 'cmd-7', sessionId: 's1', project: 'proj-a' },
      { at: 6000, summary: 'cmd-6', sessionId: 's1', project: 'proj-a' },
      { at: 5000, summary: 'cmd-5', sessionId: 's1', project: 'proj-a' },
      { at: 4500, summary: 'mid-cmd', sessionId: 's2', project: 'proj-b' },
      { at: 4000, summary: 'cmd-4', sessionId: 's1', project: 'proj-a' },
      { at: 3000, summary: 'cmd-3', sessionId: 's1', project: 'proj-a' },
    ]);

    const top3 = await store.recent('tool', 'Bash', 3);
    expect(top3.total).toBe(9);
    expect(top3.items.map((x) => x.summary)).toEqual(['latest-cmd', 'cmd-7', 'cmd-6']);
  });

  it('增量扫描合并旧 recent 与新 recent 后截到 5 条，落盘后新实例可读', async () => {
    const mk = (ts: number, id: string, filePath: string) =>
      JSON.stringify({
        type: 'assistant',
        timestamp: new Date(ts).toISOString(),
        message: { role: 'assistant', content: [{ type: 'tool_use', id, name: 'Read', input: { file_path: filePath } }] },
      });

    const f = write('proj/s1.jsonl', [
      mk(1000, 'r1', 'a.ts'),
      mk(2000, 'r2', 'b.ts'),
      mk(3000, 'r3', 'c.ts'),
      mk(4000, 'r4', 'd.ts'),
    ]);
    const store = new ToolStatsStore(() => root, cacheFile);
    expect((await store.recent('tool', 'Read')).items.map((x) => x.summary)).toEqual(['d.ts', 'c.ts', 'b.ts', 'a.ts']);

    // 追加 3 条 -> 旧 4 + 新 3 合并后只保留最近 5 条（c..g）
    fs.appendFileSync(f, `${mk(5000, 'r5', 'e.ts')}\n${mk(6000, 'r6', 'f.ts')}\n${mk(7000, 'r7', 'g.ts')}\n`);
    const res = await store.recent('tool', 'Read');
    expect(res.total).toBe(7);
    expect(res.items.map((x) => x.summary)).toEqual(['g.ts', 'f.ts', 'e.ts', 'd.ts', 'c.ts']);

    // 新实例直接读 v3 缓存
    const again = new ToolStatsStore(() => root, cacheFile);
    const cached = await again.recent('tool', 'Read');
    expect(cached.total).toBe(7);
    expect(cached.items.map((x) => x.summary)).toEqual(['g.ts', 'f.ts', 'e.ts', 'd.ts', 'c.ts']);
  });

  it('v2 缓存直接丢弃重扫并升级为 v3', async () => {
    const f = write('proj/s1.jsonl', [
      JSON.stringify({
        type: 'assistant',
        timestamp: '2026-01-01T00:00:01.000Z',
        message: { role: 'assistant', content: [{ type: 'tool_use', id: 'g1', name: 'Grep', input: { pattern: 'foo.*bar' } }] },
      }),
    ]);
    const st = fs.statSync(f);
    fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
    // 写入一个 offset 已经到末尾的 v2 缓存（不含 recent）
    fs.writeFileSync(
      cacheFile,
      JSON.stringify({ v: 2, files: { [f]: { offset: st.size, counts: { Grep: 99 }, skills: {} } } }),
    );

    const store = new ToolStatsStore(() => root, cacheFile);
    const res = await store.recent('tool', 'Grep');
    expect(res.total).toBe(1);
    expect(res.items).toEqual([
      {
        at: Date.parse('2026-01-01T00:00:01.000Z'),
        summary: 'foo.*bar',
        sessionId: 's1',
        project: 'proj',
      },
    ]);
    const saved = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
    expect(saved.v).toBe(3);
  });

  it('summary 字段提取、截断与用户 /skill 参数、缺失 timestamp 处理', async () => {
    expect(summarizeInput({ command: 'npm test' })).toBe('npm test');
    expect(summarizeInput({ file_path: '/a/b.ts' })).toBe('/a/b.ts');
    expect(summarizeInput({ path: 'src' })).toBe('src');
    expect(summarizeInput({ pattern: '*.ts' })).toBe('*.ts');
    expect(summarizeInput({ url: 'https://example.com' })).toBe('https://example.com');
    expect(summarizeInput({ query: 'hello' })).toBe('hello');
    expect(summarizeInput({ skill: 'pdf' })).toBe('pdf');
    expect(summarizeInput({ description: 'desc' })).toBe('desc');
    expect(summarizeInput({ prompt: 'do something' })).toBe('do something');
    expect(summarizeInput({ custom: 42, ok: true })).toBe('{"custom":42,"ok":true}');
    expect(summarizeInput({})).toBe('');

    const longCmd = 'x'.repeat(200);
    const truncated = summarizeInput({ command: longCmd });
    expect(truncated.length).toBeLessThanOrEqual(120);
    expect(truncated.endsWith('…')).toBe(true);

    // 用户 /名字 调用 skill：带 <command-args> 与不带 <command-args>，以及缺失 timestamp
    write('proj/s1.jsonl', [
      JSON.stringify({
        type: 'user',
        timestamp: '2026-01-02T00:00:00.000Z',
        message: {
          role: 'user',
          content: '<command-name>/review</command-name>\n<command-args>  src/app.ts\n--strict </command-args>',
        },
      }),
      JSON.stringify({
        type: 'user',
        message: { role: 'user', content: '<command-name>/review</command-name>' },
      }),
    ]);

    const store = new ToolStatsStore(() => root, cacheFile);
    const res = await store.recent('skill', 'review');
    expect(res.total).toBe(2);
    expect(res.items).toEqual([
      {
        at: Date.parse('2026-01-02T00:00:00.000Z'),
        summary: 'src/app.ts --strict',
        sessionId: 's1',
        project: 'proj',
      },
      {
        at: 0,
        summary: '',
        sessionId: 's1',
        project: 'proj',
      },
    ]);
  });

  it('subagent 记录识别所属会话目录名并标 subagent:true', async () => {
    write('proj-x/sess-main.jsonl', [
      JSON.stringify({
        type: 'assistant',
        timestamp: '2026-02-01T00:00:01.000Z',
        message: { role: 'assistant', content: [{ type: 'tool_use', id: 'm1', name: 'Read', input: { file_path: 'main.ts' } }] },
      }),
    ]);
    write('proj-x/sess-main/subagents/agent-abc.jsonl', [
      JSON.stringify({
        type: 'assistant',
        timestamp: '2026-02-01T00:00:02.000Z',
        message: { role: 'assistant', content: [{ type: 'tool_use', id: 'a1', name: 'Read', input: { file_path: 'sub.ts' } }] },
      }),
    ]);

    const store = new ToolStatsStore(() => root, cacheFile);
    const res = await store.recent('tool', 'Read');
    expect(res.total).toBe(2);
    expect(res.items).toEqual([
      {
        at: Date.parse('2026-02-01T00:00:02.000Z'),
        summary: 'sub.ts',
        sessionId: 'sess-main',
        project: 'proj-x',
        subagent: true,
      },
      {
        at: Date.parse('2026-02-01T00:00:01.000Z'),
        summary: 'main.ts',
        sessionId: 'sess-main',
        project: 'proj-x',
      },
    ]);
    expect(res.items[1].subagent).toBeUndefined();
  });
});
