import {
  CallError,
  errorMessage,
  type CallTransport,
  type TransportConnectInfo,
  type TransportEvent,
} from '@princenedjoh/livecall-core';
import {
  ConnectionQuality,
  ParticipantKind,
  Room,
  RoomEvent,
  Track,
  type Participant,
  type RemoteParticipant,
  type RoomConnectOptions,
  type RoomOptions,
} from 'livekit-client';

export interface LiveKitCredentials {
  url: string;
  token: string;
}

export type MediaErrorSource = 'microphone' | 'camera';

export interface MediaFailure {
  source: MediaErrorSource;
  code: 'permission-denied' | 'device-not-found' | 'unknown';
  message: string;
}

export type Quality = 'excellent' | 'good' | 'poor' | 'lost' | 'unknown';

export interface MediaState {
  micEnabled: boolean;
  cameraEnabled: boolean;
  /** Browsers can block remote audio until the user interacts; call `startAudio()` from a click. */
  canPlayAudio: boolean;
  quality: Quality;
  /** Last microphone/camera failure, cleared when the next attempt succeeds. */
  mediaFailure: MediaFailure | null;
  localVideoTrack: Track | null;
  remote: {
    present: boolean;
    micEnabled: boolean;
    cameraEnabled: boolean;
    speaking: boolean;
    videoTrack: Track | null;
    audioTrack: Track | null;
  };
}

export const initialMediaState: MediaState = {
  micEnabled: false,
  cameraEnabled: false,
  canPlayAudio: true,
  quality: 'unknown',
  mediaFailure: null,
  localVideoTrack: null,
  remote: {
    present: false,
    micEnabled: false,
    cameraEnabled: false,
    speaking: false,
    videoTrack: null,
    audioTrack: null,
  },
};

export interface LiveKitTransportOptions {
  /** Fetch a LiveKit URL + token for this call. Called once per call, right before joining. */
  getCredentials(info: TransportConnectInfo): Promise<LiveKitCredentials>;
  roomOptions?: RoomOptions;
  connectOptions?: RoomConnectOptions;
  /** Decide which remote participant is "the peer". Default: any regular (non-agent, non-recorder) participant. */
  isPeer?(participant: Participant, info: TransportConnectInfo): boolean;
  /** Start with the microphone muted. Default false. */
  startMuted?: boolean;
  /** Turn the camera on at join for video calls. Default true. */
  startWithCamera?: boolean;
  /**
   * Awaited (alongside the token fetch) before joining the room. Use it to get
   * the OS audio session ready so the first microphone capture is already correct.
   */
  prepare?(info: TransportConnectInfo): Promise<void>;
  /** Test seam / custom Room construction. */
  createRoom?(options: RoomOptions): Room;
}

const QUALITY: Record<string, Quality> = {
  [ConnectionQuality.Excellent]: 'excellent',
  [ConnectionQuality.Good]: 'good',
  [ConnectionQuality.Poor]: 'poor',
  [ConnectionQuality.Lost]: 'lost',
};

const ROOM_EVENTS = [
  RoomEvent.TrackMuted,
  RoomEvent.TrackUnmuted,
  RoomEvent.TrackSubscribed,
  RoomEvent.TrackUnsubscribed,
  RoomEvent.LocalTrackPublished,
  RoomEvent.LocalTrackUnpublished,
  RoomEvent.ConnectionQualityChanged,
  RoomEvent.ActiveSpeakersChanged,
  RoomEvent.AudioPlaybackStatusChanged,
  RoomEvent.ParticipantConnected,
  RoomEvent.ParticipantDisconnected,
] as const;

/** Maps getUserMedia/LiveKit device errors onto stable codes. */
export function classifyMediaError(e: unknown): MediaFailure['code'] {
  const name = (e as { name?: string } | null)?.name ?? '';
  const msg = errorMessage(e).toLowerCase();
  if (name === 'NotAllowedError' || name === 'SecurityError' || msg.includes('permission')) {
    return 'permission-denied';
  }
  if (name === 'NotFoundError' || name === 'OverconstrainedError' || msg.includes('device not found')) {
    return 'device-not-found';
  }
  return 'unknown';
}

export class LiveKitTransport implements CallTransport {
  private room: Room | null = null;
  private info: TransportConnectInfo | null = null;
  private closed = false;
  private readonly callHandlers = new Set<(e: TransportEvent) => void>();
  private readonly mediaListeners = new Set<() => void>();
  private media: MediaState = initialMediaState;
  private mediaFailure: MediaFailure | null = null;
  private roomListeners: Array<[string, (...args: any[]) => void]> = [];

  constructor(private readonly opts: LiveKitTransportOptions) {}

  // ---- CallTransport ----

