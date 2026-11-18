import { TokenVerifier } from 'livekit-server-sdk';
import type { SignalMessage } from '@princenedjoh/livecall-core';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CallService,
  CallServiceError,
  MemoryCallStore,
  createCallsHandler,
  createTokenIssuer,
  type Actor,
  type Notifier,
} from '../src';

type Sent = { userId: string; message: SignalMessage; target?: { onlyDeviceId?: string; excludeDeviceId?: string } };

let sent: Sent[];
let clock: number;
let notifier: Notifier;
let service: CallService;
let ids = 0;

const alicePhone: Actor = { userId: 'alice', deviceId: 'alice-phone' };
const bobPhone: Actor = { userId: 'bob', deviceId: 'bob-phone' };
const bobLaptop: Actor = { userId: 'bob', deviceId: 'bob-laptop' };
const carolPhone: Actor = { userId: 'carol', deviceId: 'carol-phone' };

const messagesTo = (userId: string) => sent.filter((s) => s.userId === userId).map((s) => s.message.type);

beforeEach(() => {
  sent = [];
  clock = 1_000_000;
  ids = 0;
  notifier = {
    async notify(userId, message, target) {
      sent.push({ userId, message, target });
    },
  };
  service = new CallService({
    store: new MemoryCallStore(60_000, () => clock),
    notifier,
    now: () => clock,
    generateId: () => `call-${String(++ids).padStart(4, '0')}`,
    ringTimeoutMs: 30_000,
    maxCallDurationMs: 3_600_000,
    resolveParty: async (id) => ({ id, name: id.toUpperCase() }),
  });
});

describe('inviting', () => {
  it('rings the callee with the caller identity and an expiry', async () => {
    const r = await service.invite(alicePhone, { to: 'bob', media: 'video' });
    expect(r).toEqual({ callId: 'call-0001', status: 'ringing' });
    expect(sent).toEqual([
      {
        userId: 'bob',
        message: {
          type: 'invite',
          callId: 'call-0001',
          from: { id: 'alice', name: 'ALICE' },
          media: 'video',
          expiresAt: clock + 30_000,
        },
        target: undefined,
      },
    ]);
  });

  it('validates input', async () => {
    await expect(service.invite(alicePhone, { to: '', media: 'audio' })).rejects.toMatchObject({ code: 'bad-request' });
    await expect(service.invite(alicePhone, { to: 'bob', media: 'screen' as never })).rejects.toMatchObject({ code: 'bad-request' });
    await expect(service.invite(alicePhone, { to: 'alice', media: 'audio' })).rejects.toMatchObject({ code: 'bad-request' });
    await expect(service.invite(alicePhone, { to: 'bob', media: 'audio', callId: 'short' })).rejects.toMatchObject({ code: 'bad-request' });
    await expect(service.invite(alicePhone, { to: 'bob', media: 'audio', callId: 'bad id with spaces!' })).rejects.toMatchObject({ code: 'bad-request' });
    expect(sent).toEqual([]);
  });

  it('accepts a client-chosen callId once, rejects reuse', async () => {
    await service.invite(alicePhone, { to: 'bob', media: 'audio', callId: 'client-id-0001' });
    await expect(service.invite(carolPhone, { to: 'dave', media: 'audio', callId: 'client-id-0001' })).rejects.toMatchObject({ code: 'conflict' });
  });

  it('refuses a caller who is already in a call', async () => {
    await service.invite(alicePhone, { to: 'bob', media: 'audio' });
    await expect(service.invite(alicePhone, { to: 'carol', media: 'audio' })).rejects.toMatchObject({ code: 'conflict' });
  });

  it('tells the caller "busy" when the callee is in a call, without ringing anyone', async () => {
    await service.invite(carolPhone, { to: 'bob', media: 'audio' });
    sent = [];
    const r = await service.invite(alicePhone, { to: 'bob', media: 'audio' });
    expect(r.status).toBe('busy');
    expect(sent).toEqual([
      { userId: 'alice', message: { type: 'busy', callId: r.callId }, target: { onlyDeviceId: 'alice-phone' } },
    ]);
  });

  it('a stale ringing call does not make the callee busy forever', async () => {
    await service.invite(carolPhone, { to: 'bob', media: 'audio' });
    clock += 31_000; // carol's invite expired unanswered
    const r = await service.invite(alicePhone, { to: 'bob', media: 'audio' });
    expect(r.status).toBe('ringing');
  });

  it('a call that outlives the max duration (crashed clients) frees both users', async () => {
    await service.invite(alicePhone, { to: 'bob', media: 'audio' });
    await service.accept(bobPhone, 'call-0001');
    clock += 3_600_001;
    expect((await service.invite(carolPhone, { to: 'bob', media: 'audio' })).status).toBe('ringing');
  });

  it('a notifier failure does not fail the invite and is reported', async () => {
    const onError = vi.fn();
    const failing = new CallService({
      store: new MemoryCallStore(),
      notifier: { notify: async () => Promise.reject(new Error('push down')) },
      onError,
    });
    await expect(failing.invite(alicePhone, { to: 'bob', media: 'audio' })).resolves.toMatchObject({ status: 'ringing' });
    expect(onError).toHaveBeenCalled();
  });

  it('a failing party resolver falls back to the bare id', async () => {
    const s = new CallService({
      store: new MemoryCallStore(),
      notifier,
      resolveParty: async () => Promise.reject(new Error('db')),
    });
    await s.invite(alicePhone, { to: 'bob', media: 'audio' });
    expect((sent[0]!.message as any).from).toEqual({ id: 'alice' });
  });
});

