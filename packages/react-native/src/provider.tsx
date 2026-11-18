import { useMemo } from 'react';
import { registerGlobals } from '@livekit/react-native';
import { CallProviderBase, type CallPlatform, type CallProviderProps } from '@princenedjoh/livecall-react';
import { createDefaultNativeDeps } from './native-deps';
import { createNativePlatform, type NativePlatformOptions } from './native-platform';

let globalsRegistered = false;

/**
 * Installs the WebRTC globals LiveKit needs. Idempotent. Call it at app startup
 * (before any LiveKit import runs) if you can; the provider calls it as a fallback.
 */
export function setupLiveCall(): void {
  if (globalsRegistered) return;
  registerGlobals();
  globalsRegistered = true;
}

export type NativeCallProviderProps = Omit<CallProviderProps, 'platform'> & {
  /** Replace the default platform entirely. */
  platform?: CallPlatform;
  /** Tweaks for the default platform (keep-awake, audio-session ownership). */
  nativeOptions?: Omit<NativePlatformOptions, 'deps'>;
};

export function CallProvider({ platform, nativeOptions, ...props }: NativeCallProviderProps) {
  setupLiveCall();
  const resolved = useMemo(
    () => platform ?? createNativePlatform({ deps: createDefaultNativeDeps(), ...nativeOptions }),
    // nativeOptions is usually an inline object; the platform must not be rebuilt every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [platform, nativeOptions?.keepAwake, nativeOptions?.keepAwakeForAudioCalls, nativeOptions?.manageAudioSession],
  );
  return <CallProviderBase {...props} platform={resolved} />;
}
