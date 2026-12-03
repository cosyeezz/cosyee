// 自我优化「记忆」页：左列已登记工作空间，右列该空间的记忆条目（按类型分组，可展开正文）与索引检查；
// 底栏提供「整理记忆」出口，在选中工作空间目录新开会话并直接发送 /cosyee:evolve memory:<wsKey>。
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { EvolveMemoryEntry, EvolveMemoryView, EvolveMemoryWorkspace } from '@cosyee/shared';
import { api } from '../../core/api';
import { Chevron, Reveal } from '../context/Fold';
import { Icon } from '../icons/Icon';
import { LiquidCapsule } from '../motion/LiquidCapsule';
import { formatAbsoluteTime, formatRelativeTime } from '../sidebar/formatTime';
import { Count } from './IssueRow';
import { EVOLVE_COMMAND, groupMemoryEntries, isMemoryView } from './model';

export interface MemoryTabProps {
  /** 面板顶部刷新按钮触发递增 */
  kick: number;
  /** 服务端推送版本 */
  rev: number;
  /** 在工作空间目录新开会话并发送 /cosyee:evolve memory:<wsKey> 后关闭面板 */
  onCurate: (wsKey: string, wsPath: string) => void;
}

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

function MemoryRow({ entry, expanded, onToggle, now }: { entry: EvolveMemoryEntry; expanded: boolean; onToggle: () => void; now: number }) {
  const bodyId = useId();
  const title = entry.name || entry.file;
  return (
    <div className={`cz-evolve-issue${expanded ? ' is-open' : ''}`}>
      <div className="cz-evolve-issue__in">
        <div className="cz-evolve-issue__card">
          <div className="cz-evolve-issue__line">
            <button
              type="button"
              className="cz-evolve-issue__head"
              onClick={onToggle}
              aria-expanded={expanded}
              aria-controls={expanded ? bodyId : undefined}
            >
              <Chevron open={expanded} size={13} />
              <span className="cz-evolve-issue__main">
                <span className="cz-evolve-issue__title" title={title}>{title}</span>
                {entry.description && (
                  <span className="cz-evolve-mem__desc" title={entry.description}>{entry.description}</span>
                )}
                <span className="cz-evolve-issue__meta">
                  {entry.account !== 'main' && <span className="cz-evolve-tag is-layer">{entry.account}</span>}
                  {entry.unorganized && <span className="cz-evolve-tag is-warn">未整理</span>}
                  {!entry.indexed && <span className="cz-evolve-tag is-warn">未写入索引</span>}
                  <span title={formatAbsoluteTime(entry.mtime)}>{formatRelativeTime(entry.mtime, now)}</span>
                  {entry.name && <span className="cz-evolve-mem__file" title={entry.file}>{entry.file}</span>}
                </span>
              </span>
            </button>
          </div>
          <Reveal open={expanded} id={bodyId}>
            <div className="cz-evolve-issue__body">
              {entry.body ? (
                <div className="cz-evolve-block__v">{entry.body}</div>
              ) : (
                <div className="cz-evolve-block__v is-dim">（正文为空）</div>
              )}
            </div>
          </Reveal>
        </div>
      </div>
    </div>
  );
}

function formatCurated(lastCuratedAt: number | null, now: number): string {
  return lastCuratedAt !== null ? `上次整理 ${formatRelativeTime(lastCuratedAt, now)}` : '从未整理';
}

function collectDangling(ws: EvolveMemoryWorkspace): string[] {
  const out: string[] = [];
  for (const d of ws.dirs) {
    for (const link of d.danglingLinks) {
      out.push(d.account !== 'main' ? `${d.account}/${link}` : link);
    }
  }
  return out;
}

