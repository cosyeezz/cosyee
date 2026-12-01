// EntityPreview 通用纯函数：来源标签、时间格式化、本会话调用明细提取、工具定义拆分。
import type { SkillMode, ToolStep, Turn } from '@cosyee/shared';
import { COSYEE_TOOL_PREFIX, DELEGATE_TOOL, isCosyeeTool, toolLabel } from '../../core/reducer/util';
import type { IconName } from '../icons/Icon';

export interface SkillModeMeta {
  mode: SkillMode;
  label: string;
  hint: string;
  icon: IconName;
}

export const SKILL_MODES_META: readonly SkillModeMeta[] = [
  { mode: 'on', label: '开', hint: '模型能看到，会按需自动调用', icon: 'skill-on' },
  { mode: 'user-invocable-only', label: '手动', hint: '模型看不到，只能输入 /名字 手动调用（不占上下文）', icon: 'skill-manual' },
  { mode: 'off', label: '关', hint: '模型和 / 菜单都看不到', icon: 'skill-off' },
];

export const isBuiltinAppSkill = (name: string): boolean => name.startsWith('cosyee:');

export function skillSourceLabel(name: string, source: string | null | undefined, cliBuiltin = false): string {
  if (isBuiltinAppSkill(name) || source === 'builtin') return '内置';
  if (cliBuiltin) return 'CLI 自带';
  switch (source) {
    case 'userSettings':
    case 'user':
      return '用户';
    case 'projectSettings':
    case 'project':
      return '项目';
    case 'plugin':
      return '插件';
    case 'syncedSkills':
    case 'synced':
    case 'cloud':
      return '云端';
    case 'bundled':
    case 'cli':
    case 'builtin-cli':
      return 'CLI 自带';
    default:
      return source ? source : '未知';
  }
}

