import { useCallback, useEffect, useRef, useState } from 'react';

interface Args {
  /** 会话、引擎、账号的组合：变了就不再发送 */
  target: string;
  /** 不是数组表示列表还没加载 */
  models: readonly { value: string }[] | null | undefined;
  loading: boolean;
  error: boolean;
  /** 当前配置里的模型 */
  model: string;
  submit: () => void;
  flash: (message: string) => void;
}

/**
 * 模型列表加载完之前按下发送：先记下，模型就绪后自动发出一次。
 * 加载由调用方触发。shown 传当时界面上的模型，与就绪后的不同就不发。
 */
export function useSendWhenReady({ target, models, loading, error, model, submit, flash }: Args) {
  const [pending, setPending] = useState<{ target: string; shown?: string } | null>(null);
  const handled = useRef<typeof pending>(null);

  const wait = useCallback((shown?: string) => setPending((p) => p ?? { target, shown }), [target]);
  const cancel = useCallback((message: string) => {
    if (!pending || handled.current === pending) return;
    // 只改 state 不够：模型刚就绪时，下面的 effect 会赶在重新渲染前执行，仍会发出去
    handled.current = pending;
    setPending(null);
    flash(message);
  }, [pending, flash]);

  useEffect(() => {
    if (!pending || handled.current === pending) return;
    if (pending.target !== target) return cancel('已切换，刚才的消息未发送');
    if (!Array.isArray(models)) {
      if (error) cancel('模型加载失败，消息未发送，请重试');
      else if (!loading) cancel('模型信息有变化，消息未发送，请重试');
      return;
    }
    if (models.length) {
      // 列表刚到时 model 还是空的，等 useDraftModelMemory 选好
      if (!models.some((m) => m.value === model)) return;
      if (pending.shown && pending.shown !== model) return cancel('原来的模型已不可用，请确认模型后再发送');
    }
    handled.current = pending;
    setPending(null);
    submit();
  }, [pending, target, models, loading, error, model, submit, cancel]);

  return { waiting: !!pending, wait, cancel };
}
