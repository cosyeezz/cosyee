// 会话往来列表（供 SessionDock 使用）：本会话经 session_send 与其他会话的收发，每个对方会话一行；
// 点行在下方展开成对话流：左边是对方发来的，右边是本会话发出的，按先后排列，时间间隔较大处插入时间分隔。
import { memo, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useLocalMachine } from '../../core/localMachine';
import { resolveSessionTitle } from '../../core/sessionRefs';
import { Icon } from '../icons/Icon';
import { useFlowMeta } from './flowContext';
import { formatClock, formatStamp } from './format';
import { Markdown } from './Markdown';
import { SessionRef, useSessionTitleLookup } from './SessionRef';
import type { TalkMsg, TalkThread } from './sessionTalk';
import './sessionTalk.css';

/** 相邻两条消息间隔超过这个时长才插时间分隔 */
const GAP_MS = 10 * 60_000;
/** 超过这些字数或行数的消息默认折叠 */
const LONG_CHARS = 600;
const LONG_LINES = 12;

const MODE_LABEL: Record<NonNullable<TalkMsg['mode']>, string> = { steer: '插话', queue: '排队' };

function isLong(text: string): boolean {
  if (text.length > LONG_CHARS) return true;
  let n = 0;
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10 && ++n >= LONG_LINES) return true;
  return false;
}

function Bubble({ msg, peerName }: { msg: TalkMsg; peerName: string }) {
  const long = useMemo(() => isLong(msg.text), [msg.text]);
  const [open, setOpen] = useState(false);
  const out = msg.dir === 'out';
  const failed = out && msg.status === 'failed';
  const sending = out && msg.status === 'sending';
  const meta: string[] = [];
  if (msg.at) meta.push(formatClock(msg.at));
  if (out && msg.mode) meta.push(MODE_LABEL[msg.mode]);
  const tip = `${out ? '本会话发给' : '来自'}「${peerName}」${msg.at ? ` · ${formatStamp(msg.at)}` : ''}${msg.msgId ? `\n消息 id：${msg.msgId}` : ''}`;
  return (
    <li className={`cz-talk__msg cz-talk__msg--${msg.dir}${failed ? ' is-failed' : ''}`}>
      {!out && (
        <span className="cz-talk__avatar" aria-hidden>
          <Icon name="message" size={12} />
        </span>
      )}
      <div className="cz-talk__col">
        <div className={`cz-talk__say${long && !open ? ' is-clamped' : ''}`} title={tip}>
          {msg.text.trim() ? <Markdown text={msg.text} className="cz-talk__md" /> : <span className="cz-talk__empty">（空消息）</span>}
          {long && (
            <button type="button" className="cz-talk__more" aria-expanded={open} onClick={() => setOpen(!open)}>
              {open ? '收起' : '展开全文'}
            </button>
          )}
        </div>
        <div className="cz-talk__meta">
          {meta.length > 0 && <span>{meta.join(' · ')}</span>}
          {sending && <span className="cz-st-tool">发送中…</span>}
          {failed && (
            <span className="cz-talk__fail" title={msg.error}>
              <Icon name="error" size={12} />
              发送失败{msg.error ? `：${msg.error}` : ''}
            </span>
          )}
        </div>
      </div>
    </li>
  );
}

