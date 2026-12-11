// 添加账号对话框顶部的「添加到」服务商切换：Claude / Antigravity / Codex / CodeBuddy / DeepSeek / Pi，使用 kit SegmentedControl。
import { SegmentedControl, type SegmentedItem } from '../kit';
import './accountDialogParts.css';

export type AddTarget = 'claude' | 'agy' | 'codex' | 'codebuddy' | 'dsh' | 'pi';

export interface AddTargetSegProps {
  target: AddTarget;
  onChange: (t: AddTarget) => void;
  /** 本机没装 Antigravity CLI：禁用 Antigravity 选项并给出说明 */
  agyDisabled?: boolean;
  /** 本机没装 Codex CLI：禁用 Codex 选项并给出说明 */
  codexDisabled?: boolean;
  /** 本机没装 CodeBuddy Code：禁用 CodeBuddy 选项并给出说明 */
  codebuddyDisabled?: boolean;
  /** 本机没装 DeepSeek Harness：禁用 DeepSeek 选项并给出说明 */
  dshDisabled?: boolean;
  /** 本机没装 Pi：禁用 Pi 选项并给出说明 */
  piDisabled?: boolean;
  /** 兼容旧属性 */
  fromTarget?: AddTarget;
}

const TARGETS: { id: AddTarget; label: string; missNote?: string }[] = [
  { id: 'claude', label: 'Claude' },
  { id: 'agy', label: 'Antigravity', missNote: '没有安装 Antigravity CLI，暂不能添加 Antigravity 账号' },
  { id: 'codex', label: 'Codex', missNote: '没有安装 Codex CLI，暂不能添加 Codex 账号' },
  { id: 'codebuddy', label: 'CodeBuddy', missNote: '没有安装 CodeBuddy Code，暂不能添加 CodeBuddy 账号' },
  { id: 'dsh', label: 'DeepSeek', missNote: '没有安装 DeepSeek Harness，暂不能添加 DeepSeek 账号' },
  { id: 'pi', label: 'Pi', missNote: '没有安装 Pi，暂不能添加 Pi 账号' },
];

export function AddTargetSeg({ target, onChange, agyDisabled, codexDisabled, codebuddyDisabled, dshDisabled, piDisabled }: AddTargetSegProps) {
  const disabledMap: Record<AddTarget, boolean> = {
    claude: false,
    agy: !!agyDisabled,
    codex: !!codexDisabled,
    codebuddy: !!codebuddyDisabled,
    dsh: !!dshDisabled,
    pi: !!piDisabled,
  };

  const items: SegmentedItem<AddTarget>[] = TARGETS.map((o) => ({
    value: o.id,
    label: o.label,
    disabled: disabledMap[o.id],
  }));

  const notes = TARGETS.filter((o) => disabledMap[o.id] && o.missNote);

  return (
    <div className="cz-adlg__target">
      <SegmentedControl
        className="cz-adlg__targets"
        aria-label="添加到"
        items={items}
        value={target}
        onChange={(next) => {
          if (next !== target) onChange(next);
        }}
      />
      {notes.map((o) => (
        <div key={o.id} className="cz-adlg__target-note">{o.missNote}</div>
      ))}
    </div>
  );
}
