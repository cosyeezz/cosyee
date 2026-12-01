// 拆出文档开头的 YAML frontmatter（--- ... ---），用于预览区顶部键值卡，不进正文。

export interface FrontmatterEntry {
  key: string;
  value: string | string[];
}

export interface ParsedMarkdown {
  entries: FrontmatterEntry[];
  body: string;
}

const FM_RE = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/;
const EMPTY_FM_RE = /^\uFEFF?---[ \t]*\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/;

function unquote(raw: string): string {
  const s = raw.trim();
  if (s.length >= 2) {
    if (s[0] === '"' && s[s.length - 1] === '"') {
      return s.slice(1, -1).replace(/\\(["\\])/g, '$1');
    }
    if (s[0] === "'" && s[s.length - 1] === "'") {
      return s.slice(1, -1).replace(/''/g, "'");
    }
  }
  return s;
}

function parseInlineArray(raw: string): string[] | null {
  const s = raw.trim();
  if (!s.startsWith('[') || !s.endsWith(']')) return null;
  const inner = s.slice(1, -1).trim();
  if (!inner) return [];
  const items: string[] = [];
  let cur = '';
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]!;
    if (quote) {
      if (ch === quote && inner[i - 1] !== '\\') {
        quote = null;
      }
      cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
    } else if (ch === ',') {
      const v = unquote(cur);
      if (v) items.push(v);
      cur = '';
    } else {
      cur += ch;
    }
  }
  const last = unquote(cur);
  if (last) items.push(last);
  return items;
}

function parseYamlLines(raw: string): FrontmatterEntry[] {
  const lines = raw.split(/\r?\n/);
  const entries: FrontmatterEntry[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i]!;
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) {
      i++;
      continue;
    }
    const m = /^([A-Za-z0-9_.\u4e00-\u9fff-]+)\s*:\s*(.*)$/.exec(line);
    if (!m) {
      i++;
      continue;
    }
    const key = m[1]!;
    const rest = m[2]!.trim();
    i++;

    // 块级多行文本（| / > / |- / >-）
    if (/^[|>][-+]?$/.test(rest)) {
      const keepNewlines = rest.startsWith('|');
      const block: string[] = [];
      while (i < lines.length && (/^\s+/.test(lines[i]!) || lines[i]!.trim() === '')) {
        block.push(lines[i]!.trim());
        i++;
      }
      while (block.length && block[block.length - 1] === '') block.pop();
      entries.push({ key, value: block.join(keepNewlines ? '\n' : ' ').trim() });
      continue;
    }

    // 空值：后面可能跟着 YAML 列表项或缩进子行
    if (rest === '') {
      const items: string[] = [];
      const plain: string[] = [];
      while (i < lines.length) {
        const next = lines[i]!;
        if (next.trim() === '') {
          i++;
          continue;
        }
        const itemMatch = /^\s*-\s+(.*)$/.exec(next);
        if (itemMatch) {
          items.push(unquote(itemMatch[1]!));
          i++;
          continue;
        }
        if (/^\s+/.test(next)) {
          plain.push(next.trim());
          i++;
          continue;
        }
        break;
      }
      if (items.length > 0) {
        entries.push({ key, value: items });
      } else {
        entries.push({ key, value: plain.join(' ') });
      }
      continue;
    }

    // 行内数组 [a, b, c]
    const inlineArr = parseInlineArray(rest);
    if (inlineArr) {
      entries.push({ key, value: inlineArr });
      continue;
    }

    // 普通值，合并后续缩进续行
    const parts = [unquote(rest)];
    while (i < lines.length && /^\s+\S/.test(lines[i]!)) {
      const next = lines[i]!.trim();
      if (next.startsWith('- ')) break;
      parts.push(unquote(next));
      i++;
    }
    entries.push({ key, value: parts.join(' ') });
  }

  return entries;
}

export function splitFrontmatter(source: string): ParsedMarkdown {
  const empty = EMPTY_FM_RE.exec(source);
  if (empty) {
    return { entries: [], body: source.slice(empty[0].length) };
  }
  const match = FM_RE.exec(source);
  if (!match) {
    return { entries: [], body: source };
  }
  const entries = parseYamlLines(match[1]!);
  if (entries.length === 0) {
    return { entries: [], body: source };
  }
  return {
    entries,
    body: source.slice(match[0].length),
  };
}
