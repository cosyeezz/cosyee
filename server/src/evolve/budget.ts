// 提示词防膨胀预算（纯函数）：字数最多比出厂多 15%，硬性规则最多比出厂多 3 条。

/** 字数上限 = 出厂字数的百分之多少（用整数算，避免 100 × 1.15 这类浮点误差） */
const CHAR_LIMIT_PERCENT = 115;
const EXTRA_RULES = 3;

const HARD_RULE_RE = /必须|不要|禁止|不得|务必|一律|切勿|\b(?:must|never|always|do\s+not|don['’]t)\b/i;
const CJK_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}　-〿＀-￯]/gu;

export interface BudgetLimits {
  chars: number;
  rules: number;
}

export interface BudgetResult {
  ok: boolean;
  errors: string[];
  /** after 的字数 */
  chars: number;
  /** after 的硬性规则条数 */
  rules: number;
  limits: BudgetLimits;
}

/** 按 Unicode 码点计字数（含空白） */
export function countChars(text: string): number {
  return [...text].length;
}

/** 含硬性规则词的行数（一行命中多次也只计 1） */
export function countRules(text: string): number {
  return text.split('\n').filter((line) => HARD_RULE_RE.test(line)).length;
}

export function budgetLimits(factory: string): BudgetLimits {
  return {
    chars: Math.ceil((countChars(factory) * CHAR_LIMIT_PERCENT) / 100),
    rules: countRules(factory) + EXTRA_RULES,
  };
}

/** before 已经超限时，只要没有变得更长 / 更多就放行，不让历史超限挡住删减 */
export function checkBudget(input: { factory: string; after: string; before?: string }): BudgetResult {
  const limits = budgetLimits(input.factory);
  const chars = countChars(input.after);
  const rules = countRules(input.after);
  const errors: string[] = [];
  if (chars > limits.chars && !(input.before !== undefined && chars <= countChars(input.before))) {
    errors.push(`字数超出预算：${chars} > ${limits.chars}`);
  }
  if (rules > limits.rules && !(input.before !== undefined && rules <= countRules(input.before))) {
    errors.push(`硬性规则超出预算：${rules} 条 > ${limits.rules} 条`);
  }
  return { ok: errors.length === 0, errors, chars, rules, limits };
}

/** 粗略估算 token：CJK 字符 1 个 token，其余每 4 个字符 1 个 token */
export function estimateTokens(text: string): number {
  const cjk = text.match(CJK_RE)?.length ?? 0;
  return cjk + Math.ceil((countChars(text) - cjk) / 4);
}
