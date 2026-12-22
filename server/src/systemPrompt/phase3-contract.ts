import type { MainPromptOptions, DelegatePromptOptions } from './assemble.js';
import type { bridgePromptParts } from './runtime.js';

export type Builtin = 'base' | 'main' | 'sub' | 'tool' | 'parameter' | 'skill' | 'compact' | 'handoff' | 'message' | 'notification' | 'decision' | 'auxiliary';
export type Category = Builtin | `custom:${string}` | `common:${string}`;
export type ExternalSource = 'backend' | 'project' | 'user' | 'memory' | 'mcp' | 'skill';
export type Scope = 'global' | 'engine' | 'model' | 'project' | 'session';
export interface TemplateKey { category: Category; scope: Scope; id: string }
export interface Change { mode: 'inherit' | 'replace' | 'append' | 'disable'; text?: string }
export interface ToolText { name: string; description: string; inputSchema: Record<string, unknown> }
export interface Context {
  session: string; project: string; engine: string; model: string;
  time?: string; state?: string;
  use?: 'compact' | 'handoff' | 'message' | 'notification' | 'decision' | 'auxiliary' | `custom:${string}`;
  decision?: import('@cosyee/shared').DecisionInput;
  auxiliary?: { task:'translate' | 'title' | 'keywords'; content:string };
}
export type PromptRequest = Context & (
  | { role: 'main'; options?: Partial<Pick<MainPromptOptions, 'planMode' | 'intentTools' | 'delegate' | 'caveman' | 'peer' | 'global' | 'report'>>; bridge?: Parameters<typeof bridgePromptParts>[0] }
  | { role: 'sub'; options: DelegatePromptOptions }
);
/** 每次由可信夹具重新授权；null 拒绝。桥接仅注入离线替身，不能读取磁盘技能。 */
export interface PromptDeps {
  /** Trusted host validates session ownership and safe boundaries. Strict mode disables body snapshots. */
  host?: {
    permit(request: PromptRequest, boundary: Boundary | null): boolean;
    release(session: string): boolean;
  };
  authorize: (request: PromptRequest) => null | { tools: readonly ToolText[]; skills?: readonly string[];
    /** 仅来源类别，不收路径或原文。授权代次变化使旧静态配置失效。 */
    sources?: readonly ExternalSource[]; revision?: string;
  };
  /** 仅合成夹具显式开启；正文去重存于同一内存库，随服务关闭释放。 */
  syntheticSnapshots?: true;
  bridge?: typeof bridgePromptParts;
}
export type Boundary = 'continue' | 'compact' | 'handoff' | 'rebuild';
