import { HttpsProxyAgent } from 'https-proxy-agent';
import { DEFAULT_DIRECT_DOMAINS } from '@cosyee/shared';
import { createDirectMatcher } from '../proxy/match.js';
import { gatewayUrl, getProxyRuntime } from '../proxy/runtime.js';

export function speechAgent(url: string) {
  const rt = getProxyRuntime();
  if (rt.mode === 'off' || createDirectMatcher(rt.directCidrs, DEFAULT_DIRECT_DOMAINS).match(new URL(url).hostname)) return undefined;
  return new HttpsProxyAgent(gatewayUrl(rt)!);
}
