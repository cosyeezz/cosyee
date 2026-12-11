// 添加 / 重新登录 Kiro 账号：通过本机 kiro.rs 服务（ZyphrZero/kiro.rs 预编译版本）把 Claude Code 接到 Kiro 订阅。
// 没有引擎时先下载 kiro.rs；已有引擎时选择登录方式（AWS Builder ID / IAM Identity Center / 从 Kiro IDE 或 CLI 导入 / Kiro API Key）。
// 设备码登录给出验证码与登录页链接并轮询进度；只有用户确认放弃（onDiscard）才会终止登录。
import { useCallback, useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import type { AccountLogin, ComponentStatus, KiroLoginMethod, KiroStatus } from '@cosyee/shared';
import { api, ApiError } from '../../core/api';
import { Button, Dialog, TextField, type DialogHandle } from '../kit';
import { DeviceCodeBlock, DialogError, KEEP_FORM, KEEP_LOGIN, LoginLead } from './accountDialogParts';
import { AddKindSeg, type AddKind } from './ApiAccountDialog';
import { Field } from './Field';
import { LoginLinkActions } from './LoginLinkActions';
import { MethodList, type MethodItem } from './MethodList';

export interface KiroAccountDialogProps {
  /** 重新登录的账号；不传 = 添加新账号 */
  relogin?: { id: string; title: string; active: boolean };
  /** 打开时已有进行中的登录（来自 KiroStatus.login）：接着显示它 */
  resume?: AccountLogin | null;
  onClose: () => void;
  /** 登录成功（列表需要刷新） */
  onDone: (accountId: string | null) => void;
  /** 成功后点「切换到该账号」；不传则没有这个按钮（账号绑定在会话上，不再有全局切换） */
  onSwitch?: (accountId: string) => void;
  /** 添加时切换 Claude 组内其它方式 */
  onChangeKind?: (kind: AddKind) => void;
  /** 顶部的「添加到」分组选择（添加新账号且未开始登录时显示） */
  targetSeg?: ReactNode;
  /** false = 不播入场（从其它方式或分组切换过来时） */
  enter?: boolean;
}

const POLL_MS = 1000;
const msg = (e: unknown) => (e instanceof Error ? e.message : String(e));
const pending = (l: AccountLogin | null | undefined): boolean =>
  !!l && (l.status === 'starting' || l.status === 'waiting');

const METHODS: { value: KiroLoginMethod; label: string; desc: string }[] = [
  { value: 'builderId', label: 'AWS Builder ID', desc: '通过设备码在浏览器登录个人 AWS Builder ID' },
  { value: 'idc', label: 'IAM Identity Center', desc: '填写企业 Start URL 与 Region 进行设备码登录' },
  { value: 'kiroIde', label: '从 Kiro IDE 导入', desc: '复用本机 Kiro IDE 已有的登录凭据' },
  { value: 'kiroCli', label: '从 Kiro CLI 导入', desc: '复用本机 kiro-cli 已有的登录凭据' },
  { value: 'apiKey', label: 'Kiro API Key', desc: '使用 ksk_… 格式的 API Key' },
];

export function KiroAccountDialog({
  relogin, resume, onClose, onDone, onSwitch, onChangeKind, targetSeg, enter,
}: KiroAccountDialogProps) {
  const reloginId = relogin?.id ?? (resume && pending(resume) && resume.accountId ? resume.accountId : null);
  const reloginTitle = relogin?.title ?? reloginId;

  const [status, setStatus] = useState<KiroStatus | null>(null);
  /** 组件列表里的 kiro.rs（是否已装、安装进度） */
  const [comp, setComp] = useState<ComponentStatus | null>(null);
  const [statusLoading, setStatusLoading] = useState(true);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [login, setLogin] = useState<AccountLogin | null>(resume ?? null);
  const [method, setMethod] = useState<KiroLoginMethod>('builderId');
  const [label, setLabel] = useState('');
  const [startUrl, setStartUrl] = useState('');
  const [region, setRegion] = useState('us-east-1');
  const [apiKey, setApiKey] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pollError, setPollError] = useState<string | null>(null);
  const [pollTick, setPollTick] = useState(0);
  const [buildTick, setBuildTick] = useState(0);

  const doneFired = useRef(false);

  const loadStatus = useCallback(() => {
    setStatusLoading(true);
    setStatusError(null);
    // 组件列表读不到不挡登录：只是看不到「未安装」的提示
    Promise.all([api.kiroStatus(), api.components().catch(() => null)]).then(
      ([s, c]) => {
        setStatus(s);
        setComp(c?.list.find((x) => x.id === 'kiro') ?? null);
        setStatusLoading(false);
        if (pending(s.login)) {
          setLogin((cur) => cur ?? s.login);
        }
      },
      (e) => {
        setStatusError(msg(e));
        setStatusLoading(false);
      },
    );
  }, []);

  useEffect(() => {
    loadStatus();
  }, [loadStatus]);

  // kiro.rs 安装中：轮询组件状态
  const buildRunning = comp?.job?.state === 'running';
  useEffect(() => {
    if (!buildRunning) return;
    let alive = true;
    const t = window.setTimeout(() => {
      api.components().then(
        (list) => {
          if (!alive) return;
          setPollError(null);
          const next = list.list.find((x) => x.id === 'kiro') ?? null;
          setComp(next);
          if (next?.job?.state === 'running') setBuildTick((n) => n + 1);
        },
        (e) => {
          if (!alive) return;
          setPollError(msg(e));
          setBuildTick((n) => n + 1);
        },
      );
    }, POLL_MS);
    return () => {
      alive = false;
      window.clearTimeout(t);
    };
  }, [buildRunning, buildTick]);

  // 设备码登录轮询：瞬时网络错误重试，404 进入失败态
  useEffect(() => {
    if (!login || !pending(login)) return;
    let alive = true;
    const t = window.setTimeout(() => {
      api.kiroLoginStatus(login.loginId).then(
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

  const startBuild = async () => {
    setBusy(true);
    setError(null);
    setPollError(null);
    try {
      setComp(await api.updateComponent('kiro'));
    } catch (e) {
      setError(msg(e));
    } finally {
      setBusy(false);
    }
  };

  const methodDisabled = (m: KiroLoginMethod): boolean => {
    if (!status) return false;
    if (m === 'kiroIde') return !status.imports?.kiroIde;
    if (m === 'kiroCli') return !status.imports?.kiroCli;
    return false;
  };

  const canSubmit = !busy
    && !methodDisabled(method)
    && (method !== 'idc' || !!startUrl.trim())
    && (method !== 'apiKey' || !!apiKey.trim());

  const startLogin = async () => {
    if (!canSubmit) return;
    setBusy(true);
    setError(null);
    setPollError(null);
    doneFired.current = false;
    try {
      const payload: Parameters<typeof api.kiroLogin>[0] = {
        method,
        ...(reloginId ? { accountId: reloginId } : { label: label.trim() }),
      };
      if (method === 'idc') {
        payload.startUrl = startUrl.trim();
        payload.region = region.trim() || 'us-east-1';
      }
      if (method === 'apiKey') {
        payload.apiKey = apiKey.trim();
      }
      const l = await api.kiroLogin(payload);
      if (method === 'apiKey') setApiKey('');
      setLogin(l);
    } catch (e) {
      setError(msg(e));
    } finally {
      setBusy(false);
    }
  };

  const onDiscard = () => {
    if (login && pending(login)) void api.kiroLoginCancel(login.loginId).catch(() => {});
  };

  const onEnter = (e: KeyboardEvent) => {
    if (e.key === 'Enter' && canSubmit) void startLogin();
  };

  const formReady = !login && !(statusLoading && !status) && !(statusError && !status) && !(status && comp && !comp.installed);
  const formDirty = label.trim() !== '' || startUrl.trim() !== '' || region !== 'us-east-1' || apiKey !== '';
  const guard = pending(login) ? KEEP_LOGIN : formReady && formDirty ? KEEP_FORM : null;

  const title = reloginTitle ? `重新登录 Kiro：${reloginTitle}` : '添加 Kiro 账号';
  let body: ReactNode;
  let renderFooter: (d: DialogHandle) => ReactNode;

  if (login && pending(login)) {
    body = login.status === 'starting' ? (
      <LoginLead>正在启动登录…</LoginLead>
    ) : (
      <div className="cz-adlg__steps">
        <LoginLead>等你在浏览器里完成授权</LoginLead>
        {login.userCode && <DeviceCodeBlock code={login.userCode} />}
        <div className="cz-adlg__step">
          <p className="cz-adlg__text">
            请在浏览器中打开登录页{login.userCode ? '，核对上方验证码' : ''}并完成授权，授权完成后此窗口会自动更新。
          </p>
          {login.url && <LoginLinkActions url={login.url} />}
        </div>
      </div>
    );
    renderFooter = ({ close }) => <Button disabled={busy} onClick={close}>取消登录</Button>;
  } else if (login?.status === 'done') {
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
  } else if (login?.status === 'failed') {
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
  } else if (statusLoading && !status) {
    body = (
      <>
        {!reloginId && targetSeg}
        <div className={`cz-adlg__pane${enter === false ? ' cz-adlg__swap' : ''}`}>
          {!reloginId && onChangeKind && <AddKindSeg kind="kiro" onChange={onChangeKind} />}
          <LoginLead>正在检查 kiro.rs 引擎状态…</LoginLead>
        </div>
      </>
    );
    renderFooter = ({ close }) => <Button disabled={busy} onClick={close}>取消</Button>;
  } else if (statusError && !status) {
    body = (
      <>
        {!reloginId && targetSeg}
        <div className={`cz-adlg__pane${enter === false ? ' cz-adlg__swap' : ''}`}>
          {!reloginId && onChangeKind && <AddKindSeg kind="kiro" onChange={onChangeKind} />}
          <DialogError>读取 Kiro 状态失败：{statusError}</DialogError>
        </div>
      </>
    );
    renderFooter = ({ leave }) => (
      <>
        <Button onClick={() => leave()}>关闭</Button>
        <Button variant="primary" onClick={loadStatus}>重试</Button>
      </>
    );
  } else if (status && comp && !comp.installed) {
    const isBuilding = comp.job?.state === 'running';
    const failed = comp.job?.state === 'failed';
    const disabled = busy || isBuilding;
    body = (
      <>
        {!reloginId && targetSeg}
        <div className={`cz-adlg__pane${enter === false ? ' cz-adlg__swap' : ''}`}>
          {!reloginId && onChangeKind && <AddKindSeg kind="kiro" onChange={onChangeKind} />}
          <p className="cz-adlg__text">
            使用 Kiro 账号需要先下载 kiro.rs：将从 ZyphrZero/kiro.rs 的 GitHub Release 下载预编译包并校验 SHA256，无需本机编译。
          </p>
          {isBuilding && (
            <p className="cz-adlg__text" role="status">
              正在下载 kiro.rs…
            </p>
          )}
          {failed && <DialogError>下载失败：{comp.job?.error ?? '未知错误'}</DialogError>}
        </div>
      </>
    );
    renderFooter = ({ close }) => (
      <>
        <Button disabled={busy} onClick={close}>取消</Button>
        <Button variant="primary" disabled={disabled} onClick={() => void startBuild()}>
          {isBuilding ? '正在下载…' : failed ? '重试下载' : '下载 kiro.rs'}
        </Button>
      </>
    );
  } else {
    const isImport = method === 'kiroIde' || method === 'kiroCli';
    const submitLabel = busy
      ? '正在提交…'
      : isImport
        ? '导入账号'
        : method === 'apiKey'
          ? (reloginId ? '保存修改' : '添加账号')
          : '获取设备码';
    const methodItems: MethodItem<KiroLoginMethod>[] = METHODS.map((m) => ({
      value: m.value,
      label: m.label,
      desc: m.desc,
      disabled: methodDisabled(m.value) ? '未找到本机登录' : false,
    }));
    body = (
      <>
        {!reloginId && targetSeg}
        <div className={`cz-adlg__pane${enter === false ? ' cz-adlg__swap' : ''}`}>
          {!reloginId && onChangeKind && <AddKindSeg kind="kiro" onChange={onChangeKind} />}
          {status && !status.service?.enabled && (
            <div className="cz-adlg__warn" role="note">
              kiro.rs 服务已停止，请先到客户端的「组件」里启动。
            </div>
          )}
          <p className="cz-adlg__text">
            通过本机 kiro.rs 服务将 Claude Code 接入你的 Kiro 订阅。使用 Google / GitHub 登录的用户，请先在 Kiro IDE 或运行 <code>kiro-cli login</code> 登录后选择导入。
          </p>
          <div className="cz-field">
            <span className="cz-field__label">Kiro 登录方式</span>
            <MethodList aria-label="Kiro 登录方式" items={methodItems} value={method} onChange={setMethod} />
          </div>

          <div className="cz-adlg__fields">
            {!reloginId && (
              <Field label="备注名（可选）">
                <TextField
                  data-autofocus
                  value={label}
                  maxLength={40}
                  placeholder="例如：Kiro 个人 / 工作"
                  onChange={(e) => setLabel(e.target.value)}
                  onKeyDown={onEnter}
                />
              </Field>
            )}

            {method === 'idc' && (
              <>
                <Field label="Start URL">
                  <TextField
                    value={startUrl}
                    maxLength={500}
                    placeholder="https://d-xxxxxxxxxx.awsapps.com/start"
                    autoComplete="off"
                    spellCheck={false}
                    inputMode="url"
                    onChange={(e) => setStartUrl(e.target.value)}
                    onKeyDown={onEnter}
                  />
                </Field>
                <Field label="Region">
                  <TextField
                    value={region}
                    maxLength={64}
                    placeholder="us-east-1"
                    autoComplete="off"
                    spellCheck={false}
                    onChange={(e) => setRegion(e.target.value)}
                    onKeyDown={onEnter}
                  />
                </Field>
              </>
            )}

            {isImport && (
              <div className="cz-adlg__warn" role="note">
                导入后两边共用同一个登录，刷新令牌可能使 Kiro IDE / CLI 需要重新登录
              </div>
            )}

            {method === 'apiKey' && (
              <Field label="Kiro API Key">
                <TextField
                  type="password"
                  value={apiKey}
                  maxLength={1000}
                  placeholder="ksk_…"
                  autoComplete="off"
                  spellCheck={false}
                  onChange={(e) => setApiKey(e.target.value)}
                  onKeyDown={onEnter}
                />
              </Field>
            )}
          </div>
        </div>
      </>
    );
    renderFooter = ({ close }) => (
      <>
        <Button disabled={busy} onClick={close}>取消</Button>
        <Button variant="primary" disabled={!canSubmit} onClick={() => void startLogin()}>
          {submitLabel}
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
      {pollError && <DialogError role="status">读取进度失败：{pollError}</DialogError>}
    </Dialog>
  );
}
