// 查询词落盘前遮盖像密钥的内容。只是启发式，不保证全部识别。

const rules: readonly (readonly [RegExp, string])[] = [
  [/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*/g, '***'],
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi, '$1 ***'],
  [/\beyJ[A-Za-z0-9_-]{6,}(?:\.[A-Za-z0-9_-]+)*/g, '***'],
  [/\b(?:sk|pk|rk|ghp|gho|ghu|ghs|ghr|github_pat|glpat|xox[abeoprs]|ya29|AIza|AKIA|ASIA|hf|npm|tskey)[-_.]?[A-Za-z0-9._-]{10,}/g, '***'],
  [/(\/\/[^\s/:@]+:)[^\s/@]+@/g, '$1***@'],
  [/((?:password|passwd|pwd|secret|token|api[-_ ]?key|access[-_ ]?key|authorization|cookie|密码|口令|密钥|令牌)["']?(?:\\s[*+]?|\s)*[:=：](?:\\s[*+]?|\s)*["']?)[^\s"',;|)]{3,}/gi, '$1***'],
  [/[\w.+-]+(?:\\?@)[\w-]+(?:\\?\.[\w-]+)+/g, '***'],
];

/** 又长又混着字母和数字的一段，多半是密钥或令牌 */
const LONG = /[A-Za-z0-9+/_=-]{20,}/g;
const looksRandom = (s: string) => /[0-9]/.test(s) && /[A-Za-z]/.test(s) && !/^[a-z]+(?:[-_/][a-z0-9]+)+$/.test(s);

export const QUERY_CHARS = 500;

export function maskQuery(text: string | undefined): string | null {
  if (!text) return null;
  let result = text;
  for (const [rule, to] of rules) result = result.replace(rule, to);
  return result.replace(LONG, s => looksRandom(s) ? '***' : s).slice(0, QUERY_CHARS);
}
