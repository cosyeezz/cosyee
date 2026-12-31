import type { ToolDef } from './schemaOverride.js';

/** 受管委派参数；独立会话由信箱路由另行校验。 */
export const managedAgentFields: ReadonlyMap<string, readonly string[]> = new Map([
  ['AgentList', []],
  ['AgentStart', ['mode', 'type', 'description', 'prompt', 'cwd', 'account_id', 'skills']],
  ['AgentAppend', ['session_id', 'message', 'mode', 'task_id']],
  ['AgentCancel', ['session_id', 'task_id']],
  ['AgentResult', ['result_id', 'offset']],
]);

/** 工具下发和提示词校验共用同一份定义；不要在这里加载角色或提示词目录。 */
export function agentSchemas(names: string[], options: { delegate?: boolean; independent?: boolean } = {}) {
  const { delegate = true, independent = true } = options;
  const tools: ToolDef[] = [];
  if (!delegate && !independent) return tools;
  const text = (description: string) => ({ type: 'string', minLength: 1, description });
  const add = (name: string, description: string, properties: NonNullable<ToolDef['inputSchema']['properties']>, required: string[], constraints = {}) => {
    tools.push({
      name, description,
      inputSchema: { type: 'object', properties, required, additionalProperties: false, ...constraints },
      ...(name === 'AgentList' ? { annotations: { readOnlyHint: true } } : {}),
      _meta: { 'anthropic/alwaysLoad': true },
    });
  };
  if (delegate) add('AgentList', 'Discover authorized roles and matching machines, engines, models, account IDs, capacity and restrictions. Does not reserve resources or report task progress.', {}, []);

  const machine = text('Optional authorized target machine. Omit for local routing.');
  const both = delegate && independent;
  const binding = {
    if: { anyOf: ['account_id', 'model', 'engine'].map(key => ({ required: [key] })) },
    then: { required: ['machine', 'cwd', 'account_id', 'model'], properties: { cwd: { pattern: '^(?:/|[A-Za-z]:[\\\\/]|\\\\\\\\)' } } },
  };
  const modes = [...(delegate ? ['delegate'] : []), ...(independent ? ['independent'] : [])];
  add('AgentStart', 'Start asynchronously without copying the caller’s conversation. Returns an acceptance receipt with a Cosyee session ID and tracking reference, not a result. Unavailable or unauthorized selections are rejected.', {
    mode: {
      ...text(both ? 'Default delegate creates a managed child. independent opens a separate session with ordinary messaging and no delegation notifications; omit type and skills.'
        : delegate ? 'Default delegate creates a managed child.' : 'Required: independent opens a separate session with ordinary messaging.'),
      enum: modes, ...(delegate ? { default: 'delegate' } : {}),
    },
    ...(delegate ? {
      type: { ...text('Required for delegate. Select a currently eligible role from AgentList.'), ...(names.length ? { enum: names } : { not: {} }) },
      skills: { type: 'array', description: 'Optional delegate skill preload requests. The target confirms what was loaded.', items: text('Skill name on the target.') },
    } : {}),
    description: text('Short task title shown in the UI.'),
    prompt: text('Self-contained goal, inputs, constraints, deliverables and acceptance criteria.'),
    cwd: text('Optional working directory accessible on the target machine. Omit to use the target workspace.'),
    account_id: text(independent ? 'Optional authorized account ID. In independent mode, specifying account_id, model or engine requires machine, absolute cwd, account_id and model together. Only pi is supported for binding.' : 'Optional authorized account ID. Omit for automatic selection.'),
    ...(independent ? {
      machine: { ...machine, description: 'Optional independent session machine. Omit for local routing.' },
      engine: { ...text('Independent only. Explicit binding supports pi only and requires machine, absolute cwd, account_id and model.'), enum: ['pi'] },
      model: text('Independent only. Explicit model requires machine, absolute cwd and account_id (pi only).'),
    } : {}),
  }, ['description', 'prompt', ...(both ? [] : [delegate ? 'type' : 'mode'])], both ? {
    if: { required: ['mode'], properties: { mode: { const: 'independent' } } },
    then: { ...binding, properties: { type: false, skills: false } },
    else: { required: ['type'], properties: { machine: false, engine: false, model: false } },
  } : independent ? binding : {});

  const child = { ...text('Managed child Cosyee session ID, not a CLI ID.'), pattern: '^dlg_' };
  const ordinary = { ...text('Ordinary Cosyee session ID, not a CLI ID.'), pattern: '^(?!dlg_)' };
  const task = text('Task ID within the target child session.');
  add('AgentAppend', 'Send a message to an authorized session. Returns a message ID and delivery, queue or rejection status. A request does not prove execution.', {
    session_id: both ? text('Cosyee session ID, not a CLI ID. dlg_ identifies a managed child; other IDs address ordinary sessions.') : delegate ? child : ordinary,
    message: text('Instructions or follow-up message for the target session.'),
    mode: { ...text('Default steer requests a change at a safe point and may queue or fail. queue schedules after current work.'), enum: ['steer', 'queue'], default: 'steer' },
    ...(delegate ? { task_id: { ...task, description: 'Child sessions only. Identify the original task for a correction; omit for a new follow-up.' } } : {}),
    ...(independent ? { machine: { ...machine, description: 'Ordinary sessions only. Optional target machine; omit for local routing.' } } : {}),
  }, ['session_id', 'message'], both ? {
    if: { properties: { session_id: { pattern: '^dlg_' } } },
    then: { properties: { machine: false } }, else: { properties: { task_id: false } },
  } : {});
  if (delegate) {
    add('AgentCancel', 'Request cancellation of one authorized child task. Reports requested, already terminal or unable to cancel. A request does not confirm a stop or roll back prior effects.', { session_id: child, task_id: task }, ['session_id', 'task_id']);
    add('AgentResult', 'Read a saved terminal result or partial result by result ID. Returns text, end status and continuation offset. No waiting or progress checks. Only reaching the end marks it read, not accepted.', {
      result_id: text('Result ID from a terminal notification, not a session or task ID.'),
      offset: { type: 'integer', minimum: 0, description: 'Omit to start at the beginning. To continue, use the exact offset returned by the previous page.' },
    }, ['result_id']);
  }
  return tools;
}
