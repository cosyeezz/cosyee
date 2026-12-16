import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { DELEGATE_AGENTS_TOOL } from './delegate/mcp.js';
import { toContextUsage } from './context.js';
import { correctAgentTokens, type SkillMode } from '@cosyee/shared';

const FIX = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../shared/fixtures');

function realResponse(): Record<string, any> {
  const lines = fs.readFileSync(path.join(FIX, 'control-probe.jsonl'), 'utf8').split('\n').filter(Boolean);
  for (const l of lines) {
    const j = JSON.parse(l);
    if (j.type === 'control_response' && j.response?.request_id === 'c0') return j.response.response;
  }
  throw new Error('fixture 里没有 c0 响应');
}

describe('toContextUsage', () => {
  const raw = realResponse();
  const u = toContextUsage(raw, 123);

  it('总量与百分比', () => {
    expect(u.usedTokens).toBe(22746);
    expect(u.totalTokens).toBe(150000);
    expect(u.percent).toBe(15);
    expect(u.untilAutocompact).toBe(117000 - 22746);
    expect(u.at).toBe(123);
  });

  it('categories：used / buffer / free 共 7 项，deferred 单列', () => {
    expect(u.categories.map((c) => [c.name, c.tokens])).toEqual([
      ['System prompt', 3361],
      ['System tools', 9849],
      ['Custom agents', 239],
      ['Skills', 3608],
      ['Messages', 5689],
      ['Autocompact buffer', 33000],
      ['Free space', 94254],
    ]);
    expect(u.categories[0]!.percent).toBeCloseTo((3361 / 150000) * 100, 5);
    expect(u.deferred).toEqual([{ name: 'System tools (deferred)', tokens: 14052 }]);
  });

  it('agents 不带 path 字段；mcpTools 为空', () => {
    expect(u.agents.length).toBeGreaterThan(0);
    for (const a of u.agents) expect(Object.keys(a).sort()).toEqual(['name', 'tokens']);
    expect(u.mcpTools).toEqual([]);
    expect(JSON.stringify(u)).not.toContain('path');
    expect(JSON.stringify(u)).not.toMatch(/[A-Za-z]:\\\\/);
  });

  it('自动压缩关闭时 untilAutocompact 为 null；缺字段不抛错', () => {
    expect(toContextUsage({ ...raw, isAutoCompactEnabled: false }).untilAutocompact).toBeNull();
    const empty = toContextUsage({});
    expect(empty.totalTokens).toBe(0);
    expect(empty.percent).toBe(0);
    expect(empty.categories).toEqual([]);
  });

  it('skills：只有 get_context_usage 时取 skillFrontmatter，全部为 on，不带 path', () => {
    expect(u.skills.length).toBe(17);
    expect(u.skills.find((s) => s.name === 'ax-supervise')).toEqual({ name: 'ax-supervise', mode: 'on', tokens: 86, source: 'userSettings' });
    expect(u.skills.map((s) => s.name)).toEqual([...u.skills.map((s) => s.name)].sort((a, b) => a.localeCompare(b)));
    for (const s of u.skills) expect(Object.keys(s).sort()).toEqual(['mode', 'name', 'source', 'tokens']);
  });

  it('skills：按 init 顺序合并前缀名，叠加状态，补上已关闭的', () => {
    const r = toContextUsage(
      {
        skills: {
          skillFrontmatter: [
            { name: 'pdf', source: 'syncedSkills', tokens: 50, path: 'x' },
            { name: 'impeccable', source: 'userSettings', tokens: 60 },
          ],
        },
      },
      1,
      {
        initSkills: ['impeccable', 'schedule', 'anthropic-skills:pdf'],
        overrides: { schedule: 'user-invocable-only', init: 'off', impeccable: 'name-only' },
        cosyeeOverrides: { 'anthropic-skills:xlsx': 'off', schedule: 'user-invocable-only', gone: 'on' },
      },
    );
    expect(r.skills).toEqual([
      { name: 'impeccable', mode: 'on', tokens: 60, source: 'userSettings' },
      { name: 'anthropic-skills:pdf', mode: 'on', tokens: 50, source: 'syncedSkills' },
      { name: 'schedule', mode: 'user-invocable-only', tokens: null, source: null },
      { name: 'init', mode: 'off', tokens: null, source: null },
      { name: 'anthropic-skills:xlsx', mode: 'off', tokens: null, source: 'plugin' },
    ]);
    // 刚从「关」切回「开」：init 里还没有，但 frontmatter 已有（不带前缀），合并成一条
    const back = toContextUsage({ skills: { skillFrontmatter: [{ name: 'xlsx', source: 'syncedSkills', tokens: 9 }] } }, 1, {
      initSkills: [],
      cosyeeOverrides: { 'anthropic-skills:xlsx': 'on' },
    });
    expect(back.skills).toEqual([{ name: 'anthropic-skills:xlsx', mode: 'on', tokens: 9, source: 'syncedSkills' }]);
  });

  it('skills：内置的 cosyee:browser 也按 Cosyee 存的状态显示，可以是「手动」', () => {
    const r = toContextUsage({ skills: { skillFrontmatter: [{ name: 'browser', source: 'plugin', tokens: 120 }] } }, 1, {
      initSkills: ['cosyee:browser'],
      overrides: { 'cosyee:browser': 'off', browser: 'off' },
      cosyeeOverrides: { 'cosyee:browser': 'user-invocable-only' },
    });
    expect(r.skills).toEqual([{ name: 'cosyee:browser', mode: 'user-invocable-only', tokens: null, source: 'plugin' }]);
  });

  it('skills：新出现的标 isNew，其它不带该字段；被隐藏的不出现', () => {
    const r = toContextUsage({ skills: { skillFrontmatter: [] } }, 1, {
      initSkills: ['fresh', 'old', 'claude-approvals'],
      cosyeeOverrides: { fresh: 'user-invocable-only', 'claude-approvals': 'off' },
      hidden: ['claude-approvals'],
      newSkills: new Set(['fresh', 'claude-approvals']),
    });
    expect(r.skills.find((s) => s.name === 'fresh')).toMatchObject({ isNew: true, mode: 'user-invocable-only' });
    expect(r.skills.find((s) => s.name === 'old')).not.toHaveProperty('isNew');
    expect(r.skills.some((s) => s.name === 'claude-approvals')).toBe(false);
  });

  it('skills：内置组置顶且按开→手动→关排序，2fa 手动排在 browser/ship 之后', () => {
    const r = toContextUsage({}, 1, {
      initSkills: ['alpha', 'cosyee:ship', 'anthropic-skills:pdf', 'cosyee:2fa', 'zeta', 'cosyee:browser'],
      cosyeeOverrides: { 'cosyee:2fa': 'user-invocable-only' },
    });
    expect(r.skills.map((s) => s.name)).toEqual(['cosyee:browser', 'cosyee:ship', 'cosyee:2fa', 'alpha', 'anthropic-skills:pdf', 'zeta']);
  });

  it('skills：内置 off 仍排在非内置 on 之前，非内置组内按开→手动→关排序', () => {
    const r = toContextUsage({}, 1, {
      initSkills: ['zeta', 'alpha', 'cosyee:browser', 'beta'],
      cosyeeOverrides: {
        'cosyee:2fa': 'off',
        'cosyee:skill-evolve': 'user-invocable-only',
        beta: 'off',
        zeta: 'user-invocable-only',
      },
    });
    expect(r.skills.map((s) => `${s.name}:${s.mode}`)).toEqual([
      'cosyee:browser:on',
      'cosyee:skill-evolve:user-invocable-only',
      'cosyee:2fa:off',
      'alpha:on',
      'zeta:user-invocable-only',
      'beta:off',
    ]);
  });

  it('skills：磁盘上的 skill 一并列出（含已关闭 / 还没加载的），标出能否移除；刚移除的藏起来', () => {
    const disk = [
      { name: 'mine', source: 'userSettings' as const, dir: '/u/mine', removable: true },
      { name: 'proj', source: 'projectSettings' as const, dir: '/p/proj', removable: true },
      { name: 'anthropic-skills:pdf', source: 'plugin' as const, dir: '/pl/pdf', removable: false },
      { name: 'gone', source: 'userSettings' as const, dir: '/u/gone', removable: true },
    ];
    const r = toContextUsage({ skills: { skillFrontmatter: [{ name: 'mine', source: 'userSettings', tokens: 7 }] } }, 1, {
      initSkills: ['mine', 'anthropic-skills:docx'],
      diskSkills: disk,
      syncedSkills: new Set(['anthropic-skills:docx']),
      hidden: ['gone'],
      // settings.json 里关掉的、磁盘上没有的内置 skill 也要列出来
      overrides: { 'skill-creator': 'off', verify: 'on' },
    });
    expect(r.skills.map((x) => x.name).sort()).toEqual(['anthropic-skills:docx', 'anthropic-skills:pdf', 'mine', 'proj', 'skill-creator']);
    const by = (n: string) => r.skills.find((x) => x.name === n)!;
    expect(by('mine')).toMatchObject({ mode: 'on', tokens: 7, removable: true, onDisk: true });
    // 磁盘上有、进程里没加载：用磁盘来源，状态按 on 处理但没有 token
    expect(by('proj')).toMatchObject({ mode: 'on', tokens: null, source: 'projectSettings', removable: true, onDisk: true });
    expect(by('anthropic-skills:pdf')).toMatchObject({ source: 'plugin', removable: false, onDisk: true });
    // 云端同步到本地磁盘的 skill：onDisk 为 true，removable 仍为 false
    expect(by('anthropic-skills:docx')).toMatchObject({ removable: false, onDisk: true });
    expect(by('skill-creator')).toMatchObject({ mode: 'off', tokens: null, removable: false, onDisk: false });
  });

  it('skills：init 还没到时（null）不推定已删除，保留 cosyeeOverrides 里的 on 状态 skill', () => {
    const r = toContextUsage({ skills: { skillFrontmatter: [] } }, 1, {
      initSkills: null,
      cosyeeOverrides: { ghost: 'on' as SkillMode },
    });
    expect(r.skills.map((s) => s.name)).toContain('ghost');
    expect(r.skills.find((s) => s.name === 'ghost')).toMatchObject({ mode: 'on', tokens: null });
  });

  it('skills：cosyeeOverrides 里的裸键若已有同名带前缀 skill 则不重复列出，无对应带前缀条目时仍列出', () => {
    // 1. init 里已有带前缀名：裸键只作设置回退，不作为独立条目列出
    const r1 = toContextUsage({ skills: { skillFrontmatter: [] } }, 1, {
      initSkills: ['anthropic-skills:xlsx'],
      cosyeeOverrides: { xlsx: 'user-invocable-only' },
    });
    expect(r1.skills).toEqual([{ name: 'anthropic-skills:xlsx', mode: 'user-invocable-only', tokens: null, source: 'plugin' }]);

    // 2. cosyeeOverrides 里裸键排在带前缀键之前：仍只列出带前缀条目
    const r2 = toContextUsage({ skills: { skillFrontmatter: [] } }, 1, {
      initSkills: [],
      cosyeeOverrides: { docs: 'off', 'anthropic-skills:docs': 'off' },
    });
    expect(r2.skills).toEqual([{ name: 'anthropic-skills:docs', mode: 'off', tokens: null, source: 'plugin' }]);

    // 3. 没有对应带前缀条目的裸键：仍然列出
    const r3 = toContextUsage({ skills: { skillFrontmatter: [] } }, 1, {
      initSkills: [],
      cosyeeOverrides: { schedule: 'user-invocable-only' },
    });
    expect(r3.skills).toEqual([{ name: 'schedule', mode: 'user-invocable-only', tokens: null, source: null }]);
  });

  it('skills：hiddenBases 按短名隐藏裸名遗留键 / 前缀名 / settings / frontmatter，但不隐藏 cosyee: 内置 skill', () => {
    const r = toContextUsage(
      {
        skills: {
          skillFrontmatter: [
            { name: 'xlsx', source: 'syncedSkills', tokens: 50 },
            { name: 'ship', source: 'userSettings', tokens: 30 },
            { name: 'docs', source: 'syncedSkills', tokens: 20 },
          ],
        },
      },
      1,
      {
        initSkills: ['cosyee:ship', 'cosyee:offices', 'anthropic-skills:xlsx', 'anthropic-skills:docs'],
        overrides: { docx: 'off', pptx: 'user-invocable-only' },
        cosyeeOverrides: { xlsx: 'off', docx: 'off', pptx: 'off', ship: 'off', 'cosyee:ship': 'on', 'cosyee:offices': 'on' },
        diskSkills: [
          { name: 'ship', source: 'userSettings', dir: '/u/ship', removable: true },
          { name: 'document-skills:xlsx', source: 'plugin', dir: '/p/xlsx', removable: false },
        ],
        hiddenBases: ['xlsx', 'docx', 'pptx', 'ship'],
      },
    );
    expect(r.skills.map((s) => s.name)).toEqual(['cosyee:offices', 'cosyee:ship', 'anthropic-skills:docs']);
  });

  it('skills：hidden 里的云端不可用 skill 同时隐藏无磁盘对应的裸名遗留键，不误杀真实磁盘自建 skill 与其它云端 skill', () => {
    const r = toContextUsage(
      {
        skills: {
          skillFrontmatter: [
            { name: 'my-plugin:computer-use', source: 'plugin', tokens: 12 },
            { name: 'computer-use', source: 'userSettings', tokens: 40 },
            { name: 'import-memory', source: 'syncedSkills', tokens: 25 },
          ],
        },
      },
      1,
      {
        initSkills: [
          'anthropic-skills:computer-use',
          'anthropic-skills:import-memory',
          'anthropic-skills:built-in-browser',
          'anthropic-skills:chrome-browser',
          'anthropic-skills:docs',
          'anthropic-skills:skill-creator',
          'my-plugin:computer-use',
        ],
        overrides: { 'built-in-browser': 'off', 'import-memory': 'off' },
        cosyeeOverrides: {
          'built-in-browser': 'off',
          'chrome-browser': 'off',
          'import-memory': 'off',
          'computer-use': 'on',
        },
        diskSkills: [{ name: 'computer-use', source: 'userSettings', dir: '/u/computer-use', removable: true }],
        hidden: [
          'anthropic-skills:built-in-browser',
          'anthropic-skills:chrome-browser',
          'anthropic-skills:computer-use',
          'anthropic-skills:import-memory',
        ],
      },
    );
    expect(r.skills.map((s) => s.name)).toEqual([
      'computer-use',
      'my-plugin:computer-use',
      'anthropic-skills:docs',
      'anthropic-skills:skill-creator',
    ]);
    // 真实磁盘自建的 computer-use 仍能匹配到自己的 frontmatter token
    expect(r.skills.find((s) => s.name === 'computer-use')).toMatchObject({ mode: 'on', tokens: 40, removable: true, onDisk: true });
  });

  it('mcpServers：以 mcp_status 为准，工具 token 按规范化名匹配', () => {
    const r = toContextUsage(
      {
        mcpTools: [
          { name: 'mcp__claude_ai_Docs__read', serverName: 'claude_ai_Docs', tokens: 30 },
          { name: 'mcp__claude_ai_Docs__extra', serverName: 'claude_ai_Docs', tokens: 5 },
        ],
      },
      1,
      {
        mcpStatus: {
          mcpServers: [
            { name: 'claude.ai Docs', status: 'connected', tools: [{ name: 'read' }, { name: 'query' }], scope: 'claudeai' },
            { name: 'local', status: 'disabled', tools: [] },
          ],
        },
      },
    );
    expect(r.mcpServers).toEqual([
      {
        name: 'claude.ai Docs',
        status: 'connected',
        tokens: 35,
        tools: [
          { name: 'read', tokens: 30 },
          { name: 'query', tokens: null },
          { name: 'extra', tokens: 5 },
        ],
      },
      { name: 'local', status: 'disabled', tokens: 0, tools: [] },
    ]);
  });

  it('mcpServers：没有 mcp_status 时按 serverName 分组，状态 unknown', () => {
    const r = toContextUsage({ mcpTools: [{ name: 'mcp__s__a', serverName: 's', tokens: 2 }, { name: 'mcp__s__b', serverName: 's', tokens: 3 }] });
    expect(r.mcpServers).toEqual([{ name: 's', status: 'unknown', tokens: 5, tools: [{ name: 'a', tokens: 2 }, { name: 'b', tokens: 3 }] }]);
  });

  it('mcpTools 取 serverName', () => {
    const r = toContextUsage({ totalTokens: 10, maxTokens: 100, mcpTools: [{ name: 't', serverName: 's', tokens: 5, isLoaded: true }] });
    expect(r.mcpTools).toEqual([{ name: 't', server: 's', tokens: 5 }]);
  });

  it('tools：有就带上，没有就不出现', () => {
    expect(toContextUsage({}, 0, { tools: ['Bash', 'Read'] }).tools).toEqual(['Bash', 'Read']);
    expect('tools' in toContextUsage({}, 0, {})).toBe(false);
  });

  it('toolTokens：当前 CLI 不给单个工具占用时不出现；给了就合并常驻与延迟加载', () => {
    expect('toolTokens' in u).toBe(false);
    const t = toContextUsage(
      {
        systemTools: [{ name: 'Bash', tokens: 900 }, { name: 'Read', tokens: 400 }],
        deferredBuiltinTools: [
          { name: 'WebFetch', tokens: 300, isLoaded: false },
          { name: 'Monitor', tokens: 200, isLoaded: true },
          { name: 'Bash', tokens: 1, isLoaded: false },
        ],
      },
      0,
    );
    expect(t.toolTokens).toEqual([
      { name: 'Bash', tokens: 900 },
      { name: 'Read', tokens: 400 },
      { name: 'WebFetch', tokens: 300, deferred: true },
      { name: 'Monitor', tokens: 200 },
    ]);
  });
  it('描述原文：skill 按完整名或去前缀名取，智能体整表下发，过长截断；没有就不带', () => {
    const raw = { skills: { skillFrontmatter: [{ name: 'pdf', tokens: 10 }, { name: 'impeccable', tokens: 5 }, { name: 'none', tokens: 1 }] } };
    const u = toContextUsage(raw, 1, {
      initSkills: ['anthropic-skills:pdf', 'impeccable', 'none'],
      skillDescriptions: new Map([['pdf', 'PDF 工具'], ['impeccable', 'x'.repeat(5000)]]),
      agentDescriptions: new Map([['Explore', '只读搜索']]),
    });
    const by = Object.fromEntries(u.skills.map((s) => [s.name, s]));
    expect(by['anthropic-skills:pdf']!.description).toBe('PDF 工具');
    expect(by.impeccable!.description!.length).toBe(4001);
    expect('description' in by.none!).toBe(false);
    expect(u.agentDescriptions).toEqual({ Explore: '只读搜索' });
    expect('agentDescriptions' in toContextUsage(raw, 1, {})).toBe(false);
  });

  it('mcpServers：带上 mcp_status 的工具描述；cosyee 自带工具缺描述时补上注册的定义', () => {
    const u = toContextUsage({ mcpTools: [{ name: 'mcp__cosyee__delegate', serverName: 'cosyee', tokens: 900 }] }, 1, {
      mcpStatus: {
        mcpServers: [
          { name: 'gh', status: 'connected', tools: [{ name: 'search', description: '  搜索仓库 ' }, { name: 'plain' }] },
          { name: 'cosyee', status: 'connected', tools: [{ name: 'delegate' }] },
        ],
      },
    });
    const gh = u.mcpServers.find((s) => s.name === 'gh')!;
    expect(gh.tools).toEqual([{ name: 'search', tokens: null, description: '搜索仓库' }, { name: 'plain', tokens: null }]);
    const co = u.mcpServers.find((s) => s.name === 'cosyee')!;
    expect(co.tools[0]!.tokens).toBe(900);
    expect(co.tools[0]!.description).toMatch(/^Launch a delegate agent[\s\S]*input_schema: \{/);
  });

  it('mcpServers / 分类明细：cosyee 的 delegate_agents 补上定义并按延迟加载归入 System tools (deferred)', () => {
    const u = toContextUsage(
      {
        maxTokens: 10_000,
        totalTokens: 2_000,
        categories: [
          { name: 'System tools', tokens: 1_000, kind: 'used' },
          { name: 'Messages', tokens: 1_000, kind: 'used' },
          { name: 'MCP tools (deferred)', tokens: 400, kind: 'deferred' },
          { name: 'System tools (deferred)', tokens: 600, kind: 'deferred' },
        ],
        mcpTools: [
          { name: 'mcp__cosyee__delegate_agents', serverName: 'cosyee', tokens: 260, isLoaded: false },
        ],
      },
      1,
      {
        tools: ['Bash', 'mcp__cosyee__delegate_agents'],
        mcpStatus: {
          mcpServers: [{ name: 'cosyee', status: 'connected', tools: [{ name: 'delegate_agents' }] }],
        },
      },
    );
    const co = u.mcpServers.find((s) => s.name === 'cosyee')!;
    const rep = co.tools.find((t) => t.name === 'delegate_agents')!;
    expect(rep.tokens).toBe(260);
    expect(rep.description).toBe(DELEGATE_AGENTS_TOOL.description + '\n\ninput_schema: ' + JSON.stringify(DELEGATE_AGENTS_TOOL.inputSchema, null, 2));
    expect(u.deferred).toEqual([
      { name: 'MCP tools (deferred)', tokens: 140 },
      { name: 'System tools (deferred)', tokens: 860 },
    ]);
    expect(u.toolLoad?.mcp__cosyee__delegate_agents).toEqual({ load: 'deferred', source: 'session' });
    expect(u.toolTokens?.find((t) => t.name === 'mcp__cosyee__delegate_agents')).toEqual({
      name: 'mcp__cosyee__delegate_agents',
      tokens: 260,
      deferred: true,
    });
  });

  it('分类明细：把 cosyee 工具的常驻与延迟 token 从 MCP tools 挪到 System tools，总和不变', () => {
    const u = toContextUsage({
      maxTokens: 10000,
      totalTokens: 3000,
      categories: [
        { name: 'System tools', tokens: 1000, kind: 'used', color: 'c-sys' },
        { name: 'MCP tools', tokens: 1500, kind: 'used', color: 'c-mcp' },
        { name: 'Messages', tokens: 500, kind: 'used' },
        { name: 'MCP tools (deferred)', tokens: 400, kind: 'deferred' },
        { name: 'System tools (deferred)', tokens: 600, kind: 'deferred' },
      ],
      mcpTools: [
        { name: 'mcp__cosyee__delegate', serverName: 'cosyee', tokens: 900 },
        { name: 'mcp__cosyee__delegate_agents', server: 'cosyee', tokens: 250, isLoaded: false },
        { name: 'mcp__github__search', serverName: 'github', tokens: 600 },
        { name: 'mcp__github__list', serverName: 'github', tokens: 150, isLoaded: false },
      ],
    }, 1);
    expect(u.categories).toEqual([
      { name: 'System tools', tokens: 1900, percent: 19, color: 'c-sys' },
      { name: 'MCP tools', tokens: 600, percent: 6, color: 'c-mcp' },
      { name: 'Messages', tokens: 500, percent: 5 },
    ]);
    expect(u.categories.reduce((s, c) => s + c.tokens, 0)).toBe(3000);
    expect(u.deferred).toEqual([
      { name: 'MCP tools (deferred)', tokens: 150 },
      { name: 'System tools (deferred)', tokens: 850 },
    ]);
    expect(u.deferred.reduce((s, d) => s + d.tokens, 0)).toBe(1000);
  });

  it('分类明细：源项归零则去掉；目标项不存在则在源项原位置新建并沿用 color', () => {
    const u = toContextUsage({
      maxTokens: 10000,
      totalTokens: 2000,
      categories: [
        { name: 'System prompt', tokens: 500, kind: 'used' },
        { name: 'MCP tools', tokens: 900, kind: 'used', color: 'c-mcp' },
        { name: 'Messages', tokens: 600, kind: 'used' },
        { name: 'MCP tools (deferred)', tokens: 300, kind: 'deferred' },
      ],
      mcpTools: [
        { name: 'mcp__cosyee__delegate', serverName: 'cosyee', tokens: 900 },
        { name: 'mcp__cosyee__delegate_agents', serverName: 'cosyee', tokens: 300, isLoaded: false },
      ],
    }, 1);
    expect(u.categories).toEqual([
      { name: 'System prompt', tokens: 500, percent: 5 },
      { name: 'System tools', tokens: 900, percent: 9, color: 'c-mcp' },
      { name: 'Messages', tokens: 600, percent: 6 },
    ]);
    expect(u.deferred).toEqual([{ name: 'System tools (deferred)', tokens: 300 }]);
  });

  it('分类明细：超量截断、无源项、无 cosyee 工具时的边界行为', () => {
    // 超量截断：cosyee 声称 2000，但 MCP tools 只有 500 -> 最多挪 500，总和不变
    const capped = toContextUsage({
      maxTokens: 10000,
      totalTokens: 1500,
      categories: [
        { name: 'System tools', tokens: 1000, kind: 'used' },
        { name: 'MCP tools', tokens: 500, kind: 'used' },
        { name: 'MCP tools (deferred)', tokens: 100, kind: 'deferred' },
      ],
      mcpTools: [
        { name: 'mcp__cosyee__delegate', serverName: 'cosyee', tokens: 2000 },
        { name: 'mcp__cosyee__delegate_agents', serverName: 'cosyee', tokens: 500, isLoaded: false },
      ],
    }, 1);
    expect(capped.categories).toEqual([{ name: 'System tools', tokens: 1500, percent: 15 }]);
    expect(capped.deferred).toEqual([{ name: 'System tools (deferred)', tokens: 100 }]);

    // 无源项：不新建 System tools，结果不变
    const noSrc = toContextUsage({
      maxTokens: 10000,
      totalTokens: 500,
      categories: [{ name: 'Messages', tokens: 500, kind: 'used' }],
      mcpTools: [{ name: 'mcp__cosyee__delegate', serverName: 'cosyee', tokens: 900 }],
    }, 1);
    expect(noSrc.categories).toEqual([{ name: 'Messages', tokens: 500, percent: 5 }]);
    expect(noSrc.deferred).toEqual([]);

    // 目标项不存在但源项未归零：在源项原位置新建目标项，源项保留在后
    const partial = toContextUsage({
      maxTokens: 10000,
      totalTokens: 1000,
      categories: [{ name: 'MCP tools', tokens: 1000, kind: 'used' }],
      mcpTools: [{ name: 'mcp__cosyee__delegate', serverName: 'cosyee', tokens: 400 }],
    }, 1);
    expect(partial.categories).toEqual([
      { name: 'System tools', tokens: 400, percent: 4 },
      { name: 'MCP tools', tokens: 600, percent: 6 },
    ]);
  });

  it('slashCommands：有值时透传副本，空或未给时不带字段', () => {
    const withCmds = toContextUsage({}, 1, { slashCommands: ['compact', 'clear'] });
    expect(withCmds.slashCommands).toEqual(['compact', 'clear']);
    expect(toContextUsage({}, 1, { slashCommands: [] }).slashCommands).toBeUndefined();
    expect(toContextUsage({}, 1, { slashCommands: null }).slashCommands).toBeUndefined();
  });

  it('单工具 token 分摊：扣除 Cosyee 精确值后按权重分摊内置工具，常驻与懒加载合计严格精确', () => {
    const r = toContextUsage(
      {
        maxTokens: 100_000,
        totalTokens: 20_000,
        categories: [
          { name: 'System tools', tokens: 8_000, kind: 'used' },
          { name: 'MCP tools', tokens: 1_500, kind: 'used' },
          { name: 'MCP tools (deferred)', tokens: 300, kind: 'deferred' },
          { name: 'System tools (deferred)', tokens: 5_000, kind: 'deferred' },
        ],
        mcpTools: [
          { name: 'mcp__cosyee__delegate', serverName: 'cosyee', tokens: 900, isLoaded: true },
          { name: 'mcp__cosyee__delegate_agents', serverName: 'cosyee', tokens: 250, isLoaded: false },
          { name: 'mcp__github__search', serverName: 'github', tokens: 600, isLoaded: true },
        ],
      },
      1,
      {
        tools: ['Bash', 'Read', 'Edit', 'WebFetch', 'Monitor', 'UnknownTool', 'mcp__cosyee__delegate', 'mcp__cosyee__delegate_agents'],
        disabledTools: ['WebSearch'],
        sessionToolLoad: {
          seenDelta: true,
          deferred: new Set(['WebFetch', 'Monitor', 'mcp__cosyee__delegate_agents']),
          loaded: new Set(['WebFetch']),
          weights: new Map([['Monitor', 8000]]),
        },
        cachedDeferredTools: ['WebSearch'],
      },
    );

    expect(r.toolLoadSource).toBe('session');
    expect(r.toolLoad?.Bash).toEqual({ load: 'resident', source: 'session' });
    expect(r.toolLoad?.WebFetch).toEqual({ load: 'deferred', loaded: true, source: 'session' });
    expect(r.toolLoad?.WebSearch).toEqual({ load: 'deferred', source: 'cache' });

    const by = new Map((r.toolTokens ?? []).map((t) => [t.name, t]));
    // Cosyee 工具保留精确值（无 estimated）
    expect(by.get('mcp__cosyee__delegate')).toEqual({ name: 'mcp__cosyee__delegate', tokens: 900 });
    expect(by.get('mcp__cosyee__delegate_agents')).toEqual({ name: 'mcp__cosyee__delegate_agents', tokens: 250, deferred: true });
    // 内置工具标 estimated: true，WebFetch 带 loaded: true
    expect(by.get('Bash')?.estimated).toBe(true);
    expect(by.get('WebFetch')?.estimated).toBe(true);
    expect(by.get('WebFetch')?.loaded).toBe(true);
    // 已停用的 WebSearch 不分摊 token
    expect(by.has('WebSearch')).toBe(false);

    // 常驻内置工具 + Cosyee 常驻 = System tools 合计（8000 + 900 = 8900）
    const resSum = (r.toolTokens ?? []).filter((t) => !t.deferred).reduce((s, t) => s + t.tokens, 0);
    expect(resSum).toBe(8_900);
    // 懒加载内置工具 + Cosyee 懒加载 = System tools (deferred) 合计（5000 + 250 = 5250）
    const defSum = (r.toolTokens ?? []).filter((t) => t.deferred).reduce((s, t) => s + t.tokens, 0);
    expect(defSum).toBe(5_250);
  });

  it('无实时记录时未确定工具不参与分摊，且已知工具走静态兜底', () => {
    const r = toContextUsage(
      {
        maxTokens: 100_000,
        totalTokens: 10_000,
        categories: [{ name: 'System tools', tokens: 3_000, kind: 'used' }],
      },
      1,
      { tools: ['Bash', 'Read', 'MysteryTool'] },
    );
    expect(r.toolLoadSource).toBe('static');
    expect(r.toolLoad?.MysteryTool).toEqual({ load: 'unknown' });
    const by = new Map((r.toolTokens ?? []).map((t) => [t.name, t]));
    expect(by.has('MysteryTool')).toBe(false);
    expect((by.get('Bash')?.tokens ?? 0) + (by.get('Read')?.tokens ?? 0)).toBe(3_000);
  });

  it('delegate 辅助工具：即使未出现在 extra.tools 或 delegate 已停用，toolLoad 仍完整覆盖其加载分类', () => {
    // 1. 启用态：辅助工具仅在 raw.mcpTools 中出现，toolLoad 与 toolTokens 仍覆盖全部 4 个辅助工具
    const active = toContextUsage(
      {
        maxTokens: 100_000,
        totalTokens: 10_000,
        categories: [
          { name: 'System tools', tokens: 2_000, kind: 'used' },
          { name: 'MCP tools', tokens: 2_400, kind: 'used' },
          { name: 'MCP tools (deferred)', tokens: 220, kind: 'deferred' },
          { name: 'System tools (deferred)', tokens: 1_000, kind: 'deferred' },
        ],
        mcpTools: [
          { name: 'mcp__cosyee__delegate', serverName: 'cosyee', tokens: 920, isLoaded: true },
          { name: 'mcp__cosyee__delegate_send', serverName: 'cosyee', tokens: 680, isLoaded: true },
          { name: 'mcp__cosyee__delegate_stop', serverName: 'cosyee', tokens: 260, isLoaded: true },
          { name: 'mcp__cosyee__delegate_result', serverName: 'cosyee', tokens: 540, isLoaded: true },
          { name: 'mcp__cosyee__delegate_agents', serverName: 'cosyee', tokens: 220, isLoaded: false },
        ],
      },
      1,
      {
        tools: ['Bash', 'WebFetch', 'mcp__cosyee__delegate'],
        sessionToolLoad: {
          seenDelta: true,
          deferred: new Set(['WebFetch', 'mcp__cosyee__delegate_agents']),
          loaded: new Set(),
          weights: new Map(),
        },
      },
    );
    expect(active.toolLoad?.mcp__cosyee__delegate_send).toEqual({ load: 'resident', source: 'session' });
    expect(active.toolLoad?.mcp__cosyee__delegate_stop).toEqual({ load: 'resident', source: 'session' });
    expect(active.toolLoad?.mcp__cosyee__delegate_result).toEqual({ load: 'resident', source: 'session' });
    expect(active.toolLoad?.mcp__cosyee__delegate_agents).toEqual({ load: 'deferred', source: 'session' });
    const resSum = (active.toolTokens ?? []).filter((t) => !t.deferred).reduce((s, t) => s + t.tokens, 0);
    const defSum = (active.toolTokens ?? []).filter((t) => t.deferred).reduce((s, t) => s + t.tokens, 0);
    expect(resSum).toBe(4_400);
    expect(defSum).toBe(1_220);

    // 2. 停用 delegate 时：4 个辅助工具也进入 toolLoad（静态兜底分类），不分摊 token
    const off = toContextUsage(
      { maxTokens: 100_000, totalTokens: 5_000, categories: [{ name: 'System tools', tokens: 2_000, kind: 'used' }] },
      1,
      { tools: ['Bash'], disabledTools: ['mcp__cosyee__delegate'] },
    );
    expect(off.toolLoad?.mcp__cosyee__delegate_send).toEqual({ load: 'resident', source: 'static' });
    expect(off.toolLoad?.mcp__cosyee__delegate_agents).toEqual({ load: 'deferred', source: 'static' });
    expect((off.toolTokens ?? []).some((t) => t.name.startsWith('mcp__cosyee__'))).toBe(false);
  });

  it('运行中停用的内置工具仍参与分摊并标 inactive，启动时停用的不分摊', () => {
    const r = toContextUsage(
      {
        maxTokens: 100_000,
        totalTokens: 15_000,
        categories: [
          { name: 'System tools', tokens: 6_000, kind: 'used' },
          { name: 'System tools (deferred)', tokens: 4_000, kind: 'deferred' },
        ],
      },
      1,
      {
        tools: ['Bash', 'Read', 'Agent', 'WebFetch', 'Monitor'],
        disabledTools: ['Agent', 'WebFetch', 'WebSearch'],
        liveDisabled: ['Agent', 'WebFetch'],
        sessionToolLoad: {
          seenDelta: true,
          deferred: new Set(['WebFetch', 'Monitor']),
          loaded: new Set(['WebFetch']),
          weights: new Map(),
        },
        cachedDeferredTools: ['WebSearch'],
      },
    );

    const by = new Map((r.toolTokens ?? []).map((t) => [t.name, t]));
    // 运行中停用的常驻工具 Agent 仍参与 System tools 分摊且标 inactive
    expect(by.get('Agent')).toMatchObject({ name: 'Agent', estimated: true, inactive: true });
    expect(by.get('Agent')!.tokens).toBeGreaterThan(0);
    // 运行中停用的懒加载工具 WebFetch 仍参与 System tools (deferred) 分摊，保留 loaded 与 inactive
    expect(by.get('WebFetch')).toMatchObject({ name: 'WebFetch', deferred: true, estimated: true, loaded: true, inactive: true });
    expect(by.get('WebFetch')!.tokens).toBeGreaterThan(0);
    // 启用中的工具不带 inactive
    expect(by.get('Bash')?.inactive).toBeUndefined();
    expect(by.get('Monitor')?.inactive).toBeUndefined();
    // 启动时停用的 WebSearch（不在 liveDisabled）不分摊
    expect(by.has('WebSearch')).toBe(false);
    // 合计严格对齐
    const resSum = (r.toolTokens ?? []).filter((t) => !t.deferred).reduce((s, t) => s + t.tokens, 0);
    const defSum = (r.toolTokens ?? []).filter((t) => t.deferred).reduce((s, t) => s + t.tokens, 0);
    expect(resSum).toBe(6_000);
    expect(defSum).toBe(4_000);

    // CLI 直接给 systemTools / deferredBuiltinTools 时也标 inactive
    const direct = toContextUsage(
      {
        systemTools: [{ name: 'Agent', tokens: 500 }, { name: 'Bash', tokens: 900 }],
        deferredBuiltinTools: [{ name: 'WebFetch', tokens: 300, isLoaded: false }],
      },
      1,
      { liveDisabled: ['Agent', 'WebFetch'] },
    );
    expect(direct.toolTokens).toEqual([
      { name: 'Agent', tokens: 500, inactive: true },
      { name: 'Bash', tokens: 900 },
      { name: 'WebFetch', tokens: 300, deferred: true, inactive: true },
    ]);
  });

  it('运行中停用的常驻 MCP 工具（CLI 漏计）按学到的 token 补回总量、分类与 toolTokens（inactive）', () => {
    const learned = new Map<string, number>([
      ['mcp__cosyee__delegate', 920],
      ['mcp__cosyee__delegate_send', 680],
      ['mcp__cosyee__delegate_stop', 260],
      ['mcp__cosyee__delegate_result', 540],
      ['mcp__cosyee__delegate_agents', 220],
    ]);
    const r = toContextUsage(
      {
        maxTokens: 100_000,
        totalTokens: 10_000,
        percentage: 10,
        autoCompactThreshold: 67_000,
        categories: [
          { name: 'System tools', tokens: 3_000, kind: 'used' },
          { name: 'Messages', tokens: 7_000, kind: 'used' },
          { name: 'Autocompact buffer', tokens: 33_000, kind: 'buffer' },
          { name: 'Free space', tokens: 57_000, kind: 'free' },
        ],
        mcpTools: [],
      },
      1,
      {
        tools: ['Bash', 'Read'],
        disabledTools: ['mcp__cosyee__delegate'],
        liveDisabled: ['mcp__cosyee__delegate'],
        learnedToolTokens: learned,
      },
    );

    // 4 个常驻 delegate 工具共 2400 token 补回；懒加载的 delegate_agents 不补回
    expect(r.usedTokens).toBe(12_400);
    expect(r.percent).toBeCloseTo(12.4, 5);
    expect(r.untilAutocompact).toBe(67_000 - 12_400);
    expect(r.categories).toEqual([
      { name: 'System tools', tokens: 5_400, percent: expect.closeTo(5.4, 5) },
      { name: 'Messages', tokens: 7_000, percent: expect.closeTo(7, 5) },
      { name: 'Autocompact buffer', tokens: 33_000, percent: expect.closeTo(33, 5) },
      { name: 'Free space', tokens: 54_600, percent: expect.closeTo(54.6, 5) },
    ]);

    const by = new Map((r.toolTokens ?? []).map((t) => [t.name, t]));
    expect(by.get('mcp__cosyee__delegate')).toEqual({ name: 'mcp__cosyee__delegate', tokens: 920, inactive: true });
    expect(by.get('mcp__cosyee__delegate_send')).toEqual({ name: 'mcp__cosyee__delegate_send', tokens: 680, inactive: true });
    expect(by.get('mcp__cosyee__delegate_stop')).toEqual({ name: 'mcp__cosyee__delegate_stop', tokens: 260, inactive: true });
    expect(by.get('mcp__cosyee__delegate_result')).toEqual({ name: 'mcp__cosyee__delegate_result', tokens: 540, inactive: true });
    expect(by.has('mcp__cosyee__delegate_agents')).toBe(false);
    // 内置工具只分摊原本的 3000，不被补回的 2400 撑大
    expect((by.get('Bash')?.tokens ?? 0) + (by.get('Read')?.tokens ?? 0)).toBe(3_000);
    const resSum = (r.toolTokens ?? []).filter((t) => !t.deferred).reduce((s, t) => s + t.tokens, 0);
    expect(resSum).toBe(5_400);
  });

  it('第三方常驻 MCP 补回到 MCP tools 分类；CLI 仍上报时不重复计数；启动时停用不补回', () => {
    // 1. 第三方常驻 MCP：原无 MCP tools 分类则在 buffer/free 前新建
    const third = toContextUsage(
      {
        maxTokens: 100_000,
        totalTokens: 5_000,
        categories: [
          { name: 'Messages', tokens: 5_000, kind: 'used' },
          { name: 'Free space', tokens: 95_000, kind: 'free' },
        ],
        mcpTools: [],
      },
      1,
      {
        liveDisabled: ['mcp__github__search'],
        learnedToolTokens: new Map([['mcp__github__search', 800]]),
      },
    );
    expect(third.usedTokens).toBe(5_800);
    expect(third.categories).toEqual([
      { name: 'Messages', tokens: 5_000, percent: expect.closeTo(5, 5) },
      { name: 'MCP tools', tokens: 800, percent: expect.closeTo(0.8, 5) },
      { name: 'Free space', tokens: 94_200, percent: expect.closeTo(94.2, 5) },
    ]);
    expect(third.toolTokens).toEqual([{ name: 'mcp__github__search', tokens: 800, inactive: true }]);

    // 2. CLI 仍上报该 MCP 工具：不重复加总，但在 toolTokens 里仍标 inactive
    const stillReported = toContextUsage(
      {
        maxTokens: 100_000,
        totalTokens: 5_000,
        categories: [
          { name: 'System tools', tokens: 2_000, kind: 'used' },
          { name: 'MCP tools', tokens: 920, kind: 'used' },
        ],
        mcpTools: [{ name: 'mcp__cosyee__delegate', serverName: 'cosyee', tokens: 920, isLoaded: true }],
      },
      1,
      {
        tools: ['Bash'],
        disabledTools: ['mcp__cosyee__delegate'],
        liveDisabled: ['mcp__cosyee__delegate'],
        learnedToolTokens: new Map([['mcp__cosyee__delegate', 920]]),
      },
    );
    expect(stillReported.usedTokens).toBe(5_000);
    const dlg = stillReported.toolTokens?.find((t) => t.name === 'mcp__cosyee__delegate');
    expect(dlg).toEqual({ name: 'mcp__cosyee__delegate', tokens: 920, inactive: true });

    // 3. 启动时已停用（不在 liveDisabled）：即使 learnedToolTokens 有记录也不补回
    const startDenied = toContextUsage(
      {
        maxTokens: 100_000,
        totalTokens: 5_000,
        categories: [{ name: 'System tools', tokens: 2_000, kind: 'used' }],
        mcpTools: [],
      },
      1,
      {
        tools: ['Bash'],
        disabledTools: ['mcp__cosyee__delegate'],
        learnedToolTokens: new Map([['mcp__cosyee__delegate', 920]]),
      },
    );
    expect(startDenied.usedTokens).toBe(5_000);
    expect((startDenied.toolTokens ?? []).some((t) => t.name.startsWith('mcp__cosyee__'))).toBe(false);
  });

  it('liveDisabled 与 resetPending 透传：仅在非空 / true 时出现在结果中', () => {
    const on = toContextUsage({}, 1, { liveDisabled: ['Bash', 'Bash', 'Agent'], resetPending: true });
    expect(on.liveDisabled).toEqual(['Bash', 'Agent']);
    expect(on.resetPending).toBe(true);

    const offEmpty = toContextUsage({}, 1, { liveDisabled: [], resetPending: false });
    expect('liveDisabled' in offEmpty).toBe(false);
    expect('resetPending' in offEmpty).toBe(false);

    const offAbsent = toContextUsage({}, 1, {});
    expect('liveDisabled' in offAbsent).toBe(false);
    expect('resetPending' in offAbsent).toBe(false);
  });

  it('Custom agents 统计修正：原生无关闭保持 239 / 22746 / percent 15；委派模式扣减并移除分类；会话名单与展示名单分离', () => {
    const nativeClean = toContextUsage(raw, 123, {
      nativeAgents: true,
      disabledAgents: { native: [], delegate: ['impeccable-documenter'] },
      sessionDisabledAgents: [],
    });
    expect(nativeClean.usedTokens).toBe(22746);
    expect(nativeClean.percent).toBe(15);
    expect(nativeClean.categories.find((c) => c.name === 'Custom agents')?.tokens).toBe(239);

    const delegated = toContextUsage(raw, 123, {
      nativeAgents: false,
      disabledAgents: { native: [], delegate: [] },
      sessionDisabledAgents: [],
    });
    expect(delegated.usedTokens).toBe(22746 - 239);
    expect(delegated.percent).toBeCloseTo(((22746 - 239) / 150000) * 100, 5);
    expect(delegated.untilAutocompact).toBe(117000 - (22746 - 239));
    expect(delegated.categories.find((c) => c.name === 'Custom agents')).toBeUndefined();
    expect(delegated.categories.find((c) => c.name === 'Free space')).toEqual({
      name: 'Free space',
      tokens: 94254 + 239,
      percent: expect.closeTo(((94254 + 239) / 150000) * 100, 5),
      color: 'promptBorder',
    });
    expect(delegated.agents.length).toBe(4);

    // 会话快照关闭了 impeccable-asset-producer (50)，而全局展示名单关闭的是 impeccable-documenter (64)
    const stale = toContextUsage(raw, 123, {
      nativeAgents: true,
      disabledAgents: { native: ['impeccable-documenter'], delegate: [] },
      sessionDisabledAgents: ['impeccable-asset-producer'],
    });
    expect(stale.usedTokens).toBe(22746 - 50);
    expect(stale.categories.find((c) => c.name === 'Custom agents')?.tokens).toBe(189);
    expect(stale.disabledAgents).toEqual({ native: ['impeccable-documenter'], delegate: [] });
  });
});

describe('correctAgentTokens', () => {
  const raw = realResponse();
  const base = toContextUsage(raw, 123);

  it('delta 为 0 时返回原对象引用，保留 CLI 的整数 percent', () => {
    const out = correctAgentTokens(base, { delegate: false, disabledAgents: [] });
    expect(out).toBe(base);
    expect(out.percent).toBe(15);
  });

  it('委派模式：目标为 0 并移除 Custom agents 行，幂等且保留 agents', () => {
    const out = correctAgentTokens(base, { delegate: true, disabledAgents: [] });
    expect(out).not.toBe(base);
    expect(out.usedTokens).toBe(22507);
    expect(out.percent).toBeCloseTo((22507 / 150000) * 100, 5);
    expect(out.untilAutocompact).toBe(117000 - 22507);
    expect(out.categories.find((c) => c.name === 'Custom agents')).toBeUndefined();
    const free = out.categories.find((c) => c.name === 'Free space')!;
    expect(free.tokens).toBe(94254 + 239);
    expect(free.percent).toBeCloseTo(((94254 + 239) / 150000) * 100, 5);
    expect(out.agents).toEqual(base.agents);
    // 幂等
    expect(correctAgentTokens(out, { delegate: true, disabledAgents: [] })).toBe(out);
    // 切回原生模式时还原 Custom agents
    const restored = correctAgentTokens(out, { delegate: false, disabledAgents: [] });
    expect(restored.usedTokens).toBe(22746);
    expect(restored.categories.find((c) => c.name === 'Custom agents')?.tokens).toBe(239);
    expect(restored.categories.find((c) => c.name === 'Free space')?.tokens).toBe(94254);
  });

  it('原生模式关闭部分代理：同步更新分类、总量、percent、untilAutocompact，且幂等', () => {
    const disabled = ['impeccable-asset-producer', 'impeccable-finish-reviewer']; // 50 + 71 = 121
    const out = correctAgentTokens(base, { delegate: false, disabledAgents: disabled });
    expect(out.usedTokens).toBe(22746 - 121);
    expect(out.percent).toBeCloseTo(((22746 - 121) / 150000) * 100, 5);
    expect(out.untilAutocompact).toBe(117000 - (22746 - 121));
    const custom = out.categories.find((c) => c.name === 'Custom agents')!;
    expect(custom.tokens).toBe(118);
    expect(custom.percent).toBeCloseTo((118 / 150000) * 100, 5);
    expect(out.categories.find((c) => c.name === 'Free space')?.tokens).toBe(94254 + 121);
    expect(out.agents).toEqual(base.agents);
    // 幂等
    expect(correctAgentTokens(out, { delegate: false, disabledAgents: disabled })).toBe(out);
  });

  it('边界：分类合计大于 agents 之和时仍按已启用代理之和取目标；无 autoCompactThreshold 时按 untilAutocompact + delta 推算', () => {
    const custom = {
      ...base,
      autoCompactThreshold: undefined,
      untilAutocompact: 50000,
      categories: base.categories.map((c) => (c.name === 'Custom agents' ? { ...c, tokens: 300 } : c)),
    };
    const out = correctAgentTokens(custom, { delegate: false, disabledAgents: ['impeccable-asset-producer'] });
    // agents 之和 239，关闭 50 → 目标 189，delta = 300 - 189 = 111
    expect(out.categories.find((c) => c.name === 'Custom agents')?.tokens).toBe(189);
    expect(out.usedTokens).toBe(22746 - 111);
    expect(out.untilAutocompact).toBe(50111);
    expect(correctAgentTokens(out, { delegate: false, disabledAgents: ['impeccable-asset-producer'] })).toBe(out);

    // 自动压缩关闭时保持 null
    const noCompact = { ...base, autoCompactThreshold: undefined, untilAutocompact: null };
    expect(correctAgentTokens(noCompact, { delegate: true, disabledAgents: [] }).untilAutocompact).toBeNull();
  });
});
