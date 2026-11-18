import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import {
  CallError,
  initialCallState,
  type CallController,
  type CallState,
} from '@princenedjoh/livecall-core';
import type { MediaState } from '@princenedjoh/livecall-livekit';
import { createCallActions, type CallActions } from './actions';
import { useCallContext } from './context';
import type { AudioRoute, DeviceInfo } from './platform';

const noopSubscribe = () => () => undefined;
const getInitialState = () => initialCallState;

/** The raw controller, for integrations. Null until the provider has mounted. */
export function useCallController(): CallController | null {
  return useCallContext().controller;
}

/** Current call state. Re-renders on every change. */
export function useCallState(): CallState {
  const { controller } = useCallContext();
  return useSyncExternalStore(
    controller?.subscribe ?? noopSubscribe,
    controller?.getState ?? getInitialState,
    getInitialState,
  );
}

export interface UseCall extends CallActions {
  state: CallState;
}

export function useCall(): UseCall {
  const { controller, platform } = useCallContext();
  const state = useCallState();

  return useMemo<UseCall>(() => {
    if (!controller) {
      // Not mounted yet (first render, or server rendering): commands reject instead of crashing.
      const notReady = async (): Promise<never> => {
        throw new CallError('invalid-state', 'Calling is not ready yet');
      };
      return { state, startCall: notReady, accept: notReady, decline: async () => undefined, hangup: async () => undefined, reset: () => undefined };
    }
    return { state, ...createCallActions(controller, () => platform) };
  }, [controller, platform, state]);
}

/** Live media state: mute flags, remote participant, tracks, connection quality. */
export function useCallMedia(): MediaState {
  const { media } = useCallContext();
  return useSyncExternalStore(media.subscribe, media.getSnapshot, media.getSnapshot);
}

export interface UseCallControls {
  micEnabled: boolean;
  cameraEnabled: boolean;
  toggleMic(): Promise<void>;
  toggleCamera(): Promise<void>;
  setMicEnabled(enabled: boolean): Promise<void>;
  setCameraEnabled(enabled: boolean): Promise<void>;
  /** Front/back (mobile) or next camera (desktop). */
  switchCamera(): Promise<void>;
  /** Browsers may block remote audio until a click: call this from a click handler. */
  startAudio(): Promise<void>;
  canPlayAudio: boolean;
}

export function useCallControls(): UseCallControls {
  const { media } = useCallContext();
  const m = useCallMedia();

  return useMemo<UseCallControls>(() => {
    const t = () => {
      const tr = media.getTransport();
      if (!tr) throw new CallError('invalid-state', 'Not in a call');
      return tr;
    };
    return {
      micEnabled: m.micEnabled,
      cameraEnabled: m.cameraEnabled,
      canPlayAudio: m.canPlayAudio,
      // async so a missing call is always a rejected promise, never a synchronous throw
      setMicEnabled: async (on) => t().setMicrophoneEnabled(on),
      setCameraEnabled: async (on) => t().setCameraEnabled(on),
      toggleMic: async () => t().setMicrophoneEnabled(!media.getSnapshot().micEnabled),
      toggleCamera: async () => t().setCameraEnabled(!media.getSnapshot().cameraEnabled),
      switchCamera: async () => t().switchCamera(),
      startAudio: async () => t().startAudio(),
    };
  }, [media, m.micEnabled, m.cameraEnabled, m.canPlayAudio]);
}

/** Whole seconds since the call connected; 0 before that. Freezes when the call ends. */
export function useCallTimer(): number {
  const { status, connectedAt } = useCallState();
  const [now, setNow] = useState(() => Date.now());
  const running = connectedAt !== null && (status === 'active' || status === 'reconnecting');

  useEffect(() => {
    setNow(Date.now());
    if (!running) return;
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [running, connectedAt]);

  return connectedAt === null ? 0 : Math.max(0, Math.floor((now - connectedAt) / 1000));
}

/** 75 -> "01:15", 3700 -> "1:01:40". */
export function formatDuration(totalSeconds: number): string {
  const s = Math.max(0, Math.floor(totalSeconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const pad = (n: number) => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${pad(m)}:${pad(s % 60)}` : `${pad(m)}:${pad(s % 60)}`;
}

function useAsyncList<T>(load: (() => Promise<T[]>) | undefined, subscribe?: (cb: () => void) => () => void) {
  const [items, setItems] = useState<T[]>([]);
  const refresh = useCallback(async () => {
    if (load) setItems(await load().catch(() => []));
  }, [load]);

  useEffect(() => {
    let alive = true;
    const run = () => {
      load?.()
        .then((r) => alive && setItems(r))
        .catch(() => alive && setItems([]));
    };
    run();
    const off = subscribe?.(run);
    return () => {
      alive = false;
      off?.();
    };
  }, [load, subscribe]);

  return [items, refresh] as const;
}

export interface UseAudioOutput {
  routes: AudioRoute[];
  currentId: string | null;
  /** False on platforms/browsers that cannot choose an output. */
  supported: boolean;
  select(id: string): Promise<void>;
}

/** Speaker / earpiece / Bluetooth / headphones. */
export function useAudioOutput(): UseAudioOutput {
  const { platform, media } = useCallContext();
  const out = platform.audioOutput;
  const m = useCallMedia(); // re-read current route when the room reconnects etc.
  const load = useMemo(() => (out ? () => out.list() : undefined), [out]);
  const [routes, refresh] = useAsyncList(load, out?.subscribe);
  const [currentId, setCurrentId] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    Promise.resolve(out?.current?.({ transport: media.getTransport() }) ?? null)
      .then((id) => alive && setCurrentId(id))
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [out, media, routes, m.canPlayAudio]);

  return {
    routes,
    currentId,
    supported: !!out && (routes.length > 0 || !!out.select),
    select: async (id) => {
      if (!out) throw new CallError('invalid-state', 'Audio output selection is not supported here');
      await out.select(id, { transport: media.getTransport() });
      setCurrentId(id);
      await refresh();
    },
  };
}

export interface UseInputDevices {
  microphones: DeviceInfo[];
  cameras: DeviceInfo[];
  activeMicrophoneId: string | null;
  activeCameraId: string | null;
  selectMicrophone(deviceId: string): Promise<void>;
  selectCamera(deviceId: string): Promise<void>;
}

/** Microphone and camera pickers. Empty lists on platforms without device selection. */
export function useInputDevices(): UseInputDevices {
  const { platform, media } = useCallContext();
  useCallMedia();
  const dev = platform.inputDevices;
  const loadMics = useMemo(() => (dev ? () => dev.list('audioinput') : undefined), [dev]);
  const loadCams = useMemo(() => (dev ? () => dev.list('videoinput') : undefined), [dev]);
  const [microphones] = useAsyncList(loadMics, dev?.subscribe);
  const [cameras] = useAsyncList(loadCams, dev?.subscribe);
  const room = media.getTransport()?.livekitRoom;

  return {
    microphones: microphones as DeviceInfo[],
    cameras: cameras as DeviceInfo[],
    activeMicrophoneId: room?.getActiveDevice('audioinput') ?? null,
    activeCameraId: room?.getActiveDevice('videoinput') ?? null,
    selectMicrophone: async (id) => {
      const t = media.getTransport();
      if (!t) throw new CallError('invalid-state', 'Not in a call');
      await t.switchDevice('audioinput', id);
    },
    selectCamera: async (id) => {
      const t = media.getTransport();
      if (!t) throw new CallError('invalid-state', 'Not in a call');
      await t.switchDevice('videoinput', id);
    },
  };
}
