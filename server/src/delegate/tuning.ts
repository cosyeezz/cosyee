// 进程内当前生效的委派禁用名单覆盖（启动时从 state.json 读入，修改时更新）；各后端构造参数时读取
import { EMPTY_DELEGATE_TUNING, sanitizeDelegateTuning, type DelegateTuning } from '@cosyee/shared';

let current: DelegateTuning = EMPTY_DELEGATE_TUNING;

export function getDelegateTuning(): DelegateTuning {
  return current;
}

export function setDelegateTuning(t: unknown): void {
  current = sanitizeDelegateTuning(t);
}
