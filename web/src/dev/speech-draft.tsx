// 上下文面板「语音」小节改版方向稿（布局 A：状态头 + 芯片），只做稿，不接正式组件：
// http://127.0.0.1:5273/?dev=speech-draft&theme=dark|light&list=ok|loading|error
// 两种质感：A1 稳重收束；A2 现代质感。音色芯片点开是自绘浮窗：云端音色列表、逐个试听、倍速、应用。
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { Icon } from '../ui/icons/Icon';
import './speech-draft.css';

type Gender = 'f' | 'm' | 'x';
interface Voice { id: string; name: string; desc: string; gender: Gender; model: '3.0' | '2.0' }

// 稿件占位数据，正式版从云端拉取
const VOICES3: Voice[] = [
  { id: 'v3_xiaohe', name: '小何', desc: '温和亲切', gender: 'f', model: '3.0' },
  { id: 'v3_cancan', name: '灿灿', desc: '活泼明亮', gender: 'f', model: '3.0' },
  { id: 'v3_taozi', name: '甜美桃子', desc: '甜美少女', gender: 'f', model: '3.0' },
  { id: 'v3_sufei', name: '魅力苏菲', desc: '知性成熟', gender: 'f', model: '3.0' },
  { id: 'v3_qingcang', name: '擎苍', desc: '浑厚旁白', gender: 'm', model: '3.0' },
  { id: 'v3_ruya', name: '儒雅青年', desc: '沉稳清朗', gender: 'm', model: '3.0' },
  { id: 'v3_kanye', name: '京腔侃爷', desc: '北京口音', gender: 'x', model: '3.0' },
  { id: 'v3_wanwan', name: '湾湾小何', desc: '台湾口音', gender: 'x', model: '3.0' },
];
const VOICES2: Voice[] = [
  { id: 'v2_sisi', name: '爽快思思', desc: '爽朗女声', gender: 'f', model: '2.0' },
  { id: 'v2_wennuan', name: '温暖阿虎', desc: '温暖男声', gender: 'm', model: '2.0' },
  { id: 'v2_shaonian', name: '少年梓辛', desc: '清亮少年', gender: 'm', model: '2.0' },
  { id: 'v2_linjia', name: '邻家女孩', desc: '自然口语', gender: 'f', model: '2.0' },
];

const FILTERS: { id: 'all' | Gender; label: string }[] = [
  { id: 'all', label: '全部' },
  { id: 'f', label: '女声' },
  { id: 'm', label: '男声' },
  { id: 'x', label: '特色' },
];

type Variant = 'a1' | 'a2';
type ListState = 'ok' | 'loading' | 'error';
type Slot = 'main' | 'backup';

function useTheme() {
  useLayoutEffect(() => {
    const t = new URLSearchParams(location.search).get('theme');
    if (t === 'dark' || t === 'light') document.documentElement.dataset.theme = t;
  }, []);
}

const pct = (v: number, min: number, max: number) => `${((v - min) / (max - min)) * 100}%`;

function Range({ value, min, max, step, label, onChange, unit }: {
  value: number; min: number; max: number; step: number; label: string; unit: (v: number) => string; onChange: (v: number) => void;
}) {
  return (
    <span className="sd-range">
      <input
        type="range" min={min} max={max} step={step} value={value} aria-label={label}
        style={{ '--sd-pct': pct(value, min, max) } as CSSProperties}
        onChange={(e) => onChange(Math.round(Number(e.target.value) * 10) / 10)}
      />
      <span className="sd-range__val">{unit(value)}</span>
    </span>
  );
}

/** 播放中的小波形（A2 用），A1 用方块停止图标 */
function Bars() {
  return <span className="sd-bars" aria-hidden="true"><i /><i /><i /></span>;
}

