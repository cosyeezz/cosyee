// 统一登录外框：环境步骤只写一份，方式表单与等待交互全部按 AccountCapabilities 和 LoginFlowView 动态渲染。
// 登录地址、授权码、密钥只放组件内存，绝不写日志、本地存储或地址栏；提交后立即清空密钥/授权码输入。
import { useEffect, useMemo, useRef, useState, type CSSProperties, type FormEvent, type ReactNode } from 'react';
import type {
  AccountCapabilities,
  AccountKind,
  AccountLoginFieldSpec,
  AccountLoginMethodSpec,
  AccountLoginPrompt,
  ApiAuthType,
  LoginFlowView,
  Route,
  StartLoginInput,
} from '@cosyee/shared';
import { VM_CLI_REQUIRED_MESSAGE } from '@cosyee/shared';
import type { PiLoginMethod } from '@cosyee/shared';
import { KIND_UI } from './kindUi';
import { isRemoteHost } from '../../core/api';
import type { ManageClient } from './client';
import { LoginLinkActions } from '../sidebar/LoginLinkActions';
import { Icon } from '../icons/Icon';
import { Button, Dialog, SegmentedControl, Select, TextField, type DialogHandle } from '../kit';
import { DeviceCodeBlock, DialogError, KEEP_FORM, LoginLead } from '../sidebar/accountDialogParts';
import { RouteMenu } from './RouteMenu';
import {
  isFlowActive,
  kindTitle,
  nextChoiceIndex,
  methodsForPlace,
  parseProgressRatio,
  placeLabel,
  KINDS,
  routeLabel,
} from './logic';
import type { ManageEnvironment, RenderLoginView } from './types';

// 分段控件把空字符串视为取消选中，不会触发切回原设置的回调。
const KEEP_AUTH = 'keep-original';

export interface LoginDraft {
  draftId: number;
  kind: AccountKind;
  route: Route;
  accountId?: string;
  accountTitle?: string;
  authType?: ApiAuthType;
  pi?: { method: PiLoginMethod; provider: string };
}

function Progress({ value, label }: { value?: number; label: string }) {
  const pct = value == null ? null : Math.round(Math.max(0, Math.min(1, value)) * 100);
  return (
    <div className="cz-mg-progress">
      <div
        className={`ui-progress${pct == null ? ' ui-progress--indeterminate' : ''}`}
        role="progressbar"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={pct ?? undefined}
      >
        <div
          className="ui-progress__bar"
          style={pct == null ? undefined : ({ '--ui-progress-val': `${pct}%` } as CSSProperties)}
        />
      </div>
      {pct != null && <span>{pct}%</span>}
    </div>
  );
}

/** 授权码输入块 */
function AuthCodeForm({
  callback, busy,
  error,
  onSubmit,
}: {
  busy: boolean;
  error: string | null;
  callback: boolean;
  onSubmit: (code: string) => Promise<void>;
}) {
  const [code, setCode] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (error && !busy) inputRef.current?.select();
  }, [error, busy]);

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    const trimmed = code.trim();
    if (!trimmed || busy) return;
    setCode('');
    void onSubmit(trimmed);
  };

  return (
    <form className="cz-mg-form" onSubmit={handleSubmit}>
      <label className={`ui-field${error ? ' is-invalid' : ''}`}>
        <span className="ui-field__label">{callback ? '回调地址' : '授权码'}</span>
        <span className="cz-adlg__row">
          <TextField
            ref={inputRef}
            data-autofocus
            value={code}
            onChange={(e) => setCode(e.target.value)}
            invalid={!!error}
            disabled={busy}
            placeholder={callback ? '粘贴浏览器跳转后的完整回调地址' : '粘贴登录页给出的授权码'}
            autoComplete="off"
            spellCheck={false}
          />
          <Button type="submit" variant="primary" loading={busy} disabled={busy || !code.trim()}>
            提交
          </Button>
        </span>
      </label>
    </form>
  );
}

