import { createContext, useContext } from 'react';
import type { CallController } from '@princenedjoh/livecall-core';
import type { MediaStore } from './media-store';
import type { CallPlatform } from './platform';

export interface CallContextValue {
  /** Null until the provider has mounted (and during server rendering). */
  controller: CallController | null;
  media: MediaStore;
  platform: CallPlatform;
}

export const CallContext = createContext<CallContextValue | null>(null);

export function useCallContext(): CallContextValue {
  const ctx = useContext(CallContext);
  if (!ctx) {
    throw new Error('livecall hooks must be used inside <CallProvider>');
  }
  return ctx;
}
