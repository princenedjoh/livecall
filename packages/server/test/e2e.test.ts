import {
  CallController,
  DEVICE_ID_HEADER,
  createHttpSignaling,
  createTokenFetcher,
  type SignalMessage,
} from '@princenedjoh/livecall-core';
import { FakeTransport } from '@princenedjoh/livecall-core/testing';
import { beforeEach, describe, expect, it } from 'vitest';
import { CallService, MemoryCallStore, createCallsHandler, createTokenIssuer, type Notifier } from '../src';

/**
 * Two real CallControllers talk through the real HTTP client, the real request
 * handler and the real CallService. Only the network and LiveKit are simulated.
 */

let handle: (r: Request) => Promise<Response>;
let bus: Map<string, Set<(m: SignalMessage) => void>>;
let controllers: CallController[];
let tokenRequests: string[];

const busKey = (user: string, device: string) => `${user}|${device}`;

const notifier: Notifier = {
  async notify(userId, message, target) {
    for (const [key, handlers] of bus) {
      const [user, device] = key.split('|') as [string, string];
      if (user !== userId) continue;
      if (target?.onlyDeviceId && device !== target.onlyDeviceId) continue;
      if (target?.excludeDeviceId && device === target.excludeDeviceId) continue;
      for (const h of handlers) queueMicrotask(() => h(message));
    }
  },
};

function client(userId: string, deviceId: string, opts: { ringTimeoutMs?: number } = {}) {
  const getHeaders = async () => ({ authorization: `Bearer ${userId}` });
  const http = {
    baseUrl: 'https://api.test/calls',
    deviceId,
    getHeaders,
    fetch: ((url: string, init: RequestInit) => handle(new Request(url, init))) as unknown as typeof fetch,
  };
  const transports: FakeTransport[] = [];
  const signaling = createHttpSignaling({
    ...http,
    events(onMessage) {
      const key = busKey(userId, deviceId);
      if (!bus.has(key)) bus.set(key, new Set());
      bus.get(key)!.add(onMessage);
      return () => bus.get(key)!.delete(onMessage);
    },
  });
  const getCredentials = createTokenFetcher(http);
  const controller = new CallController({
    signaling,
    autoResetAfterMs: null,
    ...opts,
    createTransport: () => {
      const t = new FakeTransport({ autoConnect: true, peerPresent: true });
      // Same as LiveKitTransport: ask the server for a token before joining the media room.
      const connect = t.connect.bind(t);
      t.connect = async (info) => {
        tokenRequests.push(`${userId}:${deviceId}:${info.callId}`);
        await getCredentials(info);
        return connect(info);
      };
      transports.push(t);
      return t;
    },
  });
  controllers.push(controller);
  return { c: controller, user: { id: userId }, transports, getCredentials };
}

const status = (x: { c: CallController }) => x.c.getState().status;
const reason = (x: { c: CallController }) => x.c.getState().endReason;

beforeEach(() => {
  bus = new Map();
  controllers = [];
  tokenRequests = [];
  const service = new CallService({
    store: new MemoryCallStore(),
    notifier,
    resolveParty: async (id) => ({ id, name: id.toUpperCase() }),
  });
  const base = createCallsHandler({
    service,
    tokens: createTokenIssuer({ apiKey: 'devkey', apiSecret: 'a-secret-that-is-long-enough-for-hs256', url: 'wss://lk.test' }),
    authenticate: (req) => {
      const auth = req.headers.get('authorization');
      const deviceId = req.headers.get(DEVICE_ID_HEADER);
      if (!auth?.startsWith('Bearer ') || !deviceId) return null;
      return { userId: auth.slice(7), deviceId };
    },
  });
  handle = base;
});

