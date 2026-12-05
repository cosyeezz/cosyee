// 待审批卡片：evolve 会话提交，用户在面板逐条处理，结论发回原会话；
// 存 <dataHome>/evolve/proposals.json（原子写，带 version）。
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  PROPOSAL_VERDICTS,
  type EvolveProposal,
  type EvolveProposalInput,
  type ProposalDecision,
  type ProposalItem,
  type ProposalVerdict,
} from '@cosyee/shared';
import { EvolveValidationError } from './apply.js';

export const PROPOSALS_VERSION = 1;
export const SUMMARY_LINES = 3;
export const SUMMARY_LINE_MAX = 200;
export const ITEMS_MAX = 50;
export const ITEM_TITLE_MAX = 200;
export const EVIDENCE_MAX = 60_000;
export const NOTE_MAX = 2000;
const EVIDENCE_KEYS = ['diff', 'rules', 'migration', 'rendered'] as const;

export const VERDICT_LABEL: Record<ProposalVerdict, string> = {
  adopt: '采纳',
  adopt_modified: '修改后采纳',
  watch: '观察中',
  to_code: '转代码层',
  reject: '拒绝',
};

const isVerdict = (v: unknown): v is ProposalVerdict => typeof v === 'string' && (PROPOSAL_VERDICTS as readonly string[]).includes(v);
const isApproving = (v: ProposalVerdict): boolean => v === 'adopt' || v === 'adopt_modified';

function str(v: unknown, what: string, max: number, errs: string[]): string {
  if (typeof v !== 'string' || !v.trim()) {
    errs.push(`${what} 必须是非空字符串`);
    return '';
  }
  if (v.length > max) errs.push(`${what} 超过 ${max} 字`);
  return v;
}

