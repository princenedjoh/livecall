import type { CallDirection, CallMedia, CallParty } from './types';

export interface TransportConnectInfo {
  callId: string;
  media: CallMedia;
  direction: CallDirection;
  peer: CallParty;
}

export type TransportEvent =
  | { type: 'reconnecting' }
  | { type: 'reconnected' }
  /** The connection was lost and will not recover. Never emitted after `disconnect()`. */
  | { type: 'disconnected' }
  | { type: 'peer-joined' }
  | { type: 'peer-left' };

/**
 * One transport instance serves exactly one call. The controller creates a
 * fresh one per call so a slow teardown can never touch the next call.
 */
export interface CallTransport {
  /** Resolves once media is connected. `peerPresent` is true if the peer is already in the room. */
  connect(info: TransportConnectInfo): Promise<{ peerPresent: boolean }>;
  /** Must be idempotent and safe to call while `connect` is still pending. */
  disconnect(): Promise<void>;
  subscribe(handler: (event: TransportEvent) => void): () => void;
}
