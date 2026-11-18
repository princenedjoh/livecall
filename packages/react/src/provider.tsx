import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  CallController,
  CallError,
  errorMessage,
  type CallControllerOptions,
  type MissedCall,
  type SignalingAdapter,
} from '@princenedjoh/livecall-core';
import {
  LiveKitTransport,
  type LiveKitTransportOptions,
} from '@princenedjoh/livecall-livekit';
import { createCallActions, type CallActions } from './actions';
import { CallContext } from './context';
import { MediaStore } from './media-store';
import type { CallPlatform } from './platform';

/**
 * Extension point for add-ons such as native call UI. Receives the controller
 * once it exists and returns a cleanup function.
 */
export interface CallPluginContext {
  media: MediaStore;
  platform: CallPlatform;
  /** The same permission-checked commands the hooks use. */
  actions: CallActions;
}

export type CallPlugin = (controller: CallController, context: CallPluginContext) => void | (() => void);

type Timeouts = Pick<
  CallControllerOptions,
  'ringTimeoutMs' | 'connectTimeoutMs' | 'reconnectTimeoutMs' | 'peerJoinTimeoutMs' | 'autoResetAfterMs'
>;

export interface CallProviderProps {
  /** How calls are signaled between users (ring, accept, decline...). Keep this reference stable. */
  signaling: SignalingAdapter;
  /** Returns the LiveKit url and token for a call. Called when joining. */
  getCredentials: LiveKitTransportOptions['getCredentials'];
  platform: CallPlatform;
  transportOptions?: Omit<LiveKitTransportOptions, 'getCredentials'>;
  /** Read once when the controller is created. */
  timeouts?: Timeouts;
  plugins?: CallPlugin[];
  onError?: (error: CallError) => void;
  onMissedCall?: (call: MissedCall) => void;
  children?: ReactNode;
}

const isInCall = (s: string) => s === 'connecting' || s === 'active' || s === 'reconnecting';

export function CallProviderBase(props: CallProviderProps) {
  // Callbacks may change every render; the controller must not be rebuilt for that.
  const latest = useRef(props);
  latest.current = props;

  const media = useMemo(() => new MediaStore(), []);
  const sessionReady = useRef<Promise<void>>(Promise.resolve());
  const [controller, setController] = useState<CallController | null>(null);
  const { signaling } = props;

  useEffect(() => {
    const c = new CallController({
      signaling,
      createTransport: () => {
        const t = new LiveKitTransport({
          ...latest.current.transportOptions,
          getCredentials: (info) => latest.current.getCredentials(info),
          prepare: () => sessionReady.current,
        });
        media.setTransport(t);
        return t;
      },
      ...latest.current.timeouts,
      onError: (e) => latest.current.onError?.(e),
      onMissedCall: (m) => latest.current.onMissedCall?.(m),
    });

    const cleanups: Array<() => void> = [];
    const actions = createCallActions(c, () => latest.current.platform);

    // The platform session (audio routing, wake lock...) follows the life of the call.
    // Start/end run strictly in order, and joining the room waits for the start to finish.
    let tail: Promise<void> = Promise.resolve();
    const enqueue = (fn: () => void | Promise<void>): Promise<void> => {
      const run = tail.then(fn);
      tail = run.catch(() => undefined);
      return run;
    };
    let sessionOpen = false;
    sessionReady.current = Promise.resolve();
    const endSession = () => {
      if (!sessionOpen) return;
      sessionOpen = false;
      enqueue(() => latest.current.platform.endSession?.()).catch((e) =>
        latest.current.onError?.(new CallError('transport-failed', `Platform: ${errorMessage(e)}`, e)),
      );
    };
    cleanups.push(
      c.subscribe(() => {
        const s = c.getState();
        if (isInCall(s.status) && !sessionOpen) {
          sessionOpen = true;
          const started = enqueue(() =>
            latest.current.platform.startSession?.({ callId: s.callId!, media: s.media! }),
          );
          started.catch(() => undefined); // surfaced through the transport's prepare()
          sessionReady.current = started;
        } else if (!isInCall(s.status)) {
          endSession();
        }
      }),
    );
    cleanups.push(endSession);

    for (const plugin of latest.current.plugins ?? []) {
      const cleanup = plugin(c, { media, platform: latest.current.platform, actions });
      if (cleanup) cleanups.push(cleanup);
    }

    setController(c);
    return () => {
      for (const fn of cleanups.reverse()) fn();
      c.dispose();
      media.setTransport(null);
      setController(null);
    };
  }, [signaling, media]);

  const value = useMemo(
    () => ({ controller, media, platform: props.platform }),
    [controller, media, props.platform],
  );

  return <CallContext.Provider value={value}>{props.children}</CallContext.Provider>;
}
