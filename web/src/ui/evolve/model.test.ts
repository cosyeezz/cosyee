import { describe, expect, it } from 'vitest';
import { pairRows } from './DiffView';
import type { EvolveIssue, EvolveMemoryEntry } from '@cosyee/shared';
import { bugCommand, bugIssues, collapseDiff, diffLines, diffStat, EVOLVE_COMMAND, fmtChangeRate, fmtMs, fmtRate, groupMemoryEntries, isIssueList, isMemoryView, isStats, ISSUE_STATUS, ISSUE_STATUS_LABEL, parseUnifiedDiff, PROMPT_TAB, PROMPT_TAB_LABEL, promptSection, NET_TAB, NET_TAB_LABEL, RUN_TAB, RUN_TAB_LABEL, shortHash, STATUS_TAB, TAB_LABEL, tabForTarget, taskText, wordDiff, wordTokens } from './model';

describe('diffLines', () => {
  it('行级增删，公共头尾保留', () => {
    const ops = diffLines('a\nb\nc\nd', 'a\nB\nc\nd\ne');
    expect(ops.map((o) => `${o.t}:${o.text}`)).toEqual(['same:a', 'del:b', 'add:B', 'same:c', 'same:d', 'add:e']);
    expect(diffStat(ops)).toEqual({ add: 2, del: 1 });
  });
  it('空文本', () => {
    expect(diffLines('', 'x').map((o) => o.t)).toEqual(['add']);
    expect(diffLines('x', '').map((o) => o.t)).toEqual(['del']);
    expect(diffLines('', '')).toEqual([]);
  });
  it('折叠未改动的远处行', () => {
    const before = Array.from({ length: 20 }, (_, i) => `l${i}`).join('\n');
    const after = before.replace('l10', 'X');
    const rows = collapseDiff(diffLines(before, after), 2);
    expect(rows.filter((r) => r.t === 'gap')).toEqual([{ t: 'gap', n: 8 }, { t: 'gap', n: 7 }]);
  });
});

describe('响应校验', () => {
  it('不完整的响应不当成有效数据', () => {
    expect(isIssueList({})).toBe(false);
    expect(isIssueList({ issues: [], summary: { threshold: 3, targets: [], due: [], sourceMode: false } })).toBe(false);
    expect(isIssueList({ issues: [], summary: { enabled: true, threshold: 3, targets: [], due: [], sourceMode: false } })).toBe(true);
    expect(isStats({ byTool: [] })).toBe(false);
  });
});

describe('格式化', () => {
  it('耗时与错误率', () => {
    expect(fmtMs(850)).toBe('850 ms');
    expect(fmtMs(2500)).toBe('2.5 s');
    expect(fmtMs(undefined)).toBe('-');
    expect(fmtRate(1, 4)).toBe('25%');
    expect(fmtRate(0, 0)).toBe('-');
  });

  it('改动前后出现率', () => {
    expect(fmtChangeRate({ hits: 3, activity: 20 })).toBe('每 10 次 1.5 次（3/20）');
    expect(fmtChangeRate({ hits: 0, activity: 20 })).toBe('每 10 次 0 次（0/20）');
    expect(fmtChangeRate({ hits: 2, activity: null })).toBe('出现 2 次');
    expect(fmtChangeRate({ hits: 0, activity: 0 })).toBe('无活动');
  });
});

describe('taskText', () => {
  it('包含标题、对象、建议和证据', () => {
    const issue: EvolveIssue = {
      id: 'i1', key: 'k', target: 'tool:bash', point: 'sys.slow_call', kind: 'slow_call', layer: 'code', severe: true, title: '构建命令超时',
      suggestion: '给 bash 加后台模式', count: 3, firstAt: 1, lastAt: 2, status: 'open',
      evidence: [{ at: 1, sessionId: 's1', calls: [{ tool: 'bash', summary: 'npm run build', status: 'ok', durationMs: 90_000 }] }],
    };
    const t = taskText(issue, 'bash 工具');
    expect(t).toContain('构建命令超时');
    expect(t).toContain('tool:bash');
    expect(t).toContain('严重问题');
    expect(t).toContain('给 bash 加后台模式');
    expect(t).toContain('npm run build');
    expect(t).toContain('编号：i1');
  });
});

