// 邮件定期整理页：左历史列表、右内容（概览、重点卡片、分组条目），条目可直达邮件，每组可「归档这组」。
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  MailBatchRequest,
  MailBatchResult,
  MailDigestDetail,
  MailDigestEntry,
  MailDigestKind,
  MailDigestSummary,
} from '@cosyee/shared';
import { Icon } from '../icons/Icon';
import { Badge, Button, IconButton } from '../kit';
import { fullDate, listDate, senderName } from './mailFormat';

export interface MailDigestsProps {
  initialDigestId?: string | null;
  twoLevel: boolean;
  loadDigests: (o?: { limit?: number; offset?: number }) => Promise<MailDigestSummary[]>;
  loadDigest: (id: string) => Promise<MailDigestDetail>;
  runDigest: (kind?: MailDigestKind) => Promise<MailDigestDetail>;
  onBatch: (req: MailBatchRequest) => Promise<MailBatchResult>;
  onOpenMessage: (messageId: string) => void;
  onArchived: () => void;
}

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));
const kindLabel = (k: MailDigestKind) => (k === 'weekly' ? '每周' : '每日');

export function MailDigests({
  initialDigestId,
  twoLevel,
  loadDigests,
  loadDigest,
  runDigest,
  onBatch,
  onOpenMessage,
  onArchived,
}: MailDigestsProps) {
  const [summaries, setSummaries] = useState<MailDigestSummary[]>([]);
  const [listLoading, setListLoading] = useState(true);
  const [listErr, setListErr] = useState<string | null>(null);
  const [selId, setSelId] = useState<string | null>(initialDigestId ?? null);
  const [detail, setDetail] = useState<MailDigestDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailErr, setDetailErr] = useState<string | null>(null);
  const [running, setRunning] = useState(false);
  const [archivingGroup, setArchivingGroup] = useState<number | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);
  const detailSeq = useRef(0);

  const openDetail = useCallback(
    async (id: string) => {
      const seq = ++detailSeq.current;
      setSelId(id);
      setDetailErr(null);
      setDetailLoading(true);
      setFeedback(null);
      try {
        const d = await loadDigest(id);
        if (seq !== detailSeq.current) return;
        setDetail(d);
      } catch (e) {
        if (seq === detailSeq.current) setDetailErr(errText(e));
      } finally {
        if (seq === detailSeq.current) setDetailLoading(false);
      }
    },
    [loadDigest],
  );

  const listSeq = useRef(0);
  const refreshList = useCallback(
    async (pickId?: string | null) => {
      const seq = ++listSeq.current;
      setListLoading(true);
      setListErr(null);
      try {
        const list = await loadDigests({ limit: 60 });
        if (seq !== listSeq.current) return;
        setSummaries(list);
        const targetId = pickId ?? initialDigestId ?? (!twoLevel ? list[0]?.id ?? null : null);
        if (targetId) {
          void openDetail(targetId);
        } else if (list.length === 0) {
          setSelId(null);
          setDetail(null);
        }
      } catch (e) {
        if (seq === listSeq.current) {
          setListErr(errText(e));
          if (pickId) void openDetail(pickId);
        }
      } finally {
        if (seq === listSeq.current) setListLoading(false);
      }
    },
    [initialDigestId, loadDigests, openDetail, twoLevel],
  );

  useEffect(() => {
    void refreshList(initialDigestId);
    return () => { listSeq.current++; detailSeq.current++; };
  }, [initialDigestId]); // eslint-disable-line react-hooks/exhaustive-deps

  const handleRunNow = async () => {
    setRunning(true);
    setListErr(null);
    setFeedback(null);
    try {
      const created = await runDigest('daily');
      setDetail(created);
      setSelId(created.id);
      setSummaries((prev) => [created, ...prev.filter((x) => x.id !== created.id)]);
      setFeedback('已生成最新整理');
    } catch (e) {
      setListErr(errText(e));
    } finally {
      setRunning(false);
    }
  };

  const entryMap = useMemo(() => {
    const m = new Map<string, MailDigestEntry>();
    for (const e of detail?.entries ?? []) m.set(e.messageId, e);
    return m;
  }, [detail]);

  const archiveGroup = async (groupIdx: number, messageIds: string[]) => {
    const activeIds = messageIds.filter((id) => !entryMap.get(id)?.archived);
    if (activeIds.length === 0) return;
    setArchivingGroup(groupIdx);
    setFeedback(null);
    setDetailErr(null);
    try {
      const res = await onBatch({ action: 'archive', ids: activeIds });
      const doneSet = new Set(activeIds);
      setDetail((prev) =>
        prev
          ? {
              ...prev,
              entries: prev.entries.map((e) => (doneSet.has(e.messageId) ? { ...e, archived: true } : e)),
            }
          : prev,
      );
      setFeedback(`已归档 ${res.done} 封邮件`);
      onArchived();
    } catch (e) {
      setDetailErr(errText(e));
    } finally {
      setArchivingGroup(null);
    }
  };

  const showList = !twoLevel || !selId;
  const showDetail = !twoLevel || !!selId;

  return (
    <div className={`cz-mail-digests${twoLevel && selId ? ' is-reading' : ''}`}>
      {showList && (
        <aside className="cz-mail-digests__side" aria-label="历史整理">
          <div className="cz-mail-digests__bar">
            <span className="cz-mail-digests__bar-title">历史整理</span>
            <Button
              size="sm"
              variant="primary"
              loading={running}
              onClick={() => void handleRunNow()}
            >
              立即整理
            </Button>
          </div>

          {listErr && <div className="cz-mail-banner cz-mail-err" role="alert">{listErr}</div>}

          <div className="cz-mail-digests__scroll">
            {listLoading && summaries.length === 0 ? (
              <div className="cz-mail-list__skel" aria-label="正在读取">
                {Array.from({ length: 5 }, (_, i) => (
                  <div key={i} className="cz-mail-skelrow">
                    <span className="ui-skeleton cz-mail-skel--from" />
                    <span className="ui-skeleton cz-mail-skel--line" />
                  </div>
                ))}
              </div>
            ) : summaries.length === 0 ? (
              <div className="cz-mail-blank">
                <span className="cz-mail-blank__ic"><Icon name="note" size={22} /></span>
                <div className="cz-mail-blank__title">还没有邮件整理</div>
                <div className="cz-mail-blank__sub">点上方「立即整理」，或在设置里开启每日/每周定时整理</div>
              </div>
            ) : (
              <ul className="cz-mail-digests__list">
                {summaries.map((s) => (
                  <li key={s.id}>
                    <button
                      type="button"
                      className="cz-mail-digest-row"
                      aria-current={selId === s.id ? 'true' : undefined}
                      onClick={() => void openDetail(s.id)}
                    >
                      <span className="cz-mail-digest-row__top">
                        <Badge variant={s.kind === 'weekly' ? 'accent' : 'neutral'}>{kindLabel(s.kind)}</Badge>
                        <span className="cz-mail-digest-row__title">{s.title}</span>
                        <span className="cz-mail-digest-row__date">{listDate(s.createdAt)}</span>
                      </span>
                      <span className="cz-mail-digest-row__sub">
                        {s.status === 'error'
                          ? `整理失败：${s.error || '未知错误'}`
                          : s.overview || `${s.messageCount} 封邮件`}
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </aside>
      )}

      {showDetail && (
        <section className="cz-mail-digests__main" aria-label="整理内容">
          {detailLoading ? (
            <div className="cz-mail-reader__skel" aria-label="正在读取整理">
              <span className="ui-skeleton cz-mail-skel--title" />
              <span className="ui-skeleton cz-mail-skel--line" />
              <span className="ui-skeleton cz-mail-skel--body" />
            </div>
          ) : detailErr ? (
            <div className="cz-mail-blank" role="alert">
              <div className="cz-mail-blank__title">读取整理失败</div>
              <div className="cz-mail-err">{detailErr}</div>
              {twoLevel && <Button size="sm" variant="ghost" onClick={() => setSelId(null)}>返回整理列表</Button>}
              {selId && <Button size="sm" variant="neutral" onClick={() => void openDetail(selId)}>重试</Button>}
            </div>
          ) : !detail ? (
            <div className="cz-mail-blank">
              <span className="cz-mail-blank__ic"><Icon name="note" size={22} /></span>
              <div className="cz-mail-blank__sub">选择左侧的一份整理查看重点与分组</div>
            </div>
          ) : (
            <div className="cz-mail-digest-view">
              <header className="cz-mail-digest-view__head">
                <div className="cz-mail-digest-view__top">
                  {twoLevel && (
                    <IconButton onClick={() => setSelId(null)} title="返回列表" aria-label="返回整理列表">
                      <Icon name="arrow-left" size={16} />
                    </IconButton>
                  )}
                  <h2 className="cz-mail-digest-view__title">{detail.title}</h2>
                  <Badge variant={detail.kind === 'weekly' ? 'accent' : 'neutral'}>{kindLabel(detail.kind)}整理</Badge>
                </div>
                <div className="cz-mail-digest-view__meta">
                  <span>{fullDate(detail.createdAt)}</span>
                  {detail.content?.stats && (
                    <span>
                      共 {detail.content.stats.total} 封 · 收录 {detail.content.stats.included} 封
                      {detail.content.stats.filtered > 0 ? ` · 已过滤 ${detail.content.stats.filtered} 封` : ''}
                    </span>
                  )}
                  {detail.model && <span>{detail.model}</span>}
                </div>
              </header>

              {feedback && <div className="cz-mail-banner cz-mail-banner--ok" role="status">{feedback}</div>}

              {detail.status === 'error' ? (
                <div className="cz-mail-banner cz-mail-err" role="alert">
                  整理生成失败：{detail.error || '请稍后重试'}
                </div>
              ) : detail.status === 'empty' || !detail.content ? (
                <div className="cz-mail-blank">
                  <div className="cz-mail-blank__title">本周期没有需要整理的邮件</div>
                  <div className="cz-mail-blank__sub">{detail.overview || '这段时间收件箱很安静'}</div>
                </div>
              ) : (
                <div className="cz-mail-digest-view__body">
                  {detail.content.overview && (
                    <section className="cz-mail-digest-sum" aria-label="概览">
                      <div className="cz-mail-digest-sum__hd">
                        <Icon name="note" size={14} />
                        <span>概览</span>
                      </div>
                      <p className="cz-mail-digest-sum__text">{detail.content.overview}</p>
                    </section>
                  )}

                  {detail.content.highlights.length > 0 && (
                    <section className="cz-mail-digest-sec" aria-label="重点">
                      <h3 className="cz-mail-digest-sec__title">重点关注</h3>
                      <div className="cz-mail-digest-hls">
                        {detail.content.highlights.map((hl, idx) => (
                          <div key={idx} className="cz-mail-digest-hl">
                            <p className="cz-mail-digest-hl__text">{hl.text}</p>
                            {hl.messageIds.length > 0 && (
                              <div className="cz-mail-digest-hl__links">
                                {hl.messageIds.map((mid) => {
                                  const entry = entryMap.get(mid);
                                  const archived = !!entry?.archived;
                                  const label = entry ? `${senderName(entry.from)} · ${entry.subject || '无主题'}` : mid;
                                  return archived ? (
                                    <span key={mid} className="cz-mail-digest-link is-archived" title="已归档">
                                      {label}（已归档）
                                    </span>
                                  ) : (
                                    <button
                                      key={mid}
                                      type="button"
                                      className="cz-mail-digest-link"
                                      onClick={() => onOpenMessage(mid)}
                                    >
                                      <span className="cz-mail-digest-link__txt">{label}</span>
                                      <Icon name="arrow-right" size={12} />
                                    </button>
                                  );
                                })}
                              </div>
                            )}
                          </div>
                        ))}
                      </div>
                    </section>
                  )}

                  {detail.content.groups.length > 0 && (
                    <section className="cz-mail-digest-sec" aria-label="分组条目">
                      <h3 className="cz-mail-digest-sec__title">分组详情</h3>
                      <div className="cz-mail-digest-groups">
                        {detail.content.groups.map((g, gIdx) => {
                          const groupIds = g.items.map((x) => x.messageId);
                          const activeCount = groupIds.filter((id) => !entryMap.get(id)?.archived).length;
                          return (
                            <div key={gIdx} className="cz-mail-digest-group">
                              <div className="cz-mail-digest-group__hd">
                                <span className="cz-mail-digest-group__title">{g.title}</span>
                                <span className="cz-mail-digest-group__n">{g.items.length} 封</span>
                                <Button
                                  size="sm"
                                  variant="ghost"
                                  loading={archivingGroup === gIdx}
                                  disabled={activeCount === 0 || archivingGroup !== null}
                                  onClick={() => void archiveGroup(gIdx, groupIds)}
                                >
                                  {activeCount === 0 ? '已全部归档' : '归档这组'}
                                </Button>
                              </div>
                              <ul className="cz-mail-digest-group__list">
                                {g.items.map((it, iIdx) => {
                                  const entry = entryMap.get(it.messageId);
                                  const archived = !!entry?.archived;
                                  return (
                                    <li key={`${it.messageId}-${iIdx}`}>
                                      {archived ? (
                                        <div className="cz-mail-digest-item is-archived" aria-disabled="true">
                                          <span className="cz-mail-digest-item__main">
                                            <span className="cz-mail-digest-item__line">{it.line}</span>
                                            {entry && (
                                              <span className="cz-mail-digest-item__meta">
                                                {senderName(entry.from)} · {listDate(entry.date)}
                                              </span>
                                            )}
                                          </span>
                                          <Badge variant="neutral">已归档</Badge>
                                        </div>
                                      ) : (
                                        <button
                                          type="button"
                                          className="cz-mail-digest-item"
                                          onClick={() => onOpenMessage(it.messageId)}
                                        >
                                          <span className="cz-mail-digest-item__main">
                                            <span className="cz-mail-digest-item__line">{it.line}</span>
                                            {entry && (
                                              <span className="cz-mail-digest-item__meta">
                                                {senderName(entry.from)} · {listDate(entry.date)}
                                              </span>
                                            )}
                                          </span>
                                          <Icon name="chevron-right" size={14} className="cz-mail-digest-item__arr" />
                                        </button>
                                      )}
                                    </li>
                                  );
                                })}
                              </ul>
                            </div>
                          );
                        })}
                      </div>
                    </section>
                  )}
                </div>
              )}
            </div>
          )}
        </section>
      )}
    </div>
  );
}
