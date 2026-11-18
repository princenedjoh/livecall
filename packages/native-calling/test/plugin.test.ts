import {
  CallController,
  CallError,
  callIdToUuid,
  type CallParty,
} from '@princenedjoh/livecall-core';
import { createMemorySignalingHub, FakeTransport } from '@princenedjoh/livecall-core/testing';
import { createCallActions, type CallPlatform } from '@princenedjoh/livecall-react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
// Import the logic modules directly: the package index also pulls in the real react-native bindings.
import {
  END_REASON,
  type CallKeepEventName,
  type CallKeepEventPayloads,
  type CallKeepLike,
  type InitialEvent,
} from '../src/callkeep';
import { createNativeCalling, parseIncomingCallPush, type NativeCallingOptions } from '../src/plugin';

const flush = () => vi.advanceTimersByTimeAsync(0);

class FakeCallKeep implements CallKeepLike {
  calls: Array<[string, ...unknown[]]> = [];
  listeners = new Map<string, (p: any) => void>();
  removed: string[] = [];
  initialEvents: InitialEvent[] = [];
  cleared = false;
  private rec = (name: string) => (...args: unknown[]) => void this.calls.push([name, ...args]);
  displayIncomingCall = this.rec('displayIncomingCall');
  startCall = this.rec('startCall');
  reportConnectingOutgoingCallWithUUID = this.rec('reportConnecting');
  reportConnectedOutgoingCallWithUUID = this.rec('reportConnected');
  reportEndCallWithUUID = this.rec('reportEnd');
  endCall = this.rec('endCall');
  setCurrentCallActive = this.rec('setCurrentCallActive');
  setMutedCall = this.rec('setMutedCall');
  async getInitialEvents() {
    return this.initialEvents;
  }
  clearInitialEvents() {
    this.cleared = true;
  }
  addEventListener<E extends CallKeepEventName>(type: E, handler: (p: CallKeepEventPayloads[E]) => void) {
    this.listeners.set(type, handler);
    return { remove: () => void this.removed.push(type) };
  }
  emit<E extends CallKeepEventName>(type: E, payload?: CallKeepEventPayloads[E]) {
    this.listeners.get(type)?.(payload);
  }
  names() {
    return this.calls.map((c) => c[0]);
  }
  find(name: string) {
    return this.calls.filter((c) => c[0] === name);
  }
}

const alice: CallParty = { id: 'alice', name: 'Alice' };
let hub: ReturnType<typeof createMemorySignalingHub>;
let all: Array<{ dispose(): void }>;

function fakeMedia(initialMic = true) {
  let mic = initialMic;
  const listeners = new Set<() => void>();
  const setMicrophoneEnabled = vi.fn(async (on: boolean) => {
    mic = on;
    listeners.forEach((l) => l());
  });
  return {
    store: {
      subscribe: (l: () => void) => (listeners.add(l), () => listeners.delete(l)),
      getSnapshot: () => ({ micEnabled: mic }),
      getTransport: () => ({ setMicrophoneEnabled }),
    } as any,
    setMicrophoneEnabled,
    userToggles(on: boolean) {
      mic = on;
      listeners.forEach((l) => l());
    },
  };
}

function setup(over: Partial<NativeCallingOptions> = {}, opts: { permission?: 'granted' | 'denied'; attach?: boolean } = {}) {
  const callKeep = new FakeCallKeep();
  const errors: Error[] = [];
  const nc = createNativeCalling({ callKeep, onError: (e) => errors.push(e), pushConfirmTimeoutMs: 15_000, ...over });
  const ep = hub.connect({ id: 'bob', name: 'Bob' });
  const transports: FakeTransport[] = [];
  const controller = new CallController({
    signaling: ep,
    autoResetAfterMs: null,
    createTransport: () => {
      const t = new FakeTransport({ autoConnect: true, peerPresent: true });
      transports.push(t);
      return t;
    },
  });
  const platform: CallPlatform = {
    requestPermissions: async () => ({ microphone: opts.permission ?? 'granted', camera: 'granted' }),
  };
  const media = fakeMedia();
  const detach = (opts.attach === false
    ? undefined
    : nc.plugin(controller, {
        media: media.store,
        platform,
        actions: createCallActions(controller, () => platform),
      })) as (() => void) | undefined ?? (() => undefined);
  all.push(nc, { dispose: () => controller.dispose() });
  return { callKeep, nc, controller, errors, media, detach, ep, transports, platform };
}