/** 展开后的对话流：打开时滚到最新一条 */
function TalkFlow({ thread, peerName, local, onJump, onClose }: {
  thread: TalkThread;
  peerName: string;
  local: boolean;
  onJump?: () => void;
  onClose: () => void;
}) {
  const scrollRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [thread.msgs.length]);
  const items: ({ kind: 'time'; key: string; at: number } | { kind: 'msg'; msg: TalkMsg })[] = [];
  let prevAt = 0;
  for (const m of thread.msgs) {
    if (m.at && (prevAt === 0 || m.at - prevAt > GAP_MS)) items.push({ kind: 'time', key: `t:${m.key}`, at: m.at });
    if (m.at) prevAt = m.at;
    items.push({ kind: 'msg', msg: m });
  }
  return (
    <div className="cz-flow__pdetail cz-talk__flow" role="region" aria-label={`与「${peerName}」的会话往来`}>
      <div className="cz-talk__bar">
        <SessionRef id={thread.peer} title={peerName} />
        <span className="cz-talk__where">{local ? '本机' : thread.machine}</span>
        <span className="cz-talk__legend">
          <span className="cz-talk__key cz-talk__key--in">对方</span>
          <span className="cz-talk__key cz-talk__key--out">本会话</span>
        </span>
        {onJump && (
          <button type="button" className="cz-flow__icon-btn cz-talk__jump" title="打开这个会话" aria-label="打开这个会话" onClick={onJump}>
            <Icon name="open" size={14} />
          </button>
        )}
      </div>
      <div className="cz-flow__pdetail-scroll cz-talk__scroll" ref={scrollRef}>
        <ul className="cz-talk__list">
          {items.map((it) =>
            it.kind === 'time' ? (
              <li key={it.key} className="cz-talk__time" aria-hidden>
                {formatStamp(it.at)}
              </li>
            ) : (
              <Bubble key={it.msg.key} msg={it.msg} peerName={peerName} />
            ),
          )}
        </ul>
      </div>
      <button type="button" className="cz-flow__pdetail-close" onClick={onClose}>
        收起
      </button>
    </div>
  );
}

const ThreadRow = memo(function ThreadRow({ thread, localMachine }: { thread: TalkThread; localMachine: string | null }) {
  const { findSession, onJumpSession } = useFlowMeta();
  const lookup = useSessionTitleLookup();
  const [open, setOpen] = useState(false);
  const known = findSession?.(thread.peer);
  const peerName = resolveSessionTitle(thread.peer, lookup) ?? thread.title ?? `会话 ${thread.peer.slice(0, 8)}`;
  const local = !thread.machine || (!!localMachine && thread.machine.toLowerCase() === localMachine.toLowerCase()) || !!known;
  const where = local ? '本机' : thread.machine!;
  const last = thread.msgs[thread.msgs.length - 1];
  const tip = `与「${peerName}」（${where}）往来：发出 ${thread.sent} 条，收到 ${thread.received} 条${thread.failed ? `，失败 ${thread.failed} 条` : ''}（点击${open ? '收起' : '展开对话'}）`;
  return (
    <li className="cz-flow__pitem cz-talk__item">
      <button
        type="button"
        className={`cz-flow__agent-row cz-flow__pitem-row cz-talk__row${open ? ' is-open' : ''}`}
        aria-expanded={open}
        title={tip}
        onClick={() => setOpen(!open)}
      >
        <Icon name={local ? 'message' : 'collab-pc'} size={14} />
        <span className="cz-flow__agent-title">
          <span className={thread.sending ? 'cz-st-tool' : undefined}>{peerName}</span>
        </span>
        <span className="cz-flow__ptag cz-talk__where-tag">{where}</span>
        <span className="cz-talk__counts">
          <span className="cz-talk__count" aria-label={`发出 ${thread.sent} 条`}>
            <Icon name="arrow-up" size={11} />
            {thread.sent}
          </span>
          <span className="cz-talk__count" aria-label={`收到 ${thread.received} 条`}>
            <Icon name="arrow-down" size={11} />
            {thread.received}
          </span>
        </span>
        {thread.failed > 0 && <span className="cz-flow__ptag cz-talk__failed">{thread.failed} 条失败</span>}
        {last?.at && <span className="cz-talk__last">{formatStamp(last.at)}</span>}
        <Icon name="chevron-down" size={14} className="cz-talk__chev" />
      </button>
      {open && (
        <TalkFlow
          thread={thread}
          peerName={peerName}
          local={local}
          onJump={known && onJumpSession ? () => onJumpSession(thread.peer) : undefined}
          onClose={() => setOpen(false)}
        />
      )}
    </li>
  );
});

export const TalkList = memo(function TalkList({ threads }: { threads: readonly TalkThread[] }) {
  const localMachine = useLocalMachine(threads.length > 0);
  return (
    <ul className="cz-flow__agents-list">
      {threads.map((t) => (
        <ThreadRow key={t.peer} thread={t} localMachine={localMachine} />
      ))}
    </ul>
  );
});
