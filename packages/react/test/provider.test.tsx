// @vitest-environment jsdom
import { EventEmitter } from 'node:events';
import { StrictMode, type ReactNode } from 'react';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMemorySignalingHub } from '@princenedjoh/livecall-core/testing';
import type { CallController } from '@princenedjoh/livecall-core';
import {
  CallProviderBase,
  formatDuration,
  useCall,
  useCallControls,
  useCallMedia,
  useCallState,
  useCallTimer,
  type CallPlatform,
  type CallProviderProps,
} from '../src';

class FakeRoom extends EventEmitter {
  localParticipant = {
    isMicrophoneEnabled: false,
    isCameraEnabled: false,
    connectionQuality: 'unknown',
    getTrackPublication: () => undefined,
    setMicrophoneEnabled: async (on: boolean) => {
      this.localParticipant.isMicrophoneEnabled = on;
    },
    setCameraEnabled: async (on: boolean) => {
      this.localParticipant.isCameraEnabled = on;
    },
  };
  remoteParticipants = new Map();
  canPlaybackAudio = true;
  connect = vi.fn(async () => undefined);
  disconnect = vi.fn(async () => undefined);
}

let hub: ReturnType<typeof createMemorySignalingHub>;

function setup(userId: string, over: Partial<CallProviderProps> = {}) {
  const ep = hub.connect({ id: userId, name: userId });
  const rooms: FakeRoom[] = [];
  const platform: CallPlatform & { startSession: any; endSession: any; requestPermissions: any } = {
    requestPermissions: vi.fn(async () => ({ microphone: 'granted', camera: 'granted' }) as const),
    startSession: vi.fn(),
    endSession: vi.fn(),
  };
  const props: CallProviderProps = {
    signaling: ep,
    getCredentials: vi.fn(async () => ({ url: 'wss://lk.test', token: 'tok' })),
    platform,
    transportOptions: {
      createRoom: () => {
        const r = new FakeRoom();
        rooms.push(r);
        return r as never;
      },
    },
    timeouts: { autoResetAfterMs: null },
    ...over,
  };
  const wrapper = ({ children }: { children: ReactNode }) => (
    <CallProviderBase {...props}>{children}</CallProviderBase>
  );
  const view = renderHook(
    () => ({
      call: useCall(),
      media: useCallMedia(),
      controls: useCallControls(),
      state: useCallState(),
      timer: useCallTimer(),
    }),
    { wrapper },
  );
  return { ep, rooms, platform, props, view, get r() { return view.result.current; } };
}

type Side = ReturnType<typeof setup>;

async function connect(a: Side, b: Side) {
  await act(async () => {
    await a.r.call.startCall({ peer: b.ep.user, media: 'video' });
  });
  await waitFor(() => expect(b.r.state.status).toBe('incoming'));
  await act(async () => {
    await b.r.call.accept();
  });
  await waitFor(() => expect(a.r.state.status).toBe('active'));
  await waitFor(() => expect(b.r.state.status).toBe('active'));
}

