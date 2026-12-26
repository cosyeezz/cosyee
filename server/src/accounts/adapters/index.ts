import type { AccountKind } from '@cosyee/shared';
import type { AccountAdapter } from '../types.js';
import { createAgyAdapter, type AgyAdapterDeps } from './agy.js';
import { createApiAdapter, createClaudeAdapter, type ApiAdapterDeps, type ClaudeAdapterDeps } from './claude.js';
import { createCodebuddyAdapter, type CodebuddyAdapterDeps } from './codebuddy.js';
import { createCodexAdapter, type CodexAdapterDeps } from './codex.js';
import { createDshAdapter, type DshAdapterDeps } from './dsh.js';
import { createKiroAdapter, type KiroAdapterDeps } from './kiro.js';
import { createPiAdapter, type PiAdapterDeps } from './pi.js';

export { createClaudeAdapter, createApiAdapter, type ClaudeAdapterDeps, type ApiAdapterDeps } from './claude.js';
export { createKiroAdapter, type KiroAdapterDeps } from './kiro.js';
export { createAgyAdapter, type AgyAdapterDeps } from './agy.js';
export { createCodexAdapter, type CodexAdapterDeps } from './codex.js';
export { createPiAdapter, type PiAdapterDeps } from './pi.js';
export { createCodebuddyAdapter, type CodebuddyAdapterDeps } from './codebuddy.js';
export { createDshAdapter, type DshAdapterDeps } from './dsh.js';

export interface DefaultAdaptersDeps {
  claude: ClaudeAdapterDeps;
  api: ApiAdapterDeps;
  kiro: KiroAdapterDeps;
  agy: AgyAdapterDeps;
  codex: CodexAdapterDeps;
  pi: PiAdapterDeps;
  codebuddy: CodebuddyAdapterDeps;
  dsh: DshAdapterDeps;
}

export function createDefaultAdapters(deps: DefaultAdaptersDeps): Record<AccountKind, AccountAdapter> {
  return {
    claude: createClaudeAdapter(deps.claude),
    api: createApiAdapter(deps.api),
    kiro: createKiroAdapter(deps.kiro),
    agy: createAgyAdapter(deps.agy),
    codex: createCodexAdapter(deps.codex),
    pi: createPiAdapter(deps.pi),
    codebuddy: createCodebuddyAdapter(deps.codebuddy),
    dsh: createDshAdapter(deps.dsh),
  };
}
