import fs from 'node:fs';
import type { R5FactId } from './rules.ts';
import type { ArchitectureScanResult, RefKind } from './scanner.ts';

export interface R1Exception {
  from: string;
  to: string;
  kind: RefKind;
  count?: number;
  reason: string;
}

export interface R2Exception {
  file: string;
  count: number;
  reason: string;
}

export interface R3Exception {
  from: string;
  to: string;
  kind: RefKind;
  reason: string;
}

export interface R4Exception {
  file: string;
  count: number;
  reason: string;
}

export interface R5Exception {
  fact: R5FactId;
  file: string;
  count: number;
  reason: string;
}

export interface R6Exception {
  file: string;
  reason: string;
}

export interface ArchitectureExceptions {
  R1: R1Exception[];
  R2: R2Exception[];
  R3: R3Exception[];
  R4: R4Exception[];
  R4L: R4Exception[];
  R5: R5Exception[];
  R6: R6Exception[];
}

export interface RuleDiff {
  rule: keyof ArchitectureExceptions;
  added: string[];
  stale: string[];
}

const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

export function sortExceptions(ex: ArchitectureExceptions): ArchitectureExceptions {
  return {
    R1: [...ex.R1].sort((a, b) => cmp(a.from, b.from) || cmp(a.to, b.to) || cmp(a.kind, b.kind)),
    R2: [...ex.R2].sort((a, b) => cmp(a.file, b.file)),
    R3: [...ex.R3].sort((a, b) => cmp(a.from, b.from) || cmp(a.to, b.to) || cmp(a.kind, b.kind)),
    R4: [...ex.R4].sort((a, b) => cmp(a.file, b.file)),
    R4L: [...ex.R4L].sort((a, b) => cmp(a.file, b.file)),
    R5: [...ex.R5].sort((a, b) => cmp(a.fact, b.fact) || cmp(a.file, b.file)),
    R6: [...ex.R6].sort((a, b) => cmp(a.file, b.file)),
  };
}

export function loadExceptions(filePath: string): ArchitectureExceptions {
  const raw = JSON.parse(fs.readFileSync(filePath, 'utf8')) as ArchitectureExceptions;
  return raw;
}

export function saveExceptions(filePath: string, ex: ArchitectureExceptions): void {
  fs.writeFileSync(filePath, JSON.stringify(sortExceptions(ex), null, 2) + '\n', 'utf8');
}

function r1Key(e: { from: string; to: string; kind: RefKind }): string {
  return `${e.from} -> ${e.to} [${e.kind}]`;
}

function r5Key(e: { fact: R5FactId; file: string }): string {
  return `${e.fact} :: ${e.file}`;
}

export function compareRuleR1(scan: ArchitectureScanResult, ex: ArchitectureExceptions): RuleDiff {
  const actual = new Map<string, { from: string; to: string; kind: RefKind; lines: number[] }>();
  for (const h of scan.r1) {
    const k = r1Key(h);
    const cur = actual.get(k);
    if (cur) cur.lines.push(h.line);
    else actual.set(k, { from: h.from, to: h.to, kind: h.kind, lines: [h.line] });
  }
  const expected = new Map<string, R1Exception>();
  for (const e of ex.R1) expected.set(r1Key(e), e);

  const added: string[] = [];
  const stale: string[] = [];

  for (const [k, act] of [...actual].sort((a, b) => cmp(a[0], b[0]))) {
    const exp = expected.get(k);
    const expCount = exp ? (exp.count ?? 1) : 0;
    if (!exp || act.lines.length > expCount) {
      const lineStr = act.lines.join(',');
      added.push(
        `[R1] ${act.from}:${lineStr} [${act.kind}] 引用了 ${act.to}（实际 ${act.lines.length} 次，清单 ${expCount} 次）。` +
        `请将通用逻辑下沉到 server/src/engine/ 或通过接口注入，禁止 engine/adapters 与 engine/runtime 反向依赖业务层。`,
      );
    } else if (act.lines.length < expCount) {
      stale.push(
        `[R1] ${k} 实际已减少到 ${act.lines.length} 次（清单为 ${expCount} 次），请从 exceptions.json 缩减。`,
      );
    }
  }
  for (const [k] of [...expected].sort((a, b) => cmp(a[0], b[0]))) {
    if (!actual.has(k)) {
      stale.push(`[R1] ${k} 已不再越界，请从 exceptions.json 删除该条目。`);
    }
  }
  return { rule: 'R1', added, stale };
}

