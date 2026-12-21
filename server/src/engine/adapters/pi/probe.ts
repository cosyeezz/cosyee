// Local-only marker. Never sent in the CLI environment or over the wire.
export const piModelProbe = Symbol('piModelProbe');
export interface PiProbe { accountId: string; cwd: string; sessionId: string }
