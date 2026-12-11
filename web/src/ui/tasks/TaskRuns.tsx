// 任务详情里的运行历史：一行一次（状态点 + 时间 + 耗时 + 摘要），点开取完整输出。
// 列表接口里的 output 只有前 2KB，展开时再拉 runs/:id 拿全文；智能体任务带会话链接。
import { useState } from 'react';
import type { ScheduleTaskRun } from '@cosyee/shared';
import { Icon } from '../icons/Icon';
import { Button, StatusDot } from '../kit';
import { STATUS_META, formatDuration, formatWhen } from './taskFormat';

export function TaskRuns({
  runs,
  loading,
  loadDetail,
  onOpenSession,
}: {
  runs: ScheduleTaskRun[] | null;
  loading: boolean;
  loadDetail(runId: string): Promise<ScheduleTaskRun>;
  onOpenSession?: (sessionId: string) => void;
}) {
  const [open, setOpen] = useState<string | null>(null);
  const [full, setFull] = useState<Record<string, string>>({});
  const [failed, setFailed] = useState<Record<string, string>>({});

  if (!runs) {
    return (
      <div className="cz-tasks-runs" aria-busy="true">
        {[0, 1, 2].map((i) => <div key={i} className="ui-skeleton cz-tasks-runs__skel" />)}
      </div>
    );
  }
  if (!runs.length) return <p className="cz-tasks-runs__empty">{loading ? '加载中…' : '还没有运行过'}</p>;

  const toggle = (r: ScheduleTaskRun) => {
    const next = open === r.id ? null : r.id;
    setOpen(next);
    if (next && full[r.id] === undefined) {
      loadDetail(r.id)
        .then((d) => setFull((m) => ({ ...m, [r.id]: d.output ?? '' })))
        .catch((e) => setFailed((m) => ({ ...m, [r.id]: e instanceof Error ? e.message : String(e) })));
    }
  };

  return (
    <ul className="cz-tasks-runs">
      {runs.map((r) => {
        const meta = STATUS_META[r.status];
        const isOpen = open === r.id;
        const out = full[r.id] ?? r.output ?? '';
        return (
          <li key={r.id} className={`cz-tasks-run${isOpen ? ' is-open' : ''}`}>
            <button type="button" className="cz-tasks-run__head" aria-expanded={isOpen} onClick={() => toggle(r)}>
              <StatusDot tone={meta.tone} />
              <span className="cz-tasks-run__when">{formatWhen(r.startedAt)}</span>
              <span className={`cz-tasks-run__status is-${meta.tone}`}>{meta.label}{r.changed ? ' · 有变化' : ''}</span>
              <span className="cz-tasks-run__sum">{r.summary || (r.status === 'running' ? '正在运行…' : '')}</span>
              <span className="cz-tasks-run__dur">{r.endedAt ? formatDuration(r.endedAt - r.startedAt) : ''}</span>
              <Icon name="chevron-down" size={12} />
            </button>
            {isOpen && (
              <div className="cz-tasks-run__body">
                {(r.machine || r.sessionId) && (
                  <div className="cz-tasks-run__meta">
                    {r.machine && <span>在 {r.machine} 上运行</span>}
                    {r.sessionId && onOpenSession && (
                      <Button size="sm" variant="ghost" onClick={() => onOpenSession(r.sessionId!)}>
                        <Icon name="open" size={13} />打开会话
                      </Button>
                    )}
                  </div>
                )}
                {failed[r.id] ? (
                  <p className="cz-tasks-run__fail">取不到完整输出：{failed[r.id]}</p>
                ) : out ? (
                  <pre className="cz-tasks-run__out">{out}</pre>
                ) : (
                  <p className="cz-tasks-runs__empty">{full[r.id] === undefined ? '加载输出…' : '没有输出'}</p>
                )}
              </div>
            )}
          </li>
        );
      })}
    </ul>
  );
}