export function compareRuleR2(scan: ArchitectureScanResult, ex: ArchitectureExceptions): RuleDiff {
  const actual = new Map<string, { line: number; snippet: string }[]>();
  for (const h of scan.r2) {
    const list = actual.get(h.file) ?? [];
    list.push({ line: h.line, snippet: h.snippet });
    actual.set(h.file, list);
  }
  const expected = new Map<string, R2Exception>(ex.R2.map(e => [e.file, e]));

  const added: string[] = [];
  const stale: string[] = [];

  for (const [file, hits] of [...actual].sort((a, b) => cmp(a[0], b[0]))) {
    const exp = expected.get(file);
    const expCount = exp?.count ?? 0;
    if (hits.length > expCount) {
      const samples = hits.map(h => `:${h.line} (${h.snippet})`).join('; ');
      added.push(
        `[R2] ${file} 存在 ${hits.length} 处 SessionKind 判断（清单允许 ${expCount} 处）：${samples}。` +
        `请改用 SessionSpec 属性（persistence/policy/launch/origin/visibility）表达行为，不在运行层或适配器按 kind 分支。`,
      );
    } else if (hits.length < expCount) {
      stale.push(`[R2] ${file} 实际已减少到 ${hits.length} 处（清单为 ${expCount} 处），请从 exceptions.json 缩减。`);
    }
  }
  for (const [file] of [...expected].sort((a, b) => cmp(a[0], b[0]))) {
    if (!actual.has(file)) {
      stale.push(`[R2] ${file} 已无 SessionKind 判断，请从 exceptions.json 删除该条目。`);
    }
  }
  return { rule: 'R2', added, stale };
}

export function compareRuleR3(scan: ArchitectureScanResult, ex: ArchitectureExceptions): RuleDiff {
  const actual = new Map<string, { from: string; to: string; kind: RefKind; lines: number[] }>();
  for (const h of scan.r3) {
    const k = r1Key(h);
    const cur = actual.get(k);
    if (cur) cur.lines.push(h.line);
    else actual.set(k, { from: h.from, to: h.to, kind: h.kind, lines: [h.line] });
  }
  const expected = new Map<string, R3Exception>(ex.R3.map(e => [r1Key(e), e]));

  const added: string[] = [];
  const stale: string[] = [];

  for (const [k, act] of [...actual].sort((a, b) => cmp(a[0], b[0]))) {
    if (!expected.has(k)) {
      added.push(
        `[R3] ${act.from}:${act.lines.join(',')} [${act.kind}] 直接引用了 ${act.to}。` +
        `HTTP/WS/路由入口不得直接引用转录模块 session/transcripts.ts 或引擎存储，请通过会话查询/编排层调用。`,
      );
    }
  }
  for (const [k] of [...expected].sort((a, b) => cmp(a[0], b[0]))) {
    if (!actual.has(k)) {
      stale.push(`[R3] ${k} 已不再越界，请从 exceptions.json 删除该条目。`);
    }
  }
  return { rule: 'R3', added, stale };
}

export function compareRuleR4(scan: ArchitectureScanResult, ex: ArchitectureExceptions, rule: 'R4' | 'R4L' = 'R4'): RuleDiff {
  const actual = new Map<string, { line: number; snippet: string }[]>();
  for (const h of rule === 'R4' ? scan.r4 : scan.r4l) {
    const list = actual.get(h.file) ?? [];
    list.push({ line: h.line, snippet: h.snippet });
    actual.set(h.file, list);
  }
  const expected = new Map<string, R4Exception>(ex[rule].map(e => [e.file, e]));

  const added = rule === 'R4' ? [...scan.r4DevImports] : [];
  const stale: string[] = [];

  for (const [file, hits] of [...actual].sort((a, b) => cmp(a[0], b[0]))) {
    const expCount = expected.get(file)?.count ?? 0;
    if (hits.length > expCount) {
      const samples = hits.slice(0, 5).map(h => `:${h.line} (${h.snippet})`).join('; ');
      added.push(
        `[${rule}] ${file} 按引擎名字面量判断次数增加：实际 ${hits.length} 次，清单 ${expCount} 次（示例：${samples}）。` +
        `请改查引擎能力声明或登记表，不要新增按引擎名硬编码的分支。`,
      );
    } else if (hits.length < expCount) {
      stale.push(`[${rule}] ${file} 引擎名判断已减少到 ${hits.length} 次（清单为 ${expCount} 次），请从 exceptions.json 缩减。`);
    }
  }
  for (const [file] of [...expected].sort((a, b) => cmp(a[0], b[0]))) {
    if (!actual.has(file)) {
      stale.push(`[${rule}] ${file} 已无引擎名判断，请从 exceptions.json 删除该条目。`);
    }
  }
  return { rule, added, stale };
}