function VoicePicker({ variant, slot, applied, appliedSpeed, listState, onApply, onClose }: {
  variant: Variant; slot: Slot; applied: string; appliedSpeed: number; listState: ListState;
  onApply: (id: string, speed: number) => void; onClose: () => void;
}) {
  const list = slot === 'main' ? VOICES3 : VOICES2;
  const [filter, setFilter] = useState<'all' | Gender>('all');
  const [q, setQ] = useState('');
  const [sel, setSel] = useState<string | null>(null);
  const [speed, setSpeed] = useState(appliedSpeed);
  const [playing, setPlaying] = useState<string | null>(null);
  const [custom, setCustom] = useState(false);
  const timer = useRef<number>();

  const shown = useMemo(
    () => list.filter((v) => (filter === 'all' || v.gender === filter) && (!q || v.name.includes(q) || v.desc.includes(q))),
    [list, filter, q],
  );
  const play = (id: string) => {
    window.clearTimeout(timer.current);
    if (playing === id) { setPlaying(null); return; }
    setPlaying(id);
    timer.current = window.setTimeout(() => setPlaying(null), 2600 / speed);
  };
  useEffect(() => () => window.clearTimeout(timer.current), []);
  const pick = (id: string) => {
    if (sel === id) return;
    setSel(id);
    setSpeed(appliedSpeed);
  };

  return (
    <div className={`sd-pop sd-pop--${variant}`} role="dialog" aria-label={slot === 'main' ? '选择主音色' : '选择备用音色'}>
      <div className="sd-pop__head">
        <div className="sd-pop__title">
          <span>{slot === 'main' ? '主音色' : '备用音色'}</span>
          <span className="sd-pop__model">豆包 {slot === 'main' ? '3.0' : '2.0'} · {list.length} 个可用</span>
        </div>
        <button type="button" className="sd-icon-btn" title="重新拉取"><Icon name="refresh" size={14} /></button>
        <button type="button" className="sd-icon-btn" title="关闭" onClick={onClose}><Icon name="close" size={14} /></button>
      </div>
      <div className="sd-pop__tools">
        <label className="sd-search">
          <Icon name="search" size={13} />
          <input placeholder="搜索音色" value={q} onChange={(e) => setQ(e.target.value)} />
        </label>
        <span className="sd-seg sd-seg--sm" role="radiogroup" aria-label="筛选">
          {FILTERS.map((f) => (
            <button key={f.id} type="button" role="radio" aria-checked={filter === f.id} className={filter === f.id ? 'is-on' : ''} onClick={() => setFilter(f.id)}>
              {f.label}
            </button>
          ))}
        </span>
      </div>

      <div className="sd-pop__list" role="listbox" aria-label="音色">
        {listState === 'loading' && [0, 1, 2, 3].map((i) => (
          <div key={i} className="sd-vrow is-skel" aria-hidden="true"><span className="sd-play" /><span className="sd-skel" style={{ width: `${46 + i * 9}%` }} /></div>
        ))}
        {listState === 'error' && (
          <p className="sd-pop__err"><span className="sd-dot is-warn" />拉取云端音色失败，先显示内置清单<button type="button" className="sd-link">重试</button></p>
        )}
        {listState !== 'loading' && shown.map((v) => {
          const isApplied = v.id === applied;
          const isSel = v.id === sel;
          const isPlay = v.id === playing;
          return (
            <div
              key={v.id}
              className={`sd-vrow${isSel ? ' is-sel' : ''}${isApplied ? ' is-applied' : ''}${isPlay ? ' is-play' : ''}`}
              role="option" aria-selected={isSel}
              onClick={() => pick(v.id)}
            >
              <div className="sd-vrow__main">
                <button
                  type="button" className="sd-play" aria-label={isPlay ? `停止试听${v.name}` : `试听${v.name}`}
                  onClick={(e) => { e.stopPropagation(); pick(v.id); play(v.id); }}
                >
                  {isPlay ? (variant === 'a2' ? <Bars /> : <Icon name="stop" size={11} />) : <Icon name="play" size={11} />}
                </button>
                {variant === 'a2' && <span className={`sd-avatar is-${v.gender}`} aria-hidden="true">{v.name.slice(0, 1)}</span>}
                <span className="sd-vrow__text">
                  <span className="sd-vrow__name">{v.name}</span>
                  <span className="sd-vrow__desc">{v.desc}</span>
                </span>
                {isApplied && <span className="sd-vrow__using"><Icon name="check" size={12} />使用中</span>}
              </div>
              {isSel && (
                <div className="sd-vrow__more" onClick={(e) => e.stopPropagation()}>
                  {variant === 'a1' ? (
                    <Range value={speed} min={0.5} max={2} step={0.1} label="试听倍速" unit={(s) => `${s.toFixed(1)}×`} onChange={setSpeed} />
                  ) : (
                    <span className="sd-seg sd-seg--speed" role="radiogroup" aria-label="倍速">
                      {[0.8, 1, 1.2, 1.5, 2].map((s) => (
                        <button key={s} type="button" role="radio" aria-checked={speed === s} className={speed === s ? 'is-on' : ''} onClick={() => setSpeed(s)}>
                          {s}×
                        </button>
                      ))}
                    </span>
                  )}
                  <button
                    type="button" className="sd-btn is-primary"
                    disabled={isApplied && speed === appliedSpeed}
                    onClick={() => { onApply(v.id, speed); onClose(); }}
                  >
                    {isApplied ? '应用倍速' : '应用'}
                  </button>
                </div>
              )}
            </div>
          );
        })}
        {listState === 'ok' && shown.length === 0 && <p className="sd-pop__empty">没有匹配「{q}」的音色</p>}
      </div>

      <div className="sd-pop__foot">
        {custom ? (
          <span className="sd-custom">
            <input className="sd-input" placeholder={slot === 'main' ? 'voice_id，如 multi_female_…' : 'speaker ID，如 zh_male_…'} autoFocus />
            <button type="button" className="sd-btn">应用</button>
          </span>
        ) : (
          <button type="button" className="sd-link" onClick={() => setCustom(true)}><Icon name="plus" size={12} />填写自定义 voice_id</button>
        )}
      </div>
    </div>
  );
}

