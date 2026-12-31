import type { PromptUnit } from '../service.js';

export const recovery: PromptUnit = {
  format: 1, id: 'recovery', version: 1,
  entries: [
    { key: 'retry-concurrency', at: 'resume', event: 'recovery/retry-concurrency', audience: 'main', order: 10, optional: false,
      text: '【重试】上一次请求因并发请求数达到上限而中断。请从中断处继续，不要重复已完成的步骤。' },
    { key: 'retry-rate-limit', at: 'resume', event: 'recovery/retry-rate-limit', audience: 'main', order: 10, optional: false,
      text: '【自动重试】上一次请求因额度用尽中断，现已恢复。请从中断处继续，不要重复已完成的步骤。' },
    { key: 'retry-transient', at: 'resume', event: 'recovery/retry-transient', audience: 'main', order: 10, optional: false,
      text: '【自动重试】上一次请求因网络或服务异常中断。请从中断处继续，不要重复已完成的步骤。' },
    { key: 'retry-fatal', at: 'resume', event: 'recovery/retry-fatal', audience: 'main', order: 10, optional: false,
      text: '【重试】上一次请求出错中断，请从中断处继续，不要重复已完成的步骤。' },
    { key: 'retry-interrupted', at: 'resume', event: 'recovery/retry-interrupted', audience: 'main', order: 10, optional: false,
      text: '【重试】上一次请求因服务重启中断，请从中断处继续，不要重复已完成的步骤。' },
    { key: 'account', at: 'resume', event: 'recovery/account', audience: 'main', order: 10, optional: false,
      text: '执行账号已切换，从中断处继续。' },
    { key: 'restart', at: 'resume', event: 'recovery/restart', audience: 'main', order: 10, optional: false,
      text: '服务已重启，从中断处继续。' },
    { key: 'tool-running', at: 'resume', event: 'recovery/tool-running', audience: 'main', order: 20, optional: false,
      text: '上次的工具调用在执行中被中断，结果可能不完整，先核实再继续。' },
    { key: 'missing-input', at: 'resume', event: 'recovery/missing-input', audience: 'main', order: 30, optional: false,
      text: '上一轮的用户消息没有写入历史，原文如下：' },
  ],
};
