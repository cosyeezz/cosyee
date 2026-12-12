// 新会话输入框底栏「选择账号」：放在工作空间按钮右侧，点开复用会话切换框（pickOnly）选账号；
// 选了以后首条消息带上账号，服务端把新会话固定到该账号（不随全局切换）。会话开始后不再显示。
import { useState } from 'react';
import { Icon } from '../icons/Icon';
import { SwitchAccountDialog, type SwitchAccountTarget } from '../header/SwitchAccountDialog';

export interface DraftAccountMenu {
  /** 不选账号时新会话会用的账号说明（切换模式 = 全局当前账号；并行模式 = 自动分配） */
  defaultLabel: string;
  /** 全部账号（含全局当前账号：选它也会固定，不再跟随全局） */
  targets: SwitchAccountTarget[];
  /** 打开选择框时调用（刷新各账号额度） */
  onOpen: () => void;
  /** 选择框打开期间定时强制重读额度 */
  onRefresh?: () => void;
}

export interface DraftAccountPickerProps {
  menu: DraftAccountMenu;
  /** 已选的账号；null = 没选（跟随默认） */
  value: string | null;
  onChange: (account: string | null) => void;
}

export function DraftAccountPicker({ menu, value, onChange }: DraftAccountPickerProps) {
  const [open, setOpen] = useState(false);
  const picked = value ? menu.targets.find((t) => t.id === value) ?? null : null;
  const name = picked?.label ?? menu.defaultLabel;
  return (
    <div className="cz-draft-acct">
      <button
        type="button"
        className={`cz-sidebar__ws-btn cz-draft-acct__btn${open ? ' is-open' : ''}${picked ? ' is-picked' : ''}`}
        aria-haspopup="dialog"
        title={picked ? `本会话固定用 ${picked.label} 执行，点按更换` : `执行账号：${menu.defaultLabel}；点按选择账号并固定到本会话`}
        onClick={() => { menu.onOpen(); setOpen(true); }}
      >
        <Icon name="users" size={15} />
        <span className="cz-sidebar__ws-name">{name}</span>
        <Icon name="chevron-down" size={14} />
      </button>
      {picked && (
        <button type="button" className="cz-draft-acct__clear" title="不固定账号，改回默认" aria-label="不固定账号" onClick={() => onChange(null)}>
          <Icon name="close" size={12} />
        </button>
      )}
      {open && <DraftAccountDialog menu={menu} value={value} onChange={onChange} onClose={() => setOpen(false)} />}
    </div>
  );
}

/** 选账号框（会话切换框的 pickOnly 模式）；DraftAccountPicker 和手机端合并选择器共用 */
export function DraftAccountDialog({ menu, value, onChange, onClose }: DraftAccountPickerProps & { onClose: () => void }) {
  return (
    <SwitchAccountDialog
      pickOnly
      from={{ id: '', label: menu.defaultLabel }}
      fromCaption="不选时用"
      targets={menu.targets}
      initial={value}
      running={false}
      onRefreshQuota={menu.onRefresh}
      onConfirm={(r) => onChange(r.account)}
      onClose={onClose}
    />
  );
}
