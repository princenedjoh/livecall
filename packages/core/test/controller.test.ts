import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CallController,
  CallError,
  type CallControllerOptions,
  type CallParty,
  type MissedCall,
} from '../src';
import {
  createMemorySignalingHub,
  FakeTransport,
  type MemoryEndpoint,
} from '../src/testing';

const flush = () => vi.advanceTimersByTimeAsync(0);

const party = (id: string): CallParty => ({ id, name: id.toUpperCase() });

type Device = {
  c: CallController;
  ep: MemoryEndpoint;
  transports: FakeTransport[];
  /** Most recently created transport. */
  t: FakeTransport;
  errors: CallError[];
  missed: MissedCall[];
  status: () => string;
};

let hub: ReturnType<typeof createMemorySignalingHub>;
let devices: Device[];

function device(userId: string, opts: Partial<CallControllerOptions> = {}): Device {
  const ep = hub.connect(party(userId));
  const transports: FakeTransport[] = [];
  const errors: CallError[] = [];
  const missed: MissedCall[] = [];
  const c = new CallController({
    signaling: ep,
    createTransport: () => {
      const t = new FakeTransport();
      transports.push(t);
      return t;
    },
    autoResetAfterMs: null,
    onError: (e) => errors.push(e),
    onMissedCall: (m) => missed.push(m),
    ...opts,
  });
  const d: Device = {
    c,
    ep,
    transports,
    get t() {
      return transports[transports.length - 1]!;
    },
    errors,
    missed,
    status: () => c.getState().status,
  };
  devices.push(d);
  return d;
}

/** a rings b, b picks up, both reach 'active'. */
async function activeCall(a: Device, b: Device, media: 'audio' | 'video' = 'video') {
  await a.c.startCall({ peer: b.ep.user, media });
  await flush();
  await b.c.accept();
  await flush();
  b.t.resolveConnect(true);
  a.t.resolveConnect(true);
  await flush();
}

beforeEach(() => {
  vi.useFakeTimers();
  hub = createMemorySignalingHub();
  devices = [];
});

afterEach(() => {
  devices.forEach((d) => d.c.dispose());
  vi.useRealTimers();
});

describe('a normal call', () => {
  it('rings, connects, and both sides become active', async () => {
    const a = device('a');
    const b = device('b');
    await a.c.startCall({ peer: b.ep.user, media: 'video' });
    expect(a.status()).toBe('outgoing');
    await flush();
    expect(b.c.getState()).toMatchObject({ status: 'incoming', peer: a.ep.user, media: 'video' });

    await b.c.accept();
    expect(b.status()).toBe('connecting');
    await flush();
    expect(a.status()).toBe('connecting');
    expect(a.t.connectInfo).toMatchObject({ direction: 'outgoing', media: 'video' });
    expect(b.t.connectInfo).toMatchObject({ direction: 'incoming', peer: a.ep.user });

    b.t.resolveConnect();
    a.t.resolveConnect();
    await flush();
    expect(a.status()).toBe('active');
    expect(b.status()).toBe('active');
    expect(a.c.getState().connectedAt).not.toBeNull();
  });

  it('caller hanging up ends the callee with remote-hangup and frees both transports', async () => {
    const a = device('a');
    const b = device('b');
    await activeCall(a, b);
    await a.c.hangup();
    await flush();
    expect(a.c.getState()).toMatchObject({ status: 'ended', endReason: 'local-hangup' });
    expect(b.c.getState()).toMatchObject({ status: 'ended', endReason: 'remote-hangup' });
    expect(a.t.disconnectCalls).toBe(1);
    expect(b.t.disconnectCalls).toBe(1);
  });

  it('callee hanging up ends the caller', async () => {
    const a = device('a');
    const b = device('b');
    await activeCall(a, b);
    await b.c.hangup();
    await flush();
    expect(a.c.getState().endReason).toBe('remote-hangup');
  });

  it('notifies subscribers on change but not on ignored events', async () => {
    const a = device('a');
    const b = device('b');
    const listener = vi.fn();
    a.c.subscribe(listener);
    const before = a.c.getState();
    await a.c.hangup(); // idle: nothing to do
    expect(a.c.getState()).toBe(before);
    expect(listener).not.toHaveBeenCalled();
    await a.c.startCall({ peer: b.ep.user, media: 'audio' });
    expect(listener).toHaveBeenCalledTimes(1);
  });
});