function caller() {
  const ep = hub.connect(alice);
  const controller = new CallController({
    signaling: ep,
    autoResetAfterMs: null,
    createTransport: () => new FakeTransport({ autoConnect: true, peerPresent: true }),
  });
  all.push({ dispose: () => controller.dispose() });
  return controller;
}

const bob = { id: 'bob', name: 'Bob' };

async function ring(media: 'audio' | 'video' = 'audio') {
  const a = caller();
  const id = await a.startCall({ peer: bob, media });
  await flush();
  return { a, id, uuid: callIdToUuid(id) };
}

beforeEach(() => {
  vi.useFakeTimers();
  hub = createMemorySignalingHub();
  all = [];
});
afterEach(() => {
  all.forEach((x) => x.dispose());
  vi.useRealTimers();
});

describe('incoming call shown by the system', () => {
  it('displays the native call screen with caller and video flag', async () => {
    const b = setup();
    const { uuid } = await ring('video');
    expect(b.callKeep.find('displayIncomingCall')).toEqual([['displayIncomingCall', uuid, 'alice', 'Alice', 'generic', true]]);
    expect(b.nc.isNativeUiShown(b.controller.getState().callId!)).toBe(true);
  });

  it('falls back to the caller id when there is no name', async () => {
    const b = setup();
    const a = caller();
    a.dispose();
    const ep = hub.connect({ id: 'zed' });
    const c = new CallController({ signaling: ep, createTransport: () => new FakeTransport() });
    all.push({ dispose: () => c.dispose() });
    await c.startCall({ peer: bob, media: 'audio' });
    await flush();
    expect(b.callKeep.find('displayIncomingCall')[0]![3]).toBe('zed');
  });

  it('shouldShowIncomingUi can keep the system screen away (app in foreground)', async () => {
    const b = setup({ shouldShowIncomingUi: () => false });
    await ring();
    expect(b.callKeep.find('displayIncomingCall')).toEqual([]);
    expect(b.nc.isNativeUiShown(b.controller.getState().callId!)).toBe(false);
  });

  it('answering on the lock screen accepts and activates the call', async () => {
    const b = setup();
    const { a, uuid } = await ring();
    b.callKeep.emit('answerCall', { callUUID: uuid });
    await flush();
    expect(b.controller.getState().status).toBe('active');
    expect(a.getState().status).toBe('active');
    expect(b.callKeep.find('setCurrentCallActive')).toEqual([['setCurrentCallActive', uuid]]);
  });

  it('declining on the lock screen declines for the caller, without echoing back to the system', async () => {
    const b = setup();
    const { a, uuid } = await ring();
    b.callKeep.emit('endCall', { callUUID: uuid });
    await flush();
    expect(b.controller.getState().endReason).toBe('declined');
    expect(a.getState().endReason).toBe('declined');
    expect(b.callKeep.find('endCall')).toEqual([]);
    expect(b.callKeep.find('reportEnd')).toEqual([]);
  });

  it('a microphone refusal on answer ends the system call as failed and declines for the caller', async () => {
    const b = setup({}, { permission: 'denied' });
    const { a, uuid } = await ring();
    b.callKeep.emit('answerCall', { callUUID: uuid });
    await flush();
    expect(b.callKeep.find('reportEnd')).toEqual([['reportEnd', uuid, END_REASON.FAILED]]);
    expect(a.getState().endReason).toBe('declined');
    expect(b.errors[0]).toBeInstanceOf(CallError);
  });
});

