// 上下文面板「语音」小节：薄玻璃状态头（豆包 3.0/2.0/本机、密钥、云端状态、用量）、朗读（主/备音色芯片 + 语速滑块 + 试听）、发音词典芯片、识别（说完后等待 + 热词芯片）。
// 展开时拉一次 settings + status；改动即存，密钥绝不回显，只显示末 4 位。
import {
  Fragment,
  useCallback,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type FocusEvent,
  type KeyboardEvent,
} from 'react';
import {
  findSpeechVoice,
  type SpeechPronunciationRule,
  type SpeechProvider,
  type SpeechSettingsPatch,
  type SpeechSettingsView,
  type SpeechStatus,
} from '@cosyee/shared';
import { api } from '../../core/api';
import { previewVoice, stopPreview, subscribePreview, type PreviewState } from '../../core/speech/preview';
import { Fold, useFoldOpen } from '../context/Fold';
import { Icon } from '../icons/Icon';
import {
  Button,
  Chip,
  Popover,
  PopoverTrigger,
  SegmentedControl,
  StatusDot,
  Switch,
  TextField,
  type SegmentedItem,
} from '../kit';
import { PreviewBars, VoicePicker, type VoiceSlot } from './VoicePicker';
import { probeKey, useVoiceProbe, type ProbeClassification, type VoiceProbeEngine, type VoiceProbeMap } from './voiceProbe';
import './SpeechSection.css';

const SECTION_PREVIEW_KEY = 'section';

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

function foldExtra(settings: SpeechSettingsView | null, status: SpeechStatus | null): string | undefined {
  if (!settings) return undefined;
  if (settings.provider === 'local') return '本机';
  if (status?.engine === 'edge' || (!status && settings.edgeEnabled)) {
    const name = findSpeechVoice('edge', settings.edgeVoice)?.name ?? '自定义音色';
    return `Edge · ${name}`;
  }
  const cloud = status?.cloud ?? (settings.hasKey ? 'ok' : 'no-key');
  if (cloud === 'no-key') return '本机（未配置密钥）';
  if (cloud === 'error') return '豆包出错，已用本机';
  if (status?.engine === 'local') return '额度已停，用本机';
  if (status?.engine === 'tts2') {
    const name = findSpeechVoice('tts2', settings.voice)?.name ?? '自定义音色';
    return `豆包 2.0 · ${name}`;
  }
  const name = findSpeechVoice('tts3', settings.voice3)?.name ?? '自定义音色';
  return `豆包 3.0 · ${name}`;
}

function foldTone(settings: SpeechSettingsView | null, status: SpeechStatus | null): 'on' | 'warn' {
  if (!settings || settings.provider === 'local') return 'on';
  if (status?.engine === 'edge' || (!status && settings.edgeEnabled)) return 'on';
  const cloud = status?.cloud ?? (settings.hasKey ? 'ok' : 'no-key');
  return cloud === 'ok' && status?.engine !== 'local' && !status?.stopped?.tts3 ? 'on' : 'warn';
}

export function parsePronunciation(text: string): SpeechPronunciationRule[] {
  const out: SpeechPronunciationRule[] = [];
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*([^=＝]+?)\s*[=＝]\s*(.+?)\s*$/.exec(line);
    if (!m) continue;
    const word = m[1]!;
    const say = m[2]!;
    if (word.includes('/') || out.some((r) => r.word === word)) continue;
    out.push({ word, say });
  }
  return out;
}

