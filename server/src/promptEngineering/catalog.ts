import { PromptService, type PromptContext } from './service.js';
import { delivery } from './units/delivery.js';
import { tailnetDirect } from './units/tailnet-direct.js';
import { execution } from './units/execution.js';
import { delegateEvents } from './units/delegate-events.js';
import { recovery } from './units/recovery.js';
import { roles as roleDefinitions } from './units/roles.js';
import { evolution } from './units/evolution.js';
import { notes } from './units/notes.js';
import { interaction, collaboration } from './units/interaction.js';

export const promptUnits = [delivery, execution, delegateEvents, recovery, interaction, collaboration, notes, evolution, roleDefinitions, tailnetDirect] as const;
const catalog = new PromptService(promptUnits, { AskUserQuestion: [], Skill: [] });

export function interactionLines(event: 'engine-tools' | 'visible-skills', tools: Readonly<Record<string, string>>) {
  return catalog.compose({ at: 'system', audience: 'main', event, mode: 'standard', roles: [], facts: {}, tools })
    .parts.map(part => part.text);
}

export function eventText(id: string, at: 'system' | 'role' | 'task' | 'result' | 'notice' | 'resume', audience: 'main' | 'child',
  facts: Readonly<Record<string, string | number | boolean>> = {}): string {
  const result = catalog.compose({ at, audience, event: id, facts, tools: {}, roles: [], mode: 'standard' });
  const part = result.parts.find(p => p.id === id);
  if (!part || result.blocked) throw new Error(`提示词出口不可用：${id}`);
  return part.text;
}

export function mainPolicies(mode: PromptContext['mode'], roles: readonly string[]) {
  const context = { at: 'system', audience: 'main', mode, roles, tools: {}, facts: {} } as const;
  const startup = catalog.compose({ ...context, event: 'startup' });
  const responsibility = startup.parts.find(p => p.id === 'delivery/responsibility');
  if (!responsibility || startup.blocked) throw new Error('缺少主代理交付职责');
  const strategy = catalog.compose({ ...context, event: roles.length ? 'delegation-enabled' : 'delegation-disabled' });
  return { delivery: responsibility.text, ultra: strategy.parts.find(p => p.id === 'execution/ultra')?.text };
}