describe('ringing outcomes', () => {
  it('caller cancels: callee records a missed call', async () => {
    const a = device('a');
    const b = device('b');
    await a.c.startCall({ peer: b.ep.user, media: 'audio' });
    await flush();
    await a.c.hangup();
    await flush();
    expect(a.c.getState().endReason).toBe('cancelled');
    expect(b.c.getState().endReason).toBe('missed');
    expect(b.missed).toEqual([expect.objectContaining({ reason: 'cancelled', peer: a.ep.user })]);
  });

  it('callee declines: caller sees declined', async () => {
    const a = device('a');
    const b = device('b');
    await a.c.startCall({ peer: b.ep.user, media: 'audio' });
    await flush();
    await b.c.decline();
    await flush();
    expect(b.c.getState().endReason).toBe('declined');
    expect(a.c.getState().endReason).toBe('declined');
    expect(b.missed).toEqual([]);
  });

  it('nobody answers: both sides time out, callee gets an unanswered missed call', async () => {
    const a = device('a', { ringTimeoutMs: 10_000 });
    const b = device('b', { ringTimeoutMs: 9_000 });
    await a.c.startCall({ peer: b.ep.user, media: 'video' });
    await flush();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(a.c.getState().endReason).toBe('timeout');
    expect(b.c.getState().endReason).toBe('missed');
    expect(b.missed).toEqual([expect.objectContaining({ reason: 'unanswered' })]);
  });

  it('caller times out first and tells the callee to stop ringing', async () => {
    const a = device('a', { ringTimeoutMs: 5_000 });
    const b = device('b', { ringTimeoutMs: 60_000 });
    await a.c.startCall({ peer: b.ep.user, media: 'audio' });
    await flush();
    await vi.advanceTimersByTimeAsync(5_000);
    await flush();
    expect(a.c.getState().endReason).toBe('timeout');
    expect(b.c.getState().endReason).toBe('missed');
  });

  it('callee already in a call replies busy and is not disturbed', async () => {
    const a = device('a');
    const b = device('b');
    const c = device('c');
    await activeCall(a, b);
    await c.c.startCall({ peer: b.ep.user, media: 'audio' });
    await flush();
    expect(c.c.getState().endReason).toBe('busy');
    expect(b.status()).toBe('active');
    expect(b.c.getState().peer).toEqual(a.ep.user);
    expect(b.missed).toEqual([expect.objectContaining({ reason: 'busy', peer: c.ep.user })]);
  });

  it('callee already ringing from someone else also replies busy', async () => {
    const a = device('a');
    const b = device('b');
    const c = device('c');
    await a.c.startCall({ peer: b.ep.user, media: 'audio' });
    await flush();
    await c.c.startCall({ peer: b.ep.user, media: 'audio' });
    await flush();
    expect(c.c.getState().endReason).toBe('busy');
    expect(b.c.getState().peer).toEqual(a.ep.user);
  });
});