export function SpeechSection() {
  const [open, toggleOpen] = useFoldOpen('speech');
  const [settings, setSettings] = useState<SpeechSettingsView | null>(null);
  const [status, setStatus] = useState<SpeechStatus | null>(null);
  const [error, setError] = useState(false);

  const [pickerSlot, setPickerSlot] = useState<VoiceSlot | null>(null);

  const [preview, setPreview] = useState<PreviewState>({ key: null, phase: 'idle' });
  const [previewErr, setPreviewErr] = useState('');

  const { map: probeMap, recordResult } = useVoiceProbe(settings?.keyHint ?? '');

  const pullStatus = useCallback(() => {
    api.speechStatus().then(setStatus).catch(() => { /* 状态保持上次结果 */ });
  }, []);

  const pull = useCallback(() => {
    api.speechSettings()
      .then((s) => { setSettings(s); setError(false); })
      .catch(() => setError(true));
    pullStatus();
  }, [pullStatus]);

  // 挂载时读一次，收起时也有摘要；每次展开再刷新
  useEffect(() => { pull(); }, [pull]);
  useEffect(() => {
    if (open) pull();
    else {
      setPickerSlot(null);
      stopPreview();
    }
  }, [open, pull]);

  useEffect(() => subscribePreview(setPreview), []);
  useEffect(() => () => stopPreview(), []);

  const save = useCallback((patch: SpeechSettingsPatch) => {
    const { apiKey: _omit, ...visible } = patch;
    setSettings((s) => (s ? { ...s, ...visible } : s));
    return api.setSpeechSettings(patch)
      .then((s) => { setSettings(s); pullStatus(); })
      .catch((e) => { pull(); throw e; });
  }, [pull, pullStatus]);

  const saveQuiet = useCallback((patch: SpeechSettingsPatch) => {
    save(patch).catch(() => { /* 已回滚 */ });
  }, [save]);

  const handlePickerOpenChange = useCallback((slot: VoiceSlot, nextOpen: boolean) => {
    setPickerSlot((cur) => (nextOpen ? slot : cur === slot ? null : cur));
  }, []);

  return (
    <Fold
      title="语音"
      icon="volume"
      iconSize={15}
      tone={foldTone(settings, status)}
      extra={foldExtra(settings, status)}
      open={open}
      onToggle={toggleOpen}
      className="cz-ctx__section--speech"
    >
      {!settings ? (
        <p className="cz-sset__empty">{error ? '读取语音设置失败' : '读取中…'}</p>
      ) : (
        <div className="cz-sset">
          <HeroCard
            settings={settings}
            status={status}
            onProvider={(provider) => saveQuiet({ provider })}
            onSaveKey={(apiKey) => save({ apiKey })}
          />

          <ReadingGroup
            settings={settings}
            status={status}
            probeMap={probeMap}
            pickerSlot={pickerSlot}
            preview={preview}
            previewErr={previewErr}
            onPickerOpenChange={handlePickerOpenChange}
            onProbeResult={recordResult}
            onToggleEdge={(edgeEnabled) => saveQuiet({ edgeEnabled })}
            onApplyVoice={(slot, id, speed) => {
              if (slot === 'edge') saveQuiet({ edgeVoice: id, speed });
              else if (slot === 'main') saveQuiet({ voice3: id, speed });
              else saveQuiet({ voice: id, speed });
            }}
            onSaveSpeed={(speed) => saveQuiet({ speed })}
            onPreview={(engine, voice, speed) => {
              if (preview.key === SECTION_PREVIEW_KEY && preview.phase !== 'idle') {
                stopPreview();
                return;
              }
              setPreviewErr('');
              void previewVoice({ key: SECTION_PREVIEW_KEY, engine, voice, speed }).then((res) => {
                const info = recordResult(engine, voice, res);
                if (info.error) setPreviewErr(info.error);
                pullStatus();
              });
            }}
          />

          <PronunciationGroup
            value={settings.pronunciation}
            onSave={(pronunciation) => saveQuiet({ pronunciation })}
          />

          <RecognitionGroup
            endSilenceMs={settings.endSilenceMs}
            hotwords={settings.hotwords}
            defaultHotwords={settings.defaultHotwords}
            onSaveSilence={(endSilenceMs) => saveQuiet({ endSilenceMs })}
            onSaveHotwords={(hotwords) => saveQuiet({ hotwords })}
          />
        </div>
      )}
    </Fold>
  );
}

/* ───── 1. 状态头（A2 薄玻璃卡） ───── */
const PROVIDER_OPTS: readonly SegmentedItem<SpeechProvider>[] = [
  { value: 'doubao', label: '豆包' },
  { value: 'local', label: '本机' },
];

