// 音色选择磨砂浮窗（A2 质感 + A1 连续倍速滑块）：Portal 到 body，fixed 锚定，支持试听、开通探测、批量检测与自定义 voice_id。
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
} from 'react';
import { createPortal } from 'react-dom';
import { SPEECH_VOICES_2, SPEECH_VOICES_3, type SpeechVoiceInfo } from '@cosyee/shared';
import { api } from '../../core/api';
import { previewVoice, stopPreview, subscribePreview, type PreviewState } from '../../core/speech/preview';
import { Icon } from '../icons/Icon';
import { viewportBounds } from '../layout/viewport';
import { probeKey, type ProbeClassification, type VoiceProbeEngine, type VoiceProbeMap } from './voiceProbe';
import './VoicePicker.css';

export type VoiceSlot = 'main' | 'backup';
type FilterId = 'all' | 'f' | 'm' | 'special';

const FILTERS: { id: FilterId; label: string }[] = [
  { id: 'all', label: '全部' },
  { id: 'f', label: '女声' },
  { id: 'm', label: '男声' },
  { id: 'special', label: '特色' },
];

const POP_WIDTH = 300;
const EDGE_GAP = 8;
const ANCHOR_GAP = 6;
const BATCH_CONCURRENCY = 2;

export function PreviewBars() {
  return (
    <span className="cz-sset__bars" aria-hidden="true">
      <i /><i /><i />
    </span>
  );
}

function matchesFilter(v: SpeechVoiceInfo, filter: FilterId): boolean {
  if (filter === 'all') return true;
  if (filter === 'f' || filter === 'm') return v.gender === filter;
  return v.group === 'role' || v.group === 'dialect' || v.group === 'en';
}

interface PopPos {
  top: number;
  left: number;
  width: number;
  maxHeight: number;
}

export interface VoicePickerProps {
  slot: VoiceSlot;
  anchorEl: HTMLElement;
  applied: string;
  appliedSpeed: number;
  probeMap: VoiceProbeMap;
  onProbeResult: (engine: VoiceProbeEngine, id: string, res: Awaited<ReturnType<typeof api.speechTest>>) => ProbeClassification;
  onApply: (id: string, speed: number) => void;
  onClose: () => void;
}