  async connect(info: TransportConnectInfo): Promise<{ peerPresent: boolean }> {
    if (this.room || this.closed) throw new CallError('invalid-state', 'Transport already used');
    this.info = info;

    const credentials = this.opts.getCredentials(info).catch((e) => {
      throw new CallError('token-failed', `Could not get call credentials: ${errorMessage(e)}`, e);
    });
    const prepared = Promise.resolve(this.opts.prepare?.(info)).catch((e) => {
      throw new CallError('transport-failed', `Could not prepare the call: ${errorMessage(e)}`, e);
    });
    let creds: LiveKitCredentials;
    try {
      [creds] = await Promise.all([credentials, prepared]);
    } catch (e) {
      // Both promises were started; don't leave the other one as an unhandled rejection.
      credentials.catch(() => undefined);
      prepared.catch(() => undefined);
      throw e;
    }
    this.assertOpen();
    if (!creds?.url || !creds?.token) {
      throw new CallError('token-failed', 'Credentials must include a url and a token');
    }

    const roomOptions: RoomOptions = {
      adaptiveStream: true,
      dynacast: true,
      ...this.opts.roomOptions,
    };
    const room = this.opts.createRoom ? this.opts.createRoom(roomOptions) : new Room(roomOptions);
    this.room = room;
    this.bindRoom(room);

    try {
      await room.connect(creds.url, creds.token, this.opts.connectOptions);
    } catch (e) {
      if (this.closed) throw new CallError('transport-failed', 'Call ended while connecting', e);
      throw new CallError('transport-failed', `Could not join the call: ${errorMessage(e)}`, e);
    }
    if (this.closed) {
      await room.disconnect().catch(() => undefined);
      throw new CallError('transport-failed', 'Call ended while connecting');
    }

    await this.publishInitialMedia(room, info);
    if (this.closed) {
      await room.disconnect().catch(() => undefined);
      throw new CallError('transport-failed', 'Call ended while connecting');
    }

    this.refresh();
    return { peerPresent: this.findPeer(room) !== null };
  }

  async disconnect(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const room = this.room;
    if (!room) return;
    this.unbindRoom(room);
    try {
      await room.disconnect();
    } finally {
      this.media = initialMediaState;
      this.notifyMedia();
    }
  }

  subscribe(handler: (event: TransportEvent) => void): () => void {
    this.callHandlers.add(handler);
    return () => this.callHandlers.delete(handler);
  }

  // ---- observable media state (for useSyncExternalStore) ----

  getMediaState = (): MediaState => this.media;

  subscribeMedia = (listener: () => void): (() => void) => {
    this.mediaListeners.add(listener);
    return () => {
      this.mediaListeners.delete(listener);
    };
  };

  /** Underlying room, for anything this wrapper does not cover. Null before connect. */
  get livekitRoom(): Room | null {
    return this.room;
  }

  // ---- media controls ----

  async setMicrophoneEnabled(enabled: boolean): Promise<void> {
    await this.toggle('microphone', enabled, (lp) => lp.setMicrophoneEnabled(enabled));
  }

  async setCameraEnabled(enabled: boolean): Promise<void> {
    await this.toggle('camera', enabled, (lp) => lp.setCameraEnabled(enabled));
  }

  /** Flips between front and back cameras (mobile) or the next camera (desktop). */
  async switchCamera(): Promise<void> {
    const room = this.requireRoom();
    const pub = room.localParticipant.getTrackPublication(Track.Source.Camera);
    const track = pub?.videoTrack;
    if (!track) throw new CallError('invalid-state', 'The camera is off');
    const current = track.mediaStreamTrack.getSettings?.().facingMode;
    if (current === 'user' || current === 'environment') {
      await track.restartTrack({ facingMode: current === 'user' ? 'environment' : 'user' });
      this.refresh();
      return;
    }
    // No facing mode (desktop webcams): rotate through the available cameras.
    const cams = await Room.getLocalDevices('videoinput');
    if (cams.length < 2) throw new CallError('device-not-found', 'No other camera available');
    const active = track.mediaStreamTrack.getSettings?.().deviceId;
    const idx = cams.findIndex((d) => d.deviceId === active);
    const next = cams[(idx + 1) % cams.length]!;
    await room.switchActiveDevice('videoinput', next.deviceId);
    this.refresh();
  }

  async switchDevice(kind: MediaDeviceKind, deviceId: string): Promise<void> {
    const ok = await this.requireRoom().switchActiveDevice(kind, deviceId);
    if (!ok) throw new CallError('device-not-found', `Could not switch ${kind} to ${deviceId}`);
    this.refresh();
  }

  /** Call from a user gesture if `canPlayAudio` is false. */
  async startAudio(): Promise<void> {
    await this.requireRoom().startAudio();
    this.refresh();
  }

  // ---- internals ----

  private assertOpen(): void {
    if (this.closed) throw new CallError('transport-failed', 'Call ended while connecting');
  }

  private requireRoom(): Room {
    if (!this.room || this.closed) throw new CallError('invalid-state', 'Not connected to a call');
    return this.room;
  }

  private emitCall(e: TransportEvent): void {
    if (this.closed) return;
    this.callHandlers.forEach((h) => h(e));
  }

  private isPeer(p: Participant): boolean {
    if (this.opts.isPeer && this.info) return this.opts.isPeer(p, this.info);
    // Egress, ingress, agents and SIP bridges are not the person we are calling.
    return p.kind === ParticipantKind.STANDARD;
  }

