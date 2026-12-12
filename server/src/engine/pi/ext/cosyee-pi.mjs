// 由 pi 加载。切换会话时 factory 重跑，模块本身会被缓存。
export default function extension(pi) {
  let socket;
  let seq = 0;
  const pending = new Map();

  function request(method, params = {}, signal, update) {
    return new Promise((resolve, reject) => {
      signal?.throwIfAborted();
      const id = ++seq;
      const abort = () => {
        if (socket.readyState === 1) socket.send(JSON.stringify({ method: 'cancel', id }));
        finish(null, 'Cancelled');
      };
      const finish = (result, error) => {
        pending.delete(id);
        signal?.removeEventListener('abort', abort);
        if (error) reject(new Error(error));
        else resolve(result);
      };
      socket.send(JSON.stringify({ id, method, params }));
      pending.set(id, { finish, update });
      signal?.addEventListener('abort', abort, { once: true });
    });
  }

  function register(tool) {
    pi.registerTool({
      name: tool.name, label: tool.name, description: tool.description, parameters: tool.inputSchema,
      async execute(toolUseId, args, signal, onUpdate) {
        const result = await request('tools/call', {
          name: tool.name, arguments: args, _meta: { 'claudecode/toolUseId': toolUseId },
        }, signal, onUpdate);
        if (result.isError) throw new Error(result.content.map(c => c.text).join('\n'));
        return result;
      },
    });
  }

  pi.on('session_start', async () => {
    socket = new WebSocket(process.env.COSYEE_PI_WS, process.env.COSYEE_PI_TOKEN);
    await new Promise((resolve, reject) => {
      socket.onopen = resolve;
      socket.onerror = () => reject(new Error('Host unavailable'));
    });
    socket.onclose = () => {
      for (const p of pending.values()) p.finish(null, 'Host disconnected');
    };
    socket.onmessage = ({ data }) => {
      const msg = JSON.parse(data);
      if (msg.method === 'inject') {
        try {
          pi.sendMessage({ customType: 'cosyee', content: msg.text, display: false },
            { deliverAs: msg.delivery, triggerTurn: msg.trigger || undefined });
          socket.send(JSON.stringify({ ack: msg.id }));
        } catch (e) {
          socket.send(JSON.stringify({ ack: msg.id, error: String(e) }));
        }
        return;
      }
      const p = pending.get(msg.id);
      if (msg.update) p?.update?.(msg.update);
      else p?.finish(msg.result, msg.error);
    };
    const { tools } = await request('tools/list');
    for (const tool of tools) register(tool);
    await request('ready', { tools: pi.getAllTools().map(t => t.name) });
  });
  pi.on('session_shutdown', () => socket?.close());

  pi.on('tool_call', async ({ toolName, input }) => {
    try {
      const reason = await request('gate', { toolName, input });
      if (reason) return { block: true, reason };
    } catch {
      return { block: true, reason: 'Host unavailable' };
    }
  });
  pi.on('tool_result', async ({ toolName, input, content }) => {
    const text = await request('search', { toolName, input });
    if (text) return { content: [...content, { type: 'text', text }] };
  });
  pi.on('session_before_compact', async (event, ctx) => {
    // pi 只接受完整 compaction，修改 event.customInstructions 不会生效。
    if (event.customInstructions) return;
    const instructions = await request('summary');
    if (!instructions || !ctx.model) return;
    const { compact } = await import('@earendil-works/pi-coding-agent');
    const auth = await ctx.modelRegistry.getApiKeyAndHeaders(ctx.model);
    if (!auth.ok) throw new Error(auth.error);
    const model = auth.baseUrl ? { ...ctx.model, baseUrl: auth.baseUrl } : ctx.model;
    return { compaction: await compact(event.preparation, model, auth.apiKey, auth.headers,
      instructions, event.signal, pi.getThinkingLevel(), ctx.modelRegistry.streamSimple.bind(ctx.modelRegistry), auth.env) };
  });
}