describe('signal delivery problems', () => {
  it('ignores a duplicate invite (push + socket)', async () => {
    const a = device('a');
    const b = device('b');
    await a.c.startCall({ peer: b.ep.user, media: 'audio' });
    await flush();
    const first = b.c.getState();
    const callId = first.callId!;
    // Simulate the same invite being delivered again.
    (b.ep as any)._deliver({ type: 'invite', callId, from: a.ep.user, media: 'audio' });
    await flush();
    expect(b.c.getState()).toBe(first);
    expect(b.errors).toEqual([]);
  });

  it('cancel that overtakes its invite means the call never rings', async () => {
    const a = device('a');
    const b = device('b');
    const callId = 'c-ooo';
    (b.ep as any)._deliver({ type: 'cancelled', callId });
    await flush();
    (b.ep as any)._deliver({ type: 'invite', callId, from: a.ep.user, media: 'audio' });
    await flush();
    expect(b.status()).toBe('idle');
  });

  it('an invite that arrives after the call finished is not re-rung', async () => {
    const a = device('a');
    const b = device('b');
    await a.c.startCall({ peer: b.ep.user, media: 'audio' });
    await flush();
    const callId = b.c.getState().callId!;
    await b.c.decline();
    b.c.reset();
    (b.ep as any)._deliver({ type: 'invite', callId, from: a.ep.user, media: 'audio' });
    await flush();
    expect(b.status()).toBe('idle');
  });

  it('an expired invite (late push) does not ring but is reported as missed', async () => {
    const b = device('b');
    (b.ep as any)._deliver({
      type: 'invite',
      callId: 'old',
      from: party('a'),
      media: 'video',
      expiresAt: Date.now() - 1,
    });
    await flush();
    expect(b.status()).toBe('idle');
    expect(b.missed).toEqual([expect.objectContaining({ callId: 'old', reason: 'expired' })]);
  });

  it('signals for an unknown callId are ignored', async () => {
    const a = device('a');
    const b = device('b');
    await activeCall(a, b);
    for (const type of ['hangup', 'declined', 'accepted', 'busy', 'answered-elsewhere'] as const) {
      (a.ep as any)._deliver({ type, callId: 'someone-else' });
    }
    await flush();
    expect(a.status()).toBe('active');
  });

  it('offline callee gets the queued invite on reconnect and can still answer', async () => {
    const a = device('a');
    const b = device('b');
    b.ep.hold();
    await a.c.startCall({ peer: b.ep.user, media: 'audio' });
    await flush();
    expect(b.status()).toBe('idle');
    b.ep.release();
    await flush();
    expect(b.status()).toBe('incoming');
  });

  it('a hangup that beats the acceptance ends the ringing caller as declined', async () => {
    const a = device('a');
    const b = device('b');
    await a.c.startCall({ peer: b.ep.user, media: 'audio' });
    await flush();
    (a.ep as any)._deliver({ type: 'hangup', callId: a.c.getState().callId });
    await flush();
    expect(a.c.getState().endReason).toBe('declined');
  });

  it('a cancel that lands while the callee is already connecting ends the call', async () => {
    const a = device('a');
    const b = device('b');
    await a.c.startCall({ peer: b.ep.user, media: 'audio' });
    await flush();
    await b.c.accept();
    (b.ep as any)._deliver({ type: 'cancelled', callId: b.c.getState().callId });
    await flush();
    expect(b.c.getState().endReason).toBe('remote-hangup');
    expect(b.t.disconnectCalls).toBeGreaterThan(0);
  });
});

describe('multiple devices', () => {
  it('answering on one device stops the other ringing', async () => {
    const a = device('a');
    const phone = device('b');
    const laptop = device('b');
    await a.c.startCall({ peer: phone.ep.user, media: 'video' });
    await flush();
    expect(phone.status()).toBe('incoming');
    expect(laptop.status()).toBe('incoming');
    await phone.c.accept();
    await flush();
    expect(laptop.c.getState().endReason).toBe('answered-elsewhere');
    expect(laptop.missed).toEqual([]);
    expect(phone.status()).toBe('connecting');
    expect(a.status()).toBe('connecting');
  });

  it('declining on one device ends the caller and the other device', async () => {
    const a = device('a');
    const phone = device('b');
    const laptop = device('b');
    await a.c.startCall({ peer: phone.ep.user, media: 'audio' });
    await flush();
    await phone.c.decline();
    await flush();
    expect(a.c.getState().endReason).toBe('declined');
    expect(laptop.c.getState().endReason).toBe('answered-elsewhere');
  });

  it('caller cancelling stops every device', async () => {
    const a = device('a');
    const phone = device('b');
    const laptop = device('b');
    await a.c.startCall({ peer: phone.ep.user, media: 'audio' });
    await flush();
    await a.c.hangup();
    await flush();
    expect(phone.c.getState().endReason).toBe('missed');
    expect(laptop.c.getState().endReason).toBe('missed');
  });
});

