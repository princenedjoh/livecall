import { describe, expect, it } from 'vitest';
import {
  callReducer,
  initialCallState,
  type CallEvent,
  type CallState,
} from '../src';

const peer = { id: 'u2', name: 'Ada' };

const run = (events: CallEvent[], from: CallState = initialCallState) =>
  events.reduce(callReducer, from);

const outgoing = () =>
  run([{ type: 'START_OUTGOING', callId: 'c1', peer, media: 'video' }]);
const incoming = () =>
  run([{ type: 'INCOMING', callId: 'c1', peer, media: 'audio' }]);
const active = () =>
  run([{ type: 'REMOTE_ACCEPTED', callId: 'c1' }, { type: 'ROOM_CONNECTED', at: 1000 }], outgoing());

describe('happy paths', () => {
  it('outgoing call: ringing -> connecting -> active', () => {
    expect(outgoing()).toMatchObject({
      status: 'outgoing',
      direction: 'outgoing',
      callId: 'c1',
      media: 'video',
      peer,
    });
    expect(active()).toMatchObject({ status: 'active', connectedAt: 1000 });
  });

  it('incoming call: ringing -> connecting -> active', () => {
    const s = run(
      [{ type: 'ACCEPT_LOCAL' }, { type: 'ROOM_CONNECTED', at: 5 }],
      incoming(),
    );
    expect(s).toMatchObject({ status: 'active', direction: 'incoming', connectedAt: 5 });
  });

  it('reconnecting round trip keeps connectedAt', () => {
    const s = run([{ type: 'ROOM_RECONNECTING' }], active());
    expect(s.status).toBe('reconnecting');
    const back = run([{ type: 'ROOM_RECONNECTED' }], s);
    expect(back).toMatchObject({ status: 'active', connectedAt: 1000 });
  });

  it('RESET returns an ended call to idle', () => {
    const ended = run([{ type: 'HANGUP_LOCAL' }], active());
    expect(run([{ type: 'RESET' }], ended)).toEqual(initialCallState);
  });
});

describe('ways a call ends', () => {
  const cases: Array<[string, CallState, CallEvent, string]> = [
    ['caller cancels', outgoing(), { type: 'CANCEL_LOCAL' }, 'cancelled'],
    ['callee declines', outgoing(), { type: 'REMOTE_DECLINED', callId: 'c1' }, 'declined'],
    ['callee busy', outgoing(), { type: 'REMOTE_BUSY', callId: 'c1' }, 'busy'],
    ['outgoing ring timeout', outgoing(), { type: 'RING_TIMEOUT' }, 'timeout'],
    ['we decline', incoming(), { type: 'DECLINE_LOCAL' }, 'declined'],
    ['caller cancels while ringing us', incoming(), { type: 'REMOTE_CANCELLED', callId: 'c1' }, 'missed'],
    ['incoming ring timeout', incoming(), { type: 'RING_TIMEOUT' }, 'missed'],
    ['answered on another device', incoming(), { type: 'ANSWERED_ELSEWHERE', callId: 'c1' }, 'answered-elsewhere'],
    ['we hang up', active(), { type: 'HANGUP_LOCAL' }, 'local-hangup'],
    ['peer hangs up', active(), { type: 'REMOTE_HANGUP', callId: 'c1' }, 'remote-hangup'],
    ['room drops unexpectedly', active(), { type: 'ROOM_DISCONNECTED' }, 'connection-failed'],
  ];

  it.each(cases)('%s', (_name, from, event, reason) => {
    const s = callReducer(from, event);
    expect(s.status).toBe('ended');
    expect(s.endReason).toBe(reason);
  });

  it('can hang up while still connecting', () => {
    const connecting = run([{ type: 'ACCEPT_LOCAL' }], incoming());
    expect(callReducer(connecting, { type: 'HANGUP_LOCAL' }).endReason).toBe('local-hangup');
  });

  it('FAILED records the error from any live state', () => {
    for (const s of [outgoing(), incoming(), active()]) {
      expect(callReducer(s, { type: 'FAILED', error: 'token 401' })).toMatchObject({
        status: 'ended',
        endReason: 'connection-failed',
        error: 'token 401',
        errorCode: null,
      });
    }
  });
});

describe('stale and illegal events are ignored', () => {
  it('ignores signaling for a different callId', () => {
    const s = active();
    expect(callReducer(s, { type: 'REMOTE_HANGUP', callId: 'old' })).toBe(s);
    const o = outgoing();
    expect(callReducer(o, { type: 'REMOTE_DECLINED', callId: 'old' })).toBe(o);
    expect(callReducer(o, { type: 'REMOTE_ACCEPTED', callId: 'old' })).toBe(o);
  });

  it('a second incoming call never replaces the current call', () => {
    const s = active();
    expect(callReducer(s, { type: 'INCOMING', callId: 'c2', peer, media: 'audio' })).toBe(s);
    const o = outgoing();
    expect(callReducer(o, { type: 'START_OUTGOING', callId: 'c2', peer, media: 'audio' })).toBe(o);
  });

  it('cannot accept an outgoing call or cancel an incoming one', () => {
    const o = outgoing();
    expect(callReducer(o, { type: 'ACCEPT_LOCAL' })).toBe(o);
    const i = incoming();
    expect(callReducer(i, { type: 'CANCEL_LOCAL' })).toBe(i);
  });

  it('late events after the call ended do not change anything', () => {
    const ended = run([{ type: 'HANGUP_LOCAL' }], active());
    for (const e of [
      { type: 'REMOTE_HANGUP', callId: 'c1' },
      { type: 'ROOM_DISCONNECTED' },
      { type: 'ROOM_RECONNECTED' },
      { type: 'FAILED', error: 'x' },
      { type: 'RING_TIMEOUT' },
    ] as CallEvent[]) {
      expect(callReducer(ended, e)).toBe(ended);
    }
  });

  it('idle state ignores everything except starting a call', () => {
    for (const e of [
      { type: 'ACCEPT_LOCAL' },
      { type: 'HANGUP_LOCAL' },
      { type: 'ROOM_CONNECTED', at: 1 },
      { type: 'RESET' },
    ] as CallEvent[]) {
      expect(callReducer(initialCallState, e)).toBe(initialCallState);
    }
  });

  it('does not mutate the previous state', () => {
    const s = outgoing();
    const snapshot = structuredClone(s);
    callReducer(s, { type: 'CANCEL_LOCAL' });
    expect(s).toEqual(snapshot);
  });
});
