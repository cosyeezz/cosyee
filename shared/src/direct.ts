/** Server-managed, pair-scoped direct optimization. Never includes executable instructions. */
export interface DirectJob {
  id: string;
  peer: string;
  phase: 'check' | 'probe' | 'apply' | 'ai' | 'verify' | 'done' | 'failed' | 'cancelled';
  message: string;
  beforeMs?: number;
  afterMs?: number;
  saved?: boolean;
  steps: string[];
  updatedAt: number;
}

export interface DirectExperience {
  id: string;
  peer: string;
  title: string;
  enabled: boolean;
  successes: number;
  failures: number;
  updatedAt: number;
  /** Reference only: not safe to replay automatically. */
  manual: boolean;
}
