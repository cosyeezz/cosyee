import { expect, it } from 'vitest';
import { backendMcpTransports } from '../delegate/mcpSync.js';
import { delegateEfforts } from '../workspaces.js';
import { parsePayload, ScheduleError } from './spec.js';

const five = ['low', 'medium', 'high', 'xhigh', 'max'];
const legacy = ['none', 'minimal', ...five, 'ultra'];
const extended = [...legacy, 'persistent'];
const acp = ['stdio', 'http', 'sse'];
for (const [backend, route, task, readOnly, transports] of [
  ['claude', five, five, false, 'native'],
  ['agy', legacy, five, true, []],
  ['codex', extended, extended, true, ['stdio', 'http']],
  ['pi', legacy, five, true, []],
  ['codebuddy', legacy, five, true, acp],
  ['dsh', legacy, five, true, acp],
  ['kirocli', [], [], true, acp],
] as const) {
  it(`${backend}：委派宽读与任务输入分开校验`, () => {
    expect(delegateEfforts(backend, 'route')).toEqual(route);
    expect(delegateEfforts(backend, 'task')).toEqual(task);
    const payload = { kind: 'agent', backend, prompt: 'p', cwd: '/w', session: 'new', readOnly: true };
    if (readOnly) expect(parsePayload(payload)).toMatchObject({ readOnly });
    else expect(() => parsePayload(payload)).toThrow(ScheduleError);
  });
  it(`${backend}：委派 MCP 传输`, () => expect(backendMcpTransports(backend)).toEqual(transports));
}
