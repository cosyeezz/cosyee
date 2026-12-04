// API 账号的模型映射编辑（通用）：账号有「模型来源」（带 modelMap）就用这一个对话框，
// 下拉选项与来源名由 /api/accounts/model-map 返回。保存后标记为自定义；
// 「恢复自动 / 恢复默认」清掉自定义，由来源重新生成映射。
// 同类型（tag）分组的共享映射也用这个对话框（account.group = 类型标签）：组内没有单独配置的账号都用它。
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import type { ApiModelMap, ModelMapOptions } from '@cosyee/shared';
import { api } from '../../core/api';
import { useMorph } from '../motion/morph';
import { useFocusTrap } from './useFocusTrap';
import { ModelMapTable } from './ModelMapTable';
import { useScrollEdges } from './ApiAccountDialog';

export interface ModelMapDialogProps {
  account: {
    id: string;
    title: string;
    models?: ApiModelMap;
    custom: boolean;
    autoUpdates: boolean;
    /** 分组模式：编辑这个类型的组映射（id 忽略）；custom = 组已经有映射 */
    group?: string;
    /** 账号所在类型的组有映射：「恢复」按钮改叫「跟随分组」，没单独配置时提示正在用组映射 */
    groupTag?: string;
    followsGroup?: boolean;
  };
  onClose: () => void;
  /** 保存或恢复自动成功（列表需要刷新） */
  onDone: () => void;
}

const msg = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function ModelMapDialog({ account, onClose, onDone }: ModelMapDialogProps) {
  const scrimRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const { requestClose } = useMorph(panelRef, { scrimRef, restoreFocus: true });
  const close = () => requestClose(onClose);
  const bodyRef = useRef<HTMLDivElement>(null);
  const edges = useScrollEdges(bodyRef);
  useFocusTrap(panelRef);

  const [models, setModels] = useState<ApiModelMap>(account.models ?? {});
  const [options, setOptions] = useState<string[]>([]);
  const [source, setSource] = useState<ModelMapOptions['source'] | null>(null);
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
      if (account.group) {
        const r = await api.groupModelMap(account.group);
        setOptions(r.options);
        setFetchHint({ text: `从组内 ${r.members} 个账号的来源拉到 ${r.options.length} 个模型。`, error: false });
        return;
      }
      const r = await api.modelMapOptions(account.id);
      setOptions(r.models);
      setSource(r.source);
      setFetchHint({ text: `从 ${r.source.label} 拉到 ${r.models.length} 个模型。`, error: false });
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
      if (account.group) await api.saveGroupModelMap(account.group, next);
      else await api.saveModelMap(account.id, next);
      onDone();
      close();
    } catch (e) {
      setError(msg(e));
    } finally {
      setBusy(null);
    }
  };

  // 是否自动更新随账号列表下发，打开即准；来源名要等拉取成功才有，没拿到时不写具体名字
  const autoUpdates = source?.autoUpdates ?? account.autoUpdates;
  const restoreText = account.group ? '清除分组映射' : account.groupTag ? '跟随分组' : autoUpdates ? '恢复自动' : '恢复默认';
  const from = source ? `按 ${source.label} 的模型列表` : '按来源的模型列表';
  const title = account.group ? `分组模型映射：${account.group}` : `模型映射：${account.title}`;
  const body: ReactNode = (
    <>
      <p className="cz-acct-dlg__text">
        {account.group
          ? `这是「${account.group}」类型的共享映射：组内没有单独配置映射的账号都用它，账号自己配置的优先。${account.custom ? '' : '当前还没有组映射。'}保存会结束这些账号空闲的后台进程，下一轮对话起生效。`
          : account.followsGroup
            ? `当前跟随「${account.groupTag}」分组的映射。保存后改为这个账号单独配置，优先于分组。保存会结束该账号空闲的后台进程，下一轮对话起生效。`
            : account.custom
          ? `当前是自定义映射${autoUpdates ? `，后台不会再${from}自动更新` : ''}。`
          : autoUpdates
            ? `当前是自动映射：后台${from}更新。保存后改为自定义，不再自动更新。`
            : '当前是默认映射，保存后改为自定义。'}
        {!account.group && !account.followsGroup && '保存会结束该账号空闲的后台进程，下一轮对话起生效。'}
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
              {busy === 'auto' ? '正在恢复…' : restoreText}
            </button>
          )}
          <button type="button" className="cz-acct-dlg__btn" onClick={close}>取消</button>
          <button
            type="button"
            className="cz-acct-dlg__btn cz-acct-dlg__btn--primary"
            disabled={busy !== null || empty}
            title={empty ? `映射是空的；要回到${account.group ? '没有组映射' : account.groupTag ? '跟随分组' : autoUpdates ? '自动' : '默认'}请用「${restoreText}」` : undefined}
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