describe('ending calls', () => {
  async function activeCall() {
    const b = setup();
    const r = await ring();
    b.callKeep.emit('answerCall', { callUUID: r.uuid });
    await flush();
    b.callKeep.calls.length = 0;
    return { b, ...r };
  }

  it('hanging up in the app ends the system call', async () => {
    const { b, uuid } = await activeCall();
    await b.controller.hangup();
    expect(b.callKeep.calls).toEqual([['endCall', uuid]]);
  });

  it('the echo of our own end from the system is ignored', async () => {
    const { b, uuid } = await activeCall();
    await b.controller.hangup();
    const hangups = vi.spyOn(b.controller, 'hangup');
    b.callKeep.emit('endCall', { callUUID: uuid });
    await flush();
    expect(hangups).not.toHaveBeenCalled();
    expect(b.callKeep.find('endCall')).toHaveLength(1);
  });

  it('ending from the system call screen hangs up and is not reported again', async () => {
    const { b, a, uuid } = await activeCall();
    b.callKeep.emit('endCall', { callUUID: uuid });
    await flush();
    expect(b.controller.getState().endReason).toBe('local-hangup');
    expect(a.getState().endReason).toBe('remote-hangup');
    expect(b.callKeep.calls).toEqual([]);
  });

  it('the other side hanging up is reported as remote-ended', async () => {
    const { b, a, uuid } = await activeCall();
    await a.hangup();
    await flush();
    expect(b.callKeep.calls).toEqual([['reportEnd', uuid, END_REASON.REMOTE_ENDED]]);
  });

  it('a caller cancelling while it rings is reported as missed', async () => {
    const b = setup();
    const { a, uuid } = await ring();
    await a.hangup();
    await flush();
    expect(b.callKeep.find('reportEnd')).toEqual([['reportEnd', uuid, END_REASON.MISSED]]);
  });

  it('answered on another device is reported as answered-elsewhere', async () => {
    const b = setup();
    const { uuid } = await ring();
    // Another device of Bob's picked up; the hub would tell this one the same way.
    (b.ep as any)._deliver({ type: 'answered-elsewhere', callId: b.controller.getState().callId });
    await flush();
    expect(b.callKeep.find('reportEnd')).toEqual([['reportEnd', uuid, END_REASON.ANSWERED_ELSEWHERE]]);
  });

  it('declining in the app is a local end', async () => {
    const b = setup();
    const { uuid } = await ring();
    await b.controller.decline();
    expect(b.callKeep.calls.filter((c) => c[0] !== 'displayIncomingCall')).toEqual([['endCall', uuid]]);
  });

  it('a connection failure is reported as failed', async () => {
    const { b, uuid } = await activeCall();
    b.transports[0]!.emit({ type: 'disconnected' });
    await flush();
    expect(b.callKeep.calls).toEqual([['reportEnd', uuid, END_REASON.FAILED]]);
  });
});

