import { callIdToUuid, type SignalMessage } from '@princenedjoh/livecall-core';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CallService,
  InvalidPushTokenError,
  MemoryCallStore,
  MemoryDeviceRegistry,
  createCallsHandler,
  createPushNotifier,
  createTokenIssuer,
  toDataMessage,
  type IncomingCallPushPayload,
  type Notifier,
  type PushPayload,
  type PushSender,
} from '../src';

let voip: Array<[string, IncomingCallPushPayload]>;
let data: Array<[string, PushPayload]>;
let devices: MemoryDeviceRegistry;
let realtime: Array<[string, SignalMessage]>;
let sender: PushSender;
let onError: ReturnType<typeof vi.fn>;
let notifier: Notifier;

const invite: SignalMessage = { type: 'invite', callId: 'call-0001', from: { id: 'alice', name: 'Alice' }, media: 'video', expiresAt: 99 };

beforeEach(async () => {
  voip = [];
  data = [];
  realtime = [];
  onError = vi.fn();
  devices = new MemoryDeviceRegistry();
  sender = {
    sendVoip: async (t, p) => void voip.push([t, p]),
    sendData: async (t, p) => void data.push([t, p]),
  };
  notifier = createPushNotifier({
    devices,
    sender,
    onError,
    realtime: { notify: async (u, m) => void realtime.push([u, m]) },
  });
  await devices.register({ userId: 'bob', deviceId: 'iphone', platform: 'ios', voipToken: 'voip-1' });
  await devices.register({ userId: 'bob', deviceId: 'pixel', platform: 'android', fcmToken: 'fcm-1' });
  await devices.register({ userId: 'bob', deviceId: 'browser', platform: 'web' });
});

describe('push notifier', () => {
  it('rings iOS with a VoIP push and Android with a data push, carrying the shared call uuid', async () => {
    await notifier.notify('bob', invite);
    const expected = {
      type: 'incoming-call',
      callId: 'call-0001',
      uuid: callIdToUuid('call-0001'),
      from: { id: 'alice', name: 'Alice' },
      handle: 'alice',
      callerName: 'Alice',
      media: 'video',
      hasVideo: true,
      expiresAt: 99,
    };
    expect(voip).toEqual([['voip-1', expected]]);
    expect(data).toEqual([['fcm-1', expected]]);
    expect(realtime).toEqual([['bob', invite]]); // web and connected devices still use the realtime channel
  });

  it('falls back to the caller id when there is no name', async () => {
    await notifier.notify('bob', { ...invite, from: { id: 'zed' } });
    expect(voip[0]![1].callerName).toBe('zed');
  });

  it('NEVER sends iOS a VoIP push for anything other than a new call', async () => {
    for (const type of ['cancelled', 'hangup', 'answered-elsewhere', 'accepted', 'declined', 'busy'] as const) {
      await notifier.notify('bob', { type, callId: 'call-0001' });
    }
    expect(voip).toEqual([]);
  });

  it('tells Android to dismiss its ringing notification when the call ends before it is answered', async () => {
    await notifier.notify('bob', { type: 'cancelled', callId: 'call-0001' });
    await notifier.notify('bob', { type: 'answered-elsewhere', callId: 'call-0001' });
    await notifier.notify('bob', { type: 'hangup', callId: 'call-0001' });
    expect(data.map(([, p]) => (p as any).reason)).toEqual(['cancelled', 'answered-elsewhere', 'hangup']);
    expect(data.every(([t]) => t === 'fcm-1')).toBe(true);
  });

  it('does not push for messages meant for the caller', async () => {
    await notifier.notify('bob', { type: 'accepted', callId: 'c' });
    await notifier.notify('bob', { type: 'busy', callId: 'c' });
    expect(voip).toEqual([]);
    expect(data).toEqual([]);
  });

  it('respects device targeting', async () => {
    await notifier.notify('bob', { type: 'answered-elsewhere', callId: 'c' }, { excludeDeviceId: 'pixel' });
    expect(data).toEqual([]);
    await notifier.notify('bob', invite, { onlyDeviceId: 'iphone' });
    expect(voip).toHaveLength(1);
    expect(data).toEqual([]);
  });

  it('skips devices without a token for their platform', async () => {
    await devices.register({ userId: 'carol', deviceId: 'a', platform: 'ios' });
    await devices.register({ userId: 'carol', deviceId: 'b', platform: 'android' });
    await notifier.notify('carol', invite);
    expect(voip).toEqual([]);
    expect(data).toEqual([]);
  });

  it('a dead token unregisters that device and does not stop the others', async () => {
    sender.sendVoip = async () => {
      throw new InvalidPushTokenError('BadDeviceToken');
    };
    await notifier.notify('bob', invite);
    expect(data).toHaveLength(1); // Android still rang
    expect((await devices.listForUser('bob')).map((d) => d.deviceId).sort()).toEqual(['browser', 'pixel']);
    expect(onError).toHaveBeenCalled();
  });

  it('a transient push failure keeps the device and is reported', async () => {
    sender.sendVoip = async () => {
      throw new Error('APNs 503');
    };
    await notifier.notify('bob', invite);
    expect((await devices.listForUser('bob')).map((d) => d.deviceId)).toContain('iphone');
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: 'APNs 503' }), expect.objectContaining({ deviceId: 'iphone' }));
  });

  it('a failing realtime channel still pushes, then surfaces the error to the service', async () => {
    const n = createPushNotifier({
      devices,
      sender,
      realtime: { notify: async () => Promise.reject(new Error('ws down')) },
    });
    await expect(n.notify('bob', invite)).rejects.toThrow('ws down');
    expect(voip).toHaveLength(1);
  });

  it('works without a realtime channel', async () => {
    const n = createPushNotifier({ devices, sender });
    await expect(n.notify('bob', invite)).resolves.toBeUndefined();
    expect(voip).toHaveLength(1);
  });

  it('users with no devices are fine', async () => {
    await expect(notifier.notify('nobody', invite)).resolves.toBeUndefined();
  });
});

