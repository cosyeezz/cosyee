// 某个对象自己的上报：待处理问题行（展开看证据，可忽略 / 标为已解决 / 改层级）。
// Skill 页与 Prompt 页各自把问题归到所属对象下展示，「问题」页仍是全部对象的汇总。
import { useState } from 'react';
import type { EvolveIssue, IssueLayer, IssueStatus } from '@cosyee/shared';
import { api } from '../../core/api';
import { IssueRow } from './IssueRow';
import { byLastAt } from './model';

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

export interface TargetIssuesProps {
  /** null = 读取中 */
  issues: EvolveIssue[] | null;
  /** 状态 / 层级改动成功后通知上层重拉 */
  onChanged: () => void;
  onJump: (sessionId: string) => void;
  onNotice: (msg: string) => void;
  emptyText?: string;
}

export function TargetIssues({ issues, onChanged, onJump, onNotice, emptyText }: TargetIssuesProps) {
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState<Set<string>>(new Set());
  const [local, setLocal] = useState<Record<string, EvolveIssue | null>>({});

  const mark = (id: string, on: boolean) => setBusy((s) => { const n = new Set(s); if (on) n.add(id); else n.delete(id); return n; });
  const setStatus = async (issue: EvolveIssue, next: IssueStatus) => {
    mark(issue.id, true);
    try {
      await api.evolveUpdateIssue(issue.id, { status: next });
      setLocal((m) => ({ ...m, [issue.id]: null }));
      onNotice(next === 'ignored' ? '已忽略' : next === 'resolved' ? '已标为已解决' : '已重新打开');
      onChanged();
    } catch (e) {
      onNotice(`操作失败：${errText(e)}`);
    } finally {
      mark(issue.id, false);
    }
  };
  const setLayer = async (issue: EvolveIssue, layer: IssueLayer) => {
    mark(issue.id, true);
    try {
      const r = await api.evolveUpdateIssue(issue.id, { layer });
      setLocal((m) => ({ ...m, [issue.id]: r && typeof r === 'object' && 'id' in r ? r : { ...issue, layer } }));
    } catch (e) {
      onNotice(`操作失败：${errText(e)}`);
    } finally {
      mark(issue.id, false);
    }
  };

  if (issues === null) return <div className="cz-evolve-dim cz-evolve-tissues__empty">读取中…</div>;
  const rows = issues
    .map((i) => (i.id in local ? local[i.id] : i))
    .filter((i): i is EvolveIssue => !!i)
    .sort(byLastAt);
  if (rows.length === 0) {
    return <div className="cz-evolve-dim cz-evolve-tissues__empty">{emptyText ?? '没有待处理的上报。'}</div>;
  }
  return (
    <div className="cz-evolve__issues cz-evolve-tissues">
      {rows.map((item) => (
        <IssueRow
          key={item.id}
          issue={item}
          expanded={expanded.has(item.id)}
          busy={busy.has(item.id)}
          onToggle={() => setExpanded((s) => { const n = new Set(s); if (n.has(item.id)) n.delete(item.id); else n.add(item.id); return n; })}
          onStatus={(s) => void setStatus(item, s)}
          onLayer={(l) => void setLayer(item, l)}
          onJump={onJump}
          onNotice={onNotice}
        />
      ))}
    </div>
  );
}
