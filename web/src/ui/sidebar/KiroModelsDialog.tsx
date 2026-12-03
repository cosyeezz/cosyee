// Kiro 账号的模型映射：和 API 账号同一张映射表，下拉选项来自内置 kiro.rs 的 /v1/models。
// 保存后标记为自定义，后台刷新不再覆盖；「恢复自动」清掉自定义，重新按 kiro.rs 的模型列表生成。
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import type { ApiModelMap } from '@cosyee/shared';
import { api } from '../../core/api';
import { useMorph } from '../motion/morph';
import { useFocusTrap } from './useFocusTrap';
import { ModelMapTable } from './ModelMapTable';
import { useScrollEdges } from './ApiAccountDialog';

export interface KiroModelsDialogProps {
  account: { id: string; title: string; models?: ApiModelMap; custom: boolean };
  onClose: () => void;
  /** 保存或恢复自动成功（列表需要刷新） */
  onDone: () => void;
}

const msg = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function KiroModelsDialog({ account, onClose, onDone }: KiroModelsDialogProps) {
  const scrimRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const { requestClose } = useMorph(panelRef, { scrimRef, restoreFocus: true });
  const close = () => requestClose(onClose);
  const bodyRef = useRef<HTMLDivElement>(null);
  const edges = useScrollEdges(bodyRef);
  useFocusTrap(panelRef);

  const [models, setModels] = useState<ApiModelMap>(account.models ?? {});
  const [options, setOptions] = useState<string[]>([]);
  const [fetching, setFetching] = useState(false);
  const [fetchHint, setFetchHint] = useState<{ text: string; error: boolean } | null>(null);
  const [busy, setBusy] = useState<'save' | 'auto' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const errorRef = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    if (error) errorRef.current?.scrollIntoView?.({ block: 'nearest' });
  }, [error]);

  const fetchModels = async () => {
    setFetching(true);
    setFetchHint(null);
    try {
      const r = await api.kiroModelList(account.id);
      setOptions(r.models);
      setFetchHint({ text: `从 kiro.rs 拉到 ${r.models.length} 个模型。`, error: false });
    } catch (e) {
      setFetchHint({ text: msg(e), error: true });
    } finally {
      setFetching(false);
    }
  };

  // 打开就拉一次，下拉里直接有可选的模型
  useEffect(() => {
    void fetchModels();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const empty = !models.alias && !models.fallback?.trim() && !models.extra?.length;

  const submit = async (next: ApiModelMap | null) => {
    setBusy(next ? 'save' : 'auto');
    setError(null);
    try {
      await api.saveKiroModels(account.id, next);
      onDone();
      close();
    } catch (e) {
      setError(msg(e));
    } finally {
      setBusy(null);
    }
  };

  const title = `模型映射：${account.title}`;
  const body: ReactNode = (
    <>
      <p className="cz-acct-dlg__text">
        {account.custom
          ? '当前是自定义映射，后台不会再按 kiro.rs 的模型列表自动更新。'
          : '当前是自动映射：每个系列取 kiro.rs 里版本最高的模型。保存后改为自定义，不再自动更新。'}
        保存会结束该账号空闲的后台进程，下一轮对话起生效。
      </p>
      <ModelMapTable
        value={models}
        onChange={setModels}
        options={options}
        onFetch={() => void fetchModels()}
        fetching={fetching}
        hint={fetchHint?.text ?? null}
        hintError={fetchHint?.error}
      />
    </>
  );

  return createPortal(
    <div ref={scrimRef} className="cz-acct-dlg__scrim cz-modal-scrim">
      <div ref={panelRef} className="cz-acct-dlg cz-modal cz-acct-dlg--split cz-acct-dlg--wide" role="dialog" aria-modal="true" aria-label={title}>
        <div className={`cz-acct-dlg__title${edges.top ? ' is-scrolled' : ''}`}>{title}</div>
        <div ref={bodyRef} className="cz-acct-dlg__body">
          {body}
          {error && <p ref={errorRef} className="cz-acct-dlg__text cz-acct-dlg__text--error" role="alert">{error}</p>}
        </div>
        <div className={`cz-acct-dlg__btns${edges.bottom ? ' is-scrolled' : ''}`}>
          {account.custom && (
            <button type="button" className="cz-acct-dlg__btn" disabled={busy !== null} onClick={() => void submit(null)}>
              {busy === 'auto' ? '正在恢复…' : '恢复自动'}
            </button>
          )}
          <button type="button" className="cz-acct-dlg__btn" onClick={close}>取消</button>
          <button
            type="button"
            className="cz-acct-dlg__btn cz-acct-dlg__btn--primary"
            disabled={busy !== null || empty}
            title={empty ? '映射是空的；要回到自动映射请用「恢复自动」' : undefined}
            onClick={() => void submit(models)}
          >
            {busy === 'save' ? '正在保存…' : '保存'}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
