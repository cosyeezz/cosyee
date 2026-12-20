import { copyText } from '../../core/browser';
import { formatTotpCode } from '../../core/twofa/totp';
import { buildGroupMap, formatGroupPath, normalizeTagColor } from '../../core/twofa/tree';
import type { TwoFaTag } from '../../core/twofa/types';
import { ServiceIcon } from '../icons/ServiceIcon';
import { Icon } from '../icons/Icon';
import { Button } from '../kit';
import { CountdownRing } from './CountdownRing';
import { EntryForm } from './TwoFactorForms';
import { TwoFactorImportView } from './TwoFactorImport';
import type { TwoFactorState } from './useTwoFactorTab';

export function TwoFactorDetail({ state }: { state: TwoFactorState }) {
  const {
    flashToast, store, mailByOtpId, hasPassword, onCopyPassword, data, tagMap, handleCopyEntry,
    handleImportDone, handleTogglePin, handleCreateOrEditSubmit, fixedNowMs, mode, setMode,
    enterFormMode, leaveFormMode, currentGroupId, selectedId, pwdHas, copiedId, setDeleteEntryTarget, codes,
  } = state;
  if (mode.kind !== 'list') return (
    <>
      {mode.kind === 'import' ? (
        <div className="cz-2fa-page" key={`import:${mode.method}`}>
          <TwoFactorImportView
            method={mode.method}
            groups={store.data.groups}
            defaultGroupId={currentGroupId}
            previewImport={store.previewImport}
            importText={store.importText}
            onBack={leaveFormMode}
            onDone={handleImportDone}
            onSwitchMethod={(m) => setMode({ kind: 'import', method: m })}
          />
        </div>
      ) : (
        <div className="cz-2fa-page" key={mode.kind}>
          <EntryForm
            mode={mode.kind}
            initial={mode.kind === 'edit' ? mode.entry : undefined}
            defaultGroupId={currentGroupId}
            groups={store.data.groups}
            tags={store.data.tags}
            onCreateTag={(name, color) => store.createTag({ name, color })}
            onSubmit={handleCreateOrEditSubmit}
            onCancel={leaveFormMode}
          />
        </div>
      )}
    </>
  );
  const entry = data.entries.find(e => e.id === selectedId);
  if (!entry) return <div className="vh-dempty"><Icon name="twofa" size={26} /><p>点击列表中的动态码复制，点击行尾箭头查看详情</p></div>;
  const groupPath = formatGroupPath(entry.groupId, buildGroupMap(data.groups));
  const entryTags = entry.tags.map((id) => tagMap.get(id)).filter((t): t is TwoFaTag => !!t);
  const linkedMails = mailByOtpId.get(entry.id) ?? [];
  const copyAccount = () =>
    void copyText(entry.account).then((ok) => flashToast(ok ? '已复制账号' : '复制失败，请手动复制'));
  const pwd = pwdHas[entry.id];
  return (
    <div className="vh-dscroll">
      <header className="vh-dhead cz-2fa-detail-head">
        <ServiceIcon tile issuer={entry.issuer} fallback="twofa" size={32} />
        <div className="vh-dhead__text">
          <h2>{entry.issuer || entry.account}</h2>
          <p>{entry.algorithm} · {entry.digits} 位 · 每 {entry.period} 秒刷新</p>
        </div>
      </header>
      <button type="button" className="vh-otphero__main" onClick={() => void handleCopyEntry(entry)} aria-label="复制动态码">
        <span className="vh-otphero__code">{formatTotpCode(codes[entry.id] ?? '------')}</span>
        <span className="vh-otphero__ring"><CountdownRing period={entry.period} fixedNowMs={fixedNowMs} size={38} /></span>
        <span className="vh-otphero__hint">{copiedId === entry.id ? '已复制' : '点击复制'}</span>
      </button>
      <div className="cz-2fa-detail">
        {(entry.account || (hasPassword && pwd)) && (
          <div className="cz-2fa-detail__fields">
            {entry.account && (
              <button type="button" className="cz-2fa-detail__copy" onClick={copyAccount} title="复制账号">
                <span className="cz-2fa-detail__label">账号</span>
                <span className="cz-2fa-detail__value">{entry.account}</span>
                <Icon name="copy" size={12} />
              </button>
            )}
            {hasPassword && pwd && onCopyPassword && (
              <button
                type="button"
                className="cz-2fa-detail__copy"
                onClick={() => onCopyPassword(entry.id)}
                title="复制密码，30 秒后清空剪贴板"
              >
                <span className="cz-2fa-detail__label">密码</span>
                <span className="cz-2fa-detail__value is-secret" aria-hidden>
                  ••••••
                </span>
                <Icon name="key" size={12} />
              </button>
            )}
          </div>
        )}
        {(entryTags.length > 0 || linkedMails.length > 0 || groupPath) && (
          <div className="cz-2fa-detail__meta">
            {groupPath && <span>{groupPath}</span>}
            {entryTags.map((t) => (
              <span key={t.id} className="cz-2fa-detail__tag">
                <span className={`cz-2fa-tdot is-c-${normalizeTagColor(t.color)}`} />
                {t.name}
              </span>
            ))}
            {linkedMails.map((m) => (
              <span key={m.email} className="cz-2fa-detail__tag">
                <Icon name="mail" size={11} />
                {m.label || m.email}
              </span>
            ))}
          </div>
        )}
        <div className="cz-2fa-detail__actions">
          <Button variant="ghost" size="sm" onClick={() => enterFormMode({ kind: 'edit', entry }, false)}>
            <Icon name="pencil" size={13} />
            编辑
          </Button>
          <Button variant="ghost" size="sm" onClick={() => void handleTogglePin(entry)}>
            <Icon name={entry.pinned ? 'bookmark-on' : 'bookmark'} size={13} />
            {entry.pinned ? '取消置顶' : '置顶'}
          </Button>
          <span className="cz-2fa-detail__spacer" />
          <Button variant="ghost" size="sm" className="cz-2fa-detail__danger" onClick={() => setDeleteEntryTarget(entry)}>
            <Icon name="trash" size={13} />
            删除
          </Button>
        </div>
      </div>
    </div>
  );
}
