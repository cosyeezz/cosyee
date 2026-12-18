import { useEffect, useRef, useState } from 'react';
import type { ConfigField, ConfigureResult } from '@cosyee/shared';
import { Text } from '../ui/kit';

const effective = { now: '已生效', 'next-turn': '下一轮生效', 'next-start': '引擎下次启动时生效' };

export function fieldStatus(result: ConfigureResult, field: ConfigField): string {
  const item = result.fields[field];
  if (!item) throw new Error('引擎未返回该项的设置结果');
  if (item.error) throw new Error(item.error.message);
  return [
    item.actual && `实际采用 ${item.actual}`, effective[item.effective],
    item.enforced && item.effective !== 'now' && '已拦截禁用项的执行',
  ].filter(Boolean).join(' · ');
}

/** 调用方按机器、会话、账号分隔组件实例。保存期间不交叉覆盖策略。 */
export function useEngineSave() {
  const request = useRef<AbortController>();
  const [status, setStatus] = useState<{ pending?: boolean; error?: boolean; message: string }>();
  useEffect(() => () => request.current?.abort(), []);

  async function save(run: (signal: AbortSignal) => Promise<string>) {
    if (request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setStatus({ pending: true, message: '正在保存…' });
    try {
      const message = await run(controller.signal);
      if (!controller.signal.aborted) setStatus({ message });
    } catch (error) {
      if (!controller.signal.aborted) {
        setStatus({ error: true, message: error instanceof Error ? error.message : '保存失败' });
      }
    } finally {
      request.current = undefined;
    }
  }

  return {
    save,
    pending: !!status?.pending,
    feedback: status && (
      <Text variant="caption" role={status.error ? 'alert' : 'status'}>{status.message}</Text>
    ),
  };
}