describe('outgoing calls', () => {
  it('registers the call with the system, then marks it connected', async () => {
    const b = setup();
    const a = new CallController({
      signaling: hub.connect(alice),
      createTransport: () => new FakeTransport({ autoConnect: true }),
    });
    all.push({ dispose: () => a.dispose() });
    // Bob (with the native plugin) is the caller here; Alice answers.
    const id = await b.controller.startCall({ peer: alice, media: 'video' });
    const uuid = callIdToUuid(id);
    expect(b.callKeep.calls).toEqual([
      ['startCall', uuid, 'alice', 'Alice', 'generic', true],
      ['reportConnecting', uuid],
    ]);
    await flush();
    await a.accept();
    await flush();
    expect(b.controller.getState().status).toBe('active');
    expect(b.callKeep.names().slice(-2)).toEqual(['setCurrentCallActive', 'reportConnected']);
  });

  it('the system "start call" echo for our own call does not trigger onStartCallFromSystem', async () => {
    const onStartCallFromSystem = vi.fn();
    const b = setup({ onStartCallFromSystem });
    const id = await b.controller.startCall({ peer: alice, media: 'audio' });
    b.callKeep.emit('didReceiveStartCallAction', { handle: 'alice', callUUID: callIdToUuid(id), name: 'Alice' });
    expect(onStartCallFromSystem).not.toHaveBeenCalled();
  });

  it('a call started from the system UI (Recents) is handed to the app', () => {
    const onStartCallFromSystem = vi.fn();
    const b = setup({ onStartCallFromSystem });
    b.callKeep.emit('didReceiveStartCallAction', { handle: 'alice', callUUID: 'new-uuid', name: 'Alice' });
    expect(onStartCallFromSystem).toHaveBeenCalledWith({ handle: 'alice', name: 'Alice' });
  });

  it('cancelling from the system UI cancels the ringing call', async () => {
    const b = setup();
    const id = await b.controller.startCall({ peer: alice, media: 'audio' });
    await flush();
    b.callKeep.emit('endCall', { callUUID: callIdToUuid(id) });
    await flush();
    expect(b.controller.getState().endReason).toBe('cancelled');
  });

  it('the other side declining is reported as remote-ended', async () => {
    const b = setup();
    const a = new CallController({ signaling: hub.connect(alice), createTransport: () => new FakeTransport() });
    all.push({ dispose: () => a.dispose() });
    const id = await b.controller.startCall({ peer: alice, media: 'audio' });
    await flush();
    await a.decline();
    await flush();
    expect(b.callKeep.find('reportEnd')).toEqual([['reportEnd', callIdToUuid(id), END_REASON.REMOTE_ENDED]]);
  });
});

