import { Linking, PermissionsAndroid, Platform } from 'react-native';
import { AudioSession } from '@livekit/react-native';
import { mediaDevices } from '@livekit/react-native-webrtc';
import { classifyMediaError } from '@princenedjoh/livecall-livekit';
import type { AndroidPermissionName, NativeDeps } from './native-platform';

const ANDROID_PERMISSION: Record<AndroidPermissionName, string> = {
  RECORD_AUDIO: 'android.permission.RECORD_AUDIO',
  CAMERA: 'android.permission.CAMERA',
  BLUETOOTH_CONNECT: 'android.permission.BLUETOOTH_CONNECT',
};

/** The real React Native bindings. Kept apart from the logic so the logic can be tested in Node. */
export function createDefaultNativeDeps(): NativeDeps {
  return {
    os: Platform.OS,
    androidApiLevel: Platform.OS === 'android' ? Number(Platform.Version) : undefined,

    async requestAndroidPermissions(names) {
      const results = await PermissionsAndroid.requestMultiple(
        names.map((n) => ANDROID_PERMISSION[n]) as Parameters<typeof PermissionsAndroid.requestMultiple>[0],
      );
      const out: Partial<Record<AndroidPermissionName, 'granted' | 'denied' | 'never_ask_again'>> = {};
      for (const n of names) out[n] = results[ANDROID_PERMISSION[n] as keyof typeof results];
      return out;
    },

    async probeMedia(kind) {
      try {
        const stream = await mediaDevices.getUserMedia(kind === 'audio' ? { audio: true } : { video: true });
        stream.getTracks().forEach((t) => t.stop());
        return 'granted';
      } catch (e) {
        return classifyMediaError(e) === 'permission-denied' ? 'denied' : 'unavailable';
      }
    },

    audioSession: AudioSession,
  };
}

/** Opens this app's page in the system Settings, where a blocked permission can be re-enabled. */
export function openAppSettings(): Promise<void> {
  return Linking.openSettings();
}
