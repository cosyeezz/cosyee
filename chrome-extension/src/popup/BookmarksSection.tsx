import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { send, type Operations } from '../lib/messages';
import type { Move, Plan } from '../bookmarks/plan';
import { Button, Icon } from '../ui/kit';
import { errorText } from '../ui/format';
import type { Notice } from './Popup';

type Status = Operations['bookmarks'][1];

/** 按目的地分组：先「放上书签栏」，再按分类名。 */
function groups(moves: Move[]) {
  const map = new Map<string, Move[]>();
  for (const m of moves) {
    const key = m.to === 'bar' ? '放上书签栏' : `移入 整理 › ${m.category ?? '未分类'}`;
    map.set(key, [...(map.get(key) ?? []), m]);
  }
  return [...map].sort(([a], [b]) => (a === '放上书签栏' ? -1 : b === '放上书签栏' ? 1 : a.localeCompare(b, 'zh')));
}

export function BookmarksSection(p: { online: boolean; notify: (n: Notice) => void }) {
  const [open, setOpen] = useState(false);
  const [status, setStatus] = useState<Status | null>(null);
  const [busy, setBusy] = useState<'preview' | 'confirm' | 'undo' | 'backup' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [showDup, setShowDup] = useState(false);
  const ref = useRef<HTMLElement>(null);

  const load = useCallback(() => send({ type: 'bookmarks' }).then(setStatus, e => setError(errorText(e))), []);
  useEffect(() => { load(); }, [load]);
  useEffect(() => {
    // 展开即视为已看到本次整理结果，清掉角标。
    if (!open) return;
    chrome.action?.setBadgeText({ text: '' }).catch(() => {});
    // 弹窗高度有限，展开后把折叠区滚到可见处。
    requestAnimationFrame(() => ref.current?.scrollIntoView({ block: 'start', behavior: 'smooth' }));
  }, [open, status]);

  const run = async (kind: 'preview' | 'confirm' | 'undo', task: () => Promise<unknown>, done?: string) => {
    setBusy(kind);
    setError(null);
    try {
      await task();
      if (done) p.notify({ text: done, variant: 'ok' });
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(null);
      load();
    }
  };
  const exportBackup = async () => {
    setBusy('backup');
    try {
      const tree = await send({ type: 'backup' });
      const blob = new Blob([JSON.stringify(tree, null, 2)], { type: 'application/json' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `chrome-bookmarks-backup-${new Date().toISOString().slice(0, 10)}.json`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    } catch (e) { setError(errorText(e)); } finally { setBusy(null); }
  };

  const preview = status?.preview;
  const summary = !status ? '' : preview ? `待确认 ${preview.moves.length} 项`
    : !status.started ? '未开始' : status.last ? `上次移动 ${status.last.moves.length} 个` : '每天自动整理';

  return (
    <section ref={ref} className={'cx-bm' + (open ? ' is-open' : '')}>
      <button type="button" className="cx-bm__head" aria-expanded={open} onClick={() => setOpen(v => !v)}>
        <Icon name="chevron-right" size={14} className="cx-bm__chev" />
        <span className="cx-bm__title">书签整理</span>
        <span className="cx-bm__sum">{summary}</span>
      </button>
      {open && status && (
        <div className="cx-bm__body">
          {preview ? (
            <PreviewBlock plan={preview} busy={busy} online={p.online}
              onConfirm={() => run('confirm', () => send({ type: 'confirm' }), '已整理，书签栏右侧「整理」文件夹里能找到移走的书签')}
              onRefresh={() => run('preview', () => send({ type: 'preview' }))} />
          ) : !status.started ? (
            <>
              <p className="cx-bm__text">书签栏只留最常点的 10 个，其余按分类移进书签栏最右侧的「整理」文件夹。只移动、不删除；首次整理会先备份全部书签，给你看预览，确认后才动。</p>
              {!p.online && <p className="cx-bm__text cx-muted">Cosyee 未连接时分类不可用，需要分类的书签会先放进「未分类」。</p>}
              <div className="cx-bm__actions">
                <Button size="sm" variant="primary" loading={busy === 'preview'} onClick={() => run('preview', () => send({ type: 'preview' }))}>备份并生成预览</Button>
              </div>
            </>
          ) : (
            <>
              <p className="cx-bm__text">
                每天自动整理一次。{status.last ? (status.last.moves.length ? `上次移动了 ${status.last.moves.length} 个书签。` : '上次没有需要移动的书签。') : ''}
              </p>
              {status.last && status.last.moves.length > 0 && <MoveGroups moves={status.last.moves} />}
              <div className="cx-bm__actions">
                {status.canUndo && (
                  <Button size="sm" loading={busy === 'undo'} disabled={!!busy && busy !== 'undo'}
                    onClick={() => run('undo', () => send({ type: 'undoBookmarks' }), '已撤销上次整理，书签回到原位')}>
                    <Icon name="undo" size={14} />撤销上次整理
                  </Button>
                )}
                <Button size="sm" variant="ghost" loading={busy === 'preview'} disabled={!!busy && busy !== 'preview'}
                  onClick={() => run('preview', () => send({ type: 'preview' }))}>现在整理</Button>
              </div>
            </>
          )}

          {error && <p className="cx-bm__error" role="alert">{error}</p>}

          <div className="cx-bm__foot">
            {(status.started || preview) && (
              <Button size="sm" variant="ghost" loading={busy === 'backup'} onClick={exportBackup}>
                <Icon name="download" size={14} />导出备份 JSON
              </Button>
            )}
            {status.duplicates.length > 0 && (
              <Button size="sm" variant="ghost" aria-expanded={showDup} onClick={() => setShowDup(v => !v)}>
                重复网址 {status.duplicates.length} 组
              </Button>
            )}
          </div>
          {showDup && (
            <ul className="cx-bm__dups" aria-label="重复网址（只列出，不合并）">
              {status.duplicates.map(d => (
                <li key={d.url} className="cx-ellipsis" title={d.url}><b>{d.ids.length}×</b> {d.url}</li>
              ))}
            </ul>
          )}
        </div>
      )}
    </section>
  );
}

function PreviewBlock(p: { plan: Plan; busy: string | null; online: boolean; onConfirm: () => void; onRefresh: () => void }) {
  const n = p.plan.moves.length;
  return (
    <>
      {p.plan.pause && (
        <div className="cx-note cx-note--warn" role="alert">
          <Icon name="alert" size={14} className="cx-note__icon" />
          <span className="cx-note__body">这次要把 {p.plan.demotions} 个书签移出书签栏，超过现有的一半。可能是浏览记录被清空导致点击数归零，确认没问题再执行。</span>
        </div>
      )}
      <p className="cx-bm__text">{n ? `预览：将移动 ${n} 个书签。确认前不会改动任何书签。` : '预览：没有需要移动的书签。'}</p>
      {n > 0 && <MoveGroups moves={p.plan.moves} />}
      <div className="cx-bm__actions">
        <Button size="sm" variant="primary" loading={p.busy === 'confirm'} disabled={!!p.busy && p.busy !== 'confirm'} onClick={p.onConfirm}>
          {n ? `确认移动 ${n} 个` : '确认'}
        </Button>
        <Button size="sm" variant="ghost" loading={p.busy === 'preview'} disabled={!!p.busy && p.busy !== 'preview'} onClick={p.onRefresh}>重新预览</Button>
      </div>
    </>
  );
}

function MoveGroups({ moves }: { moves: Move[] }) {
  const list = useMemo(() => groups(moves), [moves]);
  return (
    <div className="cx-bm__groups">
      {list.map(([name, ms]) => (
        <details key={name} className="cx-bm__group">
          <summary><span className="cx-ellipsis">{name}</span><span className="cx-bm__count">{ms.length}</span></summary>
          <ul>
            {ms.map(m => <li key={m.id} className="cx-ellipsis" title={m.url}>{m.title || m.url}</li>)}
          </ul>
        </details>
      ))}
    </div>
  );
}