export function compareRuleR5(scan: ArchitectureScanResult, ex: ArchitectureExceptions): RuleDiff {
  const actual = new Map<string, { fact: R5FactId; file: string; hits: { line: number; snippet: string }[] }>();
  for (const h of scan.r5) {
    const k = r5Key(h);
    const cur = actual.get(k);
    if (cur) cur.hits.push({ line: h.line, snippet: h.snippet });
    else actual.set(k, { fact: h.fact, file: h.file, hits: [{ line: h.line, snippet: h.snippet }] });
  }
  const expected = new Map<string, R5Exception>(ex.R5.map(e => [r5Key(e), e]));

  const added: string[] = [];
  const stale: string[] = [];

  for (const [k, act] of [...actual].sort((a, b) => cmp(a[0], b[0]))) {
    const expCount = expected.get(k)?.count ?? 0;
    if (act.hits.length > expCount) {
      const samples = act.hits.slice(0, 5).map(h => `:${h.line} (${h.snippet})`).join('; ');
      added.push(
        `[R5:${act.fact}] ${act.file} 新增非独占写入点：实际 ${act.hits.length} 处，清单 ${expCount} 处（示例：${samples}）。` +
        `同一事实只能由对应写入口写入，请改调对应模块而非直接写文件或库表。`,
      );
    } else if (act.hits.length < expCount) {
      stale.push(`[R5:${act.fact}] ${act.file} 写入点已减少到 ${act.hits.length} 处（清单为 ${expCount} 处），请从 exceptions.json 缩减。`);
    }
  }
  for (const [k, e] of [...expected].sort((a, b) => cmp(a[0], b[0]))) {
    if (!actual.has(k)) {
      stale.push(`[R5:${e.fact}] ${e.file} 已无越界写入点，请从 exceptions.json 删除该条目。`);
    }
  }
  return { rule: 'R5', added, stale };
}

export function compareRuleR6(scan: ArchitectureScanResult, ex: ArchitectureExceptions): RuleDiff {
  const actualSet = new Set(scan.r6);
  const expectedSet = new Set(ex.R6.map(e => e.file));

  const added: string[] = [];
  const stale: string[] = [];

  for (const file of [...actualSet].sort()) {
    if (!expectedSet.has(file)) {
      added.push(
        `[R6] ${file} 从生产入口不可达。请接入生产入口、删除死代码，或在测试工具命名/目录规范下归类。`,
      );
    }
  }
  for (const file of [...expectedSet].sort()) {
    if (!actualSet.has(file)) {
      stale.push(`[R6] ${file} 已可达或已删除，请从 exceptions.json 删除该条目。`);
    }
  }
  return { rule: 'R6', added, stale };
}

export function compareAllRules(scan: ArchitectureScanResult, ex: ArchitectureExceptions): RuleDiff[] {
  return [
    compareRuleR1(scan, ex),
    compareRuleR2(scan, ex),
    compareRuleR3(scan, ex),
    compareRuleR4(scan, ex),
    compareRuleR4(scan, ex, 'R4L'),
    compareRuleR5(scan, ex),
    compareRuleR6(scan, ex),
  ];
}

/**
 * 尝试按当前扫描结果缩减例外清单（只许减少，不许增加）。
 * 若存在任何新增越界，返回 `{ ok: false, added }` 且不修改清单。
 */