describe('优化 / 解决 bug 的预填', () => {
  const base: EvolveIssue = {
    id: 'x', key: 'k', target: 'tool:bash', point: 'sys.stuck', kind: 'stuck', layer: 'code', severe: false, title: 't',
    count: 1, firstAt: 1, lastAt: 1, status: 'open', evidence: [],
  };
  it('优化不带对象', () => {
    expect(EVOLVE_COMMAND).toBe('/cosyee:evolve');
  });
  it('只取未处理的源码层问题，严重的在前，其余按更新时间倒序', () => {
    const list = [
      { ...base, id: 'a', lastAt: 5 },
      { ...base, id: 'b', layer: 'text' as const, lastAt: 9 },
      { ...base, id: 'c', lastAt: 1, severe: true },
      { ...base, id: 'd', lastAt: 8 },
      { ...base, id: 'e', status: 'ignored' as const, lastAt: 9 },
    ];
    expect(bugIssues(list).map((i) => i.id)).toEqual(['c', 'd', 'a']);
  });
  it('第一行是 /cosyee:evolve bug，问题之间空一行', () => {
    const text = bugCommand([{ ...base, id: 'a', title: '甲' }, { ...base, id: 'b', title: '乙' }], () => '工具: bash');
    const parts = text.split('\n\n');
    expect(parts[0]).toBe('/cosyee:evolve bug');
    expect(parts).toHaveLength(3);
    expect(parts[1]).toContain('甲');
    expect(parts[1]).toContain('编号：a');
    expect(parts[2]).toContain('乙');
  });
  it('短哈希取 7 位', () => {
    expect(shortHash(' a3f9c21e8b04d7f6 ')).toBe('a3f9c21');
  });
});

describe('页签与记忆分组', () => {
  it('一级 tab 为 Skill / Prompt / 自成长 / 记忆 / 运行 / 问题，问题状态与运行子页另有顺序', () => {
    expect([...STATUS_TAB]).toEqual(['skills', 'prompt', 'growth', 'memory', 'run', 'network', 'issues']);
    expect(STATUS_TAB.map((t) => TAB_LABEL[t])).toEqual(['Skill', 'Prompt', '自成长', '记忆', '运行', '网络', '问题']);
    expect(ISSUE_STATUS.map((s) => ISSUE_STATUS_LABEL[s])).toEqual(['待处理', '验证中', '已解决', '观察中', '已忽略', '已归档']);
    expect(RUN_TAB.map((t) => RUN_TAB_LABEL[t])).toEqual(['指标', '监控']);
    expect(NET_TAB.map((t) => NET_TAB_LABEL[t])).toEqual(['代理', 'Tailscale', '网络拓扑']);
  });

  it('上报对象按所属部分归页：skill → Skill，主会话 / 子代理 / 用户偏好 → Prompt 对应子页，其他 → 问题', () => {
    expect(PROMPT_TAB.map((t) => PROMPT_TAB_LABEL[t])).toEqual(['主会话', '子代理', '用户偏好']);
    expect(tabForTarget(null)).toBe('skills');
    expect(tabForTarget('skill:cosyee:browser')).toBe('skills');
    expect(tabForTarget('delegate:guidance')).toBe('prompt');
    expect(promptSection('delegate:guidance')).toBe('main');
    expect(promptSection('global:injection')).toBe('pref');
    expect(promptSection('agent:research')).toBe('sub');
    expect(promptSection('tool:delegate')).toBe('main');
    expect(promptSection('delegate:progress')).toBe('main');
    expect(promptSection('hello:abc')).toBeNull();
    expect(tabForTarget('hello:abc')).toBe('issues');
    expect(tabForTarget('memory:abc:main')).toBe('issues');
  });

  it('isMemoryView 校验响应结构', () => {
    expect(isMemoryView({})).toBe(false);
    expect(isMemoryView({ workspaces: [] })).toBe(false);
    expect(isMemoryView({ workspaces: [], thresholds: { count: 5, days: 7 } })).toBe(true);
  });

  it('groupMemoryEntries 按 用户/反馈/项目/参考/其他 顺序分组，组内按修改时间倒序', () => {
    const mk = (overrides: Partial<EvolveMemoryEntry>): EvolveMemoryEntry => ({
      account: 'main',
      file: 'a.md',
      name: 'a',
      description: '',
      type: 'other',
      body: '',
      chars: 10,
      mtime: 100,
      unorganized: false,
      indexed: true,
      ...overrides,
    });
    const groups = groupMemoryEntries([
      mk({ file: 'x.md', type: 'unknown', mtime: 10 }),
      mk({ file: 'r.md', type: 'reference', mtime: 20 }),
      mk({ file: 'u1.md', type: 'user', mtime: 30 }),
      mk({ file: 'u2.md', type: 'user', mtime: 90 }),
      mk({ file: 'p.md', type: 'project', mtime: 40 }),
      mk({ file: 'f.md', type: 'feedback', mtime: 50 }),
    ]);
    expect(groups.map((g) => g.label)).toEqual(['用户', '反馈', '项目', '参考', '其他']);
    expect(groups[0]!.entries.map((e) => e.file)).toEqual(['u2.md', 'u1.md']);
  });
});