function HeroCard({ settings, status, onProvider, onSaveKey }: {
  settings: SpeechSettingsView;
  status: SpeechStatus | null;
  onProvider: (v: SpeechProvider) => void;
  onSaveKey: (apiKey: string) => Promise<void>;
}) {
  const [editingKey, setEditingKey] = useState(false);
  const [keyText, setKeyText] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);

  const cloud = status?.cloud ?? (settings.hasKey ? null : 'no-key');
  const isEdge = settings.provider === 'doubao' && (status?.engine === 'edge' || (!status && settings.edgeEnabled));
  const isWarn =
    settings.provider === 'doubao' &&
    !isEdge &&
    (cloud === 'error' || cloud === 'no-key' || status?.engine === 'local' || !!status?.stopped?.tts3);
  const showKeyInput = editingKey || (!settings.hasKey && !isEdge);

  const beginEdit = () => {
    setEditingKey(true);
    setErr('');
    window.setTimeout(() => inputRef.current?.focus(), 0);
  };
  const cancelEdit = () => {
    setEditingKey(false);
    setKeyText('');
    setErr('');
  };
  const commitKey = () => {
    const v = keyText.trim();
    if (!v) {
      if (settings.hasKey) cancelEdit();
      return;
    }
    setBusy(true);
    setErr('');
    onSaveKey(v)
      .then(() => { setKeyText(''); setEditingKey(false); })
      .catch((e) => setErr(errText(e) || '保存失败'))
      .finally(() => setBusy(false));
  };
  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter') { e.preventDefault(); commitKey(); }
    else if (e.key === 'Escape' && settings.hasKey) { e.preventDefault(); cancelEdit(); }
  };

  const openUsage = () => window.dispatchEvent(new CustomEvent('cosyee:speech-usage'));

  const cloudErrorMsg = status?.cloudError || '云端请求失败，已用本机模型';

  return (
    <div className={`cz-sset__hero${isWarn ? ' is-warn' : ''}`}>
      <div className="cz-sset__hero-top">
        <span className="cz-sset__hero-big">
          {settings.provider === 'local'
            ? '本机'
            : isEdge
              ? <>Edge <em>免费</em></>
              : status?.engine === 'tts2'
                ? <>豆包 <em>2.0</em></>
                : status?.engine === 'local'
                  ? '本机'
                  : <>豆包 <em>3.0</em></>}
        </span>
        <SegmentedControl
          size="md"
          className="cz-sset__provider"
          items={PROVIDER_OPTS}
          value={settings.provider}
          onChange={(v) => { if (settings.provider !== v) onProvider(v); }}
          aria-label="语音服务"
        />
      </div>

      {!isEdge && cloud === 'error' ? (
        <>
          <p className="cz-sset__cloud-err" title={cloudErrorMsg}>
            <StatusDot tone="warn" className="cz-sset__dot" />
            <span className="cz-sset__cloud-text">{cloudErrorMsg}</span>
          </p>
          <div className="cz-sset__hero-meta">
            {settings.hasKey && (
              <>
                <span className="cz-sset__mono" title={`已配置，末 4 位 ${settings.keyHint}`}>····{settings.keyHint}</span>
                <button type="button" className="cz-sset__link" onClick={editingKey ? cancelEdit : beginEdit}>
                  {editingKey ? '取消' : '更换'}
                </button>
              </>
            )}
            <button type="button" className="cz-sset__link cz-sset__usage-link" onClick={openUsage}>
              用量<Icon name="chevron-right" size={12} />
            </button>
          </div>
        </>
      ) : (
        <div className="cz-sset__hero-meta">
          <StatusDot
            tone={isEdge || cloud === 'ok' ? 'ok' : cloud === 'no-key' ? 'warn' : 'muted'}
            className="cz-sset__dot"
          />
          <span>
            {isEdge
              ? 'Edge 朗读已就绪'
              : !cloud
                ? '读取云端状态…'
                : cloud === 'ok'
                  ? '云端正常'
                  : '未配置密钥，使用本机模型'}
          </span>
          {settings.hasKey ? (
            <>
              <span className="cz-sset__sep" aria-hidden="true">·</span>
              <span className="cz-sset__mono" title={`已配置，末 4 位 ${settings.keyHint}`}>····{settings.keyHint}</span>
              <button type="button" className="cz-sset__link" onClick={editingKey ? cancelEdit : beginEdit}>
                {editingKey ? '取消' : '更换'}
              </button>
            </>
          ) : isEdge ? (
            <>
              <span className="cz-sset__sep" aria-hidden="true">·</span>
              <button type="button" className="cz-sset__link" onClick={editingKey ? cancelEdit : beginEdit}>
                {editingKey ? '取消' : '配置豆包密钥'}
              </button>
            </>
          ) : null}
          <button type="button" className="cz-sset__link cz-sset__usage-link" onClick={openUsage}>
            用量<Icon name="chevron-right" size={12} />
          </button>
        </div>
      )}

      {status?.quotaNotice && (
        <p className="cz-sset__notice" title={status.quotaNotice}>{status.quotaNotice}</p>
      )}

      {showKeyInput && (
        <div className="cz-sset__keybox">
          <div className="cz-sset__keyedit">
            <TextField
              ref={inputRef}
              className="cz-sset__keyinput"
              type="password"
              value={keyText}
              maxLength={1000}
              placeholder={settings.hasKey ? `留空则不修改（当前 …${settings.keyHint}）` : '粘贴豆包语音 API Key'}
              autoComplete="new-password"
              spellCheck={false}
              aria-label="API Key"
              invalid={!!err}
              onChange={(e) => { setKeyText(e.target.value); setErr(''); }}
              onKeyDown={onKeyDown}
            />
            <Button
              variant="neutral"
              className="cz-sset__action cz-sset__action--strong"
              onClick={commitKey}
              disabled={busy || !keyText.trim()}
            >
              {busy ? '保存中…' : '保存'}
            </Button>
          </div>
          {err && <p className="cz-sset__notice">{err}</p>}
        </div>
      )}
    </div>
  );
}