describe('cold start: the app was not running', () => {
  const push = (callId: string, extra = {}) => ({ callId, from: alice, media: 'audio' as const, ...extra });

  it('a push shows the call before the controller exists', () => {
    const b = setup({}, { attach: false });
    b.nc.handleIncomingPush(push('call-cold-1'));
    expect(b.callKeep.find('displayIncomingCall')).toEqual([
      ['displayIncomingCall', callIdToUuid('call-cold-1'), 'alice', 'Alice', 'generic', false],
    ]);
  });

  it('answer before the invite arrives is applied when it does', async () => {
    const b = setup({}, { attach: false });
    const a = caller();
    b.ep.hold(); // bob's device is still starting up: the invite is queued
    const id = await a.startCall({ peer: bob, media: 'audio' });
    b.nc.handleIncomingPush(push(id));
    b.callKeep.emit('answerCall', { callUUID: callIdToUuid(id) }); // lock-screen answer
    await flush();
    expect(b.controller.getState().status).toBe('idle');

    b.nc.plugin(b.controller, {
      media: b.media.store,
      platform: b.platform,
      actions: createCallActions(b.controller, () => b.platform),
    });
    b.ep.release();
    await flush();
    expect(b.controller.getState().status).toBe('active');
    expect(a.getState().status).toBe('active');
    expect(b.callKeep.find('displayIncomingCall')).toHaveLength(1); // not shown twice
  });

  it('decline before the invite arrives is applied when it does', async () => {
    const b = setup();
    b.ep.hold();
    const a = caller();
    const id = await a.startCall({ peer: bob, media: 'audio' });
    b.nc.handleIncomingPush(push(id));
    b.callKeep.emit('endCall', { callUUID: callIdToUuid(id) });
    b.ep.release();
    await flush();
    expect(a.getState().endReason).toBe('declined');
  });

  it('events that fired before JavaScript started are replayed', async () => {
    const callKeep = new FakeCallKeep();
    callKeep.initialEvents = [{ name: 'RNCallKeepPerformAnswerCallAction', data: { callUUID: callIdToUuid('call-early') } }];
    const nc = createNativeCalling({ callKeep });
    all.push(nc);
    await flush();
    expect(callKeep.cleared).toBe(true);
    // It is now waiting for the invite; when it arrives the call is accepted.
    const ep = hub.connect(bob);
    const c = new CallController({ signaling: ep, createTransport: () => new FakeTransport({ autoConnect: true }) });
    all.push({ dispose: () => c.dispose() });
    const platform: CallPlatform = { requestPermissions: async () => ({ microphone: 'granted', camera: 'granted' }) };
    nc.plugin(c, { media: fakeMedia().store, platform, actions: createCallActions(c, () => platform) });
    const a = caller();
    await a.startCall({ peer: bob, media: 'audio', callId: 'call-early' });
    await flush();
    expect(c.getState().status).toBe('active');
  });

  it('a push whose invite never arrives is dismissed as missed after the timeout', async () => {
    const b = setup();
    b.nc.handleIncomingPush(push('call-ghost'));
    await vi.advanceTimersByTimeAsync(14_999);
    expect(b.callKeep.find('reportEnd')).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(b.callKeep.find('reportEnd')).toEqual([['reportEnd', callIdToUuid('call-ghost'), END_REASON.MISSED]]);
    expect(b.nc.isNativeUiShown('call-ghost')).toBe(false);
  });

  it('the invite arriving in time cancels the dismissal', async () => {
    const b = setup();
    const a = caller();
    b.ep.hold();
    const id = await a.startCall({ peer: bob, media: 'audio' });
    b.nc.handleIncomingPush(push(id));
    await vi.advanceTimersByTimeAsync(10_000);
    b.ep.release();
    await flush();
    // Past the 15s confirmation window, but well inside the 45s ring time.
    await vi.advanceTimersByTimeAsync(20_000);
    expect(b.callKeep.find('reportEnd')).toEqual([]);
    expect(b.controller.getState().status).toBe('incoming');
  });

  it('a duplicate push shows the call once', () => {
    const b = setup();
    b.nc.handleIncomingPush(push('call-dup-01'));
    b.nc.handleIncomingPush(push('call-dup-01'));
    expect(b.callKeep.find('displayIncomingCall')).toHaveLength(1);
  });

  it('a push that arrives after its call was dismissed is ignored', async () => {
    const b = setup();
    b.nc.handleIncomingPush(push('call-late-1'));
    await vi.advanceTimersByTimeAsync(15_000);
    b.callKeep.calls.length = 0;
    b.nc.handleIncomingPush(push('call-late-1'));
    expect(b.callKeep.calls).toEqual([]);
  });

  it('a stale push is not shown', () => {
    const b = setup();
    b.nc.handleIncomingPush(push('call-old-01', { expiresAt: Date.now() - 1 }));
    expect(b.callKeep.find('displayIncomingCall')).toEqual([]);
  });

  it('if the system already showed a stale push (iOS), it is dismissed', () => {
    const b = setup();
    b.callKeep.emit('answerCall', { callUUID: callIdToUuid('call-old-02') }); // marks it shown natively
    b.nc.handleIncomingPush(push('call-old-02', { expiresAt: Date.now() - 1 }));
    expect(b.callKeep.find('reportEnd')).toEqual([['reportEnd', callIdToUuid('call-old-02'), END_REASON.MISSED]]);
  });

  it('a dismissed ghost call that then really arrives rings again and can be ended', async () => {
    const b = setup();
    const a = caller();
    b.ep.hold();
    const id = await a.startCall({ peer: bob, media: 'audio' });
    b.nc.handleIncomingPush(push(id));
    await vi.advanceTimersByTimeAsync(15_000); // dismissed
    b.ep.release();
    await flush();
    expect(b.controller.getState().status).toBe('incoming');
    expect(b.callKeep.find('displayIncomingCall')).toHaveLength(2);
    b.callKeep.emit('endCall', { callUUID: callIdToUuid(id) });
    await flush();
    expect(a.getState().endReason).toBe('declined'); // the end was honoured, not mistaken for an echo
  });

  it('attaching while a call is already ringing picks it up', async () => {
    const b = setup({}, { attach: false });
    await ring();
    expect(b.callKeep.find('displayIncomingCall')).toEqual([]);
    b.nc.plugin(b.controller, {
      media: b.media.store,
      platform: b.platform,
      actions: createCallActions(b.controller, () => b.platform),
    });
    expect(b.callKeep.find('displayIncomingCall')).toHaveLength(1);
  });
});