  private findPeer(room: Room): RemoteParticipant | null {
    for (const p of room.remoteParticipants.values()) if (this.isPeer(p)) return p;
    return null;
  }

  private async toggle(
    source: MediaErrorSource,
    enabled: boolean,
    run: (lp: Room['localParticipant']) => Promise<unknown>,
  ): Promise<void> {
    const room = this.requireRoom();
    try {
      await run(room.localParticipant);
      if (enabled) this.mediaFailure = null;
    } catch (e) {
      const code = classifyMediaError(e);
      this.mediaFailure = { source, code, message: errorMessage(e) };
      this.refresh();
      throw new CallError(
        code === 'permission-denied' ? 'permission-denied' : code === 'device-not-found' ? 'device-not-found' : 'transport-failed',
        `Could not ${enabled ? 'enable' : 'disable'} ${source}: ${errorMessage(e)}`,
        e,
      );
    }
    this.refresh();
  }

  private async publishInitialMedia(room: Room, info: TransportConnectInfo): Promise<void> {
    const lp = room.localParticipant;
    if (!this.opts.startMuted) {
      try {
        await lp.setMicrophoneEnabled(true);
      } catch (e) {
        // A call without a microphone is not useful: fail it with a clear reason.
        const code = classifyMediaError(e);
        this.mediaFailure = { source: 'microphone', code, message: errorMessage(e) };
        this.refresh();
        await room.disconnect().catch(() => undefined);
        throw new CallError(
          code === 'permission-denied' ? 'permission-denied' : code === 'device-not-found' ? 'device-not-found' : 'transport-failed',
          `Microphone unavailable: ${errorMessage(e)}`,
          e,
        );
      }
    }
    if (info.media === 'video' && this.opts.startWithCamera !== false) {
      try {
        await lp.setCameraEnabled(true);
      } catch (e) {
        // Keep the call alive as audio-only and let the UI explain why.
        this.mediaFailure = { source: 'camera', code: classifyMediaError(e), message: errorMessage(e) };
      }
    }
  }

  private bindRoom(room: Room): void {
    const on = (event: string, fn: (...args: any[]) => void) => {
      room.on(event as RoomEvent, fn);
      this.roomListeners.push([event, fn]);
    };
    on(RoomEvent.Reconnecting, () => this.emitCall({ type: 'reconnecting' }));
    on(RoomEvent.Reconnected, () => {
      this.emitCall({ type: 'reconnected' });
      this.refresh();
    });
    on(RoomEvent.Disconnected, () => this.emitCall({ type: 'disconnected' }));
    on(RoomEvent.ParticipantConnected, (p: Participant) => {
      if (this.isPeer(p)) this.emitCall({ type: 'peer-joined' });
    });
    on(RoomEvent.ParticipantDisconnected, (p: Participant) => {
      if (this.isPeer(p)) this.emitCall({ type: 'peer-left' });
    });
    for (const ev of ROOM_EVENTS) on(ev, () => this.refresh());
  }

  private unbindRoom(room: Room): void {
    for (const [event, fn] of this.roomListeners) room.off(event as RoomEvent, fn);
    this.roomListeners = [];
  }

  private refresh(): void {
    const room = this.room;
    if (!room || this.closed) return;
    const lp = room.localParticipant;
    const peer = this.findPeer(room);
    const cam = lp.getTrackPublication(Track.Source.Camera);
    const rCam = peer?.getTrackPublication(Track.Source.Camera);
    const rMic = peer?.getTrackPublication(Track.Source.Microphone);

    const next: MediaState = {
      micEnabled: lp.isMicrophoneEnabled,
      cameraEnabled: lp.isCameraEnabled,
      canPlayAudio: room.canPlaybackAudio,
      quality: QUALITY[lp.connectionQuality] ?? 'unknown',
      mediaFailure: this.mediaFailure,
      localVideoTrack: cam?.videoTrack ?? null,
      remote: {
        present: peer !== null,
        micEnabled: peer?.isMicrophoneEnabled ?? false,
        cameraEnabled: peer?.isCameraEnabled ?? false,
        speaking: peer?.isSpeaking ?? false,
        videoTrack: rCam?.track ?? null,
        audioTrack: rMic?.track ?? null,
      },
    };
    if (!sameMedia(this.media, next)) {
      this.media = next;
      this.notifyMedia();
    }
  }

  private notifyMedia(): void {
    for (const l of [...this.mediaListeners]) l();
  }
}

function sameMedia(a: MediaState, b: MediaState): boolean {
  const { remote: ra, ...restA } = a;
  const { remote: rb, ...restB } = b;
  return shallowEqual(restA, restB) && shallowEqual(ra, rb);
}

function shallowEqual(a: object, b: object): boolean {
  const ka = Object.keys(a) as Array<keyof typeof a>;
  if (ka.length !== Object.keys(b).length) return false;
  return ka.every((k) => Object.is(a[k], (b as typeof a)[k]));
}
