import fs from 'node:fs';
import path from 'node:path';
import { visibleSkills, type SkillScope } from '../../systemPrompt/assemble.js';
import { CONFIRM_INTENT_TOOL, type CosyeeMcpExtraTool } from '../../delegate/mcp.js';
import { splitFrontmatter } from '../../skillsDisk.js';
import type { Json } from '../../transcript.js';
import { PLAN_APPROVED_NOTE } from '../../claude/notices.js';
import { documentText } from '../../capabilities/bridge.js';
import type { CardRequest, CardResult } from './core.js';

export interface KitCardHost {
  openCard(card: CardRequest): Promise<CardResult>;
  enterPlanMode(): Promise<void>;
}

const string = { type: 'string', minLength: 1 };
const questions = {
  type: 'array', minItems: 1, maxItems: 4,
  items: {
    type: 'object', required: ['question', 'header', 'options', 'multiSelect'],
    properties: {
      question: string, header: string, multiSelect: { type: 'boolean' },
      options: {
        type: 'array', minItems: 2, maxItems: 4,
        items: {
          type: 'object', required: ['label', 'description'],
          properties: { label: string, description: string, preview: string },
        },
      },
    },
  },
};

const nonempty = (v: unknown) => typeof v === 'string' && v.trim().length > 0;
const text = (value: string) => ({ content: [{ type: 'text', text: value }] });

/** record_decision 成功文案，与 cc 主会话一致。 */
export const decisionText = (count: number, replace: boolean) =>
  replace ? `已整理为 ${count} 条。` : `已记录 ${count} 条。接着写回复，不必提及记录。`;

/** 卡片结果转成与 cc 主会话一致的工具结果文案。 */
export function cardText(kind: CardRequest['kind'], result: Exclude<CardResult, { pending: true }>): string {
  if ('outcome' in result) {
    if (result.outcome === 'confirmed') return 'confirmed：用户确认，按以上理解执行。';
    if (result.outcome === 'timeout') return 'timeout：倒计时结束用户未反馈，按以上理解执行。';
    if (result.outcome === 'corrected') return `corrected：用户纠正如下，按纠正执行：\n${result.text}`;
    return 'cancelled：本轮已中断。';
  }
  if (result.behavior === 'deny') return result.message;
  if (kind === 'plan') return PLAN_APPROVED_NOTE;
  const answers = (result.updatedInput.answers ?? {}) as Record<string, string>;
  const pairs = Object.entries(answers).map(([q, a]) => `"${q}"="${a}"`).join(', ');
  return `User has answered your questions: ${pairs}. You can now continue with the user's answers in mind.`;
}

export function kitTools(host: KitCardHost, scope: () => SkillScope, immediate: boolean): CosyeeMcpExtraTool[] {
  // immediate 时宿主只等待卡片创建，负责在下轮注入最终结果。
  async function card(request: CardRequest) {
    const result = await host.openCard({ ...request, deferred: immediate });
    if ('pending' in result) return text('已提交，等待用户回应，结果会在下一轮送达。请结束本轮。');
    return text(cardText(request.kind, result));
  }

  return [
    {
      def: {
        name: 'Skill', description: '按清单中的完整名称读取技能正文。',
        inputSchema: { type: 'object', properties: { skill: string, args: { type: 'string' } }, required: ['skill'] },
      },
      async call(args) {
        const active = scope();
        if (active.capabilities) return text(documentText(active.capabilities, args));
        const skill = visibleSkills(active).find((s) => s.name === args.skill);
        if (!skill) throw new Error('技能不存在或未启用');
        const { body } = splitFrontmatter(fs.readFileSync(path.join(skill.dir, 'SKILL.md'), 'utf8'));
        const dir = skill.dir.replaceAll('\\', '/');
        return text('Base directory for this skill: ' + dir + '\n\n' + body.replace(/\$\{(?:CLAUDE_)?SKILL_DIR\}/g, () => dir));
      },
    },
    {
      def: { name: 'EnterPlanMode', description: '进入计划模式。', inputSchema: { type: 'object', properties: {} } },
      async call() {
        await host.enterPlanMode();
        return text('已进入计划模式。');
      },
    },
    {
      def: {
        name: 'ExitPlanMode', description: '提交完整方案供用户审批。',
        inputSchema: { type: 'object', properties: { plan: string, planFilePath: string }, required: ['plan'] },
      },
      async call(args, { toolUseId }) {
        if (!nonempty(args.plan)) throw new Error('缺少方案正文');
        return card({ toolUseId, kind: 'plan', input: { ...args, plan: args.plan } });
      },
    },
    {
      def: {
        name: 'AskUserQuestion', description: '向用户提出一个或多个选择题。',
        inputSchema: { type: 'object', properties: { questions }, required: ['questions'] },
      },
      async call(args, { toolUseId }) {
        const qs = args.questions;
        if (!Array.isArray(qs) || !qs.length || qs.length > 4 || !qs.every((q) =>
          nonempty(q?.question) && nonempty(q.header) && typeof q.multiSelect === 'boolean' &&
          Array.isArray(q.options) && q.options.length >= 2 && q.options.length <= 4 &&
          q.options.every((o: Json) => nonempty(o?.label) && nonempty(o.description))
        )) throw new Error('问题或选项格式错误');
        return card({ toolUseId, kind: 'question', input: { ...args, questions: qs } });
      },
    },
    {
      def: CONFIRM_INTENT_TOOL,
      async call(args, { toolUseId }) {
        if (!nonempty(args.understanding)) throw new Error('缺少需求理解');
        return card({ toolUseId, kind: 'intent', understanding: args.understanding });
      },
    },
  ];
}
