import type { StatementSync } from 'node:sqlite';

export interface FixtureStore {
  readonly scope: 'global' | 'instance';
  sql(query: string): StatementSync;
  transaction<T>(work: () => T): T;
  migrate(from: 1 | 2, to: 1 | 2, checkpoint?: () => void): void;
  put(key: string, value: string, expected: number): number;
  createFile(owner: string, data: Uint8Array): string;
  readFile(fileId: string): Uint8Array;
  retain(fileId: string, owner: string): void;
  release(fileId: string, owner: string): boolean;
  backup(): () => FixtureStore;
  close(): void;
}