/* ───── 2. 朗读（主/备音色芯片 + 语速滑块 + 试听） ───── */
function ReadingGroup({
  settings,
  status,
  probeMap,
  pickerSlot,
  preview,
  previewErr,
  onPickerOpenChange,
  onProbeResult,
  onToggleEdge,
  onApplyVoice,
  onSaveSpeed,
  onPreview,
}: {
  settings: SpeechSettingsView;
  status: SpeechStatus | null;
  probeMap: VoiceProbeMap;
  pickerSlot: VoiceSlot | null;
  preview: PreviewState;
  previewErr: string;
  onPickerOpenChange: (slot: VoiceSlot, open: boolean) => void;
  onProbeResult: (engine: VoiceProbeEngine, id: string, res: Awaited<ReturnType<typeof api.speechTest>>) => ProbeClassification;
  onToggleEdge: (enabled: boolean) => void;
  onApplyVoice: (slot: VoiceSlot, id: string, speed: number) => void;
  onSaveSpeed: (speed: number) => void;
  onPreview: (engine: VoiceProbeEngine, voice: string, speed: number) => void;
}) {
  const [speedDraft, setSpeedDraft] = useState(settings.speed);
  useEffect(() => setSpeedDraft(settings.speed), [settings.speed]);

  const commitSpeed = () => {
    if (Math.abs(speedDraft - settings.speed) > 1e-6) onSaveSpeed(speedDraft);
  };

  const edgeInfo = findSpeechVoice('edge', settings.edgeVoice);
  const mainInfo = findSpeechVoice('tts3', settings.voice3);
  const backupInfo = findSpeechVoice('tts2', settings.voice);
  const mainProbe = probeMap[probeKey('tts3', settings.voice3)];
  const backupProbe = probeMap[probeKey('tts2', settings.voice)];
  const edgeActive = settings.provider === 'doubao' && settings.edgeEnabled && status?.engine === 'edge';
  const mainStopped = settings.provider === 'doubao' && !!status?.stopped?.tts3;
  const backupStopped = settings.provider === 'doubao' && !!status?.stopped?.tts2;
  const mainUnavail = mainStopped || mainProbe === 'denied' || mainProbe === 'not-found';
  const backupUnavail = backupStopped || backupProbe === 'denied' || backupProbe === 'not-found';

  const previewEngine: VoiceProbeEngine =
    status?.engine === 'edge' || (settings.provider === 'doubao' && settings.edgeEnabled && status?.engine !== 'tts3' && status?.engine !== 'tts2')
      ? 'edge'
      : status?.engine === 'tts2'
        ? 'tts2'
        : 'tts3';
  const previewVoiceId =
    previewEngine === 'edge' ? settings.edgeVoice : previewEngine === 'tts2' ? settings.voice : settings.voice3;
  const isPlaying = preview.key === SECTION_PREVIEW_KEY && preview.phase === 'playing';
  const isLoading = preview.key === SECTION_PREVIEW_KEY && preview.phase === 'loading';
  const pct = ((speedDraft - 0.5) / 1.5) * 100;

  return (
    <section className="cz-sset__group">
      <h4 className="cz-sset__label">朗读</h4>
      {settings.provider === 'doubao' && (
        <div className="cz-sset__row">
          <span className="cz-sset__row-label">Edge 朗读（免费，首选）</span>
          <span className="cz-sset__grow" />
          <Switch
            size="sm"
            tone="ok"
            checked={settings.edgeEnabled}
            aria-label="Edge 朗读（免费，首选）"
            onCheckedChange={onToggleEdge}
          />
        </div>
      )}
      <div className="cz-sset__voices">
        <Popover
          open={pickerSlot === 'edge'}
          onOpenChange={(o) => onPickerOpenChange('edge', o)}
        >
          <PopoverTrigger asChild>
            <Chip
              className="cz-sset__voice"
              title={`Edge 朗读音色（免费）：${edgeInfo?.name ?? settings.edgeVoice}${!settings.edgeEnabled ? '（已关闭）' : ''}`}
            >
              {edgeActive && <StatusDot tone="ok" className="cz-sset__dot" />}
              <span className="cz-sset__slot">Edge</span>
              <span className={settings.edgeEnabled ? 'cz-sset__name' : 'cz-sset__dim'}>{edgeInfo?.name ?? '自定义'}</span>
              <Icon name="chevron-down" size={12} />
            </Chip>
          </PopoverTrigger>
          <VoicePicker
            slot="edge"
            applied={settings.edgeVoice}
            appliedSpeed={settings.speed}
            probeMap={probeMap}
            onProbeResult={onProbeResult}
            onApply={(id, speed) => onApplyVoice('edge', id, speed)}
            onClose={() => onPickerOpenChange('edge', false)}
          />
        </Popover>

        <Popover
          open={pickerSlot === 'main'}
          onOpenChange={(o) => onPickerOpenChange('main', o)}
        >
          <PopoverTrigger asChild>
            <Chip
              className="cz-sset__voice"
              title={`主音色（豆包 3.0）：${mainInfo?.name ?? settings.voice3}${mainStopped ? '（额度已停用）' : ''}`}
            >
              {!edgeActive && <StatusDot tone={mainUnavail ? 'warn' : 'ok'} className="cz-sset__dot" />}
              <span className="cz-sset__slot">主</span>
              <span className={!edgeActive && !mainStopped ? 'cz-sset__name' : 'cz-sset__dim'}>{mainInfo?.name ?? '自定义'}</span>
              {mainStopped && <span className="cz-sset__off">已停用</span>}
              <Icon name="chevron-down" size={12} />
            </Chip>
          </PopoverTrigger>
          <VoicePicker
            slot="main"
            applied={settings.voice3}
            appliedSpeed={settings.speed}
            probeMap={probeMap}
            onProbeResult={onProbeResult}
            onApply={(id, speed) => onApplyVoice('main', id, speed)}
            onClose={() => onPickerOpenChange('main', false)}
          />
        </Popover>

        <Popover
          open={pickerSlot === 'backup'}
          onOpenChange={(o) => onPickerOpenChange('backup', o)}
        >
          <PopoverTrigger asChild>
            <Chip
              className="cz-sset__voice"
              title={`备用音色（豆包 2.0）：${backupInfo?.name ?? settings.voice}${backupStopped ? '（额度已停用）' : mainStopped ? '（当前在用）' : ''}`}
            >
              {backupUnavail
                ? <StatusDot tone="warn" className="cz-sset__dot" />
                : mainStopped && <StatusDot tone="ok" className="cz-sset__dot" />}
              <span className="cz-sset__slot">备</span>
              <span className={mainStopped && !backupStopped ? 'cz-sset__name' : 'cz-sset__dim'}>{backupInfo?.name ?? '自定义'}</span>
              {backupStopped && <span className="cz-sset__off">已停用</span>}
              <Icon name="chevron-down" size={12} />
            </Chip>
          </PopoverTrigger>
          <VoicePicker
            slot="backup"
            applied={settings.voice}
            appliedSpeed={settings.speed}
            probeMap={probeMap}
            onProbeResult={onProbeResult}
            onApply={(id, speed) => onApplyVoice('backup', id, speed)}
            onClose={() => onPickerOpenChange('backup', false)}
          />
        </Popover>
      </div>

      <div className="cz-sset__row">
        <span className="cz-sset__row-label">语速</span>
        <span className="cz-sset__range">
          <input
            type="range"
            min={0.5}
            max={2}
            step={0.1}
            value={speedDraft}
            aria-label="语速"
            aria-valuetext={`${speedDraft.toFixed(1)} 倍`}
            style={{ '--cz-sset-pct': `${pct}%` } as CSSProperties}
            onChange={(e) => setSpeedDraft(Math.round(Number(e.target.value) * 10) / 10)}
            onPointerUp={commitSpeed}
            onKeyUp={commitSpeed}
            onBlur={commitSpeed}
          />
          <span className="cz-sset__range-val">{speedDraft.toFixed(1)}×</span>
        </span>
        <Button
          variant="neutral"
          className="cz-sset__action"
          aria-label={isPlaying || isLoading ? '停止试听' : '试听当前音色和语速'}
          onClick={() => onPreview(previewEngine, previewVoiceId, speedDraft)}
        >
          {isPlaying ? <PreviewBars /> : isLoading ? <span className="cz-sset__spin" aria-hidden="true" /> : <Icon name="play" size={11} />}
          {isPlaying ? '停止' : '试听'}
        </Button>
      </div>
      {previewErr && <p className="cz-sset__err" title={previewErr}>{previewErr}</p>}
    </section>
  );
}

