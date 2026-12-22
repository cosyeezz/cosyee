import { canonicalCosyeeToolName, type ToolDriverCapabilities } from '@cosyee/shared';
import { fault, type CosyeeToolResult } from '../contract.js';
import { toolCategory } from '../resources/tools.js';
import { hostedDefinition, hostRegistrations } from './hosted.js';
import { EngineTools, type ToolInvocation, type ToolSessionOptions } from './session.js';

interface NativeSpec {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  requestedMode?: import('@cosyee/shared').CapabilityMode;
}

export interface NativeCapabilities {
  search: boolean;
  update: boolean;
  visibility: boolean;
}

/** 只处理宿主已授权的原生工具。登记、激活和实时权限分别来自启动目录、驱动与宿主。 */
export class NativeHostTools {
  private readonly session: EngineTools;
  private readonly offered: Set<string>;
  private registered?: Set<string>;
  private active?: Set<string>;
  readonly definitions: (NativeSpec & { exposure: 'direct' | 'deferred' })[] = [];
  readonly withheld: string[] = [];
  readonly capabilities: ToolDriverCapabilities;

  constructor(options: Omit<ToolSessionOptions, 'driver'>, caps: NativeCapabilities, specs: NativeSpec[]) {
    const driver = this.capabilities = {
      registration: 'native', discovery: caps.search && caps.update && caps.visibility ? 'native' : 'none',
      update: caps.update ? 'active-set' : 'next-start', visibility: caps.visibility ? 'reported' : 'unknown',
      callId: 'required',
    } satisfies ToolDriverCapabilities;
    const defs = specs.map(spec => {
      if (typeof spec.name !== 'string' || canonicalCosyeeToolName(spec.name) !== spec.name) {
        throw fault('INVALID_ARGUMENT', '原生注册需要规范工具名');
      }
      const def = hostedDefinition({ ...spec, category: toolCategory(spec.name) });
      if (spec.requestedMode) def.mode = spec.requestedMode === 'manual' ? 'deferred' : spec.requestedMode;
      return def;
    });
    // specs 来自已按本代 bootProfile 裁剪过的目录，实时变化不能扩大这份清单。
    for (const { id, exposure, definition } of hostRegistrations(options.scope, driver, defs, {})) {
      if (!definition || (exposure !== 'direct' && exposure !== 'deferred')) {
        this.withheld.push(id);
        continue;
      }
      this.definitions.push({ name: id, exposure, description: definition.description, inputSchema: definition.inputSchema });
    }
    this.offered = new Set(this.definitions.map(t => t.name));
    this.session = new EngineTools({ ...options, driver, current: () => {
      const now = options.current();
      if (!now) return;
      const allowed = now.policy.only?.map(canonicalCosyeeToolName);
      const only = [...this.offered].filter(id => this.registered?.has(id) && (!allowed || allowed.includes(id)));
      return { ...now, policy: { ...now.policy, only } };
    } }, defs);
  }

  receipt(names: string[], active?: string[]) {
    this.registered = new Set(names.filter(name => this.offered.has(name)));
    this.visible(active);
    this.refresh();
  }

  visible(names?: string[]) {
    this.active = names && new Set(names);
  }

  status() {
    return {
      tools: this.session.status({ registered: this.registered, visible: this.active }),
      running: this.session.running(),
    };
  }

  blocked() {
    return this.session.status().filter(t => this.offered.has(t.id) && !t.enabled).map(t => t.id);
  }

  permits(name: string) {
    return this.session.permits(canonicalCosyeeToolName(name));
  }

  refresh() { this.session.refreshPermissions(); }
  close() { this.session.close(); }

  invoke<T extends Pick<CosyeeToolResult, 'isError'>>(call: ToolInvocation, execute: (signal: AbortSignal) => Promise<T>) {
    return this.session.invoke(call, execute);
  }
}
