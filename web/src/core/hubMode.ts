import { useState } from 'react';

// work 仅沿用旧外壳的内部标识。调试只在当前身份、当前挂载期间生效。
export type AppMode = 'hub' | 'work';

export function useHubMode(identity?: string) {
  const [owner, setOwner] = useState<string>();
  if (owner && owner !== identity) setOwner(undefined);
  const mode: AppMode = owner && owner === identity ? 'work' : 'hub';
  return {
    mode,
    enterDebug: identity ? () => setOwner(identity) : undefined,
    exitDebug: () => setOwner(undefined),
  };
}