/* ───── 3. 发音词典（芯片原地编辑 + 添加 + 删除） ───── */
function PronunciationGroup({ value, onSave }: {
  value: SpeechPronunciationRule[];
  onSave: (v: SpeechPronunciationRule[]) => void;
}) {
  // editingIdx: >= 0 编辑现有索引，-1 新增，null 未编辑
  const [editingIdx, setEditingIdx] = useState<number | null>(null);
  const [word, setWord] = useState('');
  const [say, setSay] = useState('');
  const [err, setErr] = useState('');

  const startEdit = (idx: number) => {
    const r = value[idx];
    if (!r) return;
    setEditingIdx(idx);
    setWord(r.word);
    setSay(r.say);
    setErr('');
  };
  const startAdd = () => {
    setEditingIdx(-1);
    setWord('');
    setSay('');
    setErr('');
  };
  const cancel = () => {
    setEditingIdx(null);
    setWord('');
    setSay('');
    setErr('');
  };

  const removeAt = (idx: number) => {
    const next = value.filter((_, i) => i !== idx);
    onSave(next);
    if (editingIdx === idx) cancel();
  };

  const commit = () => {
    if (editingIdx === null) return;
    const w = word.trim();
    const s = say.trim();

    if (!w) {
      if (editingIdx >= 0) {
        onSave(value.filter((_, i) => i !== editingIdx));
      }
      cancel();
      return;
    }
    if (w.includes('/')) {
      setErr('原词不能包含 /');
      return;
    }
    if (!s) {
      cancel();
      return;
    }

    const base = editingIdx >= 0 ? value.filter((_, i) => i !== editingIdx) : value.slice();
    // 去重（同 parsePronunciation 规则：已存在同 word 则覆盖/跳过）
    const dedup = base.filter((r) => r.word !== w);
    const next = editingIdx >= 0
      ? [...dedup.slice(0, editingIdx), { word: w, say: s }, ...dedup.slice(editingIdx)]
      : [...dedup, { word: w, say: s }];
    onSave(next);
    cancel();
  };

  const onWrapBlur = (e: FocusEvent<HTMLSpanElement>) => {
    if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
    commit();
  };

  const onInputKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter') { e.preventDefault(); commit(); }
    else if (e.key === 'Escape') { e.preventDefault(); cancel(); }
  };

  const renderInline = () => (
    <span className="cz-sset__inline" onBlur={onWrapBlur}>
      <input
        type="text"
        value={word}
        placeholder="词"
        aria-label="原词"
        spellCheck={false}
        autoFocus
        onChange={(e) => { setWord(e.target.value); setErr(''); }}
        onKeyDown={onInputKeyDown}
      />
      <span className="cz-sset__arrow" aria-hidden="true">→</span>
      <input
        type="text"
        value={say}
        placeholder="读法"
        aria-label="读法"
        spellCheck={false}
        onChange={(e) => { setSay(e.target.value); setErr(''); }}
        onKeyDown={onInputKeyDown}
      />
    </span>
  );

  return (
    <section className="cz-sset__group">
      <h4 className="cz-sset__label">
        发音词典<span className="cz-sset__label-note">Edge 与 3.0</span>
      </h4>
      <div className="cz-sset__flow">
        {value.map((r, idx) =>
          editingIdx === idx ? (
            <Fragment key={`edit-${idx}`}>{renderInline()}</Fragment>
          ) : (
            <Chip
              key={r.word}
              className="cz-sset__item"
              title={`编辑：${r.word} → ${r.say}`}
              onClick={() => startEdit(idx)}
              onRemove={() => removeAt(idx)}
              removeLabel={`删除 ${r.word}`}
            >
              <span className="cz-sset__name">{r.word}</span>
              <span className="cz-sset__arrow" aria-hidden="true">→</span>
              <span className="cz-sset__dim">{r.say}</span>
            </Chip>
          ),
        )}
        {editingIdx === -1 ? (
          renderInline()
        ) : (
          <Chip className="cz-sset__dashed" onClick={startAdd}>
            <Icon name="plus" size={12} />添加
          </Chip>
        )}
      </div>
      {err && <p className="cz-sset__err">{err}</p>}
    </section>
  );
}