/** 校验并规范化创建输入；失败抛 EvolveValidationError */
export function validateProposalInput(raw: unknown): EvolveProposalInput {
  const errs: string[] = [];
  const b = (raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
  const sessionId = str(b.sessionId, 'sessionId', 200, errs);
  const target = str(b.target, 'target', 200, errs);
  const summary: string[] = [];
  if (!Array.isArray(b.summary) || b.summary.length < 1 || b.summary.length > SUMMARY_LINES) {
    errs.push(`summary 必须是 1-${SUMMARY_LINES} 行的字符串数组`);
  } else {
    b.summary.forEach((l, i) => summary.push(str(l, `summary[${i}]`, SUMMARY_LINE_MAX, errs)));
  }
  const items: EvolveProposalInput['items'] = [];
  if (!Array.isArray(b.items) || b.items.length < 1 || b.items.length > ITEMS_MAX) {
    errs.push(`items 必须是 1-${ITEMS_MAX} 条的数组`);
  } else {
    const seen = new Set<string>();
    b.items.forEach((it, i) => {
      const o = (it && typeof it === 'object' && !Array.isArray(it) ? it : {}) as Record<string, unknown>;
      const id = str(o.id, `items[${i}].id`, 64, errs);
      if (id && seen.has(id)) errs.push(`items[${i}].id 重复：${id}`);
      seen.add(id);
      const title = str(o.title, `items[${i}].title`, ITEM_TITLE_MAX, errs);
      const evidence: ProposalItem['evidence'] = {};
      if (o.evidence !== undefined) {
        const ev = o.evidence as Record<string, unknown>;
        if (!ev || typeof ev !== 'object' || Array.isArray(ev)) errs.push(`items[${i}].evidence 必须是对象`);
        else {
          for (const k of Object.keys(ev)) {
            if (!(EVIDENCE_KEYS as readonly string[]).includes(k)) errs.push(`items[${i}].evidence.${k} 不是可识别字段`);
          }
          for (const k of EVIDENCE_KEYS) {
            const v = ev[k];
            if (v === undefined) continue;
            if (typeof v !== 'string') errs.push(`items[${i}].evidence.${k} 必须是字符串`);
            else if (v.length > EVIDENCE_MAX) errs.push(`items[${i}].evidence.${k} 超过 ${EVIDENCE_MAX} 字`);
            else evidence[k] = v;
          }
        }
      }
      items.push({ id, title, evidence });
    });
  }
  const issueIds: string[] = [];
  if (b.issueIds !== undefined) {
    if (!Array.isArray(b.issueIds) || b.issueIds.some((x) => typeof x !== 'string' || !x)) errs.push('issueIds 必须是字符串数组');
    else issueIds.push(...(b.issueIds as string[]));
  }
  if (errs.length) throw new EvolveValidationError('待审批卡片不合法', errs);
  return { sessionId, target, summary, items, issueIds };
}

/** 代码内固定模板：处理结论发回原会话的文本；备注是用户输入，原样附在条目后 */
export function renderDecisionMessage(p: EvolveProposal): string {
  const idx = new Map(p.items.map((it, i) => [it.id, i + 1]));
  const parts = p.decisions.map((d) => {
    const n = idx.get(d.itemId);
    const note = d.note ? `（备注：${d.note}）` : '';
    return `#${n ?? d.itemId} ${VERDICT_LABEL[d.verdict]}${note}`;
  });
  const adopted = p.decisions.some((d) => isApproving(d.verdict));
  const tail = adopted ? `采纳的条目请执行 apply，changes.json 里带 proposalId: ${p.id}。` : '没有采纳的条目，无需 apply。';
  return `待审批卡片 ${p.id} 已处理：${parts.join('；')}。${tail}`;
}

/** 结论消息 id：由卡片 id 派生的 UUID，同一卡片重复投递幂等 */
export function decisionMsgId(proposalId: string): string {
  const h = createHash('sha256').update(`proposal:${proposalId}`).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

export class ProposalStore {
  private proposals: EvolveProposal[] = [];

  constructor(
    private readonly file: string,
    private readonly now: () => number = Date.now,
  ) {
    this.load();
  }

  private load(): void {
    try {
      const j = JSON.parse(fs.readFileSync(this.file, 'utf8')) as { version?: number; proposals?: EvolveProposal[] };
      if (j && j.version === PROPOSALS_VERSION && Array.isArray(j.proposals)) this.proposals = j.proposals;
    } catch {
      /* 不存在或损坏：从空开始 */
    }
  }

  private save(): void {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
    try {
      fs.writeFileSync(tmp, JSON.stringify({ version: PROPOSALS_VERSION, proposals: this.proposals }, null, 2));
      fs.renameSync(tmp, this.file);
    } finally {
      fs.rmSync(tmp, { force: true });
    }
  }

  list(status?: 'pending' | 'resolved'): EvolveProposal[] {
    const all = status ? this.proposals.filter((p) => p.status === status) : this.proposals;
    return all.map((p) => structuredClone(p)).sort((a, b) => b.createdAt - a.createdAt);
  }

  get(id: string): EvolveProposal | undefined {
    const p = this.proposals.find((x) => x.id === id);
    return p ? structuredClone(p) : undefined;
  }

  create(raw: unknown): EvolveProposal {
    const input = validateProposalInput(raw);
    const p: EvolveProposal = {
      id: `prop-${this.now().toString(36)}-${randomBytes(3).toString('hex')}`,
      createdAt: this.now(),
      sessionId: input.sessionId,
      target: input.target,
      summary: input.summary,
      items: input.items.map((it) => ({ id: it.id, title: it.title, evidence: it.evidence ?? {} })),
      issueIds: input.issueIds ?? [],
      status: 'pending',
      decisions: [],
    };
    this.proposals.push(p);
    this.save();
    return structuredClone(p);
  }

  /** 逐条结论必须覆盖全部条目、不得重复或引用不存在条目；已处理卡片不可再处理 */
  decide(id: string, raw: unknown): EvolveProposal {
    const p = this.proposals.find((x) => x.id === id);
    if (!p) throw new EvolveValidationError('待审批卡片不存在');
    if (p.status !== 'pending') throw new EvolveValidationError('待审批卡片已处理');
    const errs: string[] = [];
    const list = Array.isArray(raw) ? raw : null;
    if (!list) throw new EvolveValidationError('decisions 必须是数组');
    const out: ProposalDecision[] = [];
    const seen = new Set<string>();
    list.forEach((d, i) => {
      const o = (d && typeof d === 'object' ? d : {}) as Record<string, unknown>;
      if (typeof o.itemId !== 'string' || !p.items.some((it) => it.id === o.itemId)) errs.push(`decisions[${i}].itemId 不存在`);
      else if (seen.has(o.itemId)) errs.push(`decisions[${i}].itemId 重复：${o.itemId}`);
      else seen.add(o.itemId);
      if (!isVerdict(o.verdict)) errs.push(`decisions[${i}].verdict 不合法`);
      if (o.note !== undefined && (typeof o.note !== 'string' || o.note.length > NOTE_MAX)) errs.push(`decisions[${i}].note 必须是不超过 ${NOTE_MAX} 字的字符串`);
      if (errs.length === 0 || typeof o.itemId === 'string') {
        out.push({
          itemId: String(o.itemId),
          verdict: o.verdict as ProposalVerdict,
          ...(typeof o.note === 'string' && o.note ? { note: o.note } : {}),
        });
      }
    });
    for (const it of p.items) if (!seen.has(it.id)) errs.push(`条目 ${it.id} 缺少结论`);
    if (errs.length) throw new EvolveValidationError('处理结论不合法', errs);
    for (const d of out) {
      const it = p.items.find((x) => x.id === d.itemId)!;
      it.verdict = d.verdict;
    }
    p.decisions = out;
    p.status = 'resolved';
    p.resolvedAt = this.now();
    this.save();
    return structuredClone(p);
  }

  /** apply 钩子语义：卡片存在、已处理、target 一致、至少一条采纳 / 修改后采纳 */
  isApproved(proposalId: string, target: string): boolean {
    const p = this.proposals.find((x) => x.id === proposalId);
    return !!p && p.status === 'resolved' && p.target === target && p.decisions.some((d) => isApproving(d.verdict));
  }
}
