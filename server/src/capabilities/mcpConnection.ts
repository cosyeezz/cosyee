/** A single execution-site connection. Never serialize a connection or its credentials. */
export interface McpConnection {
  request(method: string, params: Record<string, unknown>, signal: AbortSignal): Promise<Record<string, unknown>>;
  notify(method: string, params: Record<string, unknown>, signal: AbortSignal): Promise<void>;
  close(): Promise<void>;
  onToolsChanged?(invalidate: () => void): void;
}
