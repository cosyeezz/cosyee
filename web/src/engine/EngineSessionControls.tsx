import type {
  ConfigField, ConfigureSession, EngineDescriptor, EngineSessionState, EngineSessionView,
} from '@cosyee/shared';
import { Icon } from '../ui/icons/Icon';
import { IconButton, Row, Stack, Text } from '../ui/kit';
import { engineApi } from './client';
import { fieldStatus, useEngineSave } from './configuration';
import { canUse, EgressStatus, EngineCapabilities, EngineIdentity } from './EngineDisplay';
import { EngineModelPicker, LoadFailure, selectedModel, type ModelSelection } from './EnginePickers';
import { useEngineModels } from './queries';

interface Props {
  engines: readonly EngineDescriptor[];
  view: EngineSessionView;
  /** 收到首份快照后传入；此前沿用会话视图，不显示状态初始值中的直连。 */
  state?: EngineSessionState;
}

export function EngineSessionControls(props: Props) {
  const { account, sessionId } = props.view.info;
  return <SessionFields key={JSON.stringify([sessionId, account])} {...props} />;
}

function SessionFields({ engines, view: { info, capabilities }, state }: Props) {
  const { account, sessionId } = info;
  const { machine, type, accountId } = account;
  const engine = engines.find((e) => e.machine === machine && e.type === type);
  const editable = engine?.available && canUse(capabilities, 'models');
  const models = useEngineModels(editable ? type : undefined, machine, accountId);
  const model = state?.settings.model ?? info.model;
  const effort = state?.settings.effort !== undefined ? state.settings.effort : info.effort;
  const { pending, feedback, save } = useEngineSave();

  function change(next: ModelSelection) {
    // 控件显示已生效值。排队中的设置只报告生效时机，等 settings 事件更新。
    const target = next.model;
    const changingModel = target !== undefined && target !== model;
    const fields: ConfigField[] = changingModel
      ? next.effort === undefined ? ['model'] : ['model', 'effort']
      : ['effort'];
    const patch: ConfigureSession = changingModel
      ? { model: target, ...(next.effort === undefined ? {} : { effort: next.effort }) }
      : { effort: next.effort ?? null };
    void save(async (signal) => {
      const result = await engineApi.configure(sessionId, patch, { machine }, signal);
      const failed = fields.find((field) => result.fields[field]?.error);
      if (failed) return fieldStatus(result, failed);
      return fieldStatus(result, fields.find((field) => result.fields[field]) ?? fields[0]);
    });
  }

  return (
    <Stack gap="3" className="engine-wrap">
      <Row justify="between" gap="2">
        <EngineIdentity engine={engine} fallback={type} />
        {editable && (
          <IconButton size="sm" aria-label="刷新模型" disabled={pending || models.loading} onClick={models.reload}>
            <Icon name="refresh" size={14} />
          </IconButton>
        )}
      </Row>
      <EgressStatus egress={state?.egress ?? info.egress} />
      {engine && !engine.available && <Text variant="caption">{engine.reason || '引擎不可用'}</Text>}
      {models.error && <LoadFailure message={models.error} retry={models.reload} />}
      {models.data ? (
        <EngineModelPicker
          capabilities={capabilities} models={models.data} value={{ model, effort }}
          onChange={change} disabled={pending || models.loading}
        />
      ) : <Text variant="caption">{model || (models.loading ? '正在读取模型…' : '模型未知')}</Text>}
      {feedback}
      <EngineCapabilities capabilities={capabilities} model={selectedModel(models.data ?? [], model)} />
    </Stack>
  );
}
