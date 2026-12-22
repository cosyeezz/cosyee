// 省略部分里值得列出来的行：错误行和结果汇总行。分组写，便于单独增删。

export const errorRules: readonly (readonly [string, RegExp])[] = [
  ['失败标记', /^\s*(?:✗|✖|×|not ok\b|FAIL(?:ED)?\b|--- FAIL|E {2,}assert\b)/],
  ['错误前缀', /\b(?:error|fatal|panic)(?:\[\w+\]|\s+[A-Z]+\d+)?:|^\s*\d+:\d+\s+error\b/i],
  ['日志级别', /\b(?:ERROR|FATAL|CRITICAL)\b|npm ERR!/],
  ['异常名', /\b\w*(?:Error|Exception)\b(?:\s*\[\w+\])?:|^Traceback \(|^\s*Caused by:/],
  ['非零失败数', /\b[1-9]\d* (?:failed|errors?|failures?)\b|\b(?:fail(?:ed|ures?)?|errors?):? [1-9]\d*\b/i],
  ['退出失败', /\b(?:exit(?:ed)?|failed)(?: with)?(?: exit)?(?: code| status):? [1-9]\d*\b/i],
  ['系统报错', /command not found|Segmentation fault|No such file or directory|Permission denied|Access is denied|\b(?:ENOENT|EACCES|ECONNREFUSED|ETIMEDOUT)\b/i],
  ['中文', /(?:错误|失败|异常)[:：]|(?:执行|编译|构建|测试|连接)失败/],
];

export const summaryRules: readonly (readonly [string, RegExp])[] = [
  ['vitest / jest', /^\s*(?:Test Files|Test Suites|Tests|Snapshots):?\s+.*\b\d+ (?:passed|failed|skipped|todo|total|written|obsolete)\b/],
  ['node --test', /^\s*(?:#|ℹ) (?:tests|suites|pass|fail|cancelled|skipped|todo) \d+\s*$/],
  ['pytest', /^=+ .*\b\d+ (?:passed|failed|errors?|skipped|deselected|xfailed|xpassed|warnings?)\b.* in [\d.]+s/],
  ['cargo', /^test result: (?:ok|FAILED)\./],
  ['go', /^(?:ok|FAIL|---)\s+\S+\s+(?:[\d.]+s|\(cached\)|\[build failed\])/],
  ['tsc', /^Found \d+ errors?\b/],
  ['eslint', /^\s*✖ \d+ problems?\b/],
  ['构建', /^\s*(?:BUILD (?:SUCCESS(?:FUL)?|FAILED|FAILURE)\b|Build succeeded\b|\d+ (?:Warning|Error)\(s\)|Tests run: \d+)/],
  ['包管理', /^\s*(?:added|removed|changed|up to date)\b.*\b\d+ packages?\b/],
  ['中文', /^\s*(?:总计|合计|共计|汇总)[:： ]?.*\d/],
];

/** 只看每行前这么多字符 */
export const SCAN_CHARS = 2_000;

const firstMatch = (rules: typeof errorRules, text: string) => {
  for (const [, rule] of rules) {
    const at = text.search(rule);
    if (at >= 0) return at;
  }
  return -1;
};

/** 命中返回类别和位置，没命中返回 null */
export function keyLine(line: string): { kind: 'summary' | 'error'; at: number } | null {
  const text = line.length > SCAN_CHARS ? line.slice(0, SCAN_CHARS) : line;
  let at = firstMatch(summaryRules, text);
  if (at >= 0) return { kind: 'summary', at };
  at = firstMatch(errorRules, text);
  return at >= 0 ? { kind: 'error', at } : null;
}
