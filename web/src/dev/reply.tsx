// 回复标记调试页：http://127.0.0.1:5199/?dev=reply
// 只用于浏览器实测：ConversationView + Composer 接线，外加一条已发出的回复（view.replies 假数据）。
import { useCallback, useMemo, useRef, useState, type CSSProperties } from 'react';
import type { ReplyMap, ReplySource, SessionConfig, Turn } from '@cosyee/shared';
import '../styles/tokens.css';
import { addQuote, type QuoteReply } from '../core/quote';
import { Composer, type ComposerHandle } from '../ui/composer/Composer';
import { ConversationView } from '../ui/flow/ConversationView';
import type { SelectionSource } from '../ui/flow/SelectionToolbar';
import { scrollBehavior } from '../ui/flow/motion';
import {
  MOCK_SKILLS, MOCK_SLASH_COMMANDS, mockPick, mockPreviewInfo, mockPreviewRawUrl, mockUpload,
} from '../mock/composer';

const NOW = Date.now();
const SESSION = 'dev-reply';

const ANSWER_1 = [
  '## 回复标记',
  '',
  '被回复的原文只用下划线和极淡底色标记，不再放额外图标。草稿态是虚线下划线配 8% 底色，已发出态是实线下划线配 10% 底色。',
  '',
  '直接把鼠标移到被标记的文字上会加深高亮并切换手型光标，点击即可跳到对应的回复消息或聚焦草稿卡片；拖选文字仍正常弹出浮条。',
  '',
  '第三段前半句用来测试相邻引用。后半句紧挨着前半句，两段分别高亮且各自可点击跳转。',
  '',
  '- 草稿态：虚线下划线 + 8% 淡底色，点击聚焦对应引用卡片',
  '- 已发出：实线下划线 + 10% 淡底色，点击跳到回复消息并闪烁',
  '- 键盘 Tab 聚焦隐藏按钮时，下划线加粗到 2px 作为焦点指示',
  '',
  '```ts',
  "const marks = new Highlight(...ranges);",
  "CSS.highlights.set('cz-reply-draft', marks);",
  '```',
  '',
  '最后一段：刷新页面以后，引用卡片与下划线标记都应该还在，localStorage 里也能读到 source。',
  '',
  '收尾补充一段较长的说明，让容器出现滚动，这样跳转与高亮闪烁更容易观察。滚动以后标记会继续随正文工作，缩放窗口时也会重算。这里再多写几句话，确保在 1400 高度的视口里内容确实超过一屏，从而可以验证贴底与跳转。再补一句：拖选标记文字不会误触发点击跳转。',
].join('\n');

const SENT_EXACT = '直接把鼠标移到被标记的文字上会加深高亮并切换手型光标，';
const SENT_SOURCE: ReplySource = {
  msgId: 'r-u1',
  exact: SENT_EXACT,
  prefix: '实线下划线配 10% 底色。',
  suffix: '点击即可跳到对应的回复消息',
};

const TURNS: Turn[] = [
  {
    id: 'r-t1',
    userId: 'r-u1',
    userText: '解释一下回复标记的实现要点',
    attachments: [],
    status: 'done',
    statusText: '',
    steps: [],
    answer: ANSWER_1,
    subagents: [],
    startedAt: NOW - 60_000,
    endedAt: NOW - 50_000,
  },
  {
    id: 'r-t2',
    userId: 'r-u2',
    userText: `> ${SENT_EXACT}点击即可跳到对应的回复消息或聚焦草稿卡片；拖选文字仍正常弹出浮条。\n\n明白，直接点文字本身跳转，不放多余图标，版面干净多了。`,
    attachments: [],
    status: 'done',
    statusText: '',
    steps: [],
    answer: '好的，我记下了。下面这条就是回复消息，点击上面那段已发标记文字应该跳到这里并闪烁。',
    subagents: [],
    startedAt: NOW - 40_000,
    endedAt: NOW - 30_000,
  },
  {
    id: 'r-t3',
    userId: 'r-u3',
    userText: '再补一点关于窄屏的说明',
    attachments: [],
    status: 'done',
    statusText: '',
    steps: [],
    answer: [
      '窄屏时内容列左右只有 16px 内边距，右侧页边放不下 20px 的图标，所以退回到贴近列右缘的位置。',
      '',
      '这一段多写一些，让页面在 1280x1400 下也能滚动，方便观察跳转后是否把目标滚到视口中央。' +
        '重复的说明文字只用来撑高页面，不参与任何断言：图标应该始终跟随它对应的那段文字。',
      '',
      '第四段：滚动容器变长以后，滚到最底部时上面两条回复（草稿态和已发出态）就应该离开视口，' +
        '点击右侧页边的图标或者用户消息里的引用块，都应该把对应的位置重新滚回视口中。',
      '',
      '第五段：这一行同样只是占位，用来把内容高度稳定地推到一屏以上。再补充一些句子：' +
        '宽屏时页边有足够空白，图标放在回答容器右侧外 6px 的地方；窄屏时退回到贴近内容列右缘。' +
        '无论哪种情况，图标都只占 20px 见方，不应该盖住任何一行正文。',
      '',
      '第六段：滚动与窗口缩放都会触发重新定位，MutationObserver 和 ResizeObserver 会把重算合并到一帧里。' +
        '如果图标位置和它对应的文字错开，那多半是 Range 首行坐标读取的时机不对。',
      '',
      ...Array.from({ length: 20 }, (_, i) =>
        `补充段落 ${i + 1}：以下文字只是为了把会话内容推高到一屏以上，便于观察跳转与高亮闪烁。` +
        `图标应该始终跟随它对应的那段文字，滚动后位置要重新计算；这一段不参与任何功能断言，` +
        `出现与否不影响结论，只用来制造滚动空间。`),
    ].join('\n'),
    subagents: [],
    startedAt: NOW - 20_000,
    endedAt: NOW - 10_000,
  },
];

