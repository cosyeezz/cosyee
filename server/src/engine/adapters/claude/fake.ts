import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import type { ModelRequest, ScriptStep } from '../../conformance/fixture.js';
import type { DriverContext, DriverProcess } from '../../contract.js';
import { encodeCwd } from '../../shared/pathIds.js';
import type { Json } from './resources.js';

const models = [
  { value: 'sonnet', displayName: 'Sonnet', supportedEffortLevels: ['low', 'high'], contextWindow: 200000 },
  { value: 'opus', displayName: 'Opus', supportedEffortLevels: ['low', 'high', 'max'], contextWindow: 1000000 },
];

function gate() {
  let release!: () => void;
  const entered = new Promise<void>(r => { release = r; });
  return { entered, release };
}

/** 只看 argv、stdin 和 CLI 收到的配置文件。不会从 DriverStart 或策略对象反推请求。 */
export class FakeClaude {
  readonly scripts: ScriptStep[][] = [];
  readonly interruptText = new Map<string, string>();
  readonly heldGates = new Map<string, 'waiting' | 'discarded' | 'continued'>();
  readonly requests: ModelRequest[] = [];
  readonly processes: { args: readonly string[]; env?: NodeJS.ProcessEnv; stdin: Json[]; send(msg: Json): void; stopped: boolean }[] = [];
  /** 压缩先停在这个闸门，放行后才报告完成 */
  compactGate?: string;
  /** 指定控制请求的答复，null 表示报错；没写的照常成功 */
  readonly answers: Record<string, Json | null> = {};
  /** 这些控制请求不答复 */
  readonly silent = new Set<string>();
  private waits = new Map<string, ReturnType<typeof gate>>();
  private holds = new Map<string, { start: ReturnType<typeof gate>; finish: ReturnType<typeof gate> }>();
  constructor(readonly root: string) {}

  wait(id: string) {
    if (!this.waits.has(id)) this.waits.set(id, gate());
    return this.waits.get(id)!;
  }

  hold(id: string) {
    const start = gate(), finish = gate();
    this.holds.set(id, { start, finish });
    return { entered: start.entered, release: finish.release };
  }

