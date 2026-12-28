import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { encodeCwd } from '../engine/shared/pathIds.js';
import { describe, expect, it, vi } from 'vitest';
import { AGY_DELEGATE_SYSTEM_PROMPT } from '../accounts/agy-prompt.js';
import { agentSystemPrompt, BUILTIN_AGENTS } from '../delegate/agents.js';
import { execIssueText, FACTORY_TEXTS, renderGuidance, systemNotesText } from '../delegate/texts.js';
import { readGlobalInjection } from '../hello/global.js';
import { cavemanLine } from '../toolkit/caveman.js';
import {
  assembleDelegatePrompt,
  assembleMainPrompt,
  joinPromptSegments,
  REPLY_PROMPT,
  WORK_PROMPT,
} from './assemble.js';
import { composeMainPrompt } from './runtime.js';

describe('assembleMainPrompt', () => {
  const tpl = FACTORY_TEXTS['prompts/guidance.md']!;

  it('段顺序固定：回复 → 工作方式 → 委派 → 用户偏好 → 跨机委派 → 问题上报', () => {
    const segs = assembleMainPrompt({
      planMode: true,
      intentTools: false,
      delegate: { enabled: new Set(['research', 'verify', 'implement']), template: tpl },
      global: '【用户偏好】\n- 用中文',
      caveman: 'lite',
      peer: '跨机委派说明',
      report: '【问题上报】\n内容',
    });
    expect(segs.map((s) => s.id)).toEqual([
      'main:reply',
      'main:work',
      'main:delegate',
      'main:global',
      'main:peer',
      'main:report',
    ]);
    expect(segs.map((s) => s.title)).toEqual(['回复', '工作方式', '委派', '用户偏好', '跨机委派', '问题上报']);
    expect(segs[0]!.text).toBe(`${REPLY_PROMPT}\n${cavemanLine('lite')}`);
    expect(segs[0]!.condition).toBe('开启回复精简时');
    expect(segs[2]!.source).toEqual({ kind: 'factory', ref: 'delegate/prompts/guidance.md' });
    expect(segs[2]!.editable).toBe('evolve');
    expect(segs[3]!.source).toEqual({ kind: 'user', ref: 'hello/global.md' });
    expect(segs[3]!.editable).toBe('direct');
  });

  it('工作方式块按 planMode × intentTools 开关取行', () => {
    const workText = (planMode: boolean, intentTools: boolean) =>
      assembleMainPrompt({
        planMode,
        intentTools,
        delegate: null,
        global: '',
        caveman: null,
        peer: '',
        report: '',
      }).find((s) => s.id === 'main:work')!.text;

    expect(workText(false, false)).toBe([WORK_PROMPT.heading, WORK_PROMPT.discuss].join('\n'));
    expect(workText(true, false)).toBe(
      [WORK_PROMPT.heading, WORK_PROMPT.discuss, WORK_PROMPT.planNoIntent, WORK_PROMPT.planFormat].join('\n'),
    );
    expect(workText(false, true)).toBe(
      [WORK_PROMPT.heading, WORK_PROMPT.discuss, WORK_PROMPT.intent, WORK_PROMPT.decision].join('\n'),
    );
    expect(workText(true, true)).toBe(
      [
        WORK_PROMPT.heading,
        WORK_PROMPT.discuss,
        WORK_PROMPT.intent,
        WORK_PROMPT.planWithIntent,
        WORK_PROMPT.planFormat,
        WORK_PROMPT.decision,
      ].join('\n'),
    );
  });

  it.each([true, false])('未启用委派时全文保留小改免计划且不含委派规则，intentTools=%s', intentTools => {
    const text = joinPromptSegments(assembleMainPrompt({
      engine: 'claude', planMode: true, intentTools, delegate: null,
      global: '', caveman: null, peer: '', report: '',
    }));
    expect(text).toContain('几行以内的小改可跳过计划');
    expect(text).not.toMatch(/委派|mcp__cosyee__delegate|深度调研/);
  });

  it('caveman 档位：null 不附加，lite / full 附加到【回复】块末尾', () => {
    const reply = (caveman: 'lite' | 'full' | null) =>
      assembleMainPrompt({
        planMode: false,
        intentTools: false,
        delegate: null,
        global: '',
        caveman,
        peer: '',
        report: '',
      })[0]!;

    expect(reply(null).text).toBe(REPLY_PROMPT);
    expect(reply(null).condition).toBeUndefined();
    expect(reply('lite').text).toBe(`${REPLY_PROMPT}\n${cavemanLine('lite')}`);
    expect(reply('full').text).toBe(`${REPLY_PROMPT}\n${cavemanLine('full')}`);
  });

  it.each([0, 1, 2, 3, 4, 5, 6, 7])('核心角色开关 %i 只按固定顺序注入一次分工', (mask) => {
    const roles = ['research', 'verify', 'implement'];
    const active = roles.filter((_, i) => mask & (1 << i));
    const text = renderGuidance(tpl, new Set([...active].reverse()));
    const handoff = active.includes('research') && active.includes('implement');
    expect(text.match(/\b(research|verify|implement)\b/g) ?? []).toEqual(
      handoff ? [...active, 'implement', 'research'] : active,
    );
    expect(text.includes('派 implement 前')).toBe(handoff);
    expect(text.match(/mcp__cosyee__delegate\b/g)).toHaveLength(1);
    expect(text).not.toContain('{{ROUTING}}');
  });
});