/** 服务端下发的待答问题（选项按钮组 / 文本 / 密钥 / 授权码） */
function PromptBlock({
  prompt,
  busy,
  onAnswer,
}: {
  prompt: AccountLoginPrompt;
  busy: boolean;
  onAnswer: (promptId: string, value: string, sensitive?: boolean) => Promise<void>;
}) {
  const [value, setValue] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    setValue('');
    if (prompt.kind !== 'select') inputRef.current?.focus();
  }, [prompt.id, prompt.kind]);

  if (prompt.kind === 'select') {
    return (
      <div className="cz-mg-step">
        <div className="cz-mg-step__head">{prompt.message}</div>
        <div className="cz-adlg__choices" role="group" aria-label={prompt.message}>
          {(prompt.options ?? []).map((opt) => (
            <button
              key={opt.id}
              type="button"
              className="cz-adlg__choice"
              disabled={busy}
              onClick={() => void onAnswer(prompt.id, opt.id)}
            >
              <span className="cz-adlg__choice-label">{opt.label}</span>
              {opt.description && <span className="cz-adlg__choice-desc">{opt.description}</span>}
            </button>
          ))}
        </div>
      </div>
    );
  }

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    if (prompt.kind === 'code' && !value.trim()) return;
    const answer = value;
    setValue('');
    const sensitive = prompt.kind === 'secret' || prompt.kind === 'code';
    void onAnswer(prompt.id, answer, sensitive);
  };

  return (
    <form className="cz-mg-step cz-mg-form" onSubmit={handleSubmit}>
      <label className="ui-field">
        <span className="ui-field__label">{prompt.message}</span>
        <span className="cz-adlg__row">
          <TextField
            ref={inputRef}
            type={prompt.kind === 'secret' ? 'password' : 'text'}
            value={value}
            disabled={busy}
            placeholder={prompt.placeholder ?? (prompt.kind === 'code' ? '粘贴授权码或回调网址' : '')}
            autoComplete="off"
            spellCheck={false}
            onChange={(e) => setValue(e.target.value)}
          />
          <Button
            type="submit"
            variant="primary"
            loading={busy}
            disabled={busy || (prompt.kind === 'code' && !value.trim())}
          >
            提交
          </Button>
        </span>
      </label>
    </form>
  );
}

/** 单个动态字段控件（全部由 AccountLoginFieldSpec 驱动） */
function DynamicField({
  spec,
  value,
  busy,
  autoFocus,
  onChange,
}: {
  spec: AccountLoginFieldSpec;
  value: string;
  busy: boolean;
  autoFocus: boolean;
  onChange: (next: string) => void;
}) {
  const label = spec.required ? spec.label : `${spec.label}（可选）`;

  if (spec.type === 'select' && spec.options && spec.options.length > 0) {
    const items = [...spec.options];
    const current = value || spec.defaultValue || spec.options[0]!.value;
    return (
      <div className="ui-field">
        <span className="ui-field__label">{label}</span>
        {items.length <= 3 ? (
          <SegmentedControl
            aria-label={spec.label}
            size="sm"
            items={items}
            value={current}
            onChange={onChange}
          />
        ) : (
          <Select
            aria-label={spec.label}
            size="sm"
            value={current}
            options={items}
            onValueChange={onChange}
          />
        )}
      </div>
    );
  }

  return (
    <label className="ui-field">
      <span className="ui-field__label">{label}</span>
      <TextField
        data-autofocus={autoFocus || undefined}
        type={spec.type === 'secret' ? 'password' : spec.type === 'url' ? 'url' : 'text'}
        required={spec.required}
        disabled={busy}
        value={value}
        placeholder={spec.placeholder ?? (spec.type === 'url' ? 'https://' : '')}
        autoComplete="off"
        spellCheck={false}
        onChange={(e) => onChange(e.target.value)}
      />
    </label>
  );
}

function supportsApiPreview(fields: readonly AccountLoginFieldSpec[]) {
  return fields.some(f => f.name === 'authType') && fields.some(f => f.name === 'apiKey');
}

/** 将动态表单值拼装为 StartLoginInput（只提交可见字段，敏感字段由调用方在提交后立刻清空） */
function buildStartInput(
  draft: LoginDraft,
  method: AccountLoginMethodSpec,
  visibleFields: readonly AccountLoginFieldSpec[],
  values: Record<string, string>,
): StartLoginInput {
  const input: StartLoginInput = {
    kind: draft.kind,
    route: draft.route,
    method: method.id,
    ...(draft.accountId ? { accountId: draft.accountId } : {}),
  };
  const extra: Record<string, unknown> = {};
  for (const field of visibleFields) {
    const raw = (values[field.name] ?? '').trim();
    if (!raw) {
      if (field.name === 'baseUrl' && values.baseUrl !== undefined && draft.accountId && supportsApiPreview(visibleFields)) input.baseUrl = '';
      continue;
    }
    if (field.name === 'authType' && (raw === KEEP_AUTH || raw === draft.authType)) continue;
    if (field.name === 'label') input.label = raw;
    else if (field.name === 'apiKey') input.apiKey = raw;
    else if (field.name === 'baseUrl') input.baseUrl = raw;
    else if (field.name === 'provider') input.provider = raw;
    else extra[field.name] = raw;
  }
  if (Object.keys(extra).length > 0) input.extra = extra;
  return input;
}

const isLocalImport = (id?: string) => ['kiroIde', 'kiroCli', 'importLocal'].includes(id ?? '');

