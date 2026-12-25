import type { VmStatus } from '../engine/contract.js';

/** 占用虚拟机的事。有任何一项在用就不算空闲 */
export type VmUseKind = 'session' | 'delegate' | 'background' | 'login' | 'browser' | 'node-test' | 'account-test';

export interface VmLease {
  /** 可重复调用，只生效一次 */
  release(): void;
}

export interface VmPolicy {
  /** 空闲多久自动关闭，默认 10 */
  idleMinutes: number;
  /** 启动后不自动关闭。不等于开机自启 */
  resident: boolean;
}

/** 虚拟机启停的唯一入口。其他模块不直接调用 VmHost 的 ensure 和 stop */
export interface VmLifecycle {
  /**
   * 登记占用，就绪后返回。
   * start 为 false 时不启动：没在运行就抛 vm_not_running，后台读取额度、模型列表都用它。
   */
  acquire(use: { kind: VmUseKind; id: string }, o: { start: boolean; signal?: AbortSignal }): Promise<VmLease>;
  status(): VmStatus;
  onStatus(cb: (s: VmStatus) => void): () => void;
  policy(): VmPolicy;
  setPolicy(p: Partial<VmPolicy>): Promise<void>;
  /** 用户手动启动和关闭。手动启动的同样会空闲关闭 */
  start(): Promise<void>;
  stop(): Promise<void>;
  /** 退出 Cosyee 时调用：之后不再受理占用，关闭虚拟机 */
  shutdown(): Promise<void>;
}
