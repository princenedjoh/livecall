import { useEffect, useState, type ReactNode } from 'react';
import { Image, Pressable, StyleSheet, Text, View, type ViewStyle } from 'react-native';
import {
  LocalVideo,
  RemoteVideo,
  describeCall,
  formatDuration,
  useCall,
  useCallControls,
  useCallMedia,
  useCallTimer,
  useSpeakerphone,
  type CallLabels,
  type CallParty,
} from '@princenedjoh/livecall-react-native';

export interface CallTheme {
  background: string;
  surface: string;
  text: string;
  muted: string;
  accept: string;
  danger: string;
  warning: string;
  error: string;
  controlActive: string;
  controlActiveText: string;
}

export const defaultTheme: CallTheme = {
  background: '#0b0d12',
  surface: '#161a22',
  text: '#f5f7fa',
  muted: '#9aa3b2',
  accept: '#22c55e',
  danger: '#ef4444',
  warning: '#f59e0b',
  error: '#f87171',
  controlActive: '#f5f7fa',
  controlActiveText: '#0b0d12',
};

export interface ScreenLabels {
  accept: string;
  decline: string;
  cancel: string;
  hangup: string;
  mute: string;
  cameraOff: string;
  flipCamera: string;
  speaker: string;
  dismiss: string;
  poorConnection: string;
}

export const defaultScreenLabels: ScreenLabels = {
  accept: 'Accept',
  decline: 'Decline',
  cancel: 'Cancel',
  hangup: 'End call',
  mute: 'Mute',
  cameraOff: 'Camera',
  flipCamera: 'Flip',
  speaker: 'Speaker',
  dismiss: 'Close',
  poorConnection: 'Poor connection',
};

export interface CallScreenProps {
  labels?: Partial<CallLabels>;
  screenLabels?: Partial<ScreenLabels>;
  theme?: Partial<CallTheme>;
  style?: ViewStyle;
  /** Pass the safe-area insets (e.g. from react-native-safe-area-context) so controls clear the notch and home bar. */
  insets?: { top: number; bottom: number };
  renderAvatar?(peer: CallParty | null): ReactNode;
  /** Show the "call ended" screen. Default true. */
  showEnded?: boolean;
}

interface RoundButtonProps {
  label: string;
  glyph: string;
  onPress(): void;
  theme: CallTheme;
  variant?: 'accept' | 'danger';
  selected?: boolean;
}

function RoundButton({ label, glyph, onPress, theme, variant, selected }: RoundButtonProps) {
  const bg = variant === 'accept' ? theme.accept : variant === 'danger' ? theme.danger : selected ? theme.controlActive : theme.surface;
  const fg = selected && !variant ? theme.controlActiveText : variant === 'accept' ? '#04130a' : theme.text;
  return (
    <View style={styles.buttonWrap}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={label}
        accessibilityState={{ selected }}
        onPress={onPress}
        style={({ pressed }) => [styles.button, { backgroundColor: bg, transform: [{ scale: pressed ? 0.94 : 1 }] }]}
      >
        <Text style={[styles.glyph, { color: fg }]}>{glyph}</Text>
      </Pressable>
      <Text style={[styles.buttonLabel, { color: theme.muted }]}>{label}</Text>
    </View>
  );
}

