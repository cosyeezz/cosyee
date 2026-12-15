import { useEffect, useRef, type CSSProperties } from 'react';
import { Icon } from '../icons/Icon';
import { Button, Chip, IconButton, TextField } from '../kit';
import { enterSelection, exitSelection, selectAllFiltered } from './mailSelection';
import { CATEGORIES } from './MailRail';
import { MailRow } from './MailRow';
import type { MailData } from './useMailData';

export function MailList({ data, mobile }: { data: MailData; mobile?: boolean }) {
  const {
    queryDraft, setQueryDraft, query, setQuery, clearSearch, sel, setSel, listLoading, reauthAccounts,
    setReauthId, view, setView, list, acctById, selectedCount, batchBusy, runBatch, orderedIds, batchNotice,
    setBatchNotice, listErr, loadList, category, pickCategory, acctFilter, pickAcct, accountRows,
    setBatchDialog, navigate, selId, openMessage, handleToggleSelect, setRowMenu,
    canMore, moreBusy, loadMore, subtitle, closeDrawer,
  } = data;
  const activeCat = CATEGORIES.find((c) => c.id === category);
  const scroll = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (selId && !listLoading) scroll.current?.querySelector('[aria-current="true"]')?.scrollIntoView?.({ block: 'nearest' });
  }, [selId, listLoading]);
  return (
    <section className="vh-list__inner cz-mail-list" aria-label="邮件列表" aria-busy={listLoading}>
      <div className="vh-list__tools">
        <TextField
          size="sm"
          type="search"
          placeholder="搜索邮件"
          aria-label="搜索邮件"
          value={queryDraft}
          onChange={(e) => setQueryDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') setQuery(queryDraft.trim());
            // Esc 先清空搜索；框已空时才交给面板关闭
            if (e.key === 'Escape' && (queryDraft || query)) {
              e.preventDefault();
              e.stopPropagation();
              clearSearch();
            }
          }}
          prefix={<Icon name="search" size={14} />}
        />
        <Button
          size="sm"
          variant={sel.active ? 'neutral' : 'ghost'}
          onClick={() => setSel((prev) => (prev.active ? exitSelection() : enterSelection(prev)))}
        >
          {sel.active ? '完成' : '选择'}
        </Button>
      </div>
      {mobile && (
        <div className="cz-mail-mnav" aria-label="邮箱与分类筛选">
          <div className="cz-mail-mrow" role="group" aria-label="邮箱与视图">
            {accountRows.length > 1 && (
              <Chip
                size="sm"
                selected={!acctFilter && view === 'inbox'}
                onClick={() => { navigate('inbox'); pickAcct(''); }}
              >
                所有邮箱
              </Chip>
            )}
            {accountRows.length > 1 && accountRows.map((a) => (
              <Chip
                key={a.id}
                size="sm"
                selected={acctFilter === a.id && view === 'inbox'}
                onClick={() => { navigate('inbox'); pickAcct(a.id); }}
              >
                <i className="cz-mail-acct__dot" style={{ '--acct': a.color } as CSSProperties} />
                <span>{a.name}</span>
                {a.unread > 0 && <em>{a.unread}</em>}
              </Chip>
            ))}
            <Chip size="sm" selected={view === 'digests'} onClick={() => navigate('digests')}>
              <Icon name="wand" size={12} />整理
            </Chip>
            <Chip size="sm" selected={view === 'archived'} onClick={() => navigate('archived')}>
              <Icon name="download" size={12} />归档{list.archivedCount > 0 ? ` ${list.archivedCount}` : ''}
            </Chip>
            <Chip size="sm" selected={view === 'accounts'} onClick={() => navigate('accounts')}>
              <Icon name="mail" size={12} />管理邮箱
            </Chip>
          </div>
          <div className="cz-mail-mrow" role="group" aria-label="邮件分类">
            {CATEGORIES.map((c) => {
              const count = list.counts[c.id] ?? 0;
              return (
                <Chip
                  key={c.id}
                  size="sm"
                  selected={category === c.id && view === 'inbox'}
                  onClick={() => { navigate('inbox'); pickCategory(c.id); }}
                >
                  {c.id !== 'all' && <i className={`vh-rail__cat vh-rail__cat--${c.id === 'subscription' ? 'sub' : c.id}`} />}
                  <span>{c.name}</span>
                  {count > 0 && <em>{count}</em>}
                </Chip>
              );
            })}
            {activeCat?.cleanable && (list.counts[activeCat.id] ?? 0) > 0 && (
              <IconButton
                size="sm"
                title={`一键清理「${activeCat.name}」…`}
                aria-label={`一键清理「${activeCat.name}」`}
                onClick={() =>
                  setBatchDialog({
                    kind: 'category-clean',
                    category: activeCat.id,
                    categoryName: activeCat.name,
                    accountId: acctFilter || undefined,
                  })
                }
              >
                <Icon name="trash" size={12} />
              </IconButton>
            )}
          </div>
        </div>
      )}
      {reauthAccounts.length > 0 && (
        <div className="cz-mail-banner cz-mail-banner--warn" role="alert">
          <span>{reauthAccounts.map((a) => a.label || a.email).join('、')} 的微软登录已失效</span>
          <Button size="sm" variant="ghost" onClick={() => { closeDrawer(); setReauthId(reauthAccounts[0].id); setView('accounts'); }}>重新登录</Button>
        </div>
      )}
      {list.errors.filter((er) => !acctById.get(er.accountId)?.needsReauth).length > 0 && (
        <div className="cz-mail-banner" role="alert">
          {list.errors.filter((er) => !acctById.get(er.accountId)?.needsReauth).map((er) => (
            <div key={er.accountId} className="cz-mail-err">
              <b>{acctById.get(er.accountId)?.label || acctById.get(er.accountId)?.email || er.accountId}</b>：{er.message}
            </div>
          ))}
        </div>
      )}

      {sel.active && (
        <div className="cz-mail-selbar" role="toolbar" aria-label="批量操作">
          <div className="cz-mail-selbar__row">
            <span className="cz-mail-selbar__count">
              已选 <b>{selectedCount}</b> 封
            </span>
            <div className="cz-mail-selbar__acts">
              <Button size="sm" variant="neutral" disabled={selectedCount === 0 || batchBusy} loading={batchBusy} onClick={() => void runBatch('archive')}>
                归档
              </Button>
              <Button size="sm" variant="ghost" disabled={selectedCount === 0 || batchBusy} onClick={() => void runBatch('seen')}>
                标已读
              </Button>
              <Button size="sm" variant="ghost" disabled={selectedCount === 0 || batchBusy} onClick={() => void runBatch('unseen')}>
                标未读
              </Button>
              <Button size="sm" variant="ghost" disabled={batchBusy} onClick={() => setSel(exitSelection())}>
                取消
              </Button>
            </div>
          </div>
          {list.total > 0 && !sel.allFiltered && (
            <div className="cz-mail-selbar__all">
              <button
                type="button"
                className="ui-link"
                disabled={batchBusy}
                onClick={() => setSel(selectAllFiltered(orderedIds))}
              >
                全选当前筛选结果（共 {list.total} 封）
              </button>
            </div>
          )}
          {sel.allFiltered && (
            <div className="cz-mail-selbar__all">
              已选中当前筛选下的全部 {list.total} 封邮件
            </div>
          )}
        </div>
      )}

      {batchNotice && (
        <div
          className={`cz-mail-banner${batchNotice.tone === 'ok' ? ' cz-mail-banner--ok' : batchNotice.tone === 'warn' ? ' cz-mail-banner--warn' : ''}`}
          role={batchNotice.tone === 'err' ? 'alert' : 'status'}
        >
          <span className={batchNotice.tone === 'err' ? 'cz-mail-err' : undefined}>{batchNotice.text}</span>
          <IconButton size="sm" aria-label="关闭提示" onClick={() => setBatchNotice(null)}>
            <Icon name="close" size={12} />
          </IconButton>
        </div>
      )}

      {query && (
        <div className="cz-mail-searchbar" role="status" aria-live="polite">
          <Icon name={listLoading ? 'refresh' : 'search'} size={13} className={listLoading ? 'cz-mail-spin' : undefined} />
          <span className="cz-mail-searchbar__text">
            {listLoading ? (
              <>正在搜索「<b>{query}</b>」…</>
            ) : (
              <>「<b>{query}</b>」的结果 · {list.total} 封{list.errors.length > 0 ? '（部分邮箱未能搜索）' : ''}</>
            )}
          </span>
          <Button size="sm" variant="ghost" onClick={clearSearch}>清除搜索</Button>
        </div>
      )}

      <div className="cz-mail-list__scroll" ref={scroll}>
        {listErr ? (
          <div className="cz-mail-blank" role="alert">
            <div className="cz-mail-blank__title">读取失败</div>
            <div className="cz-mail-err">{listErr}</div>
            <Button size="sm" variant="neutral" onClick={() => void loadList()}>重试</Button>
          </div>
        ) : listLoading && list.items.length === 0 ? (
          <div className="cz-mail-list__skel" aria-label="正在读取">
            {Array.from({ length: 7 }, (_, i) => (
              <div key={i} className="cz-mail-skelrow">
                <span className="ui-skeleton cz-mail-skel--from" />
                <span className="ui-skeleton cz-mail-skel--line" />
                <span className="ui-skeleton cz-mail-skel--short" />
              </div>
            ))}
          </div>
        ) : list.items.length === 0 ? (
          <div className="cz-mail-blank">
            <span className="cz-mail-blank__ic"><Icon name={query ? 'search' : CATEGORIES.find((c) => c.id === category)?.icon ?? 'inbox'} size={22} /></span>
            <div className="cz-mail-blank__sub">
              {query ? `没有找到「${query}」相关的邮件` : category === 'all' ? '收件箱是空的' : `没有${CATEGORIES.find((c) => c.id === category)?.name}邮件`}
            </div>
          </div>
        ) : (
          <ul
            className={`cz-mail-items${listLoading && query ? ' is-stale' : ''}`}
            role="listbox"
            aria-multiselectable={sel.active || undefined}
            aria-label="邮件列表"
          >
            {list.items.map((it) => (
              <MailRow
                key={it.id}
                item={it}
                account={acctById.get(it.accountId)}
                query={query}
                current={selId === it.id}
                selectMode={sel.active}
                checked={sel.allFiltered || sel.ids.has(it.id)}
                onOpen={(id) => { closeDrawer(); setView('inbox'); void openMessage(id); }}
                onToggleSelect={handleToggleSelect}
                onContextMenu={(item, at) => setRowMenu({ item, at })}
                onMoreMenu={(item, anchor) => setRowMenu({ item, anchor })}
              />
            ))}
            {canMore && (
              <li className="cz-mail-items__more">
                <Button size="sm" variant="ghost" loading={moreBusy || (listLoading && list.items.length > 0)} onClick={loadMore}>加载更多</Button>
              </li>
            )}
          </ul>
        )}
      </div>
      <div className="vh-list__foot">{subtitle}</div>
    </section>
  );
}
