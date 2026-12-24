// 多会话任务详情：进度（块）/ 架构（模块图 + 修订）/ 成员（谁在做什么 + 消息）。执行过程默认收起。
import { useEffect, useState } from 'react';
import { Icon } from '../icons/Icon';
import { Badge, Button, GhostButton, IconButton, SegmentedControl, StatusDot } from '../kit';
import { BlockList } from './BlockList';
import { ModuleMap } from './ModuleMap';
import { StageRail } from './StageRail';
import { MEMBER_LABEL, ROLE_LABEL, STATE_LABEL, dotProps, type HubItem, type MemberStatus, type TaskDetail, type TaskTab } from './types';

const MEMBER_DOT: Record<MemberStatus, 'ok' | 'muted' | 'danger'> = { working: 'ok', waiting: 'muted', stuck: 'danger', ended: 'muted' };

function Arch({ task }: { task: TaskDetail }) {
  return (
    <>
      <ModuleMap modules={task.modules} edges={task.edges} />
      {task.revisions.length > 0 && (
        <section>
          <div className="cz-hub-group__label">架构修订<span>只追加，不改旧记录</span></div>
          <ol className="cz-hub-revs">
            {[...task.revisions].reverse().map((r) => (
              <li key={r.version}>
                <span className="cz-hub-revs__v">第 {r.version} 版</span>
                <div>
                  <p className="cz-hub-revs__what">{r.what}{r.meaningChanged && <Badge variant="warn">含义有变</Badge>}</p>
                  <p>原因：{r.why}</p>
                  <p>影响：{r.affects.join('、')}。详见{r.see}</p>
                </div>
              </li>
            ))}
          </ol>
        </section>
      )}
    </>
  );
}

function Members({ task }: { task: TaskDetail }) {
  const name = (id: string) => task.members.find((m) => m.id === id)?.name ?? id;
  return (
    <>
      <ul className="cz-hub-members">
        {task.members.map((m) => (
          <li key={m.id} className={`is-${m.status}`}>
            <StatusDot tone={MEMBER_DOT[m.status]} />
            <div className="cz-hub-members__text">
              <span className="cz-hub-members__name"><b>{m.name}</b><span>{ROLE_LABEL[m.role]} · {m.tier} 档</span></span>
              <span className="cz-hub-members__doing">{m.doing}</span>
            </div>
            <span className="cz-hub-members__status">{MEMBER_LABEL[m.status]}</span>
          </li>
        ))}
      </ul>
      {task.messages.length > 0 && (
        <section>
          <div className="cz-hub-group__label">他们之间的消息<span>{task.messages.length}</span></div>
          <ul className="cz-hub-talk">
            {task.messages.map((m) => (
              <li key={m.id}>
                <span className="cz-hub-talk__who">{name(m.from)} → {name(m.to)}<span>{m.at}</span></span>
                <p>{m.text}</p>
              </li>
            ))}
          </ul>
        </section>
      )}
    </>
  );
}

export interface TaskDetailPanelProps {
  item: HubItem & { task: TaskDetail };
  /** 从外部指定页签；seq 变化时生效 */
  tabRequest?: { tab?: TaskTab; seq: number };
  onBack: () => void;
  onReply?: () => void;
  onOpenSession?: (itemId: number) => void;
}

export function TaskDetailPanel({ item, tabRequest, onBack, onReply, onOpenSession }: TaskDetailPanelProps) {
  const [tab, setTab] = useState<TaskTab>(tabRequest?.tab ?? 'progress');
  useEffect(() => {
    if (tabRequest?.tab) setTab(tabRequest.tab);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tabRequest?.seq]);
  const [log, setLog] = useState(false);
  const { task } = item;
  const merged = task.blocks.filter((b) => b.state === 'merged').length;
  return (
    <div className="cz-hub-detail">
      <div className="cz-hub-detail__head">
        <IconButton aria-label="返回任务列表" size="sm" onClick={onBack}><Icon name="chevron-left" size={15} /></IconButton>
        <div className="cz-hub-detail__titles">
          <span className="cz-hub-detail__id">#{item.id}{item.project ? ` · ${item.project}` : ''}</span>
          <span className="cz-hub-detail__title">{item.title}</span>
          <span className="cz-hub-detail__state">
            <StatusDot {...dotProps(item.state)} className={item.state === 'attention' ? 'cz-hub-breath' : ''} />
            {STATE_LABEL[item.state]} · {item.meta}
          </span>
        </div>
      </div>
      <StageRail stage={task.stage} skipped={task.skipped} finished={item.state === 'done'} />
      <SegmentedControl<TaskTab>
        size="sm"
        aria-label="任务详情"
        value={tab}
        onChange={setTab}
        items={[
          { value: 'progress', label: task.blocks.length ? `进度 ${merged}/${task.blocks.length}` : '进度' },
          { value: 'arch', label: '架构' },
          { value: 'members', label: `成员 ${task.members.filter((m) => m.status !== 'ended').length}` },
        ]}
      />
      <div className="cz-hub-detail__body">
        {tab === 'progress' && <BlockList blocks={task.blocks} members={task.members} />}
        {tab === 'arch' && <Arch task={task} />}
        {tab === 'members' && <Members task={task} />}
      </div>
      {task.log.length > 0 && (
        <div>
          <button type="button" className="cz-hub-more" onClick={() => setLog((v) => !v)} aria-expanded={log}>
            <Icon name={log ? 'chevron-down' : 'chevron-right'} size={13} />
            执行过程<span>{task.log.length} 条</span>
          </button>
          {log && <ol className="cz-hub-log">{task.log.map((l, i) => <li key={i}><time>{l.at}</time>{l.text}</li>)}</ol>}
        </div>
      )}
      <div className="cz-hub-detail__foot">
        <GhostButton disabled={!onOpenSession} onClick={() => onOpenSession?.(item.id)}><Icon name="open-external" size={13} /> 在工作台打开</GhostButton>
        <span className="cz-hub-grow" />
        <Button size="sm" disabled={!onReply} onClick={onReply}>回复这个任务</Button>
      </div>
    </div>
  );
}