export function MemoryTab({ kick, rev, onCurate }: MemoryTabProps) {
  const listRef = useRef<HTMLDivElement>(null);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);

  const [data, setData] = useState<EvolveMemoryView | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [selKey, setSelKey] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());

  const load = useCallback(() => {
    setLoading(true);
    api.evolveMemory().then(
      (r) => {
        if (!alive.current) return;
        setLoading(false);
        if (isMemoryView(r)) {
          setData(r);
          setError(null);
        } else {
          setError('返回的数据格式不对');
        }
      },
      (e) => {
        if (!alive.current) return;
        setLoading(false);
        setError(errText(e));
      },
    );
  }, []);

  useEffect(() => {
    load();
  }, [load, kick, rev]);

  const [horizontal, setHorizontal] = useState(false);
  useLayoutEffect(() => {
    const el = listRef.current;
    if (!el) return;
    const f = () => setHorizontal(getComputedStyle(el).flexDirection === 'row');
    f();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(f);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // 没有任何记忆的工作区不列出：既没东西可看，「整理记忆」也无事可做
  const workspaces = (data?.workspaces ?? []).filter((w) => w.entries.length > 0);
  const effKey = workspaces.some((w) => w.wsKey === selKey) ? selKey : workspaces[0]?.wsKey ?? null;
  const ws = workspaces.find((w) => w.wsKey === effKey) ?? null;

  const groups = useMemo(() => (ws ? groupMemoryEntries(ws.entries) : []), [ws]);
  const dangling = useMemo(() => (ws ? collectDangling(ws) : []), [ws]);
  const now = Date.now();
  const cmd = ws ? `${EVOLVE_COMMAND} memory:${ws.wsKey}` : '';

  return (
    <>
      <div className="cz-evolve__body">
        <nav className="cz-evolve__aside" aria-label="工作空间记忆">
          <div ref={listRef} className="cz-evolve__objs">
            <LiquidCapsule activeKey={effKey} selector=".cz-evolve-obj.is-active" axis={horizontal ? 'x' : 'y'} />
            {workspaces.map((w) => (
              <div className="cz-evolve-obj-wrap" key={w.wsKey}>
                <button
                  type="button"
                  className={`cz-evolve-obj${w.wsKey === effKey ? ' is-active' : ''}`}
                  aria-current={w.wsKey === effKey}
                  onClick={() => setSelKey(w.wsKey)}
                  title={`${w.name}（${w.path}）`}
                >
                  <span className="cz-evolve-obj__top">
                    <span className="cz-evolve-obj__name">{w.name}</span>
                    {w.unorganized > 0 && <span className="cz-evolve-dot is-severe" title={`未整理 ${w.unorganized} 条`} />}
                    <Count value={w.entries.length} className={`cz-evolve-obj__count${w.entries.length === 0 ? ' is-zero' : ''}`} />
                  </span>
                  <span className="cz-evolve-mem__ws-meta">
                    {w.unorganized > 0 && <span className="cz-evolve-mem__unorg">未整理 {w.unorganized}</span>}
                    <span title={w.lastCuratedAt !== null ? formatAbsoluteTime(w.lastCuratedAt) : undefined}>
                      {formatCurated(w.lastCuratedAt, now)}
                    </span>
                  </span>
                </button>
              </div>
            ))}
            {workspaces.length === 0 && (
              <div className="cz-evolve__aside-empty">{loading && !data ? '读取中…' : '没有工作空间'}</div>
            )}
          </div>
        </nav>

        <section className="cz-evolve__main" aria-live="polite">
          {error && !data && (
            <div className="cz-evolve-state is-error" role="alert">
              <Icon name="alert" size={18} />
              <div className="cz-evolve-state__title">暂时读不到记忆列表</div>
              <div className="cz-evolve-state__desc">{error}</div>
              <button type="button" className="cz-evolve-btn is-primary" onClick={load}>重试</button>
            </div>
          )}

          {!error && !data && loading && (
            <div className="cz-evolve-state" aria-busy="true">
              <div className="cz-evolve-state__desc">读取中…</div>
            </div>
          )}

          {data && workspaces.length === 0 && (
            <div className="cz-evolve-state">
              <div className="cz-evolve-state__title">还没有工作空间记忆</div>
              <div className="cz-evolve-state__desc">已登记的工作空间下如果有记忆文件，会汇总显示在这里。</div>
            </div>
          )}

          {data && ws && (
            <>
              <div className="cz-evolve-target">
                <div className="cz-evolve-target__line">
                  <strong>{ws.name}</strong>
                  <code title={ws.path}>{ws.path}</code>
                </div>
                <div className="cz-evolve-mem__summary">
                  未整理 {ws.unorganized} 条 · {formatCurated(ws.lastCuratedAt, now)} · 自动提醒：≥{data.thresholds.count} 条，或 ≥1 条且满 {data.thresholds.days} 天
                </div>
                {dangling.length > 0 && (
                  <div className="cz-evolve-mem__warn" role="alert">
                    <Icon name="alert" size={12} />
                    <span>索引指向不存在的文件：{dangling.join('、')}</span>
                  </div>
                )}
              </div>

              {ws.entries.length === 0 ? (
                <div className="cz-evolve-state">
                  <div className="cz-evolve-state__title">这个工作空间还没有记忆条目</div>
                  <div className="cz-evolve-state__desc">会话中沉淀的用户偏好、反馈、项目背景与参考资料会记录在这里。</div>
                </div>
              ) : (
                <div className="cz-evolve-mem__groups">
                  {groups.map((g) => (
                    <div className="cz-evolve-mem__group" key={g.key}>
                      <h3 className="cz-evolve-sec__title">
                        {g.label}
                        <em>{g.entries.length}</em>
                      </h3>
                      <div className="cz-evolve__issues">
                        {g.entries.map((entry) => {
                          const rowKey = `${ws.wsKey}:${entry.account}:${entry.file}`;
                          return (
                            <MemoryRow
                              key={rowKey}
                              entry={entry}
                              expanded={expanded.has(rowKey)}
                              now={now}
                              onToggle={() =>
                                setExpanded((s) => {
                                  const n = new Set(s);
                                  if (n.has(rowKey)) n.delete(rowKey);
                                  else n.add(rowKey);
                                  return n;
                                })
                              }
                            />
                          );
                        })}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </>
          )}
        </section>
      </div>

      <footer className="cz-evolve__foot">
        <span className="cz-evolve__foot-hint">
          {!ws
            ? '选择一个工作空间以整理记忆'
            : ws.entries.length === 0
            ? '这个工作空间还没有记忆条目，「整理记忆」暂不可用'
            : <>在 <code title={ws.path}>{ws.path}</code> 新建会话并直接发送 <code>{cmd}</code></>}
        </span>
        <span className="cz-evolve__foot-acts">
          <button
            type="button"
            className="cz-evolve-btn is-primary"
            disabled={!ws || ws.entries.length === 0}
            title={ws ? `在 ${ws.path} 新建会话并直接发送 ${cmd}` : undefined}
            onClick={() => { if (ws && ws.entries.length > 0) onCurate(ws.wsKey, ws.path); }}
          >
            <Icon name="wand" size={13} />
            整理记忆
          </button>
        </span>
      </footer>
    </>
  );
}
