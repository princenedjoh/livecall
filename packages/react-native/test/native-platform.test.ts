import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createNativePlatform,
  type AudioSessionLike,
  type NativeDeps,
} from '../src/native-platform';

let calls: string[];
let session: AudioSessionLike & Record<string, any>;

function deps(over: Partial<NativeDeps> = {}): NativeDeps {
  return {
    os: 'android',
    androidApiLevel: 34,
    requestAndroidPermissions: vi.fn(async (names: string[]) =>
      Object.fromEntries(names.map((n) => [n, 'granted' as const])),
    ),
    probeMedia: vi.fn(async () => 'granted' as const),
    audioSession: session,
    ...over,
  };
}

beforeEach(() => {
  calls = [];
  session = {
    configureAudio: vi.fn(async () => void calls.push('configure')),
    startAudioSession: vi.fn(async () => void calls.push('start')),
    stopAudioSession: vi.fn(async () => void calls.push('stop')),
    getAudioOutputs: vi.fn(async () => ['speaker', 'earpiece', 'bluetooth']),
    selectAudioOutput: vi.fn(async () => undefined),
    setAppleAudioConfiguration: vi.fn(async () => void calls.push('apple')),
  };
});

describe('Android permissions', () => {
  it('asks for microphone only on voice calls, plus Bluetooth on Android 12+', async () => {
    const d = deps();
    const r = await createNativePlatform({ deps: d }).requestPermissions('audio');
    expect(d.requestAndroidPermissions).toHaveBeenCalledWith(['RECORD_AUDIO', 'BLUETOOTH_CONNECT']);
    expect(r).toEqual({ microphone: 'granted', camera: 'granted' });
  });

  it('adds the camera for video calls and skips Bluetooth before Android 12', async () => {
    const d = deps({ androidApiLevel: 30 });
    await createNativePlatform({ deps: d }).requestPermissions('video');
    expect(d.requestAndroidPermissions).toHaveBeenCalledWith(['RECORD_AUDIO', 'CAMERA']);
  });

  it('maps denied and never_ask_again, and a denied Bluetooth never matters', async () => {
    const d = deps({
      requestAndroidPermissions: async () => ({
        RECORD_AUDIO: 'never_ask_again',
        CAMERA: 'denied',
        BLUETOOTH_CONNECT: 'denied',
      }),
    });
    expect(await createNativePlatform({ deps: d }).requestPermissions('video')).toEqual({
      microphone: 'blocked',
      camera: 'denied',
    });
    const ok = deps({
      requestAndroidPermissions: async () => ({ RECORD_AUDIO: 'granted', BLUETOOTH_CONNECT: 'denied' }),
    });
    expect((await createNativePlatform({ deps: ok }).requestPermissions('audio')).microphone).toBe('granted');
  });

  it('a missing result is treated as denied, not granted', async () => {
    const d = deps({ requestAndroidPermissions: async () => ({}) });
    expect((await createNativePlatform({ deps: d }).requestPermissions('audio')).microphone).toBe('denied');
  });
});

describe('iOS permissions', () => {
  it('probes the microphone, and the camera only for video', async () => {
    const d = deps({ os: 'ios' });
    await createNativePlatform({ deps: d }).requestPermissions('audio');
    expect(d.probeMedia).toHaveBeenCalledTimes(1);
    await createNativePlatform({ deps: d }).requestPermissions('video');
    expect(d.probeMedia).toHaveBeenCalledWith('video');
  });

  it('a refusal is reported as blocked because iOS never asks twice', async () => {
    const d = deps({ os: 'ios', probeMedia: async () => 'denied' });
    expect(await createNativePlatform({ deps: d }).requestPermissions('audio')).toMatchObject({
      microphone: 'blocked',
    });
  });

  it('does not bother with the camera when the microphone is already refused', async () => {
    const probe = vi.fn(async (k: string) => (k === 'audio' ? ('denied' as const) : ('granted' as const)));
    const d = deps({ os: 'ios', probeMedia: probe });
    await createNativePlatform({ deps: d }).requestPermissions('video');
    expect(probe).toHaveBeenCalledTimes(1);
  });

  it('missing hardware stays unavailable rather than blocked', async () => {
    const d = deps({ os: 'ios', probeMedia: async () => 'unavailable' });
    expect((await createNativePlatform({ deps: d }).requestPermissions('audio')).microphone).toBe('unavailable');
  });
});