export function CallScreen(props: CallScreenProps) {
  const theme = { ...defaultTheme, ...props.theme };
  const ui = { ...defaultScreenLabels, ...props.screenLabels };
  const call = useCall();
  const { state } = call;
  const media = useCallMedia();
  const controls = useCallControls();
  const speaker = useSpeakerphone();
  const seconds = useCallTimer();
  const [actionError, setActionError] = useState<string | null>(null);
  const { status } = state;

  useEffect(() => {
    setActionError(null);
  }, [state.callId, status]);

  if (status === 'idle' || (status === 'ended' && props.showEnded === false)) return null;

  const desc = describeCall(state, props.labels);
  const inCall = status === 'active' || status === 'reconnecting';
  const showRemote = inCall && media.remote.cameraEnabled && !!media.remote.videoTrack;
  const poor = inCall && (media.quality === 'poor' || media.quality === 'lost');
  const toneColor =
    desc.tone === 'error' ? theme.error : desc.tone === 'warning' ? theme.warning : desc.tone === 'success' ? theme.accept : theme.muted;

  const run = (fn: () => Promise<unknown>) => () => {
    setActionError(null);
    fn().catch((e: unknown) => setActionError(e instanceof Error ? e.message : String(e)));
  };

  const initial = (state.peer?.name ?? state.peer?.id ?? '?').trim().charAt(0).toUpperCase() || '?';

  return (
    <View
      style={[styles.root, { backgroundColor: theme.background, paddingTop: props.insets?.top ?? 0 }, props.style]}
      accessibilityViewIsModal
    >
      {showRemote && <RemoteVideo style={StyleSheet.absoluteFill as ViewStyle} />}

      {(status === 'reconnecting' || poor) && (
        <View style={[styles.banner, { backgroundColor: theme.surface }]}>
          <Text style={{ color: theme.warning }}>{status === 'reconnecting' ? desc.status : ui.poorConnection}</Text>
        </View>
      )}

      <View style={styles.center}>
        {!showRemote &&
          (props.renderAvatar ? (
            props.renderAvatar(state.peer)
          ) : (
            <View style={[styles.avatar, { backgroundColor: theme.surface }]}>
              {state.peer?.avatarUrl ? (
                <Image source={{ uri: state.peer.avatarUrl }} style={styles.avatarImage} accessibilityIgnoresInvertColors />
              ) : (
                <Text style={[styles.initial, { color: theme.text }]}>{initial}</Text>
              )}
            </View>
          ))}
        <Text style={[styles.title, { color: theme.text }]} accessibilityRole="header">
          {desc.title}
        </Text>
        <Text style={{ color: toneColor, fontSize: 15 }} accessibilityLiveRegion="polite">
          {status === 'active' && seconds > 0 ? formatDuration(seconds) : desc.status}
        </Text>
        {desc.detail ? <Text style={[styles.detail, { color: theme.muted }]}>{desc.detail}</Text> : null}
        {actionError ? (
          <Text style={[styles.detail, { color: theme.error }]} accessibilityRole="alert">
            {actionError}
          </Text>
        ) : null}
      </View>

      {showRemote && media.cameraEnabled && <LocalVideo style={styles.local} />}

      <View style={[styles.actions, { paddingBottom: (props.insets?.bottom ?? 0) + 32 }]}>
        {status === 'incoming' && (
          <>
            <RoundButton theme={theme} variant="danger" glyph="✕" label={ui.decline} onPress={run(call.decline)} />
            <RoundButton theme={theme} variant="accept" glyph="✓" label={ui.accept} onPress={run(call.accept)} />
          </>
        )}
        {(status === 'outgoing' || status === 'connecting') && (
          <RoundButton
            theme={theme}
            variant="danger"
            glyph="✕"
            label={status === 'outgoing' ? ui.cancel : ui.hangup}
            onPress={run(call.hangup)}
          />
        )}
        {inCall && (
          <>
            <RoundButton theme={theme} glyph={controls.micEnabled ? '🎤' : '🔇'} label={ui.mute} selected={!controls.micEnabled} onPress={run(controls.toggleMic)} />
            <RoundButton theme={theme} glyph="📷" label={ui.cameraOff} selected={!controls.cameraEnabled} onPress={run(controls.toggleCamera)} />
            {controls.cameraEnabled && <RoundButton theme={theme} glyph="🔄" label={ui.flipCamera} onPress={run(controls.switchCamera)} />}
            {speaker.supported && (
              <RoundButton theme={theme} glyph="🔊" label={ui.speaker} selected={speaker.speakerOn} onPress={run(speaker.toggle)} />
            )}
            <RoundButton theme={theme} variant="danger" glyph="✕" label={ui.hangup} onPress={run(call.hangup)} />
          </>
        )}
        {status === 'ended' && <RoundButton theme={theme} glyph="✕" label={ui.dismiss} onPress={() => call.reset()} />}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  center: { alignItems: 'center', gap: 8, padding: 24 },
  avatar: { width: 112, height: 112, borderRadius: 56, alignItems: 'center', justifyContent: 'center', overflow: 'hidden' },
  avatarImage: { width: 112, height: 112 },
  initial: { fontSize: 44, fontWeight: '600' },
  title: { fontSize: 26, fontWeight: '600', marginTop: 8 },
  detail: { fontSize: 14, textAlign: 'center', maxWidth: 320, marginTop: 4 },
  banner: { position: 'absolute', top: 56, alignSelf: 'center', paddingHorizontal: 14, paddingVertical: 8, borderRadius: 999, zIndex: 2 },
  local: { position: 'absolute', right: 16, bottom: 140, width: 112, height: 150, borderRadius: 12, overflow: 'hidden' },
  actions: { position: 'absolute', left: 0, right: 0, bottom: 0, flexDirection: 'row', justifyContent: 'center', gap: 18, zIndex: 2 },
  buttonWrap: { alignItems: 'center', gap: 6 },
  button: { width: 60, height: 60, borderRadius: 30, alignItems: 'center', justifyContent: 'center' },
  glyph: { fontSize: 24 },
  buttonLabel: { fontSize: 12 },
});
