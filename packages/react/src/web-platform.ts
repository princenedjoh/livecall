import { classifyMediaError } from '@princenedjoh/livecall-livekit';
import type {
  AudioRoute,
  CallPlatform,
  DeviceInfo,
  PermissionResult,
  PermissionState,
} from './platform';

type Kind = 'audio' | 'video';

/**
 * Opens the device briefly to trigger the browser prompt and learn the outcome.
 * `navigator.permissions` is unreliable for camera/microphone (Safari, Firefox),
 * so probing is the only check that works everywhere.
 */
async function probe(kind: Kind): Promise<PermissionState> {
  const md = typeof navigator !== 'undefined' ? navigator.mediaDevices : undefined;
  // Undefined on insecure (http) origins and in some embedded webviews.
  if (!md?.getUserMedia) return 'unavailable';
  try {
    const stream = await md.getUserMedia({ [kind]: true });
    stream.getTracks().forEach((t) => t.stop());
    return 'granted';
  } catch (e) {
    // Busy or unreadable hardware (NotReadableError) is not the user's permission choice.
    return classifyMediaError(e) === 'permission-denied' ? 'denied' : 'unavailable';
  }
}

async function listInputs(kind: 'audioinput' | 'videoinput'): Promise<DeviceInfo[]> {
  const md = typeof navigator !== 'undefined' ? navigator.mediaDevices : undefined;
  if (!md?.enumerateDevices) return [];
  const all = await md.enumerateDevices();
  return all
    .filter((d) => d.kind === kind && d.deviceId)
    .map((d, i) => ({
      deviceId: d.deviceId,
      kind,
      // Labels are empty until permission is granted.
      label: d.label || `${kind === 'audioinput' ? 'Microphone' : 'Camera'} ${i + 1}`,
    }));
}

function onDeviceChange(cb: () => void): () => void {
  const md = typeof navigator !== 'undefined' ? navigator.mediaDevices : undefined;
  if (!md?.addEventListener) return () => undefined;
  md.addEventListener('devicechange', cb);
  return () => md.removeEventListener('devicechange', cb);
}

export interface WebPlatformOptions {
  /** Skip the up-front permission probe (e.g. if your app already asked). Default false. */
  skipPermissionProbe?: boolean;
}

export function createWebPlatform(options: WebPlatformOptions = {}): CallPlatform {
  return {
    async requestPermissions(media): Promise<PermissionResult> {
      if (options.skipPermissionProbe) return { microphone: 'granted', camera: 'granted' };
      const microphone = await probe('audio');
      // Only ask for the camera if there is a point: a dead microphone fails the call anyway.
      const camera = media === 'video' && microphone === 'granted' ? await probe('video') : 'granted';
      return { microphone, camera };
    },

    inputDevices: {
      list: listInputs,
      subscribe: onDeviceChange,
    },

    audioOutput: {
      async list(): Promise<AudioRoute[]> {
        const md = typeof navigator !== 'undefined' ? navigator.mediaDevices : undefined;
        if (!md?.enumerateDevices) return [];
        const all = await md.enumerateDevices();
        return all
          .filter((d) => d.kind === 'audiooutput' && d.deviceId)
          .map((d, i) => ({ id: d.deviceId, label: d.label || `Speaker ${i + 1}`, kind: 'other' as const }));
      },
      async select(id, { transport }) {
        if (!transport) throw new Error('Not in a call');
        await transport.switchDevice('audiooutput', id);
      },
      current: ({ transport }) => transport?.livekitRoom?.getActiveDevice('audiooutput') ?? null,
      subscribe: onDeviceChange,
    },
  };
}
