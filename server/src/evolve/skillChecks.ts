// Skill 结构检查（程序判定项，by: 'program'），对照官方 skill-creator best-practices：
// 1. name 格式（≤64、小写字母数字连字符、不含保留词 anthropic/claude、无 XML 标签）
// 2. description 非空、按类型字数分档、无 XML 标签
// 3. SKILL.md 正文按类型字数分档
// references/ 下每个文本文件超过档位上限时警示。
// 4. 引用只深一层（SKILL.md 引用的 md 不再引用其它本地 md）
// 5. 超过 100 行的引用文件开头带目录
// 6. 路径用正斜杠（无反斜杠相对路径）
// 7. 脚本放在 scripts/
// 8. MCP 工具写全名（启发式）
// 9. 至少 3 个用例
import { SKILL_TYPE_LIMITS, type SkillPattern, type EvolveSkillSpec, type SkillCheck } from '@cosyee/shared';
import { countChars } from './budget.js';
import { skillDescription, splitFrontmatter } from './structure.js';

const XML_TAG_RE = /<\/?[a-zA-Z][a-zA-Z0-9_-]*(?:\s[^>]*)?>/;
const RESERVED_NAME_RE = /anthropic|claude/i;
const VALID_NAME_RE = /^[a-z0-9-]+$/;
const TEMPLATE_VAR_RE = /^\{\{[A-Z0-9_]+\}\}$/;
const SCRIPT_EXT_RE = /\.(?:py|js|mjs|cjs|ts|sh|ps1|bat|cmd)$/i;

