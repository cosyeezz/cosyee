import type { ConfigFieldResult, ConfigureResult, MainEngineId, SessionConfig } from '@cosyee/shared';
import { validateEffortChange, validateModelChange, type EngineConfigModels } from '../../engine/validate.js';
import type { CommandResult, ConfigReceipt, SessionPatch } from '../types.js';

type Settings = Omit<SessionPatch, 'tools'>;
export interface ConfigPorts {
  read(id: string): SessionConfig | null;
  history?(id: string): Promise<SessionConfig | null>;
  engine(id: string): MainEngineId;
  models(id: string, engine: MainEngineId): EngineConfigModels | undefined;
  guard(id: string): () => boolean;
  live(id: string, patch: Settings, current: () => boolean): Promise<{ revision: number; fields: ConfigureResult['fields'] & { permissionMode?: ConfigFieldResult } }> | undefined;
  revision?(): number;
  rebuild?(id: string, model: string, effort?: string | null): Promise<void>;
  save(id: string, config: SessionConfig, revision: number): void;
  tools(id: string, changes: NonNullable<SessionPatch['tools']>, cwd?: string): Promise<ConfigFieldResult & Pick<ConfigReceipt, 'profile'>>;
}

const bad = (message: string) => ({ ok: false, effective: 'next-start', error: { code: 'INVALID_ARGUMENT', message, retryable: false } } as const);
const unsupportedPrompt = '会话运行中不支持修改系统提示词';
const unsupportedResources = '请通过应用修改技能或 MCP 配置';
const keys = ['model', 'effort', 'permissionMode', 'ultracode', 'tools'];
export function patchError(value: unknown): string | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return '配置不合法';
  if ('systemPrompt' in value) return unsupportedPrompt;
  if ('resources' in value && value.resources && typeof value.resources === 'object' && ('skills' in value.resources || 'mcp' in value.resources)) return unsupportedResources;
  if (!Object.keys(value).length || Object.keys(value).some(k => !keys.includes(k))) return '配置不合法';
  if ('tools' in value && (!value.tools || typeof value.tools !== 'object' || Array.isArray(value.tools) ||
      Object.keys(value.tools).some(k => !['tools', 'agents', 'subagents'].includes(k)))) return '工具配置不合法';
}

export class Configuration {
  private readonly pending = new Map<string, Promise<CommandResult>>();
  private version = 0;
  constructor(private readonly p: ConfigPorts, private readonly blocked: (id: string) => string | undefined) {}

  run(id: string, patch: SessionPatch, cwd?: string): Promise<CommandResult> {
    const previous = this.pending.get(id);
    const task = (previous ?? Promise.resolve()).then(() => this.apply(id, patch, cwd)).catch((e): CommandResult => ({
      status: 'failed', code: e?.status === 400 ? 400 : 409, error: e instanceof Error ? e.message : '配置失败',
    })).finally(() => { if (this.pending.get(id) === task) this.pending.delete(id); });
    this.pending.set(id, task);
    return task;
  }

  private async apply(id: string, patch: SessionPatch, cwd?: string): Promise<CommandResult> {
    const invalid = patchError(patch);
    if (invalid) return { status: 'failed', code: invalid === unsupportedResources || invalid === unsupportedPrompt ? 422 : 400, error: invalid };
    const error = this.blocked(id);
    if (error) return { status: 'failed', code: 409, error };
    const stored = this.p.read(id);
    const base = stored ?? await this.p.history?.(id);
    if (!base) return { status: 'failed', code: 404, error: '会话不存在' };
    const nextRevision = () => this.p.revision?.() ?? ++this.version;
    let revision: number | undefined;
    const fields: ConfigReceipt['fields'] = {};
    const valid: Settings = {};
    if (patch.model !== undefined || patch.effort !== undefined) {
      const engine = this.p.engine(id);
      const models = this.p.models(id, engine);
      if (patch.model !== undefined) {
        try { validateModelChange(engine, patch.model, models); valid.model = patch.model; }
        catch { fields.model = bad('model 不合法'); }
      }
      if (patch.effort !== undefined) {
        try {
          if (patch.effort !== null) validateEffortChange(engine, valid.model ?? base.model, patch.effort, models);
          valid.effort = patch.effort;
        } catch { fields.effort = bad('effort 不合法'); }
      }
    }
    if (patch.ultracode !== undefined) {
      if (typeof patch.ultracode === 'boolean') valid.ultracode = patch.ultracode;
      else fields.ultracode = bad('ultracode 不合法');
    }
    if (patch.permissionMode !== undefined) {
      if (patch.permissionMode === 'auto' || patch.permissionMode === 'plan') valid.permissionMode = patch.permissionMode;
      else fields.permissionMode = bad('permissionMode 不合法');
    }
    if (Object.keys(valid).length) {
      const rebuild = valid.model !== undefined && valid.model !== base.model && this.p.rebuild;
      if (rebuild) {
        try { await rebuild(id, valid.model!, valid.effort); }
        catch (error) { return { status: 'failed', code: 409, error: error instanceof Error ? error.message : '更新上下文失败' }; }
      }
      const owns = this.p.guard(id);
      const result = rebuild ? undefined : await this.p.live(id, valid, owns);
      if (!owns()) return { status: 'failed', code: 409, error: '会话已关闭或绑定已变更，配置未保存' };
      const current = this.p.read(id) ?? (!stored ? base : null);
      if (!current) return { status: 'failed', code: 404, error: '会话不存在' };
      const next = { ...current };
      for (const key of Object.keys(valid) as (keyof Settings)[]) {
        const field = result ? result.fields[key] : { effective: 'next-start' as const };
        if (!field || field.error) {
          fields[key] = field ? { ok: false, effective: field.effective, error: field.error } : bad('引擎未确认配置');
          continue;
        }
        const actual = key === 'effort' && result ? field.actual ?? null : field.actual ?? valid[key];
        Object.assign(fields, { [key]: { ...field, ok: true, actual } });
        Object.assign(next, { [key]: actual ?? 'default' });
      }
      if (Object.values(fields).some(f => f.ok)) this.p.save(id, next, revision = nextRevision());
    }
    let profile: ConfigReceipt['profile'];
    if (patch.tools) {
      try {
        const field = await this.p.tools(id, patch.tools, cwd);
        profile = field.profile;
        fields.tools = { effective: field.effective, enforced: field.enforced, error: field.error, ok: !field.error,
          actual: field.error ? undefined : patch.tools };
      } catch (e) { fields.tools = bad(e instanceof Error ? e.message : '工具配置失败'); }
    }
    return { status: 'done', configured: { revision: revision ?? nextRevision(), fields, profile } };
  }
}
