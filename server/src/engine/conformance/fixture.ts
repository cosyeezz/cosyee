import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type {
  AccountRef, AskQuestion, EgressInfo, EngineErrorCode, EngineMessage, EngineType,
} from '@cosyee/shared';
import type { EngineRegistry } from '../contract.js';

/** 只回收本次取得的临时目录，拒绝目录被替换为链接后越界清理。 */
export async function createConformanceDir() {
  const parent = await realpath(tmpdir());
  const prefix = 'cosyee-conformance-';
  const cwd = await mkdtemp(path.join(parent, prefix));
  return {
    cwd,
    async cleanup() {
      const target = await realpath(cwd);
      if (target !== cwd || path.dirname(target) !== parent || !path.basename(target).startsWith(prefix)) {
        throw new Error('一致性测试临时目录越界');
      }
      await rm(target, { recursive: true, force: true, maxRetries: 3 });
    },
  };
}

/** 只传数据，假 CLI 在另一进程时也能使用同一份剧本。末尾省略 end 等同正常完成。 */
export type ScriptStep =
  | { kind: 'text'; text: string }
  | { kind: 'tool'; name: string; input?: Record<string, unknown>; result: string }
  | { kind: 'question'; questions: AskQuestion[] }
  | { kind: 'plan'; plan: string }
  | { kind: 'gate'; id: string; holdAfterInterrupt?: boolean }
  | { kind: 'fail'; code: EngineErrorCode; retryAt?: number }
  | { kind: 'crash' }
  /** 当前回合结束后完成任务并触发引擎自发回合，消耗下一份剧本。 */
  | { kind: 'background'; taskId: string }
  | { kind: 'end' };

/** 从模型入口捕获并归一化。工具、Skill 用实际名称，消息保留本次投递及插话。 */
export interface ModelRequest {
  tools: string[];
  skills: string[];
  systemPrompt: string;
  model: string;
  effort?: string | null;
  messages: EngineMessage[];
}

type Awaitable<T> = T | Promise<T>;

/** 每例独立。准备默认账号、可用模型、可禁用的读写工具、可切换 Skill 和带工具的项目 MCP。 */
export interface ConformanceFixture {
  registry: EngineRegistry;
  type: EngineType;
  /** 经远程注册中心访问时指定引擎所在机器。 */
  machine?: string;
  cwd: string;
  /** 已登记但不可用的账号（如已停用），用于验证拒绝打开和换号。 */
  unavailableAccount: AccountRef;
  /** 按回合先后取用。未设置剧本的回合直接正常结束。 */
  script(steps: ScriptStep[]): Awaitable<void>;
  /** 每个 id 放行一次，允许放行先于剧本抵达。 */
  release(id: string): Awaitable<void>;
  lastRequest(): Awaitable<ModelRequest | null>;
  setEgress(state: EgressInfo['state']): Awaitable<void>;
  /** 暂停指定会话的关闭流程。entered 在进入 close 后兑现，release 允许它完成。 */
  holdClose?(sessionId: string): Awaitable<{ entered: Promise<void>; release(): Awaitable<void> }>;
  /** 原样返回本次注册的注销 Promise，重复调用不得额外包装。 */
  disposeEngine(): Promise<void>;
  /** 用同一个注册中心重新注册该类型。适配器留在夹具一侧。 */
  registerEngine(): Awaitable<void>;
  dispose(): Awaitable<void>;
}
