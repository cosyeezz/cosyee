// 添加 / 修改 API 账号：API Key + 可选的自定义 Base URL（第三方兼容服务 / 代理），不走 claude.ai 登录。
// 密钥只提交给本机服务端、存在该账号的私有配置目录里，之后不会再下发回来（修改时留空 = 不变）。
import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import type { AccountApiInfo, ApiAuthType, ApiModelMap } from '@cosyee/shared';
import { api } from '../../core/api';
import { Button, Dialog, SegmentedControl, TextField, type DialogHandle } from '../kit';
import { useScrollEdges } from '../kit/useScrollEdges';
import { DialogError, KEEP_FORM } from './accountDialogParts';
import { Field } from './Field';
import { MethodList, type MethodItem } from './MethodList';
import { ModelMapTable } from './ModelMapTable';

export type AddKind = 'login' | 'api' | 'kiro';

const ADD_KINDS: readonly MethodItem<AddKind>[] = [
  { value: 'login', label: 'Claude 账号', desc: '打开浏览器登录' },
  { value: 'api', label: 'API Key', desc: '按量计费，没有订阅额度' },
  { value: 'kiro', label: 'Kiro', desc: '用 Kiro 订阅的额度' },
];

/** 添加账号时的方式选择：Claude 账号 / API Key / Kiro（三个对话框顶部共用） */
export function AddKindSeg({ kind, onChange }: { kind: AddKind; onChange: (k: AddKind) => void }) {
  return <MethodList aria-label="添加方式" items={ADD_KINDS} value={kind} onChange={onChange} />;
}

const AUTH_OPTIONS: { value: ApiAuthType; label: string; tip: string }[] = [
  { value: 'apiKey', label: 'x-api-key', tip: 'ANTHROPIC_API_KEY：官方 API Key 用这个' },
  { value: 'authToken', label: 'Bearer', tip: 'ANTHROPIC_AUTH_TOKEN：多数第三方兼容服务 / 代理用这个' },
];

export interface ApiAccountDialogProps {
  place?: 'host' | 'vm';
  /** 修改的账号；不传 = 添加 */
  edit?: { id: string; label: string; title: string; api: AccountApiInfo; tag?: string };
  /** 类型输入的候选（wb、kiro 与列表里出现过的 tag） */
  tagOptions?: string[];
  onClose: () => void;
  /** 保存成功（列表需要刷新） */
  onDone: (accountId: string) => void;
  /** 成功后点「切换到该账号」；不传则没有这个按钮 */
  onSwitch?: (accountId: string) => void;
  /** 添加时改用其它方式 */
  onChangeKind?: (kind: AddKind) => void;
  /** 添加时改用 claude.ai 登录（旧回调，优先用 onChangeKind） */
  onUseLogin?: () => void;
  /** 顶部的「添加到」分组选择（添加新账号时显示） */
  targetSeg?: ReactNode;
  /** false = 不播入场（从 claude.ai 登录方式或分组切换过来时） */
  enter?: boolean;
}

// 不把上游地址、凭据或原始错误带进通用提示。

export { useScrollEdges };

