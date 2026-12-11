// 发送前压缩选择卡调试页：http://127.0.0.1:5173/?dev=compact-card&theme=dark|light&billing=subscription|api|fallback|other
import { useLayoutEffect, useState } from 'react';
import type { PendingPrompt, PromptReply, SessionConfig } from '@cosyee/shared';
import '../styles/tokens.css';
import { PromptPanel } from '../ui/prompt/PromptPanel';
import { Composer } from '../ui/composer/Composer';
import { MOCK_SKILLS, MOCK_SLASH_COMMANDS, mockPick, mockPreviewInfo, mockPreviewRawUrl, mockUpload } from '../mock/composer';

type BillingMode = 'subscription' | 'api' | 'fallback' | 'other';

function makePrompt(mode: BillingMode): PendingPrompt {
  const now = Date.now();
  const base = {
    kind: 'compact' as const,
    id: `compact-${mode}`,
    at: now,
    seconds: 45,
    deadline: now + 45_000,
    held: false,
    usedTokens: 142_000,
  };
  if (mode === 'subscription') {
    return {
      ...base,
      billing: 'subscription',
      options: {
        check: { usd: 0.92, percent: 6.4, window: 'session' },
        direct: { usd: 0.78, percent: 5.4, window: 'session' },
        handoff: { usd: 0.72, percent: 5.0, window: 'session' },
      },
    };
  }
  if (mode === 'api') {
    return {
      ...base,
      billing: 'api',
      options: {
        check: { usd: 0.92, percent: null },
        direct: { usd: 0.78, percent: null },
        handoff: { usd: 0.72, percent: null },
      },
    };
  }
  if (mode === 'fallback') {
    return {
      ...base,
      billing: 'subscription',
      options: {
        check: { usd: 0.92, percent: null },
        direct: { usd: 0.78, percent: null },
        handoff: { usd: 0.72, percent: null },
      },
    };
  }
  return {
    ...base,
    billing: 'other',
    options: {
      check: { usd: null, percent: null },
      direct: { usd: null, percent: null },
    },
  };
}

export default function CompactCardDev() {
  const params = new URLSearchParams(location.search);
  const initialBilling = (params.get('billing') as BillingMode) || 'subscription';
  const [billing, setBilling] = useState<BillingMode>(initialBilling);
  const [config, setConfig] = useState<SessionConfig>({ model: 'sonnet', effort: 'medium' });
  const [lastReply, setLastReply] = useState<string>('');

  useLayoutEffect(() => {
    const t = params.get('theme');
    if (t === 'dark' || t === 'light') document.documentElement.dataset.theme = t;
  }, []);

  const prompt = makePrompt(billing);
  const onReply = (_id: string, reply: PromptReply) => {
    setLastReply(JSON.stringify(reply));
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100vh', maxWidth: 820, margin: '0 auto', padding: 16, gap: 12 }}>
      <div style={{ display: 'flex', gap: 8, alignItems: 'center', fontSize: 13, flexWrap: 'wrap' }}>
        <button data-billing="subscription" onClick={() => setBilling('subscription')}>订阅（百分比）</button>
        <button data-billing="api" onClick={() => setBilling('api')}>API（美元）</button>
        <button data-billing="fallback" onClick={() => setBilling('fallback')}>订阅兜底（按 API 价折算）</button>
        <button data-billing="other" onClick={() => setBilling('other')}>Kiro / 第三方（无 handoff）</button>
        {lastReply && <span style={{ color: 'var(--text-3)' }}>已选：{lastReply}</span>}
      </div>
      <div style={{ flex: 1 }} />
      <div className="dev-compact-stage" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
        <PromptPanel items={[prompt]} onReply={onReply} />
        <Composer
          onSend={() => {}}
          onInterrupt={() => {}}
          running={false}
          supportsMixed={false}
          config={config}
          onConfigChange={setConfig}
          pick={mockPick}
          upload={mockUpload}
          previewInfo={mockPreviewInfo}
          previewRawUrl={mockPreviewRawUrl}
          slashCommands={MOCK_SLASH_COMMANDS}
          skills={MOCK_SKILLS}
        />
      </div>
    </div>
  );
}
