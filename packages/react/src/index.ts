export { CallProvider, type WebCallProviderProps } from './web';
export { CallProviderBase, type CallProviderProps, type CallPlugin, type CallPluginContext } from './provider';
export { createCallActions, ensurePermissions, type CallActions } from './actions';
export { CallContext, useCallContext, type CallContextValue } from './context';
export * from './hooks';
export * from './components';
export * from './platform';
export { createWebPlatform, type WebPlatformOptions } from './web-platform';
export { MediaStore } from './media-store';
// Re-exported so apps need a single import for the common types.
export type {
  CallState,
  CallStatus,
  CallParty,
  CallMedia,
  CallEndReason,
  CallErrorCode,
  SignalingAdapter,
  SignalMessage,
  MissedCall,
} from '@princenedjoh/livecall-core';
export { CallError } from '@princenedjoh/livecall-core';
export type { MediaState, LiveKitCredentials, LiveKitTransportOptions } from '@princenedjoh/livecall-livekit';
export * from './describe';
