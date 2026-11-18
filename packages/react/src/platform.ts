import type { CallMedia } from '@princenedjoh/livecall-core';
import type { LiveKitTransport } from '@princenedjoh/livecall-livekit';

/**
 * - `denied`: the user said no; asking again may prompt again.
 * - `blocked`: denied and the system will not prompt again; the user must enable it in Settings.
 * - `unavailable`: no such hardware, or it cannot be opened (busy, insecure origin).
 */
export type PermissionState = 'granted' | 'denied' | 'blocked' | 'unavailable';

export interface PermissionResult {
  microphone: PermissionState;
  /** Only meaningful for video calls. A denied camera degrades the call to audio-only. */
  camera: PermissionState;
}

export interface AudioRoute {
  id: string;
  label: string;
  kind: 'speaker' | 'earpiece' | 'bluetooth' | 'wired' | 'other';
}

export interface PlatformContext {
  transport: LiveKitTransport | null;
}

export interface AudioOutputController {
  list(): Promise<AudioRoute[]>;
  select(id: string, ctx: PlatformContext): Promise<void>;
  /** Id of the route currently in use, if known. */
  current?(ctx: PlatformContext): Promise<string | null> | string | null;
  /** Notified when routes appear or disappear (headphones plugged in, device change). */
  subscribe?(onChange: () => void): () => void;
}

export interface DeviceInfo {
  deviceId: string;
  label: string;
  kind: 'audioinput' | 'videoinput';
}

export interface InputDeviceController {
  list(kind: 'audioinput' | 'videoinput'): Promise<DeviceInfo[]>;
  subscribe?(onChange: () => void): () => void;
}

/**
 * Everything that differs between browsers and React Native. The web and
 * native packages each ship an implementation; apps can wrap or replace one.
 */
export interface CallPlatform {
  /**
   * Ask for microphone (and, for video, camera) access. Called before placing or
   * answering a call so a refusal is reported before the other side is involved.
   */
  requestPermissions(media: CallMedia): Promise<PermissionResult>;
  /** The call's media is starting: configure the audio session, wake lock, foreground service... */
  startSession?(info: { callId: string; media: CallMedia }): void | Promise<void>;
  /** The call is over: undo whatever `startSession` did. Must be safe to call twice. */
  endSession?(): void | Promise<void>;
  audioOutput?: AudioOutputController;
  inputDevices?: InputDeviceController;
}
