// 模型菜单：触发按钮（模型名 · 强度）+ 弹出菜单。内容见 SPEC §5 与 shared/models.ts。
import { memo, useRef, useState } from 'react';
import type { ApiModelMap, ModelListItem, SessionConfig } from '@cosyee/shared';
import { menuModelLabel } from '@cosyee/shared';
import { Menu } from './Menu';
import { useHeldValue } from './useHeldValue';
import { type ModelMenuCtx, buildModelMenu, effortSummary, modelHotkeys, modelHoverDetail, modelSummary } from './modelMenuItems';
import './ModelMenu.css';

export interface ModelMenuProps {
  config: SessionConfig;
  onChange: (c: SessionConfig) => void;
  disabled?: boolean;
  /** false 时隐藏 Ultracode 开关；默认显示 */
  ultracodeAvailable?: boolean;
  /** 配了模型映射的 API 账号：菜单改用映射项。null / 不传 = 用内置模型表 */
  modelMap?: ApiModelMap | null;
  /** Claude 缺表用内置模型；其他引擎缺表表示尚未读到，空数组表示没有可用模型 */
  modelList?: readonly ModelListItem[] | null;
  modelListError?: boolean;
  /** 用户展开菜单时按需读取模型，不强制刷新 */
  onOpenModels?: () => void;
  /** 重新拉取模型列表（菜单末尾「刷新模型列表」）；resolve 后菜单恢复可点 */
  onRefreshModels?: () => Promise<unknown>;
}

// memo：props 都是稳定引用，会话流每帧重渲染输入框时不跟着重渲染
export const ModelMenu = memo(function ModelMenu({ config, onChange, disabled, ultracodeAvailable, modelMap, modelList, modelListError, onOpenModels, onRefreshModels }: ModelMenuProps) {
  const [open, setOpen] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const btnRef = useRef<HTMLButtonElement>(null);
  const close = () => setOpen(false);
  const ctx: ModelMenuCtx = {
    list: modelList,
    modelListError,
    map: modelMap,
    refreshing,
    onRefresh: onRefreshModels
      ? () => {
          setRefreshing(true);
          onRefreshModels().catch(() => {}).finally(() => setRefreshing(false));
        }
      : undefined,
  };
  const matched = config.engine && config.engine !== 'claude' && Array.isArray(modelList)
    ? modelList.find((m) => m.value === config.model)
    : undefined;
  const liveModel = matched
    ? matched.displayName || matched.value
    : menuModelLabel(config.model, modelList, modelMap) || config.model;
  const shownModel = config.engine === 'pi' && Array.isArray(modelList) && config.model && !matched
    ? `${liveModel}（不可用）`
    : liveModel;
  // 新会话切换引擎时模型先被清空、隔一两帧才由记忆补上：期间沿用上一份显示，不闪「选择模型」
  const shown = useHeldValue(shownModel ? { model: shownModel, effort: effortSummary(config, ctx) } : null);
  const effort = shown ? shown.effort : effortSummary(config, ctx);
  const detail = modelHoverDetail(config, ctx);
  const title = `模型与思考强度：${modelSummary(config, ctx)}${detail ? `\n${detail}` : ''}`;
  return (
    <>
      <button
        ref={btnRef}
        type="button"
        className={`cz-menu__trigger cz-model__trigger${open ? ' is-open' : ''}`}
        disabled={disabled}
        aria-haspopup="menu"
        aria-expanded={open}
        title={title}
        // mousedown 不抢编辑区的焦点
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => {
          setOpen(!open);
          if (!open) onOpenModels?.();
        }}
      >
        <span className="cz-menu__trigger-model">{shown?.model || '选择模型'}</span>
        {effort && <span className="cz-menu__trigger-sub">{effort}</span>}
        {config.ultracode && <span className="cz-menu__trigger-sub">Ultracode</span>}
      </button>
      {open && (
        <Menu
          anchor={btnRef.current}
          items={buildModelMenu(config, onChange, ultracodeAvailable !== false, ctx)}
          onClose={close}
          placement="top"
          align="start"
          minWidth={240}
          hotkeys={modelHotkeys(config, onChange, close, ctx)}
        />
      )}
    </>
  );
});