describe('end to end: controller -> http client -> handler -> service -> controller', () => {
  it('a full call: ring, answer, join with tokens, hang up', async () => {
    const alice = client('alice', 'a1');
    const bob = client('bob', 'b1');

    await alice.c.startCall({ peer: bob.user, media: 'video' });
    await expect.poll(() => status(bob)).toBe('incoming');
    expect(bob.c.getState().peer).toMatchObject({ id: 'alice', name: 'ALICE' });
    expect(bob.c.getState().media).toBe('video');

    await bob.c.accept();
    await expect.poll(() => status(alice)).toBe('active');
    await expect.poll(() => status(bob)).toBe('active');
    expect(tokenRequests.sort()).toEqual(
      [`alice:a1:${alice.c.getState().callId}`, `bob:b1:${alice.c.getState().callId}`].sort(),
    );

    await alice.c.hangup();
    await expect.poll(() => reason(bob)).toBe('remote-hangup');
    expect(reason(alice)).toBe('local-hangup');
  });

  it('callee declines', async () => {
    const alice = client('alice', 'a1');
    const bob = client('bob', 'b1');
    await alice.c.startCall({ peer: bob.user, media: 'audio' });
    await expect.poll(() => status(bob)).toBe('incoming');
    await bob.c.decline();
    await expect.poll(() => reason(alice)).toBe('declined');
  });

  it('caller cancels: callee misses it', async () => {
    const alice = client('alice', 'a1');
    const bob = client('bob', 'b1');
    await alice.c.startCall({ peer: bob.user, media: 'audio' });
    await expect.poll(() => status(bob)).toBe('incoming');
    await alice.c.hangup();
    await expect.poll(() => reason(bob)).toBe('missed');
    expect(reason(alice)).toBe('cancelled');
  });

  it('two devices ring; answering on one stops the other', async () => {
    const alice = client('alice', 'a1');
    const phone = client('bob', 'phone');
    const laptop = client('bob', 'laptop');
    await alice.c.startCall({ peer: phone.user, media: 'audio' });
    await expect.poll(() => status(phone)).toBe('incoming');
    await expect.poll(() => status(laptop)).toBe('incoming');
    await laptop.c.accept();
    await expect.poll(() => reason(phone)).toBe('answered-elsewhere');
    await expect.poll(() => status(alice)).toBe('active');
    // the phone never joined the media room
    expect(tokenRequests.filter((r) => r.startsWith('bob:phone'))).toEqual([]);
  });

  it('a call to someone already on a call comes back busy', async () => {
    const alice = client('alice', 'a1');
    const bob = client('bob', 'b1');
    const carol = client('carol', 'c1');
    await alice.c.startCall({ peer: bob.user, media: 'audio' });
    await expect.poll(() => status(bob)).toBe('incoming');
    await bob.c.accept();
    await expect.poll(() => status(bob)).toBe('active');

    await carol.c.startCall({ peer: bob.user, media: 'audio' });
    await expect.poll(() => reason(carol)).toBe('busy');
    expect(status(bob)).toBe('active');
  });

  it('the caller being offline-ish: server says gone to a late accept, and the callee call fails cleanly', async () => {
    const alice = client('alice', 'a1');
    const bob = client('bob', 'b1');
    await alice.c.startCall({ peer: bob.user, media: 'audio' });
    await expect.poll(() => status(bob)).toBe('incoming');
    await alice.c.hangup(); // cancel reaches the server first
    await expect.poll(() => reason(bob)).toBe('missed');
    // bob's UI was a beat behind and tries to accept anyway
    await expect(bob.c.accept()).rejects.toMatchObject({ code: 'invalid-state' });
  });

  it('a stranger who learns the call id cannot get a media token', async () => {
    const alice = client('alice', 'a1');
    const bob = client('bob', 'b1');
    const mallory = client('mallory', 'm1');
    await alice.c.startCall({ peer: bob.user, media: 'audio' });
    await expect.poll(() => status(bob)).toBe('incoming');
    const callId = alice.c.getState().callId!;
    await expect(
      mallory.getCredentials({ callId, media: 'audio', direction: 'incoming', peer: { id: 'alice' } }),
    ).rejects.toThrow(/Not your call/);
    await expect(
      bob.getCredentials({ callId, media: 'audio', direction: 'incoming', peer: { id: 'alice' } }),
    ).resolves.toMatchObject({ url: 'wss://lk.test' });
  });

  it('requests without credentials are refused', async () => {
    const res = await handle(new Request('https://api.test/calls/invite', { method: 'POST', body: '{}' }));
    expect(res.status).toBe(401);
  });
});
