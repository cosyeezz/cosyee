// 输入框调试页：http://127.0.0.1:5173/?dev=composer，&model=<名字> 查看模型按钮的显示
import { useRef, useState } from 'react';
import type { ProxyReadiness } from '@cosyee/shared';
import { ProxyBanner } from '../ui/app/ProxyBanner';
import { proxyLockText } from '../ui/app/useProxyReadiness';
import type { Attachment, PendingPrompt, SessionConfig } from '@cosyee/shared';
import '../styles/tokens.css';
import { parseUserText } from '../core/composer';
import { addQuote, type QuoteReply } from '../core/quote';
import { Composer, type ComposerHandle } from '../ui/composer/Composer';
import { PromptBar, type InlinePrompt } from '../ui/prompt/PromptBar';
import {
  MOCK_SKILLS, MOCK_SLASH_COMMANDS, mockPick, mockPreviewInfo, mockPreviewRawUrl, mockUpload,
} from '../mock/composer';

interface Sent { text: string; attachments: Attachment[] }

const PLAN: InlinePrompt = {
  kind: 'plan', id: 'dev-plan', at: 0, planFilePath: 'C:/Users/me/.claude/plans/demo-plan.md',
  plan: ['# 委派子代理按读写拆分', '', '## Context', '', '派发子代理时新增三个按职责划分的内置类型，agent 参数必须显式填写。', '', '- 类型开关统一一份记住', '- 去掉 API 账号的子代理模型环境变量'].join(String.fromCharCode(10)),
};

export default function ComposerDev() {
  const [running, setRunning] = useState(false);
  const [mixed, setMixed] = useState(false);
  const [disabled, setDisabled] = useState(false);
  const [proxy, setProxy] = useState<'ready' | 'connecting' | 'failed'>('ready');
  const readiness: ProxyReadiness = proxy === 'failed' ? { state: 'failed', error: 'x 内核未运行', since: 0 } : { state: proxy, since: 0 };
  const [remote, setRemote] = useState(true);
  const [review, setReview] = useState(false);
  const [config, setConfig] = useState<SessionConfig>({
    model: new URLSearchParams(location.search).get('model') ?? 'sonnet', effort: 'medium',
  });
  const [sent, setSent] = useState<Sent | null>(null);
  const [log, setLog] = useState<string[]>([]);
  const [quotes, setQuotes] = useState<readonly QuoteReply[]>([]);
  const replyCount = useRef(0);
  const composerRef = useRef<ComposerHandle>(null);

  const parsed = sent ? parseUserText(sent.text) : null;
  const pre: React.CSSProperties = {
    margin: 0, padding: 12, background: 'var(--bg-elev)', border: '1px solid var(--border)', borderRadius: 10,
    fontFamily: 'var(--font-mono)', fontSize: 12, whiteSpace: 'pre-wrap', wordBreak: 'break-all',
  };

  return (
    <div style={{ position: 'relative', display: 'flex', flexDirection: 'column', height: '100vh', maxWidth: 820, margin: '0 auto', padding: 16, gap: 12 }}>
      <div style={{ display: 'flex', gap: 16, alignItems: 'center', fontSize: 13 }}>
        <button onClick={() => setRunning((v) => !v)}>running：{String(running)}</button>
        <label><input type="checkbox" checked={mixed} onChange={(e) => setMixed(e.target.checked)} /> supportsMixed</label>
        <label><input type="checkbox" checked={disabled} onChange={(e) => setDisabled(e.target.checked)} /> disabled</label>
        <select className="dev-proxy" value={proxy} onChange={(e) => setProxy(e.target.value as typeof proxy)}>
          <option value="ready">代理就绪</option>
          <option value="connecting">代理连接中</option>
          <option value="failed">代理失败</option>
        </select>
        <label><input type="checkbox" className="dev-review" checked={review} onChange={(e) => setReview(e.target.checked)} /> 计划待审批</label>
        <label title="远程连接：「+」可选从本设备上传；文件名含 fail 的上传会失败"><input type="checkbox" checked={remote} onChange={(e) => setRemote(e.target.checked)} /> 远程</label>
        <button
          onClick={() => {
            const n = ++replyCount.current;
            setQuotes((list) => addQuote(list, n === 1 ? '这是一段被选中的答复文字，\n可以有多行' : `第 ${n} 段被选中的文字`, `我的回复 ${n}`));
            composerRef.current?.appendText('');
          }}
        >
          模拟选中回复（可连点，累积多段）
        </button>
        <span style={{ color: 'var(--text-3)' }}>config：{JSON.stringify(config)}</span>
      </div>
      <div style={{ flex: 1, overflow: 'auto', display: 'flex', flexDirection: 'column', gap: 12 }}>
        <div>最近一次 onSend 的原始 text</div>
        <pre style={pre}>{sent ? sent.text : '（还没发送）'}</pre>
        <div>attachments</div>
        <pre style={pre}>{sent ? JSON.stringify(sent.attachments, null, 2) : ''}</pre>
        <div>parseUserText 解析回来</div>
        <pre style={pre}>{parsed ? JSON.stringify(parsed, null, 2) : ''}</pre>
        <div>事件日志</div>
        <pre style={pre}>{log.join('\n')}</pre>
      </div>
      {review && <PromptBar prompt={PLAN} onReply={(_id, r) => { setLog((l) => [...l.slice(-9), `prompt.reply ${JSON.stringify(r)}`]); setReview(false); }} onHandoff={async () => {}} />}
      <ProxyBanner readiness={readiness} onOpen={() => setLog((l) => [...l.slice(-9), '打开代理设置'])} />
      <Composer
        ref={composerRef}
        lock={proxyLockText(readiness)}
        queue={running ? [{ id: 'q1', text: '排队中的一条消息', mode: 'next', at: 0 }] : undefined}
        onQueueSendNow={(id) => setLog((l) => [...l.slice(-9), `queue.sendNow ${id}`])}
        onQueueCancel={(id) => setLog((l) => [...l.slice(-9), `queue.cancel ${id}`])}
        onCall={() => setLog((l) => [...l.slice(-9), 'onCall'])}
        planReview={review}
        placeholder={review ? '继续完善：说说计划哪里要改（Enter 发送）' : undefined}
        quotes={quotes}
        onRemoveQuote={(i) => setQuotes((list) => list.filter((_, k) => k !== i))}
        onEditQuoteReply={(i, reply) => setQuotes((list) => list.map((q, k) => (k === i ? { ...q, reply } : q)))}
        onClearQuotes={() => { setQuotes([]); replyCount.current = 0; }}
        onSend={(text, attachments) => { if (review) { setLog((l) => [...l.slice(-9), `revise ${text}`]); setReview(false); } else setSent({ text, attachments }); }}
        onInterrupt={() => { setLog((l) => [...l.slice(-9), 'onInterrupt']); setRunning(false); }}
        running={running}
        pick={mockPick}
        upload={mockUpload}
        remote={remote}
        supportsMixed={mixed}
        previewInfo={mockPreviewInfo}
        previewRawUrl={mockPreviewRawUrl}
        slashCommands={MOCK_SLASH_COMMANDS}
        skills={MOCK_SKILLS}
        config={config}
        onConfigChange={setConfig}
        disabled={disabled}
      />
    </div>
  );
}
