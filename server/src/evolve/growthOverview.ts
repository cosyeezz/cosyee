// 「自成长」页数据：上报点 7/30 天统计、CLI 经验库汇总、growth 知识库文件清单（只读）。
// 经验库与 CLI 执行日志的格式以 cliEnvelope.ts 的运行时为准：<envHome>/notes/<skill>/<对象>.json、<envHome>/trace/<skill>/<日期>.jsonl。
import fs from 'node:fs';
import path from 'node:path';
import type { EvolveGrowthOverview, EvolveIssue, EvolveKnowledgeEntry, EvolveNoteGroup, EvolvePointStat } from '@cosyee/shared';
import { pointHits } from './metrics.js';
import type { PointDecl } from './points.js';

const DAY = 86_400_000;
/** 经验 60 天未验证即失效（与 cliEnvelope 的 noteTtlDays 一致） */
export const NOTE_TTL_DAYS = 60;
const TOP_NOTES = 3;
/** 能写入出厂 growth 的文件名 */
export const GROWTH_FILES: readonly string[] = ['points.json', 'spec.json'];

function readText(file: string): string | null {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

const day2 = (n: number): string => String(n).padStart(2, '0');
const dayStr = (t: number): string => {
  const d = new Date(t);
  return `${d.getFullYear()}-${day2(d.getMonth() + 1)}-${day2(d.getDate())}`;
};

/** 某 skill 的 CLI 执行日志在 [since, ∞) 内的行数；目录不存在为 null（没有来源） */
export function traceUses(home: string, skill: string, since: number, now: number): number | null {
  const dir = path.join(home, 'trace', skill);
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return null;
  }
  const fromDay = dayStr(since);
  let n = 0;
  for (const name of names) {
    if (!/^\d{4}-\d{2}-\d{2}\.jsonl$/.test(name) || name.slice(0, 10) < fromDay) continue;
    const raw = readText(path.join(dir, name));
    if (!raw) continue;
    for (const line of raw.split('\n')) {
      if (!line) continue;
      try {
        const at = (JSON.parse(line) as { at?: unknown }).at;
        if (typeof at === 'number' && at >= since && at <= now) n++;
      } catch {
        /* 跳过坏行 */
      }
    }
  }
  return n;
}

export interface PointStatsInput {
  /** 已纳入成长的对象 */
  included: string[];
  /** 注册表里全部声明 */
  decls: PointDecl[];
  issues: EvolveIssue[];
  now: number;
  home: string;
  /** hello 事件源的窗口统计 */
  helloCounts: (since: number) => Record<string, { hits: number; uses: number }>;
}

/** 对象 id → 其 CLI 日志目录名（skill:cosyee:toolkit → toolkit）；自装 skill 没有日志 */
function skillShortName(target: string): string | null {
  return target.startsWith('skill:cosyee:') ? target.slice('skill:cosyee:'.length) : null;
}

export function pointStats(input: PointStatsInput): EvolvePointStat[] {
  const { now } = input;
  const s7 = now - 7 * DAY;
  const s30 = now - 30 * DAY;
  const h7 = input.helloCounts(s7);
  const h30 = input.helloCounts(s30);
  const out: EvolvePointStat[] = [];
  for (const target of input.included) {
    const short = skillShortName(target);
    const isHello = short === 'hello';
    const t7 = short && !isHello ? traceUses(input.home, short, s7, now) : null;
    const t30 = short && !isHello ? traceUses(input.home, short, s30, now) : null;
    for (const d of input.decls) {
      if (d.owner !== target || d.builtin || d.sys) continue;
      let uses7 = 0;
      let uses30 = 0;
      let usesFrom: EvolvePointStat['usesFrom'] = 'none';
      if (isHello) {
        uses7 = h7['hello.use']?.uses ?? 0;
        uses30 = h30['hello.use']?.uses ?? 0;
        usesFrom = 'hello';
      } else if (t30 !== null) {
        uses7 = t7 ?? 0;
        uses30 = t30;
        usesFrom = 'trace';
      }
      // hello 的命中问题挂在 hello:<wsKey> 下，对象级 pointHits 取不到，改取事件源的命中行，两者取大
      const hits7 = Math.max(pointHits(input.issues, target, d.id, s7), isHello ? (h7[d.id]?.hits ?? 0) : 0);
      const hits30 = Math.max(pointHits(input.issues, target, d.id, s30), isHello ? (h30[d.id]?.hits ?? 0) : 0);
      out.push({ target, point: d.id, trigger: d.trigger, hits7, uses7, hits30, uses30, rate30: uses30 > 0 ? hits30 / uses30 : null, usesFrom });
    }
  }
  return out;
}

