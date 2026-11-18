import type { AppleAudioConfiguration, AudioConfiguration } from '@livekit/react-native';
import type { AudioRoute, CallPlatform, PermissionState } from '@princenedjoh/livecall-react';

/** The slice of LiveKit's `AudioSession` this package uses. */
export interface AudioSessionLike {
  configureAudio(config: AudioConfiguration): Promise<void>;
  startAudioSession(): Promise<void>;
  stopAudioSession(): Promise<void>;
  getAudioOutputs(): Promise<string[]>;
  selectAudioOutput(id: string): Promise<void>;
  setAppleAudioConfiguration(config: AppleAudioConfiguration): Promise<void>;
}

export type AndroidPermissionName = 'RECORD_AUDIO' | 'CAMERA' | 'BLUETOOTH_CONNECT';
export type AndroidPermissionResult = 'granted' | 'denied' | 'never_ask_again';

/** Everything that touches the native runtime, injected so the logic is testable without React Native. */
export interface NativeDeps {
  os: string;
  /** Android only. */
  androidApiLevel?: number;
  requestAndroidPermissions?(
    names: AndroidPermissionName[],
  ): Promise<Partial<Record<AndroidPermissionName, AndroidPermissionResult>>>;
  /**
   * Opens the device briefly so the OS can prompt (iOS) and reports the outcome.
   * `denied` means the user refused (or refused earlier).
   */
  probeMedia(kind: 'audio' | 'video'): Promise<'granted' | 'denied' | 'unavailable'>;
  audioSession: AudioSessionLike;
}

export interface KeepAwake {
  activate(): void | Promise<void>;
  deactivate(): void | Promise<void>;
}

export interface NativePlatformOptions {
  deps: NativeDeps;
  /** Keeps the screen on during calls, e.g. wrap `expo-keep-awake`. Failures never affect the call. */
  keepAwake?: KeepAwake;
  /** Also keep the screen awake for audio-only calls. Default false. */
  keepAwakeForAudioCalls?: boolean;
  /**
   * Set false when something else owns the OS audio session (CallKit / ConnectionService),
   * so livecall does not fight it. Default true.
   */
  manageAudioSession?: boolean;
}

const ROUTE_LABELS: Record<string, Pick<AudioRoute, 'label' | 'kind'>> = {
  speaker: { label: 'Speaker', kind: 'speaker' },
  force_speaker: { label: 'Speaker', kind: 'speaker' },
  earpiece: { label: 'Earpiece', kind: 'earpiece' },
  default: { label: 'Phone', kind: 'earpiece' },
  headset: { label: 'Headphones', kind: 'wired' },
  bluetooth: { label: 'Bluetooth', kind: 'bluetooth' },
};

const fromAndroid = (r: AndroidPermissionResult | undefined): PermissionState =>
  r === 'granted' ? 'granted' : r === 'never_ask_again' ? 'blocked' : 'denied';

export function createNativePlatform(options: NativePlatformOptions): CallPlatform {
  const { deps, keepAwake } = options;
  const manageAudio = options.manageAudioSession !== false;
  const isAndroid = deps.os === 'android';
  const isIOS = deps.os === 'ios';
  let currentRoute: string | null = null;

  return {
    async requestPermissions(media) {
      if (isAndroid && deps.requestAndroidPermissions) {
        const wanted: AndroidPermissionName[] = ['RECORD_AUDIO'];
        if (media === 'video') wanted.push('CAMERA');
        // Android 12+ needs this to route audio to Bluetooth headsets. Best effort: never blocks a call.
        if ((deps.androidApiLevel ?? 0) >= 31) wanted.push('BLUETOOTH_CONNECT');
        const res = await deps.requestAndroidPermissions(wanted);
        return {
          microphone: fromAndroid(res.RECORD_AUDIO),
          camera: media === 'video' ? fromAndroid(res.CAMERA) : 'granted',
        };
      }

      const microphone = await deps.probeMedia('audio');
      // iOS never prompts twice, so a refusal can only be undone in Settings.
      const normalize = (s: 'granted' | 'denied' | 'unavailable'): PermissionState =>
        s === 'denied' && isIOS ? 'blocked' : s;
      let camera: PermissionState = 'granted';
      if (media === 'video' && microphone === 'granted') camera = normalize(await deps.probeMedia('video'));
      return { microphone: normalize(microphone), camera };
    },

    async startSession({ media }) {
      const video = media === 'video';
      // Video calls default to the loudspeaker (phone held away); voice calls to the earpiece.
      currentRoute = isIOS ? (video ? 'force_speaker' : 'default') : video ? 'speaker' : 'earpiece';

      if (manageAudio) {
        await deps.audioSession.configureAudio({
          android: {
            preferredOutputList: video
              ? ['bluetooth', 'headset', 'speaker', 'earpiece']
              : ['bluetooth', 'headset', 'earpiece', 'speaker'],
            audioTypeOptions: {
              manageAudioFocus: true,
              audioMode: 'inCommunication',
              audioFocusMode: 'gain',
              audioStreamType: 'voiceCall',
              audioAttributesUsageType: 'voiceCommunication',
              audioAttributesContentType: 'speech',
            },
          },
          ios: { defaultOutput: video ? 'speaker' : 'earpiece' },
        });
        await deps.audioSession.startAudioSession();
        if (isIOS) {
          await deps.audioSession.setAppleAudioConfiguration({
            audioCategory: 'playAndRecord',
            audioCategoryOptions: video ? ['allowBluetooth', 'defaultToSpeaker'] : ['allowBluetooth'],
            audioMode: video ? 'videoChat' : 'voiceChat',
          });
        }
      }

      if (keepAwake && (video || options.keepAwakeForAudioCalls)) {
        try {
          await keepAwake.activate();
        } catch {
          // Cosmetic; a screen that dims is not worth failing a call.
        }
      }
    },

    async endSession() {
      currentRoute = null;
      let failure: unknown = null;
      if (manageAudio) {
        try {
          await deps.audioSession.stopAudioSession();
        } catch (e) {
          failure = e;
        }
      }
      if (keepAwake) {
        try {
          await keepAwake.deactivate();
        } catch {
          // ignored, see above
        }
      }
      if (failure) throw failure;
    },

    audioOutput: {
      async list() {
        let ids: string[];
        try {
          ids = await deps.audioSession.getAudioOutputs();
        } catch {
          return []; // no session yet
        }
        return ids.map((id) => ({ id, ...(ROUTE_LABELS[id] ?? { label: id, kind: 'other' as const }) }));
      },
      async select(id) {
        await deps.audioSession.selectAudioOutput(id);
        currentRoute = id;
      },
      current: () => currentRoute,
    },
  };
}
