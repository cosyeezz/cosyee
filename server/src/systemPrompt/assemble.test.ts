import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { encodeCwd } from '../paths.js';
import { describe, expect, it, vi } from 'vitest';
import { AGY_DELEGATE_SYSTEM_PROMPT } from '../accounts/agy-env.js';
import { buildArgs } from '../claude/runner.js';
import { agentSystemPrompt, BUILTIN_AGENTS } from '../delegate/agents.js';
import { execIssueText, FACTORY_TEXTS, guidanceTemplate, renderGuidance, systemNotesText } from '../delegate/texts.js';
import { readGlobalInjection } from '../hello/global.js';
import { cavemanLine } from '../toolkit/caveman.js';
import {
  assembleDelegatePrompt,
  assembleMainPrompt,
  joinPromptSegments,
  REPLY_PROMPT,
  WORK_PROMPT,
} from './assemble.js';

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

  it('renderGuidance 的 ROUTING 组合：全开 / 只开 research+verify / 全关', () => {
    const all = renderGuidance(tpl, new Set(['research', 'verify', 'implement']));
    expect(all.split('\n')[2]).toBe(
      '- 分派：主动用 mcp__cosyee__delegate；调研派 research，运行检查派 verify，改动派 implement；派 implement 前把 research 的 file:line 结论写进任务；互不依赖的并行。',
    );

    const rv = renderGuidance(tpl, new Set(['research', 'verify']));
    expect(rv.split('\n')[2]).toBe(
      '- 分派：主动用 mcp__cosyee__delegate；调研派 research，运行检查派 verify；互不依赖的并行。',
    );

    const none = renderGuidance(tpl, new Set());
    expect(none.split('\n')[2]).toBe('- 分派：主动用 mcp__cosyee__delegate；互不依赖的并行。');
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
  it('buildArgs 的 --append-system-prompt 逐字等于 joinPromptSegments(assembleMainPrompt(...))', () => {
    const tpl = guidanceTemplate();
    const enabled = new Set(['research', 'verify', 'implement']);
    const global = '【用户偏好】\n- 简洁';
    const peer = '跨机说明';
    const report = execIssueText('main', '/bin/cosyee-evolve');

    const args = buildArgs(
      'sid-1',
      true,
      { model: 'sonnet', effort: 'medium' },
      {},
      {
        delegate: true,
        delegatePrompt: { enabled, template: tpl },
        intentTools: false,
        globalPrompt: global,
        caveman: 'full',
        peerPrompt: peer,
        reportPrompt: report,
      },
    );
    const actual = args[args.indexOf('--append-system-prompt') + 1]!;
    const expected = joinPromptSegments(
      assembleMainPrompt({
        planMode: true,
        intentTools: false,
        delegate: { enabled, template: tpl },
        global,
        caveman: 'full',
        peer,
        report,
      }),
    );
    expect(actual).toBe(expected);

    const deniedArgs = buildArgs(
      'sid-2',
      false,
      { model: 'opus', effort: 'high' },
      { permissions: { deny: ['EnterPlanMode'] } },
      { intentTools: true, caveman: null },
    );
    expect(deniedArgs[deniedArgs.indexOf('--append-system-prompt') + 1]).toBe(
      joinPromptSegments(
        assembleMainPrompt({
          planMode: false,
          intentTools: true,
          delegate: null,
          global: '',
          caveman: null,
          peer: '',
          report: '',
        }),
      ),
    );
  });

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
      source: { kind: 'backend', ref: 'server/src/accounts/agy-env.ts:AGY_DELEGATE_SYSTEM_PROMPT' },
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
- 计划模式：confirm_intent 通过后，凡是要改代码、配置的工作（含修复）直接进入计划模式写方案，方案会保存，丢了上下文也能接着做；几行以内的小改跳过。方案卡倒计时内无反馈会自动执行。不为澄清而进入；方案被打回且还在讨论时，用文字讨论，定了再走一遍 confirm_intent 后重新提交。
- 方案格式：一句目标 → 改动清单表（改什么 / 为什么 / 代价）→ 细节 → 执行交接。
- 留档：对话或执行中出现的信息，压缩后丢了会影响任务的（用户的选择和要求、否决的方案、拿到的 id、实测结论等），当场用 record_decision 用一两句话记下。先记再写回复。

【委派】
你是编排者：理解意图、定方向和验收标准、分派、验收；执行交给子代理。
- 分派：主动用 mcp__cosyee__delegate；调研派 research；互不依赖的并行。
- 任务：一次只问一个问题，写清交付物、验收标准（含性能等非功能要求）、停止条件。
- 自己做：三轮工具调用内能查清的事、几行改动、需要用户拍板的决定；界面相关的活按 ui-design skill 自己做，查代码和截图照样派出去；一开始就看得出要跨模块查的直接派，不等查满三轮。
- 改派：自己查满三轮仍没结论，或用户补充后要跨模块查，立即停手，把已知结论和 file:line 写进任务派出去；「快查完了」不是继续的理由。
- 验收：对照验收标准看汇报和 diff，抽查关键处，不重做；不合格用 delegate_send 在原会话纠正。
- 纠偏：执行中收到用户纠正，先用 delegate_send 转给正在运行的相关子代理。

偏好

跨机

上报"`);
});

it.each(['agy', 'pi', 'codex'] as const)('%s 使用桥工具、可调用技能和当前项目记忆', (engine) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kit-prompt-'));
  vi.stubEnv('CLAUDE_CONFIG_DIR', root);
  try {
    for (const name of ['sample', 'hidden', 'manual']) {
      const dir = path.join(root, 'skills', name);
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
    const kit = engine === 'agy' ? 'mcp_cosyee_' : engine === 'codex' ? 'mcp__cosyee__' : '';
    const prefix = kit || 'mcp__cosyee__';
    for (const tool of ['confirm_intent', 'delegate_send', 'delegate']) expect(prompt).toContain(prefix + tool);
    for (const tool of ['EnterPlanMode', 'ExitPlanMode', 'AskUserQuestion', 'Skill']) expect(prompt).toContain(kit + tool);
    expect(prompt).not.toContain(prefix + 'mcp_');
    if (engine === 'agy') expect(prompt).not.toContain('mcp__cosyee__');
    expect(prompt).toContain('sample 描述-sample');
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
