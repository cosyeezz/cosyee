import { createContext } from 'react';
import type { BrowserCard } from '@cosyee/shared';
import type { BrowserCardProps } from './BrowserCard';

export type BrowserCardActions = Omit<BrowserCardProps, 'card'>;
export const BrowserCardContext = createContext<BrowserCardActions | null>(null);
export const TurnCardsContext = createContext(new Map<string, BrowserCard[]>());
