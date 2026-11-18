import {
  CallError,
  errorMessage,
  type CallController,
  type CallMedia,
  type CallParty,
} from '@princenedjoh/livecall-core';
import type { CallPlatform } from './platform';

export async function ensurePermissions(platform: CallPlatform, media: CallMedia): Promise<void> {
  let result;
  try {
    result = await platform.requestPermissions(media);
  } catch (e) {
    throw new CallError('transport-failed', `Could not check device permissions: ${errorMessage(e)}`, e);
  }
  if (result.microphone === 'denied') {
    throw new CallError('permission-denied', 'Microphone access was denied');
  }
  if (result.microphone === 'blocked') {
    throw new CallError('permission-denied', 'Microphone access is blocked. Enable it in system settings.');
  }
  if (result.microphone === 'unavailable') {
    throw new CallError('device-not-found', 'No usable microphone was found');
  }
  // A denied camera is allowed through: the call continues as audio-only.
}

/** The commands the UI (and plugins such as native call UI) use. Every entry point checks permissions first. */
export interface CallActions {
  /** Rings `peer`. Rejects (without ringing) if the microphone is unavailable. */
  startCall(params: { peer: CallParty; media: CallMedia }): Promise<string>;
  /** Answers the incoming call. Rejects (leaving it ringing) if the microphone is unavailable. */
  accept(): Promise<void>;
  decline(): Promise<void>;
  /** Ends the call at any stage (cancel, decline or hang up). */
  hangup(): Promise<void>;
  /** Dismisses the "ended" state. */
  reset(): void;
}

export function createCallActions(controller: CallController, platform: () => CallPlatform): CallActions {
  return {
    async startCall(params) {
      await ensurePermissions(platform(), params.media);
      return controller.startCall(params);
    },
    async accept() {
      const media = controller.getState().media;
      if (media) await ensurePermissions(platform(), media);
      return controller.accept();
    },
    decline: () => controller.decline(),
    hangup: () => controller.hangup(),
    reset: () => controller.reset(),
  };
}
