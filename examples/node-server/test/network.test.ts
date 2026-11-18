import {
  CallController,
  createHttpSignaling,
  createTokenFetcher,
  websocketEvents,
  type WebSocketLike,
} from '@princenedjoh/livecall-core';
import { FakeTransport } from '@princenedjoh/livecall-core/testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { startServer, type RunningServer } from '../src/server';

let srv: RunningServer;
let controllers: CallController[];

beforeEach(async () => {
  controllers = [];
  srv = await startServer({
    livekit: { url: 'wss://lk.test', apiKey: 'devkey', apiSecret: 'a-secret-that-is-long-enough-for-hs256' },
  });
});
afterEach(async () => {
  controllers.forEach((c) => c.dispose());
  await srv.close();
});

/** A real client: HTTP for commands, a real WebSocket for events. */
function client(userId: string, deviceId: string, opts: { connectEvents?: boolean } = {}) {
  const http = {
    baseUrl: `http://127.0.0.1:${srv.port}/calls`,
    deviceId,
    getHeaders: async () => ({ authorization: `Bearer ${userId}` }),
  };
  const events = websocketEvents({
    url: `ws://127.0.0.1:${srv.port}/events?token=${userId}&deviceId=${deviceId}`,
    createSocket: (u) => new WebSocket(u) as unknown as WebSocketLike,
    initialBackoffMs: 20,
    maxBackoffMs: 100,
  });
  const getCredentials = createTokenFetcher(http);
  let startEvents: (() => void) | null = null;
  const transports: FakeTransport[] = [];
  const controller = new CallController({
    signaling: createHttpSignaling({
      ...http,
      events: (onMessage) => {
        // Optionally delay opening the socket to model a device that wakes up late.
        if (opts.connectEvents === false) {
          let stop = () => undefined as void;
          startEvents = () => (stop = events(onMessage));
          return () => stop();
        }
        return events(onMessage);
      },
    }),
    autoResetAfterMs: null,
    createTransport: () => {
      const t = new FakeTransport({ autoConnect: true, peerPresent: true });
      const connect = t.connect.bind(t);
      t.connect = async (info) => {
        await getCredentials(info); // exercises the real token route
        return connect(info);
      };
      transports.push(t);
      return t;
    },
  });
  controllers.push(controller);
  return { c: controller, user: { id: userId }, getCredentials, connectEvents: () => startEvents?.() };
}

const poll = (fn: () => unknown) => expect.poll(fn, { timeout: 4000, interval: 20 });
const status = (x: { c: CallController }) => x.c.getState().status;
const reason = (x: { c: CallController }) => x.c.getState().endReason;

