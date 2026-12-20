import type { MailCategoryFilter } from '@cosyee/shared';
import { ServiceIcon } from '../icons/ServiceIcon';
import { mailboxHost } from '../icons/serviceNames';
import { Icon, type IconName } from '../icons/Icon';
import { IconButton } from '../kit';
import type { MailData } from './useMailData';

export const CATEGORIES: { id: MailCategoryFilter; name: string; icon: IconName; cleanable?: boolean }[] = [
  { id: 'all', name: '全部', icon: 'inbox' },
  { id: 'important', name: '重要', icon: 'star' },
  { id: 'code', name: '验证码', icon: 'key', cleanable: true },
  { id: 'bill', name: '账单', icon: 'file' },
  { id: 'subscription', name: '订阅', icon: 'bookmark', cleanable: true },
  { id: 'filtered', name: '已过滤', icon: 'eye-off', cleanable: true },
];

export function MailRail({ data }: { data: MailData }) {
  const { view, navigate, list, totalUnread, category, pickCategory, acctFilter, pickAcct, accountRows, setBatchDialog } = data;
  const item = (on: boolean) => 'vh-rail__item' + (on ? ' is-on' : '');
  return (
    <nav className="vh-rail" aria-label="邮箱">
      <div className="vh-rail__scroll">
        <div className="vh-rail__group">
          <button className={item(view === 'inbox')} onClick={() => navigate('inbox')}>
            <Icon name="inbox" size={14} /><span className="vh-ellip">收件箱</span><em className="is-strong">{totalUnread}</em>
          </button>
          <button className={item(view === 'digests')} onClick={() => navigate('digests')}>
            <Icon name="wand" size={14} /><span className="vh-ellip">整理</span>
          </button>
          <button className={item(view === 'archived')} onClick={() => navigate('archived')}>
            <Icon name="download" size={14} /><span className="vh-ellip">归档</span><em>{list.archivedCount}</em>
          </button>
        </div>
        <div className="vh-rail__group" role="group" aria-label="分类">
          <h3 className="vh-rail__cap">分类</h3>
          {CATEGORIES.map(c => (
            <div key={c.id} className="cz-mail-nav-row">
              <button className={item(category === c.id)} aria-pressed={category === c.id}
                onClick={() => { navigate('inbox'); pickCategory(c.id); }}>
                <Icon name={c.icon} size={15} />
                <span className="vh-ellip">{c.name}</span><em>{list.counts[c.id] ?? 0}</em>
              </button>
              {c.cleanable && (
                <IconButton
                  size="sm"
                  className="cz-mail-nav__clean"
                  title={`一键清理「${c.name}」…`}
                  aria-label={`一键清理「${c.name}」`}
                  onClick={() =>
                    setBatchDialog({
                      kind: 'category-clean',
                      category: c.id,
                      categoryName: c.name,
                      accountId: acctFilter || undefined,
                    })
                  }
                >
                  <Icon name="trash" size={12} />
                </IconButton>
              )}
            </div>
          ))}
        </div>
        <div className="vh-rail__group">
          <h3 className="vh-rail__cap">邮箱</h3>
          <button className={item(!acctFilter)} onClick={() => { navigate('inbox'); pickAcct(''); }}>
            <Icon name="mail" size={14} /><span className="vh-ellip">所有邮箱</span>
          </button>
          {accountRows.map(a => (
            <button key={a.id} className={item(acctFilter === a.id)} title={a.name}
              onClick={() => { navigate('inbox'); pickAcct(a.id); }}>
              <ServiceIcon host={mailboxHost(data.acctById.get(a.id)?.email)} fallback="mail" size={16} />
              <span className="vh-ellip">{a.name}</span>
              {a.warn && <span className="ui-status-dot ui-status-dot--warn" aria-label={data.acctById.get(a.id)?.needsReauth ? '需要重新登录' : '连接异常'} />}
              <em>{a.unread}</em>
            </button>
          ))}
        </div>
      </div>
      <div className="vh-rail__foot">
        <button className={item(view === 'accounts')} onClick={() => navigate('accounts')}>
          <Icon name="mail" size={14} /><span className="vh-ellip">管理邮箱</span>
        </button>
      </div>
    </nav>
  );
}