describe('failures while placing and answering', () => {
  it('startCall rejects and ends the call if the invite cannot be sent', async () => {
    const a = device('a');
    const b = device('b');
    a.ep.failNext('invite', new Error('offline'));
    await expect(a.c.startCall({ peer: b.ep.user, media: 'audio' })).rejects.toMatchObject({
      code: 'signaling-failed',
    });
    expect(a.c.getState()).toMatchObject({ status: 'ended', endReason: 'connection-failed' });
    expect(b.status()).toBe('idle');
  });

  it('startCall while already in a call throws busy and leaves the call alone', async () => {
    const a = device('a');
    const b = device('b');
    await activeCall(a, b);
    await expect(a.c.startCall({ peer: party('z'), media: 'audio' })).rejects.toMatchObject({
      code: 'busy',
    });
    expect(a.status()).toBe('active');
  });

  it('accept fails to signal: call fails, transport released, peer told', async () => {
    const a = device('a');
    const b = device('b');
    await a.c.startCall({ peer: b.ep.user, media: 'audio' });
    await flush();
    b.ep.failNext('accept');
    await expect(b.c.accept()).rejects.toBeInstanceOf(CallError);
    expect(b.c.getState().endReason).toBe('connection-failed');
    expect(b.t.disconnectCalls).toBeGreaterThan(0);
  });

  it('accept() outside of an incoming call throws invalid-state', async () => {
    const a = device('a');
    await expect(a.c.accept()).rejects.toMatchObject({ code: 'invalid-state' });
  });

  it('transport fails to connect: call ends, error reported, peer informed', async () => {
    const a = device('a');
    const b = device('b');
    await activeCall(a, b);
    await a.c.hangup();
    await flush();
    a.c.reset();
    b.c.reset();

    await a.c.startCall({ peer: b.ep.user, media: 'audio' });
    await flush();
    await b.c.accept();
    await flush();
    b.t.rejectConnect(new Error('token 401'));
    await flush();
    expect(b.c.getState()).toMatchObject({ status: 'ended', endReason: 'connection-failed' });
    expect(b.c.getState().error).toContain('token 401');
    expect(b.errors.some((e) => e.code === 'transport-failed')).toBe(true);
    expect(a.c.getState().status).not.toBe('active');
  });

  it('keeps a specific error code (e.g. permission-denied) so the UI can react to it', async () => {
    const a = device('a');
    const b = device('b');
    await a.c.startCall({ peer: b.ep.user, media: 'audio' });
    await flush();
    await b.c.accept();
    await flush();
    b.t.rejectConnect(new CallError('permission-denied', 'Microphone blocked'));
    await flush();
    expect(b.c.getState()).toMatchObject({
      endReason: 'connection-failed',
      errorCode: 'permission-denied',
      error: 'Microphone blocked',
    });
  });

  it('a generic transport failure is coded transport-failed; a lost invite is signaling-failed', async () => {
    const a = device('a');
    const b = device('b');
    a.ep.failNext('invite');
    await a.c.startCall({ peer: b.ep.user, media: 'audio' }).catch(() => undefined);
    expect(a.c.getState().errorCode).toBe('signaling-failed');
  });

  it('createTransport throwing fails the call instead of crashing', async () => {
    const a = device('a');
    const b = device('b', {
      createTransport: () => {
        throw new Error('no webrtc');
      },
    });
    await a.c.startCall({ peer: b.ep.user, media: 'audio' });
    await flush();
    await b.c.accept();
    await flush();
    expect(b.c.getState().endReason).toBe('connection-failed');
    expect(b.errors[0]?.code).toBe('transport-failed');
  });
});

describe('hanging up in awkward moments', () => {
  it('hangup while connecting: a late connect result still cleans up the transport', async () => {
    const a = device('a');
    const b = device('b');
    await a.c.startCall({ peer: b.ep.user, media: 'audio' });
    await flush();
    await b.c.accept();
    await b.c.hangup();
    const t = b.t;
    expect(b.c.getState().endReason).toBe('local-hangup');
    t.resolveConnect(true); // connect finishes after we already left
    await flush();
    expect(b.status()).toBe('ended');
    expect(t.disconnectCalls).toBeGreaterThanOrEqual(2);
  });

  it('hangup signaling failure still ends the local call and reports the error', async () => {
    const a = device('a');
    const b = device('b');
    await activeCall(a, b);
    a.ep.failNext('hangup');
    await a.c.hangup();
    expect(a.status()).toBe('ended');
    expect(a.errors[0]?.code).toBe('signaling-failed');
  });

  it('hangup is a no-op when there is no call and when already ended', async () => {
    const a = device('a');
    const b = device('b');
    await a.c.hangup();
    await activeCall(a, b);
    await a.c.hangup();
    const ended = a.c.getState();
    await a.c.hangup();
    expect(a.c.getState()).toBe(ended);
  });

  it('double accept only connects once', async () => {
    const a = device('a');
    const b = device('b');
    await a.c.startCall({ peer: b.ep.user, media: 'audio' });
    await flush();
    await b.c.accept();
    await expect(b.c.accept()).rejects.toMatchObject({ code: 'invalid-state' });
    expect(b.transports).toHaveLength(1);
  });
});

