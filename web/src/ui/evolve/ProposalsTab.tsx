// 待审批页：evolve 会话提交的修改方案，逐条给结论（采纳 / 改后采纳 / 观察 / 转代码 / 拒绝），提交后结论发回原会话。
import { useCallback, useEffect, useRef, useState } from 'react';
import { PROPOSAL_VERDICTS, type EvolveProposal, type ProposalDecision, type ProposalItem, type ProposalVerdict } from '@cosyee/shared';
import { api } from '../../core/api';
import { Icon } from '../icons/Icon';
import { Chevron, Reveal } from '../context/Fold';
import { formatRelativeTime } from '../sidebar/formatTime';
import { Badge, Button, Card, Chip, SegmentedControl, TextField, type BadgeVariant } from '../kit';
import { DiffView } from './DiffView';
import './EvolveTabs.css';

export const VERDICT_TEXT: Record<ProposalVerdict, string> = {
  adopt: '采纳',
  adopt_modified: '改后采纳',
  watch: '观察',
  to_code: '转代码',
  reject: '拒绝',
};
const VERDICT_BADGE: Record<ProposalVerdict, BadgeVariant> = {
  adopt: 'ok',
  adopt_modified: 'ok',
  watch: 'warn',
  to_code: 'neutral',
  reject: 'danger',
};
const DELIVERED_TEXT: Record<'ok' | 'not_found' | 'bad_cwd' | 'error', string> = {
  ok: '已发回原会话',
  not_found: '原会话不存在，结论已保存',
  bad_cwd: '结论已保存，发回会话失败',
  error: '结论已保存，发回会话失败',
};
const EVIDENCE_LABEL: [keyof ProposalItem['evidence'], string][] = [
  ['diff', '改动'],
  ['rules', '规则'],
  ['migration', '迁移'],
  ['rendered', '渲染结果'],
];

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

function Evidence({ item }: { item: ProposalItem }) {
  const [open, setOpen] = useState(false);
  const parts = EVIDENCE_LABEL.filter(([k]) => !!item.evidence[k]);
  if (parts.length === 0) return null;
  return (
    <div className="cz-evolve-evidence">
      <button type="button" className="cz-evolve-evidence__btn" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        <Chevron open={open} size={13} />
        证据
      </button>
      <Reveal open={open}>
        <div className="cz-evolve-evidence__body">
          {parts.map(([k, label]) => (
            <div key={k} className="cz-evolve-evidence__part">
              <div className="cz-evolve-block__k">{label}</div>
              {k === 'diff' ? <DiffView diff={item.evidence.diff!} /> : <pre className="cz-evolve-evidence__pre">{item.evidence[k]}</pre>}
            </div>
          ))}
        </div>
      </Reveal>
    </div>
  );
}

function ProposalCard({
  proposal,
  label,
  primary,
  onJump,
  onNotice,
  onDecided,
}: {
  proposal: EvolveProposal;
  label: string;
  /** 本卡的「提交结论」用 primary（多张卡时只有第一张未提交的卡） */
  primary: boolean;
  onJump: (sessionId: string) => void;
  onNotice: (msg: string) => void;
  onDecided: () => void;
}) {
  const resolved = proposal.status === 'resolved';
  const [verdicts, setVerdicts] = useState<Record<string, ProposalVerdict | undefined>>(() =>
    Object.fromEntries(proposal.items.map((i) => [i.id, i.verdict])),
  );
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);

  const total = proposal.items.length;
  const chosen = proposal.items.filter((i) => verdicts[i.id]).length;
  const decisionOf = (id: string) => proposal.decisions.find((d) => d.itemId === id);

  const submit = async () => {
    const decisions: ProposalDecision[] = proposal.items.map((i) => {
      const v = verdicts[i.id]!;
      const note = notes[i.id]?.trim();
      return { itemId: i.id, verdict: v, ...(note ? { note } : {}) };
    });
    setBusy(true);
    try {
      const r = await api.evolveDecide(proposal.id, decisions);
      if (!alive.current) return;
      onNotice(DELIVERED_TEXT[r.delivered] ?? DELIVERED_TEXT.error);
      onDecided();
    } catch (e) {
      if (alive.current) onNotice(`提交失败：${errText(e)}`);
    } finally {
      if (alive.current) setBusy(false);
    }
  };

  const [first, ...rest] = proposal.summary;
  return (
    <Card variant="raised" className="cz-evolve-proposal">
      <div className="cz-evolve-proposal__head">
        <strong className="cz-evolve-proposal__target" title={proposal.target}>{label}</strong>
        <Badge>{total} 条</Badge>
        <span className="cz-evolve-dim">{formatRelativeTime(resolved ? proposal.resolvedAt ?? proposal.createdAt : proposal.createdAt)}</span>
        <span className="cz-evolve-change__sp" />
        <Button variant="ghost" size="sm" onClick={() => onJump(proposal.sessionId)}>打开会话</Button>
      </div>
      {first && (
        <div className="cz-evolve-proposal__sum">
          <div className="cz-evolve-proposal__sum1">{first}</div>
          {rest.slice(0, 2).map((l, i) => <div key={i} className="cz-evolve-proposal__sum2">{l}</div>)}
        </div>
      )}
      <div className="cz-evolve-proposal__items">
        {proposal.items.map((item) => {
          const d = decisionOf(item.id);
          const cur = verdicts[item.id];
          return (
            <div className="cz-evolve-pitem" key={item.id}>
              <div className="cz-evolve-pitem__title">{item.title}</div>
              {resolved ? (
                <div className="cz-evolve-pitem__done">
                  {d ? <Badge variant={VERDICT_BADGE[d.verdict]}>{VERDICT_TEXT[d.verdict]}</Badge> : <Badge>未处理</Badge>}
                  {d?.note && <span className="cz-evolve-pitem__note">{d.note}</span>}
                </div>
              ) : (
                <>
                  <div className="cz-evolve-chips" role="radiogroup" aria-label={`${item.title} 的结论`}>
                    {PROPOSAL_VERDICTS.map((v) => (
                      <Chip
                        key={v}
                        size="sm"
                        role="radio"
                        aria-pressed={undefined}
                        aria-checked={cur === v}
                        selected={cur === v}
                        disabled={busy}
                        onClick={() => setVerdicts((s) => ({ ...s, [item.id]: v }))}
                      >
                        {VERDICT_TEXT[v]}
                      </Chip>
                    ))}
                  </div>
                  {cur === 'adopt_modified' && (
                    <TextField
                      size="sm"
                      placeholder="说明改成什么样再采纳"
                      aria-label={`${item.title} 的修改说明`}
                      value={notes[item.id] ?? ''}
                      disabled={busy}
                      onChange={(e) => setNotes((s) => ({ ...s, [item.id]: e.target.value }))}
                    />
                  )}
                </>
              )}
              <Evidence item={item} />
            </div>
          );
        })}
      </div>
      {!resolved && (
        <div className="cz-evolve-proposal__foot">
          <Button
            variant="ghost"
            size="sm"
            disabled={busy}
            onClick={() => setVerdicts(Object.fromEntries(proposal.items.map((i) => [i.id, 'adopt' as ProposalVerdict])))}
          >
            全部采纳
          </Button>
          <Button
            variant={primary ? 'primary' : 'neutral'}
            disabled={chosen < total}
            loading={busy}
            title={chosen < total ? '每一条都给出结论后才能提交' : undefined}
            onClick={() => void submit()}
          >
            提交结论 {chosen}/{total}
          </Button>
        </div>
      )}
    </Card>
  );
}

