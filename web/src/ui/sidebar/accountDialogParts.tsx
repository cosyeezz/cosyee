// 账号类弹窗共用的 guard 文案、等待提示、错误提示与设备码展示块
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { copyText } from '../../core/browser';
import { Icon } from '../icons/Icon';
import { Button, type DialogGuard } from '../kit';
import './accountDialogParts.css';

export const KEEP_FORM: DialogGuard = { text: '已填的内容还没保存', keep: '继续编辑', discard: '放弃' };
export const KEEP_LOGIN: DialogGuard = { text: '登录还没完成，关闭会中断', keep: '继续登录', discard: '中断登录' };

/** 登录等待页顶部带呼吸圆点的状态句 */
export function LoginLead({ children }: { children: ReactNode }) {
  return (
    <p className="cz-adlg__lead">
      <span className="cz-adlg__dot" aria-hidden="true" />
      <span>{children}</span>
    </p>
  );
}

/** 错误提示（带警示图标） */
export function DialogError({ children, role = 'alert' }: { children: ReactNode; role?: 'alert' | 'status' }) {
  return (
    <p className="cz-adlg__error" role={role}>
      <Icon name="alert" size={14} />
      <span>{children}</span>
    </p>
  );
}

/** 设备码展示 + 复制按钮（Codex / Kiro / Pi 复用） */
export function DeviceCodeBlock({ code }: { code: string }) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);

  const onCopy = async () => {
    if (!(await copyText(code))) return;
    setCopied(true);
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setCopied(false), 1800);
  };

  return (
    <div className="cz-adlg__step">
      <div className="cz-adlg__step-head">验证码</div>
      <div className="cz-adlg__code">
        <code className="cz-adlg__code-val">{code}</code>
        <Button onClick={() => void onCopy()}>
          <Icon name={copied ? 'check' : 'copy'} size={14} />
          <span>{copied ? '已复制' : '复制验证码'}</span>
        </Button>
      </div>
    </div>
  );
}
