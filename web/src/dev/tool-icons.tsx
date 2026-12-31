// 工具图标总览：内置工具 → 图标（含原先落到 tool-generic 兜底、这次补齐的）
// http://127.0.0.1:5173/?dev=tool-icons&theme=dark|light
import { useLayoutEffect } from 'react';
import { Icon } from '../ui/icons/Icon';
import { toolIconName } from '../ui/flow/toolIcon';

const GROUPS: [string, string[]][] = [
  ['交互', ['AskUserQuestion', 'SetGoal']],
  ['文件与代码', ['LS', 'LSP']],
  ['后台命令', ['BashOutput', 'KillShell', 'Monitor', 'Sleep']],
  ['子代理与协作', ['mcp__cosyee__AgentStart', 'mcp__cosyee__AgentList', 'mcp__cosyee__AgentAppend', 'mcp__cosyee__AgentCancel', 'mcp__cosyee__AgentResult', 'Workflow', 'TeamCreate']],
  ['skill / 插件', ['SlashCommand', 'ListSkills', 'SearchSkills', 'ListPlugins']],
  ['MCP', ['WaitForMcpServers', 'McpTaskCheck', 'ListMcpResourcesTool', 'ReadMcpResourceTool']],
  ['和你沟通', ['SendUserMessage', 'SendUserFile', 'SendFeedback', 'EndConversation']],
  ['定时与通知', ['CronCreate', 'RemoteTrigger', 'ScheduleWakeup', 'PushNotification', 'FetchInboxMessage']],
  ['工作区与云端', ['EnterWorktree', 'Projects', 'SendToProject', 'Artifact', 'ArtifactComments', 'ArtifactData', 'ClaudeDesign']],
  ['审查与引导', ['ReportFindings', 'OfferChromeSetup', 'ShareOnboardingGuide', 'ShowOnboardingRolePicker', 'Config']],
  ['兜底（未知工具）', ['CustomProbe']],
];

export default function ToolIcons() {
  useLayoutEffect(() => {
    const t = new URLSearchParams(location.search).get('theme');
    if (t === 'dark' || t === 'light') document.documentElement.dataset.theme = t;
  }, []);
  return (
    <div id="sheet" style={{ padding: 24, background: 'var(--bg)', color: 'var(--text)', font: '13px/1.4 var(--font-sans, sans-serif)', width: 960 }}>
      {GROUPS.map(([title, names]) => (
        <section key={title} style={{ marginBottom: 14 }}>
          <div style={{ color: 'var(--text-3, var(--muted))', fontSize: 12, marginBottom: 6 }}>{title}</div>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
            {names.map((n) => (
              <div
                key={n}
                style={{ display: 'flex', alignItems: 'center', gap: 10, width: 300, padding: '8px 10px', borderRadius: 10, border: '1px solid var(--border, rgba(127,127,127,.25))' }}
              >
                <Icon name={toolIconName(n)} size={16} />
                <Icon name={toolIconName(n)} size={24} />
                <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{n}</span>
                <span style={{ marginLeft: 'auto', opacity: 0.5, fontSize: 11 }}>{toolIconName(n)}</span>
              </div>
            ))}
          </div>
        </section>
      ))}
    </div>
  );
}