describe('connection trouble during a call', () => {
  it('reconnecting then recovering returns to active', async () => {
    const a = device('a');
    const b = device('b');
    await activeCall(a, b);
    a.t.emit({ type: 'reconnecting' });
    expect(a.status()).toBe('reconnecting');
    a.t.emit({ type: 'reconnected' });
    expect(a.status()).toBe('active');
  });

  it('gives up if reconnecting takes too long, and tells the peer', async () => {
    const a = device('a', { reconnectTimeoutMs: 8_000 });
    const b = device('b');
    await activeCall(a, b);
    a.t.emit({ type: 'reconnecting' });
    await vi.advanceTimersByTimeAsync(8_000);
    await flush();
    expect(a.c.getState()).toMatchObject({ status: 'ended', endReason: 'connection-failed' });
    expect(b.c.getState().endReason).toBe('remote-hangup');
    expect(a.t.disconnectCalls).toBe(1);
  });

  it('recovering in time cancels the reconnect timeout', async () => {
    const a = device('a', { reconnectTimeoutMs: 8_000 });
    const b = device('b');
    await activeCall(a, b);
    a.t.emit({ type: 'reconnecting' });
    await vi.advanceTimersByTimeAsync(5_000);
    a.t.emit({ type: 'reconnected' });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(a.status()).toBe('active');
  });

  it('unexpected room disconnect drops the call and tells the peer', async () => {
    const a = device('a');
    const b = device('b');
    await activeCall(a, b);
    a.t.emit({ type: 'disconnected' });
    await flush();
    expect(a.c.getState().endReason).toBe('connection-failed');
    expect(b.c.getState().endReason).toBe('remote-hangup');
  });

  it('peer leaving the room ends the call even if the hangup signal was lost', async () => {
    const a = device('a');
    const b = device('b');
    await activeCall(a, b);
    a.t.emit({ type: 'peer-left' });
    expect(a.c.getState().endReason).toBe('remote-hangup');
  });

  it('gives up when connecting never completes', async () => {
    const a = device('a');
    const b = device('b', { connectTimeoutMs: 6_000 });
    await a.c.startCall({ peer: b.ep.user, media: 'audio' });
    await flush();
    await b.c.accept();
    await vi.advanceTimersByTimeAsync(6_000);
    expect(b.c.getState()).toMatchObject({ status: 'ended', endReason: 'connection-failed' });
    expect(b.t.disconnectCalls).toBeGreaterThan(0);
  });

  it('peer accepted but never shows up: call is dropped after the join timeout', async () => {
    const a = device('a', { peerJoinTimeoutMs: 7_000 });
    const b = device('b');
    await a.c.startCall({ peer: b.ep.user, media: 'audio' });
    await flush();
    await b.c.accept();
    await flush();
    a.t.resolveConnect(false); // we are in the room alone
    await flush();
    expect(a.status()).toBe('active');
    await vi.advanceTimersByTimeAsync(7_000);
    expect(a.c.getState().endReason).toBe('connection-failed');
    expect(a.c.getState().error).toMatch(/did not join/);
  });

  it('peer joining in time cancels the join timeout', async () => {
    const a = device('a', { peerJoinTimeoutMs: 7_000 });
    const b = device('b');
    await a.c.startCall({ peer: b.ep.user, media: 'audio' });
    await flush();
    await b.c.accept();
    await flush();
    a.t.resolveConnect(false);
    b.t.resolveConnect(true);
    await flush();
    a.t.emit({ type: 'peer-joined' });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(a.status()).toBe('active');
  });

  it('peer-left before the peer ever joined is ignored (they may still be connecting)', async () => {
    const a = device('a');
    const b = device('b');
    await a.c.startCall({ peer: b.ep.user, media: 'audio' });
    await flush();
    await b.c.accept();
    await flush();
    a.t.resolveConnect(false);
    await flush();
    a.t.emit({ type: 'peer-left' });
    expect(a.status()).toBe('active');
  });
});

