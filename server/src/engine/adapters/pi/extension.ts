// 从旧 Pi 扩展保留 Provider 工具顺序和缓存断点。内嵌源码保证打包驱动时无需额外资源路径。
export const extension = String.raw`import { connect } from 'node:net';
import { createInterface } from 'node:readline';
// 由 pi 加载。切换会话时 factory 重跑，模块本身会被缓存。
const COSYEE_KIT_BARE = new Set(['Skill', 'EnterPlanMode', 'ExitPlanMode', 'AskUserQuestion']);
const COSYEE_PREFIX_RE = /^(?:mcp__cosyee__|mcp_cosyee_|cosyee__|cosyee[.:/])+/i;

function parseJsonArray(raw) {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter(v => typeof v === 'string' && v.length > 0) : null;
  } catch {
    return null;
  }
}

function buildOrderMaps(canonicalOrder) {
  const exact = new Map();
  const lower = new Map();
  for (let i = 0; i < canonicalOrder.length; i++) {
    const name = canonicalOrder[i];
    if (typeof name !== 'string' || !name) continue;
    if (!exact.has(name)) exact.set(name, i);
    const l = name.toLowerCase();
    if (!lower.has(l)) lower.set(l, i);
  }
  return { exact, lower };
}

function lookupOrder(maps, name) {
  if (typeof name !== 'string' || !name) return -1;
  if (maps.exact.has(name)) return maps.exact.get(name);
  const lower = name.toLowerCase();
  if (maps.lower.has(lower)) return maps.lower.get(lower);
  const bare = name.replace(COSYEE_PREFIX_RE, '');
  if (bare !== name) {
    if (maps.exact.has(bare)) return maps.exact.get(bare);
    if (maps.lower.has(bare.toLowerCase())) return maps.lower.get(bare.toLowerCase());
    const prefixed = ${'`'}mcp__cosyee__${'${bare}'}${'`'};
    if (maps.exact.has(prefixed)) return maps.exact.get(prefixed);
    if (maps.lower.has(prefixed.toLowerCase())) return maps.lower.get(prefixed.toLowerCase());
  } else if (!COSYEE_KIT_BARE.has(bare)) {
    const prefixed = ${'`'}mcp__cosyee__${'${bare}'}${'`'};
    if (maps.exact.has(prefixed)) return maps.exact.get(prefixed);
    if (maps.lower.has(prefixed.toLowerCase())) return maps.lower.get(prefixed.toLowerCase());
  }
  return -1;
}

function reorderToolArray(arr, getName, maps, preserveAnthropicCacheControl = false) {
  if (!Array.isArray(arr) || arr.length <= 1 || maps.exact.size === 0) {
    return { changed: false, list: arr };
  }
  const decorated = arr.map((item, idx) => {
    const rank = lookupOrder(maps, getName(item));
    return { item, idx, rank: rank >= 0 ? rank : Number.POSITIVE_INFINITY };
  });
  decorated.sort((a, b) => (a.rank - b.rank) || (a.idx - b.idx));
  let changed = false;
  for (let i = 0; i < decorated.length; i++) {
    if (decorated[i].idx !== i) {
      changed = true;
      break;
    }
  }
  if (!changed) return { changed: false, list: arr };

  const next = decorated.map(entry => entry.item);
  if (preserveAnthropicCacheControl) {
    const oldLast = arr[arr.length - 1];
    const newLastIdx = next.length - 1;
    const newLast = next[newLastIdx];
    if (
      oldLast &&
      typeof oldLast === 'object' &&
      oldLast.cache_control !== undefined &&
      newLast !== oldLast
    ) {
      const cacheControl = oldLast.cache_control;
      const oldLastNewIdx = next.indexOf(oldLast);
      if (oldLastNewIdx >= 0) {
        const copyOld = { ...oldLast };
        delete copyOld.cache_control;
        next[oldLastNewIdx] = copyOld;
      }
      if (newLast && typeof newLast === 'object') {
        next[newLastIdx] = { ...newLast, cache_control: cacheControl };
      }
    }
  }
  return { changed: true, list: next };
}

function reorderNames(names, canonicalOrder) {
  if (!Array.isArray(names) || names.length <= 1 || !canonicalOrder.length) return names;
  const maps = buildOrderMaps(canonicalOrder);
  return reorderToolArray(names, n => n, maps, false).list;
}

function extractTopLevelToolName(tool) {
  if (!tool || typeof tool !== 'object') return '';
  if (typeof tool.name === 'string') return tool.name;
  if (typeof tool.function?.name === 'string') return tool.function.name;
  if (typeof tool.custom?.name === 'string') return tool.custom.name;
  return '';
}

/**
 * 按 canonicalOrder 原位稳定重排全 10 类 Provider 请求 payload 中的工具定义数组。
 * 只替换发生顺序变化的工具数组本身，不深拷贝整个 payload、不破坏其他键顺序。
 */
export function reorderProviderPayload(payload, canonicalOrder) {
  if (!payload || typeof payload !== 'object' || !Array.isArray(canonicalOrder) || canonicalOrder.length === 0) {
    return payload;
  }
  const maps = buildOrderMaps(canonicalOrder);

  // 1) OpenAI Chat Completions / Mistral (function.name / custom.name)
  // 2) OpenAI Responses / Codex Responses / Azure / Google Interactions / Anthropic Messages (top-level name)
  if (Array.isArray(payload.tools)) {
    const res = reorderToolArray(payload.tools, extractTopLevelToolName, maps, true);
    if (res.changed) payload.tools = res.list;
  }

  // 3) Google Gemini / Vertex (config.tools[*].functionDeclarations)
  if (Array.isArray(payload.config?.tools)) {
    for (const entry of payload.config.tools) {
      if (entry && typeof entry === 'object' && Array.isArray(entry.functionDeclarations)) {
        const res = reorderToolArray(entry.functionDeclarations, d => d?.name ?? '', maps, false);
        if (res.changed) entry.functionDeclarations = res.list;
      }
    }
  }

  // 4) AWS Bedrock Converse (toolConfig.tools[*].toolSpec.name)
  if (Array.isArray(payload.toolConfig?.tools)) {
    const res = reorderToolArray(payload.toolConfig.tools, t => t?.toolSpec?.name ?? '', maps, false);
    if (res.changed) payload.toolConfig.tools = res.list;
  }

  // 5) pi-messages (context.tools[*].name)
  if (Array.isArray(payload.context?.tools)) {
    const res = reorderToolArray(payload.context.tools, t => t?.name ?? '', maps, false);
    if (res.changed) payload.context.tools = res.list;
  }

  return payload;
}


export default function extension(pi, sdk) {
  // Pi 会吞掉扩展异常；未返回明确结论便会再次发起默认摘要。
  pi.on('session_before_compact', async (event, ctx) => {
    const cancel = { cancel: true };
    let timer, abort;
    try {
      if (event?.reason !== 'manual' || event.signal?.aborted) return cancel;
      const { preparation: prep, signal, customInstructions } = event;
      const model = ctx.model, registry = ctx.modelRegistry;
      if (!model || !prep?.firstKeptEntryId || !Number.isFinite(prep.tokensBefore) || prep.tokensBefore < 0 ||
          !signal || signal.aborted || typeof sdk?.compact !== 'function' || typeof registry?.streamSimple !== 'function' ||
          (!prep.messagesToSummarize?.length && !(prep.isSplitTurn && prep.turnPrefixMessages?.length))) return cancel;
      const controller = new AbortController();
      const stopped = new Promise(resolve => {
        abort = () => { controller.abort(); resolve(cancel); };
        timer = setTimeout(abort, 540000);
        signal.addEventListener('abort', abort, { once: true });
      });
      const run = async () => {
        if (await request('claimPiCompact', { customInstructions }, AbortSignal.any([controller.signal, AbortSignal.timeout(3000)])) !== true || controller.signal.aborted) return cancel;
        const auth = await registry.getApiKeyAndHeaders(model);
        if (!auth?.ok || controller.signal.aborted) return cancel;
        const target = auth.baseUrl ? { ...model, baseUrl: auth.baseUrl } : model;
        const instructions = customInstructions.length === 36 ? undefined : customInstructions.slice(37);
        const stream = (m, context, options) => {
          controller.signal.throwIfAborted();
          return registry.streamSimple(m, context, { ...options, signal: controller.signal, maxRetries: 0 });
        };
        const compaction = await sdk.compact(prep, target, auth.apiKey, auth.headers, instructions,
          controller.signal, ctx.thinkingLevel, stream, auth.env, { enabled: false }, undefined, ctx.sessionManager.getSessionId());
        if (signal.aborted || controller.signal.aborted || typeof compaction?.summary !== 'string' || !compaction.summary.trim() ||
            compaction.firstKeptEntryId !== prep.firstKeptEntryId || compaction.tokensBefore !== prep.tokensBefore) return cancel;
        // 认领后仍可能被宿主撤权，摘要不可直接交回 Pi。
        if (await request('finishPiCompact', { customInstructions }, AbortSignal.any([controller.signal, AbortSignal.timeout(3000)])) !== true || controller.signal.aborted) return cancel;
        return { compaction };
      };
      return await Promise.race([stopped, run()]);
    } catch { return cancel; }
    finally {
      clearTimeout(timer);
      try { if (abort) event.signal.removeEventListener('abort', abort); } catch { return cancel; }
    }
  });
  let socket;
  let seq = 0;
  const pending = new Map();
  let canonicalOrder = parseJsonArray(process.env.COSYEE_PI_CANONICAL_TOOLS) ?? [];
  const bootActiveNative = parseJsonArray(process.env.COSYEE_PI_BOOT_ACTIVE_NATIVE);

  function request(method, params = {}, signal) {
    return new Promise((resolve, reject) => {
      signal?.throwIfAborted();
      if (!socket?.writable) throw new Error('Host unavailable');
      const id = ++seq;
      const abort = () => {
        socket.write(JSON.stringify({ method: 'notifications/cancelled', params: { requestId: id } }) + '\n');
        finish(null, true);
      };
      const finish = (result, failed) => {
        pending.delete(id);
        signal?.removeEventListener('abort', abort);
        if (failed) reject(new Error('Host unavailable'));
        else resolve(result);
      };
      pending.set(id, finish);
      signal?.addEventListener('abort', abort, { once: true });
      socket.write(JSON.stringify({ id, method, params }) + '\n');
    });
  }
  function register(tool) {
    pi.registerTool({
      exposure: tool.exposure, name: tool.name, label: tool.name, description: tool.description, parameters: tool.inputSchema,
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
    socket = connect(process.env.COSYEE_PI_PIPE);
    socket.on('error', () => socket.destroy());
    socket.on('close', () => {
      for (const finish of pending.values()) finish(null, true);
    });
    createInterface({ input: socket }).on('line', line => {
      const m = JSON.parse(line);
      pending.get(m.id)?.(m.result, m.error);
    });
    const { tools } = await request('tools/list');
    const bridgeNames = [];
    const canSearch = pi.getAllTools().some(t => t.name === 'tool_search');
    if (canSearch && tools.some(t => t.exposure === 'deferred')) bridgeNames.push('tool_search');
    for (const tool of tools) {
      const deferred = canSearch && tool.exposure === 'deferred';
      register(deferred ? tool : { ...tool, exposure: 'direct' });
      if (!deferred) bridgeNames.push(tool.name);
    }

    const allRegistered = new Set(pi.getAllTools().map(t => t.name));
    const setActive = pi.setActiveTools ?? pi.setActiveToolsByName;
    if (typeof setActive === 'function') {
      const currentActive = typeof pi.getActiveTools === 'function' ? pi.getActiveTools() : [];
      const desired = [];
      const seen = new Set();
      const addIfRegistered = name => {
        if (typeof name === 'string' && allRegistered.has(name) && !seen.has(name)) {
          seen.add(name);
          desired.push(name);
        }
      };
      for (const name of currentActive) if (!bootActiveNative || bootActiveNative.includes(name) || name.startsWith('mcp__')) addIfRegistered(name);
      if (Array.isArray(bootActiveNative)) {
        for (const name of bootActiveNative) addIfRegistered(name);
      }
      for (const name of bridgeNames) addIfRegistered(name);
      if (desired.length > 0 || bootActiveNative) {
        setActive(reorderNames(desired, canonicalOrder));
      }
    }

    const readyPayload = { tools: pi.getAllTools().map(t => t.name) };
    if (typeof pi.getActiveTools === 'function') {
      readyPayload.activeTools = pi.getActiveTools();
    }
    const readyRes = await request('ready', readyPayload);
    if (Array.isArray(readyRes?.canonicalOrder) && readyRes.canonicalOrder.length > 0) {
      canonicalOrder = readyRes.canonicalOrder;
    }
  });
  pi.on('session_shutdown', () => socket?.end());

  pi.on?.('before_provider_request', event => {
    const payload = event && typeof event === 'object' && 'payload' in event ? event.payload : event;
    if (!payload || typeof payload !== 'object' || canonicalOrder.length === 0) return;
    reorderProviderPayload(payload, canonicalOrder);
    return payload;
  });

  const calls = new Map();
  let injectedMilestone = -1;
  pi.on('agent_end', () => calls.clear());
  pi.on('tool_call', async ({ toolName, toolCallId, input }) => {
    try {
      const matched = pi.getAllTools().filter(t => t.name === toolName);
      const readOnly = matched.length > 0 && matched.every(t => t.annotations?.readOnlyHint === true);
      calls.delete(toolCallId);
      const reason = await request('gate', { toolName, input, readOnly, reminderV17: true });
      if (typeof reason?.reminderTurn === 'string' && reason.reminderTurn) {
        if (typeof toolCallId === 'string' && toolCallId.trim()) calls.set(toolCallId, { turnId: reason.reminderTurn, toolName });
      } else if (reason) return { block: true, reason };
    } catch {
      return { block: true, reason: 'Host unavailable' };
    }
  });
  pi.on('tool_result', async ({ toolName, toolCallId, content, isError }) => {
    if (toolName === 'tool_search') await request('activeTools', { names: pi.getActiveTools() });
    const text = (Array.isArray(content) ? content : []).filter(c => c?.type === 'text').map(c => c.text).join('\n');
    const call = calls.get(toolCallId);
    calls.delete(toolCallId);
    // 1.12 截断的未执行调用也发 execution_start，只有执行后才进入 tool_result。
    // 与原有截短并行，计数只传编号，不重复传工具正文。
    const reminder = call && call.toolName === toolName && typeof isError === 'boolean' && Array.isArray(content)
      ? request('notesReminder', { turnId: call.turnId, toolCallId, isError }, AbortSignal.timeout(3000)).catch(() => null)
      : null;
    let next;
    if (text.length >= 1600 && text.length <= 3000000) {
      try {
        const short = await request('toolResult', { toolName, toolCallId, isError, text });
        if (short) next = [{ type: 'text', text: short }, ...content.filter(c => c?.type !== 'text')];
      } catch { /* 宿主不可用时用原结果 */ }
    }
    const part = reminder && await reminder;
    if (!isError && Number.isSafeInteger(part?.milestone) && typeof part.text === 'string' && part.text.trim()) {
      const receipt = { turnId: call.turnId, milestone: part.milestone };
      if (part.milestone > injectedMilestone) {
        // 拉取成功后再竞争持久交付权；ACK 仅负责清理，即使扩展重建也不会再领。
        const committed = await request('commitNotesReminder', receipt, AbortSignal.timeout(3000)).catch(() => false);
        if (committed !== true) return next ? { content: next } : undefined;
        next = [...(next ?? content), { type: 'text', text: part.text }];
        injectedMilestone = part.milestone;
      }
      void request('ackNotesReminder', receipt, AbortSignal.timeout(3000)).catch(() => {});
    }
    if (next) return { content: next };
  });

}
`;

// 静态别名由当前 Pi 进程的扩展加载器解析，不能从临时目录动态查找 SDK。
export const runtimeExtension = `import * as sdk from '@earendil-works/pi-coding-agent';\n` +
  extension.replace('export default function extension(pi, sdk)', 'function extension(pi, sdk)') +
  '\nexport default function load(pi) { return extension(pi, sdk); }\n';
