import { MAIN_ENGINE_IDS, type EngineDescriptor } from '@cosyee/shared';
import type { EngineId } from '../../core/api';
import { ENGINE_NAME } from '../../core/engineNames';
import { EngineIcon } from '../../engine/EngineDisplay';
import { Select, type SelectSize } from '../kit/Select';
import { Text } from '../kit/Text';
import './DraftEnginePicker.css';

/** 引擎目录；没读到时不传 */
export type EngineCatalog = readonly EngineDescriptor[];

export interface EngineOption {
  value: EngineId;
  label: string;
  title?: string;
  /** 不能选的原因；有值就是不可用 */
  reason?: string;
}

/** 七种主代理及能否使用。没读到目录时都可选，由服务端决定能否启动。 */
export function engineOptions(engines?: EngineCatalog): EngineOption[] {
  return MAIN_ENGINE_IDS.map((value) => {
    const label = ENGINE_NAME[value];
    const engine = engines?.find((item) => item.type === value);
    if (!engine) return { value, label, ...(engines && { reason: '当前服务不支持' }) };
    return engine.available
      ? { value, label, title: `${label} ${engine.cliVersion ?? '版本待检查'}` }
      : { value, label, reason: engine.reason || '暂不可用' };
  });
}

/** 不替用户改选，只说明当前选中的为什么不能用；其他不可用的在下拉里各自写明。 */
export function DraftEnginePicker({ value, onChange, engines, className, size = 'sm' }: {
  value: EngineId; onChange: (engine: EngineId) => void; engines?: EngineCatalog; className?: string; size?: SelectSize;
}) {
  const options = engineOptions(engines);
  const selected = options.find((item) => item.value === value);
  return (
    <div className={`cz-draft-engine${className ? ` ${className}` : ''}`}>
      <Select
        size={size}
        aria-label="会话引擎"
        value={value}
        onValueChange={onChange}
        options={options.map(({ reason, ...item }) => ({ ...item, disabled: !!reason }))}
        renderValue={() => selected && (
          <span className="cz-draft-engine__name"><EngineIcon icon={value} /><span>{selected.label}</span></span>
        )}
        renderOption={(item) => {
          const reason = options.find((x) => x.value === item.value)?.reason;
          return (
            <span className="cz-draft-engine__option">
              <EngineIcon icon={item.value} />
              <span>
                {item.label}
                {reason && <span className="cz-draft-engine__why">{reason}</span>}
              </span>
            </span>
          );
        }}
      />
      {selected?.reason && (
        <Text variant="caption" role="status" className="cz-draft-engine__reason" title={selected.reason}>{selected.reason}</Text>
      )}
    </div>
  );
}