describe('assembleDelegatePrompt', () => {
  it('段顺序固定：代理正文 → 通用说明 → 用户偏好（非空） → 问题上报（非空），无角色段', () => {
    const segs = assembleDelegatePrompt({
      agentName: 'research',
      agentPrompt: '调研正文',
      agentSource: { kind: 'factory', ref: 'delegate/prompts/agents/research.md' },
      notes: '通用说明正文',
      global: '用户偏好：\n- 用 npm',
      report: '## 问题上报\n说明',
    });
    expect(segs.map((s) => s.id)).toEqual(['sub:agent', 'sub:notes', 'sub:global', 'sub:report']);
    expect(segs.map((s) => s.title)).toEqual(['代理正文（research）', '通用说明', '用户偏好', '问题上报']);
    expect(joinPromptSegments(segs)).toBe('调研正文\n\n通用说明正文\n\n用户偏好：\n- 用 npm\n\n## 问题上报\n说明');

    const minimal = assembleDelegatePrompt({
      agentName: 'verify',
      agentPrompt: '验证正文',
      agentSource: { kind: 'factory', ref: 'delegate/prompts/agents/verify.md' },
      notes: '通用说明',
      global: '',
      report: '',
    });
    expect(minimal.map((s) => s.id)).toEqual(['sub:agent', 'sub:notes']);
  });
});

