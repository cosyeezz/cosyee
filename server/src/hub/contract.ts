/** 管家任务内部契约。Actor 来自宿主登记，不能从模型或 HTTP 请求体反序列化。 */
export type Role = 'analyst' | 'architect';
export type Actor = { role: Role; sessionId: string } | { role: 'user' };
export type Phase = 'analysis' | 'intent' | 'design' | 'review' | 'build' | 'acceptance' | 'delivery' | 'merging' | 'merged' | 'abandoned';
export interface Baseline {
  goal: string;
  criteria: string[];
  scope: string[];
  simpleFix: boolean;
  singleModule: boolean;
  unchangedContract: boolean;
  rationale: string;
}
export interface Artifact { ref: string; digest: string }
export interface Proposal { version: number; requirement: number; artifact: Artifact; wiring: string[] }
export interface Evidence {
  criterion: string;
  wiring: string;
  environment: string;
  method: string;
  result: 'pass' | 'fail' | 'untested';
  log: Artifact;
}
export interface Delivery {
  version: number;
  requirement: number;
  contract: number;
  commit: string;
  base: string;
  summary: string;
  evidence: Evidence[];
  risks: string[];
  choices: string[];
}
export interface Decision {
  key: string;
  kind: 'behavior' | 'data' | 'cost' | 'reduction' | 'conflict';
  question: string;
  options: { id: string; label: string; effect: string }[];
  answer?: string;
}
export interface HubTask {
  id: number;
  revision: number;
  workspaceId: string;
  original: string;
  owners: Record<Role, string>;
  phase: Phase;
  updatedAt: number;
  requirement: number;
  contract: number;
  submission: number;
  baseline?: Baseline;
  intentKey?: string;
  decisions: Decision[];
  /** 重分析留存旧决定索引，不继承旧答。 */
  pendingChecks?: Pick<Decision, 'key' | 'kind'>[];
  proposal?: Proposal;
  reviewed?: Proposal;
  delivery?: Delivery;
  deliveryKey?: string;
  approved?: Delivery;
  mergeCommit?: string;
}
export type Command =
  | { type: 'supplement'; text: string }
  | { type: 'baseline'; baseline: Baseline; decisionChecks?: { key: string; reason: string; replacement: string | null }[] }
  | { type: 'intent'; key: string; correction?: string }
  | { type: 'ask'; decision: Omit<Decision, 'answer' | 'key'> }
  | { type: 'decide'; key: string; optionId: string }
  | { type: 'propose'; artifact: Artifact; wiring: string[] }
  | { type: 'review'; proposal: Proposal; pass: boolean; reason: string }
  | { type: 'expand'; reason: string }
  | { type: 'submit'; delivery: Delivery }
  | { type: 'accept'; version: number; pass: boolean; reason: string }
  | { type: 'deliver'; key: string; op: 'merge' | 'revise' | 'abandon'; text?: string };
export interface Notice { to: Role; text: string }
export interface Change { task: HubTask; notices: Notice[] }
export interface Operation {
  id: string;
  fingerprint: string;
  actor: Actor;
  at: number;
  /** 宿主核验的原信 ID，处理回执与本次命令同事务落盘。 */
  handledLetterId?: string;
}
export interface Letter extends Notice {
  id: string;
  taskId: number;
  revision: number;
  sessionId: string;
  state: 'pending' | 'unknown' | 'accepted' | 'handled' | 'cancelled';
}
/** 合并终证只能由持久账本在同一事务中追加，不是用户或模型可以提交的 Command。 */
export type MergeFact = { approvalRevision: number } & (
  | { type: 'merged'; commit: string }
  | { type: 'mergeStale' }
);
export type MergeOperation = Pick<Operation, 'id' | 'at' | 'fingerprint'> & {
  actor: { role: 'mergeHost' };
  handledLetterId?: never;
};
export interface JournalEntry { taskId: number; revision: number; operation: Operation | MergeOperation; event: unknown; task: HubTask }
export interface TaskStore {
  /** 同一事务登记双负责人、建单日志和唯一分析员首信，不启动架构师。 */
  create(op: Operation, workspaceId: string, original: string): HubTask;
  commit(op: Operation, expected: number, event: unknown, change: Change): HubTask;
  /** 同义重放返回原操作版本；HTTP 始终另取最新快照，不回退显示。 */
  replay(id: string, fingerprint: string): HubTask | undefined;
  get(id: number): HubTask | undefined;
  bySession(sessionId: string): HubTask | undefined;
  history(id: number): JournalEntry[];
  snapshot(): { revision: number; tasks: HubTask[]; entries: JournalEntry[] };
  letters(id: number): Letter[];
  unsettled(): Letter[];
  mark(id: string, from: Letter['state'], to: Letter['state']): boolean;
  close(): void;
}
export class HubError extends Error {
  constructor(readonly status: 400 | 403 | 409 | 503, message: string) { super(message); }
}