interface RawNote {
  verifiedAt?: unknown;
  ok?: unknown;
  fail?: unknown;
  score?: unknown;
  type?: unknown;
  steps?: unknown;
  params?: unknown;
}

/** 与 cliEnvelope.itemValid 同口径：60 天内验证过，且净得分不为负 */
function noteValid(it: RawNote, now: number): boolean {
  if (typeof it.verifiedAt !== 'number') return false;
  if (now - it.verifiedAt > NOTE_TTL_DAYS * DAY) return false;
  const ok = typeof it.ok === 'number' ? it.ok : 0;
  const fail = typeof it.fail === 'number' ? it.fail : 0;
  return ok - fail + 1 >= 0 && (it.score === undefined || (typeof it.score === 'number' && it.score >= 0));
}

function noteText(it: RawNote): string {
  const steps = Array.isArray(it.steps) ? it.steps.filter((x): x is string => typeof x === 'string').join(' → ') : '';
  const type = typeof it.type === 'string' ? it.type : '';
  return (type ? `[${type}] ` : '') + steps;
}

/** 汇总 <home>/notes/<skill>/<对象>.json；没有任何经验的对象不列 */
export function noteGroups(home: string, now: number): EvolveNoteGroup[] {
  const root = path.join(home, 'notes');
  const out: EvolveNoteGroup[] = [];
  let skills: string[];
  try {
    skills = fs.readdirSync(root);
  } catch {
    return out;
  }
  for (const skill of skills.sort()) {
    let files: string[];
    try {
      files = fs.readdirSync(path.join(root, skill)).filter((n) => n.endsWith('.json'));
    } catch {
      continue;
    }
    for (const name of files.sort()) {
      const raw = readText(path.join(root, skill, name));
      if (!raw) continue;
      let doc: { object?: unknown; items?: unknown };
      try {
        doc = JSON.parse(raw) as typeof doc;
      } catch {
        continue;
      }
      const items = Array.isArray(doc.items) ? (doc.items as RawNote[]).filter((x) => x && typeof x === 'object') : [];
      if (!items.length) continue;
      const valid = items.filter((it) => noteValid(it, now));
      const top = valid
        .map((it) => ({ text: noteText(it), score: typeof it.score === 'number' ? it.score : 0, ...(typeof it.verifiedAt === 'number' ? { verifiedAt: it.verifiedAt } : {}) }))
        .sort((a, b) => b.score - a.score || (b.verifiedAt ?? 0) - (a.verifiedAt ?? 0))
        .slice(0, TOP_NOTES);
      out.push({ skill, object: typeof doc.object === 'string' && doc.object ? doc.object : name.slice(0, -5), valid: valid.length, expired: items.length - valid.length, top });
    }
  }
  return out;
}

function listFiles(dir: string | null): string[] {
  if (!dir) return [];
  try {
    return fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isFile()).map((e) => e.name);
  } catch {
    return [];
  }
}

function listDirs(dir: string | null): string[] {
  if (!dir) return [];
  try {
    return fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
  } catch {
    return [];
  }
}

/** growth 层对象目录（出厂 ∪ 用户层）；用户层有覆盖时标 user，内容与出厂不同时标 differs */
export function knowledgeEntries(factoryDir: string | null, userDir: string, decodeDir: (d: string) => string | null): EvolveKnowledgeEntry[] {
  const dirs = [...new Set([...listDirs(factoryDir), ...listDirs(userDir)])].sort();
  const out: EvolveKnowledgeEntry[] = [];
  for (const dir of dirs) {
    const target = decodeDir(dir);
    if (!target) continue;
    const fDir = factoryDir ? path.join(factoryDir, dir) : null;
    const uDir = path.join(userDir, dir);
    const names = [...new Set([...listFiles(fDir), ...listFiles(uDir)])].sort();
    const files: EvolveKnowledgeEntry['files'] = names.map((name) => {
      const uText = readText(path.join(uDir, name));
      const fText = fDir ? readText(path.join(fDir, name)) : null;
      let mtime: number | undefined;
      try {
        mtime = Math.floor(fs.statSync(path.join(uText !== null ? uDir : (fDir as string), name)).mtimeMs);
      } catch {
        /* 无 mtime */
      }
      return { name, user: uText !== null, differs: uText !== null && uText !== fText, ...(mtime !== undefined ? { mtime } : {}) };
    });
    if (files.length) out.push({ target, dir, files });
  }
  return out;
}

export type { EvolveGrowthOverview };