describe('back to back calls and the ended screen', () => {
  it('auto-resets to idle after the configured delay', async () => {
    const a = device('a', { autoResetAfterMs: 2_000 });
    const b = device('b');
    await activeCall(a, b);
    await a.c.hangup();
    expect(a.status()).toBe('ended');
    await vi.advanceTimersByTimeAsync(1_999);
    expect(a.status()).toBe('ended');
    await vi.advanceTimersByTimeAsync(1);
    expect(a.status()).toBe('idle');
  });

  it('autoResetAfterMs: null keeps the ended state until reset()', async () => {
    const a = device('a');
    const b = device('b');
    await activeCall(a, b);
    await a.c.hangup();
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(a.status()).toBe('ended');
    a.c.reset();
    expect(a.status()).toBe('idle');
  });

  it('starting a call while the ended screen is showing just works', async () => {
    const a = device('a');
    const b = device('b');
    await activeCall(a, b);
    await a.c.hangup();
    await flush();
    await a.c.startCall({ peer: b.ep.user, media: 'audio' });
    expect(a.status()).toBe('outgoing');
  });

  it('an incoming call replaces the ended screen', async () => {
    const a = device('a');
    const b = device('b');
    const c = device('c');
    await activeCall(a, b);
    await a.c.hangup();
    await flush();
    expect(b.status()).toBe('ended');
    await c.c.startCall({ peer: b.ep.user, media: 'audio' });
    await flush();
    expect(b.c.getState()).toMatchObject({ status: 'incoming', peer: c.ep.user });
    expect(b.missed).toEqual([]);
  });

  it('a second call gets its own transport and the first one cannot affect it', async () => {
    const a = device('a');
    const b = device('b');
    await activeCall(a, b);
    const firstA = a.t;
    await a.c.hangup();
    await flush();
    a.c.reset();
    b.c.reset();

    await activeCall(a, b);
    expect(a.transports).toHaveLength(2);
    expect(a.t).not.toBe(firstA);
    firstA.emit({ type: 'disconnected' }); // stale event from the old room
    firstA.emit({ type: 'peer-left' });
    expect(a.status()).toBe('active');
  });
});

describe('lifecycle', () => {
  it('dispose hangs up an active call for the peer and stops listening', async () => {
    const a = device('a');
    const b = device('b');
    await activeCall(a, b);
    a.c.dispose();
    await flush();
    expect(b.c.getState().endReason).toBe('remote-hangup');
    expect(a.t.disconnectCalls).toBe(1);
    await expect(a.c.startCall({ peer: b.ep.user, media: 'audio' })).rejects.toMatchObject({
      code: 'disposed',
    });
  });

  it('dispose while ringing out cancels the call for the callee', async () => {
    const a = device('a');
    const b = device('b');
    await a.c.startCall({ peer: b.ep.user, media: 'audio' });
    await flush();
    a.c.dispose();
    await flush();
    expect(b.c.getState().endReason).toBe('missed');
  });

  it('dispose is idempotent and silences listeners and timers', async () => {
    const a = device('a');
    const b = device('b');
    const listener = vi.fn();
    a.c.subscribe(listener);
    await a.c.startCall({ peer: b.ep.user, media: 'audio' });
    listener.mockClear();
    a.c.dispose();
    a.c.dispose();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(listener).not.toHaveBeenCalled();
  });

  it('a signal arriving after dispose is ignored', async () => {
    const a = device('a');
    const b = device('b');
    b.c.dispose();
    await a.c.startCall({ peer: b.ep.user, media: 'audio' });
    await flush();
    expect(b.status()).toBe('idle');
  });
});
