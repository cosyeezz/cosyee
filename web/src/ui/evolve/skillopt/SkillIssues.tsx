// Skill 页右列「上报的问题」折叠段：这个 skill 自己的待处理上报（调用后上报、系统信号），就地展开处理。
import { useCallback, useEffect, useRef, useState } from 'react';
import type { EvolveIssue } from '@cosyee/shared';
import { api } from '../../../core/api';
import { Chevron } from '../../context/Fold';
import { isIssueList } from '../model';
import { TargetIssues } from '../TargetIssues';

export interface SkillIssuesProps {
  target: string;
  rev: number;
  kick: number;
  /** 每加一次就展开并滚到这一段（头部「查看问题」按钮用） */
  openNonce: number;
  onJump: (sessionId: string) => void;
  onNotice: (msg: string) => void;
}

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function SkillIssues({ target, rev, kick, openNonce, onJump, onNotice }: SkillIssuesProps) {
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);
  const [all, setAll] = useState<EvolveIssue[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const load = useCallback(() => {
    api.evolveIssues('open').then(
      (r) => {
        if (!alive.current) return;
        if (isIssueList(r)) { setAll(r.issues); setErr(null); } else setErr('返回的数据格式不对');
      },
      (e) => { if (alive.current) setErr(errText(e)); },
    );
  }, []);
  useEffect(() => { load(); }, [load, rev, kick]);

  const mine = all ? all.filter((i) => i.target === target) : null;
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLElement>(null);
  const lastNonce = useRef(openNonce);
  useEffect(() => {
    if (openNonce === lastNonce.current) return;
    lastNonce.current = openNonce;
    setOpen(true);
    requestAnimationFrame(() => ref.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' }));
  }, [openNonce]);

  const n = mine?.length ?? 0;
  return (
    <section ref={ref} className={`so-hist${open ? ' is-open' : ''}`}>
      <button type="button" className="so-hist__head" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        <span className="so-hist__title">上报的问题</span>
        <span className="so-hist__n">{n}</span>
        <span className="so-hist__last">{mine === null ? (err ? '读取失败' : '读取中…') : n > 0 ? `${n} 条待处理` : '没有待处理'}</span>
        <Chevron open={open} size={11} />
      </button>
      {open && (
        <div className="so-points">
          {err && all === null ? (
            <div className="cz-evolve-dim">暂时读不到问题：{err}</div>
          ) : (
            <TargetIssues
              issues={mine}
              onChanged={load}
              onJump={onJump}
              onNotice={onNotice}
              emptyText="这个 skill 没有待处理的上报。调用后上报的问题与运行信号会记在这里。"
            />
          )}
        </div>
      )}
    </section>
  );
}
