// 会话纪要列表（供 SessionDock 使用）：按时间先后展示本会话通过 record_decision 记录的纪要，最新一条在最下面；
// 点行在下方展开全文 Markdown 与「纠正」按钮（将纪要作为引用带入输入框）。
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Decision, DecisionArchiveVersion, Turn } from '@cosyee/shared';
import { api } from '../../core/api';
import { decisionTitle, setDecisionArchived } from '../../core/decisions';
import { Icon } from '../icons/Icon';
import { formatStamp, isTurnActive } from './format';
import { Markdown } from './Markdown';
import './DecisionPanel.css';

const TITLE_ROW_MAX = 120;

export function isDecisionStep(name: string): boolean {
  return name === 'mcp__cosyee__record_decision' || name === 'record_decision';
}

/** 当前活动轮中是否有纪要记录活动（live 表示出现过记录动作；busy 决定标题流光与图标书写动效；面板本身默认收起） */
export function decisionActivity(turns: readonly Turn[]): { live: boolean; busy: boolean } {
  let live = false;
  let busy = false;
  for (const t of turns) {
    if (!isTurnActive(t)) continue;
    for (const s of t.steps) {
      if (s.kind !== 'tool' || !isDecisionStep(s.name)) continue;
      live = true;
      if (s.streaming || s.result === undefined) busy = true;
    }
  }
  return { live, busy };
}

const DecisionRow = memo(function DecisionRow({ index, item, onCorrect }: {
  index: number;
  item: Decision;
  onCorrect?: (text: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const toggle = useCallback(() => setOpen((v) => !v), []);
  const close = useCallback(() => setOpen(false), []);
  const num = index + 1;
  const title = decisionTitle(item.text, TITLE_ROW_MAX) || '（空）';
  const stamp = item.at ? formatStamp(item.at) : '';
  const tip = `#${num} ${title}${stamp ? ` · ${stamp}` : ''}`;

  return (
    <li className="cz-flow__pitem cz-decision__item">
      <button
        type="button"
        className={`cz-flow__agent-row cz-flow__pitem-row cz-decision__row${open ? ' is-open' : ''}`}
        aria-expanded={open}
        aria-label={`第 ${num} 条纪要：${title}`}
        title={tip}
        onClick={toggle}
      >
        <span className="cz-decision__no">#{num}</span>
        <span className="cz-flow__agent-title">{title}</span>
        {stamp && <span className="cz-decision__time">{stamp}</span>}
        <Icon name="chevron" size={14} open={open} />
      </button>
      {open && (
        <div className="cz-flow__pdetail cz-decision__detail" role="region" aria-label={`第 ${num} 条纪要`}>
          {stamp && <div className="cz-flow__pdetail-note cz-decision__detail-time">#{num} · {stamp}</div>}
          <div className="cz-flow__pdetail-scroll">
            <Markdown text={item.text} className="cz-flow__md--small" />
          </div>
          <div className="cz-decision__foot">
            {onCorrect && (
              <button
                type="button"
                className="cz-flow__pdetail-close cz-decision__correct"
                onClick={() => { close(); onCorrect(item.text); }}
              >
                纠正
              </button>
            )}
            <button type="button" className="cz-flow__pdetail-close" onClick={close}>
              收起
            </button>
          </div>
        </div>
      )}
    </li>
  );
});

function archiveStamp(at: string): string {
  const ts = Date.parse(at);
  return Number.isFinite(ts) ? formatStamp(ts) : at;
}

export const DecisionList = memo(function DecisionList({ items, onCorrect, sessionId, archived = 0 }: {
  items: readonly Decision[];
  onCorrect?: (text: string) => void;
  sessionId?: string | null;
  archived?: number;
}) {
  const digitsCls = items.length >= 100 ? ' is-3d' : items.length >= 10 ? ' is-2d' : '';
  const [archiveOpen, setArchiveOpen] = useState(false);
  const [versions, setVersions] = useState<DecisionArchiveVersion[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(false);
  const requestRef = useRef(0);
  const aliveRef = useRef(true);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      requestRef.current++;
    };
  }, []);

  useEffect(() => {
    requestRef.current++;
    setArchiveOpen(false);
    setVersions(null);
    setLoading(false);
    setError(false);
  }, [sessionId]);

  const loadArchive = useCallback(async () => {
    if (!sessionId) return;
    const request = ++requestRef.current;
    setLoading(true);
    setError(false);
    try {
      const result = await api.decisionArchive(sessionId);
      if (!aliveRef.current || request !== requestRef.current) return;
      setVersions(result.versions);
      setDecisionArchived(sessionId, result.archivedCount);
    } catch {
      if (aliveRef.current && request === requestRef.current) setError(true);
    } finally {
      if (aliveRef.current && request === requestRef.current) setLoading(false);
    }
  }, [sessionId]);

  const toggleArchive = useCallback(() => {
    const next = !archiveOpen;
    setArchiveOpen(next);
    if (next && versions === null && !loading) void loadArchive();
  }, [archiveOpen, versions, loading, loadArchive]);

  const removedGroups = useMemo(() => {
    if (!versions) return [];
    const current = new Set(items.map((item) => item.text));
    return versions
      .map((version) => ({
        ...version,
        removed: version.items.filter((text) => !current.has(text)),
      }))
      .filter((version) => version.removed.length > 0);
  }, [versions, items]);

  return (
    <>
      <ul className={`cz-flow__agents-list cz-decision__list${digitsCls}`}>
        {items.map((d, idx) => (
          <DecisionRow key={`${idx}-${d.at}`} index={idx} item={d} onCorrect={onCorrect} />
        ))}
      </ul>
      {archived > 0 && (
        <div className="cz-decision__archive">
          <button
            type="button"
            className="cz-flow__agent-row cz-decision__archive-toggle"
            aria-expanded={archiveOpen}
            onClick={toggleArchive}
          >
            <span className="cz-flow__agent-title">查看归档</span>
            <Icon name="chevron" size={14} open={archiveOpen} />
          </button>
          {archiveOpen && (
            <div className="cz-decision__archive-body">
              {loading && <div className="cz-decision__archive-state">正在读取归档…</div>}
              {!loading && error && <div className="cz-decision__archive-state">读取归档失败</div>}
              {!loading && !error && versions !== null && (
                removedGroups.length === 0
                  ? <div className="cz-decision__archive-state">归档中的条目都还在当前纪要里</div>
                  : removedGroups.map((version) => (
                    <section
                      key={`${version.version}-${version.at}`}
                      className="cz-decision__archive-ver"
                      aria-label={`第 ${version.version} 版归档`}
                    >
                      <div className="cz-decision__archive-head">
                        <span>第 {version.version} 版</span>
                        <time className="cz-decision__archive-time" dateTime={version.at} title={version.at}>
                          {archiveStamp(version.at)}
                        </time>
                        <span className="cz-decision__archive-meta">{version.from} → {version.to} 条</span>
                      </div>
                      <ul className="cz-flow__agents-list cz-decision__list cz-decision__archive-list">
                        {version.removed.map((text, idx) => (
                          <li key={`${idx}-${text}`} className="cz-decision__archive-item">
                            <span className="cz-decision__no">#{idx + 1}</span>
                            <span className="cz-decision__archive-text">{text}</span>
                          </li>
                        ))}
                      </ul>
                    </section>
                  ))
              )}
            </div>
          )}
        </div>
      )}
    </>
  );
});