describe('device registry', () => {
  it('registering again replaces the tokens for that device', async () => {
    await devices.register({ userId: 'bob', deviceId: 'iphone', platform: 'ios', voipToken: 'voip-2' });
    const iphone = (await devices.listForUser('bob')).find((d) => d.deviceId === 'iphone');
    expect(iphone?.voipToken).toBe('voip-2');
    expect(await devices.listForUser('bob')).toHaveLength(3);
  });

  it('unregistering an unknown device is harmless', async () => {
    await devices.unregister('ghost', 'none');
    await devices.unregister('bob', 'none');
    expect(await devices.listForUser('bob')).toHaveLength(3);
  });
});

describe('pending invites (replay when a woken app connects)', () => {
  let clock = 1000;
  let svc: CallService;
  beforeEach(() => {
    clock = 1000;
    svc = new CallService({
      store: new MemoryCallStore(),
      notifier: { notify: async () => undefined },
      now: () => clock,
      generateId: () => 'call-replay-1',
      ringTimeoutMs: 30_000,
      resolveParty: async (id) => ({ id, name: id.toUpperCase() }),
    });
  });

  it('returns calls that are still ringing for the user', async () => {
    await svc.invite({ userId: 'alice', deviceId: 'a' }, { to: 'bob', media: 'audio' });
    expect(await svc.pendingInvites('bob')).toEqual([
      { type: 'invite', callId: 'call-replay-1', from: { id: 'alice', name: 'ALICE' }, media: 'audio', expiresAt: 31_000 },
    ]);
  });

  it('returns nothing for the caller, once answered, cancelled or expired', async () => {
    await svc.invite({ userId: 'alice', deviceId: 'a' }, { to: 'bob', media: 'audio' });
    expect(await svc.pendingInvites('alice')).toEqual([]);
    clock += 31_000;
    expect(await svc.pendingInvites('bob')).toEqual([]);
  });

  it('a cancelled call is not replayed, so a woken app can dismiss the ghost call', async () => {
    await svc.invite({ userId: 'alice', deviceId: 'a' }, { to: 'bob', media: 'audio' });
    await svc.cancel({ userId: 'alice', deviceId: 'a' }, 'call-replay-1');
    expect(await svc.pendingInvites('bob')).toEqual([]);
  });

  it('an accepted call is not replayed', async () => {
    await svc.invite({ userId: 'alice', deviceId: 'a' }, { to: 'bob', media: 'audio' });
    await svc.accept({ userId: 'bob', deviceId: 'b' }, 'call-replay-1');
    expect(await svc.pendingInvites('bob')).toEqual([]);
  });
});

