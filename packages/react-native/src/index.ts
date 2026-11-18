export { CallProvider, setupLiveCall, type NativeCallProviderProps } from './provider';
export { RemoteVideo, LocalVideo, type NativeVideoProps } from './components';
export { useSpeakerphone, type UseSpeakerphone } from './hooks';
export { openAppSettings } from './native-deps';
export {
  createNativePlatform,
  type NativePlatformOptions,
  type NativeDeps,
  type AudioSessionLike,
  type KeepAwake,
} from './native-platform';

// Everything platform-neutral comes from the shared package, so apps import from one place.
export {
  useCall,
  useCallState,
  useCallMedia,
  useCallControls,
  useCallTimer,
  useCallController,
  useAudioOutput,
  formatDuration,
  CallError,
  type UseCall,
  type UseCallControls,
  type UseAudioOutput,
  type CallPlatform,
  type CallPlugin,
  type CallState,
  type CallStatus,
  type CallParty,
  type CallMedia,
  type CallEndReason,
  type CallErrorCode,
  type SignalingAdapter,
  type SignalMessage,
  type MissedCall,
  type MediaState,
  type AudioRoute,
  type PermissionResult,
} from '@princenedjoh/livecall-react';
export { describeCall, defaultLabels, isCallLive, type CallLabels, type CallDescription, type CallTone } from '@princenedjoh/livecall-react';