export function VoicePicker({
  slot,
  anchorEl,
  applied,
  appliedSpeed,
  probeMap,
  onProbeResult,
  onApply,
  onClose,
}: VoicePickerProps) {
  const engine: VoiceProbeEngine = slot === 'main' ? 'tts3' : 'tts2';
  const list = slot === 'main' ? SPEECH_VOICES_3 : SPEECH_VOICES_2;

  const popRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const batchAbortRef = useRef(false);

  const [pos, setPos] = useState<PopPos>({ top: 0, left: 0, width: POP_WIDTH, maxHeight: 420 });
  const [filter, setFilter] = useState<FilterId>('all');
  const [query, setQuery] = useState('');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [focusIdx, setFocusIdx] = useState<number>(-1);
  const [speed, setSpeed] = useState<number>(appliedSpeed);
  const [preview, setPreview] = useState<PreviewState>({ key: null, phase: 'idle' });
  const [banner, setBanner] = useState<string>('');
  const [batch, setBatch] = useState<{ done: number; total: number } | null>(null);

  // 自定义 voice_id
  const [customOpen, setCustomOpen] = useState(false);
  const [customId, setCustomId] = useState('');
  const [customBusy, setCustomBusy] = useState(false);
  const [customErr, setCustomErr] = useState('');

  // 订阅全局试听状态
  useEffect(() => subscribePreview(setPreview), []);

  // 关闭时停止批量探测与浮窗内启动的试听
  useEffect(() => {
    return () => {
      batchAbortRef.current = true;
      stopPreview();
    };
  }, []);

  const closeAndReturnFocus = useCallback(() => {
    onClose();
    window.setTimeout(() => anchorEl.focus(), 0);
  }, [anchorEl, onClose]);

  // 计算 fixed 坐标并按视口左右/上下夹紧
  const updatePos = useCallback(() => {
    if (!anchorEl.isConnected) {
      onClose();
      return;
    }
    const b = viewportBounds();
    const r = anchorEl.getBoundingClientRect();
    // 锚点滚出可视区时自动关闭
    if (r.bottom < b.top || r.top > b.bottom) {
      onClose();
      return;
    }
    const width = Math.min(POP_WIDTH, Math.max(220, b.right - b.left - EDGE_GAP * 2));
    const left = Math.max(b.left + EDGE_GAP, Math.min(r.left, b.right - width - EDGE_GAP));
    const spaceBelow = b.bottom - r.bottom - ANCHOR_GAP - EDGE_GAP;
    const spaceAbove = r.top - b.top - ANCHOR_GAP - EDGE_GAP;
    if (spaceBelow >= 240 || spaceBelow >= spaceAbove) {
      const maxHeight = Math.min(440, Math.max(180, spaceBelow));
      setPos({ top: r.bottom + ANCHOR_GAP, left, width, maxHeight });
    } else {
      const maxHeight = Math.min(440, Math.max(180, spaceAbove));
      setPos({ top: Math.max(b.top + EDGE_GAP, r.top - ANCHOR_GAP - maxHeight), left, width, maxHeight });
    }
  }, [anchorEl, onClose]);

  useLayoutEffect(() => {
    updatePos();
    const scrollHost = anchorEl.closest('.cz-ctx__body');
    const onScroll = () => updatePos();
    const onResize = () => updatePos();
    window.addEventListener('resize', onResize);
    window.visualViewport?.addEventListener('resize', onResize);
    scrollHost?.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      window.removeEventListener('resize', onResize);
      window.visualViewport?.removeEventListener('resize', onResize);
      scrollHost?.removeEventListener('scroll', onScroll);
    };
  }, [anchorEl, updatePos]);

  // 外部点击与 Esc 关闭
  useEffect(() => {
    const onPointerDown = (e: PointerEvent) => {
      const t = e.target as Node | null;
      if (!t) return;
      if (popRef.current?.contains(t) || anchorEl.contains(t)) return;
      closeAndReturnFocus();
    };
    const onKeyDown = (e: globalThis.KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        closeAndReturnFocus();
      }
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('keydown', onKeyDown, true);
    };
  }, [anchorEl, closeAndReturnFocus]);

  // 统计已确认可用数量
  const okCount = useMemo(
    () => list.reduce((n, v) => n + (probeMap[probeKey(engine, v.id)] === 'ok' ? 1 : 0), 0),
    [list, probeMap, engine],
  );

  // 筛选 + 当前使用音色置顶
  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    const filtered = list.filter((v) => {
      if (!matchesFilter(v, filter)) return false;
      if (!q) return true;
      return (
        v.name.toLowerCase().includes(q) ||
        v.desc.toLowerCase().includes(q) ||
        v.id.toLowerCase().includes(q)
      );
    });
    const appliedIdx = filtered.findIndex((v) => v.id === applied);
    if (appliedIdx > 0) {
      const copy = filtered.slice();
      const [item] = copy.splice(appliedIdx, 1);
      copy.unshift(item!);
      return copy;
    }
    return filtered;
  }, [list, filter, query, applied]);

  // 筛选结果里尚未知状态的音色
  const unknownInShown = useMemo(
    () => shown.filter((v) => !probeMap[probeKey(engine, v.id)]),
    [shown, probeMap, engine],
  );

  const pickRow = useCallback((id: string) => {
    setSelectedId((cur) => {
      if (cur === id) return cur;
      setSpeed(appliedSpeed);
      return id;
    });
  }, [appliedSpeed]);

  // 同步触发试听（音频解锁要求）
  const playRow = useCallback((v: SpeechVoiceInfo, rowSpeed: number) => {
    const k = `picker:${engine}:${v.id}`;
    if (preview.key === k && preview.phase !== 'idle') {
      stopPreview();
      return;
    }
    setBanner('');
    void previewVoice({ key: k, engine, voice: v.id, speed: rowSpeed }).then((res) => {
      const info = onProbeResult(engine, v.id, res);
      if (info.error) setBanner(info.error);
    });
  }, [engine, onProbeResult, preview.key, preview.phase]);

  // 批量检测当前筛选列表中的未知音色（并发 2，不播放声音）
  const toggleBatchProbe = () => {
    if (batch) {
      batchAbortRef.current = true;
      setBatch(null);
      return;
    }
    const queue = unknownInShown.slice();
    if (queue.length === 0) return;

    batchAbortRef.current = false;
    setBanner('');
    let done = 0;
    let cursor = 0;
    const total = queue.length;
    setBatch({ done: 0, total });

    const worker = async () => {
      while (!batchAbortRef.current) {
        const idx = cursor++;
        if (idx >= queue.length) break;
        const v = queue[idx]!;
        let res: Awaited<ReturnType<typeof api.speechTest>>;
        try {
          res = await api.speechTest({ engine, voice: v.id, speed: 1, text: '你好' });
        } catch (e) {
          res = {
            ok: false,
            provider: 'doubao',
            engine,
            code: 'other',
            error: e instanceof Error ? e.message : String(e),
          };
        }
        if (batchAbortRef.current) break;
        const info = onProbeResult(engine, v.id, res);
        done++;
        setBatch({ done, total });
        if (info.stopBatch) {
          batchAbortRef.current = true;
          setBanner(info.error || '检测已中止');
          break;
        }
      }
    };

    const workers = Array.from({ length: Math.min(BATCH_CONCURRENCY, queue.length) }, () => worker());
    void Promise.all(workers).finally(() => {
      setBatch(null);
    });
  };

  // 自定义 voice_id：应用前先试听探测一次
  const applyCustom = () => {
    const id = customId.trim();
    if (!id || customBusy) return;
    setCustomBusy(true);
    setCustomErr('');
    void previewVoice({ key: `picker:custom:${id}`, engine, voice: id, speed: appliedSpeed })
      .then((res) => {
        const info = onProbeResult(engine, id, res);
        if (res.ok && res.audio) {
          onApply(id, appliedSpeed);
          closeAndReturnFocus();
        } else {
          setCustomErr(info.error || '该音色不可用，未保存');
        }
      })
      .finally(() => setCustomBusy(false));
  };

  // 列表键盘导航：上下移动、Enter 展开、Space 试听
  const onListKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (shown.length === 0) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const next = e.key === 'ArrowDown'
        ? Math.min(shown.length - 1, focusIdx < 0 ? 0 : focusIdx + 1)
        : Math.max(0, focusIdx <= 0 ? 0 : focusIdx - 1);
      setFocusIdx(next);
      const rowEl = listRef.current?.querySelector<HTMLElement>(`[data-idx="${next}"]`);
      rowEl?.scrollIntoView({ block: 'nearest' });
    } else if (e.key === 'Enter' && focusIdx >= 0 && focusIdx < shown.length) {
      e.preventDefault();
      pickRow(shown[focusIdx]!.id);
    } else if (e.key === ' ' && focusIdx >= 0 && focusIdx < shown.length) {
      e.preventDefault();
      const v = shown[focusIdx]!;
      pickRow(v.id);
      playRow(v, selectedId === v.id ? speed : appliedSpeed);
    }
  };

  const pct = ((speed - 0.5) / 1.5) * 100;

  return createPortal(
    <div
      ref={popRef}
      className="cz-vp"
      role="dialog"
      aria-label={slot === 'main' ? '选择主音色' : '选择备用音色'}
      style={{ top: pos.top, left: pos.left, width: pos.width, maxHeight: pos.maxHeight }}
    >
      <div className="cz-vp__head">
        <div className="cz-vp__title">
          <span className="cz-vp__title-main">{slot === 'main' ? '主音色 · 豆包 3.0' : '备用音色 · 豆包 2.0'}</span>
          <span className="cz-vp__sub">内置 {list.length} 个 · 已确认可用 {okCount} 个</span>
        </div>
        <button
          type="button"
          className={`cz-vp__probe-btn${batch ? ' is-running' : ''}`}
          onClick={toggleBatchProbe}
          disabled={!batch && unknownInShown.length === 0}
          title={batch ? '停止检测' : unknownInShown.length === 0 ? '当前列表已全部检测' : `检测当前列表未探测的 ${unknownInShown.length} 个音色`}
        >
          {batch ? `停止 ${batch.done}/${batch.total}` : '检测全部'}
        </button>
        <button type="button" className="cz-vp__icon-btn" aria-label="关闭" onClick={closeAndReturnFocus}>
          <Icon name="close" size={14} />
        </button>
      </div>

      <div className="cz-vp__tools">
        <label className="cz-vp__search">
          <Icon name="search" size={13} />
          <input
            type="text"
            placeholder="搜索音色名、描述或 ID"
            value={query}
            aria-label="搜索音色"
            onChange={(e) => { setQuery(e.target.value); setFocusIdx(-1); }}
          />
          {query && (
            <button type="button" className="cz-vp__clear" aria-label="清空搜索" onClick={() => setQuery('')}>
              <Icon name="close" size={11} />
            </button>
          )}
        </label>
        <span className="cz-sset__seg cz-sset__seg--sm" role="radiogroup" aria-label="音色筛选">
          {FILTERS.map((f) => (
            <button
              key={f.id}
              type="button"
              role="radio"
              aria-checked={filter === f.id}
              className={filter === f.id ? 'is-on' : ''}
              onClick={() => { setFilter(f.id); setFocusIdx(-1); }}
            >
              {f.label}
            </button>
          ))}
        </span>
      </div>

      {banner && (
        <div className="cz-vp__banner" role="status">
          <span className="cz-sset__dot is-warn" aria-hidden="true" />
          <span>{banner}</span>
        </div>
      )}

      <div
        ref={listRef}
        className="cz-vp__list"
        role="listbox"
        aria-label="音色列表"
        tabIndex={0}
        onKeyDown={onListKeyDown}
      >
        {shown.map((v, idx) => {
          const isApplied = v.id === applied;
          const isSel = v.id === selectedId;
          const pKey = `picker:${engine}:${v.id}`;
          const isPlaying = preview.key === pKey && preview.phase === 'playing';
          const isLoading = preview.key === pKey && preview.phase === 'loading';
          const isBusy = isPlaying || isLoading;
          const probe = probeMap[probeKey(engine, v.id)];
          const isUnavail = probe === 'denied' || probe === 'not-found';
          const rowSpeed = isSel ? speed : appliedSpeed;

          return (
            <div
              key={v.id}
              data-idx={idx}
              className={`cz-vp__row${isSel ? ' is-sel' : ''}${isApplied ? ' is-applied' : ''}${isBusy ? ' is-play' : ''}${isUnavail ? ' is-unavail' : ''}${focusIdx === idx ? ' is-focus' : ''}`}
              role="option"
              aria-selected={isSel}
              onClick={() => { setFocusIdx(idx); pickRow(v.id); }}
            >
              <div className="cz-vp__main">
                <span className={`cz-vp__avatar is-${v.gender}`} aria-hidden="true">
                  {v.name.slice(0, 1)}
                </span>
                <span className="cz-vp__text">
                  <span className="cz-vp__name-line">
                    <span className="cz-vp__name">{v.name}</span>
                    {probe === 'ok' && <span className="cz-vp__ok-dot" title="已确认可用" aria-hidden="true" />}
                  </span>
                  <span className="cz-vp__desc">{v.desc}</span>
                </span>
                {isApplied ? (
                  <span className="cz-vp__using"><Icon name="check" size={12} />使用中</span>
                ) : isUnavail ? (
                  <span className="cz-vp__unavail">{probe === 'not-found' ? '不存在' : '未开通'}</span>
                ) : null}
                <button
                  type="button"
                  className="cz-vp__play"
                  aria-label={isBusy ? `停止试听 ${v.name}` : `试听 ${v.name}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    setFocusIdx(idx);
                    pickRow(v.id);
                    playRow(v, rowSpeed);
                  }}
                >
                  {isPlaying ? <PreviewBars /> : isLoading ? <span className="cz-sset__spin" aria-hidden="true" /> : <Icon name="play" size={11} />}
                </button>
              </div>
              {isSel && (
                <div className="cz-vp__more" onClick={(e) => e.stopPropagation()}>
                  <span className="cz-sset__range">
                    <input
                      type="range"
                      min={0.5}
                      max={2}
                      step={0.1}
                      value={speed}
                      aria-label="试听倍速"
                      aria-valuetext={`${speed.toFixed(1)} 倍`}
                      style={{ '--cz-sset-pct': `${pct}%` } as CSSProperties}
                      onChange={(e) => setSpeed(Math.round(Number(e.target.value) * 10) / 10)}
                    />
                    <span className="cz-sset__range-val">{speed.toFixed(1)}×</span>
                  </span>
                  <button
                    type="button"
                    className="cz-sset__btn is-primary"
                    disabled={isUnavail || (isApplied && Math.abs(speed - appliedSpeed) < 1e-6)}
                    onClick={() => {
                      onApply(v.id, speed);
                      closeAndReturnFocus();
                    }}
                  >
                    {isApplied ? '应用倍速' : '应用'}
                  </button>
                </div>
              )}
            </div>
          );
        })}
        {shown.length === 0 && (
          <p className="cz-vp__empty">没有匹配「{query}」的音色</p>
        )}
      </div>

      <div className="cz-vp__foot">
        {customOpen ? (
          <>
            <span className="cz-vp__custom">
              <input
                type="text"
                className="cz-vp__input"
                placeholder={slot === 'main' ? 'voice_id，如 multi_female_…' : 'speaker ID，如 zh_male_…'}
                value={customId}
                spellCheck={false}
                autoFocus
                aria-label="自定义 voice_id"
                onChange={(e) => { setCustomId(e.target.value); setCustomErr(''); }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') { e.preventDefault(); applyCustom(); }
                }}
              />
              <button
                type="button"
                className="cz-sset__btn"
                disabled={customBusy || !customId.trim()}
                onClick={applyCustom}
              >
                {customBusy ? '检测中…' : '应用'}
              </button>
            </span>
            {customErr && <p className="cz-vp__custom-err">{customErr}</p>}
          </>
        ) : (
          <button type="button" className="cz-sset__link" onClick={() => setCustomOpen(true)}>
            <Icon name="plus" size={12} />填写自定义 voice_id
          </button>
        )}
      </div>
    </div>,
    document.body,
  );
}
