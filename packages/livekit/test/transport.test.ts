import { EventEmitter } from 'node:events';
import { CallError, type TransportConnectInfo, type TransportEvent } from '@princenedjoh/livecall-core';
import { ParticipantKind, RoomEvent, Track, type Room } from 'livekit-client';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { classifyMediaError, LiveKitTransport } from '../src';

const DOMEx = (name: string, message = name) => Object.assign(new Error(message), { name });

class FakeParticipant {
  kind = ParticipantKind.STANDARD;
  isMicrophoneEnabled = false;
  isCameraEnabled = false;
  isSpeaking = false;
  connectionQuality = 'unknown';
  tracks = new Map<string, any>();
  constructor(public identity = 'p') {}
  getTrackPublication(source: string) {
    return this.tracks.get(source);
  }
}

class FakeLocal extends FakeParticipant {
  setMicrophoneEnabled = vi.fn(async (on: boolean) => {
    this.isMicrophoneEnabled = on;
  });
  setCameraEnabled = vi.fn(async (on: boolean) => {
    this.isCameraEnabled = on;
  });
}

class FakeRoom extends EventEmitter {
  localParticipant = new FakeLocal('me');
  remoteParticipants = new Map<string, FakeParticipant>();
  canPlaybackAudio = true;
  connectArgs: unknown[] | null = null;
  connectGate: { resolve(): void; reject(e: Error): void } | null = null;
  holdConnect = false;
  disconnect = vi.fn(async () => undefined);
  startAudio = vi.fn(async () => {
    this.canPlaybackAudio = true;
  });
  switchActiveDevice = vi.fn(async () => true);

  connect(url: string, token: string, opts?: unknown) {
    this.connectArgs = [url, token, opts];
    if (!this.holdConnect) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      this.connectGate = { resolve, reject };
    });
  }
  addPeer(p = new FakeParticipant('peer')) {
    this.remoteParticipants.set(p.identity, p);
    return p;
  }
}

const info = (media: 'audio' | 'video' = 'audio'): TransportConnectInfo => ({
  callId: 'c1',
  media,
  direction: 'outgoing',
  peer: { id: 'peer' },
});

let room: FakeRoom;
const make = (extra: Partial<ConstructorParameters<typeof LiveKitTransport>[0]> = {}) =>
  new LiveKitTransport({
    getCredentials: vi.fn(async () => ({ url: 'wss://lk.test', token: 'tok' })),
    createRoom: () => room as unknown as Room,
    ...extra,
  });

const events = (t: LiveKitTransport) => {
  const seen: TransportEvent['type'][] = [];
  t.subscribe((e) => seen.push(e.type));
  return seen;
};

beforeEach(() => {
  room = new FakeRoom();
});

