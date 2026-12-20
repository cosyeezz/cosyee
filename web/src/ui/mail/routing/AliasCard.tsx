// 别名卡片：视觉参考保险箱账号条目（标题粗体 + 副标题状态点 + 右侧按钮组），独立 .cz-alias-card 样式。
// 操作：账号（复制地址）/ 转发至（复制目的邮箱）/ 打开收件箱（跳转并选中匹配的 Cosyee 邮箱）/ 更多菜单。
import { useEffect, useMemo, useState } from 'react';
import type { MailAliasPatch, MailRoutingAlias, MailRoutingDomain } from '@cosyee/shared';
import { copyText } from '../../../core/browser';
import { Icon } from '../../icons/Icon';
import {
  Button,
  Dialog,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  IconButton,
  Select,
  StatusDot,
  TextField,
  type StatusDotTone,
} from '../../kit';
import type { MailData } from '../useMailData';
import { ForwardMark } from './RoutingGlyphs';
import { domainHealth } from './useMailRouting';

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** 复制按钮：点击复制，成功后 1.5 秒显示「已复制」。 */
function CopyAction({ value, label, what, disabled }: { value: string; label: string; what: string; disabled?: boolean }) {
  const [done, setDone] = useState(false);
  useEffect(() => {
    if (!done) return;
    const t = window.setTimeout(() => setDone(false), 1500);
    return () => window.clearTimeout(t);
  }, [done]);
  return (
    <Button
      size="sm"
      disabled={disabled || !value}
      title={`复制${what} ${value}`}
      aria-label={`复制${what} ${value}`}
      onClick={() => void copyText(value).then((ok) => setDone(ok))}
    >
      <Icon name={done ? 'check' : 'copy'} size={13} />
      {done ? '已复制' : label}
    </Button>
  );
}

export interface AliasCardProps {
  domain: MailRoutingDomain;
  alias: MailRoutingAlias;
  /** 用于「打开收件箱」反查已配置的 Cosyee 邮箱与跳转 */
  data: Pick<MailData, 'accounts' | 'navigate' | 'pickAcct'>;
  busy?: string | null;
  onUpdate: (patch: MailAliasPatch) => Promise<MailRoutingAlias>;
  onDelete: () => Promise<void>;
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function AliasCard({ domain, alias, data, busy, onUpdate, onDelete }: AliasCardProps) {
  const [editing, setEditing] = useState(false);
  const [tagDraft, setTagDraft] = useState(alias.tag);
  const [toDraft, setToDraft] = useState(alias.to[0] ?? '');
  const [editErr, setEditErr] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [confirmDel, setConfirmDel] = useState(false);
  const [delErr, setDelErr] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);

  const health = domainHealth(domain);
  const toText = alias.to.join(', ');
  const dotTone: StatusDotTone = !health.ok ? 'warn' : alias.enabled ? 'ok' : 'muted';
  const toLc = useMemo(() => new Set(alias.to.map((t) => t.trim().toLowerCase())), [alias.to]);
  const inboxAcct = useMemo(
    () => (data.accounts ?? []).find((a) => toLc.has(a.email.trim().toLowerCase())),
    [data.accounts, toLc],
  );
  const verified = useMemo(
    () => domain.destinations.filter((d) => d.verified).map((d) => d.email),
    [domain.destinations],
  );

  const openEdit = () => {
    setTagDraft(alias.tag);
    setToDraft(alias.to[0] ?? '');
    setEditErr(null);
    setEditing(true);
  };

  const saveEdit = async () => {
    const to = toDraft.trim().toLowerCase();
    if (!EMAIL_RE.test(to)) {
      setEditErr('请填写有效的转发邮箱');
      return;
    }
    const tag = tagDraft.trim();
    const patch: MailAliasPatch = {};
    if (tag !== alias.tag) patch.tag = tag;
    if (to !== (alias.to[0] ?? '').toLowerCase()) patch.to = to;
    if (!Object.keys(patch).length) {
      setEditing(false);
      return;
    }
    setSaving(true);
    setEditErr(null);
    try {
      await onUpdate(patch);
      setEditing(false);
    } catch (e) {
      setEditErr(errText(e));
    } finally {
      setSaving(false);
    }
  };

  const toggleEnabled = async () => {
    try {
      await onUpdate({ enabled: !alias.enabled });
    } catch (e) {
      setEditErr(errText(e));
    }
  };

  const doDelete = async () => {
    setDeleting(true);
    setDelErr(null);
    try {
      await onDelete();
      setConfirmDel(false);
    } catch (e) {
      setDelErr(errText(e));
    } finally {
      setDeleting(false);
    }
  };

  const disabled = !!busy || saving || deleting;

