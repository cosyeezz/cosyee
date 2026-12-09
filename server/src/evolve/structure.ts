// skill 对象的结构度量（纯函数）：description / SKILL.md 正文 / 按 `##` 切分的每节 / references 单文件 / 硬性规则条数。
// description 和正文分别记录警示线和拒绝线；spec 可覆盖对应类型的默认值。
import { SKILL_TYPE_LIMITS } from '@cosyee/shared';
import type { EvolveMetric, EvolveOverLimit, EvolveSkillSpec, EvolveSkillStructure } from '@cosyee/shared';
import { budgetLimits, countChars, countRules } from './budget.js';

export const PREAMBLE_NAME = '（前言）';

const metric = (actual: number, limit: number | undefined): EvolveMetric => ({
  actual,
  ...(limit !== undefined ? { limit } : {}),
  over: limit !== undefined && actual > limit,
});

/** frontmatter 与正文拆开；没有 frontmatter 时 front 为 null */
export function splitFrontmatter(text: string): { front: string | null; body: string } {
  const m = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text);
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
  /** 出厂 SKILL.md 原文（用来计算默认硬性规则数上限；自装 skill 没有） */
  factorySkillMd?: string;
}

/** 计算 skill 的各项实际值、上限与超限项 */
export function analyzeSkill(input: AnalyzeInput): EvolveSkillStructure {
  const { spec, files } = input;
  const skillMd = files['SKILL.md'] ?? '';
  const def = input.factorySkillMd !== undefined ? budgetLimits(input.factorySkillMd) : null;

  const limits = SKILL_TYPE_LIMITS[spec?.type ?? 'single'];
  const description = { ...metric(countChars(skillDescription(skillMd)), spec?.descriptionMax ?? limits.descWarn), rejectLimit: spec?.descriptionReject ?? limits.descReject };
  const total = { ...metric(countChars(splitFrontmatter(skillMd).body), spec?.skillMdMax ?? limits.bodyWarn), rejectLimit: spec?.skillMdReject ?? limits.bodyReject };
  const sections = splitSections(skillMd).map((s) => ({ name: s.name, ...metric(countChars(s.text), spec?.sectionMax) }));
  const references = Object.keys(files)
    .filter((f) => f.startsWith('references/'))
    .sort()
    .map((file) => ({ file, ...metric(countChars(files[file]!), spec?.referenceMax ?? limits.refWarn) }));
  const hardRules = metric(countRules(skillMd), spec?.hardRuleMax ?? def?.rules);

  const overLimits: EvolveOverLimit[] = [];
  const push = (item: string, m: EvolveMetric): void => {
    if (m.over && m.limit !== undefined) overLimits.push({ item, actual: m.actual, limit: m.limit });
  };
  push('description', description);
  push('SKILL.md 字数', total);
  for (const s of sections) push(`## ${s.name}`, s);
  for (const r of references) push(r.file, r);
  push('硬性规则条数', hardRules);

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
