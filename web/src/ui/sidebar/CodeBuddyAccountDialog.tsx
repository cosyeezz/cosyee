// 添加 CodeBuddy 账号 / 重新登录：两种方式。
// - 复制本机登录（importLocal）：本机 CodeBuddy 已登录时直接复制凭据，立即完成，不用再登录一次（两边共用同一个登录会话）；
// - 网页登录（browser）：后台起隔离的 codebuddy --acp，给出官方登录链接，在浏览器里登录完成后自动结束。
// 本机已登录时默认选「复制本机登录」，否则默认网页登录。网页登录轮询进度，瞬时错误继续重试，404 停止并转失败态。
// 只有用户确认放弃（onDiscard）才会终止登录；重新打开可接续进行中的登录。
import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { AccountLogin, CodeBuddyAccountList, CodeBuddyLoginMethod } from '@cosyee/shared';
import { api, ApiError } from '../../core/api';
import { Button, Dialog, TextField, type DialogHandle } from '../kit';
import { DialogError, KEEP_FORM, KEEP_LOGIN, LoginLead } from './accountDialogParts';
import { Field } from './Field';
import { LoginLinkActions } from './LoginLinkActions';
import { MethodList, type MethodItem } from './MethodList';

export interface CodeBuddyAccountDialogProps {
  /** 重新登录的账号；不传 = 添加新账号 */
  relogin?: { id: string; title: string; active: boolean };
  /** 打开时已有进行中的登录：接着显示它 */
  resume?: AccountLogin | null;
  /** 本机 CodeBuddy 的登录情况（决定能否复制本机登录） */
  localImport?: CodeBuddyAccountList['localImport'] | null;
  onClose: () => void;
  /** 登录成功（列表需要刷新） */
  onDone: (accountId: string | null) => void;
  /** 成功后点「用于新的委派任务」 */
  onSwitch: (accountId: string) => void;
  /** 顶部的「添加到」分段选择（添加新账号且未开始登录时显示） */
  targetSeg?: ReactNode;
  /** false = 不播入场（在添加对话框里切换分组时） */
  enter?: boolean;
}

const POLL_MS = 1000;
const msg = (e: unknown) => (e instanceof Error ? e.message : String(e));
const pending = (l: AccountLogin | null | undefined): boolean =>
  !!l && (l.status === 'starting' || l.status === 'waiting');

