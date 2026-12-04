// 子代理报告末尾固定段落的解析：「## 问题反馈」与「## 知识库不符」（纯函数，供 EvolveService.reportJobResult 用）
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { encodeCwd } from '../paths.js';

/** 单份报告最多取几条，免得一份长报告刷满问题库 */
export const MAX_FEEDBACK_ITEMS = 5;

export interface FeedbackItem {
  /** 方括号里写的对象（原样）；省略时为 undefined，由调用方归到执行的子代理 */
  target?: string;
  title: string;
}

/** 取出以 `## <title>` 开头的段落正文（到下一个同级或更高级标题为止）；没有该段时返回 null。容忍 formatHandback 的缩进 */
export function sectionBody(text: string, title: string): string | null {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const head = new RegExp(`^[ \\t]*##[ \\t]+${title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[ \\t]*$`);
  const start = lines.findIndex((l) => head.test(l));
  if (start < 0) return null;
  const body: string[] = [];
  for (const l of lines.slice(start + 1)) {
    if (/^[ \t]*#{1,2}[ \t]+\S/.test(l)) break;
    body.push(l);
  }
  return body.join('\n');
}

/** 列表项正文（去掉 `-` / `*` / `1.` 前缀）；非列表行返回 null */
function bulletText(line: string): string | null {
  const m = /^[ \t]*(?:[-*+]|\d+[.)])[ \t]+(.+)$/.exec(line);
  return m ? m[1].trim() : null;
}

/** 解析「## 问题反馈」：每行 `- [对象] 问题`，对象可省略；「无」之类的占位行跳过 */
export function parseFeedbackSection(text: string): FeedbackItem[] {
  const body = sectionBody(text, '问题反馈');
  if (body === null) return [];
  const out: FeedbackItem[] = [];
  for (const line of body.split('\n')) {
    const item = bulletText(line);
    if (!item) continue;
    const m = /^[[【]\s*([^\]】]+?)\s*[\]】]\s*[:：]?\s*(.*)$/.exec(item);
    const target = m ? m[1].replace(/^`|`$/g, '').trim() : undefined;
    const title = (m ? m[2] : item).trim();
    if (!title || /^(?:无|没有|暂无|none|n\/a)[。.]?$/i.test(title)) continue;
    out.push({ ...(target ? { target } : {}), title });
    if (out.length >= MAX_FEEDBACK_ITEMS) break;
  }
  return out;
}

/** 解析「## 知识库不符」：列表项各算一条；没有列表项时整段正文（压成一行）算一条 */
export function parseHelloMismatchSection(text: string): string[] {
  const body = sectionBody(text, '知识库不符');
  if (body === null) return [];
  const bullets = body
    .split('\n')
    .map(bulletText)
    .filter((t): t is string => !!t && !/^(?:无|没有|暂无|none)[。.]?$/i.test(t));
  if (bullets.length) return bullets.slice(0, MAX_FEEDBACK_ITEMS);
  const flat = body.replace(/\s+/g, ' ').trim();
  return flat ? [flat] : [];
}

/** 与 hello CLI 的 normalizeDir 一致：绝对路径、去尾部分隔符、Windows 盘符大写 */
function normalizeDir(p: string): string {
  let r = path.resolve(p);
  const root = path.parse(r).root;
  if (r.length > root.length) r = r.replace(/[\\/]+$/, '');
  if (process.platform === 'win32' && /^[a-z]:/.test(r)) r = r[0]!.toUpperCase() + r.slice(1);
  return r;
}

function gitOut(args: string[], cwd: string): string | null {
  try {
    const r = spawnSync('git', args, { cwd, encoding: 'utf8', timeout: 3000, windowsHide: true });
    if (r.error || r.status !== 0) return null;
    return (r.stdout || '').trim() || null;
  } catch {
    return null;
  }
}

/** 任务 cwd 所在仓库主根目录的 wsKey（与 hello CLI 的 resolveWorkspace 同法：worktree 归到主仓库）；cwd 不存在时返回 null */
export function helloWsKeyOf(cwd: string): string | null {
  if (!cwd || !fs.existsSync(cwd)) return null;
  const top = gitOut(['rev-parse', '--show-toplevel'], cwd);
  if (!top) return encodeCwd(normalizeDir(cwd));
  const common =
    gitOut(['rev-parse', '--path-format=absolute', '--git-common-dir'], cwd) ?? gitOut(['rev-parse', '--git-common-dir'], cwd);
  const root = common ? path.dirname(path.resolve(cwd, common)) : top;
  return encodeCwd(normalizeDir(root));
}
