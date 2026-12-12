import { createContext } from 'react';
import type { BrowserCard, VaultCard } from '@cosyee/shared';
import type { BrowserCardProps } from './BrowserCard';
import type { VaultCardActions } from './VaultCard';

export type BrowserCardActions = Omit<BrowserCardProps, 'card'>;
export const BrowserCardContext = createContext<BrowserCardActions | null>(null);
export const TurnCardsContext = createContext(new Map<string, BrowserCard[]>());

export const VaultCardContext = createContext<VaultCardActions | null>(null);
export const TurnVaultCardsContext = createContext(new Map<string, VaultCard[]>());
