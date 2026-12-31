import type { PromptUnit } from '../service.js';
import { ULTRA_POLICY } from '../../systemPrompt/mainPolicies.js';

// The host only offers this opportunity after building authorized delegation guidance.
export const execution: PromptUnit = {
  format: 1, id: 'execution', version: 1,
  entries: [{ key: 'ultra', at: 'system', event: 'delegation-enabled', audience: 'main',
    order: 50, optional: true, mode: 'ultra', text: ULTRA_POLICY }],
};