describe('device registration over HTTP', () => {
  let handle: (r: Request) => Promise<Response>;
  const post = (path: string, body: unknown, as: string | null = 'bob') =>
    handle(new Request(`https://api.test${path}`, {
      method: 'POST',
      headers: as ? { authorization: `Bearer ${as}` } : {},
      body: JSON.stringify(body),
    }));

  beforeEach(() => {
    devices = new MemoryDeviceRegistry();
    handle = createCallsHandler({
      service: new CallService({ store: new MemoryCallStore(), notifier: { notify: async () => undefined } }),
      tokens: createTokenIssuer({ apiKey: 'k', apiSecret: 'a-secret-that-is-long-enough-for-hs256', url: 'wss://x' }),
      devices,
      authenticate: (r) => {
        const a = r.headers.get('authorization');
        return a ? { userId: a.slice(7), deviceId: 'dev-1' } : null;
      },
    });
  });

  it('registers push tokens for the authenticated device only', async () => {
    const r = await post('/calls/devices/register', { platform: 'ios', voipToken: 'tok', userId: 'someone-else', deviceId: 'spoofed' });
    expect(r.status).toBe(200);
    expect(await devices.listForUser('bob')).toEqual([
      { userId: 'bob', deviceId: 'dev-1', platform: 'ios', voipToken: 'tok', fcmToken: undefined },
    ]);
    expect(await devices.listForUser('someone-else')).toEqual([]);
  });

  it('validates the platform and ignores junk tokens', async () => {
    expect((await post('/calls/devices/register', { platform: 'windows-phone' })).status).toBe(400);
    expect((await post('/calls/devices/register', { platform: 'android', fcmToken: 42 })).status).toBe(200);
    expect((await devices.listForUser('bob'))[0]!.fcmToken).toBeUndefined();
    expect((await post('/calls/devices/register', { platform: 'android', fcmToken: 'x'.repeat(5000) })).status).toBe(200);
    expect((await devices.listForUser('bob'))[0]!.fcmToken).toBeUndefined();
  });

  it('unregisters, and requires authentication', async () => {
    await post('/calls/devices/register', { platform: 'ios', voipToken: 'tok' });
    expect((await post('/calls/devices/unregister', {}, null)).status).toBe(401);
    expect(await devices.listForUser('bob')).toHaveLength(1);
    expect((await post('/calls/devices/unregister', {})).status).toBe(200);
    expect(await devices.listForUser('bob')).toEqual([]);
  });

  it('the routes do not exist when no registry is configured', async () => {
    const h = createCallsHandler({
      service: new CallService({ store: new MemoryCallStore(), notifier: { notify: async () => undefined } }),
      tokens: createTokenIssuer({ apiKey: 'k', apiSecret: 'a-secret-that-is-long-enough-for-hs256', url: 'wss://x' }),
      authenticate: () => ({ userId: 'bob', deviceId: 'd' }),
    });
    const r = await h(new Request('https://api.test/calls/devices/register', { method: 'POST', body: '{"platform":"ios"}' }));
    expect(r.status).toBe(404);
  });
});

describe('toDataMessage', () => {
  it('produces a flat string map that survives FCM and round-trips', async () => {
    let captured: any;
    const n = createPushNotifier({
      devices,
      sender: { sendVoip: async () => undefined, sendData: async (_t, p) => void (captured = toDataMessage(p)) },
    });
    await n.notify('bob', invite);
    expect(Object.values(captured).every((v) => typeof v === 'string')).toBe(true);
    const back = JSON.parse(captured.payload);
    expect(back).toMatchObject({ type: 'incoming-call', callId: 'call-0001', uuid: callIdToUuid('call-0001'), from: { id: 'alice' } });
  });
});