function parseFrontmatterName(text: string): string {
  const { front } = splitFrontmatter(text);
  if (!front) return '';
  for (const line of front.split(/\r?\n/)) {
    const m = /^name\s*:\s*(.+?)\s*$/.exec(line);
    if (m) {
      const v = m[1]!.trim();
      const q = /^(["'])([\s\S]*)\1$/.exec(v);
      return (q ? q[2]! : v).trim();
    }
  }
  return '';
}

/** 去掉代码围栏内容，保留非围栏行 */
function stripFencedCode(text: string): string {
  const out: string[] = [];
  let fence: string | null = null;
  for (const line of text.split(/\r?\n/)) {
    const f = /^\s*(```+|~~~+)/.exec(line);
    if (f) {
      if (fence === null) fence = f[1]![0]!;
      else if (f[1]![0] === fence) fence = null;
      continue;
    }
    if (fence === null) out.push(line);
  }
  return out.join('\n');
}

/** 提取 markdown 正文中引用的本地 .md 相对路径（过滤 http/https 与锚点） */
function extractLocalMdRefs(text: string): string[] {
  const clean = stripFencedCode(text);
  const refs = new Set<string>();
  // [label](path.md) 或 [label](path.md#sec)
  const linkRe = /\[[^\]]*\]\(([^)\s]+?\.md)(?:#[^)]*)?\)/gi;
  let m: RegExpExecArray | null;
  while ((m = linkRe.exec(clean))) {
    const p = m[1]!.replace(/^\.\//, '');
    if (!/^https?:\/\//i.test(p) && !p.startsWith('/')) refs.add(p);
  }
  // 反引号内直接写 references/xxx.md 等
  const tickRe = /`([a-zA-Z0-9_./-]+\.md)`/g;
  while ((m = tickRe.exec(clean))) {
    const p = m[1]!.replace(/^\.\//, '');
    if (!/^https?:\/\//i.test(p) && !p.startsWith('/') && p !== 'SKILL.md') refs.add(p);
  }
  return [...refs];
}

function hasTocAtTop(text: string): boolean {
  const { body } = splitFrontmatter(text);
  const headLines = body.split(/\r?\n/).slice(0, 40);
  const head = headLines.join('\n');
  if (/^#{1,4}\s+(?:目录|contents|table of contents|toc)(?:\s|$)/im.test(head)) return true;
  const anchorLinks = head.match(/\[[^\]]+\]\(#[^)]+\)/g);
  return (anchorLinks?.length ?? 0) >= 3;
}

/** 反斜杠相对路径检测：匹配 markdown 链接或常见子目录反斜杠路径（排除正则转义与盘符示例） */
const BACKSLASH_LINK_RE = /\]\(([^)\s]*\\[^)\s]*)\)/;
const BACKSLASH_REL_RE = /(?:^|[\s`('"])((?:references|scripts|assets|docs|agents|\.\.?)\\[A-Za-z0-9_.-]+(?:\\[A-Za-z0-9_.-]+)*)/;

function findBackslashPath(text: string): string | null {
  const clean = stripFencedCode(text);
  for (const line of clean.split(/\r?\n/)) {
    const lm = BACKSLASH_LINK_RE.exec(line);
    if (lm) return lm[1]!;
    const rm = BACKSLASH_REL_RE.exec(line);
    if (rm) return rm[1]!;
  }
  return null;
}

const MCP_TOKEN_RE = /\bmcp__[a-zA-Z0-9_-]+\b/g;
const MCP_FULL_SINGLE_RE = /^mcp__[a-zA-Z0-9-]+__[a-zA-Z0-9_-]+$/;
const MCP_MENTION_LINE_RE = /\bMCP\b/i;
const SHORT_TOOL_TICK_RE = /`([a-z][a-z0-9_]{2,})`/g;

function checkMcpNames(mdFiles: [string, string][]): SkillCheck {
  let fullCount = 0;
  for (const [file, content] of mdFiles) {
    const clean = stripFencedCode(content);
    const tokens = clean.match(MCP_TOKEN_RE) ?? [];
    for (const tok of tokens) {
      if (MCP_FULL_SINGLE_RE.test(tok)) {
        fullCount++;
      } else {
        return {
          id: 'mcp_full_name',
          rule: 'MCP 工具写全名',
          by: 'program',
          ok: false,
          value: `发现不完整的 MCP 工具名: ${tok}`,
          file,
        };
      }
    }

    // 2. 提到 MCP 工具的同一行里出现未带 mcp__ 前缀的下划线工具名（如 `delegate_send`、`create_issue`）
    for (const line of clean.split(/\r?\n/)) {
      if (!MCP_MENTION_LINE_RE.test(line)) continue;
      SHORT_TOOL_TICK_RE.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = SHORT_TOOL_TICK_RE.exec(line))) {
        const name = m[1]!;
        if (name.startsWith('mcp__')) continue;
        if (name.includes('_')) {
          return {
            id: 'mcp_full_name',
            rule: 'MCP 工具写全名',
            by: 'program',
            ok: false,
            value: `MCP 工具可能未写全名: ${name}（应为 mcp__<server>__<tool>）`,
            file,
          };
        }
      }
    }
  }
  return {
    id: 'mcp_full_name',
    rule: 'MCP 工具写全名',
    by: 'program',
    ok: true,
    value: fullCount > 0 ? `已写全名（${fullCount} 处）` : '未引用 MCP 工具',
  };
}

export interface RunSkillChecksInput {
  /** skill 目录下的有效文件（相对 skill 根目录，正斜杠 → 文本内容；二进制文件可传空串以便检查 scripts/ 位置） */
  files: Record<string, string>;
  /** state 中已准备的测试用例数 */
  casesCount: number;
  type?: SkillPattern;
  spec?: EvolveSkillSpec | null;
}

/** 运行全部程序判定的结构检查（10 项） */
export function runSkillChecks(input: RunSkillChecksInput): SkillCheck[] {
  const { files, casesCount } = input;
  const skillMd = files['SKILL.md'] ?? '';
  const checks: SkillCheck[] = [];

  // 1. name 格式
  const name = parseFrontmatterName(skillMd);
  if (TEMPLATE_VAR_RE.test(name)) {
    checks.push({ id: 'name_format', rule: 'name 格式规范', by: 'program', ok: true, value: `模板变量 ${name}`, file: 'SKILL.md' });
  } else {
    const reasons: string[] = [];
    if (!name) reasons.push('缺少 name');
    else {
      if (countChars(name) > 64) reasons.push(`超过 64 字符（${countChars(name)}）`);
      if (XML_TAG_RE.test(name)) reasons.push('含 XML 标签');
      if (!VALID_NAME_RE.test(name)) reasons.push('须仅含小写字母、数字和连字符');
      if (RESERVED_NAME_RE.test(name)) reasons.push('含保留词 anthropic/claude');
    }
    checks.push({
      id: 'name_format',
      rule: 'name 格式规范',
      by: 'program',
      ok: reasons.length === 0,
      value: reasons.length === 0 ? name : `${name || '（空）'}：${reasons.join('，')}`,
      file: 'SKILL.md',
    });
  }

  // 2. description 非空、无 XML 标签，按警示与拒绝线判定
  const desc = skillDescription(skillMd);
  const descLen = countChars(desc);
  const type = input.type ?? 'single';
  const limits = SKILL_TYPE_LIMITS[type];
  const descWarn = input.spec?.descriptionMax ?? limits.descWarn;
  const descReject = input.spec?.descriptionReject ?? limits.descReject;
  const bodyWarn = input.spec?.skillMdMax ?? limits.bodyWarn;
  const bodyReject = input.spec?.skillMdReject ?? limits.bodyReject;
  const refWarn = input.spec?.referenceMax ?? limits.refWarn;
  const descReasons: string[] = [];
  if (!desc) descReasons.push('为空');
  if (descLen > descReject) descReasons.push(`超过 ${descReject} 字（${descLen}）`);
  if (XML_TAG_RE.test(desc)) descReasons.push('含 XML 标签');
  checks.push({
    id: 'description_valid',
    rule: `description 非空、无 XML、≤${descWarn} 字（超 ${descReject} 字拒绝）`,
    by: 'program',
    ok: descReasons.length ? false : descLen > descWarn ? 'warn' : true,
    value: descReasons.length === 0 ? `${descLen} 字符` : descReasons.join('，'),
    file: 'SKILL.md',
  });

  // 3. SKILL.md 正文按类型字数分档
  const { body } = splitFrontmatter(skillMd);
  const chars = countChars(body);
  checks.push({
    id: 'body_chars',
    rule: `SKILL.md 正文 ${type} 档，超 ${bodyWarn} 字警示、超 ${bodyReject} 字拒绝`,
    by: 'program',
    ok: chars > bodyReject ? false : chars > bodyWarn ? 'warn' : true,
    value: `${chars} 字（${type} 档 ${bodyWarn}/${bodyReject}）`,
    file: 'SKILL.md',
  });

  const longRefs = Object.entries(files).filter(([f, t]) => f.startsWith('references/') && countChars(t) > refWarn);
  checks.push({
    id: 'ref_chars', rule: `引用文件 ≤${refWarn} 字`, by: 'program', ok: longRefs.length ? 'warn' : true,
    value: longRefs.map(([f, t]) => `${f} ${countChars(t)} 字`).join('，') || '均在上限内',
  });

  // 4. 引用只深一层
  const topRefs = extractLocalMdRefs(skillMd).filter((r) => Object.prototype.hasOwnProperty.call(files, r));
  let nestedHit: { file: string; target: string } | null = null;
  for (const ref of topRefs) {
    const sub = extractLocalMdRefs(files[ref]!).filter((r) => r !== ref && Object.prototype.hasOwnProperty.call(files, r));
    if (sub.length > 0) {
      nestedHit = { file: ref, target: sub[0]! };
      break;
    }
  }
  checks.push({
    id: 'ref_depth',
    rule: '引用只深一层',
    by: 'program',
    ok: nestedHit === null,
    value: nestedHit ? `${nestedHit.file} 引用了 ${nestedHit.target}` : topRefs.length ? `${topRefs.length} 个引用均为一层` : '无外部引用',
    ...(nestedHit ? { file: nestedHit.file } : {}),
  });

  // 5. 超过 100 行的引用文件开头带目录
  const refFiles = Object.keys(files)
    .filter((f) => f !== 'SKILL.md' && f.endsWith('.md'))
    .sort();
  let missingToc: { file: string; lines: number } | null = null;
  let longRefCount = 0;
  for (const rf of refFiles) {
    const lines = files[rf]!.replace(/\r\n/g, '\n').split('\n').length;
    if (lines > 100) {
      longRefCount++;
      if (!hasTocAtTop(files[rf]!)) {
        missingToc = { file: rf, lines };
        break;
      }
    }
  }
  checks.push({
    id: 'ref_toc',
    rule: '超过 100 行的引用带目录',
    by: 'program',
    ok: missingToc === null,
    value: missingToc
      ? `${missingToc.file} ${missingToc.lines} 行无目录`
      : longRefCount > 0
        ? `${longRefCount} 个长引用均带目录`
        : '无超过 100 行的引用',
    ...(missingToc ? { file: missingToc.file } : {}),
  });

  // 6. 路径用正斜杠
  const mdEntries = Object.entries(files)
    .filter(([f]) => f.endsWith('.md'))
    .sort(([a], [b]) => a.localeCompare(b));
  let badSlash: { file: string; sample: string } | null = null;
  for (const [file, content] of mdEntries) {
    const hit = findBackslashPath(content);
    if (hit) {
      badSlash = { file, sample: hit };
      break;
    }
  }
  checks.push({
    id: 'forward_slash_paths',
    rule: '路径使用正斜杠',
    by: 'program',
    ok: badSlash === null,
    value: badSlash ? `发现反斜杠路径: ${badSlash.sample}` : '全部使用正斜杠',
    ...(badSlash ? { file: badSlash.file } : {}),
  });

  // 7. 脚本放在 scripts/
  const scriptFiles = Object.keys(files)
    .filter((f) => SCRIPT_EXT_RE.test(f))
    .sort();
  const misplacedScript = scriptFiles.find((f) => !f.startsWith('scripts/'));
  checks.push({
    id: 'scripts_location',
    rule: '脚本放在 scripts/ 目录',
    by: 'program',
    ok: misplacedScript === undefined,
    value: misplacedScript
      ? `${misplacedScript} 未放在 scripts/`
      : scriptFiles.length > 0
        ? `${scriptFiles.length} 个脚本均在 scripts/`
        : '无脚本文件',
    ...(misplacedScript ? { file: misplacedScript } : {}),
  });

  // 8. MCP 工具写全名
  checks.push(checkMcpNames(mdEntries));

  // 9. 至少 3 个用例
  checks.push({
    id: 'min_cases',
    rule: '至少准备 3 个测试用例',
    by: 'program',
    ok: casesCount >= 3,
    value: `${casesCount} 个用例`,
  });

  return checks;
}
