export class DamagedRecord extends Error {}

export function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

export function text(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

export function optionalText(value: unknown) {
  return value === undefined || typeof value === 'string';
}

export function notices(value: unknown) {
  return value === undefined || (Array.isArray(value) && value.every(n => object(n) && text(n.conversationId)
    && text(n.toolUseId) && optionalText(n.resultId) && optionalText(n.taskId)));
}
