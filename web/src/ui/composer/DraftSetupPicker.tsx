// 手机端（窄屏）新会话底栏：把「主代理 / 工作空间 / 账号」三个选择合成一个按钮，点开向上弹出面板分三段竖排各自选择。
// 桌面端仍是 DraftEnginePicker + WorkspaceMenu + DraftAccountPicker 三件并排（见 MainApp footLeft）。
import { useCallback, useRef, useState } from 'react';
import type { EngineId } from '../../core/api';
import { Icon } from '../icons/Icon';
import { SegmentedControl } from '../kit/SegmentedControl';
import { WorkspaceMenuBody, type WorkspaceMenuProps } from '../sidebar/WorkspaceMenu';
import { samePath } from '../sidebar/sidebarUtil';
import { useDismiss } from '../sidebar/useDismiss';
import { useHeldValue } from '../menus/useHeldValue';
import { DraftAccountDialog, type DraftAccountMenu } from './DraftAccountPicker';
import { ENGINE_ITEMS, engineItems, unavailableEngines, type EngineCatalog } from './DraftEnginePicker';
import './DraftSetupPicker.css';

export interface DraftSetupPickerProps {
  engine: EngineId;
  onEngineChange: (engine: EngineId) => void;
  /** 引擎目录：标出不可用的引擎及原因；不传则全部可选 */
  engines?: EngineCatalog;
  workspace: WorkspaceMenuProps;
  /** 没有可选账号时不传，面板里不出现「账号」段 */
  account?: { menu: DraftAccountMenu; value: string | null; onChange: (account: string | null) => void };
  /** 账号列表还在读取（刚切换引擎）：账号段先占位，避免面板高度跳动 */
  accountLoading?: boolean;
}

export function DraftSetupPicker({ engine, onEngineChange, engines, workspace, account, accountLoading = false }: DraftSetupPickerProps) {
  const [open, setOpen] = useState(false);
  const [acctOpen, setAcctOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  const close = useCallback(() => setOpen(false), []);
  useDismiss(open, wrapRef, close);

  const engineLabel = ENGINE_ITEMS.find((i) => i.value === engine)?.label ?? engine;
  const ws = workspace.workspaces.find((w) => samePath(w.path, workspace.currentWorkspace)) ?? null;
  const picked = account?.value ? account.menu.targets.find((t) => t.id === account.value) ?? null : null;
  // 刚切换引擎时账号列表要隔一两帧才到：沿用上一份账号行文字，只换一次，不闪「读取中」
  const acctRow = useHeldValue(account ? {
    name: picked?.label ?? account.menu.defaultLabel,
    sub: picked ? '已固定到本会话，点按更换' : '默认，点按选择并固定',
  } : null);

  return (
    <div className="cz-draft-setup" ref={wrapRef}>
      <button
        type="button"
        className={`cz-sidebar__ws-btn cz-draft-setup__btn${open ? ' is-open' : ''}`}
        aria-haspopup="true"
        aria-expanded={open}
        title={`主代理 ${engineLabel}；工作空间 ${ws?.path ?? '未选'}；账号 ${picked?.label ?? account?.menu.defaultLabel ?? '默认'}`}
        onClick={() => setOpen((v) => !v)}
      >
        <span className="cz-draft-setup__engine">{engineLabel}</span>
        <Icon name={open ? 'chevron-up' : 'chevron-down'} size={14} />
      </button>

      {open && (
        <div className="cz-sidebar__menu cz-sidebar__menu--above cz-draft-setup__menu" role="group" aria-label="新会话设置">
          <div className="cz-draft-setup__head">
            <span className="cz-draft-setup__label">工作空间</span>
            <button type="button" className="cz-draft-setup__head-act" onClick={() => { close(); workspace.onOpenFolder(); }}>
              <Icon name="folder-open" size={14} />
              <span>打开文件夹</span>
            </button>
          </div>
          <WorkspaceMenuBody {...workspace} onDone={close} openFolderRow={false} />
          <div className="cz-sidebar__menu-sep" />
          <div className="cz-draft-setup__head"><span className="cz-draft-setup__label">主代理</span></div>
          <SegmentedControl
            size="sm"
            aria-label="会话引擎"
            className="cz-draft-setup__seg"
            items={engineItems(engines)}
            value={engine}
            onChange={onEngineChange}
          />
          {unavailableEngines(engines).map((item) => (
            <p key={item.value} className="cz-draft-setup__reason">{item.label}：{item.reason}</p>
          ))}
          {(account || accountLoading) && (
            <>
              <div className="cz-sidebar__menu-sep" />
              <div className="cz-draft-setup__head"><span className="cz-draft-setup__label">账号</span></div>
              <div className="cz-sidebar__menu-item cz-draft-setup__acct">
                <button
                  type="button"
                  className="cz-sidebar__menu-main"
                  aria-haspopup="dialog"
                  disabled={!account}
                  onClick={() => { if (!account) return; account.menu.onOpen(); setOpen(false); setAcctOpen(true); }}
                >
                  <span className="cz-sidebar__menu-icon"><Icon name="users" size={16} /></span>
                  <span className="cz-sidebar__menu-text">
                    <span className="cz-sidebar__menu-name">{acctRow?.name ?? '读取账号…'}</span>
                    <span className="cz-sidebar__menu-path">{acctRow?.sub ?? '切换主代理后重新读取'}</span>
                  </span>
                </button>
                {account && picked && (
                  <button type="button" className="cz-draft-acct__clear" title="不固定账号，改回默认" aria-label="不固定账号" onClick={() => account.onChange(null)}>
                    <Icon name="close" size={14} />
                  </button>
                )}
              </div>
            </>
          )}
        </div>
      )}
      {acctOpen && account && (
        <DraftAccountDialog menu={account.menu} value={account.value} onChange={account.onChange} onClose={() => setAcctOpen(false)} />
      )}
    </div>
  );
}
