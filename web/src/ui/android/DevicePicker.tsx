// 「新建设备」的机型选择：手机 / 折叠屏 / 平板分段，品牌筛选，搜索，列表里直接标尺寸、分辨率和模拟器密度。
// 机型数据来自服务端 state.presets（server/src/android/devices.json 展开），折叠屏的内屏、外屏各是一个选项。

import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import type { AndroidDeviceKind, AndroidPreset } from '@cosyee/shared';
import { Chip, ScrollArea, SegmentedControl, TextField } from '../kit';
import { Icon } from '../icons/Icon';
import './DevicePicker.css';

const KINDS: { value: AndroidDeviceKind; label: string }[] = [
  { value: 'phone', label: '手机' },
  { value: 'foldable', label: '折叠屏' },
  { value: 'tablet', label: '平板' },
];
const ALL = '全部';

const kindOf = (p: AndroidPreset): AndroidDeviceKind => p.kind ?? 'phone';
const titleOf = (p: AndroidPreset): string => {
  const base = p.model ?? p.name;
  return p.kind === 'foldable' && p.screen ? `${base} · ${p.screen}` : base;
};
const specOf = (p: AndroidPreset): string =>
  `${p.inches ? `${p.inches}″ · ` : ''}${p.width}×${p.height}`;

function matches(p: AndroidPreset, q: string): boolean {
  const hay = `${p.brand ?? ''} ${p.model ?? ''} ${p.name} ${p.screen ?? ''} ${p.width}x${p.height} ${p.width}×${p.height}`.toLowerCase();
  return q.split(/\s+/).every((w) => hay.includes(w));
}

export interface DevicePickerProps {
  presets: AndroidPreset[];
  value: string;
  onChange: (id: string) => void;
}

export function DevicePicker({ presets, value, onChange }: DevicePickerProps) {
  const selected = presets.find((p) => p.id === value);
  const [kind, setKind] = useState<AndroidDeviceKind>(selected ? kindOf(selected) : 'phone');
  const [brand, setBrand] = useState(ALL);
  const [query, setQuery] = useState('');
  const listRef = useRef<HTMLDivElement>(null);

  const kinds = useMemo(() => KINDS.filter((k) => presets.some((p) => kindOf(p) === k.value)), [presets]);
  const brands = useMemo(() => {
    const seen: string[] = [];
    for (const p of presets) if (kindOf(p) === kind && p.brand && !seen.includes(p.brand)) seen.push(p.brand);
    return seen;
  }, [presets, kind]);
  const q = query.trim().toLowerCase();
  // 搜索时跨分段、跨品牌找
  const shown = useMemo(
    () =>
      q
        ? presets.filter((p) => matches(p, q))
        : presets.filter((p) => kindOf(p) === kind && (brand === ALL || p.brand === brand)),
    [presets, q, kind, brand],
  );
  const grouped = useMemo(() => {
    const out: { brand: string; items: AndroidPreset[] }[] = [];
    for (const p of shown) {
      const b = p.brand ?? '其他';
      const last = out[out.length - 1];
      if (last?.brand === b) last.items.push(p);
      else out.push({ brand: b, items: [p] });
    }
    return out;
  }, [shown]);
  const showHeads = q !== '' || brand === ALL;

  // 打开时把已选项滚到可见处
  useEffect(() => {
    const el = listRef.current?.querySelector<HTMLElement>('[aria-checked="true"]');
    el?.scrollIntoView?.({ block: 'nearest' });
  }, []);

  const pickKind = (k: AndroidDeviceKind) => {
    setKind(k);
    setBrand(ALL);
  };

  const focusRow = (id: string) => {
    listRef.current?.querySelector<HTMLElement>(`[data-id="${CSS.escape(id)}"]`)?.focus();
  };

  // 列表只占一个 Tab 位，上下键在行之间移动并选中
  const onListKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key) || shown.length === 0) return;
    e.preventDefault();
    const i = shown.findIndex((p) => p.id === value);
    const next =
      e.key === 'Home' ? 0
        : e.key === 'End' ? shown.length - 1
          : e.key === 'ArrowDown' ? Math.min(shown.length - 1, i + 1)
            : Math.max(0, i < 0 ? 0 : i - 1);
    const p = shown[next]!;
    onChange(p.id);
    requestAnimationFrame(() => focusRow(p.id));
  };

  const tabStop = shown.some((p) => p.id === value) ? value : shown[0]?.id;

  return (
    <div className="cz-dp">
      <div className="cz-dp__bar">
        {kinds.length > 1 && (
          <SegmentedControl size="sm" items={kinds} value={kind} onChange={pickKind} aria-label="设备类型" disabled={q !== ''} />
        )}
        <TextField
          size="sm"
          className="cz-dp__search"
          type="search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            // 在表单里回车会直接提交新建，这里改成选中第一个结果
            if (e.key === 'Enter') {
              e.preventDefault();
              if (shown[0]) onChange(shown[0].id);
            }
          }}
          placeholder="搜索型号或分辨率"
          aria-label="搜索机型"
          prefix={<Icon name="search" size={13} />}
          spellCheck={false}
        />
      </div>
      {!q && brands.length > 1 && (
        <ScrollArea axis="x" className="cz-dp__brands" role="group" aria-label="品牌">
          {[ALL, ...brands].map((b) => (
            <Chip key={b} size="sm" selected={brand === b} onClick={() => setBrand(b)}>{b}</Chip>
          ))}
        </ScrollArea>
      )}
      <ScrollArea ref={listRef} className="cz-dp__list" role="radiogroup" aria-label="机型" onKeyDown={onListKey}>
        {grouped.length === 0 && <div className="cz-dp__empty">没有匹配的机型</div>}
        {grouped.map((g) => (
          <div key={g.brand} className="cz-dp__group">
            {showHeads && <div className="cz-dp__head" aria-hidden="true">{g.brand}</div>}
            {g.items.map((p) => (
              <button
                key={p.id}
                type="button"
                role="radio"
                data-id={p.id}
                aria-checked={p.id === value}
                tabIndex={p.id === tabStop ? 0 : -1}
                className={`ui-list__item cz-dp__row${p.id === value ? ' is-selected' : ''}`}
                title={`${p.name} · ${p.width}×${p.height}${p.ppi ? ` · ${p.ppi}ppi` : ''} · 模拟器密度 ${p.density}${p.year ? ` · ${p.year} 年` : ''}`}
                onClick={() => onChange(p.id)}
              >
                <span className="ui-list__text">{titleOf(p)}</span>
                <span className="ui-list__meta">{specOf(p)}</span>
              </button>
            ))}
          </div>
        ))}
      </ScrollArea>
      {selected && (
        <div className="cz-dp__sel" aria-live="polite">
          已选 <b>{titleOf(selected)}</b>
          <span>
            {specOf(selected)}
            {selected.ppi ? ` · ${selected.ppi}ppi` : ''} · 密度 {selected.density}
          </span>
        </div>
      )}
    </div>
  );
}
