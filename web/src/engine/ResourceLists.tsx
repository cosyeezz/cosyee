import { useState, type ReactNode } from 'react';
import { SKILL_MODES, type EngineSkillInfo, type EngineToolInfo, type SkillMode, type ToolPolicy } from '@cosyee/shared';
import { Badge, Button, Chip, Row, SegmentedControl, Stack, Switch, Text, TextField } from '../ui/kit';
import './engine.css';

const pageSize = 30;

function ResourceList<T extends EngineToolInfo | EngineSkillInfo>({ items, name, render }: {
  items: T[];
  name: string;
  render: (item: T) => ReactNode;
}) {
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(0);
  const query = search.trim().toLowerCase();
  const matches = query
    ? items.filter((item) => [item.name, item.id, item.description].some((s) => s?.toLowerCase().includes(query)))
    : items;
  const pages = Math.ceil(matches.length / pageSize);
  const index = Math.max(0, Math.min(page, pages - 1));
  const hint = `搜索${name}`;
  return (
    <Stack gap="3">
      {items.length > pageSize && (
        <TextField
          type="search" size="sm" aria-label={hint} placeholder={hint} value={search}
          onChange={(ev) => { setSearch(ev.target.value); setPage(0); }}
        />
      )}
      {!matches.length && <Text variant="caption" tone="muted">{query ? '没有匹配项' : `暂无${name}`}</Text>}
      {matches.slice(index * pageSize, (index + 1) * pageSize).map(render)}
      {pages > 1 && (
        <Row gap="2" justify="end">
          <Button size="sm" disabled={!index} onClick={() => setPage(index - 1)}>上一页</Button>
          <Text variant="caption">{index + 1} / {pages}</Text>
          <Button size="sm" disabled={index + 1 === pages} onClick={() => setPage(index + 1)}>下一页</Button>
        </Row>
      )}
    </Stack>
  );
}

export function ReadOnlyWarning({ readOnly, tools }: { readOnly?: boolean; tools: EngineToolInfo[] }) {
  if (!readOnly || !tools.some((t) => t.category === 'shell' && (t.enabled || t.visible))) return null;
  return (
    <Text role="note" variant="caption">
      <Badge variant="warn">注意</Badge> 只读智能体仍可执行命令，可能通过命令写入文件。
    </Text>
  );
}

const categories = new Map([
  ['ask', '提问'], ['plan', '计划'], ['shell', '执行命令'], ['edit', '编辑'], ['read', '读取'],
  ['web', '联网'], ['agent', '智能体'], ['task', '任务'], ['other', '其他'],
]);
const toolSources = { builtin: '内置', mcp: 'MCP', cosyee: 'Cosyee' };

function toggle(list: string[] = [], id: string, include: boolean) {
  return include ? [...new Set([...list, id])] : list.filter((item) => item !== id);
}

export function ToolPanel({ tools, policy, disabled, onChange }: {
  tools: EngineToolInfo[];
  policy: ToolPolicy;
  disabled?: boolean;
  onChange: (policy: ToolPolicy) => void;
}) {
  const blocked = new Set(policy.disableCategories);
  const groups = new Set([...tools.map((t) => t.category), ...blocked]);
  const locked = new Set(tools.filter((t) => t.locked).map((t) => t.category));
  return (
    <Stack gap="3">
      <Row justify="between" gap="2">
        <Text variant="title">工具</Text>
        <Badge>已启用 {tools.filter((t) => t.enabled).length} / {tools.length}</Badge>
      </Row>
      {groups.size > 0 && (
        <Row gap="1" role="group" aria-label="按类别允许工具">
          {Array.from(groups, (category) => (
            <Chip
              key={category} size="sm" selected={!blocked.has(category)}
              disabled={disabled || (locked.has(category) && !blocked.has(category))}
              onClick={() => onChange({ ...policy, disableCategories: toggle(policy.disableCategories, category, !blocked.has(category)) })}
            >
              {categories.get(category) ?? category}
            </Chip>
          ))}
        </Row>
      )}
      {policy.only && <Text variant="caption">仅允许白名单中的工具，单独启用会将该工具加入白名单。</Text>}
      <ResourceList items={tools} name="工具" render={(tool) => {
        const groupDisabled = blocked.has(tool.category);
        const visibility = tool.visible == null ? '可见性未知' : tool.visible ? '模型可见' : '模型不可见';
        const source = tool.server || toolSources[tool.source];
        return (
          <Row key={tool.id} gap="2" justify="between" className="engine-entry">
            <div>
              <Text>{tool.name}</Text>
              <Text variant="caption" tone="muted">
                {[source, visibility, tool.locked || (groupDisabled && '类别已禁用')].filter(Boolean).join(' · ')}
              </Text>
              {tool.description && <Text variant="caption" tone="muted">{tool.description}</Text>}
            </div>
            <Switch
              aria-label={tool.name} checked={tool.enabled} disabled={disabled || !!tool.locked || groupDisabled}
              onCheckedChange={(enabled) => onChange({
                ...policy,
                ...(enabled && policy.only && { only: toggle(policy.only, tool.id, true) }),
                disable: toggle(policy.disable, tool.id, !enabled),
              })}
            />
          </Row>
        );
      }} />
    </Stack>
  );
}

const skillLabels: Record<SkillMode, string> = { on: '打开', 'user-invocable-only': '手动', off: '关闭' };
const modes = SKILL_MODES.map((value) => ({ value, label: skillLabels[value] }));
const skillSources = { cosyee: '内置', user: '用户', project: '项目', plugin: '插件' };

export function SkillPanel({ skills, disabled, onChange }: {
  skills: EngineSkillInfo[];
  disabled?: boolean;
  onChange: (id: string, mode: SkillMode) => void;
}) {
  return (
    <Stack gap="3">
      <Row justify="between" gap="2">
        <Text variant="title">Skill</Text>
        <Badge>{skills.length} 项</Badge>
      </Row>
      <Text variant="caption" tone="muted">打开时模型可自行使用，手动时仅点名加载，关闭后点名也不加载。</Text>
      <ResourceList items={skills} name="Skill" render={(skill) => (
        <Row key={skill.id} gap="2" justify="between" className="engine-entry">
          <div>
            <Text>{skill.name}</Text>
            <Text variant="caption" tone="muted">
              {[skillSources[skill.source], skill.description].filter(Boolean).join(' · ')}
            </Text>
          </div>
          <SegmentedControl
            size="sm" aria-label={skill.name} value={skill.mode} items={modes}
            disabled={disabled} onChange={(mode) => onChange(skill.id, mode)}
          />
        </Row>
      )} />
    </Stack>
  );
}
