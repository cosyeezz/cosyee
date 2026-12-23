import { useCallback, useState } from 'react';
import type {
  CapabilityDecl, EngineScopeQuery, EngineType, ResourcePolicy,
} from '@cosyee/shared';
import { Stack, Text } from '../ui/kit';
import { engineApi } from './client';
import { fieldStatus, useEngineSave } from './configuration';
import { canUse } from './EngineDisplay';
import { LoadFailure, NotRunning } from './LoadFailure';
import { useEngineQuery } from './queries';
import { ReadOnlyWarning, SkillPanel, ToolPanel } from './ResourceLists';

interface Props {
  type: EngineType;
  capabilities: readonly CapabilityDecl[];
  scope: EngineScopeQuery;
  /** 传 {} 表示确认本会话沿用引擎默认值。旧会话覆盖未知时，不能重写整个 tools。 */
  sessionPolicy?: ResourcePolicy;
  onSessionPolicyChange?: (policy: ResourcePolicy) => void;
  readOnly?: boolean;
  /** 只列举资源，不读取或写入引擎策略。与编辑类工具被禁用无关。 */
  listOnly?: boolean;
}

export function EngineResourcePanel(props: Props) {
  const { machine, accountId, sessionId, cwd } = props.scope;
  return <Resources key={JSON.stringify([machine, props.type, accountId, sessionId, cwd])} {...props} />;
}

function Resources({ type, capabilities, scope, sessionPolicy, onSessionPolicyChange, readOnly, listOnly }: Props) {
  const { machine, accountId, sessionId, cwd } = scope;
  const showTools = canUse(capabilities, 'tools');
  const showSkills = canUse(capabilities, 'skills');
  const loadPolicy = useCallback((signal: AbortSignal) => engineApi.policy(type, { machine }, signal), [type, machine]);
  const loadTools = useCallback((signal: AbortSignal) =>
    engineApi.tools(type, { machine, accountId, sessionId, cwd }, signal), [type, machine, accountId, sessionId, cwd]);
  const loadSkills = useCallback((signal: AbortSignal) =>
    engineApi.skills(type, { machine, accountId, sessionId, cwd }, signal), [type, machine, accountId, sessionId, cwd]);

  const tools = useEngineQuery(showTools ? loadTools : null);
  const skills = useEngineQuery(showSkills ? loadSkills : null);
  const needsDefaults = sessionId
    ? showTools && sessionPolicy !== undefined && !sessionPolicy.tools
    : !listOnly && (showTools || showSkills);
  const defaults = useEngineQuery(needsDefaults ? loadPolicy : null);
  const [saved, setSaved] = useState<ResourcePolicy>();
  const policy = saved ?? (sessionId ? sessionPolicy : defaults.data);
  const toolPolicy = policy?.tools ?? defaults.data?.tools ?? {};
  const { save, pending, feedback } = useEngineSave();

  function write(field: 'tools' | 'skills', patch: ResourcePolicy) {
    if (listOnly) return;
    void save(async (signal) => {
      const next = { ...policy, ...patch };
      if (patch.skills) next.skills = { ...policy?.skills, ...patch.skills };
      let message: string;
      if (sessionId) {
        const result = await engineApi.configure(sessionId, { resources: patch }, { machine }, signal);
        message = fieldStatus(result, field);
        if (signal.aborted) return message;
        if (policy) {
          setSaved(next);
          onSessionPolicyChange?.(next);
        }
      } else {
        const updated = await engineApi.setPolicy(type, next, { machine }, signal);
        message = '已保存引擎默认设置';
        if (signal.aborted) return message;
        setSaved(updated);
      }
      // 以引擎重新列举的实际状态为准，不能从执行拦截推断模型可见性。
      (field === 'tools' ? tools : skills).reload();
      return message;
    });
  }

  // 只有带会话的查询才可能是会话没在运行；引擎默认读不到仍是错误
  const closed = sessionId ? [tools, skills].filter((query) => query.closed) : [];

  if (!showTools && !showSkills) return null;
  return (
    <Stack gap="4" className="engine-wrap">
      {feedback}
      {defaults.error && <LoadFailure label="引擎默认设置" message={defaults.error} retry={defaults.reload} />}
      {closed.length > 0 && (
        <NotRunning
          message="会话未启动或已结束，暂时读不到工具和 Skill"
          refresh={() => closed.forEach((query) => query.reload())}
        />
      )}
      {tools.error && !closed.includes(tools) && <LoadFailure label="工具" message={tools.error} retry={tools.reload} />}
      {tools.data && (
        <>
          <ReadOnlyWarning
            tools={tools.data}
            readOnly={readOnly || toolPolicy.disableCategories?.includes('edit')}
          />
          {sessionId && !policy && <Text variant="caption">未取得会话的工具策略，暂时只能查看。</Text>}
          <ToolPanel
            tools={tools.data} policy={toolPolicy}
            disabled={listOnly || pending || !policy || defaults.loading || !!defaults.error || tools.loading}
            onChange={(tools) => write('tools', { tools })}
          />
        </>
      )}
      {skills.error && !closed.includes(skills) && <LoadFailure label="Skill " message={skills.error} retry={skills.reload} />}
      {skills.data && (
        <SkillPanel
          skills={skills.data} disabled={listOnly || pending || (!sessionId && !policy) || skills.loading}
          onChange={(id, mode) => write('skills', { skills: { [id]: mode } })}
        />
      )}
      {(tools.loading || skills.loading) && <Text role="status" variant="caption">正在读取资源…</Text>}
    </Stack>
  );
}