describe('connecting', () => {
  it('fetches credentials for the call, joins, and enables the microphone', async () => {
    const getCredentials = vi.fn(async () => ({ url: 'wss://lk.test', token: 'tok' }));
    const t = make({ getCredentials, connectOptions: { autoSubscribe: true } });
    const result = await t.connect(info('audio'));
    expect(getCredentials).toHaveBeenCalledWith(info('audio'));
    expect(room.connectArgs).toEqual(['wss://lk.test', 'tok', { autoSubscribe: true }]);
    expect(room.localParticipant.setMicrophoneEnabled).toHaveBeenCalledWith(true);
    expect(room.localParticipant.setCameraEnabled).not.toHaveBeenCalled();
    expect(result).toEqual({ peerPresent: false });
    expect(t.getMediaState().micEnabled).toBe(true);
  });

  it('turns the camera on for video calls only', async () => {
    await make().connect(info('video'));
    expect(room.localParticipant.setCameraEnabled).toHaveBeenCalledWith(true);
  });

  it('startMuted skips the microphone and startWithCamera:false skips the camera', async () => {
    await make({ startMuted: true, startWithCamera: false }).connect(info('video'));
    expect(room.localParticipant.setMicrophoneEnabled).not.toHaveBeenCalled();
    expect(room.localParticipant.setCameraEnabled).not.toHaveBeenCalled();
  });

  it('reports the peer as present when they were already in the room', async () => {
    room.addPeer();
    expect(await make().connect(info())).toEqual({ peerPresent: true });
  });

  it('ignores agents and recorders when deciding if the peer is present', async () => {
    const agent = room.addPeer(new FakeParticipant('agent'));
    agent.kind = ParticipantKind.AGENT;
    expect(await make().connect(info())).toEqual({ peerPresent: false });
  });

  it('lets the app define who the peer is', async () => {
    room.addPeer(new FakeParticipant('someone'));
    const t = make({ isPeer: (p) => p.identity === 'peer' });
    expect(await t.connect(info())).toEqual({ peerPresent: false });
  });

  it('a token failure becomes a token-failed error and never touches the room', async () => {
    const t = make({ getCredentials: async () => Promise.reject(new Error('401')) });
    await expect(t.connect(info())).rejects.toMatchObject({ code: 'token-failed' });
    expect(room.connectArgs).toBeNull();
  });

  it('rejects credentials without url or token', async () => {
    const t = make({ getCredentials: async () => ({ url: '', token: 'x' }) });
    await expect(t.connect(info())).rejects.toMatchObject({ code: 'token-failed' });
  });

  it('a failing room.connect becomes transport-failed', async () => {
    room.connect = () => Promise.reject(new Error('ws closed'));
    await expect(make().connect(info())).rejects.toMatchObject({ code: 'transport-failed' });
  });

  it('refuses to be reused', async () => {
    const t = make();
    await t.connect(info());
    await expect(t.connect(info())).rejects.toBeInstanceOf(CallError);
  });
});

describe('prepare hook', () => {
  it('runs alongside the token fetch and gates joining the room', async () => {
    const order: string[] = [];
    let release!: () => void;
    const t = make({
      getCredentials: async () => {
        order.push('creds');
        return { url: 'u', token: 't' };
      },
      prepare: () =>
        new Promise<void>((r) => {
          order.push('prepare');
          release = r;
        }),
    });
    const p = t.connect(info());
    await vi.waitFor(() => expect(order).toEqual(['creds', 'prepare']));
    expect(room.connectArgs).toBeNull();
    release();
    await p;
    expect(room.connectArgs).not.toBeNull();
  });

  it('a failing prepare becomes transport-failed and the room is never joined', async () => {
    const t = make({ prepare: async () => Promise.reject(new Error('no audio session')) });
    await expect(t.connect(info())).rejects.toMatchObject({
      code: 'transport-failed',
      message: expect.stringContaining('no audio session'),
    });
    expect(room.connectArgs).toBeNull();
  });

  it('when both fail, rejects once with the first error and leaves no unhandled rejection', async () => {
    const t = make({
      getCredentials: async () => Promise.reject(new Error('401')),
      prepare: async () => Promise.reject(new Error('audio')),
    });
    await expect(t.connect(info())).rejects.toBeInstanceOf(CallError);
  });
});

describe('device permissions', () => {
  it('microphone denied: call fails with permission-denied and the room is left', async () => {
    room.localParticipant.setMicrophoneEnabled.mockRejectedValue(DOMEx('NotAllowedError'));
    const t = make();
    await expect(t.connect(info())).rejects.toMatchObject({ code: 'permission-denied' });
    expect(room.disconnect).toHaveBeenCalled();
    expect(t.getMediaState().mediaFailure).toMatchObject({ source: 'microphone', code: 'permission-denied' });
  });

  it('no microphone hardware: device-not-found', async () => {
    room.localParticipant.setMicrophoneEnabled.mockRejectedValue(DOMEx('NotFoundError'));
    await expect(make().connect(info())).rejects.toMatchObject({ code: 'device-not-found' });
  });

  it('camera denied on a video call: stays connected as audio-only and records why', async () => {
    room.localParticipant.setCameraEnabled.mockRejectedValue(DOMEx('NotAllowedError'));
    const t = make();
    await expect(t.connect(info('video'))).resolves.toEqual({ peerPresent: false });
    expect(t.getMediaState()).toMatchObject({
      micEnabled: true,
      cameraEnabled: false,
      mediaFailure: { source: 'camera', code: 'permission-denied' },
    });
  });

  it('classifies common errors', () => {
    expect(classifyMediaError(DOMEx('NotAllowedError'))).toBe('permission-denied');
    expect(classifyMediaError(DOMEx('SecurityError'))).toBe('permission-denied');
    expect(classifyMediaError(new Error('Permission denied by system'))).toBe('permission-denied');
    expect(classifyMediaError(DOMEx('NotFoundError'))).toBe('device-not-found');
    expect(classifyMediaError(DOMEx('OverconstrainedError'))).toBe('device-not-found');
    expect(classifyMediaError(DOMEx('AbortError'))).toBe('unknown');
    expect(classifyMediaError(undefined)).toBe('unknown');
  });
});

