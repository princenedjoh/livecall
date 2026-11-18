// @vitest-environment jsdom
import { EventEmitter } from 'node:events';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { CallController, CallError, type CallParty } from '@princenedjoh/livecall-core';
import { createMemorySignalingHub, FakeTransport } from '@princenedjoh/livecall-core/testing';
import { CallProviderBase, useCall, type CallPlatform } from '@princenedjoh/livecall-react';
import { RoomEvent } from 'livekit-client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CallUI, type CallUIProps } from '../src';

class FakeRoom extends EventEmitter {
  localParticipant: any = {
    isMicrophoneEnabled: false,
    isCameraEnabled: false,
    connectionQuality: 'unknown',
    getTrackPublication: () => undefined,
    setMicrophoneEnabled: async (on: boolean) => void (this.localParticipant.isMicrophoneEnabled = on),
    setCameraEnabled: async (on: boolean) => void (this.localParticipant.isCameraEnabled = on),
  };
  remoteParticipants = new Map();
  canPlaybackAudio = true;
  connect = vi.fn(async () => undefined);
  disconnect = vi.fn(async () => undefined);
  startAudio = vi.fn(async () => void (this.canPlaybackAudio = true));
}

const ada: CallParty = { id: 'ada', name: 'Ada' };
let hub: ReturnType<typeof createMemorySignalingHub>;
let rooms: FakeRoom[];
let others: CallController[];

function mount(uiProps: CallUIProps = {}, platform?: Partial<CallPlatform>) {
  const ep = hub.connect({ id: 'me', name: 'Me' });
  const fullPlatform: CallPlatform = {
    requestPermissions: async () => ({ microphone: 'granted', camera: 'granted' }),
    ...platform,
  };
  const utils = render(
    <CallProviderBase
      signaling={ep}
      getCredentials={async () => ({ url: 'wss://x', token: 't' })}
      platform={fullPlatform}
      timeouts={{ autoResetAfterMs: null }}
      transportOptions={{ createRoom: () => (rooms.push(new FakeRoom()), rooms[rooms.length - 1] as never) }}
    >
      <CallUI {...uiProps} />
    </CallProviderBase>,
  );
  return { ...utils, ep };
}

/** Another user, as a bare controller. */
function other(party: CallParty = ada) {
  const c = new CallController({
    signaling: hub.connect(party),
    autoResetAfterMs: null,
    createTransport: () => new FakeTransport({ autoConnect: true, peerPresent: true }),
  });
  others.push(c);
  return c;
}

const me = { id: 'me', name: 'Me' };
const btn = (name: RegExp | string) => screen.getByRole('button', { name });

async function ringMe(media: 'audio' | 'video' = 'audio') {
  const a = other();
  await act(async () => {
    await a.startCall({ peer: me, media });
  });
  await screen.findByRole('alertdialog');
  return a;
}

async function connectCall(media: 'audio' | 'video' = 'audio') {
  const a = await ringMe(media);
  fireEvent.click(btn('Accept'));
  await screen.findByRole('button', { name: 'End call' });
  return a;
}

