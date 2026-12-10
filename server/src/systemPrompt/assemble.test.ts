import { describe, expect, it } from 'vitest';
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