/** 启动前配置弹窗：选择登录方式 + 填写服务端声明的 fields */
function DraftLoginDialog({
  client, draft, switchKind,
  capabilities,
  env,
  busy,
  error,
  onStart,
  onClose,
}: {
  client?: ManageClient;
  draft: LoginDraft;
  switchKind?: (kind: AccountKind) => void;
  capabilities?: AccountCapabilities;
  env: ManageEnvironment;
  busy: boolean;
  error: string | null;
  onStart: (draftId: number, input: StartLoginInput, secrets: readonly string[]) => Promise<void>;
  onClose: () => void;
}) {
  const { reloginProviders, remoteLogin } = KIND_UI[draft.kind];
  const missingProvider = !!reloginProviders && !!draft.accountId && !draft.pi;
  const methods = useMemo(
    () => missingProvider ? [] : methodsForPlace(capabilities, draft.route.place).filter(m => !draft.pi || m.id === draft.pi.method),
    [capabilities, draft.route.place, draft.pi, missingProvider],
  );
  const remote = remoteLogin && isRemoteHost() ? remoteLogin : undefined;
  const [methodId, setMethodId] = useState<string>(() =>
    methods.find(m => m.id === remote?.preferred)?.id ?? methods[0]?.id ?? '');
  const [values, setValues] = useState<Record<string, string>>({});
  const formId = `cz-mg-draft-${draft.kind}`;

  const currentMethod = methods.find((m) => m.id === methodId) ?? methods[0];
  const [imports, setImports] = useState<Awaited<ReturnType<ManageClient['localImports']>>>([]);
  const [importError, setImportError] = useState('');
  const [importAttempt, setImportAttempt] = useState(0);
  const checkImports = draft.route.place === 'host' && methods.some(m => isLocalImport(m.id));
  // 记下预览用的那份表单值，改了任何一项旧结果就不再显示。
  const [preview, setPreview] = useState<{ values: typeof values; text: string }>();
  const [fetching, setFetching] = useState(false);
  useEffect(() => {
    let active = true;
    if (checkImports) void client?.localImports(draft.kind).then(list => {
      if (!active) return;
      if (!Array.isArray(list) || list.some(item => !item || typeof item.method !== 'string' || typeof item.available !== 'boolean' || typeof item.added !== 'boolean')) {
        setImportError('无法检查本机可导入的账号');
      } else setImports(list);
    }, () => { if (active) setImportError('无法检查本机可导入的账号'); });
    return () => { active = false; };
  }, [client, draft.kind, checkImports, importAttempt]);
  const local = imports.find(item => item.method === currentMethod?.id);
  const disabledReason = currentMethod?.disabledReason?.[draft.accountId ? 'relogin' : 'add']
    ?? (local && (!local.available || (local.added && !draft.accountId)) ? local.reason || (local.added ? '已经导入此账号' : '本机没有可导入的账号') : undefined)
    ?? (draft.route.place === 'host' && !local && isLocalImport(currentMethod?.id)
      ? importError || '尚未确认本机可导入的账号' : undefined);
  const fields = useMemo(
    () => (currentMethod?.fields ?? []).filter((f) => !(draft.accountId && f.name === 'label')
      && (!f.places || f.places.includes(draft.route.place))).map((f): AccountLoginFieldSpec => {
        if (!reloginProviders || f.name !== 'provider' || (currentMethod?.id !== 'oauth' && currentMethod?.id !== 'apiKey')) return f;
        const oauth = currentMethod.id === 'oauth';
        const options = reloginProviders.filter(p => (oauth ? p.oauth : p.apiKey) && (!draft.pi || p.id === draft.pi.provider))
          .map(p => ({ value: p.id, label: oauth ? `${p.name} · ${p.oauth}` : p.name }));
        return { ...f, type: 'select', options, defaultValue: options[0]?.value };
      }),
    [currentMethod, draft.accountId, draft.route.place, reloginProviders, draft.pi],
  );
  // 只有声明接口认证方式的表单支持复用原密钥，其他密钥登录仍按原声明校验。
  const canPreview = supportsApiPreview(fields);
  const editingApi = !!draft.accountId && canPreview;
  const visibleFields = useMemo(() => !editingApi ? fields : fields.map(f => {
    if (f.name === 'apiKey') return { ...f, required: false, placeholder: '留空则沿用原密钥' };
    if (f.name === 'baseUrl') return { ...f, placeholder: '沿用原地址' };
    if (f.name === 'authType') return draft.authType ? { ...f, defaultValue: draft.authType } : {
      ...f, defaultValue: KEEP_AUTH, options: [{ value: KEEP_AUTH, label: '沿用原设置' }, ...(f.options ?? [])],
    };
    return f;
  }), [editingApi, fields, draft.authType]);
  const needsNewKey = editingApi && values.baseUrl !== undefined && !values.apiKey?.trim();

  // 切换方式时补全 select 默认值
  useEffect(() => {
    if (!currentMethod) return;
    if (currentMethod.id !== methodId) setMethodId(currentMethod.id);
    setValues((prev) => {
      const next = { ...prev };
      let changed = false;
      for (const f of visibleFields) {
        const initial = f.defaultValue ?? f.options?.[0]?.value;
        if (initial !== undefined && next[f.name] === undefined) {
          next[f.name] = initial;
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [currentMethod, methodId, visibleFields]);

  const switchMethod = (nextId: string) => {
    if (nextId === currentMethod?.id) return;
    // 切换登录方式时清掉上一种方式填的所有密钥字段，不残留在内存里
    setValues((prev) => {
      const next = { ...prev };
      for (const f of currentMethod?.fields ?? []) {
        if (f.type === 'secret' || f.name === 'provider') delete next[f.name];
      }
      return next;
    });
    setMethodId(nextId);
  };

  const dirty = visibleFields.some((spec) => {
    const v = values[spec.name] ?? '';
    if (editingApi && spec.name === 'baseUrl') return values.baseUrl !== undefined;
    if ((spec.defaultValue ?? spec.options?.[0]?.value) === v) return false;
    return v.trim() !== '';
  });

  const canSubmit = !busy && !needsNewKey
    && !!currentMethod && !disabledReason
    && visibleFields.every((f) => (!f.required || (values[f.name] ?? '').trim() !== '')
      && (!reloginProviders || f.name !== 'provider' || !f.options || f.options.some(option => option.value === values[f.name])));

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (!currentMethod || !canSubmit) return;
    const payload = buildStartInput(draft, currentMethod, visibleFields, values);
    // 收集本次提交的敏感字段值（按字段声明 type === 'secret' 判断，不按账号类型），仅传给本次请求脱敏，不进状态
    const secrets: string[] = [];
    for (const f of visibleFields) {
      if (f.type === 'secret') {
        const raw = values[f.name] ?? '';
        if (raw) secrets.push(raw);
      }
    }
    // 提交后立即清空所有 secret 字段，避免密钥留在组件内存
    setValues((prev) => {
      const next = { ...prev };
      for (const f of visibleFields) {
        if (f.type === 'secret') next[f.name] = '';
      }
      return next;
    });
    void onStart(draft.draftId, payload, secrets);
  };

  const renderField = (spec: AccountLoginFieldSpec, idx: number) => (
    <div key={`${currentMethod?.id}-${spec.name}`}>
      {draft.pi && spec.name === 'provider' ? <p>服务商：{spec.options?.[0]?.label ?? '原服务商不可用'}</p> : <DynamicField
        spec={editingApi && spec.name === 'baseUrl' && values.baseUrl === '' ? { ...spec, placeholder: '官方地址' } : spec}
        value={values[spec.name] ?? ''}
        busy={busy}
        autoFocus={!spec.advanced && idx === 0}
        onChange={(next) => setValues((prev) => ({ ...prev, [spec.name]: next }))}
      />}
      {editingApi && spec.name === 'baseUrl' && (
        <>
          {values.baseUrl !== '' && <Button type="button" disabled={busy} onClick={() => setValues(prev => ({ ...prev, baseUrl: '' }))}>改用官方地址</Button>}
          {values.baseUrl !== undefined && <Button type="button" disabled={busy} onClick={() => setValues(prev => {
            const next = { ...prev };
            delete next.baseUrl;
            return next;
          })}>沿用原地址</Button>}
          {needsNewKey && <DialogError>更改接口地址后，请重新填写密钥</DialogError>}
        </>
      )}
      {spec.hint && <small>{spec.hint}</small>}
    </div>
  );

  const title = draft.accountTitle
    ? `重新登录 ${draft.accountTitle}`
    : `添加 ${kindTitle(draft.kind)} 账号`;

  return (
    <Dialog
      title={title}
      size="lg"
      dismiss="form"
      guard={dirty && !busy ? KEEP_FORM : null}
      onClose={onClose}
      className="cz-mg-login"
      footer={(d: DialogHandle) => (
        <>
          <Button onClick={d.close}>{busy ? '先关窗口' : '取消'}</Button>
          <Button
            type="submit"
            form={formId}
            variant="primary"
            loading={busy}
            disabled={!canSubmit}
          >
            {currentMethod?.needsApiKey ? (draft.accountId ? '验证并保存' : '验证并添加') : '开始登录'}
          </Button>
        </>
      )}
    >
      {switchKind && <label className="ui-field">
        <span>账号类型</span>
        <Select aria-label="账号类型" value={draft.kind} disabled={busy} onValueChange={switchKind}
          options={KINDS.map(k => ({ value: k.kind, label: k.title }))} />
      </label>}
      <p className="cz-mg-login__route">{routeLabel(draft.route, env.nodes)}</p>
      {!currentMethod ? (
        <DialogError>
          {missingProvider ? '无法确认原登录方式，请刷新后重试' : capabilities?.places.includes(draft.route.place)
            ? '当前运行位置没有可用的登录方式。'
            : (capabilities?.vmUnavailableReason ?? '此类账号暂时不支持在该位置登录。')}
        </DialogError>
      ) : (
        <form id={formId} className="cz-mg-form" onSubmit={handleSubmit}>
          {methods.length > 1 && (
            <div className="ui-field">
              <span className="ui-field__label">登录方式</span>
              <div className="cz-mg-methods" role="radiogroup" aria-label="登录方式">
                {methods.map((m) => {
                  const selected = m.id === currentMethod.id;
                  return (
                    <button
                      key={m.id}
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      className={`cz-mg-method${selected ? ' is-on' : ''}`}
                      disabled={busy}
                      tabIndex={selected ? 0 : -1}
                      onKeyDown={e => {
                        if (!e.key.startsWith('Arrow')) return;
                        const next = nextChoiceIndex(e.key, methods.indexOf(m), methods.length);
                        if (next === undefined) return;
                        e.preventDefault();
                        switchMethod(methods[next]!.id);
                        e.currentTarget.parentElement?.querySelectorAll('button')[next]?.focus();
                      }}
                      onClick={() => switchMethod(m.id)}
                    >
                      <span>{m.label}</span>
                    </button>
                  );
                })}
              </div>
            </div>
          )}
          {draft.pi && <p>登录方式：{currentMethod.label}（重新登录时不可更改）</p>}
          {remote && currentMethod.id === remote.warnOn && <p>{remote.warning}</p>}
          {local && <p>仅导入本机登录信息，不会自动同步后续变更。</p>}
          {currentMethod.description && <p>{currentMethod.description}</p>}
          {disabledReason && <DialogError>{disabledReason}</DialogError>}
          {importError && disabledReason === importError && <Button type="button" onClick={() => {
            setImportError('');
            setImportAttempt(n => n + 1);
          }}>重新检查本机导入</Button>}
          {canPreview && draft.route.place === 'vm' && <p className="cz-mg-note">虚拟机账号不支持预览模型</p>}
          {client && canPreview && draft.route.place === 'host' && (
            <Button type="button" disabled={busy || fetching || needsNewKey || (!editingApi && !values.apiKey?.trim())} onClick={async () => {
              setFetching(true);
              try {
                const { accountId, apiKey, baseUrl, extra } = buildStartInput(draft, currentMethod, visibleFields, values);
                const authType = extra?.authType;
                const result = await client.previewApiModels({
                  place: draft.route.place,
                  ...(accountId && { id: accountId }),
                  ...(apiKey && { apiKey }),
                  ...(baseUrl !== undefined && { baseUrl }),
                  ...((authType === 'apiKey' || authType === 'authToken') && { authType }),
                });
                setPreview({ values, text: result.models.slice(0, 100).join('、') || '未找到模型' });
              } catch { setPreview({ values, text: '无法获取模型列表，请检查接口和密钥' }); }
              finally { setFetching(false); }
            }}>预览模型</Button>
          )}
          {importError && <p className="cz-mg-note" role="status">{importError}</p>}
          {preview?.values === values && <p className="cz-mg-note" role="status">{preview.text}</p>}
          {visibleFields.filter((f) => !f.advanced).map(renderField)}
          {visibleFields.some((f) => f.advanced) && (
            <details key={currentMethod.id}>
              <summary>更多选项</summary>
              {visibleFields.filter((f) => f.advanced).map(renderField)}
            </details>
          )}
          {error && <DialogError>{error}</DialogError>}
        </form>
      )}
    </Dialog>
  );
}

export interface LoginDialogProps {
  client?: ManageClient;
  /** 进行中的流程视图（与 draft 二选一） */
  flow?: LoginFlowView | null;
  /** 当前正在打开但尚未返回视图的 flowId */
  openFlowId?: string | null;
  /** 正在读取目标流程（例如刚切换流程时），此时绝不展示旧流程内容 */
  loading?: boolean;
  /** 尚未开始的表单草稿 */
  draft?: LoginDraft | null;
  switchKind?: (kind: AccountKind) => void;
  capabilities?: AccountCapabilities;
  env: ManageEnvironment;
  /** 原账号标题（重登或换位置时用于标题显示） */
  accountTitle?: string;
  busy: boolean;
  /** 正在执行取消请求（仅防重复点取消，不与 busy 互斥） */
  cancelling?: boolean;
  error: string | null;
  pollError?: string | null;
  /** 可选外部登录画面（如内置浏览器画面流） */
  loginView?: RenderLoginView;
  onStart: (draftId: number, input: StartLoginInput, secrets: readonly string[]) => Promise<void>;
  /** 读取流程失败时重试读取 */
  onReloadFlow?: (flowId: string) => Promise<void>;
  onConfirmInstallVm: (flowId: string) => Promise<void>;
  onSubmitCode: (flowId: string, code: string) => Promise<void>;
  onSubmitAnswer: (flowId: string, promptId: string, value: string, sensitive?: boolean) => Promise<void>;
  onOpenVm?: () => void;
  onRetry: (flowId: string) => Promise<void>;
  onUpdateRoute: (flowId: string, route: Route) => Promise<void>;
  onResolveDuplicate: (flowId: string, decision: 'use-new' | 'discard') => Promise<void>;
  /** 关窗不结束进行中流程 */
  onSetDefault?: () => void;
  onHide: () => void;
  /** 主动取消/放弃流程 */
  onCancel: (flowId: string) => Promise<void>;
  /** 节点不通时去代理节点页添加，回来继续这次登录 */
  onAddNode: () => void;
}

function LoginBalance({ client, kind, id }: { client?: ManageClient; kind: AccountKind; id: string }) {
  const row = client?.getAccountDisplayMeta?.(kind, id)?.row;
  if (!row || !('kiro' in row) || !row.kiro || !row.quota) return null;
  const detail = row.unifiedQuota.detail;
  const balance = detail?.kind === 'kiro' ? detail.balance : null;
  return <>
    <span>{balance?.subscription ?? row.plan}</span>
    {balance && balance.limit > 0 && <span>已用 {balance.used} / {balance.limit}</span>}
    {row.quota.status === 'failed' && <span>额度读取失败</span>}
  </>;
}

export function LoginDialog(props: LoginDialogProps) {
  const {
    flow,
    openFlowId,
    loading = false,
    draft,
    capabilities,
    env,
    accountTitle,
    busy,
    cancelling = false,
    error,
    pollError,
    loginView,
    onStart,
    onReloadFlow,
    onConfirmInstallVm,
    onSubmitCode,
    onSubmitAnswer,
    onOpenVm,
    onRetry,
    onUpdateRoute,
    onResolveDuplicate,
    onHide, onSetDefault,
    onCancel,
    onAddNode,
  } = props;

  if (!flow && openFlowId) {
    if (!loading && error) {
      return (
        <Dialog
          title="读取登录进度失败"
          size="lg"
          dismiss="form"
          onClose={onHide}
          className="cz-mg-login"
          footer={(d: DialogHandle) => (
            <>
              <Button onClick={d.close}>关闭</Button>
              {onReloadFlow && (
                <Button
                  variant="primary"
                  data-autofocus
                  onClick={() => void onReloadFlow(openFlowId)}
                >
                  重试
                </Button>
              )}
            </>
          )}
        >
          <DialogError>{error}</DialogError>
        </Dialog>
      );
    }
    return (
      <Dialog
        title="正在读取登录进度"
        size="lg"
        dismiss="form"
        onClose={onHide}
        className="cz-mg-login"
        footer={(d: DialogHandle) => <Button onClick={d.close}>关闭</Button>}
      >
        <LoginLead>正在读取登录进度…</LoginLead>
        <Progress label="读取进度" />
      </Dialog>
    );
  }

  if (!flow && draft) {
    return (
      <DraftLoginDialog
        client={props.client}
        draft={draft}
        switchKind={props.switchKind}
        capabilities={capabilities}
        env={env}
        busy={busy}
        error={error}
        onStart={onStart}
        onClose={onHide}
      />
    );
  }

  if (!flow) return null;

  const host = env.hostName || '运行 Cosyee 的电脑';
  const progressRatio = parseProgressRatio(flow.waiting?.progress);
  const active = isFlowActive(flow.status);

  const title = flow.mode === 'relogin'
    ? `重新登录 ${accountTitle ?? kindTitle(flow.kind)}`
    : flow.mode === 'relocate'
      ? `迁移 ${accountTitle ?? kindTitle(flow.kind)}`
      : `登录 ${kindTitle(flow.kind)}`;

  let body: ReactNode;
  let foot: ((d: DialogHandle) => ReactNode) | undefined;

  if (flow.stopping) {
    return (
      <Dialog title={title} size="lg" dismiss="outside" onClose={onHide} className="cz-mg-login"
        footer={(d: DialogHandle) => <Button onClick={d.close}>关闭</Button>}>
        <LoginLead>正在停止登录…</LoginLead>
        <Progress label="停止登录进度" />
      </Dialog>
    );
  }

  switch (flow.status) {
    case 'need-vm':
      body = (
        <p className="cz-adlg__text">
          第一次在虚拟机里登录，要先装一个专用的 Linux 虚拟机。
          {env.vm.needs === 'wsl' ? `${host} 上会弹出管理员确认，请点“是”；装完可能需要重启电脑。` : ''}
        </p>
      );
      foot = () => (
        <>
          <Button disabled={cancelling} loading={cancelling} onClick={() => void onCancel(flow.flowId)}>取消</Button>
          <Button
            variant="primary"
            data-autofocus
            loading={busy}
            onClick={() => void onConfirmInstallVm(flow.flowId)}
          >
            安装并继续登录
          </Button>
        </>
      );
      break;

    case 'installing':
      body = (
        <>
          <LoginLead>{flow.install?.text ?? '正在安装虚拟机'}</LoginLead>
          <Progress value={flow.install?.percent == null ? undefined : flow.install.percent / 100} label="安装进度" />
          <p className="cz-adlg__note">装好后回到这里继续登录，关掉窗口不影响安装。</p>
        </>
      );
      foot = (d) => (
        <>
          <Button variant="ghost" disabled={cancelling} loading={cancelling} onClick={() => void onCancel(flow.flowId)}>取消登录</Button>
          <Button data-autofocus onClick={d.close}>在后台继续</Button>
        </>
      );
      break;

    case 'install-failed':
      body = <DialogError>{flow.error ?? '虚拟机没有装好'}</DialogError>;
      foot = (d) => (
        <>
          <Button variant="ghost" disabled={cancelling} loading={cancelling} onClick={() => void onCancel(flow.flowId)}>放弃</Button>
          <Button onClick={d.close}>稍后再试</Button>
          <Button variant="primary" data-autofocus loading={busy} onClick={() => void onRetry(flow.flowId)}>
            重新安装
          </Button>
        </>
      );
      break;

    case 'restart':
      body = (
        <p className="cz-adlg__text">
          请重启 {host}（选“重启”，不要选“关机”），Cosyee 不会自动重启电脑。重启后在账号页点「继续登录」。
        </p>
      );
      foot = (d) => (
        <>
          <Button variant="ghost" disabled={cancelling} loading={cancelling} onClick={() => void onCancel(flow.flowId)}>放弃</Button>
          <Button onClick={d.close}>稍后重启</Button>
          <Button variant="primary" data-autofocus loading={busy} onClick={() => void onRetry(flow.flowId)}>
            我已重启
          </Button>
        </>
      );
      break;

    case 'preparing':
      body = (
        <>
          <LoginLead>{flow.waiting?.progress ?? '正在准备登录环境'}</LoginLead>
          <Progress value={progressRatio} label="准备进度" />
          <p className="cz-adlg__note">关掉窗口不会中断准备，随时可以在账号页点「继续登录」。</p>
        </>
      );
      foot = (d) => (
        <>
          <Button variant="ghost" disabled={cancelling} loading={cancelling} onClick={() => void onCancel(flow.flowId)}>取消登录</Button>
          <Button onClick={d.close}>在后台继续</Button>
        </>
      );
      break;

    case 'node-down':
      body = (
        <>
          <DialogError>{flow.error ?? '节点连不上'}</DialogError>
          <p className="cz-adlg__note">你可以重试当前节点、换一个节点，或改用直连（出口与本机相同，绝不会自动切换）。</p>
        </>
      );
      foot = () => (
        <>
          <Button
            disabled={busy}
            onClick={() => void onUpdateRoute(flow.flowId, { place: 'vm', via: 'direct' })}
          >
            改用直连
          </Button>
          <RouteMenu
            capabilities={capabilities}
            nodes={env.nodes}
            label="换节点"
            current={flow.route}
            nodesOnly
            onPick={(r) => void onUpdateRoute(flow.flowId, r)}
            onAddNode={onAddNode}
          >
            <Button disabled={busy}>
              换节点
              <Icon name="chevron-down" size={12} />
            </Button>
          </RouteMenu>
          <Button
            variant="primary"
            data-autofocus
            loading={busy}
            onClick={() => void onRetry(flow.flowId)}
          >
            重试
          </Button>
        </>
      );
      break;

    case 'waiting': {
      const w = flow.waiting;
      // 虚拟机登录给的是本服务的相对地址，内置浏览器只认完整地址
      const url = w?.openIn && w.url?.startsWith('/api/manage/logins/') ? new URL(w.url, window.location.origin).href : w?.url;
      const customView = loginView ? loginView(flow) : null;
      const hasCodePrompt = w?.prompt?.kind === 'code';
      const needCode = !hasCodePrompt
        && (w?.input === 'code' || w?.input === 'callback');
      body = (
        <div className="cz-mg-steps">
          <LoginLead>{w?.progress ?? '请按下方提示完成登录'}</LoginLead>
          {customView && <div className="cz-mg-login__view">{customView}</div>}
          {w?.userCode && <DeviceCodeBlock code={w.userCode} />}
          {url && /^https?:\/\//i.test(url) && <LoginLinkActions url={url} profile={w?.openIn?.profile} />}
          {w?.prompt && (
            <PromptBlock
              prompt={w.prompt}
              busy={busy}
              onAnswer={(pid, val, sensitive) => onSubmitAnswer(flow.flowId, pid, val, sensitive)}
            />
          )}
          {needCode && (
            <AuthCodeForm
              key={w.input} callback={w.input === 'callback'}
              busy={busy}
              error={error}
              onSubmit={(code) => onSubmitCode(flow.flowId, code)}
            />
          )}
          <p className="cz-adlg__note">关闭此窗口不会中断登录，可在账号页随时接回。</p>
        </div>
      );
      foot = (d) => (
        <>
          <Button variant="ghost" disabled={cancelling} loading={cancelling} onClick={() => void onCancel(flow.flowId)}>
            取消登录
          </Button>
          <Button onClick={d.close}>在后台继续</Button>
        </>
      );
      break;
    }

    case 'duplicate': {
      const dup = flow.duplicate;
      body = (
        <div className="cz-mg-dup" role="status">
          <p className="cz-adlg__text">
            {dup?.message ?? '另一处已经有同一个账号了。'}
          </p>
          {dup?.emailHint && (
            <p className="cz-mg-dup__hint">
              已存在账号：{dup.emailHint}（{placeLabel(dup.existingPlace)}）
            </p>
          )}
          <p className="cz-adlg__note">
            选「改用这一处」会把默认账号、分组、标签和停用状态一并转过来，原来的登录文件保留不动。
          </p>
        </div>
      );
      foot = () => (
        <>
          <Button
            disabled={busy}
            onClick={() => void onResolveDuplicate(flow.flowId, 'discard')}
          >
            放弃这次登录
          </Button>
          <Button
            variant="primary"
            data-autofocus
            loading={busy}
            onClick={() => void onResolveDuplicate(flow.flowId, 'use-new')}
          >
            改用这一处
          </Button>
        </>
      );
      break;
    }

    case 'done':
      body = (
        <div className="cz-mg-done" role="status">
          <Icon name="check" size={20} />
          <b>{accountTitle ?? kindTitle(flow.kind)}</b>
          <span>
            {flow.mode === 'relogin'
              ? '已重新登录'
              : flow.mode === 'relocate'
                ? '已迁移到新位置'
                : '已添加到账号列表'}
          </span>
          {KIND_UI[flow.kind].showLoginBalance && flow.accountId && <LoginBalance kind={flow.kind} client={props.client} id={flow.accountId} />}
          {flow.warning && (
            <div className="cz-mg-warning" role="note">
              <Icon name="alert" size={14} />
              <span>{flow.warning}</span>
            </div>
          )}
        </div>
      );
      foot = (d) => (
        <>
          {onSetDefault && <Button onClick={() => d.leave(onSetDefault)}>设为默认账号</Button>}
          <Button variant="primary" data-autofocus onClick={d.close}>完成</Button>
        </>
      );
      break;

    case 'failed':
      body = <DialogError>{flow.error ?? '登录失败，请稍后重试'}</DialogError>;
      if (onOpenVm && flow.error?.includes(VM_CLI_REQUIRED_MESSAGE)) {
        foot = d => <Button variant="primary" onClick={() => { d.close(); onOpenVm(); }}>查看虚拟机</Button>;
        break;
      }
      foot = (d) => (
        <>
          <Button onClick={d.close}>关闭</Button>
          <Button
            variant="primary"
            data-autofocus
            loading={busy}
            onClick={() => void onRetry(flow.flowId)}
          >
            重试
          </Button>
        </>
      );
      break;
  }

  return (
    <Dialog
      title={title}
      size="lg"
      dismiss={active ? 'form' : 'outside'}
      onClose={onHide}
      footer={foot}
      className="cz-mg-login"
    >
      <p className="cz-mg-login__route">{routeLabel(flow.route, env.nodes)}</p>
      {body}
      {error && <DialogError>{error}</DialogError>}
      {pollError && <DialogError role="status">读取登录进度失败，正在重试：{pollError}</DialogError>}
    </Dialog>
  );
}
