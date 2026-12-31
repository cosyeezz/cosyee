import type { PromptUnit } from '../service.js';

export const evolution: PromptUnit = {
  format: 1, id: 'evolution', version: 1,
  entries: (['main', 'child'] as const).map(audience => {
    const target = audience === 'main'
      ? 'skill:cosyee:<名>、tool:<工具名>、delegate:guidance，或 agent:<代理类型>（委派结果核验不通过时用它）'
      : 'skill:cosyee:<名>、tool:<工具名> 或 agent:<你的代理类型>';
    return {
      key: audience, at: 'system', audience, event: `evolution/${audience}`, order: 10,
      vars: { 'fact:cli': 'string' },
      text: [
        audience === 'main' ? '【问题上报】' : '## 问题上报',
        '执行中遇到规则冲突、文档与实际不符、工具或环境异常，且影响了做法或结果时，当场上报一次：',
        '{{fact:cli}} report --point exec_issue --target <对象> --what "<现象>" --evidence "<命令与输出，或规则原文与出处>"',
        `对象填 ${target}；填错会返回可选列表。没有问题不报；自己的操作失误已当场纠正的不报。`,
      ].join('\n'),
    };
  }),
};
