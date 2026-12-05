// skill 对象的结构度量（纯函数）：description / SKILL.md 总量 / 按 `##` 切分的每节 / references 单文件 / 硬性规则条数。
// 全部是软上限：超限只标记（overLimits），不拒绝写入。有 spec 的用 spec 上限，没有的用全局默认（出厂 ×1.15、规则 +3）。
import type { EvolveMetric, EvolveOverLimit, EvolveSkillSpec, EvolveSkillStructure } from '@cosyee/shared';
import { budgetLimits, countChars, countRules, skillTokenOverLimits, type SkillTokenBudget } from './budget.js';

export const PREAMBLE_NAME = '（前言）';

const metric = (actual: number, limit: number | undefined): EvolveMetric => ({
  actual,
  ...(limit !== undefined ? { limit } : {}),
  over: limit !== undefined && actual > limit,
});

/** frontmatter 与正文拆开；没有 frontmatter 时 front 为 null */
function splitFrontmatter(text: string): { front: string | null; body: string } {
  const m = /^---\n([\s\S]*?)\n---[ \t]*(?:\n|$)/.exec(text);
  if (!m) return { front: null, body: text };
  return { front: m[1]!, body: text.slice(m[0].length) };
}

/** 取 frontmatter 的 description：支持单行（可带引号）、续行缩进和 `>` / `|` 块标量 */
export function skillDescription(text: string): string {
  const { front } = splitFrontmatter(text);
  if (front === null) return '';
  const lines = front.split('\n');
  const i = lines.findIndex((l) => /^description\s*:/.test(l));
  if (i < 0) return '';
  const first = lines[i]!.replace(/^description\s*:\s*/, '');
  const cont: string[] = [];
  for (let j = i + 1; j < lines.length && /^[ \t]/.test(lines[j]!); j++) cont.push(lines[j]!.trim());
  let value: string;
  if (/^[>|][+-]?\s*$/.test(first)) value = cont.join(first.startsWith('|') ? '\n' : ' ');
  else value = [first.trim(), ...cont].filter(Boolean).join(' ');
  const q = /^(["'])([\s\S]*)\1$/.exec(value.trim());
  return (q ? q[2]! : value).trim();
}

/** 按 `##` 二级标题切分正文（忽略代码围栏内的 `##`）；第一个 `##` 之前非空内容记为「（前言）」 */
export function splitSections(text: string): { name: string; text: string }[] {
  const { body } = splitFrontmatter(text);
  const out: { name: string; lines: string[] }[] = [{ name: PREAMBLE_NAME, lines: [] }];
  let fence: string | null = null;
  for (const line of body.split('\n')) {
    const f = /^\s*(```+|~~~+)/.exec(line);
    if (f) {
      if (fence === null) fence = f[1]![0]!;
      else if (f[1]![0] === fence) fence = null;
    }
    const h = fence === null ? /^##\s+(.+?)\s*#*\s*$/.exec(line) : null;
    if (h) out.push({ name: h[1]!, lines: [line] });
    else out[out.length - 1]!.lines.push(line);
  }
  return out.map((s) => ({ name: s.name, text: s.lines.join('\n').trim() })).filter((s, i) => i > 0 || s.text);
}

export interface AnalyzeInput {
  target: string;
  /** 相对 skill 根目录的路径 → 内容（SKILL.md、references/*.md 等） */
  files: Record<string, string>;
  spec: EvolveSkillSpec | null;
  /** 出厂 SKILL.md 原文（无 spec 时用来算全局默认上限；自装 skill 没有） */
  factorySkillMd?: string;
  /** 内置 skill 的 token 上限（软） */
  tokenBudget?: SkillTokenBudget;
}

/** 计算 skill 的各项实际值、上限与超限项 */
export function analyzeSkill(input: AnalyzeInput): EvolveSkillStructure {
  const { spec, files } = input;
  const skillMd = files['SKILL.md'] ?? '';
  const def = input.factorySkillMd !== undefined ? budgetLimits(input.factorySkillMd) : null;

  const description = metric(countChars(skillDescription(skillMd)), spec?.descriptionMax);
  const total = metric(countChars(skillMd), spec ? spec.skillMdMax : def?.chars);
  const sections = splitSections(skillMd).map((s) => ({ name: s.name, ...metric(countChars(s.text), spec?.sectionMax) }));
  const references = Object.keys(files)
    .filter((f) => f.startsWith('references/') && f.endsWith('.md'))
    .sort()
    .map((file) => ({ file, ...metric(countChars(files[file]!), spec?.referenceMax) }));
  const hardRules = metric(countRules(skillMd), spec ? spec.hardRuleMax : def?.rules);

  const overLimits: EvolveOverLimit[] = [];
  const push = (item: string, m: EvolveMetric): void => {
    if (m.over && m.limit !== undefined) overLimits.push({ item, actual: m.actual, limit: m.limit });
  };
  push('description', description);
  push('SKILL.md 字数', total);
  for (const s of sections) push(`## ${s.name}`, s);
  for (const r of references) push(r.file, r);
  push('硬性规则条数', hardRules);
  if (input.tokenBudget) overLimits.push(...skillTokenOverLimits(input.tokenBudget, files));

  return {
    target: input.target,
    hasSpec: spec !== null,
    ...(spec ? { specType: spec.type, conditionalRatio: spec.conditionalRatio } : {}),
    description,
    skillMd: total,
    sections,
    references,
    hardRules,
    overLimits,
  };
}
