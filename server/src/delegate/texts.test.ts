import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { delegatePrompt } from '../claude/runner.js';
import { agentSystemPrompt, BUILTIN_AGENTS } from './agents.js';
import { DelegateJobs, formatProgressText } from './jobs.js';
import { CosyeeMcp, DELEGATE_TOOLS, delegateTool, REQUEST_COMPACTION_TOOL } from './mcp.js';
import { delegateInstructions } from './prompts.js';
import {
  agentPromptText,
  evolveConfig,
  FACTORY_CONFIG,
  FACTORY_TEXTS,
  guidanceTemplate,
  type OverrideIssueInfo,
  progressTemplate,
  renderGuidance,
  roleText,
  setOverrideIssueReporter,
  systemNotesText,
  toolOverrides,
} from './texts.js';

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
    roleText();
    guidanceTemplate();
    progressTemplate();
    toolOverrides();
    expect(evolveConfig()).toEqual(FACTORY_CONFIG);
    expect(issues).toEqual([]);
    for (const text of Object.values(FACTORY_TEXTS)) expect(text.replace(/mcp__cosyee__/g, '')).not.toMatch(/cosyee/i);
  });
});

/** 外置之前 runner.ts 里 delegatePrompt() 的实现（原样保留作对照） */
function legacyDelegatePrompt(enabled: ReadonlySet<string>): string {
  const head =
    'Delegation: use mcp__cosyee__delegate proactively, without waiting for the user to ask, for research that takes more than a ' +
    'few lookups (including tracing a bug), for running tests, builds or other checks, and for implementation you can specify up front ' +
    '(including UI work); split such work into independent tasks first. Do yourself only one- or two-call lookups, edits of a few lines, ' +
    'and decisions that cannot be specified in advance.';
  const parts: string[] = [];
  if (enabled.has('research')) parts.push(parts.length === 0 ? 'Investigation goes to agent research' : 'investigation to research');
  if (enabled.has('verify')) parts.push(parts.length === 0 ? 'Running and checking go to agent verify' : 'running and checking to verify');
  if (enabled.has('implement')) parts.push(parts.length === 0 ? 'Changes go to agent implement' : 'changes to implement');
  let routing = '';
  if (parts.length > 0) {
    routing = parts.join(', ');
    if (enabled.has('research') && enabled.has('implement')) {
      routing += '; before dispatching implement, establish the facts with research and put its file:line findings into the implement task';
    }
    routing += '.';
  }
  return routing ? `${head} ${routing} You keep all final judgments.` : `${head} You keep all final judgments.`;
}

const ADDED_SENTENCE =
  "When a delegate's result fails verification, or a built-in skill's instructions do not match what actually happens, record it with mcp__cosyee__report_issue.";

