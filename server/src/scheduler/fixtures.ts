import type { ScheduleTaskSpec } from '@cosyee/shared';

// 测试共用：构造最小合法的任务 spec 输入。
export function specInput(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    name: '测试任务',
    trigger: { type: 'interval', everyMs: 60_000 },
    payload: { kind: 'script', shell: 'bash', command: 'echo hi' },
    ...overrides,
  };
}

export function baseSpec(overrides: Partial<ScheduleTaskSpec> = {}): ScheduleTaskSpec {
  return {
    name: '测试任务', enabled: true, trigger: { type: 'interval', everyMs: 60_000 },
    stop: {}, missed: 'skip', judge: { type: 'exit' }, notify: { on: [], channels: [] },
    payload: { kind: 'script', shell: 'bash', command: 'echo hi' },
    ...overrides,
  };
}
