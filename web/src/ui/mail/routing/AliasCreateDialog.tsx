// 新建别名对话框：前缀 + @域名 输入框、旁边「生成」按钮（文字 + wand 图标）、实时预览、标签、转发至。
// 前端先校验前缀格式与保留名，服务端错误（如已存在、目的地未验证）原样内联展示。
import { useMemo, useState } from 'react';
import type { MailAliasInput, MailRoutingDomain } from '@cosyee/shared';
import { Icon } from '../../icons/Icon';
import { Button, Dialog, Select, TextField } from '../../kit';
import { generatePrefix, validatePrefix } from './nameGen';

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export interface AliasCreateDialogProps {
  domain: MailRoutingDomain;
  busy?: boolean;
  onClose: () => void;
  onCreate: (input: MailAliasInput) => Promise<unknown>;
}

export function AliasCreateDialog({ domain, busy, onClose, onCreate }: AliasCreateDialogProps) {
  const [prefix, setPrefix] = useState('');
  const [tag, setTag] = useState('');
  const [to, setTo] = useState(domain.defaultTo ?? '');
  const [err, setErr] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const verified = useMemo(
    () => domain.destinations.filter((d) => d.verified).map((d) => d.email),
    [domain.destinations],
  );
  const existing = useMemo(() => domain.aliases.map((a) => a.prefix), [domain.aliases]);
  const normalized = prefix.trim().toLowerCase();
  const preview = normalized ? `${normalized}@${domain.name}` : `前缀@${domain.name}`;
  const toNorm = to.trim().toLowerCase();
  const disabled = !!busy || saving;

  const generate = () => {
    setPrefix(generatePrefix([...existing, ...(normalized ? [normalized] : [])]));
    setErr(null);
  };

  const submit = async () => {
    const prefixErr = validatePrefix(prefix);
    if (prefixErr) {
      setErr(prefixErr);
      return;
    }
    if (!EMAIL_RE.test(toNorm)) {
      setErr('请填写有效的转发邮箱');
      return;
    }
    setSaving(true);
    setErr(null);
    try {
      const input: MailAliasInput = { prefix: normalized, to: toNorm };
      const t = tag.trim();
      if (t) input.tag = t;
      await onCreate(input);
      onClose();
    } catch (e) {
      setErr(errText(e));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog
      title={`新建邮箱 · ${domain.name}`}
      size="md"
      dismiss="form"
      busy={disabled}
      onClose={onClose}
      footer={
        <>
          <Button variant="ghost" disabled={disabled} onClick={onClose}>取消</Button>
          <Button variant="primary" loading={saving} disabled={disabled} onClick={() => void submit()}>创建</Button>
        </>
      }
    >
      <form
        className="cz-routing-dlg"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <div className="ui-field">
          <span className="ui-field__label">邮箱前缀</span>
          <div className="cz-routing-prefix-row">
            <TextField
              autoComplete="off"
              spellCheck={false}
              placeholder="例如 alice"
              suffix={<span>@{domain.name}</span>}
              value={prefix}
              invalid={!!err && !!validatePrefix(prefix)}
              onChange={(e) => { setPrefix(e.target.value); setErr(null); }}
              aria-label="邮箱前缀"
              data-autofocus
            />
            <Button type="button" variant="neutral" size="md" onClick={generate} disabled={disabled} title="生成人名式前缀">
              <Icon name="wand" size={14} />
              生成
            </Button>
          </div>
          <div className="cz-routing-preview" aria-live="polite">
            <span className="cz-routing-preview__label">预览</span>
            <span className="cz-routing-preview__addr">{preview}</span>
          </div>
        </div>

        <label className="ui-field">
          <span className="ui-field__label">标签</span>
          <TextField
            autoComplete="off"
            placeholder="可选，例如「购物」"
            value={tag}
            onChange={(e) => setTag(e.target.value)}
          />
        </label>

        <div className="ui-field">
          <span className="ui-field__label">转发至</span>
          <TextField
            type="email"
            autoComplete="off"
            placeholder="接收邮箱"
            value={to}
            onChange={(e) => { setTo(e.target.value); setErr(null); }}
          />
        </div>

        {verified.length > 0 && (
          <div className="ui-field">
            <span className="ui-field__label">已验证的接收邮箱</span>
            <Select
              value={verified.includes(toNorm) ? toNorm : ''}
              aria-label="已验证的接收邮箱"
              placeholder="选择已验证的接收邮箱"
              options={verified.map((em) => ({ value: em.toLowerCase(), label: em }))}
              onValueChange={(v) => { setTo(v); setErr(null); }}
            />
          </div>
        )}

        {domain.status === 'misconfigured' && domain.errors.length > 0 && (
          <p className="cz-mail-accts__hint">域名当前配置异常，新建的别名需等域名状态恢复后才会生效。</p>
        )}

        {err && <div className="cz-mail-err" role="alert">{err}</div>}
      </form>
    </Dialog>
  );
}