export function ApiAccountDialog({ place, edit, tagOptions, onClose, onDone, onSwitch, onChangeKind, onUseLogin, targetSeg, enter }: ApiAccountDialogProps) {
  const changeKind = onChangeKind ?? (onUseLogin ? (k: AddKind) => { if (k === 'login') onUseLogin(); } : undefined);
  const dialogRef = useRef<DialogHandle>(null);

  const init = useMemo(() => ({
    label: edit?.label ?? '',
    tag: edit?.tag ?? '',
    baseUrl: '',
    authType: (edit?.api.authType ?? 'apiKey') as ApiAuthType,
    modelsJson: JSON.stringify(edit?.api.models ?? {}),
  }), [edit]);

  const [label, setLabel] = useState(init.label);
  const [tag, setTag] = useState(init.tag);
  const [baseUrl, setBaseUrl] = useState(init.baseUrl);
  const [apiKey, setApiKey] = useState('');
  const [authType, setAuthType] = useState<ApiAuthType>(init.authType);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** 添加成功后的账号 id */
  const [added, setAdded] = useState<string | null>(null);
  const errorWrapRef = useRef<HTMLDivElement>(null);
  // 错误在长表单的最下面：出现时滚到能看见
  useEffect(() => {
    if (error) errorWrapRef.current?.scrollIntoView?.({ block: 'nearest' });
  }, [error]);
  // 模型映射：全部留空时保存成 null（= 不介入）
  const [models, setModels] = useState<ApiModelMap>(edit?.api.models ?? {});
  const [modelOptions, setModelOptions] = useState<string[]>([]);
  const [fetching, setFetching] = useState(false);
  const [fetchHint, setFetchHint] = useState<{ text: string; error: boolean } | null>(null);

  const dirty = label !== init.label
    || tag !== init.tag
    || baseUrl !== init.baseUrl
    || apiKey !== ''
    || authType !== init.authType
    || JSON.stringify(models) !== init.modelsJson;

  // 已存密钥不能被发往新地址；编辑时两个字段都留空才沿用原配置。
  const address = baseUrl.trim();
  const needsKey = !edit || !!address;
  const canSave = !busy && (!!edit || !!address) && (!needsKey || !!apiKey.trim());

  const fetchModels = async () => {
    if (fetching) return;
    if ((!edit && !address) || (needsKey && !apiKey.trim())) {
      setFetchHint({ text: !address ? '请填写 Base URL。' : '请为新地址填写 API Key。', error: true });
      return;
    }
    setFetching(true);
    setFetchHint(null);
    try {
      const r = await api.apiModelList({ place,
        id: edit?.id,
        ...(address ? { baseUrl: address } : {}),
        apiKey: apiKey.trim() || undefined,
        authType,
      });
      setModelOptions(r.models);
      setFetchHint({ text: `拉到 ${r.models.length} 个模型。`, error: false });
    } catch {
      setFetchHint({ text: '无法获取模型，请检查地址和密钥。', error: true });
    } finally {
      setFetching(false);
    }
  };

  const save = async () => {
    if (!canSave) return;
    setBusy(true);
    setError(null);
    try {
      const r = await api.saveApiAccount({ place,
        id: edit?.id,
        label: label.trim(),
        ...(address ? { baseUrl: address } : {}),
        apiKey: apiKey.trim() || undefined,
        authType,
        // 映射表是这个对话框里的唯一来源：一项都没填就显式清掉原来的映射
        models: Object.keys(models).length ? models : null,
        tag: tag.trim().toLowerCase(),
      });
      onDone(r.id);
      if (edit) dialogRef.current?.leave();
      else setAdded(r.id);
    } catch {
      setError('保存失败，请检查地址和密钥后重试。');
    } finally {
      setBusy(false);
    }
  };

  const onEnter = (e: KeyboardEvent) => {
    if (e.key === 'Enter') void save();
  };

  const title = edit ? `修改 API 账号：${edit.title}` : '添加账号';
  let body: ReactNode;
  let renderFooter: (d: DialogHandle) => ReactNode;

  if (added) {
    body = <p className="cz-adlg__text">已添加。</p>;
    renderFooter = ({ leave }) => (
      onSwitch ? (
        <>
          <Button onClick={() => leave()}>完成</Button>
          <Button variant="primary" data-autofocus onClick={() => leave(() => onSwitch(added))}>
            切换到该账号
          </Button>
        </>
      ) : (
        <Button variant="primary" data-autofocus onClick={() => leave()}>完成</Button>
      )
    );
  } else {
    body = (
      <>
        {!edit && targetSeg}
        <div className={`cz-adlg__pane${enter === false ? ' cz-adlg__swap' : ''}`}>
          {!edit && changeKind && <AddKindSeg kind="api" onChange={changeKind} />}
          <p className="cz-adlg__text">
            用 API Key 调用模型，按量计费、没有订阅额度。Base URL 可以换成第三方兼容服务或代理的地址。skill、MCP、设置和会话历史与其它账号通用。
          </p>
          {/* 宽时两列：备注名 | Base URL，API Key | 认证方式；窄时一列 */}
          <div className="cz-adlg__fields--two">
            <Field label="备注名（可选）">
              <TextField
                data-autofocus
                value={label}
                maxLength={40}
                placeholder="例如：官方 API / 公司代理"
                onChange={(e) => setLabel(e.target.value)}
                onKeyDown={onEnter}
              />
            </Field>
            <Field label={edit ? 'Base URL（留空不修改）' : 'Base URL（必填）'}>
              <TextField
                value={baseUrl}
                maxLength={500}
                placeholder="https://api.anthropic.com"
                autoComplete="off"
                spellCheck={false}
                inputMode="url"
                onChange={(e) => setBaseUrl(e.target.value)}
                onKeyDown={onEnter}
              />
            </Field>
            <Field label="API Key">
              <TextField
                type="password"
                value={apiKey}
                maxLength={1000}
                placeholder={edit ? (address ? '更换地址需重新填写密钥' : '留空则不修改') : 'sk-ant-…'}
                autoComplete="off"
                spellCheck={false}
                onChange={(e) => setApiKey(e.target.value)}
                onKeyDown={onEnter}
              />
            </Field>
            <div className="cz-field">
              <span className="cz-field__label">认证方式</span>
              <SegmentedControl
                aria-label="认证方式"
                items={AUTH_OPTIONS}
                value={authType}
                onChange={setAuthType}
              />
              <span className="cz-field__hint">{AUTH_OPTIONS.find((o) => o.value === authType)!.tip}</span>
            </div>
            <Field label="类型（可选，如 wb、kiro）">
              <TextField
                value={tag}
                maxLength={16}
                list="cz-api-dlg-tags"
                placeholder="如 wb、kiro；同类型账号可共享模型映射"
                autoComplete="off"
                spellCheck={false}
                onChange={(e) => setTag(e.target.value)}
                onKeyDown={onEnter}
              />
              <datalist id="cz-api-dlg-tags">
                {(tagOptions ?? []).map((t) => <option key={t} value={t} />)}
              </datalist>
            </Field>
          </div>
          <ModelMapTable
            value={models}
            onChange={setModels}
            options={modelOptions}
            onFetch={() => void fetchModels()}
            fetching={fetching}
            hint={fetchHint?.text ?? null}
            hintError={fetchHint?.error}
          />
        </div>
      </>
    );
    renderFooter = ({ close }) => (
      <>
        <Button disabled={busy} onClick={close}>取消</Button>
        <Button variant="primary" disabled={!canSave} onClick={() => void save()}>
          {busy ? '正在保存…' : edit ? '保存修改' : '添加账号'}
        </Button>
      </>
    );
  }

  return (
    <Dialog
      ref={dialogRef}
      title={title}
      size={added ? 'md' : 'xl'}
      dismiss="form"
      guard={!added && dirty ? KEEP_FORM : null}
      busy={busy}
      enter={enter}
      onClose={onClose}
      footer={renderFooter}
    >
      {body}
      {error && (
        <div ref={errorWrapRef}>
          <DialogError>{error}</DialogError>
        </div>
      )}
    </Dialog>
  );
}
