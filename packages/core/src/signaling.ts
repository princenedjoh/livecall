import type { CallMedia, CallParty } from './types';

/**
 * Messages the signaling layer delivers to this device.
 *
 * Contract for adapter authors:
 * - Never echo a device's own actions back to it.
 * - Delivery may be late, duplicated or out of order; the controller copes.
 * - When one user is signed in on several devices, tell the other devices
 *   `answered-elsewhere` once one of them accepts or declines.
 */
export type SignalMessage =
  | {
      type: 'invite';
      callId: string;
      from: CallParty;
      media: CallMedia;
      /** Epoch ms after which the invite is stale and must not ring. */
      expiresAt?: number;
    }
  | { type: 'accepted'; callId: string }
  | { type: 'declined'; callId: string }
  | { type: 'busy'; callId: string }
  | { type: 'cancelled'; callId: string }
  | { type: 'hangup'; callId: string }
  | { type: 'answered-elsewhere'; callId: string };

export interface InviteParams {
  callId: string;
  to: CallParty;
  media: CallMedia;
  expiresAt: number;
}

export interface SignalingAdapter {
  invite(params: InviteParams): Promise<void>;
  accept(callId: string): Promise<void>;
  decline(callId: string, reason: 'declined' | 'busy'): Promise<void>;
  /** Caller gives up before the callee answered. */
  cancel(callId: string): Promise<void>;
  hangup(callId: string): Promise<void>;
  /** Returns an unsubscribe function. */
  subscribe(handler: (message: SignalMessage) => void): () => void;
}
