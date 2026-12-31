import type { PromptUnit } from '../service.js';

// Only the host's already selected role is supplied; the role body is opaque data, never a second template.
export const roles: PromptUnit = {
  format: 1, id: 'roles', version: 1,
  entries: [
    { at: 'role', key: 'description', event: 'roles/description', order: 10, audience: 'both',
      text: '{{fact:name}}: {{fact:summary}}', vars: { 'fact:name': 'string', 'fact:summary': 'string' } },
    { at: 'role', key: 'assignment', event: 'roles/assignment', order: 20, audience: 'child',
      text: '{{fact:description}}\n\n{{fact:body}}', vars: { 'fact:description': 'string', 'fact:body': 'string' } },
  ],
};
