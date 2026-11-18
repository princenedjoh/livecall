import type { CallErrorCode } from './errors';

export type CallMedia = 'audio' | 'video';

export type CallDirection = 'incoming' | 'outgoing';

export type CallStatus =
  | 'idle'
  | 'outgoing' // we are ringing the peer
  | 'incoming' // the peer is ringing us
  | 'connecting' // accepted, joining the LiveKit room
  | 'active'
  | 'reconnecting' // media dropped, LiveKit is trying to recover
  | 'ended';

export type CallEndReason =
  | 'local-hangup'
  | 'remote-hangup'
  | 'declined'
  | 'cancelled' // caller gave up before answer
  | 'missed' // incoming call was never answered
  | 'timeout' // outgoing call was never answered
  | 'busy'
  | 'answered-elsewhere'
  | 'connection-failed';

export interface CallParty {
  id: string;
  name?: string;
  avatarUrl?: string;
  /** App-defined extras (e.g. user role). Never interpreted by the library. */
  metadata?: Record<string, unknown>;
}

export interface CallState {
  status: CallStatus;
  callId: string | null;
  direction: CallDirection | null;
  media: CallMedia | null;
  peer: CallParty | null;
  /** Epoch ms when the call first became active. Basis for the call timer. */
  connectedAt: number | null;
  endReason: CallEndReason | null;
  /** Set when endReason is 'connection-failed'. Human readable. */
  error: string | null;
  /** Machine readable companion to `error`, e.g. 'permission-denied' so the UI can explain how to fix it. */
  errorCode: CallErrorCode | null;
}