beforeEach(() => {
  hub = createMemorySignalingHub();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('a full call through the provider', () => {
  it('rings, connects through the credentials callback, and exposes state to both sides', async () => {
    const a = setup('a');
    const b = setup('b');
    expect(a.r.state.status).toBe('idle');
    await connect(a, b);

    expect(a.props.getCredentials).toHaveBeenCalledWith(
      expect.objectContaining({ direction: 'outgoing', media: 'video' }),
    );
    expect(b.props.getCredentials).toHaveBeenCalledWith(
      expect.objectContaining({ direction: 'incoming' }),
    );
    expect(a.rooms[0]!.connect).toHaveBeenCalledWith('wss://lk.test', 'tok', undefined);
    expect(a.r.state.peer).toMatchObject({ id: 'b' });
    expect(b.r.state.peer).toMatchObject({ id: 'a' });
    // microphone and camera were turned on for the video call
    expect(a.r.media.micEnabled).toBe(true);
    expect(a.r.media.cameraEnabled).toBe(true);
  });

  it('hanging up ends both sides and releases the rooms', async () => {
    const a = setup('a');
    const b = setup('b');
    await connect(a, b);
    await act(async () => {
      await a.r.call.hangup();
    });
    await waitFor(() => expect(b.r.state.endReason).toBe('remote-hangup'));
    expect(a.r.state.endReason).toBe('local-hangup');
    expect(a.rooms[0]!.disconnect).toHaveBeenCalled();
    expect(b.rooms[0]!.disconnect).toHaveBeenCalled();
    act(() => a.r.call.reset());
    expect(a.r.state.status).toBe('idle');
  });

  it('mute and camera toggles drive the media state', async () => {
    const a = setup('a');
    const b = setup('b');
    await connect(a, b);
    await act(async () => {
      await a.r.controls.toggleMic();
    });
    expect(a.r.controls.micEnabled).toBe(false);
    await act(async () => {
      await a.r.controls.toggleMic();
    });
    expect(a.r.controls.micEnabled).toBe(true);
    await act(async () => {
      await a.r.controls.toggleCamera();
    });
    expect(a.r.controls.cameraEnabled).toBe(false);
  });

  it('controls reject when there is no call', async () => {
    const a = setup('a');
    await expect(a.r.controls.toggleMic()).rejects.toMatchObject({ code: 'invalid-state' });
  });

  it('a token failure ends the call with a machine-readable error code', async () => {
    const a = setup('a');
    const b = setup('b', {
      getCredentials: vi.fn(async () => {
        throw new Error('401');
      }),
    });
    await act(async () => {
      await a.r.call.startCall({ peer: b.ep.user, media: 'audio' });
    });
    await waitFor(() => expect(b.r.state.status).toBe('incoming'));
    await act(async () => {
      await b.r.call.accept();
    });
    await waitFor(() => expect(b.r.state.status).toBe('ended'));
    expect(b.r.state.errorCode).toBe('token-failed');
  });
});

describe('permissions', () => {
  it('denied microphone: startCall rejects and the other side is never rung', async () => {
    const a = setup('a');
    const b = setup('b');
    a.platform.requestPermissions.mockResolvedValue({ microphone: 'denied', camera: 'granted' });
    await expect(a.r.call.startCall({ peer: b.ep.user, media: 'audio' })).rejects.toMatchObject({
      code: 'permission-denied',
    });
    expect(a.r.state.status).toBe('idle');
    expect(b.ep.received).toEqual([]);
  });

  it('no microphone hardware: device-not-found', async () => {
    const a = setup('a');
    a.platform.requestPermissions.mockResolvedValue({ microphone: 'unavailable', camera: 'granted' });
    await expect(a.r.call.startCall({ peer: { id: 'b' }, media: 'audio' })).rejects.toMatchObject({
      code: 'device-not-found',
    });
  });

  it('denied camera does not block a video call (it degrades to audio)', async () => {
    const a = setup('a');
    const b = setup('b');
    a.platform.requestPermissions.mockResolvedValue({ microphone: 'granted', camera: 'denied' });
    await act(async () => {
      await a.r.call.startCall({ peer: b.ep.user, media: 'video' });
    });
    expect(a.r.state.status).toBe('outgoing');
  });

  it('denied microphone on accept leaves the call ringing so the user can retry', async () => {
    const a = setup('a');
    const b = setup('b');
    await act(async () => {
      await a.r.call.startCall({ peer: b.ep.user, media: 'audio' });
    });
    await waitFor(() => expect(b.r.state.status).toBe('incoming'));
    b.platform.requestPermissions.mockResolvedValueOnce({ microphone: 'denied', camera: 'granted' });
    await expect(b.r.call.accept()).rejects.toMatchObject({ code: 'permission-denied' });
    expect(b.r.state.status).toBe('incoming');
    await act(async () => {
      await b.r.call.accept(); // user fixed it in settings
    });
    await waitFor(() => expect(b.r.state.status).toBe('active'));
  });
});

describe('platform session', () => {
  it('starts the session once when the call connects and ends it once when it is over', async () => {
    const a = setup('a');
    const b = setup('b');
    await connect(a, b);
    expect(a.platform.startSession).toHaveBeenCalledTimes(1);
    expect(a.platform.startSession).toHaveBeenCalledWith(
      expect.objectContaining({ media: 'video', callId: a.r.state.callId }),
    );
    expect(a.platform.endSession).not.toHaveBeenCalled();
    await act(async () => {
      await a.r.call.hangup();
    });
    expect(a.platform.endSession).toHaveBeenCalledTimes(1);
  });

  it('does not start a session for a call that was never answered', async () => {
    const a = setup('a');
    const b = setup('b');
    await act(async () => {
      await a.r.call.startCall({ peer: b.ep.user, media: 'audio' });
    });
    await waitFor(() => expect(b.r.state.status).toBe('incoming'));
    await act(async () => {
      await b.r.call.decline();
    });
    expect(a.platform.startSession).not.toHaveBeenCalled();
    expect(b.platform.startSession).not.toHaveBeenCalled();
  });

  it('ends the session if the provider unmounts mid-call', async () => {
    const a = setup('a');
    const b = setup('b');
    await connect(a, b);
    a.view.unmount();
    await waitFor(() => expect(a.platform.endSession).toHaveBeenCalledTimes(1));
  });

  it('a failing session start fails the call fast instead of connecting silently', async () => {
    const onError = vi.fn();
    const a = setup('a', { onError });
    const b = setup('b');
    a.platform.startSession.mockRejectedValue(new Error('audio session busy'));
    await act(async () => {
      await a.r.call.startCall({ peer: b.ep.user, media: 'audio' });
    });
    await waitFor(() => expect(b.r.state.status).toBe('incoming'));
    await act(async () => {
      await b.r.call.accept();
    });
    await waitFor(() => expect(a.r.state.status).toBe('ended'));
    expect(a.r.state.errorCode).toBe('transport-failed');
    expect(a.r.state.error).toMatch(/audio session busy/);
    expect(a.rooms).toHaveLength(0); // never joined the room
    expect(onError).toHaveBeenCalled();
  });

  it('joins the room only after the session is ready', async () => {
    const a = setup('a');
    const b = setup('b');
    let release!: () => void;
    a.platform.startSession.mockImplementation(() => new Promise<void>((r) => (release = r)));
    await act(async () => {
      await a.r.call.startCall({ peer: b.ep.user, media: 'audio' });
    });
    await waitFor(() => expect(b.r.state.status).toBe('incoming'));
    await act(async () => {
      await b.r.call.accept();
    });
    await waitFor(() => expect(a.platform.startSession).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 30));
    expect(a.rooms).toHaveLength(0);
    expect(a.r.state.status).toBe('connecting');
    await act(async () => release());
    await waitFor(() => expect(a.r.state.status).toBe('active'));
    expect(a.rooms[0]!.connect).toHaveBeenCalled();
  });

  it('hanging up while the session is still starting ends it in order, once', async () => {
    const a = setup('a');
    const b = setup('b');
    const order: string[] = [];
    let release!: () => void;
    a.platform.startSession.mockImplementation(
      () =>
        new Promise<void>((r) => {
          release = () => {
            order.push('start-done');
            r();
          };
        }),
    );
    a.platform.endSession.mockImplementation(() => void order.push('end'));
    await act(async () => {
      await a.r.call.startCall({ peer: b.ep.user, media: 'audio' });
    });
    await waitFor(() => expect(b.r.state.status).toBe('incoming'));
    await act(async () => {
      await b.r.call.accept();
    });
    await waitFor(() => expect(a.platform.startSession).toHaveBeenCalled());
    await act(async () => {
      await a.r.call.hangup();
    });
    expect(a.platform.endSession).not.toHaveBeenCalled(); // still waiting for start
    await act(async () => release());
    await waitFor(() => expect(a.platform.endSession).toHaveBeenCalledTimes(1));
    expect(order).toEqual(['start-done', 'end']);
  });

  it('a blocked microphone is reported as permission-denied with a settings hint', async () => {
    const a = setup('a');
    a.platform.requestPermissions.mockResolvedValue({ microphone: 'blocked', camera: 'granted' });
    await expect(a.r.call.startCall({ peer: { id: 'b' }, media: 'audio' })).rejects.toMatchObject({
      code: 'permission-denied',
      message: expect.stringMatching(/settings/i),
    });
  });
});

describe('lifecycle', () => {
  it('unmounting hangs up for the peer', async () => {
    const a = setup('a');
    const b = setup('b');
    await connect(a, b);
    a.view.unmount();
    await waitFor(() => expect(b.r.state.endReason).toBe('remote-hangup'));
  });

  it('works under StrictMode double mounting', async () => {
    const ep = hub.connect({ id: 'a' });
    const peer = setup('b');
    const wrapper = ({ children }: { children: ReactNode }) => (
      <StrictMode>
        <CallProviderBase
          signaling={ep}
          getCredentials={async () => ({ url: 'u', token: 't' })}
          platform={{ requestPermissions: async () => ({ microphone: 'granted', camera: 'granted' }) }}
          transportOptions={{ createRoom: () => new FakeRoom() as never }}
        >
          {children}
        </CallProviderBase>
      </StrictMode>
    );
    const { result } = renderHook(() => useCall(), { wrapper });
    await waitFor(() => expect(result.current.state.status).toBe('idle'));
    await act(async () => {
      await result.current.startCall({ peer: peer.ep.user, media: 'audio' });
    });
    await waitFor(() => expect(peer.r.state.status).toBe('incoming'));
    expect(result.current.state.status).toBe('outgoing');
  });

  it('plugins receive the controller and are cleaned up on unmount', async () => {
    const cleanup = vi.fn();
    const plugin = vi.fn((_c: CallController) => cleanup);
    const a = setup('a', { plugins: [plugin] });
    await waitFor(() => expect(plugin).toHaveBeenCalledTimes(1));
    expect(plugin.mock.calls[0]![0].getState().status).toBe('idle');
    a.view.unmount();
    expect(cleanup).toHaveBeenCalledTimes(1);
  });

  it('uses the latest callbacks without recreating the controller', async () => {
    const ep = hub.connect({ id: 'b' });
    const caller = setup('a');
    const first = vi.fn();
    const second = vi.fn();
    const current = { onMissedCall: first };
    const seen: CallController[] = [];
    const wrapper = ({ children }: { children: ReactNode }) => (
      <CallProviderBase
        signaling={ep}
        getCredentials={async () => ({ url: 'u', token: 't' })}
        platform={{ requestPermissions: async () => ({ microphone: 'granted', camera: 'granted' }) }}
        plugins={[(c) => void seen.push(c)]}
        onMissedCall={current.onMissedCall}
      >
        {children}
      </CallProviderBase>
    );
    const view = renderHook(() => useCallState(), { wrapper });
    await waitFor(() => expect(seen).toHaveLength(1));
    current.onMissedCall = second; // a new function identity, as happens on any re-render
    view.rerender();
    expect(seen).toHaveLength(1); // same controller, not rebuilt

    await act(async () => {
      await caller.r.call.startCall({ peer: { id: 'b' }, media: 'audio' });
    });
    await waitFor(() => expect(view.result.current.status).toBe('incoming'));
    await act(async () => {
      await caller.r.call.hangup();
    });
    await waitFor(() => expect(second).toHaveBeenCalledTimes(1));
    expect(first).not.toHaveBeenCalled();
  });

  it('recreates the controller when the signaling adapter changes', async () => {
    const ep1 = hub.connect({ id: 'x' });
    const ep2 = hub.connect({ id: 'x' });
    const seen: CallController[] = [];
    let ep = ep1;
    const wrapper = ({ children }: { children: ReactNode }) => (
      <CallProviderBase
        signaling={ep}
        getCredentials={async () => ({ url: 'u', token: 't' })}
        platform={{ requestPermissions: async () => ({ microphone: 'granted', camera: 'granted' }) }}
        plugins={[(c) => void seen.push(c)]}
      >
        {children}
      </CallProviderBase>
    );
    const view = renderHook(() => useCallState(), { wrapper });
    await waitFor(() => expect(seen).toHaveLength(1));
    ep = ep2;
    view.rerender();
    await waitFor(() => expect(seen).toHaveLength(2));
    await expect(seen[0]!.startCall({ peer: { id: 'y' }, media: 'audio' })).rejects.toMatchObject({
      code: 'disposed',
    });
  });

  it('delivers missed calls to onMissedCall', async () => {
    const onMissedCall = vi.fn();
    const a = setup('a');
    const b = setup('b', { onMissedCall });
    await act(async () => {
      await a.r.call.startCall({ peer: b.ep.user, media: 'audio' });
    });
    await waitFor(() => expect(b.r.state.status).toBe('incoming'));
    await act(async () => {
      await a.r.call.hangup();
    });
    await waitFor(() => expect(onMissedCall).toHaveBeenCalledWith(expect.objectContaining({ reason: 'cancelled' })));
  });

  it('hooks outside a provider throw a helpful error', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(() => renderHook(() => useCallState())).toThrow(/CallProvider/);
    spy.mockRestore();
  });

  it('before the provider has mounted, commands reject instead of crashing', () => {
    // SSR-like: render without running effects.
    const { renderToString } = require('react-dom/server') as typeof import('react-dom/server');
    let captured: ReturnType<typeof useCall> | null = null;
    const Probe = () => {
      captured = useCall();
      return null;
    };
    renderToString(
      <CallProviderBase
        signaling={hub.connect({ id: 'ssr' })}
        getCredentials={async () => ({ url: 'u', token: 't' })}
        platform={{ requestPermissions: async () => ({ microphone: 'granted', camera: 'granted' }) }}
      >
        <Probe />
      </CallProviderBase>,
    );
    expect(captured!.state.status).toBe('idle');
    return expect(captured!.startCall({ peer: { id: 'x' }, media: 'audio' })).rejects.toMatchObject({
      code: 'invalid-state',
    });
  });
});

