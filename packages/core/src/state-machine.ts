import type { CallErrorCode } from './errors';
import type {
  CallEndReason,
  CallMedia,
  CallParty,
  CallState,
} from './types';

export const initialCallState: CallState = {
  status: 'idle',
  callId: null,
  direction: null,
  media: null,
  peer: null,
  connectedAt: null,
  endReason: null,
  error: null,
  errorCode: null,
};

/**
 * Events carrying `callId` are ignored when it does not match the current
 * call. Signaling is asynchronous, so a late "declined" for a previous call
 * must never end the current one.
 */
export type CallEvent =
  | { type: 'START_OUTGOING'; callId: string; peer: CallParty; media: CallMedia }
  | { type: 'INCOMING'; callId: string; peer: CallParty; media: CallMedia }
  | { type: 'ACCEPT_LOCAL' }
  | { type: 'REMOTE_ACCEPTED'; callId: string }
  | { type: 'DECLINE_LOCAL' }
  | { type: 'REMOTE_DECLINED'; callId: string }
  | { type: 'CANCEL_LOCAL' }
  | { type: 'REMOTE_CANCELLED'; callId: string }
  | { type: 'REMOTE_BUSY'; callId: string }
  | { type: 'ANSWERED_ELSEWHERE'; callId: string }
  | { type: 'RING_TIMEOUT' }
  | { type: 'ROOM_CONNECTED'; at: number }
  | { type: 'ROOM_RECONNECTING' }
  | { type: 'ROOM_RECONNECTED' }
  | { type: 'ROOM_DISCONNECTED' }
  | { type: 'HANGUP_LOCAL' }
  | { type: 'REMOTE_HANGUP'; callId: string }
  | { type: 'FAILED'; error: string; code?: CallErrorCode }
  | { type: 'RESET' };

const end = (
  state: CallState,
  endReason: CallEndReason,
  error: string | null = null,
  errorCode: CallErrorCode | null = null,
): CallState => ({ ...state, status: 'ended', endReason, error, errorCode });

const inCall = (s: CallState): boolean =>
  s.status === 'connecting' ||
  s.status === 'active' ||
  s.status === 'reconnecting';

export function callReducer(state: CallState, event: CallEvent): CallState {
  // Drop signaling events that belong to a different call.
  if ('callId' in event && event.type !== 'START_OUTGOING' && event.type !== 'INCOMING') {
    if (event.callId !== state.callId) return state;
  }

  switch (event.type) {
    case 'START_OUTGOING':
      if (state.status !== 'idle') return state;
      return {
        ...initialCallState,
        status: 'outgoing',
        callId: event.callId,
        direction: 'outgoing',
        media: event.media,
        peer: event.peer,
      };

    case 'INCOMING':
      // A second incoming call while busy is the controller's job to reject
      // with 'busy'; the reducer simply never replaces the current call.
      if (state.status !== 'idle') return state;
      return {
        ...initialCallState,
        status: 'incoming',
        callId: event.callId,
        direction: 'incoming',
        media: event.media,
        peer: event.peer,
      };

    case 'ACCEPT_LOCAL':
      return state.status === 'incoming' ? { ...state, status: 'connecting' } : state;

    case 'REMOTE_ACCEPTED':
      return state.status === 'outgoing' ? { ...state, status: 'connecting' } : state;

    case 'DECLINE_LOCAL':
      return state.status === 'incoming' ? end(state, 'declined') : state;

    case 'REMOTE_DECLINED':
      return state.status === 'outgoing' ? end(state, 'declined') : state;

    case 'CANCEL_LOCAL':
      return state.status === 'outgoing' ? end(state, 'cancelled') : state;

    case 'REMOTE_CANCELLED':
      return state.status === 'incoming' ? end(state, 'missed') : state;

    case 'REMOTE_BUSY':
      return state.status === 'outgoing' ? end(state, 'busy') : state;

    case 'ANSWERED_ELSEWHERE':
      return state.status === 'incoming' ? end(state, 'answered-elsewhere') : state;

    case 'RING_TIMEOUT':
      if (state.status === 'outgoing') return end(state, 'timeout');
      if (state.status === 'incoming') return end(state, 'missed');
      return state;

    case 'ROOM_CONNECTED':
      return state.status === 'connecting'
        ? { ...state, status: 'active', connectedAt: event.at }
        : state;

    case 'ROOM_RECONNECTING':
      return state.status === 'active' ? { ...state, status: 'reconnecting' } : state;

    case 'ROOM_RECONNECTED':
      return state.status === 'reconnecting' ? { ...state, status: 'active' } : state;

    case 'ROOM_DISCONNECTED':
      // The room closing without a hangup signal means we lost the call.
      return inCall(state) ? end(state, 'connection-failed', 'Disconnected from room') : state;

    case 'HANGUP_LOCAL':
      return inCall(state) ? end(state, 'local-hangup') : state;

    case 'REMOTE_HANGUP':
      return inCall(state) ? end(state, 'remote-hangup') : state;

    case 'FAILED':
      return state.status === 'idle' || state.status === 'ended'
        ? state
        : end(state, 'connection-failed', event.error, event.code ?? null);

    case 'RESET':
      return state.status === 'ended' ? initialCallState : state;
  }
}
