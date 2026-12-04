// 事项抽屉：事项列表 ↔ 事项详情。Esc / 点遮罩关闭，窄屏（<600）占满宽。
// 详情由程序按事项 ID 读表字段化渲染（不进模型上下文）；过程明细默认收起。
import { useEffect, useState } from 'react';
import { Icon } from '../icons/Icon';
import { Badge, Button, GhostButton, IconButton, MeterBar, StatusDot } from '../kit';
import { ITEMS, STATE_LABEL, dotProps, itemCounts, type HubItem, type ItemState } from './demoData';

function ItemRow({ it, onOpen }: { it: HubItem; onOpen: (id: number) => void }) {
  return (
    <button type="button" className={`cz-hub-row is-${it.state}`} onClick={() => onOpen(it.id)}>
      <StatusDot {...dotProps(it.state)} className={it.state === 'attention' ? 'cz-hub-breath' : ''} />
      <span className="cz-hub-row__text">
        <span className="cz-hub-row__title">
          <span className="cz-hub-row__id">#{it.id}</span>
          {it.title}
        </span>
        <span className="cz-hub-row__meta">{it.machine} · {it.meta}</span>
      </span>
    </button>
  );
}

function ItemsList({ onOpen }: { onOpen: (id: number) => void }) {
  const c = itemCounts();
  const total = ITEMS.length;
  const groups: { label: string; states: ItemState[] }[] = [
    { label: '待处理', states: ['attention', 'failed'] },
    { label: '进行中', states: ['running'] },
    { label: '今天完成', states: ['done'] },
  ];
  return (
    <div className="cz-hub-items">
      <div className="cz-hub-items__hero">
        <div className="cz-hub-items__num">
          <b>{c.attention + c.failed}</b>
          <span>件等你</span>
        </div>
        <div className="cz-hub-items__sub">进行中 {c.running} · 今天完成 {c.done} · 4 台机器</div>
        <MeterBar
          className="cz-hub-items__meter"
          ariaLabel="事项占比"
          segments={[
            { key: 'a', pct: ((c.attention + c.failed) / total) * 100, color: 'var(--dot-attention)', title: '待处理' },
            { key: 'r', pct: (c.running / total) * 100, color: 'var(--dot-running)', title: '进行中' },
            { key: 'd', pct: (c.done / total) * 100, color: 'var(--text-3)', title: '完成' },
          ]}
        />
      </div>
      {groups.map((g) => {
        const list = ITEMS.filter((i) => g.states.includes(i.state));
        return (
          <section key={g.label} className="cz-hub-group">
            <div className="cz-hub-group__label">
              {g.label}
              <span>{list.length}</span>
            </div>
            {list.map((it) => (
              <ItemRow key={it.id} it={it} onOpen={onOpen} />
            ))}
          </section>
        );
      })}
    </div>
  );
}

function ItemDetail({ id, onBack }: { id: number; onBack: () => void }) {
  const it = ITEMS.find((i) => i.id === id) ?? ITEMS[0];
  const [more, setMore] = useState(false);
  return (
    <div className="cz-hub-detail">
      <div className="cz-hub-detail__head">
        <IconButton aria-label="返回事项列表" size="sm" onClick={onBack}>
          <Icon name="chevron-left" size={15} />
        </IconButton>
        <div className="cz-hub-detail__titles">
          <span className="cz-hub-detail__id">#{it.id}{it.parent ? ` · 属于「${it.parent}」` : ''}</span>
          <span className="cz-hub-detail__title">{it.title}</span>
        </div>
      </div>
      <div className="cz-hub-detail__chips">
        <Badge><StatusDot {...dotProps(it.state)} />{STATE_LABEL[it.state]}</Badge>
        <Badge><Icon name="collab-pc" size={12} />{it.machine}</Badge>
        <Badge>implement · Opus 5.5</Badge>
        <Badge>用时 18 分钟</Badge>
      </div>

      <dl className="cz-hub-report">
        <dt>结论</dt>
        <dd>按 requestId 去重，重复请求返回首次结果；单测已补。</dd>
        <dt className="is-accent">需要你决定</dt>
        <dd>旧版客户端会重复传同一个 requestId 但金额不同，要兼容吗？</dd>
        <dt className="is-warn">和要求不一致</dt>
        <dd>对账脚本没改：没有生产库只读权限。</dd>
        <dt>验证</dt>
        <dd className="cz-hub-mono">npm test -- refund　42/42 通过</dd>
        <dt>注入的历史</dt>
        <dd>「支付重构」#4 的 3 条结论 · 来自本机会话 a91f…</dd>
      </dl>

      <button type="button" className="cz-hub-more" onClick={() => setMore((v) => !v)} aria-expanded={more}>
        <Icon name={more ? 'chevron-down' : 'chevron-right'} size={13} />
        过程与改动明细
        <span>6 个文件 · 31 次工具调用</span>
      </button>
      {more && (
        <ul className="cz-hub-files">
          <li>server/src/pay/refund.ts <span>+48 −12</span></li>
          <li>server/src/pay/idempotency.ts <span>+71</span></li>
          <li>server/src/pay/refund.test.ts <span>+96</span></li>
        </ul>
      )}

      <div className="cz-hub-detail__foot">
        <GhostButton><Icon name="open" size={13} /> 在工作台打开会话</GhostButton>
        <span className="cz-hub-grow" />
        <Button size="sm">回复这件事</Button>
      </div>
    </div>
  );
}

export interface ItemsDrawerProps {
  /** 'list' 显示列表，数字显示该事项详情 */
  view: 'list' | number;
  onView: (v: 'list' | number) => void;
  onClose: () => void;
}

export function ItemsDrawer({ view, onView, onClose }: ItemsDrawerProps) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { e.stopPropagation(); onClose(); }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [onClose]);
  return (
    <>
      <div className="cz-hub-scrim" onClick={onClose} aria-hidden="true" />
      <aside className="cz-hub-drawer" role="dialog" aria-label="事项">
        {typeof view === 'number' ? (
          <ItemDetail id={view} onBack={() => onView('list')} />
        ) : (
          <ItemsList onOpen={(id) => onView(id)} />
        )}
      </aside>
    </>
  );
}