describe('wordDiff', () => {
  const text = (segs: { text: string }[]) => segs.map((x) => x.text).join('');
  const changed = (segs: { text: string; changed: boolean }[]) => segs.filter((x) => x.changed).map((x) => x.text);

  it('分词：空白、单个汉字、连续单词字符、单个符号', () => {
    expect(wordTokens('foo  bar')).toEqual(['foo', '  ', 'bar']);
    expect(wordTokens('改为 npm-run')).toEqual(['改', '为', ' ', 'npm', '-', 'run']);
  });

  it('只标出改动的词，两侧各自拼回原文', () => {
    const r = wordDiff('使用 pnpm 安装依赖', '使用 npm 安装依赖');
    expect(text(r.a)).toBe('使用 pnpm 安装依赖');
    expect(text(r.b)).toBe('使用 npm 安装依赖');
    expect(changed(r.a)).toEqual(['pnpm']);
    expect(changed(r.b)).toEqual(['npm']);
  });

  it('中文按单字比较', () => {
    const r = wordDiff('参数名称不一致', '参数名字不一致');
    expect(changed(r.a)).toEqual(['称']);
    expect(changed(r.b)).toEqual(['字']);
  });

  it('完全相同没有改动段；一侧为空时另一侧整行改动', () => {
    expect(changed(wordDiff('same', 'same').a)).toEqual([]);
    expect(wordDiff('', 'new').b).toEqual([{ text: 'new', changed: true }]);
    expect(wordDiff('old', '').a).toEqual([{ text: 'old', changed: true }]);
  });

  it('超过 400 个 token 退化为整行', () => {
    const a = Array.from({ length: 450 }, (_, i) => `w${i}`).join(' ');
    const b = `${a} tail`;
    const r = wordDiff(a, b);
    expect(r.a).toEqual([{ text: a, changed: true }]);
    expect(r.b).toEqual([{ text: b, changed: true }]);
  });
});

describe('parseUnifiedDiff', () => {
  it('按前缀解析，文件头跳过，@@ 变成省略', () => {
    const rows = parseUnifiedDiff(['--- a/x.md', '+++ b/x.md', '@@ -1,2 +1,2 @@', ' 保持', '-旧', '+新', '@@ -9,1 +9,1 @@', '-甲', '+乙', ''].join('\n'));
    expect(rows).toEqual([
      { t: 'same', text: '保持' },
      { t: 'del', text: '旧' },
      { t: 'add', text: '新' },
      { t: 'gap', n: 0 },
      { t: 'del', text: '甲' },
      { t: 'add', text: '乙' },
    ]);
  });
});

describe('pairRows', () => {
  it('相邻删除段与新增段逐行配对，多出部分分别标记 del / add，未改动行折叠为 gap', () => {
    const ops = diffLines(
      ['h1', 'h2', 'h3', 'h4', 'old1', 'old2', 'tail'].join('\n'),
      ['h1', 'h2', 'h3', 'h4', 'new1', 'tail'].join('\n'),
    );
    const rows = pairRows(ops, 1);
    expect(rows).toEqual([
      { gap: 3 },
      { l: 'h4', r: 'h4', kind: 'same' },
      { l: 'old1', r: 'new1', kind: 'mod' },
      { l: 'old2', r: undefined, kind: 'del' },
      { l: 'tail', r: 'tail', kind: 'same' },
    ]);
  });

  it('纯新增段标记为 add', () => {
    const ops = diffLines('a\nb', 'a\nx\ny\nb');
    const rows = pairRows(ops, 2);
    expect(rows).toEqual([
      { l: 'a', r: 'a', kind: 'same' },
      { l: undefined, r: 'x', kind: 'add' },
      { l: undefined, r: 'y', kind: 'add' },
      { l: 'b', r: 'b', kind: 'same' },
    ]);
  });
});