  return (
    <article className={`ui-card cz-alias-card cz-alias${alias.enabled ? '' : ' is-disabled'}`} aria-label={`别名 ${alias.address}`}>
      <div className="cz-alias__head cz-alias-card__main">
        <div className="cz-alias__title cz-alias-card__title">{alias.tag || alias.prefix}</div>
        <span className="cz-alias__state cz-alias-card__state">
          <StatusDot tone={dotTone} />
          {alias.enabled ? '启用' : '停用'}
          {!health.ok && <span className="cz-alias__warn cz-alias-card__warn">域名异常</span>}
        </span>
      </div>
      <div className="cz-alias__route cz-alias-card__sub">
        <span className="cz-alias__addr cz-alias-card__addr">{alias.address}</span>
        <span className="cz-alias__to cz-alias-card__to"><ForwardMark size={14} />转发至 {toText || '未设置'}</span>
      </div>
      {editErr && !editing && <div className="cz-mail-err" role="alert">{editErr}</div>}

      <div className="cz-alias__ops cz-alias-card__ops">
        <CopyAction value={alias.address} label="账号" what="别名地址" disabled={disabled} />
        <CopyAction value={toText} label="转发至" what="转发邮箱" disabled={disabled} />
        <Button
          size="sm"
          disabled={!inboxAcct || disabled}
          title={inboxAcct ? `打开 ${inboxAcct.label || inboxAcct.email} 的收件箱` : '接收邮箱尚未在 Cosyee 邮件中配置'}
          onClick={() => {
            if (!inboxAcct) return;
            data.navigate('inbox');
            data.pickAcct(inboxAcct.id);
          }}
        >
          <Icon name="inbox" size={13} />
          打开收件箱
        </Button>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <IconButton size="sm" disabled={disabled} aria-label="别名操作" title="更多操作">
              <Icon name="more" size={15} />
            </IconButton>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem onSelect={openEdit}>编辑标签 / 转发目标</DropdownMenuItem>
            <DropdownMenuItem onSelect={() => void toggleEnabled()}>{alias.enabled ? '停用' : '启用'}</DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem className="cz-routing-menu-danger" onSelect={() => { setDelErr(null); setConfirmDel(true); }}>
              删除
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>

      {editing && (
        <Dialog
          title="编辑别名"
          size="md"
          dismiss="form"
          busy={saving}
          onClose={() => setEditing(false)}
          footer={
            <>
              <Button variant="ghost" disabled={saving} onClick={() => setEditing(false)}>取消</Button>
              <Button variant="primary" loading={saving} disabled={disabled} onClick={() => void saveEdit()}>保存</Button>
            </>
          }
        >
          <div className="cz-routing-dlg">
            <div className="cz-routing-dlg__addr">{alias.address}</div>
            <label className="ui-field">
              <span className="ui-field__label">标签</span>
              <TextField
                autoComplete="off"
                placeholder="可选，例如「购物」"
                value={tagDraft}
                onChange={(e) => setTagDraft(e.target.value)}
                data-autofocus
              />
            </label>
            <label className="ui-field">
              <span className="ui-field__label">转发至</span>
              <TextField
                type="email"
                autoComplete="off"
                placeholder="接收邮箱"
                value={toDraft}
                invalid={!!editErr}
                onChange={(e) => { setToDraft(e.target.value); setEditErr(null); }}
              />
            </label>
            {alias.to.length > 1 && (
              <p className="cz-mail-accts__hint" role="note">
                当前有多个转发目标（{alias.to.join('、')}），修改并保存转发目标后只保留所填目标。
              </p>
            )}
            {verified.length > 0 && (
              <div className="ui-field">
                <span className="ui-field__label">从已验证地址选择</span>
                <Select
                  value={verified.includes(toDraft.trim().toLowerCase()) ? toDraft.trim().toLowerCase() : ''}
                  aria-label="从已验证地址选择"
                  placeholder="选择已验证的目的邮箱"
                  options={verified.map((em) => ({ value: em.toLowerCase(), label: em }))}
                  onValueChange={(v) => { setToDraft(v); setEditErr(null); }}
                />
              </div>
            )}
            {editErr && <div className="cz-mail-err" role="alert">{editErr}</div>}
          </div>
        </Dialog>
      )}

      {confirmDel && (
        <Dialog
          title="删除别名"
          size="sm"
          dismiss="outside"
          alert
          busy={deleting}
          onClose={() => setConfirmDel(false)}
          footer={
            <>
              <Button variant="ghost" disabled={deleting} onClick={() => setConfirmDel(false)}>取消</Button>
              <Button variant="danger" loading={deleting} onClick={() => void doDelete()}>删除</Button>
            </>
          }
        >
          <div className="cz-routing-dlg">
            <p className="cz-mail-accts__hint">
              确认删除 <strong>{alias.address}</strong>？删除后发往该地址的邮件将不再转发。
            </p>
            {delErr && <div className="cz-mail-err" role="alert">{delErr}</div>}
          </div>
        </Dialog>
      )}
    </article>
  );
}
