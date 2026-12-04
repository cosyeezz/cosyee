import { describe, expect, it } from 'vitest';
import type { ApiModelMap } from '@cosyee/shared';
import { mappedModelText } from './SessionCard';

const map: ApiModelMap = {
  alias: { sonnet: { id: 'glm-5.2' }, opus: { id: 'glm-5.2', label: '智谱旗舰' } },
  extra: [{ id: 'deepseek-v4' }, { id: 'qwen-max', label: '通义' }],
};

describe('mappedModelText：映射账号上会话卡片显示映射后的真实模型', () => {
  it('别名显示真实模型 id；有自定义名时带上真实 id', () => {
    expect(mappedModelText('sonnet', map)).toBe('glm-5.2');
    expect(mappedModelText('opus[1m]', map)).toBe('智谱旗舰（glm-5.2）');
  });
  it('extra 条目显示名字或 id', () => {
    expect(mappedModelText('deepseek-v4', map)).toBe('deepseek-v4');
    expect(mappedModelText('qwen-max', map)).toBe('通义');
  });
  it('映射里没有 / 没有映射：null（调用方按内置名显示）', () => {
    expect(mappedModelText('haiku', map)).toBeNull();
    expect(mappedModelText('sonnet', null)).toBeNull();
  });
});
