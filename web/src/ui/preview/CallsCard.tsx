// 调用统计与最近调用记录卡（skill / 工具共用）。
import { useEffect, useMemo, useState } from 'react';
import type { RecentCalls, ToolStats, Turn } from '@cosyee/shared';
import { api } from '../../core/api';
import { Icon } from '../icons/Icon';
import { formatTokens } from '../context/formatTokens';
import { callsOf, sessionSkillCallCounts, sessionToolCallCounts, skillCallsOf, totalCallsOf, totalSkillCallsOf } from '../context/tools';
import { useActivitySummary } from '../../core/activitySummary';
import {
  extractSessionSkillCalls,
  extractSessionToolCalls,
  formatClockTime,
  formatRelativeTime,
} from './helpers';

const SESSION_CAP = 6;

function formatCount(n: number): string {
  return n < 10_000 ? String(n) : formatTokens(n);
}

export interface CallsCardProps {
  kind: 'skill' | 'tool';
  name: string;
  turns?: Turn[];
  toolStats?: ToolStats;
  sessionTitle?: (sessionId: string) => string | undefined;
  onJumpSession?: (sessionId: string) => void;
}

export function CallsCard({ kind, name, turns, toolStats, sessionTitle, onJumpSession }: CallsCardProps) {
  const [reloadN, setReloadN] = useState(0);
  const [showAllSession, setShowAllSession] = useState(false);
  const [recentState, setRecentState] = useState<{
    data: RecentCalls | null;
    loading: boolean;
    error: string | null;
  }>({ data: null, loading: true, error: null });

  useEffect(() => {
    setShowAllSession(false);
  }, [kind, name]);

  useEffect(() => {
    let cancelled = false;
    setRecentState((prev) => ({ data: prev.data?.name === name && prev.data?.kind === kind ? prev.data : null, loading: true, error: null }));
    api
      .getRecentCalls(kind, name, 20)
      .then((data) => {
        if (!cancelled) setRecentState({ data, loading: false, error: null });
      })
      .catch((e: unknown) => {
        if (!cancelled) {
          setRecentState({
            data: null,
            loading: false,
            error: e instanceof Error ? e.message : String(e),
          });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [kind, name, reloadN]);

  // 本会话次数以服务端汇总为准（历史懒加载，已加载轮次不全）；明细列表只能来自已加载的轮次
  const activitySummary = useActivitySummary();
  const skillCounts = useMemo(
    () => (kind === 'skill' ? skillCallsOf(sessionSkillCallCounts(turns, activitySummary), name) : null),
    [kind, turns, name, activitySummary],
  );
  const toolCounts = useMemo(
    () => (kind === 'tool' ? callsOf(sessionToolCallCounts(turns, activitySummary), name) : null),
    [kind, turns, name, activitySummary],
  );

  const sessionTotal = skillCounts
    ? skillCounts.model + skillCounts.user + skillCounts.sub
    : toolCounts
      ? toolCounts.main + toolCounts.sub
      : 0;

  const sessionItems = useMemo(
    () => (kind === 'skill' ? extractSessionSkillCalls(turns, name) : extractSessionToolCalls(turns, name)),
    [kind, turns, name],
  );

  const cumulativeTotal = useMemo(() => {
    if (kind === 'skill') {
      const fromStats = totalSkillCallsOf(toolStats?.skills, name);
      if (fromStats !== null) return fromStats;
      return recentState.data ? recentState.data.total : null;
    }
    if (toolStats?.counts) return totalCallsOf(toolStats.counts, name);
    return recentState.data ? recentState.data.total : null;
  }, [kind, toolStats, name, recentState.data]);

  const visibleSession = showAllSession ? sessionItems : sessionItems.slice(0, SESSION_CAP);
  const { data: recent, loading: recentLoading, error: recentError } = recentState;

  return (
    <section className="cz-ep__card" aria-label="调用记录">
      <div className="cz-ep__card-head">
        <h3 className="cz-ep__card-title">调用统计</h3>
      </div>

      <div className="cz-ep__stats">
        <div className="cz-ep__stat">
          <div className="cz-ep__stat-label">本会话</div>
          <div className="cz-ep__stat-val">{formatCount(sessionTotal)}</div>
          <div className="cz-ep__stat-sub">
            {skillCounts ? (
              <>
                <span className="cz-ep__nowrap">模型 {skillCounts.model}</span>
                <span aria-hidden="true"> · </span>
                <span className="cz-ep__nowrap">手动 {skillCounts.user}</span>
                <span aria-hidden="true"> · </span>
                <span className="cz-ep__nowrap">子智能体 {skillCounts.sub}</span>
              </>
            ) : toolCounts ? (
              <>
                <span className="cz-ep__nowrap">主线程 {toolCounts.main}</span>
                <span aria-hidden="true"> · </span>
                <span className="cz-ep__nowrap">子智能体 {toolCounts.sub}</span>
              </>
            ) : null}
          </div>
        </div>
        <div className="cz-ep__stat">
          <div className="cz-ep__stat-label">所有会话累计</div>
          <div className="cz-ep__stat-val">
            {cumulativeTotal !== null ? formatCount(cumulativeTotal) : recentLoading ? '…' : '—'}
          </div>
          <div className="cz-ep__stat-sub">
            {toolStats?.sessions ? `覆盖 ${toolStats.sessions} 个会话` : '跨会话统计'}
          </div>
        </div>
      </div>

      <div className="cz-ep__subsec">
        <div className="cz-ep__subsec-head">
          <span>本会话明细</span>
          {sessionItems.length > 0 && <span className="cz-ep__muted">{sessionItems.length} 次</span>}
        </div>
        {sessionItems.length === 0 ? (
          <div className="cz-ep__empty-inline">本会话尚未调用</div>
        ) : (
          <>
            <ul className="cz-ep__call-list">
              {visibleSession.map((item) => (
                <li key={item.id} className="cz-ep__call-row">
                  <div className="cz-ep__call-top">
                    <span className="cz-ep__call-time">{formatClockTime(item.at)}</span>
                    {item.via === 'user' && <span className="cz-ep__chip">手动</span>}
                    {item.subagent && <span className="cz-ep__chip">子智能体</span>}
                    <span className={`cz-ep__call-status${item.isError ? ' is-err' : ' is-ok'}`}>
                      {item.isError ? '失败' : '成功'}
                    </span>
                  </div>
                  <div className="cz-ep__call-summary" title={item.summary}>
                    {item.summary}
                  </div>
                </li>
              ))}
            </ul>
            {sessionItems.length > SESSION_CAP && (
              <button
                type="button"
                className="cz-ep__link-btn"
                onClick={() => setShowAllSession((v) => !v)}
              >
                {showAllSession ? '收起' : `查看全部 ${sessionItems.length} 条`}
              </button>
            )}
          </>
        )}
      </div>

      <div className="cz-ep__subsec">
        <div className="cz-ep__subsec-head">
          <span>跨会话最近调用</span>
          {recent && recent.items.length > 0 && <span className="cz-ep__muted">最近 {recent.items.length} 条</span>}
        </div>

        <div className={`cz-ep__fade-host${recentLoading && !recent ? ' is-loading' : ''}`} aria-busy={recentLoading}>
          {recentLoading && !recent ? (
            <div className="cz-ep__skel-list" aria-label="正在加载最近调用">
              {[0, 1, 2].map((i) => (
                <div key={i} className="cz-ep__skel-row">
                  <span className="cz-ep__skel cz-ep__skel--title" />
                  <span className="cz-ep__skel cz-ep__skel--desc" />
                </div>
              ))}
            </div>
          ) : recentError ? (
            <div className="cz-ep__inline-err" role="alert">
              <span>{recentError}</span>
              <button type="button" className="cz-fp__btn" onClick={() => setReloadN((n) => n + 1)}>
                重试
              </button>
            </div>
          ) : !recent || recent.items.length === 0 ? (
            <div className="cz-ep__empty-inline">暂无跨会话调用记录</div>
          ) : (
            <ul className="cz-ep__call-list cz-ep__fade-in">
              {recent.items.map((item, idx) => {
                const title = sessionTitle?.(item.sessionId) || item.project || item.sessionId;
                const inner = (
                  <>
                    <div className="cz-ep__call-top">
                      <span className="cz-ep__call-session" title={title}>
                        {title}
                      </span>
                      {item.subagent && <span className="cz-ep__chip">子智能体</span>}
                      <span className="cz-ep__call-rel">{formatRelativeTime(item.at)}</span>
                      {onJumpSession && <Icon name="chevron-right" size={12} className="cz-ep__call-arrow" />}
                    </div>
                    <div className="cz-ep__call-summary" title={item.summary}>
                      {item.summary || '（无摘要）'}
                    </div>
                  </>
                );
                return (
                  <li key={`${item.sessionId}-${item.at}-${idx}`} className="cz-ep__call-row">
                    {onJumpSession ? (
                      <button
                        type="button"
                        className="cz-ep__call-btn"
                        onClick={() => onJumpSession(item.sessionId)}
                      >
                        {inner}
                      </button>
                    ) : (
                      <div className="cz-ep__call-static">{inner}</div>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </div>
    </section>
  );
}
