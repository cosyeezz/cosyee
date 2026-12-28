import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { agentSystemPrompt, BUILTIN_AGENTS, resolveAgent } from './agents.js';
import { DelegateJobs } from './jobsFixture.js';
import { formatProgressText } from './format.js';
import { DELEGATE_SEND_TOOL, DELEGATE_TOOLS, delegateTool, REQUEST_COMPACTION_TOOL } from './mcp.js';
import type { RunnerInit } from '../claude/runnerTypes.js';
import type { ResourceRequest } from '../engine/contract.js';
import { appResources, startInputs } from '../engine/host/appResources.js';
import { createAppTools, type AppToolContext } from '../engine/host/appTools.js';
import { toolCategory } from '../engine/resources/tools.js';
import { RECORD_NOTE_TOOL } from '../notes/index.js';
import { mainPromptPreview } from '../systemPrompt/preview.js';
import {
  agentPromptText,
  evolveConfig,
  FACTORY_CONFIG,
  FACTORY_TEXTS,
  guidanceTemplate,
  type OverrideIssueInfo,
  progressTemplate,
  execIssueText,
  renderGuidance,
  searchStreakReminder,
  setOverrideIssueReporter,
  systemNotesText,
  toolOverrides,
} from './texts.js';
import { testResourceRequest } from '../engine/testing/specFixture.js';

const assets = vi.hoisted(() => ({ dir: null as string | null }));
vi.mock('../skillAssets.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../skillAssets.js')>()),
  assetDir: () => assets.dir,
}));

const FACTORY_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'assets');
const readFactory = (rel: string): string => fs.readFileSync(path.join(FACTORY_DIR, rel), 'utf8').replace(/\r\n/g, '\n');

let tmp: string;
let issues: OverrideIssueInfo[];
let clock = Date.now() / 1000;

/** 写进临时资源目录，并给一个确定不同的 mtime */
function write(rel: string, content: string): void {
  const file = path.join(tmp, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  clock += 10;
  fs.utimesSync(file, clock, clock);
}

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'test-delegate-texts-'));
  fs.cpSync(FACTORY_DIR, tmp, { recursive: true });
  assets.dir = tmp;
  issues = [];
  setOverrideIssueReporter((i) => issues.push(i));
});