describe('answering', () => {
  beforeEach(async () => {
    await service.invite(alicePhone, { to: 'bob', media: 'video' });
    sent = [];
  });

  it('accept notifies the caller device and every other callee device', async () => {
    await service.accept(bobPhone, 'call-0001');
    expect(sent).toEqual([
      { userId: 'alice', message: { type: 'accepted', callId: 'call-0001' }, target: { onlyDeviceId: 'alice-phone' } },
      { userId: 'bob', message: { type: 'answered-elsewhere', callId: 'call-0001' }, target: { excludeDeviceId: 'bob-phone' } },
    ]);
  });

  it('only the callee can accept or decline', async () => {
    await expect(service.accept(alicePhone, 'call-0001')).rejects.toMatchObject({ code: 'forbidden' });
    await expect(service.accept(carolPhone, 'call-0001')).rejects.toMatchObject({ code: 'forbidden' });
    await expect(service.decline(carolPhone, 'call-0001')).rejects.toMatchObject({ code: 'forbidden' });
    expect(sent).toEqual([]);
  });

  it('two devices accepting at the same instant: exactly one wins', async () => {
    const results = await Promise.allSettled([
      service.accept(bobPhone, 'call-0001'),
      service.accept(bobLaptop, 'call-0001'),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const loser = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    expect(loser.reason).toMatchObject({ code: 'gone' });
    expect(messagesTo('alice')).toEqual(['accepted']); // told once
  });

  it('retrying accept from the winning device is idempotent and does not re-notify', async () => {
    await service.accept(bobPhone, 'call-0001');
    sent = [];
    await expect(service.accept(bobPhone, 'call-0001')).resolves.toBeUndefined();
    expect(sent).toEqual([]);
  });

  it('accepting after the ring expired, was cancelled, or was declined is "gone"', async () => {
    clock += 31_000;
    await expect(service.accept(bobPhone, 'call-0001')).rejects.toMatchObject({ code: 'gone' });
    await service.invite(carolPhone, { to: 'dave', media: 'audio' });
    await service.cancel(carolPhone, 'call-0002');
    await expect(service.accept({ userId: 'dave', deviceId: 'd' }, 'call-0002')).rejects.toMatchObject({ code: 'gone' });
  });

  it('decline tells the caller and silences the callee’s other devices', async () => {
    await service.decline(bobPhone, 'call-0001');
    expect(sent.map((s) => s.message.type)).toEqual(['declined', 'answered-elsewhere']);
    expect(sent[1]!.target).toEqual({ excludeDeviceId: 'bob-phone' });
  });

  it('decline with reason busy tells the caller "busy"', async () => {
    await service.decline(bobPhone, 'call-0001', 'busy');
    expect(messagesTo('alice')).toEqual(['busy']);
  });

  it('a late decline from a device that did not answer does NOT end the live call', async () => {
    await service.accept(bobPhone, 'call-0001');
    sent = [];
    await service.decline(bobLaptop, 'call-0001');
    expect(sent).toEqual([]);
    await expect(service.authorizeJoin(alicePhone, 'call-0001')).resolves.toBeTruthy();
  });

  it('decline is idempotent', async () => {
    await service.decline(bobPhone, 'call-0001');
    sent = [];
    await service.decline(bobPhone, 'call-0001');
    expect(sent).toEqual([]);
  });

  it('unknown call is not-found', async () => {
    await expect(service.accept(bobPhone, 'nope')).rejects.toMatchObject({ code: 'not-found' });
  });
});

describe('cancelling and hanging up', () => {
  beforeEach(async () => {
    await service.invite(alicePhone, { to: 'bob', media: 'audio' });
    sent = [];
  });

  it('cancel stops all of the callee’s devices, and is idempotent', async () => {
    await service.cancel(alicePhone, 'call-0001');
    expect(sent).toEqual([{ userId: 'bob', message: { type: 'cancelled', callId: 'call-0001' }, target: undefined }]);
    sent = [];
    await service.cancel(alicePhone, 'call-0001');
    expect(sent).toEqual([]);
  });

  it('only the caller can cancel', async () => {
    await expect(service.cancel(bobPhone, 'call-0001')).rejects.toMatchObject({ code: 'forbidden' });
  });

  it('a cancel that arrives just after the callee answered becomes a hangup', async () => {
    await service.accept(bobPhone, 'call-0001');
    sent = [];
    await service.cancel(alicePhone, 'call-0001');
    expect(sent).toEqual([
      { userId: 'bob', message: { type: 'hangup', callId: 'call-0001' }, target: { onlyDeviceId: 'bob-phone' } },
    ]);
  });

  it('a cancel racing an accept: one consistent outcome, never both', async () => {
    await Promise.allSettled([service.cancel(alicePhone, 'call-0001'), service.accept(bobPhone, 'call-0001')]);
    const types = sent.map((s) => s.message.type);
    // Either the accept won (then the cancel became a hangup) or the cancel won (accept is gone).
    const acceptWon = types.includes('accepted');
    expect(acceptWon ? types.includes('hangup') && !types.includes('cancelled') : types.includes('cancelled') && !types.includes('accepted')).toBe(true);
  });

  it('hangup by the caller notifies the device that answered', async () => {
    await service.accept(bobLaptop, 'call-0001');
    sent = [];
    await service.hangup(alicePhone, 'call-0001');
    expect(sent).toEqual([
      { userId: 'bob', message: { type: 'hangup', callId: 'call-0001' }, target: { onlyDeviceId: 'bob-laptop' } },
    ]);
  });

  it('hangup by the callee notifies the caller device', async () => {
    await service.accept(bobPhone, 'call-0001');
    sent = [];
    await service.hangup(bobPhone, 'call-0001');
    expect(sent).toEqual([
      { userId: 'alice', message: { type: 'hangup', callId: 'call-0001' }, target: { onlyDeviceId: 'alice-phone' } },
    ]);
  });

  it('hangup while still ringing behaves like cancel (caller) or decline (callee)', async () => {
    await service.hangup(bobPhone, 'call-0001');
    expect(messagesTo('alice')).toEqual(['declined']);
    await service.invite(alicePhone, { to: 'bob', media: 'audio' });
    sent = [];
    await service.hangup(alicePhone, 'call-0002');
    expect(messagesTo('bob')).toEqual(['cancelled']);
  });

  it('hangup twice is harmless; a stranger cannot hang up', async () => {
    await service.accept(bobPhone, 'call-0001');
    await service.hangup(alicePhone, 'call-0001');
    sent = [];
    await service.hangup(alicePhone, 'call-0001');
    expect(sent).toEqual([]);
    await service.invite(alicePhone, { to: 'bob', media: 'audio' });
    await expect(service.hangup(carolPhone, 'call-0002')).rejects.toMatchObject({ code: 'forbidden' });
  });

  it('both users are free to call again after a call ends', async () => {
    await service.cancel(alicePhone, 'call-0001');
    await expect(service.invite(alicePhone, { to: 'bob', media: 'audio' })).resolves.toMatchObject({ status: 'ringing' });
  });
});

describe('who may join the media room', () => {
  beforeEach(async () => {
    await service.invite(alicePhone, { to: 'bob', media: 'audio' });
  });

  it('both participants may join while ringing or accepted', async () => {
    await expect(service.authorizeJoin(alicePhone, 'call-0001')).resolves.toBeTruthy();
    await expect(service.authorizeJoin(bobPhone, 'call-0001')).resolves.toBeTruthy(); // accept still in flight
    await service.accept(bobPhone, 'call-0001');
    await expect(service.authorizeJoin(alicePhone, 'call-0001')).resolves.toBeTruthy();
    await expect(service.authorizeJoin(bobPhone, 'call-0001')).resolves.toBeTruthy();
  });

  it('a stranger holding the call id is refused', async () => {
    await expect(service.authorizeJoin(carolPhone, 'call-0001')).rejects.toMatchObject({ code: 'forbidden' });
  });

  it('after answering, only the answering device may join (no duplicate-identity kick)', async () => {
    await service.accept(bobPhone, 'call-0001');
    await expect(service.authorizeJoin(bobLaptop, 'call-0001')).rejects.toMatchObject({ code: 'forbidden' });
  });

  it('no one can join an ended, expired, or overlong call', async () => {
    clock += 31_000;
    await expect(service.authorizeJoin(alicePhone, 'call-0001')).rejects.toMatchObject({ code: 'gone' });
    await service.invite(alicePhone, { to: 'bob', media: 'audio' });
    await service.accept(bobPhone, 'call-0002');
    await service.hangup(alicePhone, 'call-0002');
    await expect(service.authorizeJoin(bobPhone, 'call-0002')).rejects.toMatchObject({ code: 'gone' });
    await service.invite(alicePhone, { to: 'bob', media: 'audio' });
    await service.accept(bobPhone, 'call-0003');
    clock += 3_600_001;
    await expect(service.authorizeJoin(alicePhone, 'call-0003')).rejects.toMatchObject({ code: 'gone' });
  });
});

describe('housekeeping', () => {
  it('sweep ends expired ringing calls and stops the callee ringing', async () => {
    await service.invite(alicePhone, { to: 'bob', media: 'audio' });
    sent = [];
    expect(await service.sweep()).toBe(0);
    clock += 31_000;
    expect(await service.sweep()).toBe(1);
    expect(sent).toEqual([{ userId: 'bob', message: { type: 'cancelled', callId: 'call-0001' }, target: undefined }]);
    expect(await service.sweep()).toBe(0);
  });

  it('forceEnd (LiveKit webhook) hangs up both parties once', async () => {
    await service.invite(alicePhone, { to: 'bob', media: 'audio' });
    await service.accept(bobPhone, 'call-0001');
    sent = [];
    await service.forceEnd('call-0001');
    expect(sent.map((s) => [s.userId, s.message.type])).toEqual([['alice', 'hangup'], ['bob', 'hangup']]);
    sent = [];
    await service.forceEnd('call-0001');
    await service.forceEnd('missing');
    expect(sent).toEqual([]);
  });

  it('the store forgets ended calls after the retention window', async () => {
    await service.invite(alicePhone, { to: 'bob', media: 'audio' });
    await service.cancel(alicePhone, 'call-0001');
    clock += 61_000;
    await service.invite(carolPhone, { to: 'dave', media: 'audio' }); // triggers a purge
    await expect(service.cancel(alicePhone, 'call-0001')).rejects.toMatchObject({ code: 'not-found' });
  });
});

describe('LiveKit tokens', () => {
  const issuer = createTokenIssuer({ apiKey: 'devkey', apiSecret: 'a-secret-that-is-long-enough-for-hs256', url: 'wss://lk.test' });

  it('signs a token scoped to exactly this call’s room', async () => {
    const { token, url, room } = await issuer.issue({ callId: 'call-0001', identity: 'alice', name: 'Alice', media: 'audio' });
    expect(url).toBe('wss://lk.test');
    expect(room).toBe('call-call-0001');
    const claims = await new TokenVerifier('devkey', 'a-secret-that-is-long-enough-for-hs256').verify(token);
    expect(claims.sub).toBe('alice');
    expect(claims.name).toBe('Alice');
    expect(claims.video).toMatchObject({ room: 'call-call-0001', roomJoin: true, canPublish: true, canSubscribe: true, canPublishData: false });
    expect(claims.video?.roomAdmin).toBeFalsy();
    expect(claims.video?.roomCreate).toBeFalsy();
    expect(claims.video?.roomRecord).toBeFalsy();
  });

  it('expires after the configured ttl', async () => {
    const short = createTokenIssuer({ apiKey: 'k', apiSecret: 'a-secret-that-is-long-enough-for-hs256', url: 'wss://x', ttlSeconds: 120 });
    const { token } = await short.issue({ callId: 'c', identity: 'u', media: 'audio' });
    const claims = await new TokenVerifier('k', 'a-secret-that-is-long-enough-for-hs256').verify(token);
    expect(claims.exp! - claims.nbf!).toBeGreaterThanOrEqual(119);
    expect(claims.exp! - claims.nbf!).toBeLessThanOrEqual(121);
  });

  it('a token signed with another secret does not verify', async () => {
    const { token } = await issuer.issue({ callId: 'c', identity: 'u', media: 'audio' });
    await expect(new TokenVerifier('devkey', 'wrong-secret-wrong-secret-wrong-secret').verify(token)).rejects.toThrow();
  });

  it('supports a custom room naming scheme', async () => {
    const custom = createTokenIssuer({ apiKey: 'k', apiSecret: 'a-secret-that-is-long-enough-for-hs256', url: 'wss://x', roomName: (id) => `tenant1:${id}` });
    expect((await custom.issue({ callId: 'abc', identity: 'u', media: 'audio' })).room).toBe('tenant1:abc');
  });

  it('refuses to be built without credentials', () => {
    expect(() => createTokenIssuer({ apiKey: '', apiSecret: 's', url: 'u' })).toThrow(/apiKey/);
    expect(() => createTokenIssuer({ apiKey: 'k', apiSecret: 's', url: '' })).toThrow(/url/);
  });
});

describe('HTTP handler', () => {
  let handle: (r: Request) => Promise<Response>;
  const authenticate = (req: Request): Actor | null => {
    const h = req.headers.get('authorization');
    if (h === 'Bearer alice') return alicePhone;
    if (h === 'Bearer bob') return bobPhone;
    if (h === 'Bearer carol') return carolPhone;
    return null;
  };
  const post = (path: string, as?: string, body?: unknown, method = 'POST') =>
    handle(
      new Request(`https://api.test${path}`, {
        method,
        headers: { ...(as ? { authorization: `Bearer ${as}` } : {}), 'content-type': 'application/json' },
        body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
      }),
    );

  beforeEach(() => {
    handle = createCallsHandler({
      service,
      authenticate,
      displayName: (id) => id.toUpperCase(),
      tokens: createTokenIssuer({ apiKey: 'devkey', apiSecret: 'a-secret-that-is-long-enough-for-hs256', url: 'wss://lk.test' }),
    });
  });

  it('runs a whole call over HTTP', async () => {
    const inv = await post('/calls/invite', 'alice', { to: 'bob', media: 'audio' });
    expect(inv.status).toBe(200);
    const { callId } = await inv.json();
    expect(callId).toBe('call-0001');
    expect((await post(`/calls/${callId}/accept`, 'bob')).status).toBe(200);
    const tok = await post(`/calls/${callId}/token`, 'alice');
    expect(tok.status).toBe(200);
    const body = await tok.json();
    expect(body.url).toBe('wss://lk.test');
    expect(typeof body.token).toBe('string');
    expect(tok.headers.get('cache-control')).toBe('no-store');
    expect((await post(`/calls/${callId}/hangup`, 'alice')).status).toBe(200);
  });

  it('rejects unauthenticated requests with 401 before touching the service', async () => {
    expect((await post('/calls/invite', undefined, { to: 'bob', media: 'audio' })).status).toBe(401);
    expect((await post('/calls/invite', 'mallory', { to: 'bob', media: 'audio' })).status).toBe(401);
    expect(sent).toEqual([]);
  });

  it('maps service errors to status codes', async () => {
    await post('/calls/invite', 'alice', { to: 'bob', media: 'audio' });
    expect((await post('/calls/call-0001/accept', 'carol')).status).toBe(403);
    expect((await post('/calls/call-0001/token', 'carol')).status).toBe(403);
    expect((await post('/calls/nope1234/accept', 'bob')).status).toBe(404);
    expect((await post('/calls/invite', 'alice', { to: 'carol', media: 'audio' })).status).toBe(409);
    expect((await post('/calls/invite', 'carol', { to: 'carol', media: 'audio' })).status).toBe(400);
    await post('/calls/call-0001/cancel', 'alice');
    expect((await post('/calls/call-0001/token', 'alice')).status).toBe(410);
  });

  it('rejects malformed and oversized bodies with 400', async () => {
    expect((await post('/calls/invite', 'alice', '{not json')).status).toBe(400);
    expect((await post('/calls/invite', 'alice', '[1,2]')).status).toBe(400);
    expect((await post('/calls/invite', 'alice', JSON.stringify({ to: 'x'.repeat(20_000), media: 'audio' }))).status).toBe(400);
  });

  it('only allows POST, and 404s unknown routes', async () => {
    const g = await post('/calls/invite', 'alice', undefined, 'GET');
    expect(g.status).toBe(405);
    expect(g.headers.get('allow')).toBe('POST');
    expect((await post('/other', 'alice', {})).status).toBe(404);
    expect((await post('/calls/call-0001/explode', 'alice')).status).toBe(404);
    expect((await post('/calls/a/b/c', 'alice')).status).toBe(404);
  });

  it('works under a custom base path and with a trailing slash', async () => {
    const h = createCallsHandler({
      service,
      authenticate,
      basePath: '/api/v1/calls/',
      tokens: createTokenIssuer({ apiKey: 'k', apiSecret: 'a-secret-that-is-long-enough-for-hs256', url: 'wss://x' }),
    });
    const r = await h(new Request('https://api.test/api/v1/calls/invite/', {
      method: 'POST',
      headers: { authorization: 'Bearer alice' },
      body: JSON.stringify({ to: 'bob', media: 'video' }),
    }));
    expect(r.status).toBe(200);
  });

  it('hides internal errors and reports them', async () => {
    const onError = vi.fn();
    const h = createCallsHandler({
      service,
      authenticate: () => {
        throw new Error('db exploded: password=hunter2');
      },
      onError,
      tokens: createTokenIssuer({ apiKey: 'k', apiSecret: 's', url: 'wss://x' }),
    });
    const r = await h(new Request('https://api.test/calls/invite', { method: 'POST', body: '{}' }));
    expect(r.status).toBe(500);
    expect(JSON.stringify(await r.json())).not.toMatch(/hunter2/);
    expect(onError).toHaveBeenCalled();
  });
});

describe('CallServiceError', () => {
  it('carries its code', () => {
    const e = new CallServiceError('gone', 'x');
    expect(e).toBeInstanceOf(Error);
    expect(e.code).toBe('gone');
  });
});