describe('over real HTTP and WebSocket connections', () => {
  it('a full call: ring, answer, token, hang up', async () => {
    const alice = client('alice', 'a1');
    const bob = client('bob', 'b1');
    await new Promise((r) => setTimeout(r, 100)); // let both sockets open

    await alice.c.startCall({ peer: bob.user, media: 'video' });
    await poll(() => status(bob)).toBe('incoming');
    expect(bob.c.getState().peer).toMatchObject({ id: 'alice' });

    await bob.c.accept();
    await poll(() => status(alice)).toBe('active');
    await poll(() => status(bob)).toBe('active');

    await alice.c.hangup();
    await poll(() => reason(bob)).toBe('remote-hangup');
  });

  it('a device that connects AFTER the invite was sent still rings (pending-invite replay)', async () => {
    const alice = client('alice', 'a1');
    const bob = client('bob', 'b1', { connectEvents: false }); // asleep, like an app woken by a push
    await new Promise((r) => setTimeout(r, 100));

    await alice.c.startCall({ peer: bob.user, media: 'audio' });
    await new Promise((r) => setTimeout(r, 100));
    expect(status(bob)).toBe('idle');

    bob.connectEvents(); // the app finishes starting and opens its socket
    await poll(() => status(bob)).toBe('incoming');

    await bob.c.accept();
    await poll(() => status(alice)).toBe('active');
  });

  it('a call cancelled while the device was asleep is NOT replayed', async () => {
    const alice = client('alice', 'a1');
    const bob = client('bob', 'b1', { connectEvents: false });
    await new Promise((r) => setTimeout(r, 100));

    await alice.c.startCall({ peer: bob.user, media: 'audio' });
    await alice.c.hangup();
    await new Promise((r) => setTimeout(r, 100));

    bob.connectEvents();
    await new Promise((r) => setTimeout(r, 300));
    expect(status(bob)).toBe('idle');
  });

  it('two devices ring and the second to answer is told it was answered elsewhere', async () => {
    const alice = client('alice', 'a1');
    const phone = client('bob', 'phone');
    const laptop = client('bob', 'laptop');
    await new Promise((r) => setTimeout(r, 100));

    await alice.c.startCall({ peer: phone.user, media: 'audio' });
    await poll(() => status(phone)).toBe('incoming');
    await poll(() => status(laptop)).toBe('incoming');
    await phone.c.accept();
    await poll(() => reason(laptop)).toBe('answered-elsewhere');
    await poll(() => status(alice)).toBe('active');
  });

  it('the client reconnects after the server drops every socket, and calls keep working', async () => {
    const alice = client('alice', 'a1');
    const bob = client('bob', 'b1');
    await new Promise((r) => setTimeout(r, 100));

    srv.dropConnections();
    // While bob is disconnected the call is placed; once his socket is back he must still be rung
    // (reconnect + pending-invite replay).
    await alice.c.startCall({ peer: bob.user, media: 'audio' });
    await poll(() => status(bob)).toBe('incoming');
    await bob.c.accept();
    await poll(() => status(alice)).toBe('active');
  });

  it('keeps reconnecting through repeated drops', async () => {
    const alice = client('alice', 'a1');
    const bob = client('bob', 'b1');
    await new Promise((r) => setTimeout(r, 100));
    for (let i = 0; i < 3; i++) {
      srv.dropConnections();
      await new Promise((r) => setTimeout(r, 150));
    }
    await alice.c.startCall({ peer: bob.user, media: 'audio' });
    await poll(() => status(bob)).toBe('incoming');
  });

  it('rejects unauthenticated sockets and HTTP calls', async () => {
    const res = await fetch(`http://127.0.0.1:${srv.port}/calls/invite`, { method: 'POST', body: '{}' });
    expect(res.status).toBe(401);
    const code = await new Promise<number>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${srv.port}/events?deviceId=d1`); // no token
      ws.on('unexpected-response', (_req, r) => resolve(r.statusCode ?? 0));
      ws.on('error', () => undefined);
    });
    expect(code).toBe(401);
  });

  it('a stranger cannot fetch a media token for someone else’s call', async () => {
    const alice = client('alice', 'a1');
    const bob = client('bob', 'b1');
    const mallory = client('mallory', 'm1');
    await new Promise((r) => setTimeout(r, 100));
    await alice.c.startCall({ peer: bob.user, media: 'audio' });
    await poll(() => status(bob)).toBe('incoming');
    const callId = alice.c.getState().callId!;
    await expect(
      mallory.getCredentials({ callId, media: 'audio', direction: 'incoming', peer: { id: 'alice' } }),
    ).rejects.toThrow(/Not your call/);
  });

  it('the token route returns a usable LiveKit URL and JWT', async () => {
    const alice = client('alice', 'a1');
    const bob = client('bob', 'b1');
    await new Promise((r) => setTimeout(r, 100));
    await alice.c.startCall({ peer: bob.user, media: 'audio' });
    await poll(() => status(bob)).toBe('incoming');
    const creds = await alice.getCredentials({ callId: alice.c.getState().callId!, media: 'audio', direction: 'outgoing', peer: bob.user });
    expect(creds.url).toBe('wss://lk.test');
    expect(creds.token.split('.')).toHaveLength(3);
  });
});
