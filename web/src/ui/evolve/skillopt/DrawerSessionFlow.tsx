// 抽屉里的只读历史会话回放（阶段对话本身在主会话里打开，见 MainApp 的阶段会话视图）。
import { useSessionStream } from '../../../app/useSessionStream';
import { ConversationView } from '../../flow/ConversationView';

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
