import { piModelProbe } from './probe.js';
import { PiInputBoundary } from './inputBoundary.js';
import { randomUUID } from 'node:crypto';
import { access, mkdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { preferContextWindow, resolveContextWindow, type ContextWindowResult, type EngineCompaction, type EngineError, type EngineModel } from '@cosyee/shared';
import { fault, notSent, type EngineFault, type DriverCompactOptions, type DriverContext, type DriverInventory, type DriverMessage,
  resolvedTools, type DriverPatch, type DriverStart, type NativeSessionRef } from '../../contract.js';
import type { SessionSpec } from '../../spec.js';
import { safeName } from '../acp/migrate.js';
import { agentToolInScope, effectivePolicy } from '../../resources/tools.js';
import { ADAPTER_DECLARATIONS } from '../declarations.js';
import { policyAllowed } from '../acp/policy.js';
import { systemText, textContent } from '../acp/resources.js';
import { bounded, cliError, piCompactError, spawnRpc, type Cli, type Json } from '../acp/rpc.js';
import { createDriver, environment, modelProbes, number, Session, type Emit, type Turn } from '../acp/session.js';
import {
  effortToPiLevel, effortsForLevels, isPiAuthError, mergePiCapabilities, normalizePiLevel, parsePiModelList,
  parsePiThinkingLevels, piLevelToEffort, piModelsRevision, piReloadModelsExtensionSource,
  PI_RELOAD_MODELS_COMMAND, readPiCapabilitiesFromDir, supportedPiLevels,
  type PiCapabilityMap,
} from './levels.js';
import { identityEnv } from '../codex/common/resources.js';
import { shorten } from '../../shared/toolOutput.js';
import { connectPiReminder } from '../../shared/piReminder.js';
import { runtimeExtension } from './extension.js';
import { native, piToolShape } from './tools.js';

const rawModels = new WeakMap<object, Json[]>();
const modelRevisions = new WeakMap<object, string>();
/** 压缩由运行时统一计时，这里只兜底，不能更早放弃 */
const COMPACT_WAIT_MS = 600_000;

function parseModels(models: Json[], provider?: string, capabilities?: PiCapabilityMap,
  current?: { model: string; levels: readonly string[] } | null): EngineModel[] {
  return parsePiModelList({ models }, provider, {
    ...(capabilities ? { capabilities } : {}),
    ...(current ? { current } : {}),
  }).map(m => ({
    id: m.provider + '/' + m.id,
    label: m.name,
    contextWindow: number(m.contextWindow),
    efforts: effortsForLevels(m.levels),
    ...(m.defaultEffort ? { defaultEffort: m.defaultEffort } : {}),
    ...(m.effortDescriptions ? { effortDescriptions: m.effortDescriptions } : {}),
    ...(m.unsupportedEfforts?.length ? { unsupportedEfforts: m.unsupportedEfforts } : {}),
    images: m.images,
  }));
}

async function images(messages: DriverMessage[], cwd: string) {
  const list = [];
  let bytes = 0;
  for (const m of messages) for (const part of m.content) {
    const files = part.type === 'text' ? Array.from(part.text.matchAll(/@"([^"]+\.(?:png|jpe?g|gif|webp))"/gi), x => x[1]) : [];
    const attachments = part.type === 'image' ? [part] : files.map(file => ({ path: file, data: undefined, mediaType: undefined }));
    for (const item of attachments) {
      const mimeType = item.mediaType ?? 'image/' + path.extname(item.path ?? '').slice(1).toLowerCase().replace(/^jpg$/, 'jpeg');
      if (!/^image\/(png|jpeg|gif|webp)$/.test(mimeType)) throw fault('INVALID_ARGUMENT', '不支持该图片格式');
      let data = item.data;
      if (!data && item.path) {
        const file = await realpath(path.resolve(cwd, item.path));
        const rel = path.relative(await realpath(cwd), file);
        if (part.type === 'text' && (rel.startsWith('..') || path.isAbsolute(rel))) throw fault('INVALID_ARGUMENT', '图片超出项目目录');
        const info = await stat(file);
        if (!info.isFile() || info.size + bytes > 16 * 1024 * 1024) throw fault('INVALID_ARGUMENT', '图片过大或无法读取');
        data = await readFile(file, 'base64');
      }
      if (!data || (bytes += Buffer.byteLength(data, 'base64')) > 16 * 1024 * 1024 || !/^[a-zA-Z0-9+/]+={0,2}$/.test(data))
        throw fault('INVALID_ARGUMENT', '图片数据无效或过大');
      list.push({ type: 'image', data, mimeType });
    }
  }
  return list;
}

export class PiSession extends Session {
  private readonly sessionSpec: SessionSpec;
  private file = '';
  private seen?: DriverInventory;
  private levelsFailed = false;
  private streamed = new Map<number, string>();
  // Pi 的 responseId 可能到 message_end 才有，按原生消息边界给整条流同一个身份。
  private assistantId = randomUUID();
  private inputs = new PiInputBoundary();
  /** 已换成截短版的工具结果原文，界面仍显示它 */
  private originals = new Map<string, string>();
  private error?: EngineError;
  private rawAuthError?: string;
  private stopReason = 'stop';
  private trigger?: 'manual' | 'auto';
  private compactResult?: {
    operationId?: string;
    phase?: 'running' | 'ended';
    failed?: boolean;
    error?: EngineFault;
    resolve(data?: EngineCompaction): void;
  };
  private compactBlocked = false;
  private provider?: string;
  private seq = 0;
  private readonly recorded = new Set<string>();

  constructor(ctx: DriverContext, cli: Cli, spec: DriverStart, emit: Emit, dir: string) {
    super(ctx, cli, spec, emit, dir, 'pi');
    this.sessionSpec = spec.spec;
    connectPiReminder(spec.spec, this.bridge);
  }

  protected override finish(rawReason: string, error?: EngineError) {
    const active = !!this.turn;
    const interrupted = this.interrupted;
    const authMessage = !interrupted
      ? (this.rawAuthError ?? (error?.code === 'AUTH_REQUIRED' ? error.message : undefined))
      : undefined;
    this.rawAuthError = undefined;
    this.streamed.clear();
    super.finish(rawReason, error);
    if (!active || interrupted) return;
    if (authMessage) {
      void this.ctx.host.call('noteAuth', { ok: false, message: authMessage }).catch(() => {});
    } else if (!error) {
      void this.ctx.host.call('noteAuth', { ok: true }).catch(() => {});
    }
  }

  protected override hasGate() { return true; }

  private permitted(name: string) {
    if (name === 'EnterPlanMode' || name === 'ExitPlanMode') return false;
    const policy = effectivePolicy(this.resources.tools, !this.sessionSpec.policy.interactive);
    const tool = resolvedTools(this.resources).find(t => t.name === name);
    if (tool) return agentToolInScope(this.sessionSpec, name) && policyAllowed('pi', policy, 'mcp__cosyee__' + name, tool.category);
    if (name.startsWith('mcp__')) return this.resources.mcp.some(m => name.startsWith('mcp__' + m.name + '__')) &&
      policyAllowed('pi', policy, name);
    return Object.hasOwn(native, name) && policyAllowed('pi', policy, name, native[name]);
  }

  async boot() {
    const s = this.spec;
    const env = environment(s.account);
    this.provider = env.COSYEE_PI_PROVIDER;
    const sessions = s.spec.persistence === 'ephemeral' ? this.dir : path.join(s.account.home, 'sessions');
    await mkdir(sessions, { recursive: true, mode: 0o700 });
    const uuid = this.native?.kind === 'uuid' ? safeName(this.native.id) : undefined;
    if (uuid && !s.systemPrompt) s.systemPrompt = await readFile(path.join(s.account.home, 'prompts', uuid + '.md'), 'utf8')
      .catch(e => { if (e.code !== 'ENOENT') throw e; return ''; });
    this.file = path.join(sessions, this.native && !uuid ? safeName(this.native.id) : safeName(s.sessionId) + '.jsonl');
    const ext = path.join(this.dir, 'cosyee-pi.mjs');
    const reloadExt = path.join(this.dir, 'cosyee-reload-models.mjs');
    const reloadMarker = path.join(this.dir, 'reload-marker.json');
    const prompt = path.join(this.dir, 'prompt.md');
    await Promise.all([
      writeFile(ext, runtimeExtension),
      writeFile(reloadExt, piReloadModelsExtensionSource),
      writeFile(prompt, systemText(s), { mode: 0o600 }),
      this.bridge.listen(),
    ]);
    const args = ['--mode', 'rpc', '--session-dir', sessions, ...uuid ? ['--session-id', uuid] : ['--session', this.file],
      '--no-extensions', '--no-skills', '--no-themes', '--no-prompt-templates', '--no-approve', '-e', ext, '-e', reloadExt,
      '--append-system-prompt', prompt];
    const mcp = await this.bridge.mcp(this.dir, true);
    if (!mcp.length) args.push('--no-mcp');
    else {
      const file = path.join(this.dir, 'mcp.json');
      await writeFile(file, JSON.stringify({ mcpServers: Object.fromEntries(mcp.map(({ name, transport, ...m }) =>
        [name, { type: transport, ...m }])) }), { mode: 0o600 });
      args.push('--mcp-config', file);
    }
    const exclude = Object.keys(native).filter(n => !this.permitted(n));
    if (exclude.length) args.push('--exclude-tools', exclude.join(','));
    const bootNative = this.sessionSpec.launch.nativeToolSet;
    if (!bootNative) throw fault('INTERNAL', 'Pi 会话属性缺少自带工具组');
    const active = (bootNative === 'task' ? ['read', 'grep', 'find', 'ls', 'bash', 'edit', 'write', 'powershell'] :
      bootNative === 'none' ? [] : ADAPTER_DECLARATIONS.pi.policy.mainActive).filter(n => this.permitted(n));
    if (s.resources.tools.only) for (const n of s.resources.tools.only) {
      if (Object.hasOwn(native, n) && this.permitted(n) && !active.includes(n)) active.push(n);
    }
    const bin = this.cli.args?.[0];
    if (bin && this.permitted('tool_search')) {
      const search = path.join(path.dirname(bin), 'extensions', 'tool-search', 'index.js');
      if (await access(search).then(() => true, () => false)) args.push('-e', search);
    }
    this.bridge.gate = name => this.permitted(name);
    this.bridge.shape = async ({ toolName, toolCallId, isError, text }, signal) => {
      if (!this.bridge.permitted('tool_result_search') || typeof text !== 'string') return null;
      const own = this.bridge.tools.some(t => t.name === toolName);
      const short = await shorten(this.ctx.host, { sessionId: s.sessionId, turnId: this.bridge.turnId, toolUseId: toolCallId,
        toolName: own ? 'mcp__cosyee__' + toolName : String(toolName), isError: !!isError, text }, signal);
      if (short) {
        this.originals.set(toolCallId, text);
        if (this.originals.size > 64) this.originals.delete(this.originals.keys().next().value!);
      }
      return short;
    };
    this.bridge.seen = (names, enabled) => {
      const tools = names.map(name => {
        const t = this.bridge.tools.find(t => t.name === name);
        const server = mcp.find(m => name.startsWith('mcp__' + m.name + '__'))?.name;
        const source = t ? 'cosyee' as const : server ? 'mcp' as const : 'builtin' as const;
        return { id: t ? 'mcp__cosyee__' + name : name, name, source, category: t?.category ?? native[name] ?? 'other',
          server, visible: enabled.includes(name) };
      });
      const cosyee = tools.filter(t => t.source === 'cosyee');
      this.seen = {
        tools,
        mcp: [
          ...(cosyee.length ? [{ name: 'cosyee', source: 'cosyee' as const, state: 'connected' as const,
            toolIds: cosyee.map(t => t.id) }] : []),
          ...mcp.map(m => {
            const toolIds = tools.filter(t => t.server === m.name).map(t => t.id);
            return { name: m.name, source: 'session' as const, state: toolIds.length ? 'connected' as const : 'unknown' as const, toolIds };
          }),
        ],
      };
    };
    // 宿主按本会话编号核对启动归属，核对后再换成发起会话（缺父会话号时传空串指示宿主省略 COSYEE_SESSION_ID）。
    const identity = identityEnv(this.sessionSpec);
    Object.assign(env, identity, { COSYEE_SESSION_ID: s.sessionId,
      COSYEE_PI_PARENT_SESSION: identity.COSYEE_SESSION_ID ?? '',
      COSYEE_PI_PIPE: this.bridge.pipe,
      COSYEE_PI_RELOAD_MARKER: reloadMarker,
      COSYEE_PI_CANONICAL_TOOLS: JSON.stringify([...Object.keys(native), ...this.bridge.tools.map(t => t.name)]),
      COSYEE_PI_BOOT_ACTIVE_NATIVE: JSON.stringify(active) });
    // 能力写在账号目录的 models.json，要赶在进程读取之前补好；强刷时目录安全与同步错误必须直接抛回调用方
    const refresh = modelProbes.get(s)?.fresh === true;
    const callPrepare = this.ctx.host.call('prepare', refresh ? { refresh: true } : {});
    const prepared = (refresh ? await callPrepare : await callPrepare.catch(() => null)) as { ticket?: number } | null;
    modelRevisions.set(this, piModelsRevision(s.account.home));
    if (this.closed) throw fault('SESSION_CLOSED', '会话已关闭');
    if (this.sessionSpec.launch.textOnly && this.sessionSpec.persistence === 'ephemeral' &&
        !this.sessionSpec.policy.interactive && s.cwd === this.ctx.workDir &&
        s.systemPrompt === '' && s.resources.tools.only?.length === 0 && !s.resources.mcp.length &&
        !resolvedTools(s.resources).length && !s.resources.skills.length) {
      Object.defineProperty(env, piModelProbe, { value: {
        accountId: s.account.accountId, cwd: this.ctx.workDir, sessionId: s.sessionId,
      } });
    }
    const rpc = this.rpc = spawnRpc(this.ctx, this.cli, args, s.cwd, env, true);
    rpc.event = e => this.receive(e);
    const state = await rpc.request('get_state');
    if (!this.seen) throw fault('ENGINE_UNAVAILABLE', 'Pi 工具扩展未就绪');
    if (this.seen.tools.some(t => t.visible && !this.permitted(t.name))) throw fault('UNSUPPORTED', 'Pi 仍暴露已禁用工具');
    this.file = state.sessionFile || this.file;
    this.native = uuid ? { kind: 'uuid', id: uuid } : this.fileRef(this.file);
    const modelsData = await rpc.request('get_available_models');
    const levelsData = await this.thinkingLevels();
    if (refresh) await this.ctx.host.call('checkDir', {});
    const raw = Array.isArray(modelsData.models) ? modelsData.models : [];
    rawModels.set(this, raw);
    const currentId = state.model && typeof state.model.id === 'string'
      && (!this.provider || state.model.provider === this.provider) ? state.model.id : null;
    const currentLevels = levelsData ? parsePiThinkingLevels(levelsData) : null;
    this.models = parseModels(raw, this.provider, readPiCapabilitiesFromDir(s.account.home),
      currentId && currentLevels ? { model: currentId, levels: currentLevels } : null);
    const noteCall = this.ctx.host.call('noteModels', {
      ...(typeof prepared?.ticket === 'number' ? { ticket: prepared.ticket } : {}),
      ...(refresh ? { refresh: true } : {}),
      models: this.models.map(m => {
        const slash = m.id.indexOf('/');
        return {
          provider: slash >= 0 ? m.id.slice(0, slash) : (this.provider ?? ''),
          id: slash >= 0 ? m.id.slice(slash + 1) : m.id,
          contextWindow: m.contextWindow ?? null,
        };
      }),
    });
    if (refresh) await noteCall;
    else await noteCall.catch(() => {});
    const current = state.model && state.model.provider + '/' + state.model.id;
    this.model = current ?? '';
    const model = s.model || (this.provider && state.model?.provider !== this.provider ? this.models[0]?.id : undefined);
    if (this.provider && state.model?.provider !== this.provider && !model) throw fault('MODEL_UNAVAILABLE', '账号没有可用的 Pi 模型');
    await this.apply({ model, effort: s.effort });
    rpc.onExit = e => this.crash(e.error);
  }

  private fileRef(file: string): NativeSessionRef {
    const root = this.spec.spec.persistence === 'ephemeral' ? this.dir : path.join(this.spec.account.home, 'sessions');
    if (path.dirname(file) !== root) throw fault('INVALID_ARGUMENT', 'Pi 会话超出账号历史目录');
    return { kind: 'file', id: safeName(path.basename(file)) };
  }

  /** 空闲时发现 models.json 变化：通过注入扩展要求运行中的 Pi 重载模型，不中断在途回合 */
  private async syncModelConfig(): Promise<'none' | 'reloaded' | 'pending'> {
    const dir = this.spec.account.home;
    const revision = piModelsRevision(dir);
    const previous = modelRevisions.get(this);
    if (previous === undefined) {
      modelRevisions.set(this, revision);
      return 'none';
    }
    if (previous === revision) return 'none';
    if (this.turn || this.compacting) return 'pending';
    const reopen = 'Pi 模型配置已更新，但当前会话无法安全重载模型，请重新打开会话';
    const marker = path.join(this.dir, 'reload-marker.json');
    try {
      await rm(marker, { force: true });
      const commandsData = await this.rpc.request('get_commands');
      const commands = Array.isArray(commandsData.commands) ? commandsData.commands as Json[] : [];
      if (!commands.some(c => c && c.name === PI_RELOAD_MODELS_COMMAND)) throw fault('UNSUPPORTED', reopen);
      const result = await this.rpc.request('prompt', { message: '/' + PI_RELOAD_MODELS_COMMAND });
      if (!result || result.disposition !== 'handled') throw fault('UNSUPPORTED', reopen);
      let markerResult: Json | null = null;
      try { markerResult = JSON.parse(await readFile(marker, 'utf8')) as Json; } catch { /* handled below */ }
      if (!markerResult || markerResult.ok !== true) {
        const detail = typeof markerResult?.error === 'string' && markerResult.error ? '：' + markerResult.error : '';
        throw fault('UNSUPPORTED', 'Pi 模型配置已更新，但当前会话未能安全重载模型' + detail + '，请重新打开会话');
      }
      const modelsData = await this.rpc.request('get_available_models');
      rawModels.set(this, Array.isArray(modelsData.models) ? modelsData.models : []);
      // 只确认本次请求前的指纹；RPC 期间发生的密钥轮换留待下一次同步。
      modelRevisions.set(this, revision);
      return 'reloaded';
    } catch (e) {
      if (e instanceof Error && e.message.includes('请重新打开会话')) throw e;
      const detail = e instanceof Error && e.message ? '（' + e.message + '）' : '';
      throw fault('UNSUPPORTED', reopen + detail);
    }
  }

  private async thinkingLevels() {
    try { return await this.rpc.request('get_available_thinking_levels'); }
    catch {
      // 旧版 Pi 仍可从元数据推导，但不能再按探测成功关闭。
      this.levelsFailed = true;
      return null;
    }
  }

  async apply(patch: DriverPatch) {
    const reload = await this.syncModelConfig();
    const failUnsupported = (message: string): never => {
      if (reload === 'pending') {
        throw fault('UNSUPPORTED', 'Pi 模型配置已更新，当前回合仍在进行，无法安全重载模型；请等待本轮结束后重试，或重新打开会话');
      }
      throw fault('UNSUPPORTED', message);
    };
    if (reload === 'reloaded') {
      this.models = parseModels(rawModels.get(this) ?? [], this.provider,
        readPiCapabilitiesFromDir(this.spec.account.home));
    }
    let selected = this.model;
    let syncModel = reload === 'reloaded';
    if (patch.model) {
      const model = this.models.find(m => m.id === patch.model || m.id === this.provider + '/' + patch.model);
      if (!model) throw fault('MODEL_UNAVAILABLE', '指定的 Pi 模型不可用');
      selected = model.id;
      syncModel = true;
    }
    if (syncModel) {
      const i = selected.indexOf('/');
      if (i <= 0 || i === selected.length - 1) throw fault('MODEL_UNAVAILABLE', '指定的 Pi 模型不可用');
      try {
        await this.rpc.request('set_model', { provider: selected.slice(0, i), modelId: selected.slice(i + 1) });
      } catch (e) {
        if (reload === 'reloaded') {
          const detail = e instanceof Error && e.message ? '（' + e.message + '）' : '';
          throw fault('UNSUPPORTED', 'Pi 模型配置已更新，当前会话无法重新同步模型，请重新打开会话' + detail);
        }
        throw e;
      }
    }
    const caps = readPiCapabilitiesFromDir(this.spec.account.home);
    const levels = await this.thinkingLevels();
    const rpcLevels = levels ? parsePiThinkingLevels(levels) : null;
    const raw = rawModels.get(this) ?? [];
    const rawCurrent = raw.find((m) => m && m.provider + '/' + m.id === selected) ?? null;
    const bare = rawCurrent && typeof rawCurrent.id === 'string'
      ? rawCurrent.id : selected.slice(selected.indexOf('/') + 1);
    const merged = mergePiCapabilities(rpcLevels ?? supportedPiLevels(rawCurrent), caps[bare]);
    if (raw.length) {
      this.models = parseModels(raw, this.provider, caps,
        rpcLevels !== null ? { model: bare, levels: rpcLevels } : null);
    } else {
      const i = this.models.findIndex(m => m.id === selected);
      if (i >= 0) this.models[i] = {
        ...this.models[i]!, efforts: effortsForLevels(merged.levels),
        ...(merged.defaultEffort ? { defaultEffort: merged.defaultEffort } : {}),
        ...(merged.effortDescriptions ? { effortDescriptions: merged.effortDescriptions } : {}),
        ...(merged.unsupportedEfforts?.length ? { unsupportedEfforts: merged.unsupportedEfforts } : {}),
      };
    }
    const m = this.models.find(m => m.id === selected);
    let targetLevel: string | null = null;
    if (patch.effort !== undefined) {
      if (patch.effort) {
        const level = normalizePiLevel(patch.effort);
        const effort = level ? piLevelToEffort(level) : null;
        if (effort === 'none') {
          if (!merged.levels.includes('off')) failUnsupported('当前模型不支持该思考强度');
          targetLevel = 'off';
        } else if (m?.efforts.length) {
          if (!effort || !m.efforts.includes(effort)) failUnsupported('当前模型不支持该思考强度');
          const piLevel = effortToPiLevel(effort as string);
          if (!piLevel || !merged.levels.includes(piLevel)) failUnsupported('当前模型不支持该思考强度');
          targetLevel = piLevel;
        } else {
          failUnsupported('模型没有可选思考强度');
        }
      } else if (m?.efforts.length) {
        const wanted = m.defaultEffort && m.efforts.includes(m.defaultEffort) ? m.defaultEffort : m.efforts[0]!;
        const level = effortToPiLevel(wanted);
        if (!level || !merged.levels.includes(level)) failUnsupported('当前模型不支持该思考强度');
        targetLevel = level;
      }
    } else if (patch.model || reload === 'reloaded') {
      // 模型变化后保留仍有效的强度；无效时取有效默认/首档
      const currentLevel = typeof this.effort === 'string' && this.effort ? normalizePiLevel(this.effort) : null;
      const currentEffort = currentLevel ? piLevelToEffort(currentLevel) : null;
      let wanted: string | undefined;
      if (currentEffort && m?.efforts.includes(currentEffort)) {
        wanted = currentEffort;
      } else if (m?.efforts.length) {
        wanted = m.defaultEffort && m.efforts.includes(m.defaultEffort) ? m.defaultEffort : m.efforts[0]!;
      }
      if (wanted) {
        const level = effortToPiLevel(wanted);
        if (!level || !merged.levels.includes(level)) failUnsupported('当前模型不支持该思考强度');
        targetLevel = level;
      } else if (merged.levels.includes('off')) {
        targetLevel = 'off';
      }
    }
    if (targetLevel !== null) await this.rpc.request('set_thinking_level', { level: targetLevel });
    const state = await this.rpc.request('get_state');
    const actualModel = state.model && typeof state.model.provider === 'string' && typeof state.model.id === 'string'
      ? state.model.provider + '/' + state.model.id : this.model;
    if (syncModel && actualModel !== selected) throw fault('MODEL_UNAVAILABLE', 'Pi 没有采用指定模型');
    if (actualModel) {
      const changed = actualModel !== this.model;
      this.model = actualModel;
      if (changed) {
        this.modelGeneration++;
        this.lastWindow = null;
        if (this.started) {
          const win = resolveContextWindow({ catalog: this.window(), model: this.model });
          this.lastWindow = win.tokens !== null ? win : null;
          this.contextUsage(this.usage?.usedTokens ?? null, win.tokens, this.usage?.estimated ?? false, undefined, win.source);
        }
      }
    }
    const actualLevel = typeof state.thinkingLevel === 'string' ? normalizePiLevel(state.thinkingLevel) : null;
    if (targetLevel !== null && actualLevel !== targetLevel) throw fault('UNSUPPORTED', 'Pi 没有采用指定思考档位');
    if (actualLevel) this.effort = piLevelToEffort(actualLevel);
    else if (typeof state.thinkingLevel === 'string') this.effort = state.thinkingLevel === 'off' ? 'none' : state.thinkingLevel;
    this.emit({ kind: 'settings', data: { model: this.model, effort: this.effort } });
  }

  private lastWindow: ContextWindowResult | null = null;
  private modelGeneration = 0;
  async inventory() { return this.seen!; }
  override async context() {
    const rpc = this.rpc, gen = this.modelGeneration;
    const stats = await rpc.request('get_session_stats');
    if (rpc !== this.rpc || gen !== this.modelGeneration || this.closed) return this.usage ?? null;
    const c = stats.contextUsage;
    if (c) {
      const tokens = number(c.tokens);
      const measured = number(c.contextWindow);
      if (tokens === null && !this.usage) {
        if (measured !== null) {
          this.lastWindow = preferContextWindow(this.lastWindow, resolveContextWindow({ measured }));
        }
        return null;
      }
      const win = preferContextWindow(this.lastWindow, resolveContextWindow({ measured, catalog: this.window(), model: this.model }));
      this.lastWindow = win;
      this.contextUsage(tokens, win.tokens, false, undefined, win.source);
    }
    return this.usage ?? null;
  }
  private window() { return this.models.find(m => m.id === this.model)?.contextWindow ?? null; }

  private async content(messages: DriverMessage[]) {
    return { message: await textContent(messages, this.resources), images: await images(messages, this.spec.cwd) };
  }

  async prompt(turn: Turn) {
    this.requireIdle();
    const params = await this.content(turn.messages);
    this.requireIdle();
    this.error = undefined;
    this.stopReason = 'stop';
    const compact = /^\/compact(?:\s+([\s\S]*))?$/.exec(params.message.trim());
    const sent = compact ? undefined : this.rpc.request('prompt', params, 30_000, turn.messages[0]?.messageId, COMPACT_WAIT_MS);
    this.begin(turn);
    // RPC 的确认与 agent_settled 分离。压缩期间也允许调用方中断。
    void (sent ?? this.runCompact({ focus: compact?.[1] })).then(() => {
      if (compact && this.turn === turn) this.finish('stop');
    }, e => {
      if (this.turn !== turn) return;
      const error = cliError(e);
      if (error.code === 'TIMEOUT') this.crash(error.error);
      else this.finish('error', error.error);
    });
  }

  async steer(m: DriverMessage) {
    if (!this.turn) throw notSent(fault('CONFLICT', '当前没有正在执行的回合'));
    const turn = this.turn;
    const payload = await this.content([m]).catch(e => { throw notSent(e); });
    if (this.turn !== turn) throw notSent(fault('CONFLICT', '原回合已结束'));
    const inputs = this.inputs;
    inputs.offer(m.messageId, payload.message);
    let queued = false;
    try {
      const reply = await this.rpc.request('steer', payload, 30_000, m.messageId);
      queued = reply?.disposition === 'queued';
    } finally { inputs.settle(m.messageId, queued); }
    this.emit({ kind: 'steer.consumed', data: { messageId: m.messageId } });
  }

  async interrupt(o?: { fastCancel?: boolean }) {
    if (!this.turn || this.interrupted) return;
    this.interrupted = true;
    this.bridge.cancel();
    this.watch(10_000, () => this.crash(fault('TIMEOUT', '中断 Pi 超时').error));
    const closing = Boolean(this.sessionSpec.launch.fastCancel) && Boolean(o?.fastCancel);
    try {
      await this.rpc.request('abort', {}, closing ? 500 : 5000);
    } catch (e) {
      const error = cliError(e);
      if (closing && error.code === 'TIMEOUT') {
        // Pi RPC 读到 EOF 可自行退出；先等真实退出，超时才让原 shutdown 路径终止进程树。
        const proc = this.rpc.process;
        proc.child.stdin?.end();
        // 扩展的工具管道也会保活事件循环；不等进程退出才断开它。
        const disconnect = this.bridge.close().catch(error => this.report(error));
        await bounded(Promise.all([proc.exited, disconnect]), 5000).catch(() => {});
      }
      this.crash(error.error);
    }
    await this.settled;
  }

  protected override async shutdown() {
    this.compactResult?.resolve();
    const probe = modelProbes.get(this.spec);
    const graceful = probe ? probe.complete && !this.levelsFailed : this.sessionSpec.launch.fastCancel;
    if (graceful && !this.interrupted && this.rpc) {
      // 工具扩展的管道和 stdin 都能保活 Pi；只结束 stdin 仍会走强杀回退。
      await Promise.all([this.rpc.stop(true), this.bridge.close().catch(error => this.report(error))]);
    } else await super.shutdown();
  }

  async compact(o: DriverCompactOptions) {
    this.requireIdle();
    // 独立压缩不经过 begin，不能继承已结算回合的中断状态。
    this.interrupted = false;
    await this.runCompact(o);
  }

  private async runCompact({ focus, operationId }: DriverCompactOptions) {
    if (this.compactBlocked) throw fault('CONFLICT', '上次 Pi 压缩未确认，请重新启动会话后重试');
    this.compacting = true;
    // 旧调用兼容只给 end 的 CLI。私有标记必须等到可识别的手动 start。
    this.trigger = operationId === undefined ? 'manual' : undefined;
    let sent = false, replied = false;
    let timer: NodeJS.Timeout | undefined;
    const done = new Promise<EngineCompaction | undefined>(resolve => {
      this.compactResult = { operationId, resolve };
      timer = setTimeout(() => resolve(undefined), COMPACT_WAIT_MS);
    });
    try {
      const response = this.rpc.request('compact', focus ? { customInstructions: focus } : {}, COMPACT_WAIT_MS);
      sent = true;
      await response;
      replied = true;
      const data = await done;
      if (data?.phase !== 'done') throw fault('TIMEOUT', 'Pi 压缩未完成');
      // 包括 /compact 在内，手动成功必须同时取得结束事件和 RPC 应答。
      this.emit({ kind: 'compaction', ...(operationId !== undefined && { operationId }), data });
    } catch (e) {
      // 只有应答有请求号。发出后失败，旧进程迟到的 start/end 无法和下次压缩区分。
      // 事件和应答都已明确失败时不会再有迟到回执，可以重试。
      if (sent && (replied || !this.compactResult?.failed)) this.compactBlocked = true;
      throw this.compactResult?.error ?? e;
    } finally {
      clearTimeout(timer);
      this.compactResult = undefined;
      this.trigger = undefined;
      this.compacting = false;
    }
  }

  private async branch(dropTurns: number, restore: boolean) {
    this.requireIdle();
    let entryId;
    if (dropTurns) {
      const { messages } = await this.rpc.request('get_fork_messages');
      entryId = messages?.at(-dropTurns)?.entryId;
      if (!entryId) throw fault('SESSION_NOT_FOUND', '无法定位 Pi 分叉点');
    }
    let changed = false;
    try {
      const res = await this.rpc.request(entryId ? 'fork' : 'clone', { entryId });
      if (res.cancelled) throw fault('CANCELLED', 'Pi 取消分叉');
      changed = true;
      const { sessionFile } = await this.rpc.request('get_state');
      if (!sessionFile || sessionFile === this.file) throw fault('CONFLICT', 'Pi 分叉未切换文件');
      const ref = this.fileRef(sessionFile);
      if (!restore) {
        this.native = ref;
        this.file = sessionFile;
        this.usage = undefined;
        changed = false;
      }
      return ref;
    } finally {
      if (changed) {
        const res = await this.rpc.request('switch_session', { sessionPath: this.file });
        if (res.cancelled || (await this.rpc.request('get_state')).sessionFile !== this.file) {
          const e = fault('CONFLICT', 'Pi 原分支恢复失败');
          this.crash(e.error);
          throw e;
        }
      }
    }
  }
  rewind(o: { dropTurns: number }) { return this.branch(o.dropTurns, false); }
  fork(o: { dropTurns: number }) { return this.branch(o.dropTurns, true); }

  protected override begin(turn: Turn) {
    this.inputs = new PiInputBoundary();
    this.recorded.clear();
    super.begin(turn);
  }

  private record(u: Json, mid?: string, timestamp?: number) {
    if (!u) return;
    const values = { input: number(u.input), output: number(u.output), cacheRead: number(u.cacheRead), cacheWrite: number(u.cacheWrite) };
    const reasoning = number(u.reasoning), cost = number(u.cost?.total);
    const tokens = [...Object.values(values), reasoning];
    if (tokens.some(n => n !== null && !Number.isSafeInteger(n)) || (!tokens.some(Boolean) && !cost)) return;
    // 无编号时只合并同轮同时间戳的相同计量点，不拿用量本身猜请求身份。
    const key = mid ? `id:${mid}` : Number.isFinite(timestamp) ? `at:${timestamp}:${tokens.join(':')}:${cost}` : null;
    if (key && this.recorded.has(key)) return;
    const requestId = mid ? `pi:${this.spec.sessionId}:${mid}`
      : `pi-anon:${this.spec.sessionId}:${this.turn?.turnId ?? randomUUID()}:${++this.seq}`;
    this.point(requestId, { ...values, reasoning, final: true, ...(cost !== null && { amounts: [{ unit: 'usd', value: cost }] }) });
    if (key) this.recorded.add(key);
    if (!this.compacting && values.input != null) {
      const win = preferContextWindow(this.lastWindow, resolveContextWindow({ catalog: this.window(), model: this.model }));
      this.lastWindow = win;
      this.contextUsage(Object.values(values).reduce<number>((a, b) => a + (b ?? 0), 0),
        win.tokens, Object.values(values).includes(null), undefined, win.source);
    }
  }

  private receive(e: Json) {
    // 自发轮可能先做开轮压缩。compaction_end 到 agent_start 之间也仍由同一轮占用。
    const preflight = e?.type === 'compaction_start' && e.reason !== 'manual';
    if ((preflight || e?.type === 'agent_start') && !this.turn && !this.compacting && !this.closed) this.beginEngineTurn();
    if (e?.type === 'agent_start') return;
    if (!this.turn && !this.compacting) return;
    const m = e.message;
    const d = e.assistantMessageEvent;
    this.activity();
    switch (e.type) {
      case 'queue_update': this.inputs.update(e.steering); break;
      case 'message_start':
        this.inputs.start(m);
        if (m?.role !== 'assistant') break;
        this.streamed.clear();
        this.assistantId = randomUUID();
        this.emit({ kind: 'assistant.started', data: { assistantId: this.outputId(this.assistantId) } });
        break;
      case 'message_update':
        if (d?.type === 'text_delta' || d?.type === 'thinking_delta') {
          if (typeof d.delta !== 'string') break;
          const index = d.contentIndex ?? 0;
          this.streamed.set(index, (this.streamed.get(index) ?? '') + d.delta);
          this.delta(d.delta, d.type === 'thinking_delta', this.assistantId);
        }
        break;
      case 'message_end':
        if (m?.role === 'user') {
          const id = this.inputs.end();
          if (id) this.emit({ kind: 'input.entered', data: { messageIds: [id] } });
        }
        if (m?.role !== 'assistant') break;
        // 错误收尾可能是本地拼出的提示，不作为模型正文补发。
        if (!m.errorMessage && m.stopReason !== 'error' && Array.isArray(m.content)) m.content.forEach((b: Json, i: number) => {
          if (b.type === 'toolCall') {
            const tool = piToolShape(b.name, b.arguments);
            this.tool(b.id, tool.name, tool.rawInput, b.name, this.outputId(this.assistantId));
          }
          if (b.type !== 'text' && b.type !== 'thinking') return;
          const full = b[b.type], sent = this.streamed.get(i) ?? '';
          if (typeof full === 'string' && full.length > sent.length && full.startsWith(sent)) {
            this.delta(full.slice(sent.length), b.type === 'thinking', this.assistantId);
          }
        });
        this.streamed.clear();
        this.assistantId = randomUUID();
        this.stopReason = m.stopReason ?? 'stop';
        if (m.errorMessage || this.stopReason === 'error') {
          const rawErr = String(m.errorMessage ?? this.text);
          if (isPiAuthError(rawErr)) {
            this.rawAuthError = rawErr;
            this.error = fault('AUTH_REQUIRED', '登录已失效，请重新登录').error;
          } else {
            this.error = cliError(m.errorMessage ?? this.text).error;
          }
        } else {
          this.error = undefined;
        }
        const mid = [m.responseId, m.id].find(id => typeof id === 'string' && id.trim());
        this.record(m.usage, mid, m.timestamp);
        break;
      case 'tool_execution_start': {
        const tool = piToolShape(e.toolName, e.args);
        this.tool(e.toolCallId, tool.name, tool.rawInput, e.toolName);
        break;
      }
      case 'tool_execution_update':
        this.frame({ type: 'tool_progress', tool_use_id: e.toolCallId, tool_name: e.toolName, partial_result: e.partialResult });
        break;
      case 'tool_execution_end': {
        const original = this.originals.get(e.toolCallId);
        this.originals.delete(e.toolCallId);
        const content = e.result?.content ?? e.result;
        this.result(e.toolCallId, original === undefined ? content : [{ type: 'text', text: original },
          ...(Array.isArray(content) ? content.filter((c: Json) => c?.type !== 'text') : [])], !!e.isError);
        break;
      }
      case 'compaction_start': {
        const pending = this.compactResult;
        const manual = e.reason === 'manual' || (e.reason == null && pending && pending.operationId === undefined);
        if (manual && (this.compactBlocked || pending?.phase === 'ended')) break;
        const owner = manual ? pending : undefined;
        if (owner) owner.phase = 'running';
        this.compacting = true;
        this.trigger = manual ? 'manual' : 'auto';
        this.emit({ kind: 'compaction', ...(owner?.operationId !== undefined && { operationId: owner.operationId }),
          data: { phase: 'running', trigger: this.trigger } });
        break;
      }
      case 'compaction_end': {
        // 溢出压缩成功时 Pi 只发这一次，willRetry 指接着续跑原回合；没有结果才是压缩本身要重试。
        if ((e.willRetry && !e.result) || (!this.trigger && (this.compactResult || this.compactBlocked))) break;
        const trigger = this.trigger ?? 'auto';
        const owner = trigger === 'manual' ? this.compactResult : undefined;
        const ok = !!e.result && !e.aborted && !e.errorMessage;
        if (ok) this.usage = undefined;
        this.record(e.result?.usage);
        const data: EngineCompaction = { phase: ok ? 'done' : 'failed', trigger,
          beforeTokens: number(e.result?.tokensBefore), afterTokens: number(e.result?.estimatedTokensAfter) };
        if (data.afterTokens != null) data.afterEstimated = true;
        if (!ok && owner) {
          // 同一批 stdout 中应答可能在前，不能等 Promise 回调才登记失败。
          owner.failed = true;
          if (!e.aborted) owner.error = piCompactError(e.errorMessage);
          if (owner.error) data.error = owner.error.error;
        }
        if (!ok || !owner) {
          this.emit({ kind: 'compaction', ...(owner?.operationId !== undefined && { operationId: owner.operationId }), data });
        }
        if (owner) {
          owner.phase = 'ended';
          owner.resolve(data);
        }
        this.trigger = this.compactResult?.phase === 'running' ? 'manual' : undefined;
        this.compacting = !!this.compactResult;
        break;
      }
      case 'auto_retry_start':
        this.emit({ kind: 'notice', data: { level: 'warn', message: 'Pi 正在重试当前请求' } });
        break;
      case 'agent_settled':
        // 说好要重试的自动压缩没有重试，整轮就结束了。不收尾会一直显示压缩中。
        if (this.trigger === 'auto') {
          this.emit({ kind: 'compaction', data: { phase: 'failed', trigger: 'auto' } });
          this.trigger = this.compactResult?.phase === 'running' ? 'manual' : undefined;
          this.compacting = !!this.compactResult;
        }
        this.interrupted ||= !!e.aborted || this.stopReason === 'aborted';
        if (!this.error && /^\s*(?:⚠\s*|error[: ]+|HTTP )?(?:429\b|too many requests|quota exceeded|rate.?limit exceeded|usage limit reached)/i.test(this.text)) {
          this.error = cliError(this.text).error;
        } else if (!this.error && /^\s*(?:⚠\s*|error:\s+)/i.test(this.text) && isPiAuthError(this.text)) {
          this.rawAuthError = this.text.trim();
          this.error = fault('AUTH_REQUIRED', '登录已失效，请重新登录').error;
        }
        this.finish(this.interrupted ? 'aborted' : this.stopReason, this.error);
        break;
    }
  }
}

export function createPiDriver(ctx: DriverContext, cli = ctx.cli) {
  return createDriver('pi', ctx, cli, (bin, spec, emit, dir) => new PiSession(ctx, bin, spec, emit, dir));
}