describe('aborting', () => {
  it('disconnect() during connect: the late join is torn down and connect rejects', async () => {
    room.holdConnect = true;
    const t = make();
    const p = t.connect(info());
    await vi.waitFor(() => expect(room.connectGate).not.toBeNull());
    await t.disconnect();
    room.connectGate!.resolve();
    await expect(p).rejects.toBeInstanceOf(CallError);
    expect(room.disconnect).toHaveBeenCalled();
    expect(room.localParticipant.setMicrophoneEnabled).not.toHaveBeenCalled();
  });

  it('disconnect() during credential fetch never creates a room', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const t = make({
      getCredentials: async () => {
        await gate;
        return { url: 'u', token: 't' };
      },
    });
    const p = t.connect(info());
    await t.disconnect();
    release();
    await expect(p).rejects.toBeInstanceOf(CallError);
    expect(room.connectArgs).toBeNull();
  });

  it('disconnect is idempotent and safe before connect', async () => {
    const t = make();
    await t.disconnect();
    await t.disconnect();
    const t2 = make();
    await t2.connect(info());
    await t2.disconnect();
    await t2.disconnect();
    expect(room.disconnect).toHaveBeenCalledTimes(1);
  });

  it('does not emit events caused by our own disconnect', async () => {
    const t = make();
    const seen = events(t);
    await t.connect(info());
    await t.disconnect();
    room.emit(RoomEvent.Disconnected);
    room.emit(RoomEvent.ParticipantDisconnected, new FakeParticipant());
    expect(seen).toEqual([]);
  });
});

describe('events', () => {
  it('maps reconnecting, reconnected and disconnected', async () => {
    const t = make();
    const seen = events(t);
    await t.connect(info());
    room.emit(RoomEvent.Reconnecting);
    room.emit(RoomEvent.Reconnected);
    room.emit(RoomEvent.Disconnected);
    expect(seen).toEqual(['reconnecting', 'reconnected', 'disconnected']);
  });

  it('maps peer joined and left, ignoring non-human participants', async () => {
    const t = make();
    const seen = events(t);
    await t.connect(info());
    const agent = new FakeParticipant('agent');
    agent.kind = ParticipantKind.EGRESS;
    room.emit(RoomEvent.ParticipantConnected, agent);
    room.emit(RoomEvent.ParticipantDisconnected, agent);
    expect(seen).toEqual([]);
    const peer = new FakeParticipant('peer');
    room.emit(RoomEvent.ParticipantConnected, peer);
    room.emit(RoomEvent.ParticipantDisconnected, peer);
    expect(seen).toEqual(['peer-joined', 'peer-left']);
  });

  it('unsubscribe stops delivery', async () => {
    const t = make();
    const handler = vi.fn();
    const off = t.subscribe(handler);
    await t.connect(info());
    off();
    room.emit(RoomEvent.Reconnecting);
    expect(handler).not.toHaveBeenCalled();
  });
});

