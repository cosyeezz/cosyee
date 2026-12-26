import { AGENT_HOST_TOOL_NAMES } from '../engine/tools/registry.js';

export const agentNames = AGENT_HOST_TOOL_NAMES;
export type AgentName = typeof agentNames[number];
export type AgentMode = 'delegate' | 'independent';

/** One authorized combination. Host order is preference order within a type and machine. */
export interface AgentRoute {
  type: string;
  detail: string;
  machine: string;
  engine: string;
  model: string;
  effort: string;
  account: string;
  /** Remaining quota label for display. Hosts should supply explicit exhaustion for nonnumeric labels. */
  quota: string | null;
  quotaExhausted?: boolean;
  disabled?: boolean;
  active: number;
  capacity: number;
  modes: readonly AgentMode[];
  skills: readonly string[];
}
export interface AgentScope {
  sessionId: string;
  accountId: string;
  projectId: string;
  role: string;
  revision: string;
}
export interface AgentAccess extends AgentScope {
  subagent: boolean;
  plan: boolean;
  enabled: readonly AgentName[];
  local: string;
  cwd: string;
  defaultType: string;
  routes: readonly AgentRoute[];
}
export interface AgentInvocation {
  toolUseId: string;
  signal: AbortSignal;
  subagent?: boolean;
}
export interface AgentStart {
  description: string;
  message: string;
  mode: AgentMode;
  /** Host-only session_send scheduling; deliver exactly once through the existing mailbox. */
  firstMessageMode?: 'steer' | 'queue';
  route: AgentRoute;
  /** Absent only for the destination's shared workspace. */
  cwd?: string;
  skills: string[];
}
export interface AgentTarget {
  sessionId: string;
  relation: AgentMode;
  /** Canonical destination from the current relation. Omission means local. */
  machine?: string;
  /** Opaque relation/execution version, checked again on commit. */
  version: string;
  running: boolean;
}
export interface AgentContext extends AgentInvocation { access: AgentAccess }
/** Session-bound host. current includes live policy; authorize checks the individual turn.
 * Mutators must atomically recheck grants, workspace, relation and version before committing.
 * read returns only authorized terminal pages; no progress lookup or polling. */
export interface AgentPorts {
  current(): AgentAccess | undefined;
  authorize(name: AgentName, ctx: AgentContext): boolean;
  start(request: AgentStart, ctx: AgentContext): Promise<{
    sessionId: string; taskId?: string; attemptId?: string; messageId?: string;
  }>;
  target(sessionId: string, ctx: AgentContext, destinationMachine?: string): AgentTarget | undefined;
  append(target: AgentTarget, message: string, mode: 'steer' | 'queue', ctx: AgentContext): Promise<{ messageId: string }>;
  cancel(target: AgentTarget, ctx: AgentContext): Promise<boolean | { requested: boolean; partialResultId?: string }>;
  read(resultId: string, offset: number, ctx: AgentContext): Promise<{
    resultId: string; terminal: true; text: string; nextOffset?: number;
  } | undefined>;
}
export type AgentRender = (name: AgentName, field: string | undefined, fallback: string) => string;
