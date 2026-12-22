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

/** 读取编号详情的原文；不存在返回 null */
export type LoadNoteDetail = (id: string) => Promise<string | null>;

/** 拆出行尾的 #<编号>（可以有多个） */
export function splitDetailIds(text: string): { body: string; ids: string[] } {
  // 从行尾往前逐个认，行再长也只扫一遍；编号前必须是空白或行首
  let start = -1;
  for (let at = text.length; at > 0;) {
    while (at > 0 && /[\s、，,]/.test(text[at - 1]!)) at--;
    const end = at;
    while (at > 0 && end - at < 9 && /\d/.test(text[at - 1]!)) at--;
    if (at === end || text[at - 1] !== '#') break;
    at--;
    if (at === 0 || /\s/.test(text[at - 1]!)) start = at;
  }
  if (start < 0) return { body: text, ids: [] };
  return { body: text.slice(0, start).trimEnd(), ids: [...new Set(text.slice(start).match(/\d+/g))] };
}

/** 一条编号详情：点开时读取，每次重新点开都取最新内容 */
function NoteDetail({ id, load }: { id: string; load: LoadNoteDetail }) {
  const [state, setState] = useState<{ text?: string; error?: string }>({});
  useEffect(() => {
    let alive = true;
    setState({});
    load(id).then(
      (text) => { if (alive) setState(text === null ? { error: `没有找到 #${id} 的详情` } : { text }); },
      (e: unknown) => { if (alive) setState({ error: `读取失败：${e instanceof Error ? e.message : String(e)}` }); },
    );
    return () => { alive = false; };
  }, [id, load]);
  return (
    <div className="cz-decision__note" role="region" aria-label={`#${id} 详情`}>
      {state.error !== undefined
        ? <div className="cz-decision__note-state" role="alert">{state.error}</div>
        : state.text === undefined
          ? <div className="cz-decision__note-state">正在读取…</div>
          : <Markdown text={state.text} className="cz-flow__md--small" />}
    </div>
  );
}

const DecisionRow = memo(function DecisionRow({ index, item, onCorrect, loadDetail }: {
  index: number;
  item: Decision;
  onCorrect?: (text: string) => void;
  loadDetail?: LoadNoteDetail;
}) {
  const [noteId, setNoteId] = useState<string | null>(null);
  const { body, ids } = useMemo(
    () => (loadDetail ? splitDetailIds(item.text) : { body: item.text, ids: [] }),
    [item.text, loadDetail],
  );
  const [open, setOpen] = useState(false);
  const toggle = useCallback(() => setOpen((v) => !v), []);
  const close = useCallback(() => setOpen(false), []);
  const num = index + 1;
  const title = decisionTitle(body, TITLE_ROW_MAX) || '（空）';
  const stamp = item.at ? formatStamp(item.at) : '';
  const tip = `#${num} ${title}${stamp ? ` · ${stamp}` : ''}`;

  return (
    <li className="cz-flow__pitem cz-decision__item">
      <div className="cz-decision__line">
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
        {ids.map((id) => (
          <button
            key={id}
            type="button"
            className={`cz-decision__ref${noteId === id ? ' is-open' : ''}`}
            aria-expanded={noteId === id}
            aria-label={`#${id} 详情`}
            onClick={() => setNoteId((cur) => (cur === id ? null : id))}
          >
            #{id}
          </button>
        ))}
      </div>
      {loadDetail && noteId !== null && ids.includes(noteId) && <NoteDetail id={noteId} load={loadDetail} />}
      {open && (
        <div className="cz-flow__pdetail cz-decision__detail" role="region" aria-label={`第 ${num} 条纪要`}>
          {stamp && <div className="cz-flow__pdetail-note cz-decision__detail-time">#{num} · {stamp}</div>}
          <div className="cz-flow__pdetail-scroll">
            <Markdown text={body} className="cz-flow__md--small" />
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

export const DecisionList = memo(function DecisionList({ items, onCorrect, sessionId, archived = 0, loadDetail }: {
  items: readonly Decision[];
  onCorrect?: (text: string) => void;
  sessionId?: string | null;
  archived?: number;
  /** 读取编号详情；不传时编号按普通文字显示。引用要稳定，否则会重复读取 */
  loadDetail?: LoadNoteDetail;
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
          <DecisionRow key={`${idx}-${d.at}`} index={idx} item={d} onCorrect={onCorrect} loadDetail={loadDetail} />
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