describe('media state', () => {
  it('tracks the remote participant and notifies only on real changes', async () => {
    const t = make();
    await t.connect(info('video'));
    const listener = vi.fn();
    t.subscribeMedia(listener);

    const peer = room.addPeer();
    peer.isMicrophoneEnabled = true;
    peer.isCameraEnabled = true;
    const camTrack = { kind: 'video' };
    peer.tracks.set(Track.Source.Camera, { track: camTrack });
    room.emit(RoomEvent.TrackSubscribed);
    expect(t.getMediaState().remote).toMatchObject({
      present: true,
      micEnabled: true,
      cameraEnabled: true,
      videoTrack: camTrack,
    });
    expect(listener).toHaveBeenCalledTimes(1);

    room.emit(RoomEvent.ActiveSpeakersChanged); // nothing changed
    expect(listener).toHaveBeenCalledTimes(1);

    peer.isMicrophoneEnabled = false;
    room.emit(RoomEvent.TrackMuted);
    expect(t.getMediaState().remote.micEnabled).toBe(false);
    expect(listener).toHaveBeenCalledTimes(2);
  });

  it('exposes autoplay blocking and lets startAudio fix it', async () => {
    const t = make();
    await t.connect(info());
    room.canPlaybackAudio = false;
    room.emit(RoomEvent.AudioPlaybackStatusChanged);
    expect(t.getMediaState().canPlayAudio).toBe(false);
    await t.startAudio();
    expect(t.getMediaState().canPlayAudio).toBe(true);
  });

  it('maps connection quality', async () => {
    const t = make();
    await t.connect(info());
    room.localParticipant.connectionQuality = 'poor';
    room.emit(RoomEvent.ConnectionQualityChanged);
    expect(t.getMediaState().quality).toBe('poor');
    room.localParticipant.connectionQuality = 'garbage';
    room.emit(RoomEvent.ConnectionQualityChanged);
    expect(t.getMediaState().quality).toBe('unknown');
  });

  it('resets to the empty state after disconnect', async () => {
    const t = make();
    await t.connect(info());
    await t.disconnect();
    expect(t.getMediaState().micEnabled).toBe(false);
    expect(t.getMediaState().remote.present).toBe(false);
  });
});

describe('controls', () => {
  it('mutes and unmutes the microphone', async () => {
    const t = make();
    await t.connect(info());
    await t.setMicrophoneEnabled(false);
    expect(t.getMediaState().micEnabled).toBe(false);
    await t.setMicrophoneEnabled(true);
    expect(t.getMediaState().micEnabled).toBe(true);
  });

  it('turning the camera on after a denial surfaces the error, then clears it on success', async () => {
    const t = make();
    await t.connect(info('audio'));
    room.localParticipant.setCameraEnabled.mockRejectedValueOnce(DOMEx('NotAllowedError'));
    await expect(t.setCameraEnabled(true)).rejects.toMatchObject({ code: 'permission-denied' });
    expect(t.getMediaState().mediaFailure).toMatchObject({ source: 'camera' });
    await t.setCameraEnabled(true);
    expect(t.getMediaState().mediaFailure).toBeNull();
    expect(t.getMediaState().cameraEnabled).toBe(true);
  });

  it('controls fail with invalid-state when not connected', async () => {
    const t = make();
    await expect(t.setMicrophoneEnabled(false)).rejects.toMatchObject({ code: 'invalid-state' });
    await expect(t.startAudio()).rejects.toMatchObject({ code: 'invalid-state' });
  });

  it('switchCamera flips facing mode', async () => {
    const t = make();
    await t.connect(info('video'));
    const restartTrack = vi.fn(async () => undefined);
    room.localParticipant.tracks.set(Track.Source.Camera, {
      videoTrack: {
        mediaStreamTrack: { getSettings: () => ({ facingMode: 'user' }) },
        restartTrack,
      },
    });
    await t.switchCamera();
    expect(restartTrack).toHaveBeenCalledWith({ facingMode: 'environment' });
  });

  it('switchCamera with the camera off is an invalid-state error', async () => {
    const t = make();
    await t.connect(info('audio'));
    await expect(t.switchCamera()).rejects.toMatchObject({ code: 'invalid-state' });
  });

  it('switchDevice reports a failure from LiveKit', async () => {
    const t = make();
    await t.connect(info());
    room.switchActiveDevice.mockResolvedValueOnce(false as never);
    await expect(t.switchDevice('audioinput', 'x')).rejects.toMatchObject({ code: 'device-not-found' });
    await expect(t.switchDevice('audioinput', 'y')).resolves.toBeUndefined();
  });
});