describe('运行时与拼装纯函数一致性', () => {
  it('agentSystemPrompt(agent, cli) 逐字等于 joinPromptSegments(assembleDelegatePrompt(...))', () => {
    const research = BUILTIN_AGENTS.find((a) => a.name === 'research')!;
    const cli = '/bin/cosyee-evolve';

    const expectedWithCli = joinPromptSegments(
      assembleDelegatePrompt({
        agentName: research.name,
        agentPrompt: research.prompt,
        agentSource: { kind: 'factory', ref: 'delegate/prompts/agents/research.md' },
        notes: systemNotesText(),
        global: readGlobalInjection('sub'),
        report: execIssueText('sub', cli),
      }),
    );
    expect(agentSystemPrompt(research, cli)).toBe(expectedWithCli);

    const expectedNoCli = joinPromptSegments(
      assembleDelegatePrompt({
        agentName: research.name,
        agentPrompt: research.prompt,
        agentSource: { kind: 'factory', ref: 'delegate/prompts/agents/research.md' },
        notes: systemNotesText(),
        global: readGlobalInjection('sub'),
        report: '',
      }),
    );
    expect(agentSystemPrompt(research, null)).toBe(expectedNoCli);
  });

  it('assembleDelegatePrompt 传 backend=agy 时前置 source.kind=backend 首段，其他后端或不传不前置', () => {
    const agySegs = assembleDelegatePrompt({
      agentName: 'research',
      agentPrompt: '正文',
      agentSource: { kind: 'factory', ref: 'delegate/prompts/agents/research.md' },
      notes: '说明',
      global: '',
      report: '',
      backend: 'agy',
    });
    expect(agySegs[0]).toEqual({
      id: 'sub:backend',
      title: '后端前置（Antigravity）',
      text: AGY_DELEGATE_SYSTEM_PROMPT,
      source: { kind: 'backend', ref: 'server/src/accounts/agy-prompt.ts:AGY_DELEGATE_SYSTEM_PROMPT' },
      condition: 'Antigravity 后端',
      editable: 'backend',
    });
    expect(agySegs.map((s) => s.id)).toEqual(['sub:backend', 'sub:agent', 'sub:notes']);

    const codexSegs = assembleDelegatePrompt({
      agentName: 'research',
      agentPrompt: '正文',
      agentSource: { kind: 'factory', ref: 'delegate/prompts/agents/research.md' },
      notes: '说明',
      global: '',
      report: '',
      backend: 'codex',
    });
    expect(codexSegs.map((s) => s.id)).toEqual(['sub:agent', 'sub:notes']);
  });
});

it('锁定 Claude 主会话提示词全文', () => {
  const opts = {
    planMode: true, intentTools: true, caveman: null,
    delegate: { enabled: new Set(['research']), template: FACTORY_TEXTS['prompts/guidance.md']! },
    global: '偏好', peer: '跨机', report: '上报',
  };
  const baseline = joinPromptSegments(assembleMainPrompt(opts));
  expect(joinPromptSegments(assembleMainPrompt({ ...opts, engine: 'claude' }))).toBe(baseline);
  expect(baseline).toMatchInlineSnapshot(`"【回复】
- 引用文件用 Markdown 链接 [文件名](路径)，绝对路径、正斜杠；指定行写成 (路径:行号)；路径含空格用 <> 包住；文件链接不放进反引号。
- 让用户执行的命令放进标了 shell 语言的代码块（如 \`\`\`powershell）。

【工作方式】
- 讨论：按主题分类讲清楚；某一类里有需要用户选的，就地写出选项和推荐，不集中罗列到末尾。
- 意图确认：开始执行前调用 confirm_intent，分条复述对需求的理解；倒计时内用户可纠正，超时按原理解执行。需要讨论取舍时先讨论，定了再用 confirm_intent 复述结论。纯问答、用户的纠正或回答不调用。
- 计划模式：confirm_intent 通过后，凡是要改代码、配置的工作（含修复）直接进入计划模式写方案，方案会保存，丢了上下文也能接着做；几行以内的小改可跳过计划。方案卡倒计时内无反馈会自动执行。不为澄清而进入；方案被打回且还在讨论时，用文字讨论，定了再走一遍 confirm_intent 后重新提交。
- 方案格式：一句目标 → 改动清单表（改什么 / 为什么 / 代价）→ 细节 → 执行交接。
- 留档：当场用 record_decision 只记用户的选择与要求、否决的方案、拿到的 id、实测结论等决定性信息，不记实现细节。一行一条，不嵌套、不单列标题。先记再写回复。

【委派】
你可以用 mcp__cosyee__delegate 将任务中的一个或多个环节交给已启用的子代理。用户明确指定的分工优先，指定由主代理亲自做的部分不得转派。
- 识图：用户发来的图片必须由主代理亲自解读，不得交给子代理识别。委派后续工作时，用文字说明图中与任务相关的信息。
- 简单定位、局部修改、常规验证可以直接做。
- 深度调研必须委派。用户明确要求深入调研，或需要系统追踪跨模块调用链、交叉核实多条线索才能得出结论时，先交给已启用的调研角色。定位途中才发现需要深入调查时，带上已有线索转交。没有可用的调研角色时，说明深度调研受阻，继续可独立完成的其他工作。
- 多项耗时工作可以独立并行，或需要独立复核时，优先委派相应环节。调研、实现、验证可以分别安排。
- 分工：research 只读调研，逐项返回精确相对路径:起始行-结束行、关联和未知项。委派时给出已有证据、交付物和停止条件。主代理制定方案、功能和性能验收标准。
- 验收：审查关键 diff 和实测证据，对照标准决定交付或整改，不重做；不合格用 delegate_send 在原会话纠正。
- 归属：只有创建委派的主会话能续跑、追加、停止或读取结果。分叉和交接不继承委派，历史编号不可用。
- 纠偏：执行中收到用户纠正，先用 delegate_send 转给正在运行的相关子代理。

偏好

跨机

上报"`);
});

