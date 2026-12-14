let token = '';

export function vaultUnlockToken(): string {
  return token;
}

export function setVaultUnlockToken(value: string) {
  token = value;
}

const listeners = new Set<() => void>();
let revision = 0;

export function onVaultLocked(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function vaultRevision() {
  return revision;
}

export function clearVaultUnlock(sent = token) {
  if (sent !== token) return;
  token = '';
  revision++;
  listeners.forEach(listener => listener());
}
