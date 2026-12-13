// 密文字段展示组件：默认掩码，点击眼睛按需通过回调取明文并 30 秒后自动收起；支持直接按需复制（不预取）。
import { useCallback, useEffect, useRef, useState } from 'react';
import { copyText } from '../../core/browser';
import { Icon } from '../icons/Icon';
import { IconButton } from './IconButton';
import './SecretField.css';

const DEFAULT_AUTO_HIDE_MS = 30_000;
const COPY_DONE_MS = 1500;
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

export interface SecretFieldProps {
  /** 掩码文本，默认 '••••••••' */
  mask?: string;
  onCopy?: () => void;
  /** 按需获取明文的回调（点眼睛或复制时调用，不预取） */
  onReveal: () => Promise<string>;
  /** 用于无障碍标签与提示，如「网页密码」「恢复码」 */
  what?: string;
  /** 展开明文后自动收起的毫秒数，默认 30 秒 */
  autoHideMs?: number;
  /** 多行展示（恢复码等） */
  multiline?: boolean;
  /** 挂载后立即按需展示（用于「查看」弹窗） */
  autoReveal?: boolean;
  className?: string;
}

export function SecretField({
  mask = '••••••••',
  onReveal,
  onCopy,
  what = '内容',
  autoHideMs = DEFAULT_AUTO_HIDE_MS,
  multiline = false,
  autoReveal = false,
  className,
}: SecretFieldProps) {
  const [value, setValue] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const hideTimer = useRef<number>(0);
  const copyTimer = useRef<number>(0);
  const mountedRef = useRef(true);
  const revealRef = useRef(onReveal);
  revealRef.current = onReveal;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      window.clearTimeout(hideTimer.current);
      window.clearTimeout(copyTimer.current);
    };
  }, []);

  const hide = useCallback(() => {
    window.clearTimeout(hideTimer.current);
    setValue(null);
  }, []);

  const show = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const v = await revealRef.current();
      if (!mountedRef.current) return;
      setValue(v);
      window.clearTimeout(hideTimer.current);
      if (autoHideMs > 0) {
        hideTimer.current = window.setTimeout(() => {
          if (mountedRef.current) setValue(null);
        }, autoHideMs);
      }
    } catch (e) {
      if (mountedRef.current) setError(errText(e));
    } finally {
      if (mountedRef.current) setLoading(false);
    }
  }, [autoHideMs]);

  useEffect(() => {
    if (autoReveal) void show();
  }, [autoReveal, show]);

  const toggle = () => {
    if (loading) return;
    if (value !== null) hide();
    else void show();
  };

  const copy = async () => {
    if (loading) return;
    setError(null);
    try {
      const text = value !== null ? value : await revealRef.current();
      if (!mountedRef.current) return;
      const ok = await copyText(text);
      if (ok) onCopy?.();
      if (!mountedRef.current) return;
      if (ok) {
        setCopied(true);
        window.clearTimeout(copyTimer.current);
        copyTimer.current = window.setTimeout(() => {
          if (mountedRef.current) setCopied(false);
        }, COPY_DONE_MS);
      }
    } catch (e) {
      if (mountedRef.current) setError(errText(e));
    }
  };

  const revealed = value !== null;

  return (
    <div className={`ui-secret${className ? ` ${className}` : ''}`}>
      <div className={`ui-secret__box${multiline ? ' is-multiline' : ''}`}>
        <span
          className={`ui-secret__val${revealed ? ' is-revealed' : ' is-masked'}`}
          aria-label={revealed ? `${what}明文` : `${what}已隐藏`}
        >
          {revealed ? (value || '（空）') : mask}
        </span>
        <span className="ui-secret__acts">
          <IconButton
            size="sm"
            onClick={toggle}
            disabled={loading}
            title={revealed ? `隐藏${what}` : `显示${what}（30 秒后自动收起）`}
            aria-label={revealed ? `隐藏${what}` : `显示${what}`}
            aria-pressed={revealed}
          >
            <Icon name={revealed ? 'eye-off' : 'eye'} size={14} />
          </IconButton>
          <IconButton
            size="sm"
            onClick={() => void copy()}
            disabled={loading}
            title={copied ? '已复制' : `复制${what}`}
            aria-label={`复制${what}`}
          >
            <Icon name={copied ? 'check' : 'copy'} size={13} />
          </IconButton>
        </span>
      </div>
      {error && <div className="ui-secret__err" role="alert">{error}</div>}
    </div>
  );
}
