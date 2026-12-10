// 语音小节真实组件调试页：http://127.0.0.1:5273/?dev=speech&theme=dark|light&state=doubao|local|unconfigured|picker&w=360
// 渲染真实组件 web/src/ui/speech/SpeechSection.tsx（非 speech-draft 稿件），通过 mock api.* 与 localStorage 探测缓存喂入确定性假数据。
//
// URL 参数：
//   - theme: dark | light（设置 document.documentElement.dataset.theme）
//   - state:
//       doubao       云端豆包 3.0 已配置、选中音色、有用量数据（注：SpeechSection 本身不内联显示用量数值，仅在状态头展示「用量 >」入口，点击会打开已 mock 的 SpeechUsagePanel）
//       local        本机兜底模式（provider='local', engine='local'，状态头显示「本机」）
//       unconfigured 未配置 API Key（provider='doubao', hasKey=false, cloud='no-key'，展示警告态与密钥输入框）
//       picker       豆包已配置态并自动打开主音色 VoicePicker 浮窗（内置 80+ 个 3.0 音色，含「使用中」「已确认可用」「未开通」「不存在」）
//   - w: 容器宽度（px），默认 360（模拟 ContextPanel 桌面/抽屉 340–400px 宽度）
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  DEFAULT_SPEECH_VOICE,
  DEFAULT_SPEECH_VOICE3,
  type SpeechSettingsPatch,
  type SpeechSettingsView,
  type SpeechStatus,
  type SpeechTestOptions,
  type SpeechTestResult,
  type SpeechUsageDay,
  type SpeechUsageKind,
  type SpeechUsageView,
} from '@cosyee/shared';
import '../styles/tokens.css';
import '../styles/motion.css';
import '../ui/context/ContextPanel.css';
import { api } from '../core/api';
import { FoldGroupContext, useFoldGroupState } from '../ui/context/Fold';
import { SpeechSection } from '../ui/speech/SpeechSection';
import SpeechUsagePanel from '../ui/speech/SpeechUsagePanel';

type DevState = 'doubao' | 'tts3-off' | 'local' | 'unconfigured' | 'picker';
type Theme = 'dark' | 'light';

const STATES: readonly DevState[] = ['doubao', 'tts3-off', 'local', 'unconfigured', 'picker'];
const DEFAULT_WIDTH = 360;
const KEY_HINT = '8f2a';
const PROBE_STORAGE_KEY = 'cosyee.speech.voiceProbe.v1';

// 极短静音 WAV（8kHz 单声道 16 位），用于同步/确定性完成试听 mock
const SILENT_WAV =
  'data:audio/wav;base64,UklGRmQAAABXQVZFZm10IBAAAAABAAEARKwAAIhYAQACABAAZGF0YUAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';

const DEFAULT_HOTWORDS = ['Claude', 'TypeScript', 'Vite', 'React', 'Rust', 'Tauri'];

const VOICE_TUANZI = 'multi_female_tuanzi_v3_uranus_bigtts';
const VOICE_XIAOTIAN = 'multi_male_taocheng_v3_uranus_bigtts';
const VOICE_YUNZHOU = 'multi_male_m191_v3_uranus_bigtts';
const VOICE_ZHIXING = 'multi_female_zhixingnv_v3_uranus_bigtts';

const DENIED_VOICES = new Set<string>([VOICE_XIAOTIAN]);
const NOT_FOUND_VOICES = new Set<string>([VOICE_ZHIXING]);

const SEEDED_PROBE_MAP: Record<string, 'ok' | 'denied' | 'not-found'> = {
  [`tts3:${DEFAULT_SPEECH_VOICE3}`]: 'ok',
  [`tts3:${VOICE_TUANZI}`]: 'ok',
  [`tts3:${VOICE_XIAOTIAN}`]: 'denied',
  [`tts3:${VOICE_YUNZHOU}`]: 'ok',
  [`tts3:${VOICE_ZHIXING}`]: 'not-found',
  [`tts2:${DEFAULT_SPEECH_VOICE}`]: 'ok',
};

const FREE_QUOTA: Record<SpeechUsageKind, number> = { tts3: 20_000, tts2: 20_000, asr: 72_000 };
const UNIT_PRICE: Record<SpeechUsageKind, number> = { tts3: 1.5 / 10_000, tts2: 3 / 10_000, asr: 1 / 3600 };