it.each(['agy', 'pi', 'codex', 'codebuddy', 'dsh', 'kirocli'] as const)('%s 使用桥工具、可调用技能和当前项目记忆', (engine) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kit-prompt-'));
  vi.stubEnv('CLAUDE_CONFIG_DIR', root);
  try {
    for (const name of ['sample', 'hidden', 'manual']) {
      const dir = path.join(root, '.agents', 'skills', name);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'SKILL.md'), '---\ndescription: 描述-' + name + '\n---\n私有正文');
    }
    const memory = path.join(root, 'projects', encodeCwd(root), 'memory');
    fs.mkdirSync(memory, { recursive: true });
    fs.writeFileSync(path.join(memory, 'MEMORY.md'), '项目记忆索引');
    const prompt = joinPromptSegments(assembleMainPrompt({
      engine, cwd: root, pluginDir: root, skillOverrides: { sample: 'on', hidden: 'off', manual: 'user-invocable-only' },
      planMode: true, intentTools: true, caveman: null, global: '', peer: '', report: '',
      delegate: { enabled: new Set(['research']), template: FACTORY_TEXTS['prompts/guidance.md']! },
    }));
    const kit = engine === 'agy' ? 'mcp_cosyee_' : engine === 'pi' ? '' : 'mcp__cosyee__';
    const prefix = kit || 'mcp__cosyee__';
    for (const tool of ['confirm_intent', 'delegate_send', 'delegate']) expect(prompt).toContain(prefix + tool);
    for (const tool of ['EnterPlanMode', 'ExitPlanMode', 'AskUserQuestion', ...(engine === 'kirocli' ? [] : ['Skill'])]) expect(prompt).toContain(kit + tool);
    expect(prompt).not.toContain(prefix + 'mcp_');
    if (engine === 'agy') expect(prompt).not.toContain('mcp__cosyee__');
    // Kiro 还不能按会话核对技能，不列
    expect(prompt.includes('sample 描述-sample')).toBe(engine !== 'kirocli');
    expect(prompt).not.toMatch(/描述-hidden|描述-manual|私有正文/);
    expect(prompt.endsWith('项目记忆索引')).toBe(true);
    expect(prompt.includes('invoke_subagent')).toBe(engine === 'agy');
  } finally {
    vi.unstubAllEnvs();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it('Codex 计划工具使用单层 MCP 前缀', () => {
  const prompt = joinPromptSegments(assembleMainPrompt({
    engine: 'codex', planMode: true, intentTools: true, caveman: null, delegate: null, global: '', peer: '', report: '',
  }));
  expect(prompt.split('\n').find(line => line.includes('mcp__cosyee__EnterPlanMode')))
      .toMatchInlineSnapshot('"用 mcp__cosyee__EnterPlanMode 进入计划模式，用 mcp__cosyee__ExitPlanMode 提交完整方案，用 mcp__cosyee__AskUserQuestion 提问。"');
});

it('可用技能写进引擎提示，不能按会话核对技能的 Kiro 不列', () => {
  const pluginDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-prompt-skills-'));
  try {
    const dir = path.join(pluginDir, 'skills', 'demo-skill');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'SKILL.md'), '---\nname: demo-skill\ndescription: 演示技能\n---\n正文');
    const render = (engine: 'codex' | 'kirocli') => joinPromptSegments(assembleMainPrompt({
      engine, planMode: false, intentTools: true, caveman: null, delegate: null, global: '', peer: '', report: '',
      pluginDir, skillOverrides: { 'cosyee:demo-skill': 'on' },
    }));
    expect(render('codex')).toMatch(/【可用技能】[^]*- cosyee:demo-skill 演示技能/);
    expect(render('kirocli')).not.toMatch(/【可用技能】|demo-skill/);
  } finally {
    fs.rmSync(pluginDir, { recursive: true, force: true });
  }
});