describe('mute sync', () => {
  async function connected() {
    const b = setup();
    const { uuid } = await ring();
    b.callKeep.emit('answerCall', { callUUID: uuid });
    await flush();
    b.callKeep.calls.length = 0;
    return { b, uuid };
  }

  it('the system mute button mutes the microphone, without echoing back', async () => {
    const { b, uuid } = await connected();
    b.callKeep.emit('didPerformSetMutedCallAction', { muted: true, callUUID: uuid });
    expect(b.media.setMicrophoneEnabled).toHaveBeenCalledWith(false);
    await flush();
    expect(b.callKeep.find('setMutedCall')).toEqual([]);
  });

  it('muting in the app updates the system call screen once', async () => {
    const { b, uuid } = await connected();
    b.media.userToggles(false);
    b.media.userToggles(false);
    expect(b.callKeep.find('setMutedCall')).toEqual([['setMutedCall', uuid, true]]);
    b.media.userToggles(true);
    expect(b.callKeep.find('setMutedCall')).toHaveLength(2);
  });

  it('mute events for an unknown call are ignored', async () => {
    const { b } = await connected();
    b.callKeep.emit('didPerformSetMutedCallAction', { muted: true, callUUID: 'nope' });
    expect(b.media.setMicrophoneEnabled).not.toHaveBeenCalled();
  });
});

describe('audio session ownership', () => {
  it('starts and stops the audio session when the system activates and deactivates it', async () => {
    const audioSession = { start: vi.fn(), stop: vi.fn() };
    const b = setup({ audioSession });
    b.callKeep.emit('didActivateAudioSession');
    expect(audioSession.start).toHaveBeenCalledTimes(1);
    b.callKeep.emit('didDeactivateAudioSession');
    expect(audioSession.stop).toHaveBeenCalledTimes(1);
  });

  it('does nothing when the app owns the audio session', () => {
    const b = setup();
    expect(() => b.callKeep.emit('didActivateAudioSession')).not.toThrow();
  });

  it('a failing audio session start is reported, not thrown', async () => {
    const b = setup({ audioSession: { start: async () => Promise.reject(new Error('busy')), stop: vi.fn() } });
    b.callKeep.emit('didActivateAudioSession');
    await flush();
    expect(b.errors[0]!.message).toBe('busy');
  });
});

describe('system errors and resets', () => {
  it('an incoming call the system refused to show (Do Not Disturb) is reported and not marked shown', async () => {
    const b = setup();
    const { uuid } = await ring();
    b.callKeep.emit('didDisplayIncomingCall', { callUUID: uuid, errorCode: 'FilteredByDoNotDisturb', error: 'dnd' });
    expect(b.errors[0]!.message).toMatch(/FilteredByDoNotDisturb/);
    expect(b.nc.isNativeUiShown(b.controller.getState().callId!)).toBe(false);
  });

  it('a duplicate-uuid error is harmless', async () => {
    const b = setup();
    const { uuid } = await ring();
    b.callKeep.emit('didDisplayIncomingCall', { callUUID: uuid, errorCode: 'CallUUIDAlreadyExists' });
    expect(b.errors).toEqual([]);
    expect(b.nc.isNativeUiShown(b.controller.getState().callId!)).toBe(true);
  });

  it('a successful display event is a no-op', async () => {
    const b = setup();
    const { uuid } = await ring();
    b.callKeep.emit('didDisplayIncomingCall', { callUUID: uuid });
    expect(b.errors).toEqual([]);
  });

  it('a provider reset hangs up', async () => {
    const b = setup();
    const { uuid, a } = await ring();
    b.callKeep.emit('answerCall', { callUUID: uuid });
    await flush();
    b.callKeep.calls.length = 0;
    b.callKeep.emit('didResetProvider');
    await flush();
    expect(b.controller.getState().status).toBe('ended');
    expect(a.getState().endReason).toBe('remote-hangup');
    expect(b.callKeep.calls).toEqual([]); // the system already dropped it
  });

  it('a CallKeep method that throws is reported without breaking the call', async () => {
    const b = setup();
    b.callKeep.displayIncomingCall = () => {
      throw new Error('native module missing');
    };
    await ring();
    expect(b.errors[0]!.message).toBe('native module missing');
    expect(b.controller.getState().status).toBe('incoming');
  });
});