describe('委派指引', () => {
  const names = ['research', 'verify', 'implement'];
  const subsets = Array.from({ length: 8 }, (_, m) => new Set(names.filter((_, i) => m & (1 << i))));

  it('八种启用组合都与改动前逐字一致，开启时附带记录问题那一句，关闭时不含该句', () => {
    for (const s of subsets) {
      const expected = `${legacyDelegatePrompt(s)} ${ADDED_SENTENCE}`;
      expect(delegatePrompt(s)).toBe(expected);
      expect(renderGuidance(FACTORY_TEXTS['prompts/guidance.md']!, s)).toBe(expected);
      expect(renderGuidance(FACTORY_TEXTS['prompts/guidance.md']!, s, { reportIssue: true })).toBe(expected);
      // 工作区里可能是 CRLF
      expect(renderGuidance(FACTORY_TEXTS['prompts/guidance.md']!.replaceAll('\n', '\r\n'), s)).toBe(expected);

      // 自我优化关闭时：不含 report_issue 提示句，与旧版逐字一致
      const withoutReport = legacyDelegatePrompt(s);
      expect(delegatePrompt(s, undefined, { reportIssue: false })).toBe(withoutReport);
      expect(renderGuidance(FACTORY_TEXTS['prompts/guidance.md']!, s, { reportIssue: false })).toBe(withoutReport);
      expect(withoutReport).not.toContain('report_issue');
    }
    expect(issues).toEqual([]);
  });

  it('ui-build 与 ui-review 启用组合：拼在 routing 句后，单行；核心全关且 ui-build 开时仍输出；仅开 ui-review 不输出', () => {
    const uiBuildText =
      'Visual UI changes (layout, styling, visual fixes such as overflow or alignment, motion, icons) go to agent ui-build, not implement; always include a 2-4 sentence target description per section describing the finished look (not just problems); for a restyle or redesign, first dispatch ui-build to build only two interactive direction drafts in a preview page (one restrained, one bolder with modern craft), show them to the user in the built-in browser, and after the user picks, dispatch implementation specifying to port from the chosen draft without redesigning; dispatch at most one ui-build at a time for the same panel or file set, keep baseline screenshots, final regression checks and state inspection with verify (code lookup with research), and keep non-visual UI logic with implement.';
    const uiReviewText =
      'When ui-build returns, inspect its overview or comparison images, then launch ui-review in a new conversation with only the target description, overview sheet path and checklist path; forward only broken issues and gaps you agree with back to ui-build via delegate_send (or start a fresh ui-build conversation with only the change list, files and current overview sheet when context is large); cap review at 2 rounds per change, with round 2 checking only the forwarded items.';
    const tpl = FACTORY_TEXTS['prompts/guidance.md']!;

    const corePlusBuild = renderGuidance(tpl, new Set(['research', 'verify', 'implement', 'ui-build']), { reportIssue: false });
    expect(corePlusBuild).toBe(
      `${legacyDelegatePrompt(new Set(['research', 'verify', 'implement'])).replace(
        ' You keep all final judgments.',
        ` ${uiBuildText} You keep all final judgments.`,
      )}`,
    );
    expect(corePlusBuild).not.toMatch(/[\r\n]/);

    const allFive = renderGuidance(tpl, new Set(['research', 'verify', 'implement', 'ui-build', 'ui-review']), { reportIssue: false });
    expect(allFive).toBe(
      `${legacyDelegatePrompt(new Set(['research', 'verify', 'implement'])).replace(
        ' You keep all final judgments.',
        ` ${uiBuildText} ${uiReviewText} You keep all final judgments.`,
      )}`,
    );
    expect(allFive).not.toMatch(/[\r\n]/);

    const onlyUiBuild = renderGuidance(tpl, new Set(['ui-build']), { reportIssue: false });
    expect(onlyUiBuild).toBe(
      legacyDelegatePrompt(new Set()).replace(' You keep all final judgments.', ` ${uiBuildText} You keep all final judgments.`),
    );
    expect(onlyUiBuild).not.toMatch(/[\r\n]/);

    const onlyUiPair = renderGuidance(tpl, new Set(['ui-build', 'ui-review']), { reportIssue: false });
    expect(onlyUiPair).toBe(
      legacyDelegatePrompt(new Set()).replace(
        ' You keep all final judgments.',
        ` ${uiBuildText} ${uiReviewText} You keep all final judgments.`,
      ),
    );
    expect(onlyUiPair).not.toMatch(/[\r\n]/);

    // 仅开 ui-review（未开 ui-build）时不输出 ui-review 句
    const onlyUiReview = renderGuidance(tpl, new Set(['ui-review']), { reportIssue: false });
    expect(onlyUiReview).toBe(legacyDelegatePrompt(new Set()));
    const corePlusUiReview = renderGuidance(tpl, new Set(['research', 'ui-review']), { reportIssue: false });
    expect(corePlusUiReview).toBe(legacyDelegatePrompt(new Set(['research'])));
    expect(issues).toEqual([]);
  });

  it('旧版 guidance.md 覆盖缺少 ui-build / ui-review 分节时校验通过并用出厂文本兜底', () => {
    const legacyOverride = readFactory('prompts/guidance.md')
      .replace(/\n<!-- section: ui-build -->[\s\S]*$/, '\n')
      .replace('You keep all final judgments.', 'You make the final call.');
    expect(legacyOverride).not.toContain('<!-- section: ui-build -->');
    expect(legacyOverride).not.toContain('<!-- section: ui-review -->');

    write('prompts/guidance.md', legacyOverride);
    const loaded = guidanceTemplate();
    expect(loaded).toBe(legacyOverride.replace(/\n+$/, ''));
    expect(issues).toEqual([]);

    const rendered = delegatePrompt(new Set(['research', 'verify', 'implement', 'ui-build', 'ui-review']));
    expect(rendered).toContain('You make the final call.');
    expect(rendered).toContain('go to agent ui-build, not implement');
    expect(rendered).toContain('launch ui-review in a new conversation');
    expect(rendered).not.toMatch(/[\r\n]/);

    // 只写 ui-build、缺 ui-review 时保留自定义的 ui-build，ui-review 用出厂兜底
    const partialOverride = `${legacyOverride}<!-- section: ui-build -->\nCustom ui-build rule.\n`;
    write('prompts/guidance.md', partialOverride);
    expect(guidanceTemplate()).toBe(partialOverride.replace(/\n+$/, ''));
    expect(issues).toEqual([]);
    const partialRendered = delegatePrompt(new Set(['ui-build', 'ui-review']));
    expect(partialRendered).toContain('Custom ui-build rule.');
    expect(partialRendered).toContain('launch ui-review in a new conversation');
  });

  it('覆盖生效且仍是单行；缺占位符或分节时退回默认并上报', () => {
    write('prompts/guidance.md', readFactory('prompts/guidance.md').replace('You keep all final judgments.', 'You decide.\nAlways.'));
    const text = delegatePrompt(new Set(names));
    expect(text).toContain('You decide. Always.');
    expect(text).not.toMatch(/[\r\n]/);
    expect(issues).toEqual([]);

    for (const bad of [
      readFactory('prompts/guidance.md').replace('{{ROUTING}}', ''),
      readFactory('prompts/guidance.md').replace('{{REPORT_ISSUE}}', ''),
      readFactory('prompts/guidance.md').replace('{{ROUTING}}', '{{ROUTING}} {{OTHER}}'),
      readFactory('prompts/guidance.md').replace('<!-- section: verify-next -->', ''),
      readFactory('prompts/guidance.md').replace('<!-- section: report-issue -->', ''),
      readFactory('prompts/guidance.md').replace(
        /<!-- section: ui-build -->\n[^\n]+/,
        '<!-- section: ui-build -->',
      ),
      `${readFactory('prompts/guidance.md')}<!-- section: extra -->\nx\n`,
    ]) {
      issues.length = 0;
      write('prompts/guidance.md', bad);
      expect(guidanceTemplate()).toBe(FACTORY_TEXTS['prompts/guidance.md']);
      expect(issues.map((i) => i.target)).toEqual(['delegate:guidance']);
    }
  });
});

