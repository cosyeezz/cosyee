// 账号菜单顶部模式切换下方的小开关：主会话额度用尽时，自动换到同类型分组内的另一个账号继续。
// API 账号按类型标签分组（如 kiro、wb），无类型的不参与；Claude 订阅账号同组。
import { useState } from 'react';
import { api } from '../../core/api';

export interface AutoSwitchToggleProps {
  /** 当前是否开启；undefined = 还没读到（老服务端没有该字段时视为开） */
  enabled: boolean | undefined;
  /** 修改成功：让菜单重读账号列表 */
  onChanged: () => void;
}

export function AutoSwitchToggle({ enabled, onChanged }: AutoSwitchToggleProps) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** 点下去先按新值显示，读到服务端的值后清掉 */
  const [pending, setPending] = useState<boolean | null>(null);
  if (pending !== null && pending === enabled) setPending(null);
  const on = pending ?? enabled ?? true;

  const toggle = async () => {
    if (busy || enabled === undefined) return;
    const next = !on;
    setBusy(true);
    setError(null);
    setPending(next);
    try {
      await api.setAutoSwitchAccount(next);
      onChanged();
    } catch (e) {
      setPending(null);
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="cz-sidebar__auto">
      <label
        className="cz-sidebar__auto-row"
        title="主会话额度用尽时，自动换到同类型分组内的另一个账号继续（API 账号按类型标签分组，无类型的不换）"
      >
        <input type="checkbox" checked={on} disabled={busy || enabled === undefined} onChange={() => void toggle()} />
        <span>额度用尽自动换同类型账号</span>
      </label>
      {error && <div className="cz-sidebar__acct-note cz-sidebar__acct-note--error">{error}</div>}
    </div>
  );
}