/* ───── 4. 识别（说完后等待 + 热词芯片 + 内置热词芯片） ───── */
function RecognitionGroup({
  endSilenceMs,
  hotwords,
  defaultHotwords,
  onSaveSilence,
  onSaveHotwords,
}: {
  endSilenceMs: number;
  hotwords: string[];
  defaultHotwords: string[];
  onSaveSilence: (ms: number) => void;
  onSaveHotwords: (words: string[]) => void;
}) {
  const [ms, setMs] = useState(endSilenceMs);
  useEffect(() => setMs(endSilenceMs), [endSilenceMs]);

  const [editingIdx, setEditingIdx] = useState<number | null>(null);
  const [draft, setDraft] = useState('');

  const commitSilence = () => {
    if (ms !== endSilenceMs) onSaveSilence(ms);
  };

  const startEdit = (idx: number) => {
    setEditingIdx(idx);
    setDraft(hotwords[idx] ?? '');
  };
  const startAdd = () => {
    setEditingIdx(-1);
    setDraft('');
  };
  const cancel = () => {
    setEditingIdx(null);
    setDraft('');
  };
  const removeAt = (idx: number) => {
    onSaveHotwords(hotwords.filter((_, i) => i !== idx));
    if (editingIdx === idx) cancel();
  };
  const commitWord = () => {
    if (editingIdx === null) return;
    const w = draft.trim();
    if (!w) {
      if (editingIdx >= 0) onSaveHotwords(hotwords.filter((_, i) => i !== editingIdx));
      cancel();
      return;
    }
    const base = editingIdx >= 0 ? hotwords.filter((_, i) => i !== editingIdx) : hotwords.slice();
    const dedup = base.filter((x) => x !== w);
    const next = editingIdx >= 0
      ? [...dedup.slice(0, editingIdx), w, ...dedup.slice(editingIdx)]
      : [...dedup, w];
    onSaveHotwords(next);
    cancel();
  };

  const onWordKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter') { e.preventDefault(); commitWord(); }
    else if (e.key === 'Escape') { e.preventDefault(); cancel(); }
  };

  const pct = ((ms - 500) / 4500) * 100;
  const builtinList = defaultHotwords.join('，');

  return (
    <section className="cz-sset__group">
      <h4 className="cz-sset__label">识别</h4>
      <div
        className="cz-sset__row"
        title="通话时说完一句后再等多久才发给模型；这段时间里接着说会接到同一句后面"
      >
        <span className="cz-sset__row-label">说完后等待</span>
        <span className="cz-sset__range">
          <input
            type="range"
            min={500}
            max={5000}
            step={500}
            value={ms}
            aria-label="说完后等待"
            aria-valuetext={`${(ms / 1000).toFixed(1)} 秒`}
            style={{ '--cz-sset-pct': `${pct}%` } as CSSProperties}
            onChange={(e) => setMs(Number(e.target.value))}
            onPointerUp={commitSilence}
            onKeyUp={commitSilence}
            onBlur={commitSilence}
          />
          <span className="cz-sset__range-val is-sec">{(ms / 1000).toFixed(1)} 秒</span>
        </span>
      </div>

      <div className="cz-sset__sublabel">热词</div>
      <div className="cz-sset__flow">
        {hotwords.map((w, idx) =>
          editingIdx === idx ? (
            <span key={`edit-${idx}`} className="cz-sset__inline">
              <input
                type="text"
                className="is-wide"
                value={draft}
                placeholder="热词"
                aria-label="编辑热词"
                spellCheck={false}
                autoFocus
                onChange={(e) => setDraft(e.target.value)}
                onBlur={commitWord}
                onKeyDown={onWordKeyDown}
              />
            </span>
          ) : (
            <Chip
              key={w}
              className="cz-sset__item"
              title={`编辑热词：${w}`}
              onClick={() => startEdit(idx)}
              onRemove={() => removeAt(idx)}
              removeLabel={`删除 ${w}`}
            >
              <span className="cz-sset__name">{w}</span>
            </Chip>
          ),
        )}

        {editingIdx === -1 ? (
          <span className="cz-sset__inline">
            <input
              type="text"
              className="is-wide"
              value={draft}
              placeholder="输入热词"
              aria-label="新增热词"
              spellCheck={false}
              autoFocus
              onChange={(e) => setDraft(e.target.value)}
              onBlur={commitWord}
              onKeyDown={onWordKeyDown}
            />
          </span>
        ) : (
          <Chip className="cz-sset__dashed" onClick={startAdd}>
            <Icon name="plus" size={12} />添加
          </Chip>
        )}

        {defaultHotwords.length > 0 && (
          <span
            className="ui-chip cz-sset__dashed is-readonly"
            tabIndex={0}
            title={`内置热词：${builtinList}`}
            aria-label={`内置热词 ${defaultHotwords.length} 个：${builtinList}`}
          >
            内置 {defaultHotwords.length} 个
          </span>
        )}
      </div>
    </section>
  );
}