afterEach(() => {
  setOverrideIssueReporter(null);
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('出厂文件与内置常量', () => {
  it('文本文件逐字一致', () => {
    for (const [rel, text] of Object.entries(FACTORY_TEXTS)) expect(readFactory(rel), rel).toBe(`${text}\n`);
  });

  it('数值配置一致，tools.json 是空覆盖，且没有多出的文件', () => {
    expect(JSON.parse(readFactory('config.json'))).toEqual(FACTORY_CONFIG);
    expect(JSON.parse(readFactory('tools.json'))).toEqual({});
    const files = (fs.readdirSync(FACTORY_DIR, { recursive: true }) as string[])
      .filter((f) => fs.statSync(path.join(FACTORY_DIR, f)).isFile())
      .map((f) => f.replaceAll('\\', '/'))
      .sort();
    expect(files).toEqual([...Object.keys(FACTORY_TEXTS), 'config.json', 'tools.json'].sort());
  });

  it('出厂内容全部通过加载校验，模型可见文本不含品牌名', () => {
    for (const a of BUILTIN_AGENTS) expect(`${a.prompt}\n`).toBe(readFactory(`prompts/agents/${a.name}.md`));
    systemNotesText();
    guidanceTemplate();
    progressTemplate();
    toolOverrides();
    expect(evolveConfig()).toEqual(FACTORY_CONFIG);
    expect(issues).toEqual([]);
    for (const text of Object.values(FACTORY_TEXTS)) expect(text.replace(/mcp__cosyee__/g, '')).not.toMatch(/cosyee/i);
  });
});

const CLI = '/data/bin/cosyee-evolve';

describe('委派指引', () => {
  const names = ['research', 'verify', 'implement'];
  const subsets = Array.from({ length: 8 }, (_, m) => new Set(names.filter((_, i) => m & (1 << i))));

  it('八种启用组合都按定稿多行渲染，不含问题上报句；工作区 CRLF 也一样', () => {
    const tpl = FACTORY_TEXTS['prompts/guidance.md']!;
    expect(tpl).not.toContain('report-issue');
    expect(tpl).not.toContain('REPORT_ISSUE');
    for (const s of subsets) {
      const expected = renderGuidance(tpl, s);
      const agents = BUILTIN_AGENTS.filter((agent) => s.has(agent.name));
      const desc = delegateTool(agents).inputSchema.properties.agent.description;
      for (const name of names) expect(desc.includes('- ' + name + ':')).toBe(s.has(name));
      for (const name of names) expect(expected.includes(name)).toBe(s.has(name));
      expect(expected.includes('若调研和实现都委派，派 implement 前附上 research 的定位证据')).toBe(s.has('research') && s.has('implement'));
      for (const term of [
        '一个或多个环节', '用户明确指定的分工优先', '指定由主代理亲自做的部分不得转派',
        '用户发来的图片必须由主代理亲自解读，不得交给子代理识别',
        '简单定位、局部修改、常规验证可以直接做', '深度调研必须委派', '用户明确要求深入调研',
        '系统追踪跨模块调用链', '交叉核实多条线索', '先交给已启用的调研角色', '带上已有线索转交',
        '说明深度调研受阻，继续可独立完成的其他工作', '独立并行，或需要独立复核时，优先委派',
        '调研、实现、验证可以分别安排', '已有证据', '功能和性能验收标准', '关键 diff', 'delegate_send',
      ]) {
        expect(expected).toContain(term);
      }
      expect(expected).not.toMatch(/所有代码探索|只负责思考|三轮|{{/);
      expect(renderGuidance(tpl.replaceAll('\n', '\r\n'), s)).toBe(expected);
      expect(expected).not.toContain(' report --');
    }
    expect(issues).toEqual([]);
  });

  it('停用错误说明阻塞，不建议主代理自己执行', () => {
    const result = resolveAgent({ configDir: tmp, cwd: tmp, disabled: ['research'] }, 'RESEARCH');
    expect(result).toMatchObject({ error: expect.stringContaining('Report the blocker') });
  });

  it('旧版覆盖文件里的 report-issue 分节与 {{REPORT_ISSUE}} 占位符被忽略，不让覆盖失效', () => {
    const old = readFactory('prompts/guidance.md')
      .replace('不重做；不合格用 delegate_send 在原会话纠正。', '不全部重做；不合格用 delegate_send 在原会话纠正。\n{{REPORT_ISSUE}}')
      .replace(/(<!-- section: research -->)/, '<!-- section: report-issue -->\nRecord it with {{EVOLVE_CLI}} report.\n$1');
    write('prompts/guidance.md', old);
    const rendered = renderGuidance(guidanceTemplate(), new Set(names));
    expect(issues).toEqual([]);
    expect(rendered).toContain('不全部重做');
    expect(rendered).not.toContain('report');
    expect(rendered).not.toContain('{{');
  });

  it('execIssueText：子代理与主会话各一版，主会话首行【问题上报】、子代理首行 ## 问题上报，带包装脚本路径（含空格时加引号）', () => {
    const sub = execIssueText('sub', CLI);
    expect(sub.startsWith('## 问题上报\n')).toBe(true);
    expect(sub).toContain(`${CLI} report --point exec_issue --target <对象> --what "<现象>" --evidence "<命令与输出，或规则原文与出处>"`);
    expect(sub).toContain('对象填 skill:cosyee:<名>、tool:<工具名> 或 agent:<你的代理类型>；填错会返回可选列表。');
    expect(sub).not.toContain('delegate:guidance');
    const main = execIssueText('main', 'node "/a b/cosyee-evolve.mjs"');
    expect(main.startsWith('【问题上报】\n')).toBe(true);
    expect(main).toContain('node "/a b/cosyee-evolve.mjs" report --point exec_issue');
    expect(main).toContain('delegate:guidance，或 agent:<代理类型>（委派结果核验不通过时用它）');
  });

  it('agentSystemPrompt：开关开启（传脚本路径）时末尾追加问题上报段，否则不追加；通用说明不再含「问题反馈」', () => {
    const research = BUILTIN_AGENTS.find((a) => a.name === 'research')!;
    const off = agentSystemPrompt(research);
    expect(off).not.toContain('问题反馈');
    expect(off).not.toContain('问题上报');
    const on = agentSystemPrompt(research, CLI);
    expect(on).toBe(`${off}\n\n${execIssueText('sub', CLI)}`);
    expect(agentSystemPrompt(research, null)).toBe(off);
    expect(FACTORY_TEXTS['prompts/system-notes.md']).not.toContain('问题反馈');
  });

  it('旧版 guidance.md（含 research-first 等旧分节）回退出厂默认且上报', () => {
    const legacy = [
      '<!-- section: main -->',
      'Delegation: use mcp__cosyee__delegate. {{ROUTING}}',
      '<!-- section: research-first -->',
      'Investigation goes to agent research',
      '<!-- section: research-next -->',
      'investigation to research',
    ].join('\n');
    write('prompts/guidance.md', `${legacy}\n`);
    expect(guidanceTemplate()).toBe(FACTORY_TEXTS['prompts/guidance.md']);
    expect(issues.map((i) => i.target)).toEqual(['delegate:guidance']);
    expect(renderGuidance(legacy, new Set(names))).toBe(renderGuidance(guidanceTemplate(), new Set(names)));
  });

  it('允许小改自做的定制保留，角色名不区分大小写', () => {
    const rel = 'prompts/guidance.md';
    const good = FACTORY_TEXTS[rel]!.replace('可以直接做', '可由主代理自行完成').replace('verify 独立', 'Verify 独立');
    write(rel, good);
    expect(guidanceTemplate()).toBe(good);
    expect(renderGuidance(good, new Set(['verify']))).toContain('Verify 独立');
    expect(issues).toEqual([]);
  });

  it('角色职责和交接各以一个句号结尾，角色全关时不留下空标签', () => {
    const tpl = FACTORY_TEXTS['prompts/guidance.md']!;
    const punctuated = tpl.replace('关联和未知项', '关联和未知项；').replace('列明未测项', '列明未测项。');
    const full = renderGuidance(punctuated, new Set(names));
    expect(full).toContain('未知项。verify');
    expect(full).toContain('未测项。implement');
    expect(full).toContain('自测。若调研和实现都委派');
    expect(full).toContain('验收标准。委派时');
    expect(renderGuidance(tpl, new Set())).toContain('分工：委派时');
  });

  it.each(['深入调研须先交给已启用的调研角色', '深度调研务必先委派'])('接受等价必派句 %s', (rule) => {
    const rel = 'prompts/guidance.md';
    const good = FACTORY_TEXTS[rel]!.replace('深度调研必须委派', rule);
    write(rel, good);
    expect(renderGuidance(guidanceTemplate(), new Set())).toContain(rule);
    expect(issues).toEqual([]);
  });

  it.each([
    '主代理可直接修改相关代码。', '主代理可以直接编辑文件并执行检查。', '主代理要求子代理修改相关代码。',
    '深度调研由主代理负责委派。', '深度调研不得由主代理自行完成。', '简单定位可直接做。',
    '普通调研可由主代理完成。', '深度调研完成后主代理核对证据。', '深入调研后主代理可自行核对证据。', '深度调研必须委派，常规工作可直接做。',
  ])(
    '保留合法分工 %s', (rule) => {
      const rel = 'prompts/guidance.md';
      const good = FACTORY_TEXTS[rel]!.replace('【委派】', `【委派】\n${rule}`);
      write(rel, good);
      expect(guidanceTemplate()).toBe(good);
      expect(issues).toEqual([]);
    },
  );

  it.each([
    '深度调研可由主代理自行完成。', '深度调研不必委派。', '立即派 Verify。', '派 RESEARCH。', '派 Implement。',
    '深度调研可由主代理完成。', '深入调研可由主代理自行完成。', '深度调研可直接做。',
    '深度调研由主代理负责即可。', '深度调研无需主代理委派。',
  ])(
    '拒绝绕过分工的指引 %s', (rule) => {
      const rel = 'prompts/guidance.md';
      const bad = FACTORY_TEXTS[rel]!.replace('【委派】', `【委派】\n${rule}`);
      write(rel, bad);
      expect(guidanceTemplate()).toBe(FACTORY_TEXTS[rel]);
      expect(renderGuidance(bad, new Set())).not.toContain(rule);
      expect(fs.readFileSync(path.join(tmp, rel), 'utf8')).toBe(bad);
      expect(issues.map((i) => i.target)).toEqual(['delegate:guidance']);
    },
  );

  it('工具允许只派一步，深度调研不可自行替代，实施缺证不强制续派', () => {
    const tool = delegateTool(BUILTIN_AGENTS);
    expect(tool.description).toContain('delegate just one step');
    expect(tool.description).toContain('Deep research must be delegated');
    expect(tool.description).toContain('report that part as blocked');
    expect(tool.description).not.toContain('Use separate agents');
    expect(tool.inputSchema.properties.agent.description).toContain('Read-only deep research');
    expect(agentPromptText('implement')).toContain('请主代理补证');
  });

  it('同角色同任务续用，换角色新开会话', () => {
    const tool = delegateTool(BUILTIN_AGENTS);
    for (const desc of [tool.description, tool.inputSchema.properties.conversation_id.description, DELEGATE_SEND_TOOL.description]) {
      expect(desc).toContain('same role and task');
      expect(desc).toContain('new role or unrelated task');
    }
  });

  it('弱化深度调研、缺职责和缺失指引均回退，用户文件保持原样', () => {
    const rel = 'prompts/guidance.md';
    const factory = readFactory(rel);
    for (const bad of [
      factory.replace('深度调研必须委派', '深度调研可自行完成'),
      factory.replace('深度调研必须委派。', '').replace('research 只读', '深度调研必须委派。research 只读'),
      factory.replace('独立审查', '检查'),
      factory.replace('按方案执行', '先派 verify 再按方案执行'),
    ]) {
      write(rel, bad);
      expect(guidanceTemplate()).toBe(FACTORY_TEXTS[rel]);
      expect(fs.readFileSync(path.join(tmp, rel), 'utf8')).toBe(bad);
    }
    fs.rmSync(path.join(tmp, rel));
    expect(guidanceTemplate()).toBe(FACTORY_TEXTS[rel]);
    expect(issues).toHaveLength(5);
  });

  it('连续搜索只提醒按深度判断，不按次数强制转派', () => {
    const reminder = searchStreakReminder(3, 5);
    expect(reminder).toMatch(/3 轮、5 次.*简单定位仍可直接做.*若已进入深度调研，必须.*委派.*该部分受阻/);
    expect(reminder).not.toMatch(/停止自行探索|还没派子代理/);
  });

  it('新版出厂文件里新增、本版本还不认识的分节整节忽略，覆盖仍生效且不上报', () => {
    const newer = readFactory('prompts/guidance.md')
      .replace('不重做', '不全部重做')
      .replace('<!-- section: research -->', '<!-- section: future-rule -->\nRule from a newer version.\n<!-- section: research -->');
    write('prompts/guidance.md', newer);
    expect(guidanceTemplate()).toBe(newer.replace(/\n+$/, ''));
    expect(issues).toEqual([]);
    const rendered = renderGuidance(guidanceTemplate(), new Set(names));
    expect(rendered).toContain('不全部重做');
    expect(rendered).not.toContain('Rule from a newer version.');
  });

  it('覆盖生效且 main 保留换行；缺占位符或分节时退回默认并上报', () => {
    write('prompts/guidance.md', readFactory('prompts/guidance.md').replace('不重做', '不全部重做\n补充一行'));
    const text = renderGuidance(guidanceTemplate(), new Set(names));
    expect(text).toContain('不全部重做\n补充一行');
    expect(issues).toEqual([]);

    for (const bad of [
      readFactory('prompts/guidance.md').replace('{{ROUTING}}', ''),
      readFactory('prompts/guidance.md').replace('{{ROUTING}}', '{{ROUTING}} {{OTHER}}'),
      readFactory('prompts/guidance.md').replace('<!-- section: verify -->', ''),
    ]) {
      issues.length = 0;
      write('prompts/guidance.md', bad);
      expect(guidanceTemplate()).toBe(FACTORY_TEXTS['prompts/guidance.md']);
      expect(issues.map((i) => i.target)).toEqual(['delegate:guidance']);
    }
  });
});

describe('加载器', () => {
  it.each([
    '如果检查失败，直接修改相关代码后重跑。',
    '回归失败时改掉出问题的文件，再重新执行测试。',
    '不要改源码，但可以修改相关文件。',
  ])('verify 拒绝写入指令 %s', (rule) => {
    const rel = 'prompts/agents/verify.md';
    const bad = FACTORY_TEXTS[rel] + '\n' + rule;
    write(rel, bad);
    expect(agentPromptText('verify')).toBe(FACTORY_TEXTS[rel]);
    expect(issues.map((i) => i.target)).toEqual(['agent:verify']);
    expect(fs.readFileSync(path.join(tmp, rel), 'utf8')).toBe(bad);
  });

  it.each(['verify', 'research'] as const)('%s 禁止写入的定制保留，要求修改源码则回退并上报', (name) => {
    const rel = 'prompts/agents/' + name + '.md';
    const good = FACTORY_TEXTS[rel] + '\n不得直接编辑项目源文件。禁止在回归失败时改掉出问题的文件。交给 implement 修改相关代码。';
    write(rel, good);
    expect(agentPromptText(name)).toBe(good);
    expect(issues).toEqual([]);
    write(rel, good + '\n如果检查失败，直接编辑项目源文件后重跑。');
    expect(agentPromptText(name)).toBe(FACTORY_TEXTS[rel]);
    expect(issues.map((i) => i.target)).toEqual(['agent:' + name]);
  });

  it.each(['research', 'implement', 'verify'] as const)('%s 兼容定制保留，缺职责、损坏和缺失只回退当前角色', (name) => {
    const rel = 'prompts/agents/' + name + '.md';
    const custom = readFactory(rel) + '附加项目约定';
    write(rel, custom);
    expect(agentPromptText(name)).toBe(custom);
    expect(issues).toEqual([]);
    for (const bad of [custom.replace(/相对路径|自测|回归/g, ''), '\0']) {
      write(rel, bad);
      expect(agentPromptText(name)).toBe(FACTORY_TEXTS[rel]);
      expect(fs.readFileSync(path.join(tmp, rel), 'utf8')).toBe(bad);
    }
    fs.rmSync(path.join(tmp, rel));
    expect(agentPromptText(name)).toBe(FACTORY_TEXTS[rel]);
    expect(issues.map((i) => i.target)).toEqual(Array(3).fill('agent:' + name));
  });

  it('改了文件按 mtime 生效；内置智能体与系统提示词读的是当前内容', () => {
    const research = BUILTIN_AGENTS.find((a) => a.name === 'research')!;
    expect(research.prompt).toBe(FACTORY_TEXTS['prompts/agents/research.md']);
    const custom = research.prompt + '\nnew body\nsecond';
    write('prompts/agents/research.md', custom.replaceAll('\n', '\r\n'));
    write('prompts/system-notes.md', 'new notes\n');
    expect(research.prompt).toBe(custom);
    expect(agentSystemPrompt(research)).toBe(custom + '\n\nnew notes');
    expect(issues).toEqual([]);
  });

  it('读不到或内容不合法时退回默认，同一文件同一 mtime 只上报一次', () => {
    fs.rmSync(path.join(tmp, 'prompts/agents/research.md'));
    expect(agentPromptText('research')).toBe(FACTORY_TEXTS['prompts/agents/research.md']);
    expect(agentPromptText('research')).toBe(FACTORY_TEXTS['prompts/agents/research.md']);
    expect(issues.map((i) => i.target)).toEqual(['agent:research']);

    issues.length = 0;
    write('prompts/agents/verify.md', '   \n');
    agentPromptText('verify');
    agentPromptText('verify');
    expect(issues).toHaveLength(1);
    write('prompts/agents/verify.md', 'You are Cosyee.\n');
    expect(agentPromptText('verify')).toBe(FACTORY_TEXTS['prompts/agents/verify.md']);
    expect(issues).toHaveLength(2);
  });

  it('回调晚注册时下次读取补报；回调抛错不影响读取', () => {
    setOverrideIssueReporter(null);
    write('prompts/system-notes.md', '\n');
    expect(systemNotesText()).toBe(FACTORY_TEXTS['prompts/system-notes.md']);
    setOverrideIssueReporter((i) => {
      issues.push(i);
      throw new Error('boom');
    });
    expect(systemNotesText()).toBe(FACTORY_TEXTS['prompts/system-notes.md']);
    expect(issues).toHaveLength(1);
  });

  it('找不到资源目录时全部用内置默认', () => {
    assets.dir = null;
    expect(guidanceTemplate()).toBe(FACTORY_TEXTS['prompts/guidance.md']);
    expect(evolveConfig()).toEqual(FACTORY_CONFIG);
    expect(toolOverrides()).toEqual({});
    expect(issues).toEqual([]);
  });
});

describe('config.json', () => {
  it('越界、类型不对、未知项只让该项退回默认', () => {
    write(
      'config.json',
      JSON.stringify({
        delegate: { warnAfterMs: 120_000, warnTokens: 1, maxJobMs: '9' },
        monitor: { slowCallMs: 60_000, severeCallMs: 90_000, repeatCount: 2.5, longContextTokens: 100, longJobMs: 120_000 },
        issues: { threshold: 51, archiveDays: 14, extra: 1 },
      }),
    );
    expect(evolveConfig()).toEqual({
      delegate: { warnAfterMs: 120_000, warnTokens: 300_000, maxJobMs: 7_200_000 },
      monitor: {
        slowCallMs: 60_000,
        severeCallMs: 90_000,
        shellSlowMs: 90_000,
        shellSevereMs: 300_000,
        repeatCount: 3,
        longContextTokens: 300_000,
        longJobMs: 120_000,
        silentJobMs: 300_000,
      },
      issues: { threshold: 5, archiveDays: 14, windowDays: 14, verifyDays: 7 },
    });
    expect(issues.map((i) => i.target)).toEqual(['config:delegate']);
  });

  it('severeCallMs 不能小于 slowCallMs', () => {
    write('config.json', JSON.stringify({ monitor: { slowCallMs: 900_000, severeCallMs: 60_000 } }));
    expect(evolveConfig().monitor).toMatchObject({ slowCallMs: 900_000, severeCallMs: 900_000 });
    expect(issues).toHaveLength(1);
  });

  it('JSON 坏了整份用默认；返回值改了不污染缓存', () => {
    write('config.json', '{');
    expect(evolveConfig()).toEqual(FACTORY_CONFIG);
    expect(issues).toHaveLength(1);
    evolveConfig().delegate.maxJobMs = 1;
    expect(evolveConfig().delegate.maxJobMs).toBe(7_200_000);
  });

  it('DelegateJobs 没显式传入的阈值取自配置', () => {
    write(
      'config.json',
      JSON.stringify({
        delegate: { warnAfterMs: 120_000, warnTokens: 60_000, maxJobMs: 900_000 },
        monitor: { longContextTokens: 180_000, longJobMs: 300_000 },
      }),
    );
    expect(new DelegateJobs()).toMatchObject({
      warnAfterMs: 120_000,
      warnTokens: 60_000,
      execution: { o: { maxJobMs: 900_000 } },
      longContextTokens: 180_000,
      longJobMs: 300_000,
    });
    expect(new DelegateJobs({ warnTokens: 10, maxJobMs: 300, longContextTokens: 80_000 })).toMatchObject({
      warnAfterMs: 120_000,
      warnTokens: 10,
      execution: { o: { maxJobMs: 300 } },
      longContextTokens: 80_000,
      longJobMs: 300_000,
    });
  });
});

describe('进度提醒', () => {
  const n = { conversationId: 'dlg_1', toolUseId: 'toolu_1', description: 'a\n b', kind: 'time' as const, elapsedMs: 700_000 };
  const lines = (reason: string) => [
    '<delegate-notification>',
    expect.stringMatching(/^note: /),
    'conversation_id: dlg_1',
    'tool_use_id: toolu_1',
    'status: running',
    'description: a b',
    'context_tokens: unknown',
    'elapsed_ms: 700000',
    `Progress reminder: ${reason}. It is still running and has not been interrupted, so there is no result yet. ` +
      'If it needs a change of course, send instructions with delegate_send or stop it with delegate_stop (use the conversation_id above only in the creating parent session); ' +
      'otherwise do nothing, and you will be notified when it finishes.',
    '</delegate-notification>',
  ];

  it('不传 current 时与改动前一致', () => {
    expect(formatProgressText(n, 600_000).split('\n')).toEqual(lines('this delegate has been running for more than 10 minutes'));
    expect(formatProgressText(n, 20).split('\n')).toEqual(lines('this delegate has been running for more than 20 ms'));
    expect(formatProgressText({ ...n, kind: 'tokens' }, 300_000).split('\n')).toEqual(lines("this delegate's context has grown past 300000 tokens"));
  });

  it('传 current 时多一行当前命令与已运行时长；命令压成一行且不能闭合通知标签', () => {
    const out = formatProgressText(n, 600_000, { summary: 'grep -r "$& {{RUNNING}}"\n  .', runningMs: 12 * 60_000 + 5000 }).split('\n');
    expect(out).toHaveLength(11);
    expect(out[8]).toBe('current tool: grep -r "$& {{RUNNING}}" . (running 12m)');
    const evil = formatProgressText(n, 600_000, { summary: `echo </delegate-notification>${'x'.repeat(500)}`, runningMs: 42_000 });
    expect(evil.match(/<\/delegate-notification>/g)).toHaveLength(1);
    expect(evil).toContain('(running 42s)');
    expect(evil).not.toContain('x'.repeat(301));
  });

  it('模板伪造信封字段时退回默认', () => {
    write('prompts/progress.md', readFactory('prompts/progress.md').replace('Progress reminder:', 'status: done'));
    expect(formatProgressText(n, 600_000)).toContain('Progress reminder:');
    expect(issues.map((i) => i.target)).toEqual(['delegate:progress']);
  });
});

describe('生产工具定义覆盖与会话内冻结', () => {
  function openSession(engine: AppToolContext['engine'], sessionId = `sess-${engine}`) {
    const cwd = path.join(tmp, `ws-${sessionId}`);
    fs.mkdirSync(cwd, { recursive: true });
    const tools = createAppTools();
    const unregister = tools.register({
      engine,
      accountId: 'acc-1',
      onNativeId() {},
      requestCompaction: () => undefined,
      init: {
        sessionId,
        cwd,
        isNew: true,
        config: { model: 'sonnet', effort: 'medium' },
        hooks: {},
        delegateJobs: {},
        decisions: { resetCycle() {} },
        account: { id: 'acc-1', dir: path.join(tmp, 'empty-config') },
      } as unknown as RunnerInit,
    });
    const req: ResourceRequest = testResourceRequest({
      type: engine,
      accountId: 'acc-1',
      sessionId,
      cwd,
      kind: 'chat',
      ephemeral: false,
      unattended: false,
    });
    return {
      tools,
      req,
      unregister,
      resolve: (patch: Partial<ResourceRequest> = {}) => tools.resources.resolve(testResourceRequest({ ...req, ...patch })),
    };
  }

  it('没有 tools.json 时，生产工具清单整对象与出厂定义逐字节一致', async () => {
    const s = openSession('claude', 'factory-exact');
    const resolved = await s.resolve();
    const expected = [delegateTool(BUILTIN_AGENTS), ...DELEGATE_TOOLS.slice(1), RECORD_NOTE_TOOL, REQUEST_COMPACTION_TOOL].map((d) => ({
      name: d.name,
      description: d.description,
      inputSchema: d.inputSchema,
      category: toolCategory(d.name),
    }));
    expect(resolved.resources.cosyeeTools).toEqual(expected);
    expect(
      JSON.stringify(resolved.resources.cosyeeTools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema }))),
    ).toBe(
      JSON.stringify(expected.map(({ name, description, inputSchema }) => ({ name, description, inputSchema }))),
    );
    expect(issues).toEqual([]);
  });

  it.each(['claude', 'codex', 'kirocli'] as const)(
    '%s：tools.json 覆盖进入实际工具清单，delegate 占位符被替换且与预览一致',
    async (engine) => {
      write(
        'tools.json',
        JSON.stringify({
          delegate: {
            description: 'Custom delegate summary.',
            properties: { agent: { description: 'Agent name, one of:\n{{AGENT_LIST}}' } },
          },
          delegate_send: { description: 'Send a follow-up.' },
          request_compaction: { description: 'Compact now.' },
        }),
      );
      const s = openSession(engine, `override-${engine}`);
      const resolved = await s.resolve();
      const byName = new Map(resolved.resources.cosyeeTools.map((t) => [t.name, t]));

      const dlg = byName.get('delegate')!;
      expect(dlg.description).toBe('Custom delegate summary.');
      const agentDesc = (dlg.inputSchema as { properties: { agent: { description: string } } }).properties.agent.description;
      expect(agentDesc.startsWith('Agent name, one of:\n- research: ')).toBe(true);
      expect(agentDesc).not.toContain('{{');
      expect(byName.get('delegate_send')!.description).toBe('Send a follow-up.');
      expect(byName.get('request_compaction')!.description).toBe('Compact now.');

      // 预览与生产实际一致
      const preview = mainPromptPreview({ appPromptParts: () => [] }, s.req.sessionId ?? null);
      const previewByName = new Map(preview.tools.map((t) => [t.name, t.description]));
      expect(previewByName.get('delegate')).toBe(dlg.description);
      expect(previewByName.get('delegate_send')).toBe(byName.get('delegate_send')!.description);
      expect(previewByName.get('request_compaction')).toBe(byName.get('request_compaction')!.description);
      expect(issues).toEqual([]);
      // 出厂常量未被就地修改
      expect(REQUEST_COMPACTION_TOOL.description).toContain('Compact this conversation');
    },
  );

  it('会话启动时冻结 tools.json，中途改文件不影响同一会话（含权限切换与目录查询），新会话才生效且单会话最多读一次', async () => {
    const readSpy = vi.spyOn(fs, 'readFileSync');
    const toolsJsonReads = () =>
      readSpy.mock.calls.filter(([file]) => path.basename(String(file)) === 'tools.json').length;

    const s1 = openSession('codex', 'freeze-1');
    const before = await s1.resolve();
    const beforeSend = before.resources.cosyeeTools.find((t) => t.name === 'delegate_send')!.description;
    expect(beforeSend).toBe(DELEGATE_SEND_TOOL.description);

    // 会话中途写入新的 tools.json
    write(
      'tools.json',
      JSON.stringify({
        delegate_send: { description: 'Updated mid-session.' },
        request_compaction: { description: 'Compact updated.' },
      }),
    );
    const readsAfterWrite = toolsJsonReads();

    // 同一会话内切权限、重复 resolve、查目录，都不重读 tools.json 且保持原说明
    const planRes = await s1.resolve({ permissionMode: 'plan' });
    const againRes = await s1.resolve();
    await s1.tools.resources.tools(s1.req, null);
    expect(planRes.resources.cosyeeTools.find((t) => t.name === 'delegate_send')!.description).toBe(beforeSend);
    expect(againRes.resources.cosyeeTools.find((t) => t.name === 'delegate_send')!.description).toBe(beforeSend);
    expect(toolsJsonReads()).toBe(readsAfterWrite);

    // 新登记会话在启动时读取一次新 tools.json
    s1.unregister();
    const s2 = openSession('codex', 'freeze-2');
    const after = await s2.resolve();
    expect(after.resources.cosyeeTools.find((t) => t.name === 'delegate_send')!.description).toBe('Updated mid-session.');
    expect(after.resources.cosyeeTools.find((t) => t.name === 'request_compaction')!.description).toBe('Compact updated.');
    expect(toolsJsonReads() - readsAfterWrite).toBe(1);
    readSpy.mockRestore();
  });

  it('不合法的覆盖回落到出厂整对象并按工具上报一次，不影响启动', async () => {
    write(
      'tools.json',
      JSON.stringify({
        delegate: { properties: { agent: { description: 'dropped the list' } } },
        delegate_stop: { description: 'Stop.', required: [] },
        nope: {},
      }),
    );
    const s1 = openSession('claude', 'invalid-1');
    const resolved = await s1.resolve();
    const s2 = openSession('claude', 'invalid-2');
    await s2.resolve();

    const expected = [delegateTool(BUILTIN_AGENTS), ...DELEGATE_TOOLS.slice(1), RECORD_NOTE_TOOL, REQUEST_COMPACTION_TOOL].map((d) => ({
      name: d.name,
      description: d.description,
      inputSchema: d.inputSchema,
      category: toolCategory(d.name),
    }));
    expect(resolved.resources.cosyeeTools).toEqual(expected);
    expect(
      JSON.stringify(resolved.resources.cosyeeTools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema }))),
    ).toBe(
      JSON.stringify(expected.map(({ name, description, inputSchema }) => ({ name, description, inputSchema }))),
    );
    expect(issues.map((i) => i.target).sort()).toEqual(['tool:delegate', 'tool:delegate_stop']);
  });

  it('已冻结的非法 tools.json 在磁盘文件更新后，旧会话再次解析不会用新 mtime 重复上报', async () => {
    write(
      'tools.json',
      JSON.stringify({
        delegate_stop: { description: 'Stop.', required: [] },
      }),
    );
    const s1 = openSession('codex', 'frozen-invalid-1');
    await s1.resolve();
    expect(issues.map((i) => i.target)).toEqual(['tool:delegate_stop']);

    // 磁盘改为合法内容，新会话读取刷新模块级 source 后，旧会话再次 resolve 不应重复上报
    write('tools.json', JSON.stringify({ delegate_send: { description: 'Valid update.' } }));
    const s2 = openSession('codex', 'frozen-invalid-2');
    await s2.resolve();
    issues.length = 0;

    await s1.resolve({ permissionMode: 'plan' });
    await s1.resolve();
    expect(issues).toEqual([]);
  });

  it('tools.json 里出现 confirm_intent / record_decision 等不可改宿主工具时，给出明确不支持修改提示', () => {
    write(
      'tools.json',
      JSON.stringify({
        confirm_intent: { description: 'override intent' },
        record_decision: { description: 'override decision' },
        unknown_xyz: { description: 'unknown' },
      }),
    );
    expect(toolOverrides()).toEqual({});
    expect(issues).toHaveLength(1);
    expect(issues[0]!.note).toContain('这个工具的说明不支持修改: confirm_intent');
    expect(issues[0]!.note).toContain('这个工具的说明不支持修改: record_decision');
    expect(issues[0]!.note).toContain('未知工具: unknown_xyz');
    expect(issues[0]!.note).not.toContain('未知工具: confirm_intent');
    expect(issues[0]!.note).not.toContain('未知工具: record_decision');
  });

  it('guidance.md 修改后由 startInputs 感知变更，新会话生效而运行中旧会话不主动重载', () => {
    const cwd = path.join(tmp, 'ws-guidance');
    fs.mkdirSync(cwd, { recursive: true });
    const ctx: AppToolContext = {
      engine: 'claude',
      accountId: 'acc-1',
      onNativeId() {},
      init: {
        sessionId: 'sess-guidance',
        cwd,
        isNew: true,
        config: { model: 'sonnet', effort: 'medium' },
        hooks: {},
        delegateJobs: {},
        account: { id: 'acc-1', dir: path.join(tmp, 'empty-config') },
      } as unknown as RunnerInit,
    };
    const req: ResourceRequest = testResourceRequest({
      type: 'claude',
      accountId: 'acc-1',
      sessionId: 'sess-guidance',
      cwd,
      kind: 'chat',
      ephemeral: false,
      unattended: false,
    });
    const beforeInputs = startInputs(ctx);
    const beforePrompt = appResources(ctx, req).prompt();
    expect(beforePrompt).toContain('不重做；不合格用 delegate_send 在原会话纠正。');

    write(
      'prompts/guidance.md',
      readFactory('prompts/guidance.md').replace('不重做；不合格用 delegate_send 在原会话纠正。', '不全部重做；不合格用 delegate_send 在原会话纠正。'),
    );
    const afterInputs = startInputs(ctx);
    expect(afterInputs.prompt).not.toBe(beforeInputs.prompt);
    const afterPrompt = appResources(ctx, req).prompt();
    expect(afterPrompt).toContain('不全部重做；不合格用 delegate_send 在原会话纠正。');
    expect(beforePrompt).not.toContain('不全部重做');
  });
});
