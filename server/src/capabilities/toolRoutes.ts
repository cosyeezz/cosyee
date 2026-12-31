import { isDeepStrictEqual } from 'node:util';

export interface PublicTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

/** Bind a private target only to an unambiguous, valid definition. No first/last wins. */
export class ToolRoutes<T> {
  private readonly routes = new Map<string, { definition: PublicTool; target: T }>();
  private readonly seen = new Set<string>();

  add(value: unknown, target: T) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return;
    const {name, description = '', inputSchema} = value as Partial<PublicTool>;
    if (typeof name !== 'string' || !name.trim() || /[\x00-\x1f\x7f]/.test(name)) return;
    if (this.seen.has(name)) { this.routes.delete(name); return; }
    this.seen.add(name);
    if (typeof description !== 'string' || !inputSchema || typeof inputSchema !== 'object' || Array.isArray(inputSchema)
      || (inputSchema.type !== undefined && inputSchema.type !== 'object')) return;
    const props = inputSchema.properties;
    if (props !== undefined && (!props || typeof props !== 'object' || Array.isArray(props))) return;
    const required = inputSchema.required;
    if (required !== undefined && (!Array.isArray(required) || required.some(k => typeof k !== 'string'))) return;
    this.routes.set(name, {definition: structuredClone({name, description, inputSchema}), target});
  }

  get size() { return this.seen.size; }

  list(allowed: (target: T) => boolean) {
    return [...this.routes.values()].filter(r => allowed(r.target)).map(r => structuredClone(r.definition));
  }

  resolve(name: unknown, allowed: (target: T) => boolean): T | undefined {
    if (typeof name !== 'string') return;
    const route = this.routes.get(name);
    if (route && allowed(route.target)) return route.target;
  }

  matches(name: string, other: ToolRoutes<T>) {
    const route = this.routes.get(name);
    return !!route && isDeepStrictEqual(route.definition, other.routes.get(name)?.definition);
  }
}