describe('composeMainPrompt 桥接引擎场景', () => {
  const render = (opts: {
    engine: 'codex' | 'agy' | 'pi' | 'codebuddy' | 'dsh' | 'kirocli';
    disabledTools?: string[];
    disabledAgents?: string[];
    permissionMode?: string;
  }) => {
    const disabled = new Set((opts.disabledTools ?? []).map((n) => n.replace(/^mcp__cosyee__/, '')));
    return composeMainPrompt({
      engine: opts.engine,
      permissionMode: opts.permissionMode,
      toolsPolicy: { disable: [...disabled] },
      toolAllowed: (name) => !disabled.has(name),
      disabledAgents: opts.disabledAgents ?? [],
      caveman: null,
      peer: '',
      evolveEnabled: false,
    }).text;
  };

  it('禁用 mcp__cosyee__delegate 时不出现委派规则，启用时按可用 Agent 注入分工', () => {
    const off = render({ engine: 'codex', disabledTools: ['mcp__cosyee__delegate'] });
    expect(off).not.toMatch(/mcp__cosyee__delegate|深度调研/);

    const withAll = render({ engine: 'codex', disabledTools: [], disabledAgents: [] });
    expect(withAll).toContain('mcp__cosyee__delegate');
    expect(withAll).toContain('research');
    expect(withAll).toContain('verify');
    expect(withAll).toContain('implement');

    const onlyVerify = render({ engine: 'codex', disabledTools: [], disabledAgents: ['research', 'implement'] });
    expect(onlyVerify).toContain('mcp__cosyee__delegate');
    expect(onlyVerify).toContain('verify');
    expect(onlyVerify).not.toContain('派 implement 前');

    const noAgents = render({ engine: 'codex', disabledTools: [], disabledAgents: ['research', 'verify', 'implement'] });
    expect(noAgents).toContain('mcp__cosyee__delegate');
    expect(noAgents).not.toMatch(/\b(research|verify|implement)\b/);
  });

  it('非 Agy 引擎按 EnterPlanMode 是否禁用决定计划模式提示，Agy 按 permissionMode 决定', () => {
    const codexPlanOn = render({ engine: 'codex', disabledTools: [] });
    const codexPlanOff = render({ engine: 'codex', disabledTools: ['EnterPlanMode'] });
    expect(codexPlanOn).toContain('方案格式：');
    expect(codexPlanOff).not.toContain('方案格式：');

    const agyPlanOff = render({ engine: 'agy', permissionMode: 'default' });
    const agyPlanOn = render({ engine: 'agy', permissionMode: 'plan' });
    expect(agyPlanOff).not.toContain('方案格式：');
    expect(agyPlanOn).toContain('方案格式：');
  });
});
