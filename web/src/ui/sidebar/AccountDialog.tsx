// 添加账号 / 重新登录：后端在后台运行 `claude auth login`，会自动打开浏览器；这里轮询进度。
// 浏览器没打开时给出登录页链接；浏览器回调失败时可以把页面上的授权码粘贴进来。
// 只有用户确认放弃登录（onDiscard）才会终止登录；关闭前通过 Dialog guard 询问。
import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { AccountLogin } from '@cosyee/shared';
import { api } from '../../core/api';
import { Button, Dialog, TextField, type DialogHandle } from '../kit';
import { DialogError, KEEP_FORM, KEEP_LOGIN, LoginLead, NeedNetworkFooter, NeedNetworkText } from './accountDialogParts';
import { AddKindSeg, type AddKind } from './ApiAccountDialog';
import { Field } from './Field';
import { useVmMode } from '../../core/features';
import { needsNetwork } from '../network/open';
import { LoginLinkActions, vmLoginProfile } from './LoginLinkActions';

export interface AccountDialogProps {
  /** 重新登录的账号；不传 = 添加新账号 */
  relogin?: { id: string; title: string; active: boolean };
  /** 打开时已有进行中的登录（之前关掉过对话框）：接着显示它 */
  resume?: AccountLogin | null;
  onClose: () => void;
  /** 登录成功（列表需要刷新） */
  onDone: (accountId: string | null) => void;
  /** 成功后点「切换到该账号」；不传则没有这个按钮（账号绑定在会话上，不再有全局切换） */
  onSwitch?: (accountId: string) => void;
  /** 添加时切换其它方式（还没开始登录时显示切换） */
  onChangeKind?: (kind: AddKind) => void;
  /** 添加时改用 API Key（旧回调，优先用 onChangeKind） */
  onUseApi?: () => void;
  /** 顶部的「添加到」分组选择（添加新账号且未开始登录时显示） */
  targetSeg?: ReactNode;
  /** false = 不播入场（从 API Key 方式或分组切换过来时） */
  enter?: boolean;
}

const POLL_MS = 1000;
const msg = (e: unknown) => (e instanceof Error ? e.message : String(e));
const pending = (l: AccountLogin | null) => !!l && (l.status === 'starting' || l.status === 'waiting');