const REPLIES: ReplyMap = { 'r-u2': [SENT_SOURCE] };

const CONFIG: SessionConfig = { model: 'sonnet', effort: 'medium' };

export default function ReplyDev() {
  const [quotes, setQuotes] = useState<readonly QuoteReply[]>([]);
  const [lastSent, setLastSent] = useState<string | null>(null);
  const composerRef = useRef<ComposerHandle>(null);
  const wrapRef = useRef<HTMLDivElement>(null);

  const onReply = useCallback((q: string, reply: string, selSource?: SelectionSource) => {
    let source: ReplySource | undefined;
    if (selSource?.turnId) {
      const turn = TURNS.find((t) => t.id === selSource.turnId);
      source = {
        msgId: turn?.userId || selSource.turnId,
        exact: selSource.exact,
        ...(selSource.prefix ? { prefix: selSource.prefix } : {}),
        ...(selSource.suffix ? { suffix: selSource.suffix } : {}),
      };
    }
    setQuotes((list) => addQuote(list, q, reply, source));
    composerRef.current?.appendText('');
  }, []);

  const onJumpReply = useCallback((replyMsgId: string) => {
    const turn = TURNS.find((t) => t.userId === replyMsgId || t.id === replyMsgId);
    const col = wrapRef.current;
    if (!turn || !col) return;
    const el = col.querySelector<HTMLElement>(`.cz-flow__item[data-turn-id~="${turn.id}"]`);
    if (!el) return;
    el.scrollIntoView({ block: 'start', behavior: scrollBehavior() });
    el.classList.remove('is-flash');
    void el.offsetWidth;
    el.classList.add('is-flash');
    window.setTimeout(() => el.classList.remove('is-flash'), 1400);
  }, []);

  const outer: CSSProperties = { display: 'flex', flexDirection: 'column', height: '100vh' };
  const composerBar = useMemo(
    () => (
      <div style={{ maxWidth: 'var(--content-max)', width: '100%', margin: '0 auto', padding: 'var(--sp-3) var(--sp-4)', boxSizing: 'border-box', borderTop: '1px solid var(--border)' }}>
        <Composer
          ref={composerRef}
          sessionKey={SESSION}
          quotes={quotes}
          onRemoveQuote={(i) => setQuotes((list) => list.filter((_, k) => k !== i))}
          onEditQuoteReply={(i, reply) => setQuotes((list) => list.map((q, k) => (k === i ? { ...q, reply } : q)))}
          onClearQuotes={() => setQuotes([])}
          onRestoreQuotes={(restored) => setQuotes(restored)}
          onSend={(text) => { setLastSent(text); setQuotes([]); }}
          onInterrupt={() => {}}
          running={false}
          pick={mockPick}
          upload={mockUpload}
          supportsMixed={false}
          previewInfo={mockPreviewInfo}
          previewRawUrl={mockPreviewRawUrl}
          slashCommands={MOCK_SLASH_COMMANDS}
          skills={MOCK_SKILLS}
          config={CONFIG}
          onConfigChange={() => {}}
        />
        {lastSent && (
          <div style={{ marginTop: 8, color: 'var(--text-3)', fontSize: 12, whiteSpace: 'pre-wrap' }}>上次发送：{lastSent}</div>
        )}
      </div>
    ),
    [quotes, lastSent],
  );

  return (
    <div style={outer} ref={wrapRef}>
      <div style={{ flex: 1, minHeight: 0 }}>
        <ConversationView
          turns={TURNS}
          onReply={onReply}
          replies={REPLIES}
          draftQuotes={quotes}
          onFocusDraftQuote={(i) => composerRef.current?.focusQuote(i)}
          onJumpReply={onJumpReply}
          sessionKey={SESSION}
        />
      </div>
      {composerBar}
    </div>
  );
}