function parseState(raw: string | null): DevState {
  return STATES.includes(raw as DevState) ? (raw as DevState) : 'doubao';
}

function parseTheme(raw: string | null): Theme {
  return raw === 'light' ? 'light' : 'dark';
}

function parseWidth(raw: string | null): number {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_WIDTH;
  return Math.max(240, Math.min(640, Math.round(n)));
}

function buildUsageDays(): SpeechUsageDay[] {
  const out: SpeechUsageDay[] = [];
  const baseMs = Date.UTC(2026, 11, 2);
  for (let i = 29; i >= 0; i--) {
    const d = new Date(baseMs - i * 86_400_000);
    const date = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
    const wave = i > 18 ? 0 : Math.max(0, Math.round((Math.sin(i * 1.4) + 1.2) * 160));
    out.push({
      date,
      tts3: i < 6 ? wave : 0,
      tts2: i >= 6 ? Math.round(wave * 0.6) : 0,
      asr: Math.round(wave * 1.1),
      estimatedYuan: 0,
    });
  }
  return out;
}

function buildUsageView(billing: 'free-only' | 'allow-paid', monthlyCapYuan: number): SpeechUsageView {
  const used: Record<SpeechUsageKind, number> = { tts3: 4_820, tts2: 1_960, asr: 3_420 };
  const days = buildUsageDays();
  const items = Object.fromEntries(
    (['tts3', 'tts2', 'asr'] as SpeechUsageKind[]).map((k) => {
      const over = Math.max(0, used[k] - FREE_QUOTA[k]);
      return [
        k,
        {
          kind: k,
          unit: k === 'asr' ? 'seconds' : 'chars',
          freeQuota: FREE_QUOTA[k],
          used: used[k],
          remaining: Math.max(0, FREE_QUOTA[k] - used[k]),
          today: days[29]![k],
          month: used[k],
          monthEstimatedYuan: over * UNIT_PRICE[k],
          unitPriceYuan: UNIT_PRICE[k],
          stopped: false,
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
    monthlyCapYuan,
    items,
    days,
    monthEstimatedYuan: 0,
    ttsStopped: false,
    asrStopped: false,
    anyStopped: false,
  };
}

function buildFixtures(state: DevState): { settings: SpeechSettingsView; status: SpeechStatus } {
  if (state === 'unconfigured') {
    return {
      settings: {
        provider: 'doubao',
        edgeEnabled: false,
        edgeVoice: 'zh-CN-XiaoxiaoNeural',
        voice3: DEFAULT_SPEECH_VOICE3,
        voice: DEFAULT_SPEECH_VOICE,
        speed: 1.0,
        hotwords: [],
        pronunciation: [],
        endSilenceMs: 3000,
        billing: 'free-only',
        monthlyCapYuan: 30,
        hasKey: false,
        keyHint: '',
        defaultHotwords: [...DEFAULT_HOTWORDS],
      },
      status: {
        tts: { phase: 'ready' },
        stt: { phase: 'ready' },
        provider: 'doubao',
        cloud: 'no-key',
        engine: 'local',
        quotaExhausted: false,
        stopped: { tts3: false, tts2: false, asr: false },
      },
    };
  }

  const isLocal = state === 'local';
  return {
    settings: {
      provider: isLocal ? 'local' : 'doubao',
      edgeEnabled: true,
      edgeVoice: 'zh-CN-XiaoxiaoNeural',
      voice3: DEFAULT_SPEECH_VOICE3,
      voice: DEFAULT_SPEECH_VOICE,
      speed: 1.1,
      hotwords: ['Cosyee', '豆包语音', 'Tailscale'],
      pronunciation: [
        { word: 'Cosyee', say: '扣西' },
        { word: 'TTS', say: '语音合成' },
      ],
      endSilenceMs: 2500,
      billing: 'free-only',
      monthlyCapYuan: 30,
      hasKey: true,
      keyHint: KEY_HINT,
      defaultHotwords: [...DEFAULT_HOTWORDS],
    },
    status: {
      tts: { phase: 'ready' },
      stt: { phase: 'ready' },
      provider: isLocal ? 'local' : 'doubao',
      cloud: 'ok',
      engine: isLocal ? 'local' : state === 'tts3-off' ? 'tts2' : 'tts3',
      quotaExhausted: false,
      stopped: { tts3: state === 'tts3-off', tts2: false, asr: false },
      ...(state === 'tts3-off' ? { quotaNotice: '豆包 3.0 免费额度已用完，朗读已改用 2.0 备用音色' } : {}),
    },
  };
}

function seedProbeStorage(state: DevState): void {
  try {
    if (state === 'unconfigured') {
      window.localStorage.setItem(PROBE_STORAGE_KEY, JSON.stringify({}));
    } else {
      window.localStorage.setItem(PROBE_STORAGE_KEY, JSON.stringify({ [KEY_HINT]: SEEDED_PROBE_MAP }));
    }
  } catch {
    // 忽略隐私模式等存储限制
  }
}

function installSpeechMock(state: DevState): void {
  seedProbeStorage(state);
  const fixture = buildFixtures(state);
  let curSettings: SpeechSettingsView = {
    ...fixture.settings,
    hotwords: [...fixture.settings.hotwords],
    pronunciation: fixture.settings.pronunciation.map((r) => ({ ...r })),
    defaultHotwords: [...fixture.settings.defaultHotwords],
  };
  let curStatus: SpeechStatus = {
    ...fixture.status,
    tts: { ...fixture.status.tts },
    stt: { ...fixture.status.stt },
    ...(fixture.status.stopped ? { stopped: { ...fixture.status.stopped } } : {}),
  };

  const a = api as unknown as Record<string, unknown>;

  a.speechSettings = async (): Promise<SpeechSettingsView> => ({
    ...curSettings,
    hotwords: [...curSettings.hotwords],
    pronunciation: curSettings.pronunciation.map((r) => ({ ...r })),
    defaultHotwords: [...curSettings.defaultHotwords],
  });

  a.speechStatus = async (): Promise<SpeechStatus> => ({
    ...curStatus,
    tts: { ...curStatus.tts },
    stt: { ...curStatus.stt },
    ...(curStatus.stopped ? { stopped: { ...curStatus.stopped } } : {}),
  });

  a.speechPrepare = async (): Promise<SpeechStatus> => ({ ...curStatus });

  a.setSpeechSettings = async (patch: SpeechSettingsPatch): Promise<SpeechSettingsView> => {
    const { apiKey, ...rest } = patch;
    curSettings = {
      ...curSettings,
      ...rest,
      ...(apiKey && apiKey.trim()
        ? { hasKey: true, keyHint: apiKey.trim().slice(-4) }
        : {}),
    };
    curStatus = {
      ...curStatus,
      provider: curSettings.provider,
      cloud: curSettings.hasKey ? 'ok' : 'no-key',
      engine: curSettings.provider === 'local' || !curSettings.hasKey ? 'local' : 'tts3',
    };
    return {
      ...curSettings,
      hotwords: [...curSettings.hotwords],
      pronunciation: curSettings.pronunciation.map((r) => ({ ...r })),
      defaultHotwords: [...curSettings.defaultHotwords],
    };
  };

  a.speechTest = async (opts?: SpeechTestOptions): Promise<SpeechTestResult> => {
    const engine = opts?.engine ?? 'tts3';
    const voice = opts?.voice ?? (engine === 'tts2' ? curSettings.voice : curSettings.voice3);
    if (!curSettings.hasKey) {
      return { ok: false, provider: 'doubao', engine, code: 'key', error: 'API Key 未配置' };
    }
    if (DENIED_VOICES.has(voice)) {
      return { ok: false, provider: 'doubao', engine, code: 'denied', error: '该音色未开通' };
    }
    if (NOT_FOUND_VOICES.has(voice)) {
      return { ok: false, provider: 'doubao', engine, code: 'not-found', error: '音色不存在' };
    }
    return {
      ok: true,
      provider: curSettings.provider,
      engine,
      audio: SILENT_WAV,
    };
  };

  a.speechUsage = async (): Promise<SpeechUsageView> =>
    buildUsageView(curSettings.billing, curSettings.monthlyCapYuan);

  a.calibrateSpeechUsage = async (): Promise<SpeechUsageView> =>
    buildUsageView(curSettings.billing, curSettings.monthlyCapYuan);
}

function SpeechHost() {
  const group = useFoldGroupState('speech');
  return (
    <FoldGroupContext.Provider value={group}>
      <SpeechSection />
    </FoldGroupContext.Provider>
  );
}

export default function SpeechDev() {
  const initial = useMemo(() => {
    const q = new URLSearchParams(location.search);
    return {
      state: parseState(q.get('state')),
      theme: parseTheme(q.get('theme')),
      width: parseWidth(q.get('w')),
    };
  }, []);

  const [devState, setDevState] = useState<DevState>(initial.state);
  const [theme, setTheme] = useState<Theme>(initial.theme);
  const [usageOpen, setUsageOpen] = useState(false);
  const panelRef = useRef<HTMLDivElement>(null);

  // 在子组件挂载前同步装好 mock 与探测缓存，确保首帧即命中确定性数据
  useMemo(() => {
    installSpeechMock(devState);
  }, [devState]);

  useLayoutEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);

  // 响应 HeroCard 内「用量 >」按钮派发的全局事件
  useEffect(() => {
    const onOpenUsage = () => setUsageOpen(true);
    window.addEventListener('cosyee:speech-usage', onOpenUsage);
    return () => window.removeEventListener('cosyee:speech-usage', onOpenUsage);
  }, []);

  // state=picker 时在主音色芯片渲染就绪后自动点击打开 VoicePicker 浮窗
  useEffect(() => {
    if (devState !== 'picker') return;
    const host = panelRef.current;
    if (!host) return;
    let opened = false;

    const tryOpen = () => {
      if (opened) return true;
      const chip = host.querySelector<HTMLButtonElement>('button[aria-haspopup="dialog"]');
      if (!chip) return false;
      opened = true;
      if (chip.getAttribute('aria-expanded') !== 'true') {
        chip.click();
      }
      return true;
    };

    if (tryOpen()) return;
    const mo = new MutationObserver(() => {
      if (tryOpen()) mo.disconnect();
    });
    mo.observe(host, { childList: true, subtree: true });
    return () => mo.disconnect();
  }, [devState]);

  return (
    <div
      style={{
        minHeight: '100vh',
        background: 'var(--bg)',
        color: 'var(--text)',
        fontFamily: 'var(--font-sans)',
        padding: '16px 20px',
        boxSizing: 'border-box',
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        gap: 12,
      }}
    >
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 6,
          flexWrap: 'wrap',
          fontSize: 12,
          color: 'var(--text-2)',
        }}
      >
        {STATES.map((s) => (
          <button
            key={s}
            type="button"
            onClick={() => setDevState(s)}
            style={{
              padding: '3px 8px',
              borderRadius: 6,
              border: '1px solid var(--border)',
              background: s === devState ? 'var(--bg-elev)' : 'transparent',
              color: s === devState ? 'var(--text)' : 'var(--text-2)',
              fontWeight: s === devState ? 600 : 400,
              cursor: 'pointer',
            }}
          >
            {s}
          </button>
        ))}
        <button
          type="button"
          onClick={() => setTheme((t) => (t === 'dark' ? 'light' : 'dark'))}
          style={{
            padding: '3px 8px',
            borderRadius: 6,
            border: '1px solid var(--border)',
            background: 'transparent',
            color: 'var(--text-2)',
            cursor: 'pointer',
          }}
        >
          theme: {theme}
        </button>
        <span style={{ opacity: 0.7 }}>w={initial.width}px</span>
      </div>

      <div
        ref={panelRef}
        className="cz-ctx"
        style={{
          width: initial.width,
          height: 'auto',
          background: 'var(--bg-side)',
          border: '1px solid var(--border)',
          borderRadius: 'var(--r-lg)',
          boxShadow: 'var(--shadow-sm)',
          overflow: 'visible',
        }}
      >
        <div className="cz-ctx__body" style={{ flex: 'none', overflow: 'visible' }}>
          <SpeechHost key={devState} />
        </div>
      </div>

      <SpeechUsagePanel open={usageOpen} onClose={() => setUsageOpen(false)} />
    </div>
  );
}