describe('lifecycle', () => {
  it('detaching stops reacting to the controller but keeps native listeners alive', async () => {
    const b = setup();
    b.detach();
    await ring();
    expect(b.callKeep.find('displayIncomingCall')).toEqual([]);
    expect(b.callKeep.removed).toEqual([]);
  });

  it('dispose removes native listeners and dismisses shown calls', async () => {
    const b = setup();
    const { uuid } = await ring();
    b.nc.dispose();
    expect(b.callKeep.removed.sort()).toEqual([...b.callKeep.listeners.keys()].sort());
    expect(b.callKeep.find('endCall')).toEqual([['endCall', uuid]]);
    b.nc.handleIncomingPush({ callId: 'after-dispose', from: alice, media: 'audio' });
    expect(b.callKeep.find('displayIncomingCall')).toHaveLength(1);
    b.nc.dispose(); // idempotent
  });

  it('events replayed after dispose are not processed', async () => {
    const callKeep = new FakeCallKeep();
    callKeep.initialEvents = [{ name: 'RNCallKeepPerformAnswerCallAction', data: { callUUID: 'x' } }];
    const nc = createNativeCalling({ callKeep });
    nc.dispose();
    await flush();
    expect(callKeep.cleared).toBe(false);
  });

  it('a failing getInitialEvents is reported', async () => {
    const callKeep = new FakeCallKeep();
    callKeep.getInitialEvents = async () => Promise.reject(new Error('bridge down'));
    const errors: Error[] = [];
    all.push(createNativeCalling({ callKeep, onError: (e) => errors.push(e) }));
    await flush();
    expect(errors[0]!.message).toBe('bridge down');
  });
});

describe('parseIncomingCallPush', () => {
  const payload = { type: 'incoming-call', callId: 'c1', uuid: 'u', from: { id: 'a', name: 'Ann', avatarUrl: 'https://x/y.png' }, handle: 'a', callerName: 'Ann', media: 'video', hasVideo: true, expiresAt: 5 };

  it('reads the object APNs delivers', () => {
    expect(parseIncomingCallPush(payload)).toEqual({
      callId: 'c1',
      from: { id: 'a', name: 'Ann', avatarUrl: 'https://x/y.png' },
      media: 'video',
      expiresAt: 5,
    });
  });

  it('reads an FCM data map where the payload is a JSON string', () => {
    expect(parseIncomingCallPush({ payload: JSON.stringify(payload) })?.callId).toBe('c1');
  });

  it('copes with optional fields missing or of the wrong type', () => {
    const p = parseIncomingCallPush({ ...payload, from: { id: 'a', name: 42 }, expiresAt: 'soon' });
    expect(p).toEqual({ callId: 'c1', from: { id: 'a', name: undefined, avatarUrl: undefined }, media: 'video', expiresAt: undefined });
  });

  it('rejects anything that is not a well-formed incoming-call push', () => {
    for (const bad of [
      null, undefined, 'x', 42, {}, { payload: '{not json' }, { payload: '"str"' },
      { ...payload, type: 'call-ended' },
      { ...payload, callId: '' },
      { ...payload, callId: 7 },
      { ...payload, from: null },
      { ...payload, from: { id: '' } },
      { ...payload, media: 'screen' },
    ]) {
      expect(parseIncomingCallPush(bad), JSON.stringify(bad)).toBeNull();
    }
  });
});