  spawn: DriverContext['spawn'] = (_, args, options) => {
    const stdin = new PassThrough(), stdout = new PassThrough(), stderr = new PassThrough();
    const child = Object.assign(new EventEmitter(), { stdin, stdout, stderr }) as unknown as DriverProcess['child'];
    const done = gate();
    const proc = { args, env: options?.env, stdin: [] as Json[], stopped: false,
      send: (value: Json) => { if (!proc.stopped) stdout.write(JSON.stringify(value) + '\n'); } };
    this.processes.push(proc);
    const send = proc.send;
    const arg = (name: string) => args.includes(name) ? args[args.indexOf(name) + 1] : undefined;
    const id = arg('--resume') || arg('--session-id');
    const cwd = options?.cwd ?? this.root;
    const dir = path.join(this.root, 'projects', encodeCwd(cwd));
    const file = path.join(dir, id + '.jsonl');
    let parent: string | null = null;
    if (id && arg('--resume') && fs.existsSync(file)) parent = JSON.parse(fs.readFileSync(file, 'utf8').trim().split('\n').at(-1)!).uuid;
    let epoch = 0, code = 0;
    const stop = async (crash = false) => {
      const hold = id && this.holds.get(id);
      if (hold) {
        hold.start.release();
        await hold.finish.entered;
        this.holds.delete(id!);
      }
      if (proc.stopped) return;
      epoch++;
      code = crash ? 1 : 0;
      proc.stopped = true;
      stdin.end(); stdout.end(); stderr.end();
      done.release();
    };
    const append = (frame: Json) => {
      if (!id || args.includes('--no-session-persistence')) return;
      fs.mkdirSync(dir, { recursive: true });
      const uuid = frame.uuid ?? crypto.randomUUID();
      fs.appendFileSync(file, JSON.stringify({ ...frame, uuid, parentUuid: parent, sessionId: id, cwd }) + '\n');
      parent = uuid;
    };
    const settings = JSON.parse(arg('--settings') ?? '{}');
    const config = arg('--mcp-config');
    const servers = config ? JSON.parse(fs.readFileSync(config, 'utf8')).mcpServers : {};
    const systemPrompt = arg('--append-system-prompt') ?? '';
    let model = arg('--model') ?? 'sonnet', effort = arg('--effort');
    const allowed = arg('--tools')?.split(',');
    const blocked = arg('--disallowedTools')?.split(',') ?? [];
    const builtins = ['Read', 'Bash', 'Edit', 'Write', 'AskUserQuestion', 'EnterPlanMode', 'ExitPlanMode']
      .filter(t => !allowed || allowed.includes(t));
    const mcpServers = Object.keys(servers).map(name => ({ name, status: 'connected', scope: 'project',
      tools: name === 'cosyee' ? [] as Json[] : [{ name: 'search' }, { name: 'update' }] }));
    const tools = () => [...builtins, ...mcpServers.flatMap(m => m.tools.map(t => 'mcp__' + m.name + '__' + t.name))]
      .filter(t => !blocked.includes(t) && !settings.permissions?.deny?.includes(t));
    const response = (request_id: string, response: Json = {}) =>
      send({ type: 'control_response', response: { request_id, subtype: 'success', response } });
    let active: ModelRequest | undefined;
    const pending = new Set<string>();
    const listId = crypto.randomUUID();
    const result = (extra = {}) => {
      active = undefined;
      send({ type: 'result', subtype: 'success', is_error: false, ...extra });
    };
    const record = (req: ModelRequest, frame: Json) => {
      const content = frame.message.content;
      req.messages.push({ messageId: frame.uuid, content: content.map((part: Json) =>
        part.type === 'image' ? { type: 'image', mediaType: part.source.media_type, data: part.source.data } : part) });
      for (const part of content) {
        for (const m of String(part.text ?? '').matchAll(/^Skill: (.+)$/gm)) req.skills.push(m[1]);
      }
    };
    const run = async (frame?: Json) => {
      const generation = ++epoch;
      const steps = this.scripts.shift() ?? [];
      const req: ModelRequest = { tools: tools(), systemPrompt, model, effort, messages: [],
        skills: [...systemPrompt.matchAll(/^Skill: (.+)$/gm)].map(m => m[1]) };
      if (frame) {
        record(req, frame);
        append(frame);
      }
      active = req;
      this.requests.push(req);
      await new Promise<void>(r => setImmediate(r));
      if (generation !== epoch) return;
      const text = frame?.message.content[0]?.text;
      if (text?.startsWith('/compact') && !args.includes('--disable-slash-commands')) {
        if (this.compactGate) {
          await this.wait(this.compactGate).entered;
          if (generation !== epoch) return;
        }
        send({ type: 'system', subtype: 'compact_boundary', compact_metadata: { post_tokens: 17 } });
      }
      const assistant = (block: Json) => {
        const msg = { type: 'assistant', message: { role: 'assistant', content: [block],
          model, id: crypto.randomUUID(), usage: { input_tokens: 20, output_tokens: 5 } } };
        append(msg);
        send(msg);
      };
      let background: string | undefined;
      for (const step of steps) {
        switch (step.kind) {
          case 'gate':
            if (step.holdAfterInterrupt) this.heldGates.set(step.id, 'waiting');
            await this.wait(step.id).entered;
            if (step.holdAfterInterrupt) this.heldGates.set(step.id, generation !== epoch ? 'discarded' : 'continued');
            break;
          case 'text': assistant({ type: 'text', text: step.text }); break;
          case 'tool': {
            const id = crypto.randomUUID();
            assistant({ type: 'tool_use', name: step.name, input: step.input ?? {}, id });
            const msg = { type: 'user', message: { role: 'user',
              content: [{ type: 'tool_result', tool_use_id: id, content: step.result }] } };
            append(msg);
            send(msg);
            break;
          }
          case 'fail': {
            if (step.code === 'QUOTA_EXCEEDED') send({ type: 'rate_limit_event',
              rate_limit_info: { status: 'rejected', resetsAt: step.retryAt } });
            return result({ is_error: true, result: step.code === 'AUTH_REQUIRED' ? 'authentication_error' : 'usage limit' });
          }
          case 'question':
          case 'plan': {
            const key = crypto.randomUUID();
            send({ type: 'control_request', request_id: key, request: { subtype: 'can_use_tool',
              tool_name: step.kind === 'plan' ? 'ExitPlanMode' : 'AskUserQuestion',
              input: step.kind === 'plan' ? { plan: step.plan } : { questions: step.questions } } });
            await this.wait(key).entered;
            break;
          }
          case 'crash': return stop(true);
          case 'background':
            background = step.taskId;
            send({ type: 'system', subtype: 'task_started', task_id: background, task_type: 'local_bash' });
            break;
          case 'end': break;
        }
        if (generation !== epoch) return;
      }
      if (pending.size) await new Promise<void>(r => setImmediate(r));
      if (generation !== epoch) return;
      result();
      if (background) setImmediate(() => {
        if (generation !== epoch) return;
        send({ type: 'system', subtype: 'task_notification', task_id: background });
        void run();
      });
    };

    stdin.on('data', data => {
      const frame = JSON.parse(data);
      proc.stdin.push(frame);
      if (frame.type === 'user') {
        if (frame.priority === 'next' && active) {
          const request = active;
          pending.add(frame.uuid);
          setImmediate(() => {
            if (!pending.delete(frame.uuid)) return;
            record(request, frame);
            send({ ...frame, isReplay: true });
          });
        } else void run(frame);
      } else if (frame.type === 'control_response') {
        const { request_id, response } = frame.response;
        const sdk = mcpServers.find(s => s.name === 'cosyee');
        if (sdk && response?.mcp_response?.result?.tools) sdk.tools = response.mcp_response.result.tools;
        this.wait(request_id).release();
      } else if (frame.type === 'control_request') {
        const { request_id: key, request: r } = frame;
        if (this.silent.has(r.subtype)) return;
        const fixed = this.answers[r.subtype];
        if (fixed) return response(key, fixed);
        if (fixed === null) return send({ type: 'control_response', response: { request_id: key, subtype: 'error', error: '不支持' } });
        switch (r.subtype) {
          case 'initialize':
            if (r.sdkMcpServers?.includes('cosyee')) {
              send({ type: 'control_request', request_id: listId, request: { subtype: 'mcp_message',
                server_name: 'cosyee', message: { id: 1, method: 'tools/list' } } });
              void this.wait(listId).entered.then(() => response(key, { models }));
            } else response(key, { models });
            break;
          case 'get_usage': response(key, { rate_limits: { limits: [{ kind: 'session', percent: 26 }] } }); break;
          case 'get_context_usage': response(key, { systemTools: tools().map(name => ({ name })), totalTokens: 24, maxTokens: 200000 }); break;
          case 'mcp_status': response(key, { mcpServers }); break;
          case 'get_settings': response(key, { applied: { model, effort } }); break;
          case 'set_model': model = r.model; response(key); break;
          case 'apply_flag_settings':
            if ('effortLevel' in r.settings) effort = r.settings.effortLevel;
            if (r.settings.permissions) settings.permissions = r.settings.permissions;
            response(key);
            break;
          case 'interrupt': {
            const text = active && this.interruptText.get(active.messages[0]?.messageId);
            if (text) send({ type: 'stream_event', parent_tool_use_id: null, event: {
              type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text },
            } });
            epoch++;
            response(key);
            setImmediate(() => result({ stop_reason: 'aborted' }));
            break;
          }
          case 'rewind_conversation': response(key, { rewound: true }); break;
          case 'cancel_async_message': response(key, { cancelled: pending.delete(r.message_uuid) }); break;
          default: response(key);
        }
      }
    });
    if (args.includes('--version')) {
      setImmediate(() => { stdout.write('2.1.351'); void stop(); });
    }
    return { pid: 1, child, exited: done.entered.then(() => ({ signal: null, code })), stop: () => stop() };
  };
}
