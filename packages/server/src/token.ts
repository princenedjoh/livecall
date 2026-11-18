import { AccessToken } from 'livekit-server-sdk';
import type { CallMedia } from '@princenedjoh/livecall-core';

export interface TokenIssuerOptions {
  apiKey: string;
  apiSecret: string;
  /** Your LiveKit server URL, e.g. wss://my-project.livekit.cloud. Returned to clients with the token. */
  url: string;
  /** Token lifetime. It must outlast the call, because reconnecting reuses it. Default 1 hour. */
  ttlSeconds?: number;
  /** Room name for a call. Default `call-<callId>`. */
  roomName?(callId: string): string;
}

export interface IssuedToken {
  url: string;
  token: string;
  room: string;
}

export interface TokenIssuer {
  issue(params: {
    callId: string;
    identity: string;
    name?: string;
    media: CallMedia;
    metadata?: string;
  }): Promise<IssuedToken>;
}

export function createTokenIssuer(options: TokenIssuerOptions): TokenIssuer {
  const { apiKey, apiSecret, url } = options;
  if (!apiKey || !apiSecret) throw new Error('livecall: LiveKit apiKey and apiSecret are required');
  if (!url) throw new Error('livecall: LiveKit url is required');
  const roomName = options.roomName ?? ((id: string) => `call-${id}`);
  const ttl = options.ttlSeconds ?? 3600;

  return {
    async issue({ callId, identity, name, metadata }) {
      const room = roomName(callId);
      const at = new AccessToken(apiKey, apiSecret, { identity, name, metadata, ttl });
      // Scoped to this one room. No admin, no recording, no data channel needed for calls.
      at.addGrant({
        room,
        roomJoin: true,
        canPublish: true,
        canSubscribe: true,
        canPublishData: false,
      });
      return { url, token: await at.toJwt(), room };
    },
  };
}
