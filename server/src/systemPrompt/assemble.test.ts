import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { encodeCwd } from '../engine/shared/pathIds.js';
import { describe, expect, it, vi } from 'vitest';
import { AGY_DELEGATE_SYSTEM_PROMPT } from '../accounts/agy-prompt.js';
import { agentSystemPrompt, BUILTIN_AGENTS, roleFacts } from '../delegate/agents.js';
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
import { TASK_CONTINUATION_HINT } from './mainPolicies.js';
import { composeMainPrompt } from './runtime.js';

const enabledRoles = (...names: string[]) => new Map(names.map(name => [name, roleFacts(BUILTIN_AGENTS.find(a => a.name === name)!)]));

describe('assembleMainPrompt', () => {
  const tpl = FACTORY_TEXTS['prompts/guidance.md']!;

  it('段顺序固定：回复 → 主代理职责 → 工作方式 → 委派 → 用户偏好 → 跨机委派 → 问题上报', () => {
    const segs = assembleMainPrompt({
      decisionTool: false,
      delegate: { enabled: enabledRoles('research', 'verify', 'implement'), template: tpl },
      global: '【用户偏好】\n- 用中文',
      caveman: 'lite',
      peer: '跨机委派说明',
      report: '【问题上报】\n内容',
    });
    expect(segs.map((s) => s.id)).toEqual([
      'main:reply',
      'main:delivery',
      'main:work',
      'main:delegate',
      'main:global',
      'main:peer',
      'main:report',
    ]);
    expect(segs.map((s) => s.title)).toEqual(['回复', '主代理职责', '工作方式', '委派', '用户偏好', '跨机委派', '问题上报']);
    expect(segs[0]!.text).toBe(`${REPLY_PROMPT}\n${cavemanLine('lite')}`);
    expect(segs[0]!.condition).toBe('开启回复精简时');
    expect(segs[3]!.source).toEqual({ kind: 'factory', ref: 'delegate/prompts/guidance.md' });
    expect(segs[3]!.editable).toBe('evolve');
    expect(segs[4]!.source).toEqual({ kind: 'user', ref: 'hello/global.md' });
    expect(segs[4]!.editable).toBe('direct');
  });

  it('交付责任常驻；Ultra 仅增强已启用且有角色的委派，切回标准不残留', () => {
    const options = { decisionTool: false, global: '', caveman: null, peer: '', report: '' };
    const delegate = { template: tpl, enabled: new Map([['implement', '独立实现']]) };
    const standard = assembleMainPrompt({ ...options, delegate });
    const ultra = assembleMainPrompt({ ...options, delegate, executionMode: 'ultra' });
    const delivery = standard.find(s => s.id === 'main:delivery')!.text;
    expect(delivery).toContain('每轮结束前，跨轮核对');
    expect(delivery).toContain('会话重启、上下文压缩、用户插话或收到子代理回执，都不代表整体任务完成');
    expect(delivery).toContain('不重复已交付的工作');
    expect(delivery).toContain('立即停下受影响的工作');
    expect(ultra.filter(s => s.id !== 'main:ultra')).toEqual(standard);
    expect(ultra.filter(s => s.id === 'main:ultra')).toHaveLength(1);
    expect(ultra.at(-1)?.text).toContain('不等整批结束');
    for (const disabled of [null, { ...delegate, enabled: new Map<string, string>() }]) {
      const text = joinPromptSegments(assembleMainPrompt({ ...options, delegate: disabled, executionMode: 'ultra' }));
      expect(text).toContain(delivery);
      expect(text).toContain('授权范围内尚未完成且能推进的工作');
      expect(text).not.toContain('【Ultra 模式】');
    }
    expect(assembleMainPrompt({ ...options, delegate, executionMode: 'standard' })).toEqual(standard);
  });

  it('任务续接提醒不常驻，也不授予继续执行的权限', () => {
    expect(TASK_CONTINUATION_HINT).toMatch(/^【任务续接】\n/);
    expect(TASK_CONTINUATION_HINT).toContain('按用户最新意图');
    expect(TASK_CONTINUATION_HINT).toContain('本提醒不是授权');
    const segments = assembleMainPrompt({ decisionTool: false, delegate: null, global: '', caveman: null, peer: '', report: '' });
    expect(joinPromptSegments(segments)).not.toContain('【任务续接】');
  });

  it('工作方式块按纪要工具开关取行', () => {
    const workText = (decisionTool: boolean) =>
      assembleMainPrompt({
        decisionTool,
        delegate: null,
        global: '',
        caveman: null,
        peer: '',
        report: '',
      }).find((s) => s.id === 'main:work')!.text;

    expect(workText(false)).toBe([WORK_PROMPT.heading, WORK_PROMPT.discuss].join('\n'));
    expect(workText(true)).toBe(
      [WORK_PROMPT.heading, WORK_PROMPT.discuss, WORK_PROMPT.decision].join('\n'),
    );
  });

  it.each([true, false])('未启用委派时全文不含委派规则，decisionTool=%s', decisionTool => {
    const text = joinPromptSegments(assembleMainPrompt({
      engine: 'claude', decisionTool, delegate: null,
      global: '', caveman: null, peer: '', report: '',
    }));
    expect(text).not.toMatch(/委派|Agent(?:List|Start|Append|Cancel|Result)|深度调研/);
  });

  it('caveman 档位：null 不附加，lite / full 附加到【回复】块末尾', () => {
    const reply = (caveman: 'lite' | 'full' | null) =>
      assembleMainPrompt({
        decisionTool: false,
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

  it.each([0, 1, 2, 3, 4, 5, 6, 7])('核心角色开关 %i 只按角色事实顺序注入一次分工', (mask) => {
    const roles = ['research', 'verify', 'implement'];
    const active = roles.filter((_, i) => mask & (1 << i));
    const text = renderGuidance(tpl, enabledRoles(...active));
    expect(text.match(/(?<=[：。])(?:research|verify|implement)(?=: )/g) ?? []).toEqual(active);
    expect(text.match(/\bAgentStart\b/g)).toHaveLength(1);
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

    const agentPrompt = `${research.name}: ${roleFacts(research)}\n\n${research.prompt}`;
    const expectedWithCli = joinPromptSegments(
      assembleDelegatePrompt({
        agentName: research.name,
        agentPrompt,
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
        agentPrompt,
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
    decisionTool: true, caveman: null,
    delegate: { enabled: enabledRoles('research'), template: FACTORY_TEXTS['prompts/guidance.md']! },
    global: '偏好', peer: '跨机', report: '上报',
  };
  const baseline = joinPromptSegments(assembleMainPrompt(opts));
  expect(joinPromptSegments(assembleMainPrompt({ ...opts, engine: 'claude' }))).toBe(baseline);
  expect(baseline).toMatchInlineSnapshot(`
    "【回复】
    - 引用文件用 Markdown 链接 [文件名](路径)，绝对路径、正斜杠；指定行写成 (路径:行号)；路径含空格用 <> 包住；文件链接不放进反引号。
    - 让用户执行的命令放进标了 shell 语言的代码块（如 \`\`\`powershell）。

    【主代理职责】
    - 对用户委托范围内的最终交付负责。先理解用户要得到什么、如何使用及哪些约束不能改变。只要求讨论或审查时不擅自实施；方向和授权明确后，自主选择最合适的实现并推进，不反复请用户决定细节。
    - 会话重启、上下文压缩、用户插话或收到子代理回执，都不代表整体任务完成。按用户最新意图处理：简短回应进度询问和临时问题，将追加要求和纠正纳入验收；用户要求暂停、停止、取消或替换目标时，立即停下受影响的工作。
    - 每轮结束前，跨轮核对仍有效的用户要求、已有成果和交付记录。即使本轮只处理了插话、纪要或问题上报，也要继续推进授权范围内尚未完成且能推进的工作；已完成但未交付的，核实后交付，不重复已交付的工作。
    - 遇阻先查证、修复或换可行方案。只有缺少无法自行取得的必要信息、授权或存在必须由用户解决的实质阻碍时才请求介入，说明需要什么，继续不受影响的工作。
    - 交付前对照最新目标核实整体结果。向用户说明可用成果、必要用法和仍有限制；不把阶段进展当作最终交付，不把未验证的结果说成已验证。

    【工作方式】
    - 讨论：按主题分类讲清楚；某一类里有需要用户选的，就地写出选项和推荐，不集中罗列到末尾。
    - 留档：有新的要求、决定或重要结论时，用 record_decision 直接追加一句简短、独立可懂的自然语言。

    【委派】
    按需用 mcp__cosyee__AgentStart 将一个或多个环节交给已启用的子代理。用户明确指定的分工优先，指定由主代理亲自做的部分不得转派。
    - 识图：用户发来的图片必须由主代理亲自解读，不得交给子代理识别。委派后续工作时，用文字说明图中与任务相关的信息。
    - 简单定位、局部修改、常规验证可以直接做。
    - 深度调研必须委派。用户明确要求深入调研，或需要系统追踪跨模块调用链、交叉核实多条线索才能得出结论时，先交给已启用的调研角色。定位途中才发现需要深入调查时，带上已有线索转交。没有可用的调研角色时，说明深度调研受阻，继续可独立完成的其他工作。
    - 多项耗时工作可以独立并行，或需要独立复核时，优先委派相应环节。调研、实现、验证可以分别安排。
    - 分工：research: Read-only deep research: traces cross-module call chains and cross-checks multiple leads. For each finding give the exact repository-relative path, start and end lines, relationships and unknowns。委派时说明任务范围、用户约束、已有证据、交付物和停止条件。
    - 交接：主代理制定方案和功能、性能验收标准，交给负责实现或验证的子代理。
    - 验收：按标准核对关键 diff 和实测证据，不重做；达标可交付，否则用 mcp__cosyee__AgentAppend 在原会话指出差距、要求整改。
    - 纠偏：执行中收到用户纠正，先用 mcp__cosyee__AgentAppend 转给正在运行的相关子代理。
    - 用 mcp__cosyee__AgentList 查角色和资源，不查进度。任务自包含，不共享主会话历史。跨机使用目标工作区。仓库证据用相对路径和行号，跨机注明机器和工作区；明确要求绝对路径时以执行端为准。
    - 受理不等于完成。按 session_id 接续原代理，纠偏绑定 task_id；mcp__cosyee__AgentCancel 请求取消不等于已停止，不回滚已发生的操作。
    - 收到终态通知后用 result_id 调 mcp__cosyee__AgentResult，按返回的 offset 续读。读完仍须验收；不因切换上下文重复派工。

    偏好

    跨机

    上报"
  `);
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
      decisionTool: true, caveman: null, global: '', peer: '', report: '',
      delegate: { enabled: enabledRoles('research'), template: FACTORY_TEXTS['prompts/guidance.md']! },
    }));
    const kit = engine === 'agy' ? 'mcp_cosyee_' : engine === 'pi' ? '' : 'mcp__cosyee__';
    const prefix = kit;
    expect(prompt).not.toContain('confirm_intent');
    for (const tool of ['AgentAppend', 'AgentStart']) expect(prompt).toContain(prefix + tool);
    expect(prompt.includes(kit + 'AskUserQuestion')).toBe(engine !== 'agy');
    if (engine !== 'kirocli') expect(prompt).toContain(kit + 'Skill');
    expect(prompt).not.toContain(prefix ? prefix + 'mcp_' : 'mcp__cosyee__Agent');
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

it('Codex 提问工具使用单层 MCP 前缀', () => {
  const prompt = joinPromptSegments(assembleMainPrompt({
    engine: 'codex', decisionTool: true, caveman: null, delegate: null, global: '', peer: '', report: '',
  }));
  expect(prompt.split('\n').find(line => line.includes('mcp__cosyee__AskUserQuestion')))
      .toMatchInlineSnapshot('"用 mcp__cosyee__AskUserQuestion 提问。"');
});

it('可用技能写进引擎提示，不能按会话核对技能的 Kiro 不列', () => {
  const pluginDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cosyee-prompt-skills-'));
  try {
    const dir = path.join(pluginDir, 'skills', 'demo-skill');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'SKILL.md'), '---\nname: demo-skill\ndescription: 演示技能\n---\n正文');
    const render = (engine: 'codex' | 'kirocli') => joinPromptSegments(assembleMainPrompt({
      engine, decisionTool: true, caveman: null, delegate: null, global: '', peer: '', report: '',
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
    agents?: typeof BUILTIN_AGENTS;
  }) => {
    const disabled = new Set((opts.disabledTools ?? []).map((n) => n.replace(/^mcp__cosyee__/, '')));
    return composeMainPrompt({
      engine: opts.engine,
      agents: opts.agents ?? BUILTIN_AGENTS,
      toolsPolicy: { disable: [...disabled] },
      toolAllowed: (name) => !disabled.has(name),
      disabledAgents: opts.disabledAgents ?? [],
      caveman: null,
      peer: '',
      evolveEnabled: false,
    }).text;
  };

  it('撤销可选工具只去掉对应指引，缺少角色查询则停用委派', () => {
    for (const name of ['AgentAppend', 'AgentCancel', 'AgentResult']) {
      const prompt = render({ engine: 'codex', disabledTools: [name] });
      expect(prompt).not.toContain(name);
      expect(prompt).toContain('mcp__cosyee__AgentStart');
      expect(prompt).toContain('mcp__cosyee__AgentList');
    }
    expect(render({ engine: 'pi', disabledTools: ['AgentList'] })).not.toContain('【委派】');
  });

  it('用户模板与固定段共用授权映射，角色事实不参与二次替换', () => {
    const template = FACTORY_TEXTS['prompts/guidance.md']! + '\n自定义 AgentResult\n不可用 AgentCancel';
    const enabled = new Map([['Reviewer', 'AgentStart {{tool:AgentResult}}']]);
    const tools = { AgentList: 'list-v2', AgentStart: 'start-v2', AgentResult: 'read-v2' };
    const text = renderGuidance(template, enabled, tools);
    expect(text).toContain('按需用 start-v2');
    expect(text).toContain('Reviewer: AgentStart {{tool:AgentResult}}。');
    expect(text).toContain('自定义 read-v2');
    expect(text).toContain('调 read-v2');
    expect(text).not.toMatch(/不可用|AgentCancel|AgentAppend|纠偏绑定/);
    expect(renderGuidance(template, enabled, {})).toBe('');
  });

  it('禁用 AgentStart 时不出现委派规则，启用时按可用 Agent 注入分工', () => {
    const off = render({ engine: 'codex', disabledTools: ['mcp__cosyee__AgentStart'] });
    expect(off).not.toMatch(/AgentStart|深度调研/);

    const withAll = render({ engine: 'codex', disabledTools: [], disabledAgents: [] });
    expect(withAll).toContain('mcp__cosyee__AgentStart');
    expect(withAll).toContain('research');
    expect(withAll).toContain('verify');
    expect(withAll).toContain('implement');

    const onlyVerify = render({ engine: 'codex', disabledTools: [], disabledAgents: ['research', 'implement'] });
    expect(onlyVerify).toContain('mcp__cosyee__AgentStart');
    expect(onlyVerify).toContain('verify');
    expect(onlyVerify).not.toMatch(/(?:implement|research): /);

    const noAgents = render({ engine: 'codex', agents: [] });
    expect(noAgents).not.toContain('mcp__cosyee__AgentStart');
    expect(noAgents).not.toMatch(/\b(research|verify|implement)\b/);
  });

  it.each(['codex', 'agy'] as const)('%s 不引导调用已移除的工具', engine => {
    expect(render({ engine })).not.toMatch(/PlanMode|计划模式|方案卡/);
  });
});
