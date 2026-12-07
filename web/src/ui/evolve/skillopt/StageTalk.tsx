// 阶段内嵌对话（及抽屉里的只读历史对话回放）：
// 通过独立 useSessionStream(sessionId, sessionCwd, false) 订阅隐藏阶段会话，用 ConversationView 渲染。
import { useEffect, useRef, useState } from 'react';
import { useSessionStream } from '../../../app/useSessionStream';
import { ConversationView } from '../../flow/ConversationView';
import { Icon } from '../../icons/Icon';
import { fmtTok } from './types';

export interface StageTalkProps {
  sessionId: string | null;
  sessionCwd: string | null;
  stageRunning: boolean;
  /** 无法连接会话时的兜底命令展示（如 dev mock） */
  commandHint: string;
  onSend?: (sessionId: string, cwd: string, text: string) => void;
  onInterrupt?: (sessionId: string) => void;
  /** 阶段会话从 running 切到 idle/exited 时回调，用于立即刷新 skill-opt */
  onStreamFinished?: () => void;
}

export function StageTalk({
  sessionId,
  sessionCwd,
  stageRunning,
  commandHint,
  onSend,
  onInterrupt,
  onStreamFinished,
}: StageTalkProps) {
  const { view } = useSessionStream(sessionId, sessionCwd, false);
  const [text, setText] = useState('');
  const prevStatus = useRef<string | null>(null);

  useEffect(() => {
    const cur = view?.status ?? null;
    if (prevStatus.current === 'running' && (cur === 'idle' || cur === 'exited')) {
      onStreamFinished?.();
    }
    prevStatus.current = cur;
  }, [view?.status, onStreamFinished]);

  const turns = view?.conv.turns ?? [];
  const running = stageRunning || view?.status === 'running';
  const usageTok = view?.context?.usedTokens ?? null;
  const canSend = !!sessionId && !!sessionCwd && !!onSend && text.trim().length > 0;

  const submit = () => {
    const trimmed = text.trim();
    if (!trimmed || !sessionId || !sessionCwd || !onSend) return;
    onSend(sessionId, sessionCwd, trimmed);
    setText('');
  };

  return (
    <section className="so-talk" aria-label="阶段对话">
      <div className="so-talk__head">
        <span className="so-talk__title">阶段对话</span>
        <span className="so-talk__meta">
          {running ? (
            <>
              <i className="so-live" />
              进行中{usageTok ? ` · ${fmtTok(usageTok)} tok` : ''}
            </>
          ) : (
            <>
              {sessionId ? '已结束' : '未开始'}
              {usageTok ? ` · ${fmtTok(usageTok)} tok` : ''}
            </>
          )}
        </span>
      </div>
      <div className="so-talk__flow">
        {sessionId && sessionCwd ? (
          turns.length > 0 ? (
            <ConversationView
              turns={turns}
              meta={view?.conv.meta}
              sessionKey={sessionId}
              stop={view?.stop}
            />
          ) : (
            <div className="so-talk__placeholder">
              <div className="so-msg is-user"><code>{commandHint}</code></div>
              <div className="so-msg">{view?.loading ? '正在加载阶段对话…' : running ? '阶段会话正在启动…' : '暂无对话记录'}</div>
            </div>
          )
        ) : (
          <div className="so-talk__placeholder">
            <div className="so-msg is-user"><code>{commandHint}</code></div>
            <div className="so-msg">点击左侧「开始」后，会在此实时展示阶段会话的执行过程，并可直接追问补充要求。</div>
          </div>
        )}
      </div>
      <form
        className="so-talk__input"
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        <input
          type="text"
          value={text}
          onChange={(e) => setText(e.target.value)}
          disabled={!sessionId || !sessionCwd || !onSend}
          placeholder={running ? '补充要求，回车发给这次优化…' : '继续追问这次结果…'}
          aria-label="发消息"
        />
        {running && sessionId && onInterrupt ? (
          <button
            type="button"
            className="so-talk__send is-stop"
            aria-label="停止"
            title="停止当前阶段会话"
            onClick={() => onInterrupt(sessionId)}
          >
            <Icon name="stop" size={12} />
          </button>
        ) : (
          <button type="submit" className="so-talk__send" aria-label="发送" disabled={!canSend}>
            <Icon name="send" size={12} />
          </button>
        )}
      </form>
    </section>
  );
}

/** 抽屉里的只读历史会话回放 */
export function DrawerSessionFlow({ sessionId, sessionCwd }: { sessionId: string; sessionCwd?: string }) {
  const { view } = useSessionStream(sessionId, sessionCwd ?? '.', false);
  const turns = view?.conv.turns ?? [];
  return (
    <div className="so-drawer__flow">
      {turns.length > 0 ? (
        <ConversationView
          turns={turns}
          meta={view?.conv.meta}
          sessionKey={sessionId}
        />
      ) : (
        <div className="so-talk__placeholder">
          <div className="so-msg">{view?.loading ? '正在加载历史对话…' : '暂无历史对话记录'}</div>
        </div>
      )}
    </div>
  );
}
