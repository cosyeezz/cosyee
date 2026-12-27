import { EFFORTS, type SubagentRoute } from '@cosyee/shared';
import { textPolicy } from '../engine/adapters/declarations.js';

/** 邮件、标签和保险箱整理共用；不改变翻译待命或委派的档位。 */
export function shortTextOptions(route: Pick<SubagentRoute, 'backend' | 'effort'>) {
  const standard = textPolicy(route.backend)?.shortEffort === 'standard';
  const effort = standard && !EFFORTS.some(e => e.id === route.effort) ? null : route.effort;
  return { effort, timeoutMs: standard && (!effort || effort === 'low') ? 60_000 : 120_000 };
}