export function AccountDialog({ relogin, resume, onClose, onDone, onSwitch, onChangeKind, onUseApi, targetSeg, enter }: AccountDialogProps) {
  const changeKind = onChangeKind ?? (onUseApi ? (k: AddKind) => { if (k === 'api') onUseApi(); } : undefined);
  const [label, setLabel] = useState('');
  /** 虚拟机模式先登记账号、选好网络再登录：刚登记的账号重试时不能再建一个 */
  const [addedId, setAddedId] = useState<string | null>(null);
  const reloginId = relogin?.id ?? addedId;
  const vmMode = useVmMode();
  const [login, setLogin] = useState<AccountLogin | null>(resume ?? null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [code, setCode] = useState('');
  const [codeSent, setCodeSent] = useState(false);
  const started = useRef(false);
  const doneFired = useRef(false);

  const start = async () => {
    setBusy(true);
    setError(null);
    setCodeSent(false);
    setCode('');
    doneFired.current = false;
    try {
      const l = await api.startAccountLogin(reloginId ? { accountId: reloginId } : { label: label.trim() });
      if (!reloginId && l.status === 'failed' && l.accountId) {
        setAddedId(l.accountId);
        onDone(l.accountId);
      }
      setLogin(l);
    } catch (e) {
      setLogin(null);
      setError(msg(e));
    } finally {
      setBusy(false);
    }
  };

  // 重新登录不需要填备注名：打开就开始（StrictMode 下 effect 会跑两次，用 ref 只启动一次）
  useEffect(() => {
    if (started.current || resume) return;
    started.current = true;
    if (relogin) void start();
  }, []);

  // 轮询进度
  useEffect(() => {
    if (!login || !pending(login)) return;
    const t = window.setTimeout(() => {
      api.accountLogin(login.loginId).then(setLogin, (e) => setError(msg(e)));
    }, POLL_MS);
    return () => window.clearTimeout(t);
  }, [login]);

  useEffect(() => {
    if (login?.status === 'done' && !doneFired.current) {
      doneFired.current = true;
      onDone(login.accountId);
    }
  }, [login, onDone]);

  const onDiscard = () => {
    if (login && pending(login)) void api.cancelAccountLogin(login.loginId).catch(() => {});
  };

  const sendCode = async () => {
    if (!login || !code.trim()) return;
    setBusy(true);
    setError(null);
    try {
      await api.submitAccountCode(login.loginId, code.trim());
      setCodeSent(true);
    } catch (e) {
      setError(msg(e));
    } finally {
      setBusy(false);
    }
  };

  const title = relogin ? `重新登录：${relogin.title}` : '添加账号';
  const guard = pending(login) ? KEEP_LOGIN : !login && !relogin && label.trim() ? KEEP_FORM : null;

  let body: ReactNode;
  let renderFooter: (d: DialogHandle) => ReactNode;

  const networkFor = needsNetwork(login?.status === 'failed' ? login.error : error) ? reloginId : null;

  if (networkFor) {
    body = <NeedNetworkText added={!!addedId} />;
    renderFooter = ({ leave }) => (
      <NeedNetworkFooter account={{ type: 'claude', accountId: networkFor }} busy={busy} leave={leave} onRetry={() => void start()} />
    );
  } else if (!login) {
    body = reloginId ? (
      busy ? <LoginLead>正在启动登录…</LoginLead> : <p className="cz-adlg__text">登录没有启动。</p>
    ) : (
      <>
        {targetSeg}
        <div className={`cz-adlg__pane${enter === false ? ' cz-adlg__swap' : ''}`}>
          {changeKind && <AddKindSeg kind="login" onChange={changeKind} />}
          <p className="cz-adlg__text">
            {vmMode ? '添加后先给账号选择网络，再打开浏览器登录' : '会打开浏览器完成登录'}；skill、MCP、设置、CLAUDE.md 和会话历史所有账号通用。
          </p>
          <div className="cz-adlg__fields">
            <Field label="备注名（可选）">
              <TextField
                data-autofocus
                value={label}
                maxLength={40}
                placeholder="例如：工作 / 个人"
                onChange={(e) => setLabel(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !busy) void start();
                }}
              />
            </Field>
          </div>
        </div>
      </>
    );
    renderFooter = ({ close }) => (
      <>
        <Button disabled={busy} onClick={close}>取消</Button>
        <Button variant="primary" disabled={busy} onClick={() => void start()}>
          {busy ? '正在启动…' : reloginId ? '重试' : vmMode ? '添加账号' : '打开浏览器登录'}
        </Button>
      </>
    );
  } else if (pending(login)) {
    body = (
      <>
        <LoginLead>
          {login.status === 'starting' ? '正在启动登录…' : '等你在浏览器里完成登录'}
        </LoginLead>
        <div className="cz-adlg__fields">
          {login.url && (
            // 里面是按钮不是输入框，不能用 Field（label）：点文字会误触第一个按钮
            <div className="cz-field" role="group" aria-label={vmLoginProfile(login.url) ? '登录页' : '浏览器没打开？'}>
              <span className="cz-field__label">{vmLoginProfile(login.url) ? '登录页' : '浏览器没打开？'}</span>
              <LoginLinkActions url={login.url} />
            </div>
          )}
          {login.status === 'waiting' && (
            <Field label="浏览器显示了授权码？">
              <span className="cz-adlg__row">
                <TextField
                  value={code}
                  placeholder="粘贴到这里"
                  autoComplete="off"
                  spellCheck={false}
                  onChange={(e) => {
                    setCode(e.target.value);
                    setCodeSent(false);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !busy) void sendCode();
                  }}
                />
                <Button disabled={busy || !code.trim()} onClick={() => void sendCode()}>
                  {codeSent ? '已提交' : '提交'}
                </Button>
              </span>
            </Field>
          )}
        </div>
      </>
    );
    renderFooter = ({ close }) => <Button disabled={busy} onClick={close}>取消登录</Button>;
  } else if (login.status === 'done') {
    body = <p className="cz-adlg__text">登录成功。</p>;
    const id = login.accountId;
    renderFooter = ({ leave }) => (
      relogin?.active || !id || !onSwitch ? (
        <Button variant="primary" data-autofocus onClick={() => leave()}>完成</Button>
      ) : (
        <>
          <Button onClick={() => leave()}>完成</Button>
          <Button variant="primary" data-autofocus onClick={() => leave(() => onSwitch(id))}>
            切换到该账号
          </Button>
        </>
      )
    );
  } else {
    body = <DialogError>登录失败：{login.error ?? '未知原因'}</DialogError>;
    renderFooter = ({ leave }) => (
      <>
        <Button onClick={() => leave()}>关闭</Button>
        <Button variant="primary" data-autofocus disabled={busy} onClick={() => void start()}>
          重试
        </Button>
      </>
    );
  }

  return (
    <Dialog
      title={title}
      size="lg"
      dismiss="form"
      guard={guard}
      onDiscard={onDiscard}
      busy={busy}
      enter={enter}
      onClose={onClose}
      footer={renderFooter}
    >
      {body}
      {error && !networkFor && <DialogError>{error}</DialogError>}
    </Dialog>
  );
}
