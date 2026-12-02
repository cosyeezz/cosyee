// 语音用量管理页调试页：http://127.0.0.1:5173/?dev=speech-usage
// 参数：scene=normal|warn|stopped|paid|empty|error  theme=dark|light
import { useEffect, useState } from 'react';
import type { SpeechUsageDay, SpeechUsageKind, SpeechUsageView } from '@cosyee/shared';
import '../styles/tokens.css';
import '../styles/motion.css';
import { api } from '../core/api';
import SpeechUsagePanel from '../ui/speech/SpeechUsagePanel';

type Scene = 'normal' | 'warn' | 'stopped' | 'paid' | 'empty' | 'error';
const SCENES: Scene[] = ['normal', 'warn', 'stopped', 'paid', 'empty', 'error'];

const FREE: Record<SpeechUsageKind, number> = { tts3: 20_000, tts2: 20_000, asr: 72_000 };
const PRICE: Record<SpeechUsageKind, number> = { tts3: 1.5 / 10_000, tts2: 3 / 10_000, asr: 1 / 3600 };

function mkDays(scale: number, empty: boolean): SpeechUsageDay[] {
  const out: SpeechUsageDay[] = [];
  const base = new Date(2026, 11, 2);
  for (let i = 29; i >= 0; i--) {
    const d = new Date(base.getTime() - i * 86_400_000);
    const date = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    const wave = empty || i > 20 ? 0 : Math.max(0, Math.round((Math.sin(i * 1.7) + 1.2) * 180 * scale));
    out.push({ date, tts3: i < 2 ? wave : 0, tts2: i >= 2 ? Math.round(wave * 0.7) : 0, asr: empty ? 0 : Math.round(wave * 1.3), estimatedYuan: 0 });
  }
  return out;
}

function mkView(scene: Scene, billing: 'free-only' | 'allow-paid', cap: number): SpeechUsageView {
  const used: Record<SpeechUsageKind, number> =
    scene === 'warn'
      ? { tts3: 17_200, tts2: 19_100, asr: 9_000 }
      : scene === 'stopped'
        ? { tts3: 19_700, tts2: 19_650, asr: 2_000 }
        : scene === 'empty'
          ? { tts3: 0, tts2: 1_506, asr: 108 }
          : { tts3: 1_842, tts2: 4_310, asr: 1_260 };
  const stoppedKinds = scene === 'stopped' && billing === 'free-only' ? (['tts3', 'tts2'] as SpeechUsageKind[]) : [];
  const days = mkDays(scene === 'warn' ? 3 : 1, scene === 'empty');
  const items = Object.fromEntries(
    (['tts3', 'tts2', 'asr'] as SpeechUsageKind[]).map((k) => {
      const stopped = stoppedKinds.includes(k);
      const over = Math.max(0, used[k] - FREE[k]);
      return [
        k,
        {
          kind: k,
          unit: k === 'asr' ? 'seconds' : 'chars',
          freeQuota: FREE[k],
          used: used[k],
          remaining: Math.max(0, FREE[k] - used[k]),
          today: days[29]![k],
          month: used[k],
          monthEstimatedYuan: over * PRICE[k],
          unitPriceYuan: PRICE[k],
          stopped,
          stopReason: stopped ? 'free-quota' : undefined,
        },
      ];
    }),
  ) as SpeechUsageView['items'];
  return {
    quotaStartDate: '2026-12-02',
    quotaExpireDate: '2027-06-02',
    quotaExpired: false,
    stopThreshold: 0.98,
    billing,
    monthlyCapYuan: cap,
    items,
    days,
    monthEstimatedYuan: billing === 'allow-paid' && scene === 'paid' ? 2.37 : 0,
    ttsStopped: stoppedKinds.includes('tts2'),
    asrStopped: false,
    anyStopped: stoppedKinds.length > 0,
  };
}

export default function SpeechUsageDev() {
  const q = new URLSearchParams(location.search);
  const [scene, setScene] = useState<Scene>((q.get('scene') as Scene) || 'normal');
  const [theme, setTheme] = useState<string | null>(q.get('theme'));
  const [open, setOpen] = useState(true);
  const [state] = useState({ billing: (scene === 'paid' ? 'allow-paid' : 'free-only') as 'free-only' | 'allow-paid', cap: 30 });

  useEffect(() => {
    if (theme) document.documentElement.dataset.theme = theme;
  }, [theme]);

  useEffect(() => {
    state.billing = scene === 'paid' ? 'allow-paid' : 'free-only';
    const a = api as unknown as Record<string, unknown>;
    a.speechUsage = async () => {
      await new Promise((r) => setTimeout(r, 120));
      if (scene === 'error') throw new Error('连接已断开');
      return mkView(scene, state.billing, state.cap);
    };
    a.setSpeechSettings = async (patch: { billing?: 'free-only' | 'allow-paid'; monthlyCapYuan?: number }) => {
      if (patch.billing) state.billing = patch.billing;
      if (patch.monthlyCapYuan !== undefined) state.cap = patch.monthlyCapYuan;
      return {};
    };
    a.calibrateSpeechUsage = async () => mkView(scene, state.billing, state.cap);
    setOpen(false);
    const t = setTimeout(() => setOpen(true), 30);
    return () => clearTimeout(t);
  }, [scene, state]);

  return (
    <div style={{ minHeight: '100vh', background: 'var(--bg)', color: 'var(--text)', fontFamily: 'var(--font-sans)', padding: 12 }}>
      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', position: 'relative', zIndex: 1 }}>
        {SCENES.map((s) => (
          <button key={s} type="button" onClick={() => setScene(s)} style={{ fontWeight: s === scene ? 700 : 400 }}>
            {s}
          </button>
        ))}
        <button type="button" onClick={() => setTheme(theme === 'light' ? 'dark' : 'light')}>{theme ?? 'theme'}</button>
        <button type="button" onClick={() => setOpen(true)}>打开</button>
      </div>
      <SpeechUsagePanel open={open} onClose={() => setOpen(false)} />
    </div>
  );
}