export function shrinkExceptions(
  scan: ArchitectureScanResult,
  current: ArchitectureExceptions,
): { ok: true; next: ArchitectureExceptions; changed: boolean; summary: string[] } | { ok: false; added: string[] } {
  const diffs = compareAllRules(scan, current);
  const added = diffs.flatMap(d => d.added);
  if (added.length > 0) return { ok: false, added };

  const summary: string[] = [];

  // R1
  const r1Counts = new Map<string, number>();
  for (const h of scan.r1) r1Counts.set(r1Key(h), (r1Counts.get(r1Key(h)) ?? 0) + 1);
  const nextR1: R1Exception[] = [];
  for (const e of current.R1) {
    const k = r1Key(e);
    const c = r1Counts.get(k) ?? 0;
    const prev = e.count ?? 1;
    if (c === 0) {
      summary.push(`R1 删除 ${k}`);
    } else {
      if (c < prev) summary.push(`R1 缩减 ${k}: ${prev} -> ${c}`);
      nextR1.push(c === 1 ? { from: e.from, to: e.to, kind: e.kind, reason: e.reason } : { ...e, count: c });
    }
  }

  // R2
  const r2Counts = new Map<string, number>();
  for (const h of scan.r2) r2Counts.set(h.file, (r2Counts.get(h.file) ?? 0) + 1);
  const nextR2: R2Exception[] = [];
  for (const e of current.R2) {
    const c = r2Counts.get(e.file) ?? 0;
    if (c === 0) summary.push(`R2 删除 ${e.file}`);
    else {
      if (c < e.count) summary.push(`R2 缩减 ${e.file}: ${e.count} -> ${c}`);
      nextR2.push({ ...e, count: c });
    }
  }

  // R3
  const r3Keys = new Set(scan.r3.map(r1Key));
  const nextR3: R3Exception[] = [];
  for (const e of current.R3) {
    const k = r1Key(e);
    if (!r3Keys.has(k)) summary.push(`R3 删除 ${k}`);
    else nextR3.push(e);
  }

  function shrinkR4(rule: 'R4' | 'R4L') {
    const counts = new Map<string, number>();
    for (const h of rule === 'R4' ? scan.r4 : scan.r4l) counts.set(h.file, (counts.get(h.file) ?? 0) + 1);
    const next: R4Exception[] = [];
    for (const e of current[rule]) {
      const count = counts.get(e.file) ?? 0;
      if (!count) summary.push(`${rule} 删除 ${e.file}`);
      else {
        if (count < e.count) summary.push(`${rule} 缩减 ${e.file}: ${e.count} -> ${count}`);
        next.push({ ...e, count });
      }
    }
    return next;
  }
  const nextR4 = shrinkR4('R4');
  const nextR4L = shrinkR4('R4L');

  // R5
  const r5Counts = new Map<string, number>();
  for (const h of scan.r5) r5Counts.set(r5Key(h), (r5Counts.get(r5Key(h)) ?? 0) + 1);
  const nextR5: R5Exception[] = [];
  for (const e of current.R5) {
    const c = r5Counts.get(r5Key(e)) ?? 0;
    if (c === 0) summary.push(`R5 删除 ${e.fact} :: ${e.file}`);
    else {
      if (c < e.count) summary.push(`R5 缩减 ${e.fact} :: ${e.file}: ${e.count} -> ${c}`);
      nextR5.push({ ...e, count: c });
    }
  }

  // R6
  const r6Set = new Set(scan.r6);
  const nextR6: R6Exception[] = [];
  for (const e of current.R6) {
    if (!r6Set.has(e.file)) summary.push(`R6 删除 ${e.file}`);
    else nextR6.push(e);
  }

  const next = sortExceptions({ R1: nextR1, R2: nextR2, R3: nextR3, R4: nextR4, R4L: nextR4L, R5: nextR5, R6: nextR6 });
  return { ok: true, next, changed: summary.length > 0, summary };
}

export function formatRuleDiff(diff: RuleDiff): string {
  const lines: string[] = [];
  if (diff.added.length > 0) {
    lines.push(`新增越界（${diff.added.length} 项）：`);
    for (const a of diff.added) lines.push(`  - ${a}`);
  }
  if (diff.stale.length > 0) {
    lines.push(`清单过期条目（${diff.stale.length} 项，请运行 npx tsx server/src/architecture/shrink.ts 缩减）：`);
    for (const s of diff.stale) lines.push(`  - ${s}`);
  }
  return lines.join('\n');
}
