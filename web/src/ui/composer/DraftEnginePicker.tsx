import type { EngineId } from '../../core/api';
import { SegmentedControl } from '../kit/SegmentedControl';

export const ENGINE_ITEMS = [
  { value: 'claude', label: 'Claude' },
  { value: 'agy', label: 'Agy' },
  { value: 'pi', label: 'Pi' },
  { value: 'codex', label: 'Codex' },
] as const;

export function DraftEnginePicker({ value, onChange }: { value: EngineId; onChange: (engine: EngineId) => void }) {
  return <SegmentedControl size="sm" aria-label="会话引擎" items={ENGINE_ITEMS} value={value} onChange={onChange} />;
}