export function formatRelativeTime(ms: number, now = Date.now()): string {
  if (!ms || !Number.isFinite(ms)) return '时间未知';
  const diff = now - ms;
  if (diff < 0) return '刚刚';
  const sec = Math.floor(diff / 1000);
  if (sec < 45) return '刚刚';
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min} 分钟前`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr} 小时前`;
  const day = Math.floor(hr / 24);
  if (day < 30) return `${day} 天前`;
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export function formatClockTime(ms: number): string {
  if (!ms || !Number.isFinite(ms)) return '--:--';
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`;
}

export interface SessionCallItem {
  id: string;
  at: number;
  summary: string;
  isError: boolean;
  subagent: boolean;
  via?: 'model' | 'user' | 'sub';
}

const AGENT_NAMES = new Set(['Agent', 'Task']);

function matchToolName(stepName: string, targetName: string): boolean {
  if (stepName === targetName) return true;
  if (AGENT_NAMES.has(targetName) && AGENT_NAMES.has(stepName)) return true;
  return false;
}

function summarizeToolStep(step: ToolStep): string {
  if (step.summary && step.summary.trim()) return step.summary.trim();
  if (step.input && typeof step.input === 'object') {
    const entries = Object.entries(step.input as Record<string, unknown>)
      .filter(([, v]) => v !== undefined && v !== null && v !== '')
      .slice(0, 3)
      .map(([k, v]) => {
        const s = typeof v === 'string' ? v : JSON.stringify(v);
        return `${k}: ${s.length > 48 ? s.slice(0, 48) + '…' : s}`;
      });
    if (entries.length > 0) return entries.join(' · ');
  }
  return '（无参数摘要）';
}

export function extractSessionToolCalls(turns: readonly Turn[] | undefined, name: string): SessionCallItem[] {
  const out: SessionCallItem[] = [];
  if (!turns?.length) return out;
  for (const t of turns) {
    for (const s of t.steps) {
      if (s.kind === 'tool' && matchToolName(s.name, name)) {
        out.push({
          id: `${t.id}:${s.id}`,
          at: t.startedAt,
          summary: summarizeToolStep(s),
          isError: s.result?.isError === true,
          subagent: false,
        });
      }
    }
    for (const run of t.subagents) {
      const isDelegate = run.delegate === true;
      const dispatchName = isDelegate ? DELEGATE_TOOL : 'Agent';
      if (matchToolName(dispatchName, name)) {
        out.push({
          id: `${t.id}:sub:${run.toolUseId}`,
          at: t.startedAt,
          summary: run.title || run.subagentType || '派发子智能体',
          isError: run.status === 'error' || run.turn.status === 'error',
          subagent: false,
        });
      }
      if (isDelegate) continue;
      for (const s of run.turn.steps) {
        if (s.kind === 'tool' && matchToolName(s.name, name)) {
          out.push({
            id: `${t.id}:sub:${run.toolUseId}:${s.id}`,
            at: run.turn.startedAt || t.startedAt,
            summary: summarizeToolStep(s),
            isError: s.result?.isError === true,
            subagent: true,
          });
        }
      }
    }
  }
  return out.reverse();
}

const baseOf = (name: string): string => name.slice(name.lastIndexOf(':') + 1);

function matchSkillName(loadedName: string, targetName: string): boolean {
  if (!loadedName) return false;
  if (loadedName === targetName) return true;
  if (targetName.includes(':') && loadedName === baseOf(targetName)) return true;
  return false;
}

export function extractSessionSkillCalls(turns: readonly Turn[] | undefined, name: string): SessionCallItem[] {
  const out: SessionCallItem[] = [];
  if (!turns?.length) return out;
  for (const t of turns) {
    for (let i = 0; i < (t.skills ?? []).length; i++) {
      const sk = t.skills![i]!;
      if (!matchSkillName(sk.name, name)) continue;
      out.push({
        id: `${t.id}:sk:${i}`,
        at: t.startedAt,
        summary: sk.args?.trim() || (sk.source === 'user' ? `/${sk.name}` : '模型自动调用'),
        isError: sk.status === 'error',
        subagent: false,
        via: sk.source,
      });
    }
    for (const run of t.subagents) {
      for (let i = 0; i < (run.turn.skills ?? []).length; i++) {
        const sk = run.turn.skills![i]!;
        if (!matchSkillName(sk.name, name)) continue;
        out.push({
          id: `${t.id}:sub:${run.toolUseId}:sk:${i}`,
          at: run.turn.startedAt || t.startedAt,
          summary: sk.args?.trim() || '子智能体调用',
          isError: sk.status === 'error',
          subagent: true,
          via: 'sub',
        });
      }
    }
  }
  return out.reverse();
}

export interface ParsedToolDef {
  desc: string;
  schema: Record<string, unknown> | null;
  rawSchema: string | null;
}

const SCHEMA_MARKER = '\n\ninput_schema: ';

export function splitToolDescription(raw: string | undefined): ParsedToolDef {
  if (!raw) return { desc: '', schema: null, rawSchema: null };
  const idx = raw.indexOf(SCHEMA_MARKER);
  if (idx < 0) return { desc: raw.trim(), schema: null, rawSchema: null };
  const desc = raw.slice(0, idx).trim();
  const rawSchema = raw.slice(idx + SCHEMA_MARKER.length).trim();
  try {
    const parsed = JSON.parse(rawSchema);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return { desc, schema: parsed as Record<string, unknown>, rawSchema };
    }
  } catch {
    // 非法 JSON 时退回原始文本
  }
  return { desc, schema: null, rawSchema };
}

export function parseMcpToolName(name: string): { server: string; tool: string } | null {
  const m = /^mcp__(.+?)__(.+)$/.exec(name);
  if (!m) return null;
  return { server: m[1]!, tool: m[2]! };
}

export function toolGroupLabel(name: string): string {
  if (isCosyeeTool(name)) return '应用自带';
  const mcp = parseMcpToolName(name);
  if (mcp) return `MCP · ${mcp.server}`;
  return '内置';
}

export function genericToolPurposeZh(name: string): string {
  if (isCosyeeTool(name)) return `应用自带工具 ${toolLabel(name)}。`;
  const mcp = parseMcpToolName(name);
  if (mcp) return `MCP 服务器「${mcp.server}」提供的工具 ${mcp.tool}。`;
  return `CLI 内置工具 ${name}，停用后模型将无法调用。`;
}

export { COSYEE_TOOL_PREFIX, DELEGATE_TOOL, isCosyeeTool, toolLabel };