function Chip({ children, off, onClick, title, active }: { children: React.ReactNode; off?: boolean; onClick?: () => void; title?: string; active?: boolean }) {
  return (
    <button type="button" className={`sd-chip${off ? ' is-off' : ' is-on'}${active ? ' is-active' : ''}`} title={title} onClick={onClick}>
      {children}
    </button>
  );
}

function Draft({ variant, listState, initialOpen }: { variant: Variant; listState: ListState; initialOpen: Slot | null }) {
  const [provider, setProvider] = useState<'doubao' | 'local'>('doubao');
  const [main, setMain] = useState('v3_xiaohe');
  const [backup, setBackup] = useState('v2_sisi');
  const [speed, setSpeed] = useState(1);
  const [wait, setWait] = useState(3);
  const [open, setOpen] = useState<Slot | null>(initialOpen);
  const [previewing, setPreviewing] = useState(false);
  const mainV = VOICES3.find((v) => v.id === main)!;
  const backV = VOICES2.find((v) => v.id === backup)!;

  const preview = () => { setPreviewing(true); window.setTimeout(() => setPreviewing(false), 2200); };

  return (
    <div className={`sd sd--${variant}`}>
      {/* 折叠头（照现有样式示意） */}
      <div className="sd-fold">
        <span className="sd-fold__ico"><Icon name="volume" size={14} /></span>
        <span className="sd-fold__title">语音</span>
        <span className="sd-fold__chip">豆包 3.0 · {mainV.name}</span>
      </div>

      {/* 状态头 */}
      <div className="sd-hero">
        <div className="sd-hero__top">
          <span className="sd-hero__big">{provider === 'doubao' ? <>豆包 <em>3.0</em></> : '本机'}</span>
          <span className="sd-seg" role="radiogroup" aria-label="语音服务">
            {(['doubao', 'local'] as const).map((p) => (
              <button key={p} type="button" role="radio" aria-checked={provider === p} className={provider === p ? 'is-on' : ''} onClick={() => setProvider(p)}>
                {p === 'doubao' ? '豆包' : '本机'}
              </button>
            ))}
          </span>
        </div>
        <div className="sd-hero__meta">
          <span className="sd-dot is-ok" />
          <span>云端正常</span>
          <span className="sd-sep">·</span>
          <span className="sd-mono">····dc20</span>
          <button type="button" className="sd-link">更换</button>
          <span className="sd-grow" />
          <button type="button" className="sd-link">用量<Icon name="chevron-right" size={12} /></button>
        </div>
      </div>

      {/* 朗读 */}
      <section className="sd-group">
        <h4 className="sd-label">朗读</h4>
        <div className="sd-voices">
          <div className="sd-anchor">
            <Chip active={open === 'main'} onClick={() => setOpen(open === 'main' ? null : 'main')} title="主音色（豆包 3.0）">
              <span className="sd-dot is-ok" />
              <span className="sd-chip__tag">主</span>
              {mainV.name}
              <Icon name="chevron-down" size={12} />
            </Chip>
          </div>
          <div className="sd-anchor">
            <Chip active={open === 'backup'} onClick={() => setOpen(open === 'backup' ? null : 'backup')} title="备用音色（豆包 2.0，3.0 额度停用时使用）">
              <span className="sd-chip__tag">备</span>
              <span className="sd-chip__dim">{backV.name}</span>
              <Icon name="chevron-down" size={12} />
            </Chip>
          </div>
        </div>
        {open && (
          <VoicePicker
            key={open}
            variant={variant}
            slot={open}
            applied={open === 'main' ? main : backup}
            appliedSpeed={speed}
            listState={listState}
            onApply={(id, s) => { (open === 'main' ? setMain : setBackup)(id); setSpeed(s); }}
            onClose={() => setOpen(null)}
          />
        )}
        <div className="sd-row">
          <span className="sd-row__label">语速</span>
          <Range value={speed} min={0.5} max={2} step={0.1} label="语速" unit={(s) => `${s.toFixed(1)}×`} onChange={setSpeed} />
          <button type="button" className={`sd-btn${previewing ? ' is-busy' : ''}`} onClick={preview} title="用当前音色和语速读一句">
            {previewing ? <Bars /> : <Icon name="play" size={11} />}试听
          </button>
        </div>
      </section>

      {/* 发音词典 */}
      <section className="sd-group">
        <h4 className="sd-label">发音词典<span className="sd-label__note">仅 3.0</span></h4>
        <div className="sd-chips">
          <Chip>Cosyee<span className="sd-arrow">→</span><span className="sd-chip__dim">扣西</span></Chip>
          <Chip>npm<span className="sd-arrow">→</span><span className="sd-chip__dim">N P M</span></Chip>
          <Chip off><Icon name="plus" size={12} />添加</Chip>
        </div>
      </section>

      {/* 识别 */}
      <section className="sd-group">
        <h4 className="sd-label">识别</h4>
        <div className="sd-row" title="通话时说完一句后再等多久才发给模型">
          <span className="sd-row__label">说完后等待</span>
          <Range value={wait} min={0.5} max={5} step={0.5} label="说完后等待" unit={(s) => `${s.toFixed(1)} 秒`} onChange={setWait} />
        </div>
        <div className="sd-sublabel">热词</div>
        <div className="sd-chips">
          <Chip>Cosyee</Chip>
          <Chip>项目专有名词</Chip>
          <Chip off><Icon name="plus" size={12} />添加</Chip>
          <Chip off title="内置：Cosyee，Claude，GitHub，TypeScript，JavaScript，React，Vite，npm">内置 8 个</Chip>
        </div>
      </section>
    </div>
  );
}

export default function SpeechDraft() {
  useTheme();
  const p = new URLSearchParams(location.search);
  const listState = (p.get('list') as ListState) || 'ok';
  const openParam = p.get('open');
  const initialOpen: Slot | null = openParam === 'none' ? null : openParam === 'backup' ? 'backup' : 'main';
  return (
    <div className="sd-page">
      <div className="sd-cols" data-block="drafts">
        <div className="sd-col" data-block="a1">
          <p className="sd-col__title">A1 · 稳重收束</p>
          <Draft variant="a1" listState={listState} initialOpen={initialOpen} />
        </div>
        <div className="sd-col" data-block="a2">
          <p className="sd-col__title">A2 · 现代质感</p>
          <Draft variant="a2" listState={listState} initialOpen={initialOpen} />
        </div>
      </div>
    </div>
  );
}