describe('audio session', () => {
  it('configures before starting, and leaves iOS category to the end', async () => {
    const p = createNativePlatform({ deps: deps({ os: 'ios' }) });
    await p.startSession!({ callId: 'c', media: 'video' });
    expect(calls).toEqual(['configure', 'start', 'apple']);
    expect(session.setAppleAudioConfiguration).toHaveBeenCalledWith({
      audioCategory: 'playAndRecord',
      audioCategoryOptions: ['allowBluetooth', 'defaultToSpeaker'],
      audioMode: 'videoChat',
    });
  });

  it('voice calls use the earpiece and voiceChat, video calls the speaker', async () => {
    const p = createNativePlatform({ deps: deps({ os: 'ios' }) });
    await p.startSession!({ callId: 'c', media: 'audio' });
    expect(session.configureAudio).toHaveBeenCalledWith(
      expect.objectContaining({ ios: { defaultOutput: 'earpiece' } }),
    );
    expect(session.setAppleAudioConfiguration).toHaveBeenCalledWith(
      expect.objectContaining({ audioMode: 'voiceChat', audioCategoryOptions: ['allowBluetooth'] }),
    );
    await p.startSession!({ callId: 'c2', media: 'video' });
    expect(session.configureAudio).toHaveBeenLastCalledWith(
      expect.objectContaining({ ios: { defaultOutput: 'speaker' } }),
    );
  });

  it('does not touch Apple configuration on Android', async () => {
    await createNativePlatform({ deps: deps() }).startSession!({ callId: 'c', media: 'audio' });
    expect(session.setAppleAudioConfiguration).not.toHaveBeenCalled();
    expect(session.configureAudio).toHaveBeenCalledWith(
      expect.objectContaining({
        android: expect.objectContaining({
          preferredOutputList: ['bluetooth', 'headset', 'earpiece', 'speaker'],
        }),
      }),
    );
  });

  it('a failure to configure the session propagates so the call can fail fast', async () => {
    session.startAudioSession = vi.fn(async () => {
      throw new Error('session busy');
    });
    await expect(
      createNativePlatform({ deps: deps() }).startSession!({ callId: 'c', media: 'audio' }),
    ).rejects.toThrow('session busy');
  });

  it('manageAudioSession:false leaves the OS audio session to CallKit/ConnectionService', async () => {
    const p = createNativePlatform({ deps: deps({ os: 'ios' }), manageAudioSession: false });
    await p.startSession!({ callId: 'c', media: 'video' });
    await p.endSession!();
    expect(calls).toEqual([]);
  });

  it('endSession stops the session', async () => {
    const p = createNativePlatform({ deps: deps() });
    await p.startSession!({ callId: 'c', media: 'audio' });
    await p.endSession!();
    expect(calls).toEqual(['configure', 'start', 'stop']);
  });

  it('endSession still releases keep-awake when stopping the session fails, then reports it', async () => {
    const deactivate = vi.fn();
    session.stopAudioSession = vi.fn(async () => {
      throw new Error('stop failed');
    });
    const p = createNativePlatform({ deps: deps(), keepAwake: { activate: vi.fn(), deactivate } });
    await expect(p.endSession!()).rejects.toThrow('stop failed');
    expect(deactivate).toHaveBeenCalled();
  });
});

describe('keep awake', () => {
  it('is on for video calls only, unless asked for audio calls too', async () => {
    const keepAwake = { activate: vi.fn(), deactivate: vi.fn() };
    const p = createNativePlatform({ deps: deps(), keepAwake });
    await p.startSession!({ callId: 'c', media: 'audio' });
    expect(keepAwake.activate).not.toHaveBeenCalled();
    await p.startSession!({ callId: 'c', media: 'video' });
    expect(keepAwake.activate).toHaveBeenCalledTimes(1);

    const all = { activate: vi.fn(), deactivate: vi.fn() };
    await createNativePlatform({ deps: deps(), keepAwake: all, keepAwakeForAudioCalls: true }).startSession!({
      callId: 'c',
      media: 'audio',
    });
    expect(all.activate).toHaveBeenCalled();
  });

  it('a failing keep-awake never fails the call', async () => {
    const keepAwake = {
      activate: vi.fn(async () => {
        throw new Error('no wake lock');
      }),
      deactivate: vi.fn(async () => {
        throw new Error('nope');
      }),
    };
    const p = createNativePlatform({ deps: deps(), keepAwake });
    await expect(p.startSession!({ callId: 'c', media: 'video' })).resolves.toBeUndefined();
    await expect(p.endSession!()).resolves.toBeUndefined();
  });
});

describe('audio output routes', () => {
  it('names Android routes', async () => {
    const p = createNativePlatform({ deps: deps() });
    expect(await p.audioOutput!.list()).toEqual([
      { id: 'speaker', label: 'Speaker', kind: 'speaker' },
      { id: 'earpiece', label: 'Earpiece', kind: 'earpiece' },
      { id: 'bluetooth', label: 'Bluetooth', kind: 'bluetooth' },
    ]);
  });

  it('names the two iOS routes and keeps unknown ids usable', async () => {
    session.getAudioOutputs = vi.fn(async () => ['default', 'force_speaker', 'carplay']);
    const p = createNativePlatform({ deps: deps({ os: 'ios' }) });
    expect(await p.audioOutput!.list()).toEqual([
      { id: 'default', label: 'Phone', kind: 'earpiece' },
      { id: 'force_speaker', label: 'Speaker', kind: 'speaker' },
      { id: 'carplay', label: 'carplay', kind: 'other' },
    ]);
  });

  it('lists nothing (instead of throwing) before the session has started', async () => {
    session.getAudioOutputs = vi.fn(async () => {
      throw new Error('no session');
    });
    expect(await createNativePlatform({ deps: deps() }).audioOutput!.list()).toEqual([]);
  });

  it('reports the default route per call type, follows selections, and clears afterwards', async () => {
    const p = createNativePlatform({ deps: deps() });
    const ctx = { transport: null };
    await p.startSession!({ callId: 'c', media: 'video' });
    expect(p.audioOutput!.current!(ctx)).toBe('speaker');
    await p.audioOutput!.select('bluetooth', ctx);
    expect(session.selectAudioOutput).toHaveBeenCalledWith('bluetooth');
    expect(p.audioOutput!.current!(ctx)).toBe('bluetooth');
    await p.endSession!();
    expect(p.audioOutput!.current!(ctx)).toBeNull();
    await p.startSession!({ callId: 'c2', media: 'audio' });
    expect(p.audioOutput!.current!(ctx)).toBe('earpiece');
  });

  it('a failed selection does not change the reported route', async () => {
    const p = createNativePlatform({ deps: deps() });
    const ctx = { transport: null };
    await p.startSession!({ callId: 'c', media: 'audio' });
    session.selectAudioOutput = vi.fn(async () => {
      throw new Error('unavailable');
    });
    await expect(p.audioOutput!.select('bluetooth', ctx)).rejects.toThrow();
    expect(p.audioOutput!.current!(ctx)).toBe('earpiece');
  });
});
