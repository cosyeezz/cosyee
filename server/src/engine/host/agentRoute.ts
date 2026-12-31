import { fault } from '../contract.js';

// Only a start may create a mailbox session. In particular, never let an empty
// append target fall through to the mailbox's internal create-if-absent API.
export function mailboxArgs(name: string, args: Record<string, unknown>): Record<string, unknown> | undefined {
  if (name !== 'AgentStart' && name !== 'AgentAppend') return;
  const invalid = (reason: string): never => { throw fault('INVALID_ARGUMENT', reason); };
  const start = name === 'AgentStart';
  if (start && args.mode !== 'independent') {
    if (args.mode !== undefined && args.mode !== 'delegate') invalid('未知的启动模式');
    return;
  }
  if (!start) {
    const id = args.session_id;
    if (typeof id !== 'string' || !id.trim() || id.trim() !== id) return invalid('追加需要有效的 session_id');
    if (id.startsWith('dlg_')) {
      if (args.machine !== undefined) invalid('子会话按原绑定投递，不接受 machine');
      return;
    }
    if (args.mode !== undefined && args.mode !== 'steer' && args.mode !== 'queue') invalid('未知的追加模式');
  }
  const keys = start ? ['mode', 'description', 'prompt', 'cwd', 'machine', 'engine', 'model', 'account_id']
    : ['mode', 'session_id', 'machine', 'message'];
  if (Object.entries(args).some(([key, value]) => !keys.includes(key) || typeof value !== 'string' || !value.trim())) {
    invalid('参数不适用于所选会话或不能为空');
  }
  if (!start) {
    if (!args.message) invalid('追加需要 message');
    return args;
  }
  const { mode, description, prompt, ...binding } = args;
  if (!description || !prompt) invalid('独立启动需要 description 和 prompt');
  return { ...binding, message: prompt };
}
