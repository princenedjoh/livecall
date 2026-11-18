import { AppState } from 'react-native';
import RNCallKeep from 'react-native-callkeep';
import { createNativeCalling, type NativeCalling, type NativeCallingOptions } from './plugin';
import type { CallKeepLike } from './callkeep';

export interface SetupCallKeepOptions {
  /** Shown on the system call screen and in Recents. */
  appName: string;
  /** Asset name of the 40x40 template image shown on the iOS call screen. */
  iosImageName?: string;
  /** Show calls in the Phone app's Recents on iOS. Default false. */
  includesCallsInRecents?: boolean;
  /** Android permission dialog texts (needed only when not self-managed). */
  android?: {
    alertTitle?: string;
    alertDescription?: string;
    cancelButton?: string;
    okButton?: string;
    /** Android 13+ needs POST_NOTIFICATIONS to show the incoming call notification. */
    additionalPermissions?: string[];
    foregroundService?: {
      channelId: string;
      channelName: string;
      notificationTitle: string;
      notificationIcon?: string;
    };
  };
}

/** Call once at app startup, before anything else touches CallKeep. */
export async function setupCallKeep(options: SetupCallKeepOptions): Promise<boolean> {
  const a = options.android ?? {};
  const ok = await RNCallKeep.setup({
    ios: {
      appName: options.appName,
      imageName: options.iosImageName,
      supportsVideo: true,
      // One call at a time: matches the controller, and lets CallKit handle "busy" for us.
      maximumCallGroups: '1',
      maximumCallsPerCallGroup: '1',
      includesCallsInRecents: options.includesCallsInRecents ?? false,
    },
    android: {
      alertTitle: a.alertTitle ?? 'Permissions required',
      alertDescription: a.alertDescription ?? `${options.appName} needs access to your phone accounts to place calls`,
      cancelButton: a.cancelButton ?? 'Cancel',
      okButton: a.okButton ?? 'OK',
      additionalPermissions: a.additionalPermissions ?? [],
      // Self-managed: our calls only, never mixed into the carrier dialer.
      selfManaged: true,
      foregroundService: a.foregroundService,
    },
  });
  RNCallKeep.canMakeMultipleCalls(false);
  return ok;
}

/** Use as `shouldShowIncomingUi`: show the system screen only when the app is not on screen. */
export const onlyWhenInBackground = (): boolean => AppState.currentState !== 'active';

/** `createNativeCalling` wired to the real react-native-callkeep. */
export function createCallKeepNativeCalling(options: Omit<NativeCallingOptions, 'callKeep'> = {}): NativeCalling {
  return createNativeCalling({ ...options, callKeep: RNCallKeep as unknown as CallKeepLike });
}
