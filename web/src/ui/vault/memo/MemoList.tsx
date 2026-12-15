import { useVaultStatus } from '../../../core/vault/store';
import { Button, Chip, SegmentedControl, SortableList, TextField } from '../../kit';
import { Icon } from '../../icons/Icon';
import type { MemoData } from './useMemoTab';
import { MemoRow } from './MemoRow';

const SORTS = [
  { value: 'frequent', label: '常用' },
  { value: 'recent', label: '最近修改' },
] as const;

const EMPTY_COPY: Record<'login' | 'note', { title: string; hint: string }> = {
  login: { title: '还没有账号', hint: '在会话里让 AI「记一下这个账号」，或点「新建」粘贴原文整理。' },
  note: { title: '还没有备忘', hint: '记点什么：配置步骤、地址、备忘，都可以交给模型整理成条目。' },
};


export function MemoList({ data, closeDrawer, onEnterSubView }: {
  data: MemoData;
  closeDrawer: () => void;
  onEnterSubView?: (fromList: boolean) => void;
}) {
  const status = useVaultStatus();
  const sync = status?.syncing ? '同步中…' : status?.lastError ? '同步失败' :
    status?.state === 'enabled' && status.lastSyncAt ? '已同步' : '';
  const { store, client, memoType, settings, input, setInput, activeTag, setActiveTag, allTags, sort, manualSort, chooseSort, reorderGroups,
    shown, selected, openItem, editItem, showToast, record, togglePin, withUnlock, setView } = data;
  const { aiSearch, setAiSearch, query, setQuery, error, loading, fallback } = store;
  const searchEnabled = settings?.ai.search.enabled ?? true;
  const emptyCopy = EMPTY_COPY[memoType];
  const renderRow = (it: MemoData['shown'][number]) => (
    <MemoRow
      key={it.id}
      item={it}
      kind={memoType}
      client={client}
      open={selected?.id === it.id}
      onToggle={() => { onEnterSubView?.(false); openItem(it.id); closeDrawer(); }}
      onEdit={() => { onEnterSubView?.(true); editItem(it.id); closeDrawer(); }}
      onToast={showToast}
      withUnlock={withUnlock}
      onUsed={() => record(it.id)}
      onTogglePin={() => void togglePin(it)}
      profileLabel={data.profileLabel}
    />
  );
  return (
    <div className="vh-list__inner vh-memo-list">
      <div className="vh-list__tools">
        <TextField
          size="sm"
          type="search"
          aria-label="搜索"
          className={aiSearch ? 'cz-vault-search is-ai' : 'cz-vault-search'}
          placeholder={aiSearch ? '描述要找的内容，回车搜索' : '搜索，支持拼音首字母'}
          prefix={<Icon name={aiSearch ? 'wand' : 'search'} size={13} />}
          suffix={
            <button
              type="button"
              className="cz-vault-search__ai"
              aria-pressed={aiSearch}
              disabled={!searchEnabled}
              title={searchEnabled ? (aiSearch ? '关闭 AI 搜索' : '用搜索模型理解你的描述') : '搜索模型已在设置中关闭'}
              onClick={() => {
                setAiSearch(!aiSearch);
                setQuery(aiSearch ? input : '');
              }}
            >
              <Icon name="wand" size={11} />
              AI
            </button>
          }
          value={input}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
              e.preventDefault();
              setQuery(input);
            }
          }}
        />
        <div className="cz-vault-bar__row">
          {allTags.length > 0 && (
            <div className="vh-chips cz-vault-bar__tags" role="group" aria-label="按标签筛选">
              {allTags.map((t) => (
                <Chip
                  key={t}
                  size="sm"
                  variant={activeTag === t ? 'accent' : 'neutral'}
                  aria-pressed={activeTag === t}
                  onClick={() => setActiveTag(activeTag === t ? null : t)}
                >
                  {t}
                </Chip>
              ))}
            </div>
          )}
        </div>
        {aiSearch && fallback && query && <p className="cz-vault-bar__hint">模型不可用，已改用本地搜索</p>}
      </div>
      <div className="vh-list__scroll">
        {error ? (
          <div className="cz-vault-empty">
            <p className="cz-vault-empty__title">加载失败</p>
            <p>{error.message}</p>
            <Button variant="neutral" size="sm" onClick={() => void store.refresh()}>
              重试
            </Button>
          </div>
        ) : shown.length === 0 && !loading ? (
          query || activeTag ? (
            <div className="cz-vault-empty">
              <p className="cz-vault-empty__title">没有找到</p>
              <p>{aiSearch ? '换个说法试试' : '试试拼音首字母，或打开 AI 搜索'}</p>
            </div>
          ) : (
            <div className="cz-vault-empty">
              <Icon name={memoType === 'note' ? 'pencil' : 'key'} size={20} />
              <p className="cz-vault-empty__title">{emptyCopy.title}</p>
              <p>{emptyCopy.hint}</p>
              <Button variant="neutral" size="sm" onClick={() => { onEnterSubView?.(true); setView('compose'); closeDrawer(); }}>
                <Icon name="plus" size={13} />
                新建
              </Button>
            </div>
          )
        ) : (
          memoType === 'login' ? (
            <SortableList className="vh-group-order" label="账号" disabled={!!(query || input || activeTag || loading)}
              items={shown.map(it => ({ id: it.id, summary: renderRow(it) }))} onReorder={reorderGroups} />
          ) : (
            <ul className="vh-rows" aria-label="备忘">
              {shown.map(it => <li key={it.id}>{renderRow(it)}</li>)}
            </ul>
          )
        )}
      </div>
      <div className="vh-list__foot">
        {shown.length} {memoType === 'note' ? '条备忘' : '个账号'}{loading ? ' · 正在读取…' : sync && ' · ' + sync}
        <SegmentedControl
          className="cz-vault-bar__sort"
          aria-label="排序方式"
          size="sm"
          items={memoType === 'login' ? [...SORTS, { value: 'manual', label: '手动' }] : SORTS}
          value={manualSort ? 'manual' : sort}
          onChange={chooseSort}
        />
      </div>
    </div>
  );
}
