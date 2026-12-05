// issues.json 版本迁移：v1（身份键 target|kind|标题）→ v2（对象|上报点 id|去重键，带 point 字段）。纯函数，备份与写回由 IssueStore.load 负责。
import { LEGACY_POINT, type EvolveIssue, type IssueStatus } from '@cosyee/shared';
import { kindOfPoint, pointOfKind } from './points.js';

export const ISSUES_VERSION = 2;

const HITS_MAX = 200;
const EVIDENCE_MAX = 5;
const MISS_TITLE_PREFIX = '知识库未命中：';
/** 数值越大越「活跃」；合并时状态取较活跃的一个 */
const STATUS_RANK: Record<IssueStatus, number> = { open: 5, verifying: 4, watching: 3, resolved: 2, ignored: 1, archived: 0 };

export interface MigrateResult {
  issues: EvolveIssue[];
  /** 因新 key 冲突而并入别的记录的条数（新条数 + merged = 旧条数） */
  merged: number;
  /** 迁移后各 point 的条数 */
  counts: Record<string, number>;
  /** 合并等需要留痕的情况 */
  log: string[];
}

/** 旧记录归到哪个上报点；归不进任何点的返回 legacy */
export function pointOfOldIssue(i: Pick<EvolveIssue, 'kind' | 'target' | 'source'>): string {
  const byKind = i.kind === 'kb_miss' ? null : pointOfKind(i.kind);
  if (byKind) return byKind;
  if (i.source === 'scan' || (i.target.startsWith('memory:') && i.kind === 'other')) return 'sys.memory_backlog';
  if (i.kind === 'kb_miss') return 'hello.miss';
  return LEGACY_POINT;
}

/** 去重键各段取标题的哪一部分：hello.miss 取去掉固定前缀的查询词，其余点取标题 */
function dedupeText(point: string, title: string): string {
  return point === 'hello.miss' && title.startsWith(MISS_TITLE_PREFIX) ? title.slice(MISS_TITLE_PREFIX.length) : title;
}

function mergeInto(into: EvolveIssue, other: EvolveIssue): void {
  // 调用方保证 into 的状态不比 other 更不活跃，状态相关字段（status / changeId / fixCommit …）沿用 into
  into.count += other.count;
  into.firstAt = Math.min(into.firstAt, other.firstAt);
  into.lastAt = Math.max(into.lastAt, other.lastAt);
  into.severe = into.severe || other.severe;
  into.hits = [...(into.hits ?? []), ...(other.hits ?? [])].sort((a, b) => a - b).slice(-HITS_MAX);
  into.evidence = [...into.evidence, ...other.evidence].sort((a, b) => a.at - b.at).slice(-EVIDENCE_MAX);
  if (other.history?.length) into.history = [...(into.history ?? []), ...other.history].sort((a, b) => a.at - b.at);
  if (!into.suggestion && other.suggestion) into.suggestion = other.suggestion;
}

/**
 * 迁移全部旧记录。能映射的按新规则重算 key（保留状态、changeId、history、fixCommit、hits、evidence）；
 * 映射不了的归 legacy 并归档（原状态记在 legacyStatus）；新 key 冲突的合并。
 */
export function migrateIssues(old: EvolveIssue[], normalizeTitle: (s: string) => string): MigrateResult {
  const out = new Map<string, EvolveIssue>();
  const log: string[] = [];
  let merged = 0;
  for (const src of old) {
    const issue = structuredClone(src);
    // 更早的临时迁移：hello miss 曾记成 doc_mismatch
    if (issue.kind === 'doc_mismatch' && issue.target.startsWith('hello:') && issue.title.startsWith(MISS_TITLE_PREFIX)) issue.kind = 'kb_miss';
    const point = pointOfOldIssue(issue);
    issue.point = point;
    if (point === LEGACY_POINT) {
      issue.key = `${issue.target}|${LEGACY_POINT}|${issue.kind}|${normalizeTitle(issue.title)}`;
      if (issue.status !== 'archived') {
        issue.legacyStatus = issue.status;
        issue.status = 'archived';
      } else if (!issue.legacyStatus) {
        issue.legacyStatus = 'archived';
      }
      delete issue.verifyUntil;
      delete issue.watchBase;
      delete issue.watchedAt;
    } else {
      issue.kind = kindOfPoint(point) as EvolveIssue['kind'];
      issue.key = `${issue.target}|${point}|${normalizeTitle(dedupeText(point, issue.title))}`;
    }
    const exist = out.get(issue.key);
    if (!exist) {
      out.set(issue.key, issue);
      continue;
    }
    // 保持较活跃者为主记录
    const [main, other] = STATUS_RANK[issue.status] > STATUS_RANK[exist.status] ? [issue, exist] : [exist, issue];
    mergeInto(main, other);
    out.set(issue.key, main);
    merged++;
    log.push(`合并 ${other.id}(${other.status}, ${other.count}次) → ${main.id}(${main.status})：${issue.key}`);
  }
  const issues = [...out.values()];
  const counts: Record<string, number> = {};
  for (const i of issues) counts[i.point] = (counts[i.point] ?? 0) + 1;
  return { issues, merged, counts, log };
}
