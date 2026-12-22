/** A name is a label, not an identity or authorization. All ids are minted by the host. */
export type CapabilityKind = 'tool' | 'skill';
export type CapabilityMode = 'resident' | 'deferred' | 'manual' | 'disabled';
export type CapabilityRange = 'builtin' | 'global' | 'project' | 'session';
export type CapabilityOrigin = 'host' | 'builtin' | 'shared' | 'mcp' | 'native';
export type CapabilityAccess = 'read' | 'write' | 'control';
export type CapabilityRoute = 'native' | 'sdk' | 'host' | 'document' | 'unmanaged';
export interface CapabilityDriver {
  enumerate: boolean;
  register: boolean;
  withdraw: boolean;
  activate: boolean;
  nativeLoading: boolean;
  visibility: boolean;
}
export interface CapabilityDefinition {
  id: string;
  version: string;
  name: string;
  description: string;
  kind: CapabilityKind;
  origin: CapabilityOrigin;
  range: CapabilityRange;
  provider?: string;
  category: string;
  permission: CapabilityAccess;
}
export type CapabilityLimit = 'disabled' | 'manual' | 'plan' | 'scope' | 'policy' | 'missing'
  | 'uncontrolled' | 'restart' | 'unconfirmed' | 'collision';
export interface CapabilityFacts {
  allowed: boolean;
  /** The host explicitly admits this item into the current automatic discovery index. */
  searchable: boolean;
  registered: boolean | null;
  visible: boolean | null;
  callable: boolean | null;
  reason?: CapabilityLimit;
  route: CapabilityRoute;
  driver: CapabilityDriver;
  effectiveFromTurn?: number;
}
/** A scoped restriction must not be confused with a global default or a driver receipt. */
export interface SkillPolicyView {
  global: import('../protocol.js').SkillMode;
  /** Policy in this project and account, after hard restrictions. */
  mode: CapabilityMode;
  /** Saved scoped selection, including a dormant one when globally disabled. */
  override?: CapabilityMode;
  block?: 'global' | 'collision' | 'policy';
  /** An imported or replaced shared entry cannot inherit positive access from the global name alone. */
  manualDefault?: true;
  /** Opaque revision for an explicit global on action. Only valid for this account, session and document. */
  selection?: string;
}
export interface SharedSkillSelection {
  session: string;
  targets: Record<string,string>;
}
export interface CapabilityItem extends CapabilityDefinition {
  skillPolicy?: SkillPolicyView;
  mode: CapabilityMode;
  locked?: boolean;
  /** Empty or absent means that this is a report-only entry. */
  supportedModes?: CapabilityMode[];
  keywords: string[];
  keywordSource: 'manual' | 'auxiliary' | 'recent' | 'local' | 'none';
  facts: CapabilityFacts;
}
export interface CapabilityHit {
  id: string;
  kind: CapabilityKind;
  name: string;
  description: string;
  provider?: string;
  use: string;
}
export type CapabilityStage = 'search' | 'hit' | 'load' | 'waiting' | 'running'
  | 'cancel-requested' | 'success' | 'denied' | 'error' | 'timeout' | 'cancelled';
export interface CapabilityActivity {
  correlation: string;
  capabilityId?: string;
  kind?: CapabilityKind;
  name?: string;
  stage: CapabilityStage;
  elapsedMs: number;
  at: number;
  count?: number;
  reason?: CapabilityLimit | 'invalid' | 'stale' | 'failed' | 'interrupted' | 'duplicate';
  sideEffectsPossible?: true;
  /** Execution ended, but its payload was withheld after cancellation or a policy change. */
  resultWithheld?: true;
}
export type SkillSyncState = 'new' | 'equal' | 'source-changed' | 'local-changed' | 'conflict'
  | 'source-missing' | 'invalid' | 'native-only';
