// 本地已归档邮件视图：显示墓碑快照（主题 / 发件人 / 时间），支持多选「取消归档」。
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  MailAccount,
  MailArchivedItem,
  MailArchivedListResponse,
  MailBatchRequest,
  MailBatchResult,
} from '@cosyee/shared';
import { Icon } from '../icons/Icon';
import { Button, Select } from '../kit';
import { listDate, senderName } from './mailFormat';
import {
  EMPTY_SELECTION,
  exitSelection,
  selectAllLoaded,
  syncSelectionWithItems,
  toggleSelect,
  type MailSelectionState,
} from './mailSelection';

export interface MailArchivedProps {
  accounts: MailAccount[];
  loadArchived: (o: { account?: string; limit?: number; offset?: number }) => Promise<MailArchivedListResponse>;
  onBatch: (req: MailBatchRequest) => Promise<MailBatchResult>;
  onChanged: () => void;
}

const PAGE = 50;
const ALL_ACCTS = '__all';
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function MailArchived({ accounts, loadArchived, onBatch, onChanged }: MailArchivedProps) {
  const [acctFilter, setAcctFilter] = useState('');
  const [items, setItems] = useState<MailArchivedItem[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [moreBusy, setMoreBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [sel, setSel] = useState<MailSelectionState>(EMPTY_SELECTION);
  const seqRef = useRef(0);

  const acctById = useMemo(() => new Map(accounts.map((a) => [a.id, a])), [accounts]);
  const orderedIds = useMemo(() => items.map((i) => i.id), [items]);

  const load = useCallback(
    async (limit = PAGE, quiet = false) => {
      const seq = ++seqRef.current;
      if (!quiet) setLoading(true);
      else setMoreBusy(true);
      setErr(null);
      try {
        const res = await loadArchived({ account: acctFilter || undefined, limit, offset: 0 });
        if (seq !== seqRef.current) return;
        setItems(res.items);
        setTotal(res.total);
        setSel((prev) => syncSelectionWithItems(prev, res.items.map((x) => x.id)));
      } catch (e) {
        if (seq === seqRef.current) setErr(errText(e));
      } finally {
        if (seq === seqRef.current) {
          setLoading(false);
          setMoreBusy(false);
        }
      }
    },
    [acctFilter, loadArchived],
  );

  useEffect(() => {
    setSel(exitSelection());
    void load(PAGE, false);
  }, [load]);

  const unarchive = async (ids: string[]) => {
    if (ids.length === 0) return;
    setBusy(true);
    setErr(null);
    setNotice(null);
    try {
      const res = await onBatch({ action: 'unarchive', ids });
      setSel(exitSelection());
      setNotice(`已取消归档 ${res.done} 封邮件，下次同步将重新拉回`);
      onChanged();
      await load(Math.max(PAGE, items.length), false);
    } catch (e) {
      setErr(errText(e));
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'a') {
        const tag = (e.target as HTMLElement | null)?.tagName;
        if (tag === 'INPUT' || tag === 'TEXTAREA') return;
        if (orderedIds.length === 0) return;
        e.preventDefault();
        setSel(selectAllLoaded(orderedIds));
      } else if (e.key === 'Escape' && sel.ids.size > 0) {
        e.preventDefault();
        e.stopPropagation();
        setSel(exitSelection());
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [orderedIds, sel.ids.size]);

  const allChecked = orderedIds.length > 0 && sel.ids.size === orderedIds.length;
  const canMore = items.length < total;

  return (
    <div className="cz-mail-arch">
      <div className="cz-mail-arch__bar">
        <div className="cz-mail-arch__meta">
          <span className="cz-mail-arch__count">共 {total} 封已归档</span>
          {accounts.length > 1 && (
            <Select
              size="sm"
              className="cz-mail-arch__acct"
              aria-label="按邮箱筛选已归档"
              value={acctFilter || ALL_ACCTS}
              options={[
                { value: ALL_ACCTS, label: '所有邮箱' },
                ...accounts.map((a) => ({ value: a.id, label: a.label || a.email })),
              ]}
              onValueChange={(v) => setAcctFilter(v === ALL_ACCTS ? '' : v)}
            />
          )}
        </div>
        <div className="cz-mail-arch__ops">
          {items.length > 0 && (
            <Button
              size="sm"
              variant="ghost"
              disabled={busy}
              onClick={() => setSel(allChecked ? exitSelection() : selectAllLoaded(orderedIds))}
            >
              {allChecked ? '取消全选' : '全选'}
            </Button>
          )}
          {sel.ids.size > 0 && (
            <Button
              size="sm"
              variant="primary"
              loading={busy}
              onClick={() => void unarchive(Array.from(sel.ids))}
            >
              取消归档（{sel.ids.size}）
            </Button>
          )}
        </div>
      </div>

      {err && <div className="cz-mail-banner cz-mail-err" role="alert">{err}</div>}
      {notice && <div className="cz-mail-banner cz-mail-banner--ok" role="status">{notice}</div>}

      <div className="cz-mail-arch__scroll">
        {loading && items.length === 0 ? (
          <div className="cz-mail-list__skel" aria-label="正在读取">
            {Array.from({ length: 6 }, (_, i) => (
              <div key={i} className="cz-mail-skelrow">
                <span className="ui-skeleton cz-mail-skel--from" />
                <span className="ui-skeleton cz-mail-skel--line" />
              </div>
            ))}
          </div>
        ) : items.length === 0 ? (
          <div className="cz-mail-blank">
            <span className="cz-mail-blank__ic"><Icon name="inbox" size={22} /></span>
            <div className="cz-mail-blank__title">没有已归档的邮件</div>
            <div className="cz-mail-blank__sub">归档的邮件仅从本地列表移除，可随时在这里恢复</div>
          </div>
        ) : (
          <ul className="cz-mail-arch__list" role="listbox" aria-multiselectable="true" aria-label="已归档邮件">
            {items.map((it) => {
              const a = acctById.get(it.accountId);
              const checked = sel.ids.has(it.id);
              return (
                <li key={it.id}>
                  <div
                    role="option"
                    tabIndex={0}
                    aria-selected={checked}
                    className={`cz-mail-arch__row${checked ? ' is-checked' : ''}`}
                    style={a ? ({ '--acct': a.color } as React.CSSProperties) : undefined}
                    onClick={(e) => setSel((prev) => toggleSelect(prev, it.id, orderedIds, { shift: e.shiftKey }))}
                    onKeyDown={(e) => {
                      if (e.target !== e.currentTarget) return;
                      if (e.key === ' ' || e.key === 'Enter') {
                        e.preventDefault();
                        setSel((prev) => toggleSelect(prev, it.id, orderedIds, { shift: e.shiftKey }));
                      }
                    }}
                  >
                    <label className="ui-checkbox" onClick={(e) => e.stopPropagation()}>
                      <input
                        type="checkbox"
                        className="ui-checkbox__input"
                        checked={checked}
                        aria-label={`选择已归档邮件：${it.subject || '无主题'}`}
                        onChange={() => {}}
                        onClick={(e) => {
                          e.stopPropagation();
                          setSel((prev) => toggleSelect(prev, it.id, orderedIds, { shift: e.shiftKey }));
                        }}
                      />
                      <span className="ui-checkbox__box" aria-hidden="true" />
                    </label>
                    <span className="cz-mail-acct__dot" title={a ? a.label || a.email : undefined} aria-hidden="true" />
                    <div className="cz-mail-arch__info">
                      <div className="cz-mail-arch__top">
                        <span className="cz-mail-arch__from">{senderName(it.from)}</span>
                        <span className="cz-mail-arch__date">{listDate(it.date)}</span>
                      </div>
                      <div className="cz-mail-arch__sub">{it.subject || '（无主题）'}</div>
                    </div>
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={busy}
                      onClick={(e) => {
                        e.stopPropagation();
                        void unarchive([it.id]);
                      }}
                    >
                      取消归档
                    </Button>
                  </div>
                </li>
              );
            })}
            {canMore && (
              <li className="cz-mail-items__more">
                <Button size="sm" variant="ghost" loading={moreBusy} onClick={() => void load(items.length + PAGE, true)}>
                  加载更多
                </Button>
              </li>
            )}
          </ul>
        )}
      </div>
    </div>
  );
}
