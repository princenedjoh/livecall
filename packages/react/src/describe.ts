import type { CallState } from '@princenedjoh/livecall-core';

export interface CallLabels {
  outgoing: string;
  incomingAudio: string;
  incomingVideo: string;
  connecting: string;
  active: string;
  reconnecting: string;
  endedLocal: string;
  endedRemote: string;
  declinedByThem: string;
  declinedByYou: string;
  cancelled: string;
  missed: string;
  noAnswer: string;
  busy: string;
  answeredElsewhere: string;
  micDenied: string;
  micDeniedHint: string;
  micMissing: string;
  micMissingHint: string;
  couldNotJoin: string;
  couldNotReach: string;
  connectionLost: string;
  unknownPeer: string;
}

export const defaultLabels: CallLabels = {
  outgoing: 'Calling…',
  incomingAudio: 'Incoming voice call',
  incomingVideo: 'Incoming video call',
  connecting: 'Connecting…',
  active: 'Connected',
  reconnecting: 'Reconnecting…',
  endedLocal: 'Call ended',
  endedRemote: 'Call ended',
  declinedByThem: 'Declined',
  declinedByYou: 'Call declined',
  cancelled: 'Call cancelled',
  missed: 'Missed call',
  noAnswer: 'No answer',
  busy: 'Busy on another call',
  answeredElsewhere: 'Answered on another device',
  micDenied: 'Microphone access denied',
  micDeniedHint: 'Allow microphone access in your settings, then try again.',
  micMissing: 'No microphone found',
  micMissingHint: 'Connect a microphone, then try again.',
  couldNotJoin: "Couldn't join the call",
  couldNotReach: "Couldn't reach the other person",
  connectionLost: 'Connection lost',
  unknownPeer: 'Unknown',
};

export type CallTone = 'neutral' | 'progress' | 'success' | 'warning' | 'error';

export interface CallDescription {
  /** Who the call is with. */
  title: string;
  /** One line about what is happening. Empty when idle. */
  status: string;
  /** Extra help, e.g. how to fix a permission problem. */
  detail?: string;
  tone: CallTone;
}

/** Turns call state into text for your UI. Pass `labels` to translate or reword any of it. */
export function describeCall(state: CallState, labels: Partial<CallLabels> = {}): CallDescription {
  const l = { ...defaultLabels, ...labels };
  const title = state.peer?.name ?? state.peer?.id ?? l.unknownPeer;

  switch (state.status) {
    case 'idle':
      return { title: '', status: '', tone: 'neutral' };
    case 'outgoing':
      return { title, status: l.outgoing, tone: 'progress' };
    case 'incoming':
      return { title, status: state.media === 'video' ? l.incomingVideo : l.incomingAudio, tone: 'progress' };
    case 'connecting':
      return { title, status: l.connecting, tone: 'progress' };
    case 'active':
      return { title, status: l.active, tone: 'success' };
    case 'reconnecting':
      return { title, status: l.reconnecting, tone: 'warning' };
    case 'ended':
      return describeEnded(state, title, l);
  }
}

function describeEnded(state: CallState, title: string, l: CallLabels): CallDescription {
  switch (state.endReason) {
    case 'local-hangup':
      return { title, status: l.endedLocal, tone: 'neutral' };
    case 'remote-hangup':
      return { title, status: l.endedRemote, tone: 'neutral' };
    case 'declined':
      return { title, status: state.direction === 'incoming' ? l.declinedByYou : l.declinedByThem, tone: 'neutral' };
    case 'cancelled':
      return { title, status: l.cancelled, tone: 'neutral' };
    case 'missed':
      return { title, status: l.missed, tone: 'warning' };
    case 'timeout':
      return { title, status: l.noAnswer, tone: 'warning' };
    case 'busy':
      return { title, status: l.busy, tone: 'warning' };
    case 'answered-elsewhere':
      return { title, status: l.answeredElsewhere, tone: 'neutral' };
    case 'connection-failed':
    default:
      switch (state.errorCode) {
        case 'permission-denied':
          return { title, status: l.micDenied, detail: l.micDeniedHint, tone: 'error' };
        case 'device-not-found':
          return { title, status: l.micMissing, detail: l.micMissingHint, tone: 'error' };
        case 'token-failed':
          return { title, status: l.couldNotJoin, tone: 'error' };
        case 'signaling-failed':
          return { title, status: l.couldNotReach, tone: 'error' };
        default:
          return { title, status: l.connectionLost, tone: 'error' };
      }
  }
}

/** True while there is a call to show UI for: ringing, connecting, connected, reconnecting. */
export const isCallLive = (s: CallState): boolean =>
  s.status !== 'idle' && s.status !== 'ended';
