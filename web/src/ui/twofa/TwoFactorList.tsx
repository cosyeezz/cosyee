import { formatTotpCode } from '../../core/twofa/totp';
import { issuerColorKey, issuerInitial, normalizeTagColor, type EntryViewItem, type GroupViewItem } from '../../core/twofa/tree';
import type { TwoFaTag, TwoFaGroup } from '../../core/twofa/types';
import { Icon } from '../icons/Icon';
import { CountdownRing } from './CountdownRing';
import { defaultVaultMemoClient } from '../../core/vault/memoClient';
import { PinCode } from '../vault/memo/PinCode';
import { copyPinOtp, useSyncedPinOtps } from '../vault/memo/usePinOtp';
import type { TwoFactorState } from './useTwoFactorTab';

/** 全局倒计时对应的标准周期 */
const STD_PERIOD = 30;
const EMPTY_GROUP_HINT = '把验证码拖到这里，或用「移动到…」';
function formatFooterSyncTime(iso?: string): string {
  if (!iso) return '尚未同步';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const diffSec = Math.max(0, Math.floor((Date.now() - d.getTime()) / 1000));
  if (diffSec < 60) return '刚刚同步';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟前同步`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)} 小时前同步`;
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${m}-${day} 同步`;
}

export function TwoFactorList({ state }: { state: TwoFactorState }) {
  const {
    panelRef, searchRef, stageRef, listRef, tagsRowRef, store, mailByOtpId, vm,
    tagMap, view, updateTagFade, enterGroup, navigateBreadcrumb, handleCopyEntry, selectEntry,
    handleCopySetupCmd, handleSearchKeyDown, handleSyncNow, openEntryContext, openGroupContext,
    toggleFilterTag, isEmptyVault, syncConfigured, hasStdPeriod, noTags, dragging, fixedNowMs, drag,
    rowHandlers, enterFormMode, currentGroupId, query, setQuery, selectedTags, setSelectedTags,
    activeKey, setActiveKey, selectedId, copiedId, setupCopied, setAddOpen, setCtxTarget,
    setCreateSubgroupParent, setCreateTagOpen, codes, tagFade,
  } = state;
  const synced = useSyncedPinOtps(state.showMemoPins);
  const keyword = query.trim().toLowerCase();
  const matches = selectedTags.length ? [] : synced.pins.filter(pin =>
    !keyword || `${pin.label || '动态验证码'} ${pin.title}`.toLowerCase().includes(keyword));
  const memoRows = matches.map(pin => (
    <button key={`memo:${pin.itemId}:${pin.id}`} type="button"
      className="vh-row vh-row--otp cz-2fa-row cz-2fa-memo"
      title="复制当前验证码，在来源备忘中编辑"
      onClick={async () => {
        try {
          if (await copyPinOtp(defaultVaultMemoClient, pin.itemId, pin.id)) state.flashToast('已复制验证码');
        } catch {
          state.flashToast('复制验证码失败，请重试');
        }
      }}>
      <span className="cz-2fa-av"><Icon name="pin" size={15} /></span>
      <span className="cz-2fa-row__info">
        <span className="cz-2fa-row__top">
          <span className="cz-2fa-row__issuer"><span>{pin.label || '动态验证码'}</span></span>
        </span>
        <span className="cz-2fa-row__sub">
          <span className="cz-2fa-row__account"><span>备忘 · {pin.title || '未命名'}</span></span>
        </span>
      </span>
      <PinCode client={defaultVaultMemoClient} itemId={pin.itemId} id={pin.id} period={pin.period} />
    </button>
  ));
  // 渲染单个验证码行
  const renderEntryRow = (item: EntryViewItem, rowKey: string, showPath: boolean, section: string | null) => {
    const { entry, groupPath } = item;
    const isActive = activeKey === rowKey;
    const isCopied = copiedId === entry.id;
    const isGhost = !!drag && drag.kind === 'entry' && drag.id === entry.id;
    const rawCode = codes[entry.id] ?? '------';
    const displayCode = formatTotpCode(rawCode);
    const avColor = issuerColorKey(entry.issuer || entry.account);
    const initial = issuerInitial(entry.issuer, entry.account);
    const entryTags = entry.tags.map((id) => tagMap.get(id)).filter((t): t is TwoFaTag => !!t);
    const linkedMails = mailByOtpId.get(entry.id) ?? [];
    const dragProps = section ? { 'data-drag-id': entry.id, ...rowHandlers('entry', entry.id, section) } : {};
    const selected = selectedId === entry.id;
    const row = (
      <div
        key={rowKey}
        data-row-key={rowKey}
        {...(isGhost ? { 'data-drag-ghost': '' } : {})}
        className={`vh-row vh-row--otp cz-2fa-row${isActive ? ' is-active' : ''}${isCopied ? ' is-copied' : ''}${isGhost ? ' is-ghost' : ''}${selected ? ' is-sel' : ''}`}
        role="button"
        tabIndex={0}
        onClick={() => void handleCopyEntry(entry)}
        onKeyDown={e => {
          if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) {
            e.preventDefault();
            void handleCopyEntry(entry);
          }
        }}
        onMouseEnter={() => setActiveKey(rowKey)}
        onContextMenu={(e) => openEntryContext(entry, e)}
        {...dragProps}
      >
        <span className={`cz-2fa-av is-c-${avColor}`} aria-hidden="true">
          {initial}
        </span>

        <div className="cz-2fa-row__info">
          <div className="cz-2fa-row__top">
            {entry.pinned && (
              <Icon name="bookmark-on" size={11} className="cz-2fa-pin-mark" title="已置顶" />
            )}
            <span className="cz-2fa-row__issuer" title={entry.issuer}><span>{entry.issuer}</span></span>
            {entryTags.length > 0 && (
              <span className="cz-2fa-row__dots" title={entryTags.map((t) => t.name).join(' · ')}>
                {entryTags.slice(0, 4).map((t) => (
                  <span key={t.id} className={`cz-2fa-tdot is-c-${normalizeTagColor(t.color)}`} />
                ))}
              </span>
            )}
          </div>
          <div className="cz-2fa-row__sub">
            {entry.account && (
              <span className="cz-2fa-row__account" title={entry.account}><span>{entry.account}</span></span>
            )}
            {linkedMails.length > 0 && (
              <span
                className="cz-2fa-mail-link"
                title={`关联邮箱：${linkedMails.map((m) => m.email).join('、')}`}
              >
                <Icon name="mail" size={11} />
                <span className="cz-2fa-mail-link__text">
                  {linkedMails[0].label || linkedMails[0].email}
                  {linkedMails.length > 1 ? ` +${linkedMails.length - 1}` : ''}
                </span>
              </span>
            )}
            {showPath && groupPath && (
              <span className="cz-2fa-row__path" title={groupPath}>
                <span>{entry.account || linkedMails.length > 0 ? '· ' : ''}{groupPath}</span>
              </span>
            )}
          </div>
        </div>

        <div className={`cz-2fa-code-slot${isCopied ? ' is-copied' : ''}`}>
          <span className="cz-2fa-code" aria-label={`验证码 ${rawCode}`}>{displayCode}</span>
          <span className="cz-2fa-copied" aria-live="polite">
            <Icon name="check" size={12} />
            <span>已复制</span>
          </span>
        </div>
        <div className="cz-2fa-tail">
          <span className="cz-2fa-tail__idle">
            {entry.period !== STD_PERIOD && <CountdownRing period={entry.period} fixedNowMs={fixedNowMs} />}
          </span>
          <button
            type="button"
            className="cz-2fa-more"
            title="更多操作"
            aria-label="更多操作"
            aria-haspopup="menu"
            onClick={(e) => {
              e.stopPropagation();
              const r = e.currentTarget.getBoundingClientRect();
              setCtxTarget({ kind: 'entry', entry, x: r.right - 160, y: r.bottom + 4 });
            }}
          >
            <Icon name="more" size={15} />
          </button>
        </div>
        <button type="button" className="vh-mini vh-mini--go" data-entry-id={entry.id} aria-label={'查看详情 ' + entry.issuer}
          onPointerDown={e => e.stopPropagation()}
          onClick={e => { e.stopPropagation(); selectEntry(entry.id); }}>
          <Icon name="chevron-right" size={14} />
        </button>
      </div>
    );
    return row;
  };

  // 渲染单个分组行
  const renderGroupRow = (item: GroupViewItem) => {
    const { group, entryCount } = item;
    const rowKey = `g:${group.id}`;
    const isActive = activeKey === rowKey;
    const isGhost = !!drag && drag.kind === 'group' && drag.id === group.id;
    const isDropTarget = !!drag && drag.intoGroupId === group.id;
    return (
      <div
        key={rowKey}
        data-row-key={rowKey}
        data-drag-id={group.id}
        data-drop-group={group.id}
        {...(isGhost ? { 'data-drag-ghost': '' } : {})}
        className={`cz-2fa-row cz-2fa-row--group${isActive ? ' is-active' : ''}${isGhost ? ' is-ghost' : ''}${isDropTarget ? ' is-drop-target' : ''}`}
        role="button"
        tabIndex={-1}
        onClick={() => enterGroup(group.id)}
        onMouseEnter={() => setActiveKey(rowKey)}
        onContextMenu={(e) => openGroupContext(group, e)}
        {...rowHandlers('group', group.id, 'groups')}
      >
        <span className="cz-2fa-folder-ic" aria-hidden="true">
          <Icon name={isDropTarget ? 'folder-open' : 'folder'} size={17} />
        </span>
        <span className="cz-2fa-group__name" title={group.name}><span>{group.name}</span></span>
        <span className="cz-2fa-group__count" title={`${entryCount} 个验证码`}>{entryCount}</span>
        <div className="cz-2fa-tail">
          <span className="cz-2fa-tail__idle">
            <Icon name="chevron-right" size={14} className="cz-2fa-group__chev" />
          </span>
          <button
            type="button"
            className="cz-2fa-more"
            title="分组操作"
            aria-label="分组操作"
            aria-haspopup="menu"
            onClick={(e) => {
              e.stopPropagation();
              const r = e.currentTarget.getBoundingClientRect();
              setCtxTarget({ kind: 'group', group, x: r.right - 160, y: r.bottom + 4 });
            }}
          >
            <Icon name="more" size={15} />
          </button>
        </div>
      </div>
    );
  };

  // 渲染面包屑（层级 > 2 时中间折叠为 …）。除当前层外的每一段都是拖放目标（data-crumb；空串 = 根）
  const renderBreadcrumb = (chain: TwoFaGroup[]) => {
    const collapsed = chain.length > 2;
    const middleNames = collapsed ? chain.slice(0, -2).map((g) => g.name).join(' / ') : '';
    const parentGroup = collapsed ? chain[chain.length - 2]! : chain.length === 2 ? chain[0]! : null;
    const currentGroup = chain[chain.length - 1]!;
    const dropOn = (gid: string | null) => (drag && drag.crumbId === gid ? ' is-drop' : '');

    return (
      <div className="cz-2fa-crumbbar">
        <nav className="cz-2fa-crumbs" aria-label="分组路径">
          <button
            type="button"
            className={`cz-2fa-crumb is-root${dropOn(null)}`}
            data-crumb=""
            onClick={() => navigateBreadcrumb(null)}
          >
            全部
          </button>
          {collapsed && (
            <>
              <span className="cz-2fa-crumb-sep">/</span>
              <button
                type="button"
                className={`cz-2fa-crumb is-ellipsis${dropOn(chain[chain.length - 3]!.id)}`}
                data-crumb={chain[chain.length - 3]!.id}
                title={middleNames}
                onClick={() => navigateBreadcrumb(chain[chain.length - 3]!.id)}
              >
                …
              </button>
            </>
          )}
          {parentGroup && (
            <>
              <span className="cz-2fa-crumb-sep">/</span>
              <button
                type="button"
                className={`cz-2fa-crumb${dropOn(parentGroup.id)}`}
                data-crumb={parentGroup.id}
                title={parentGroup.name}
                onClick={() => navigateBreadcrumb(parentGroup.id)}
              >
                {parentGroup.name}
              </button>
            </>
          )}
          <span className="cz-2fa-crumb-sep">/</span>
          <span className="cz-2fa-crumb is-cur" title={currentGroup.name}>
            {currentGroup.name}
          </span>
        </nav>
        <button
          type="button"
          className="cz-2fa-subbtn"
          title="在此分组下新建子分组"
          onClick={() => setCreateSubgroupParent({ parentId: currentGroup.id })}
        >
          <Icon name="folder-plus" size={13} />
          <span>新建子分组</span>
        </button>
      </div>
    );
  };

  return (
    <div ref={panelRef} className={`vh-list__inner cz-2fa-pop${dragging ? ' is-dragging' : ''}${dragging && (drag?.intoGroupId != null || drag?.crumbId !== undefined) ? ' is-into' : ''}`}>
      <header className="cz-2fa-head">
        <div className="cz-2fa-search">
          <Icon name="search" size={14} className="cz-2fa-search__ic" />
          <input
            ref={searchRef}
            className="cz-2fa-search__input"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={handleSearchKeyDown}
            placeholder="搜索名称、账号、标签"
            aria-label="搜索验证码"
          />
          {query ? (
            <button
              type="button"
              className="cz-2fa-search__clear"
              aria-label="清空搜索"
              onClick={() => {
                setQuery('');
                searchRef.current?.focus();
              }}
            >
              <Icon name="close" size={12} />
            </button>
          ) : (
            noTags && (
              <button
                type="button"
                className="cz-2fa-search__tag"
                title="新建标签"
                aria-label="新建标签"
                onClick={() => setCreateTagOpen(true)}
              >
                <Icon name="tag" size={13} />
              </button>
            )
          )}
        </div>

        {hasStdPeriod && (
          <div className="cz-2fa-gcd" aria-label="验证码刷新倒计时">
            <CountdownRing period={STD_PERIOD} fixedNowMs={fixedNowMs} size={20} inline />
          </div>
        )}

      </header>

      {/* 标签筛选行：可多选（交集）、横向滚动、两端渐隐。没有任何标签时整行折叠，入口收进搜索框右侧的小图标 */}
      {!noTags && (
        <div
          className={`cz-2fa-tags-wrap${tagFade.left ? ' has-left' : ''}${tagFade.right ? ' has-right' : ''}`}
        >
          <div
            ref={tagsRowRef}
            className="cz-2fa-tags"
            onScroll={updateTagFade}
            role="toolbar"
            aria-label="按标签筛选"
          >
            {store.data.tags.map((t) => {
              const on = selectedTags.includes(t.id);
              const c = normalizeTagColor(t.color);
              return (
                <button
                  key={t.id}
                  type="button"
                  className={`cz-2fa-chip is-c-${c}${on ? ' is-on' : ''}`}
                  aria-pressed={on}
                  onClick={() => toggleFilterTag(t.id)}
                >
                  <span className="cz-2fa-chip__dot" />
                  <span>{t.name}</span>
                </button>
              );
            })}
            <button
              type="button"
              className="cz-2fa-chip is-add"
              title="新建标签"
              aria-label="新建标签"
              onClick={() => setCreateTagOpen(true)}
            >
              <Icon name="plus" size={11} />
            </button>
          </div>
        </div>
      )}

      {/* 未配置同步提示条 */}
      {store.loaded && !syncConfigured && (
        <div className="cz-2fa-banner">
          <div className="cz-2fa-banner__text">
            <span className="cz-2fa-banner__title">尚未开启云端加密同步</span>
            <span className="cz-2fa-banner__desc">复制指令发到对话，即可自动配置私有仓库备份</span>
          </div>
          <button
            type="button"
            className={`cz-2fa-banner__btn${setupCopied ? ' is-copied' : ''}`}
            onClick={() => void handleCopySetupCmd()}
          >
            <Icon name={setupCopied ? 'check' : 'copy'} size={12} />
            <span>{setupCopied ? '已复制' : '复制'}</span>
          </button>
        </div>
      )}

      {/* 分组面包屑 */}
      {vm.mode === 'group' && renderBreadcrumb(vm.breadcrumb)}

      {/* 列表滚动主区 */}
      <div ref={listRef} className="cz-2fa-body">
        <div ref={stageRef} className="cz-2fa-stage">
          {synced.error && <div role="alert" className="cz-2fa-state">备忘验证码加载失败</div>}
          {store.loading && !store.loaded ? (
            <div className="cz-2fa-state">
              <div className="cz-2fa-skel" />
              <div className="cz-2fa-skel" />
              <div className="cz-2fa-skel" />
            </div>
          ) : store.error && !store.loaded ? (
            <div className="cz-2fa-empty">
              <Icon name="info" size={22} className="cz-2fa-empty__ic" />
              <div className="cz-2fa-empty__title">无法加载验证码</div>
              <div className="cz-2fa-empty__desc">{store.error}</div>
              <button type="button" className="cz-2fa-btn" onClick={() => void store.refresh(false)}>
                重试
              </button>
            </div>
          ) : isEmptyVault && !synced.pins.length && vm.mode !== 'search' ? (
            <div className="cz-2fa-empty">
              <span className="cz-2fa-empty__badge">
                <Icon name="twofa" size={22} />
              </span>
              <div className="cz-2fa-empty__title">还没有动态验证码</div>
              <div className="cz-2fa-empty__desc">扫描二维码、手动输入，或从其他验证器导入备份</div>
              <div className="cz-2fa-empty__acts">
                <button type="button" className="cz-2fa-btn is-primary" onClick={() => setAddOpen(true)}>
                  <Icon name="plus" size={13} />
                  <span>添加验证码</span>
                </button>
                <button
                  type="button"
                  className="cz-2fa-btn"
                  onClick={() => enterFormMode({ kind: 'import', method: 'backup' }, true)}
                >
                  <Icon name="upload" size={13} />
                  <span>导入</span>
                </button>
              </div>
            </div>
          ) : vm.mode === 'search' ? (
            view.entries.length === 0 && !memoRows.length ? (
              <div className="cz-2fa-empty">
                <Icon name="search" size={20} className="cz-2fa-empty__ic" />
                <div className="cz-2fa-empty__title">没有匹配的验证码</div>
                <div className="cz-2fa-empty__desc">换个关键词，或减少已选标签试试</div>
                <button
                  type="button"
                  className="cz-2fa-btn"
                  onClick={() => {
                    setQuery('');
                    setSelectedTags([]);
                    searchRef.current?.focus();
                  }}
                >
                  清空筛选
                </button>
              </div>
            ) : (
              <div className="cz-2fa-list">
                {view.entries.map((item) => renderEntryRow(item, `s:${item.entry.id}`, true, null))}
                {memoRows}
              </div>
            )
          ) : vm.mode === 'root' ? (
            <div className="cz-2fa-list">
              {view.pinned.length > 0 && (
                <div className="cz-2fa-sec" data-drag-section-el="pinned">
                  {view.pinned.map((item) => renderEntryRow(item, `p:${item.entry.id}`, true, 'pinned'))}
                </div>
              )}
              {view.groups.length > 0 && (
                <div className="cz-2fa-sec" data-drag-section-el="groups">
                  {view.groups.map((g) => renderGroupRow(g))}
                </div>
              )}
              {view.entries.length > 0 && (
                <div className="cz-2fa-sec" data-drag-section-el="entries">
                  {view.entries.map((item) => renderEntryRow(item, `u:${item.entry.id}`, false, 'entries'))}
                </div>
              )}
              {memoRows.length > 0 && <div className="cz-2fa-sec">{memoRows}</div>}
            </div>
          ) : view.groups.length === 0 && view.entries.length === 0 ? (
            <div className="cz-2fa-empty">
              <span className="cz-2fa-empty__badge is-folder">
                <Icon name="folder-open" size={22} />
              </span>
              <div className="cz-2fa-empty__title">这个分组还是空的</div>
              <div className="cz-2fa-empty__desc">{EMPTY_GROUP_HINT}</div>
              <div className="cz-2fa-empty__acts">
                <button type="button" className="cz-2fa-btn is-primary" onClick={() => setAddOpen(true)}>
                  <Icon name="plus" size={13} />
                  <span>在此添加</span>
                </button>
                <button
                  type="button"
                  className="cz-2fa-btn"
                  onClick={() => setCreateSubgroupParent({ parentId: currentGroupId })}
                >
                  <Icon name="folder-plus" size={13} />
                  <span>新建子分组</span>
                </button>
              </div>
            </div>
          ) : (
            <div className="cz-2fa-list">
              {view.groups.length > 0 && (
                <div className="cz-2fa-sec" data-drag-section-el="groups">
                  {view.groups.map((g) => renderGroupRow(g))}
                </div>
              )}
              {view.entries.length > 0 && (
                <div className="cz-2fa-sec" data-drag-section-el="entries">
                  {view.entries.map((item) => renderEntryRow(item, `e:${item.entry.id}`, false, 'entries'))}
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      {/* 已配置同步时的轻量底栏状态 */}
      {store.loaded && syncConfigured && (
        <footer className="cz-2fa-foot">
          <button
            type="button"
            className="cz-2fa-foot__sync"
            disabled={store.syncing}
            onClick={() => void handleSyncNow()}
            title={store.data.sync.lastError || store.data.sync.repo || '点击立即同步'}
          >
            <span
              className={`cz-2fa-dot${store.data.sync.lastError ? ' is-err' : ' is-ok'}${store.syncing ? ' is-busy' : ''}`}
            />
            <span className="cz-2fa-foot__txt">
              {store.syncing
                ? '正在同步…'
                : store.data.sync.lastError
                  ? `同步异常：${store.data.sync.lastError}`
                  : formatFooterSyncTime(store.data.sync.lastSyncAt)}
            </span>
          </button>
          <span className="cz-2fa-foot__count">{store.data.entries.length + synced.pins.length} 项</span>
        </footer>
      )}
    </div>
  );
}