beforeEach(() => {
  hub = createMemorySignalingHub();
  rooms = [];
  others = [];
  vi.spyOn(window.HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
  vi.spyOn(window.HTMLMediaElement.prototype, 'pause').mockImplementation(() => undefined);
  vi.spyOn(window.HTMLMediaElement.prototype, 'load').mockImplementation(() => undefined);
});
afterEach(() => {
  cleanup();
  others.forEach((o) => o.dispose());
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('idle', () => {
  it('renders nothing', () => {
    const { container } = mount();
    expect(container.querySelector('.lc-root')).toBeNull();
  });
});

describe('incoming call', () => {
  it('shows an alert dialog with the caller and Accept / Decline', async () => {
    mount();
    await ringMe('video');
    const d = screen.getByRole('alertdialog');
    expect(d.getAttribute('aria-label')).toBe('Ada. Incoming video call');
    expect(within(d).getByRole('heading', { name: 'Ada' })).toBeTruthy();
    expect(btn('Accept')).toBeTruthy();
    expect(btn('Decline')).toBeTruthy();
  });

  it('moves focus to the dialog but never auto-focuses Accept', async () => {
    mount();
    await ringMe();
    expect(document.activeElement).toBe(screen.getByRole('alertdialog'));
  });

  it('accepting connects and shows the in-call controls', async () => {
    mount();
    await connectCall();
    expect(btn('Mute microphone')).toBeTruthy();
    expect(btn('End call')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Accept' })).toBeNull();
  });

  it('declining shows the ended screen, and Close returns to idle', async () => {
    const { container } = mount();
    const a = await ringMe();
    fireEvent.click(btn('Decline'));
    await screen.findByText('Call declined');
    await waitFor(() => expect(a.getState().endReason).toBe('declined'));
    fireEvent.click(btn('Close'));
    await waitFor(() => expect(container.querySelector('.lc-root')).toBeNull());
  });

  it('a blocked microphone shows how to fix it and leaves the call ringing', async () => {
    mount({}, { requestPermissions: async () => ({ microphone: 'blocked', camera: 'granted' }) });
    await ringMe();
    fireEvent.click(btn('Accept'));
    expect((await screen.findByRole('alert')).textContent).toMatch(/blocked.*settings/i);
    expect(screen.getByRole('alertdialog')).toBeTruthy();
    expect(btn('Accept')).toBeTruthy();
  });

  it('the caller cancelling shows "Missed call"', async () => {
    mount();
    const a = await ringMe();
    await act(async () => {
      await a.hangup();
    });
    await screen.findByText('Missed call');
  });
});

describe('outgoing call', () => {
  function Dialer() {
    const call = useCall();
    return (
      <button type="button" onClick={() => void call.startCall({ peer: ada, media: 'audio' })}>
        dial
      </button>
    );
  }

  function mountWithDialer() {
    const ep = hub.connect({ id: 'me', name: 'Me' });
    return render(
      <CallProviderBase
        signaling={ep}
        getCredentials={async () => ({ url: 'wss://x', token: 't' })}
        platform={{ requestPermissions: async () => ({ microphone: 'granted', camera: 'granted' }) }}
        timeouts={{ autoResetAfterMs: null }}
        transportOptions={{ createRoom: () => (rooms.push(new FakeRoom()), rooms[rooms.length - 1] as never) }}
      >
        <Dialer />
        <CallUI />
      </CallProviderBase>,
    );
  }

  it('shows Calling… with Cancel, then "Call cancelled"', async () => {
    const callee = other();
    mountWithDialer();
    fireEvent.click(screen.getByText('dial'));
    await screen.findByText('Calling…');
    expect(callee).toBeTruthy();
    fireEvent.click(btn('Cancel'));
    await screen.findByText('Call cancelled');
  });

  it('shows "Declined" when the other person declines', async () => {
    const callee = other();
    mountWithDialer();
    fireEvent.click(screen.getByText('dial'));
    await waitFor(() => expect(callee.getState().status).toBe('incoming'));
    await act(async () => {
      await callee.decline();
    });
    await screen.findByText('Declined');
  });

  it('shows "No answer" when nobody picks up', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const ep = hub.connect({ id: 'me', name: 'Me' });
    render(
      <CallProviderBase
        signaling={ep}
        getCredentials={async () => ({ url: 'u', token: 't' })}
        platform={{ requestPermissions: async () => ({ microphone: 'granted', camera: 'granted' }) }}
        timeouts={{ autoResetAfterMs: null, ringTimeoutMs: 5_000 }}
      >
        <Dialer />
        <CallUI />
      </CallProviderBase>,
    );
    fireEvent.click(screen.getByText('dial'));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
    expect(screen.getByText('No answer')).toBeTruthy();
  });
});

describe('active call', () => {
  it('mute toggles aria-pressed and the microphone', async () => {
    mount();
    await connectCall();
    const mute = btn('Mute microphone');
    expect(mute.getAttribute('aria-pressed')).toBe('false');
    fireEvent.click(mute);
    await waitFor(() => expect(btn('Mute microphone').getAttribute('aria-pressed')).toBe('true'));
    expect(rooms[0]!.localParticipant.isMicrophoneEnabled).toBe(false);
    fireEvent.click(btn('Mute microphone'));
    await waitFor(() => expect(btn('Mute microphone').getAttribute('aria-pressed')).toBe('false'));
  });

  it('camera toggle works, and the flip button only exists while the camera is on', async () => {
    mount();
    await connectCall('video');
    expect(btn('Switch camera')).toBeTruthy();
    fireEvent.click(btn('Turn off camera'));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Switch camera' })).toBeNull());
    expect(btn('Turn off camera').getAttribute('aria-pressed')).toBe('true');
  });

  it('a camera permission failure is shown, not swallowed', async () => {
    mount();
    await connectCall('audio');
    rooms[0]!.localParticipant.setCameraEnabled = async () => {
      throw Object.assign(new Error('Permission denied'), { name: 'NotAllowedError' });
    };
    fireEvent.click(btn('Turn off camera'));
    expect((await screen.findByRole('alert')).textContent).toMatch(/camera/i);
  });

  it('shows the ticking timer instead of the status once connected', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    mount();
    await connectCall();
    act(() => void vi.advanceTimersByTime(65_000));
    expect(screen.getByRole('status').textContent).toBe('01:05');
  });

  it('shows a Reconnecting banner while the media connection recovers', async () => {
    mount();
    await connectCall();
    act(() => void rooms[0]!.emit(RoomEvent.Reconnecting));
    expect((await screen.findAllByText('Reconnecting…')).length).toBeGreaterThan(0);
    act(() => void rooms[0]!.emit(RoomEvent.Reconnected));
    await waitFor(() => expect(screen.queryByText('Reconnecting…')).toBeNull());
  });

  it('warns about a poor connection', async () => {
    mount();
    await connectCall();
    rooms[0]!.localParticipant.connectionQuality = 'poor';
    act(() => void rooms[0]!.emit(RoomEvent.ConnectionQualityChanged));
    expect(await screen.findByText('Poor connection')).toBeTruthy();
  });

  it('offers to start blocked audio and fixes it on click', async () => {
    mount();
    await connectCall();
    rooms[0]!.canPlaybackAudio = false;
    act(() => void rooms[0]!.emit(RoomEvent.AudioPlaybackStatusChanged));
    fireEvent.click(await screen.findByRole('button', { name: 'Tap to enable audio' }));
    await waitFor(() => expect(rooms[0]!.startAudio).toHaveBeenCalled());
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Tap to enable audio' })).toBeNull());
  });

  it('the other side hanging up shows "Call ended"', async () => {
    mount();
    const a = await connectCall();
    await act(async () => {
      await a.hangup();
    });
    await screen.findByText('Call ended');
  });

  it('renders the hidden audio element that makes the call audible', async () => {
    const { container } = mount();
    await connectCall();
    expect(container.querySelector('audio')).not.toBeNull();
  });
});

describe('presentation options', () => {
  it('labels and uiLabels can be translated', async () => {
    mount({ labels: { incomingAudio: 'Appel entrant' }, uiLabels: { accept: 'Répondre', decline: 'Refuser' } });
    await ringMe();
    expect(screen.getByText('Appel entrant')).toBeTruthy();
    expect(btn('Répondre')).toBeTruthy();
    expect(btn('Refuser')).toBeTruthy();
  });

  it('showEnded={false} skips the ended screen', async () => {
    const { container } = mount({ showEnded: false });
    await ringMe();
    fireEvent.click(btn('Decline'));
    await waitFor(() => expect(container.querySelector('.lc-root')).toBeNull());
  });

  it('inline mode is not modal and does not cover the page', async () => {
    const { container } = mount({ inline: true });
    await ringMe();
    const root = container.querySelector('.lc-root')!;
    expect(root.getAttribute('data-inline')).toBe('true');
    expect(root.hasAttribute('aria-modal')).toBe(false);
  });

  it('is modal by default', async () => {
    mount();
    await ringMe();
    expect(screen.getByRole('alertdialog').getAttribute('aria-modal')).toBe('true');
  });

  it('injects the stylesheet once per UI, and can be switched off', async () => {
    const { container, unmount } = mount();
    await ringMe();
    expect(container.querySelectorAll('style[data-livecall]')).toHaveLength(1);
    unmount();
    cleanup();
    const second = mount({ injectStyles: false, className: 'mine' });
    await ringMe();
    expect(second.container.querySelector('style[data-livecall]')).toBeNull();
    expect(second.container.querySelector('.lc-root.mine')).not.toBeNull();
  });

  it('shows the caller photo or initial, or a custom avatar', async () => {
    const withPhoto = other({ id: 'p', name: 'Pic', avatarUrl: 'https://img.test/p.png' });
    mount();
    await act(async () => {
      await withPhoto.startCall({ peer: me, media: 'audio' });
    });
    await screen.findByRole('alertdialog');
    expect(document.querySelector('.lc-avatar img')?.getAttribute('src')).toBe('https://img.test/p.png');
  });

  it('falls back to the first letter, and renderAvatar overrides it', async () => {
    mount();
    await ringMe();
    expect(document.querySelector('.lc-avatar')?.textContent).toBe('A');
    cleanup();
    others.forEach((o) => o.dispose());
    hub = createMemorySignalingHub();
    mount({ renderAvatar: (p) => <b data-testid="custom">{p?.id}</b> });
    await ringMe();
    expect(screen.getByTestId('custom').textContent).toBe('ada');
  });
});

describe('ringtones', () => {
  it('rings while incoming and stops once answered', async () => {
    const play = window.HTMLMediaElement.prototype.play as ReturnType<typeof vi.fn>;
    const pause = window.HTMLMediaElement.prototype.pause as ReturnType<typeof vi.fn>;
    mount({ ringtoneSrc: '/ring.mp3' });
    await ringMe();
    expect(play).toHaveBeenCalled();
    pause.mockClear();
    fireEvent.click(btn('Accept'));
    await screen.findByRole('button', { name: 'End call' });
    expect(pause).toHaveBeenCalled();
  });

  it('a browser that refuses autoplay does not break the UI', async () => {
    (window.HTMLMediaElement.prototype.play as ReturnType<typeof vi.fn>).mockRejectedValue(new DOMException('blocked', 'NotAllowedError'));
    mount({ ringtoneSrc: '/ring.mp3' });
    await ringMe();
    expect(screen.getByRole('alertdialog')).toBeTruthy();
  });

  it('does nothing without a ringtone configured', async () => {
    const play = window.HTMLMediaElement.prototype.play as ReturnType<typeof vi.fn>;
    mount();
    await ringMe();
    expect(play).not.toHaveBeenCalled();
  });
});

describe('error screens', () => {
  it('shows a CallError message from a failed accept as an alert', async () => {
    mount({}, {
      requestPermissions: async () => {
        throw new CallError('transport-failed', 'boom');
      },
    });
    await ringMe();
    fireEvent.click(btn('Accept'));
    expect((await screen.findByRole('alert')).textContent).toMatch(/permissions/i);
  });
});
