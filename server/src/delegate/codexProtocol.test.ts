import { describe, expect, it } from 'vitest';
import { parseModelPage } from '../engine/adapters/codex/protocol.js';

describe('parseModelPage', () => {
  it('解析常规模型字段、去重 efforts 并保留分页游标', () => {
    const page = parseModelPage({
      data: [
        {
          id: 'm1',
          model: 'gpt-5.3-codex',
          displayName: 'GPT-5.3 Codex',
          hidden: false,
          isDefault: true,
          defaultReasoningEffort: 'medium',
          supportedReasoningEfforts: [
            { reasoningEffort: 'low' },
            { reasoningEffort: 'medium' },
            'high',
            { reasoningEffort: 'medium' },
            { reasoningEffort: '' },
            123,
            null,
          ],
        },
        {
          id: 'm2',
          model: 'gpt-5-hidden',
          displayName: '',
          hidden: true,
          isDefault: false,
          defaultReasoningEffort: null,
          supportedReasoningEfforts: ['xhigh'],
        },
      ],
      nextCursor: 'cursor-2',
    });

    expect(page).toEqual({
      data: [
        {
          id: 'm1',
          model: 'gpt-5.3-codex',
          displayName: 'GPT-5.3 Codex',
          hidden: false,
          isDefault: true,
          defaultReasoningEffort: 'medium',
          supportedReasoningEfforts: ['low', 'medium', 'high'],
        },
        {
          id: 'm2',
          model: 'gpt-5-hidden',
          displayName: 'gpt-5-hidden',
          hidden: true,
          isDefault: false,
          defaultReasoningEffort: null,
          supportedReasoningEfforts: ['xhigh'],
        },
      ],
      nextCursor: 'cursor-2',
    });
  });

  it('缺字段、空游标和畸形入参安全回退', () => {
    const page = parseModelPage({
      data: [
        null,
        'not-an-object',
        { displayName: 'no-id-or-model' },
        { id: 'only-id' },
        { model: 'only-model', hidden: 'true', isDefault: 1, supportedReasoningEfforts: 'bad' },
      ],
      nextCursor: '',
    });

    expect(page).toEqual({
      data: [
        {
          id: 'only-id',
          model: 'only-id',
          displayName: 'only-id',
          hidden: false,
          isDefault: false,
          defaultReasoningEffort: null,
          supportedReasoningEfforts: [],
        },
        {
          id: 'only-model',
          model: 'only-model',
          displayName: 'only-model',
          hidden: false,
          isDefault: false,
          defaultReasoningEffort: null,
          supportedReasoningEfforts: [],
        },
      ],
      nextCursor: null,
    });

    expect(parseModelPage(null)).toEqual({ data: [], nextCursor: null });
    expect(parseModelPage({ data: 'not-array' })).toEqual({ data: [], nextCursor: null });
  });
});