export interface SkillScanRow {
  id: string;
  name: string;
  agent: string;
  range: 'global' | 'project';
  state: SkillSyncState;
  revision: string;
  source: string;
  target: string;
  note?: string;
  files: number;
  bytes: number;
  changes: { path: string; change: 'add' | 'update' | 'remove' }[];
  /** A conflicting row may only be replaced after a new, explicit selection. */
  requiresChoice: boolean;
}
export interface SkillSyncSelection {
  id: string;
  revision: string;
  choice?: 'replace' | 'keep';
}
export interface SkillSyncResult {
  id: string;
  outcome: 'installed' | 'updated' | 'skipped' | 'conflict' | 'stale' | 'failed';
  note?: string;
}
export interface CapabilityPreferences {
  summaryBudget: number;
  /** No traffic leaves the environment unless explicitly enabled for this scope. */
  allowDecision: boolean;
  allowAuxiliary: boolean;
  allowRecent: boolean;
}
export interface CapabilityOverview {
  revision: string;
  items: CapabilityItem[];
  events: CapabilityActivity[];
  settings: CapabilityPreferences;
  /** Opaque version ties consent to the actual account, endpoint and model shown. */
  consentVersion: string;
  destinations: { decision?: string; auxiliary?: string; recent?: string };
  summary: { text: string; estimatedTokens: number; measuredTokens: number | null };
  limitations: string[];
}
export interface CapabilityEdit {
  revision: string;
  id: string;
  /** Only for managed skills, null removes the scoped override without changing global settings. */
  mode?: CapabilityMode | null;
  /** null explicitly restores automatic keywords. */
  keywords?: string[] | null;
}
export interface CapabilitySettingsInput extends CapabilityPreferences {
  revision: string;
  consentVersion: string;
}
export interface CapabilityQuery {
  query: string;
  type?: 'tool' | 'skill' | 'all';
  limit?: number;
}
export interface CapabilityMatches {
  method: 'decision' | 'bm25';
  /** No private data or service errors are returned. */
  fallback?: 'private' | 'unavailable';
  hits: CapabilityHit[];
}
export type DecisionProtocol = 'jev' | 'gemini' | 'decision2' | 'compatible';
export type DecisionQuestion = { id: string; instructions: string } & (
  | { type: 'binary' }
  | { type: 'choice'; choices: Record<string, string> }
  | { type: 'score'; levels: string[] }
);
export interface DecisionInput {
  state: string | Record<string, unknown>;
  questions: DecisionQuestion[];
}
export type DecisionAnswer = {
  id: string;
  confidence?: number;
} & (
  | { type: 'binary'; value: boolean; probability?: number }
  | { type: 'choice'; value: string; probabilities?: Record<string, number> }
  | { type: 'score'; value: number; probabilities?: number[] }
);
export interface DecisionOutput {
  answers: DecisionAnswer[];
  usage?: { input?: number; output?: number };
}
export type DecisionBusiness = 'discovery' | 'categories' | 'candidates';
export interface DecisionEndpoint {
  id: string;
  label: string;
  protocol: DecisionProtocol;
  /** Full endpoint, so a private deployment need not have the public base path. */
  url: string;
  auth: 'none' | 'bearer' | 'api-key' | 'google';
  model: string;
  timeoutMs: number;
  threshold: number;
  configured: boolean;
  /** For display only. Incoming values must never select a storage backend. */
  credentialStorage?: 'local-vault' | 'memory';
}
export interface DecisionStatus {
  requests: number; succeeded: number; failed: number;
  input: number | null; output: number | null;
  lastAt?: number; latencyMs?: number;
  health: 'unknown' | 'ok' | 'timeout' | 'invalid' | 'unavailable' | 'unauthorized';
}
export interface DecisionRegistryView {
  /** Storage for a newly entered credential. A pending vault never falls back to plaintext. */
  credentialMode?: 'local-vault' | 'memory' | 'locked';
  /** The original registry is unavailable. No outbound evaluation or replacement writes are permitted. */
  storageError?: true;
  revision: string;
  endpoints: DecisionEndpoint[];
  defaults: { default?: string } & Partial<Record<DecisionBusiness, string>>;
  status: Record<string, DecisionStatus>;
}