export interface ProposalsTabProps {
  /** 待处理的方案（面板进入与服务端推送时拉取）；null = 读取中 */
  pending: EvolveProposal[] | null;
  error: string | null;
  /** 头部刷新按钮的信号 */
  kick: number;
  rev: number;
  label: (target: string) => string;
  onJump: (sessionId: string) => void;
  onNotice: (msg: string) => void;
  /** 提交结论后：面板重拉待处理数量与列表 */
  onChanged: () => void;
}

export function ProposalsTab({ pending, error, kick, rev, label, onJump, onNotice, onChanged }: ProposalsTabProps) {
  const [mode, setMode] = useState<'pending' | 'resolved'>('pending');
  const [resolved, setResolved] = useState<EvolveProposal[] | null>(null);
  const [resErr, setResErr] = useState<string | null>(null);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);

  const loadResolved = useCallback(() => {
    api.evolveProposals('resolved').then(
      (r) => { if (alive.current && r && Array.isArray(r.proposals)) { setResolved(r.proposals); setResErr(null); } },
      (e) => { if (alive.current) setResErr(errText(e)); },
    );
  }, []);
  useEffect(() => {
    if (mode === 'resolved') loadResolved();
  }, [mode, kick, rev, loadResolved]);

  const list = mode === 'pending' ? pending : resolved;
  const err = mode === 'pending' ? error : resErr;
  const sorted = [...(list ?? [])].sort((a, b) => (mode === 'pending' ? b.createdAt - a.createdAt : (b.resolvedAt ?? b.createdAt) - (a.resolvedAt ?? a.createdAt)));

  return (
    <div className="cz-evolve__scroll cz-evolve-proposals">
      <div className="cz-evolve-proposals__bar">
        <SegmentedControl
          size="sm"
          aria-label="审批状态"
          value={mode}
          onChange={setMode}
          items={[
            { value: 'pending', label: `待处理${pending && pending.length > 0 ? ` ${pending.length}` : ''}` },
            { value: 'resolved', label: '已处理' },
          ]}
        />
      </div>
      {err && list === null && (
        <div className="cz-evolve-state is-error" role="alert">
          <Icon name="alert" size={18} />
          <div className="cz-evolve-state__title">暂时读不到待审批列表</div>
          <div className="cz-evolve-state__desc">{err}</div>
        </div>
      )}
      {list === null && !err && <div className="cz-evolve-state" aria-busy="true"><div className="cz-evolve-state__desc">读取中…</div></div>}
      {list !== null && sorted.length === 0 && (
        mode === 'pending' ? (
          <div className="cz-evolve-state">
            <div className="cz-evolve-state__title">没有待审批的改动</div>
            <div className="cz-evolve-state__desc">evolve 会话提出的修改方案会出现在这里；逐条给出结论后，结果会发回原会话继续执行。</div>
          </div>
        ) : (
          <div className="cz-evolve-state"><div className="cz-evolve-state__title">还没有已处理的方案</div></div>
        )
      )}
      <div className="cz-evolve-proposals__list">
        {sorted.map((p, i) => (
          <ProposalCard
            key={p.id}
            proposal={p}
            label={label(p.target)}
            primary={mode === 'pending' && i === 0}
            onJump={onJump}
            onNotice={onNotice}
            onDecided={onChanged}
          />
        ))}
      </div>
    </div>
  );
}
