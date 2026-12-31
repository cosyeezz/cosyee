import type { PromptUnit } from '../service.js';
import { DELIVERY_POLICY, TASK_CONTINUATION_HINT } from '../../systemPrompt/mainPolicies.js';

export const delivery: PromptUnit = {
  format: 1, id: 'delivery', version: 1,
  entries: [
    { key: 'responsibility', at: 'system', event: 'startup', audience: 'main', order: 20, optional: false, text: DELIVERY_POLICY },
    { key: 'continuation', at: 'resume', event: 'delivery/continuation', audience: 'main', order: 10, optional: false, text: TASK_CONTINUATION_HINT },
  ],
};
