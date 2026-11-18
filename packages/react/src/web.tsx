import type { CallPlatform } from './platform';
import { CallProviderBase, type CallProviderProps } from './provider';
import { createWebPlatform } from './web-platform';

// Only touches `navigator` when a method is called, so importing is safe during SSR.
const webPlatform = createWebPlatform();

export type WebCallProviderProps = Omit<CallProviderProps, 'platform'> & {
  /** Override the default browser behaviour (permissions, device lists). */
  platform?: CallPlatform;
};

export function CallProvider({ platform, ...props }: WebCallProviderProps) {
  return <CallProviderBase {...props} platform={platform ?? webPlatform} />;
}