export function CodeBuddyAccountDialog({
  relogin, resume, localImport, onClose, onDone, onSwitch, targetSeg, enter,
}: CodeBuddyAccountDialogProps) {
  const reloginId = relogin?.id ?? (resume && pending(resume) && resume.accountId ? resume.accountId : null);
  const reloginTitle = relogin?.title ?? reloginId;

  const localOk = !!localImport?.available;
  // 添加新账号时本机这个账号已经加过了就不能再复制；重新登录时随时可以用本机登录覆盖
  const importBlock = !localOk
    ? '本机 CodeBuddy 没有登录'
    : !reloginId && localImport?.added
      ? '本机登录的账号已经添加过了'
      : null;

  const [method, setMethod] = useState<CodeBuddyLoginMethod>(() => (importBlock ? 'browser' : 'importLocal'));
  const [label, setLabel] = useState('');
  const [login, setLogin] = useState<AccountLogin | null>(resume ?? null);
  const [error, setError] = useState<string | null>(null);
  const [pollError, setPollError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [pollTick, setPollTick] = useState(0);

  const doneFired = useRef(false);
  // 轮询进度：瞬时网络错误后继续按间隔重试，恢复后清掉 pollError；404 停止并进入失败态
  useEffect(() => {
    if (!login || !pending(login)) return;
    let alive = true;
    const t = window.setTimeout(() => {
      api.codebuddyLogin(login.loginId).then(
        (next) => {
          if (!alive) return;
          setPollError(null);
          setLogin(next);
        },
        (e) => {
          if (!alive) return;
          if (e instanceof ApiError && e.status === 404) {
            setPollError(null);
            setLogin((cur) => (cur ? { ...cur, status: 'failed', error: msg(e) || '登录不存在或已结束' } : cur));
          } else {
            setPollError(msg(e));
            setPollTick((n) => n + 1);
          }
        },
      );
    }, POLL_MS);
    return () => {
      alive = false;
      window.clearTimeout(t);
    };
  }, [login, pollTick]);

  useEffect(() => {
    if (login?.status === 'done' && !doneFired.current) {
      doneFired.current = true;
      onDone(login.accountId);
    }
  }, [login, onDone]);

  const canSubmit = !busy && !(method === 'importLocal' && importBlock);

  const start = async () => {
    if (!canSubmit) return;
    setBusy(true);
    setError(null);
    setPollError(null);
    doneFired.current = false;
    try {
      const l = await api.startCodeBuddyLogin({
        method,
        ...(reloginId ? { accountId: reloginId } : { label: label.trim() }),
      });
      setLogin(l);
    } catch (e) {
      setError(msg(e));
    } finally {
      setBusy(false);
    }
  };

  const onDiscard = () => {
    if (login && pending(login)) void api.cancelCodeBuddyLogin(login.loginId).catch(() => {});
  };

  const methods: readonly MethodItem<CodeBuddyLoginMethod>[] = [
    {
      value: 'importLocal',
      label: '复制本机登录',
      desc: localOk
        ? `直接使用本机 CodeBuddy 已有的登录${localImport?.nickname ? `（${localImport.nickname}）` : ''}，不用再登录一次`
        : '本机 CodeBuddy 登录后可直接复制，不用再登录一次',
      disabled: importBlock ?? false,
    },
    { value: 'browser', label: '网页登录', desc: '打开 CodeBuddy 官方登录页登录，可登录另一个账号' },
  ];

  const title = reloginTitle ? `重新登录 CodeBuddy：${reloginTitle}` : '添加 CodeBuddy 账号';
  const guard = pending(login) ? KEEP_LOGIN : !login && !reloginId && label.trim() !== '' ? KEEP_FORM : null;

  let body: ReactNode;
  let renderFooter: (d: DialogHandle) => ReactNode;

  if (!login) {
    body = (
      <>
        {!reloginId && targetSeg}
        <div className={`cz-adlg__pane${enter === false ? ' cz-adlg__swap' : ''}`}>
          <MethodList
            items={methods}
            value={method}
            onChange={(m) => {
              setMethod(m);
              if (error) setError(null);
            }}
          />

          {method === 'importLocal' && !importBlock && (
            <p className="cz-adlg__note">
              复制后和本机 CodeBuddy 共用同一个登录会话：在本机退出登录，这里也会失效。
            </p>
          )}

          {!reloginId && (
            <div className="cz-adlg__fields">
              <Field label="备注名（可选）">
                <TextField
                  data-autofocus
                  value={label}
                  maxLength={40}
                  placeholder="例如：工作 / 个人"
                  onChange={(e) => setLabel(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && canSubmit) void start();
                  }}
                />
              </Field>
            </div>
          )}
        </div>
      </>
    );
    renderFooter = ({ close }) => (
      <>
        <Button disabled={busy} onClick={close}>取消</Button>
        <Button variant="primary" disabled={!canSubmit} onClick={() => void start()}>
          {busy ? '正在提交…' : method === 'importLocal' ? (reloginId ? '复制并覆盖' : '复制本机登录') : '打开浏览器登录'}
        </Button>
      </>
    );
  } else if (pending(login)) {
    body = login.status === 'starting' || !login.url ? (
      <LoginLead>正在获取登录链接…</LoginLead>
    ) : (
      <div className="cz-adlg__steps">
        <LoginLead>等你在浏览器里完成 CodeBuddy 登录</LoginLead>
        <div className="cz-adlg__step">
          <p className="cz-adlg__text">
            打开下方链接登录，完成后此窗口会自动更新。想登录另一个账号可把链接复制到无痕窗口。
          </p>
          <LoginLinkActions url={login.url} />
        </div>
      </div>
    );
    renderFooter = ({ close }) => <Button disabled={busy} onClick={close}>取消登录</Button>;
  } else if (login.status === 'done') {
    body = <p className="cz-adlg__text">{method === 'importLocal' && !resume ? '已复制本机登录。' : '登录成功。'}</p>;
    const id = login.accountId;
    renderFooter = ({ leave }) => (
      relogin?.active || !id ? (
        <Button variant="primary" data-autofocus onClick={() => leave()}>完成</Button>
      ) : (
        <>
          <Button onClick={() => leave()}>完成</Button>
          <Button variant="primary" data-autofocus onClick={() => leave(() => onSwitch(id))}>
            用于新的委派任务
          </Button>
        </>
      )
    );
  } else {
    body = <DialogError>登录失败：{login.error ?? '未知原因'}</DialogError>;
    renderFooter = ({ leave }) => (
      <>
        <Button onClick={() => leave()}>关闭</Button>
        <Button
          variant="primary"
          data-autofocus
          disabled={busy}
          onClick={() => {
            setError(null);
            setPollError(null);
            setLogin(null);
          }}
        >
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
      {error && <DialogError>{error}</DialogError>}
      {pollError && <DialogError role="status">读取登录进度失败：{pollError}</DialogError>}
    </Dialog>
  );
}
