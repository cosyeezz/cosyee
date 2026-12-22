import type { EngineDescriptor } from '@cosyee/shared';
import type { EngineId } from '../../core/api';
import { SegmentedControl, type SegmentedItem } from '../kit/SegmentedControl';
import { Text } from '../kit/Text';
import './DraftEnginePicker.css';

export const ENGINE_ITEMS = [
  { value: 'claude', label: 'Claude' },
  { value: 'agy', label: 'Agy' },
  { value: 'pi', label: 'Pi' },
  { value: 'codex', label: 'Codex' },
] as const;

/** 引擎目录；没有目录（新引擎未启用或服务端不支持）时不传，全部可选 */
export type EngineCatalog = readonly EngineDescriptor[];

const reasonOf = (engine: EngineDescriptor) => engine.reason || '暂不可用';

/** 目录里没有的引擎保持可选，由服务端决定能否启动。 */
export function engineItems(engines?: EngineCatalog): readonly SegmentedItem<EngineId>[] {
  if (!engines) return ENGINE_ITEMS;
  return ENGINE_ITEMS.map(({ value, label }) => {
    const engine = engines.find((item) => item.type === value);
    if (!engine) return { value, label };
    const title = engine.available ? engine.cliVersion && `${label} ${engine.cliVersion}` : reasonOf(engine);
    return { value, label: <span title={title || undefined}>{label}</span>, disabled: !engine.available };
  });
}

/** 不可用的引擎及原因 */
export function unavailableEngines(engines?: EngineCatalog) {
  return ENGINE_ITEMS.flatMap(({ value, label }) => {
    const engine = engines?.find((item) => item.type === value);
    return engine && !engine.available ? [{ value, label, reason: reasonOf(engine) }] : [];
  });
}

export function DraftEnginePicker({ value, onChange, engines }: {
  value: EngineId; onChange: (engine: EngineId) => void; engines?: EngineCatalog;
}) {
  const picker = <SegmentedControl size="sm" aria-label="会话引擎" items={engineItems(engines)} value={value} onChange={onChange} />;
  if (!engines) return picker;
  // 不替用户改选，只说明当前选中的为什么不能用；外层始终保留，切换时不重建选择器，键盘焦点不丢
  const selected = unavailableEngines(engines).find((item) => item.value === value);
  return (
    <div className="cz-draft-engine">
      {picker}
      {selected && <Text variant="caption" role="status" className="cz-draft-engine__reason" title={selected.reason}>{selected.reason}</Text>}
    </div>
  );
}
