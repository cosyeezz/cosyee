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
    const prefixed = `mcp__cosyee__${bare}`;
    if (maps.exact.has(prefixed)) return maps.exact.get(prefixed);
    if (maps.lower.has(prefixed.toLowerCase())) return maps.lower.get(prefixed.toLowerCase());
  } else if (!COSYEE_KIT_BARE.has(bare)) {
    const prefixed = `mcp__cosyee__${bare}`;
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

// 用同一个原生工具名撤下定义，旧的 execute 即使被调用也仍须通过宿主授权。
export function nativeVisibility(pi, order, register) {
  const setActive = pi.setActiveTools ?? pi.setActiveToolsByName;
  const canSet = typeof setActive === 'function';
  const canSee = typeof pi.getActiveTools === 'function';
  const existing = new Set(pi.getAllTools().map(t => t.name));
  const managed = new Map();
  const restore = new Set();
  // 注册与修改活动集是独立调用。中途失败时，下次只重放受影响的定义。
  const repair = new Set();
  let blocked = new Set();
  const exposure = new Map();
  let revision = 0;
  const capabilities = { search: existing.has('tool_search'), update: canSet, visibility: canSee };
  const active = () => canSee ? pi.getActiveTools() : undefined;
  function install(tools, bootNative) {
    const initial = new Set(active() ?? []);
    const offered = new Set();
    for (const tool of tools) {
      if (offered.has(tool.name) || (tool.managed && existing.has(tool.name))) throw new Error('Duplicate Pi tool');
      if (tool.exposure === 'deferred' && !(capabilities.search && canSet && canSee)) {
        throw new Error('Deferred tools unavailable');
      }
      offered.add(tool.name);
    }
    for (const tool of tools) {
      if (tool.managed) {
        managed.set(tool.name, tool);
        exposure.set(tool.name, tool.exposure);
      }
      register(tool);
      if (tool.exposure === 'deferred') {
        initial.delete(tool.name);
        initial.add('tool_search');
      } else initial.add(tool.name);
    }
    const all = new Set(pi.getAllTools().map(t => t.name));
    if ([...managed.keys()].some(name => !all.has(name))) throw new Error('Incomplete Pi tool registration');
    if (canSet) {
      for (const name of bootNative ?? []) if (!managed.has(name)) initial.add(name);
      setActive.call(pi, reorderNames([...initial].filter(n => all.has(n)), order()));
    }
    const names = active();
    if (names?.some(n => managed.get(n)?.exposure === 'deferred')) throw new Error('Unexpected active Pi definitions');
    return { tools: [...all], activeTools: names };
  }
  function apply(policy) {
    if (!Number.isSafeInteger(policy?.revision) || policy.revision < 1 || !Array.isArray(policy.disabled)
      || policy.disabled.some(name => typeof name !== 'string' || !name)) throw new Error('Invalid tool policy');
    if (policy.revision <= revision) return;
    const next = new Set(policy.disabled);
    const desired = new Set(active() ?? []);
    const changed = new Set([...blocked, ...next, ...repair, ...restore]);
    const deferred = new Set();
    const activate = new Set(policy.activate ?? []);
    const updated = new Map(exposure);
    for (const [name, mode] of Object.entries(policy.modes ?? {})) {
      if (!managed.has(name)) continue;
      if (mode === 'disabled') {
        next.add(name);
        continue;
      }
      const value = mode === 'resident' ? 'direct' : mode === 'deferred' ? 'deferred' : null;
      if (!value) throw new Error('Invalid Pi exposure');
      if (value === 'deferred' && !(canSee && canSet && capabilities.search)) {
        next.add(name);
        continue;
      }
      if (exposure.get(name) !== value) changed.add(name);
      updated.set(name, value);
    }
    for (const name of activate) {
      if (!managed.has(name) || next.has(name) || updated.get(name) !== 'deferred'
        || !canSet || !canSee) throw new Error('Invalid Pi activation');
    }
    // 只替换本扩展管理的定义。原生可选工具只移出活动集。
    for (const name of changed) {
      const tool = managed.get(name);
      if (next.has(name)) {
        if (desired.delete(name) && !tool) restore.add(name);
        if (!tool || (blocked.has(name) && !repair.has(name))) continue;
        repair.add(name);
        pi.registerTool({
          name, label: name, exposure: 'hidden', defaultActive: false, description: 'Disabled',
          parameters: { type: 'object', properties: {} },
          async execute() { throw new Error('Tool disabled in current session.'); },
        });
      } else if (tool) {
        repair.add(name);
        const value = updated.get(name);
        register({ ...tool, exposure: value });
        if (value === 'direct') desired.add(name);
        else {
          deferred.add(name);
          desired.delete(name);
        }
      } else if (restore.has(name)) desired.add(name);
    }
    for (const name of activate) {
      deferred.delete(name);
      desired.add(name);
    }
    if (canSet && canSee && (changed.size || activate.size)) {
      setActive.call(pi, reorderNames([...desired], order()));
    }
    const names = active();
    if (names?.some(name => next.has(name) || deferred.has(name))) throw new Error('Pi still exposes disabled tools');
    if ([...activate].some(name => !names?.includes(name))) throw new Error('Pi did not activate requested tools');
    for (const [name, mode] of updated) exposure.set(name, mode);
    for (const name of restore) if (!next.has(name)) restore.delete(name);
    repair.clear();
    blocked = next;
    revision = policy.revision;
  }
  return { capabilities, install, apply, receipt: () => ({ revision, activeTools: active() }) };
}

export default function extension(pi) {
  let socket;
  let visibility;
  let policyReady = false;
  let seq = 0;
  const pending = new Map();
  let canonicalOrder = parseJsonArray(process.env.COSYEE_PI_CANONICAL_TOOLS) ?? [];
  const bootActiveNative = parseJsonArray(process.env.COSYEE_PI_BOOT_ACTIVE_NATIVE);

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
      exposure: tool.exposure, name: tool.name, label: tool.name, description: tool.description, parameters: tool.inputSchema,
      ...(tool.exposure === 'deferred' && { defaultActive: false }),
      async execute(toolUseId, args, signal, onUpdate) {
        const result = await request('tools/call', {
          name: tool.name, arguments: args, _meta: { 'claudecode/toolUseId': toolUseId },
        }, signal, onUpdate);
        if (result.isError) throw new Error(result.content.map(c => c.text).join('\n'));
        return result;
      },
    });
  }

  async function installLegacy(tools) {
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
      for (const name of currentActive) addIfRegistered(name);
      if (Array.isArray(bootActiveNative)) {
        for (const name of bootActiveNative) addIfRegistered(name);
      }
      for (const name of bridgeNames) addIfRegistered(name);
      if (desired.length > 0) {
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
  }

  pi.on('session_start', async () => {
    policyReady = false;
    visibility = nativeVisibility(pi, () => canonicalOrder, register);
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
      if (msg.method === 'toolPolicy') {
        try {
          if (!policyReady) throw new Error('Pi policy not negotiated');
          visibility.apply(msg);
          socket.send(JSON.stringify({ ack: msg.id, ...visibility.receipt() }));
        } catch {
          socket.send(JSON.stringify({ ack: msg.id, error: 'Pi visibility update failed' }));
        }
        return;
      }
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
    const { tools, policyVersion } = await request('tools/list', visibility.capabilities);
    if (policyVersion !== undefined && policyVersion !== 1) throw new Error('Unsupported Pi tool policy');
    // Legacy hosts supply only canonicalOrder. Never downgrade a managed catalog.
    if (policyVersion === undefined && !tools.some(tool => tool.managed)) {
      await installLegacy(tools);
      return;
    }
    const readyRes = await request('ready', visibility.install(tools, bootActiveNative));
    if (Array.isArray(readyRes?.canonicalOrder) && readyRes.canonicalOrder.length > 0) {
      canonicalOrder = readyRes.canonicalOrder;
    }
    visibility.apply(readyRes);
    policyReady = true;
    const receipt = visibility.receipt();
    await request('activeTools', { revision: receipt.revision, names: receipt.activeTools });
  });
  pi.on('session_shutdown', () => socket?.close());

  pi.on?.('before_provider_request', event => {
    const payload = event && typeof event === 'object' && 'payload' in event ? event.payload : event;
    if (!payload || typeof payload !== 'object' || canonicalOrder.length === 0) return;
    reorderProviderPayload(payload, canonicalOrder);
    return payload;
  });

  pi.on('tool_call', async ({ toolName, input }) => {
    try {
      const reason = await request('gate', { toolName, input });
      if (reason) return { block: true, reason };
    } catch {
      return { block: true, reason: 'Host unavailable' };
    }
  });
  pi.on('tool_result', async ({ toolName, input, content }) => {
    if (toolName === 'tool_search' && !policyReady) {
      await request('activeTools', { names: pi.getActiveTools() });
    } else if (toolName === 'tool_search') {
      const receipt = visibility.receipt();
      await request('activeTools', { revision: receipt.revision, names: receipt.activeTools });
    }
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