describe('加载器', () => {
  it('改了文件按 mtime 生效；内置智能体与系统提示词读的是当前内容', () => {
    const research = BUILTIN_AGENTS.find((a) => a.name === 'research')!;
    expect(research.prompt).toBe(FACTORY_TEXTS['prompts/agents/research.md']);
    write('prompts/agents/research.md', 'new body\r\nsecond\r\n');
    write('prompts/system-notes.md', 'new notes\n');
    expect(research.prompt).toBe('new body\nsecond');
    expect(agentSystemPrompt(research)).toBe('new body\nsecond\n\nnew notes');
    write('prompts/role.md', 'new role\n');
    expect(delegateInstructions('SYS')).toBe('new role\n\nSYS');
    expect(delegateInstructions()).toBe('new role');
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
    write('prompts/role.md', '\n');
    expect(roleText()).toBe(FACTORY_TEXTS['prompts/role.md']);
    setOverrideIssueReporter((i) => {
      issues.push(i);
      throw new Error('boom');
    });
    expect(roleText()).toBe(FACTORY_TEXTS['prompts/role.md']);
    expect(issues).toHaveLength(1);
  });

  it('找不到资源目录时全部用内置默认', () => {
    assets.dir = null;
    expect(guidanceTemplate()).toBe(FACTORY_TEXTS['prompts/guidance.md']);
    expect(evolveConfig()).toEqual(FACTORY_CONFIG);
    expect(toolOverrides()).toEqual({});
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
      delegate: { warnAfterMs: 120_000, warnTokens: 500_000, maxJobMs: 7_200_000 },
      monitor: { slowCallMs: 60_000, severeCallMs: 90_000, repeatCount: 3, longContextTokens: 300_000, longJobMs: 120_000 },
      issues: { threshold: 5, archiveDays: 14 },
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
      maxJobMs: 900_000,
      longContextTokens: 180_000,
      longJobMs: 300_000,
    });
    expect(new DelegateJobs({ warnTokens: 10, maxJobMs: 300, longContextTokens: 80_000 })).toMatchObject({
      warnAfterMs: 120_000,
      warnTokens: 10,
      maxJobMs: 300,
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
    'tokens_used: unknown',
    'elapsed_ms: 700000',
    `Progress reminder: ${reason}. It is still running and has not been interrupted, so there is no result yet. ` +
      'If it needs a change of course, send instructions with delegate_send or stop it with delegate_stop (use the conversation_id above); ' +
      'otherwise do nothing, and you will be notified when it finishes.',
    '</delegate-notification>',
  ];

  it('不传 current 时与改动前一致', () => {
    expect(formatProgressText(n, 600_000).split('\n')).toEqual(lines('this delegate has been running for more than 10 minutes'));
    expect(formatProgressText(n, 20).split('\n')).toEqual(lines('this delegate has been running for more than 20 ms'));
    expect(formatProgressText({ ...n, kind: 'tokens' }, 500_000).split('\n')).toEqual(lines('this delegate has used more than 500000 tokens'));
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

describe('CosyeeMcp 冻结', () => {
  const make = () =>
    new CosyeeMcp({
      jobs: new DelegateJobs(),
      agents: BUILTIN_AGENTS,
      ctx: () => {
        throw new Error('unused');
      },
      extra: [{ def: REQUEST_COMPACTION_TOOL, call: async () => ({}) }],
    });
  const list = async (mcp: CosyeeMcp) => (await mcp.handle({ jsonrpc: '2.0', id: 1, method: 'tools/list' })).result.tools;

  it('没有覆盖时 tools/list 与出厂定义逐字一致', async () => {
    const expected = [delegateTool(BUILTIN_AGENTS), ...DELEGATE_TOOLS.slice(1), REQUEST_COMPACTION_TOOL];
    expect(JSON.stringify(await list(make()))).toBe(JSON.stringify(expected));
    expect(issues).toEqual([]);
  });

  it('覆盖与指引在构造时冻结；新实例才读新内容', async () => {
    const before = make();
    const listed = JSON.stringify(await list(before));
    write(
      'tools.json',
      JSON.stringify({
        delegate: { properties: { agent: { description: 'Agent name, one of:\n{{AGENT_LIST}}' } } },
        delegate_send: { description: 'Send a follow-up.' },
        request_compaction: { description: 'Compact now.' },
      }),
    );
    write('prompts/guidance.md', readFactory('prompts/guidance.md').replace('You keep all final judgments.', 'You decide.'));
    expect(JSON.stringify(await list(before))).toBe(listed);
    expect(before.guidance).toBe(FACTORY_TEXTS['prompts/guidance.md']);

    const after = make();
    const tools = await list(after);
    const agentDesc: string = tools[0].inputSchema.properties.agent.description;
    expect(agentDesc.startsWith('Agent name, one of:\n- research: ')).toBe(true);
    expect(agentDesc).not.toContain('{{');
    expect(tools[1].description).toBe('Send a follow-up.');
    expect(tools.at(-1).description).toBe('Compact now.');
    expect(after.guidance).toContain('You decide.');
    expect(issues).toEqual([]);
    // 出厂常量没被改
    expect(REQUEST_COMPACTION_TOOL.description).toContain('Compact this conversation');
  });

  it('不合法的覆盖整份作废并按工具上报一次', async () => {
    write(
      'tools.json',
      JSON.stringify({
        delegate: { properties: { agent: { description: 'dropped the list' } } },
        delegate_stop: { description: 'Stop.', required: [] },
        nope: {},
      }),
    );
    const tools = await list(make());
    make();
    expect(tools[0].inputSchema.properties.agent.description).toContain('- research: ');
    expect(tools[2]).toEqual(DELEGATE_TOOLS[2]);
    expect(issues.map((i) => i.target).sort()).toEqual(['tool:delegate', 'tool:delegate_stop']);
  });
});