describe('call timer', () => {
  it('counts seconds while connected and freezes after the call ends', async () => {
    // Only fake the clock and the interval; promises and setTimeout stay real for waitFor.
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    const a = setup('a');
    const b = setup('b');
    expect(a.r.timer).toBe(0);
    await connect(a, b);
    expect(a.r.timer).toBe(0);

    act(() => void vi.advanceTimersByTime(5_000));
    expect(a.r.timer).toBe(5);
    act(() => void vi.advanceTimersByTime(2_000));
    expect(a.r.timer).toBe(7);

    await act(async () => {
      await a.r.call.hangup();
    });
    act(() => void vi.advanceTimersByTime(30_000));
    expect(a.r.timer).toBe(7); // frozen at the final duration
  });

  it('stays at 0 until the call connects', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
    const a = setup('a');
    const b = setup('b');
    await act(async () => {
      await a.r.call.startCall({ peer: b.ep.user, media: 'audio' });
    });
    act(() => void vi.advanceTimersByTime(10_000));
    expect(a.r.timer).toBe(0);
  });

  it('formats durations', () => {
    expect(formatDuration(0)).toBe('00:00');
    expect(formatDuration(75)).toBe('01:15');
    expect(formatDuration(3599)).toBe('59:59');
    expect(formatDuration(3700)).toBe('1:01:40');
    expect(formatDuration(-5)).toBe('00:00');
    expect(formatDuration(12.9)).toBe('00:12');
  });
});
