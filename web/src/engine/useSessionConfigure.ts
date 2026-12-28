import { useCallback, useEffect, useRef } from 'react';
import type { ConfigField, ConfigureSession, SessionConfig } from '@cosyee/shared';
import { engineApi, EngineHttpError } from './client';
import { fieldStatus } from './configuration';

type Setting = Pick<SessionConfig, 'model' | 'effort'>;
type Field = keyof Setting;
const labels: Record<Field, string> = { model: '模型', effort: '思考强度' };
const fields = ['model', 'effort'] as const satisfies readonly ConfigField[];

/** 只改了模型或强度时返回改动项；同时改了其他配置的仍走原通道。 */
export function settingChanges(prev: SessionConfig, next: SessionConfig): Field[] {
  if (!next.model) return [];
  // engine 由调用方按会话补齐，不是用户改动；没有 ultracode 与关闭是同一个意思
  const comparable = ({ engine: _engine, ultracode, ...rest }: SessionConfig) => ({ ...rest, ultracode: !!ultracode });
  const before = comparable(prev);
  const after = comparable(next);
  const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])] as (keyof typeof after)[];
  const changed = keys.filter((key) => !Object.is(before[key], after[key]));
  return changed.every((key) => key === 'model' || key === 'effort') ? changed as Field[] : [];
}

export interface SessionConfigureOptions {
  /** 会话是否仍在当前界面 */
  isCurrent: (sessionId: string) => boolean;
  /** 服务端没有配置接口：改用原通道下发 */
  fallback: (sessionId: string, config: SessionConfig) => void;
  /** 失败后恢复为已确认的值 */
  restore: (sessionId: string, setting: Setting) => void;
  notify: (message: string, failed: boolean) => void;
}

interface Queue {
  confirmed: Setting;
  /** 队列里有提交失败：界面上的值要退回 confirmed */
  failed: boolean;
  /** 最近一次提交成功的说明，全部完成后再提示 */
  done: string;
  pending: number;
  tail: Promise<void>;
}

const failed = (error: unknown) => `设置未更改，${error instanceof Error && error.message ? error.message : '请求失败'}`;

/** 逐个提交会话的模型与强度。同一次改动只走一条通道，不与 socket 重复下发。 */
export function useSessionConfigure(options: SessionConfigureOptions) {
  const live = useRef(options);
  live.current = options;
  const alive = useRef(false);
  const queues = useRef(new Map<string, Queue>());
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);

  /** 队列里的一项完成。后面还有排队的改动时，等最后一次完成再退回；全部成功则不动，以免盖掉服务端推送的新配置。 */
  const settle = useCallback((sessionId: string, queue: Queue, failure = '') => {
    queue.pending -= 1;
    const last = !queue.pending;
    if (last) queues.current.delete(sessionId);
    if (!alive.current) return;
    if (last && queue.failed) live.current.restore(sessionId, { ...queue.confirmed });
    if (!live.current.isCurrent(sessionId)) return;
    if (failure) live.current.notify(failure, true);
    else if (last && queue.done) live.current.notify(queue.done, false);
  }, []);

  // 服务端推送替换确认基线，旧请求仍按序结束，但不再有权回滚界面。
  const receive = useCallback((sessionId: string, config: SessionConfig) => {
    const queue = queues.current.get(sessionId);
    if (!queue) return;
    queue.confirmed = { model: config.model, effort: config.effort };
    queue.failed = false;
  }, []);

  /** accepted 在提交成功或改走原通道后调用，用来保存默认配置。 */
  const configure = useCallback((
    sessionId: string, prev: SessionConfig, next: SessionConfig, changed: Field[], accepted: () => void,
  ) => {
    const queue = queues.current.get(sessionId) ?? {
      confirmed: { model: prev.model, effort: prev.effort }, failed: false, done: '', pending: 0, tail: Promise.resolve(),
    };
    queues.current.set(sessionId, queue);
    const confirmed = queue.confirmed;
    queue.pending += 1;
    // 换模型时一并带上强度，由服务端在同一次提交里保留或调整
    const sent: Field[] = changed.includes('model') ? [...fields] : changed;
    const patch: ConfigureSession = {};
    if (sent.includes('model')) patch.model = next.model;
    if (sent.includes('effort')) patch.effort = next.effort === 'default' ? null : next.effort;

    queue.tail = queue.tail.then(async () => {
      let failure = '';
      const applied: string[] = [];
      try {
        const result = await engineApi.configure(sessionId, patch);
        for (const field of sent) {
          if (!result.fields[field] && !changed.includes(field)) continue;
          try {
            const status = fieldStatus(result, field);
            Object.assign(confirmed, { [field]: next[field] });
            if (changed.includes(field)) applied.push(`${labels[field]}：${status}`);
          } catch (error) {
            failure ||= `${labels[field]}未更改，${(error as Error).message}`;
          }
        }
        if (!failure) accepted();
      } catch (error) {
        if (error instanceof EngineHttpError && error.status === 404) {
          try {
            live.current.fallback(sessionId, next);
            Object.assign(confirmed, { model: next.model, effort: next.effort });
            accepted();
          } catch (reason) { failure = failed(reason); }
        } else failure = failed(error);
      }
      if (failure && confirmed === queue.confirmed) queue.failed = true;
      queue.done = failure ? '' : applied.join('；') || queue.done;
      settle(sessionId, queue, failure);
    });
  }, [settle]);

  /**
   * 有未完成的提交时排在其后，改走原通道；没有则返回 false。
   * run 收到届时已确认的值加上这次自己改的模型与强度：前后可能还有未确认的改动，不能随原通道提前下发。
   */
  const defer = useCallback((
    sessionId: string, prev: SessionConfig, next: SessionConfig, run: (setting: Setting) => void,
  ) => {
    const queue = queues.current.get(sessionId);
    if (!queue) return false;
    const confirmed = queue.confirmed;
    queue.pending += 1;
    queue.tail = queue.tail.then(() => {
      const setting = { ...queue.confirmed };
      for (const field of fields) if (!Object.is(prev[field], next[field])) Object.assign(setting, { [field]: next[field] });
      let failure = '';
      try {
        run({ ...setting });
        Object.assign(confirmed, setting);
      } catch (error) {
        if (confirmed === queue.confirmed) queue.failed = true;
        failure = failed(error);
      }
      settle(sessionId, queue, failure);
    });
    return true;
  }, [settle]);

  return { configure, defer, receive };
}
