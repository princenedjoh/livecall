import {
  callIdToUuid,
  errorMessage,
  type CallController,
  type CallEndReason,
  type CallMedia,
  type CallParty,
  type CallState,
} from '@princenedjoh/livecall-core';
import type { CallPlugin } from '@princenedjoh/livecall-react';
import {
  END_REASON,
  INITIAL_EVENT_NAMES,
  type CallKeepEventName,
  type CallKeepEventPayloads,
  type CallKeepLike,
} from './callkeep';

/** What the server puts in a VoIP / data push for a new call. */
export interface IncomingCallPush {
  callId: string;
  from: CallParty;
  media: CallMedia;
  /** Epoch ms; a push that arrives after this is stale. */
  expiresAt?: number;
}

/**
 * Reads a push into an `IncomingCallPush`, from either the object APNs delivers or an FCM `data` map
 * (where the payload is one JSON string under `payload`). Returns null for anything that is not a
 * well-formed incoming-call push, including call-ended pushes.
 */
export function parseIncomingCallPush(data: unknown): IncomingCallPush | null {
  let v: any = data;
  if (v && typeof v === 'object' && typeof v.payload === 'string') {
    try {
      v = JSON.parse(v.payload);
    } catch {
      return null;
    }
  }
  if (!v || typeof v !== 'object' || v.type !== 'incoming-call') return null;
  if (typeof v.callId !== 'string' || !v.callId) return null;
  if (!v.from || typeof v.from.id !== 'string' || !v.from.id) return null;
  if (v.media !== 'audio' && v.media !== 'video') return null;
  const expiresAt = typeof v.expiresAt === 'number' ? v.expiresAt : undefined;
  return {
    callId: v.callId,
    from: {
      id: v.from.id,
      name: typeof v.from.name === 'string' ? v.from.name : undefined,
      avatarUrl: typeof v.from.avatarUrl === 'string' ? v.from.avatarUrl : undefined,
    },
    media: v.media,
    expiresAt,
  };
}

export interface NativeCallingOptions {
  callKeep: CallKeepLike;
  /**
   * Decide whether the system call screen should appear for a call that arrived over
   * signaling. Calls that arrive by push are always shown (iOS requires it).
   * Default: always. A typical choice is "only when the app is in the background".
   */
  shouldShowIncomingUi?(call: { callId: string; peer: CallParty; media: CallMedia }): boolean;
  /**
   * Start/stop LiveKit's audio session. Pass this (and set `manageAudioSession: false` on the native
   * platform) so the audio session is started when CallKit activates it, not before.
   */
  audioSession?: { start(): void | Promise<void>; stop(): void | Promise<void> };
  /**
   * A call shown because of a push must be confirmed by a real invite over signaling within this time,
   * otherwise it is dismissed as missed (it was probably cancelled while the app was waking up). Default 15s.
   */
  pushConfirmTimeoutMs?: number;
  /** The user started a call from the system UI (e.g. the Phone app's Recents). */
  onStartCallFromSystem?(info: { handle: string; name?: string }): void;
  onError?(error: Error): void;
  now?(): number;
}

export interface NativeCalling {
  /** Pass to `<CallProvider plugins={[...]}>`. */
  plugin: CallPlugin;
  /**
   * Call when a push announces a new call, in addition to (on iOS: after) the native
   * `reportNewIncomingCall` in your PushKit handler. Safe to call before React has mounted.
   */
  handleIncomingPush(push: IncomingCallPush): void;
  /** True while the system call screen is showing this call, so your own ringing UI can stay hidden. */
  isNativeUiShown(callId: string): boolean;
  /** Dismisses every native call and detaches from CallKeep. */
  dispose(): void;
}

interface Entry {
  uuid: string;
  callId: string | null;
  peer: CallParty | null;
  media: CallMedia | null;
  /** The system call screen is showing this call. */
  shown: boolean;
  /** Our own outgoing call, started through CallKeep. */
  outgoing: boolean;
  /** An invite for this call has reached the controller. */
  confirmed: boolean;
  /** The user acted natively before the controller knew the call. Applied when it appears. */
  pending: 'answer' | 'end' | null;
  /** The native UI already ended this call; do not report it again. */
  endedNatively: boolean;
  muted: boolean;
  confirmTimer: ReturnType<typeof setTimeout> | null;
}

const TERMINATED_CAP = 200;

function endCodeFor(reason: CallEndReason | null, direction: CallState['direction']): number | 'local' {
  switch (reason) {
    case 'local-hangup':
    case 'cancelled':
      return 'local';
    case 'declined':
      // We declined an incoming call (local), or they declined ours (remote).
      return direction === 'incoming' ? 'local' : END_REASON.REMOTE_ENDED;
    case 'remote-hangup':
    case 'busy':
      return END_REASON.REMOTE_ENDED;
    case 'missed':
      return END_REASON.MISSED;
    case 'timeout':
      return END_REASON.UNANSWERED;
    case 'answered-elsewhere':
      return END_REASON.ANSWERED_ELSEWHERE;
    default:
      return END_REASON.FAILED;
  }
}

export function createNativeCalling(options: NativeCallingOptions): NativeCalling {
  const { callKeep } = options;
  const confirmMs = options.pushConfirmTimeoutMs ?? 15_000;
  const now = options.now ?? Date.now;
  const report = (e: unknown) =>
    options.onError?.(e instanceof Error ? e : new Error(errorMessage(e)));

  const entries = new Map<string, Entry>();
  const terminated = new Set<string>();
  let controller: CallController | null = null;
  let ctx: Parameters<CallPlugin>[1] | null = null;
  let disposed = false;

  // ---- bookkeeping ----

  const remember = (uuid: string) => {
    terminated.add(uuid);
    if (terminated.size > TERMINATED_CAP) terminated.delete(terminated.values().next().value as string);
  };

  const entry = (uuid: string): Entry => {
    let e = entries.get(uuid);
    if (!e) {
      e = {
        uuid,
        callId: null,
        peer: null,
        media: null,
        shown: false,
        outgoing: false,
        confirmed: false,
        pending: null,
        endedNatively: false,
        muted: false,
        confirmTimer: null,
      };
      entries.set(uuid, e);
    }
    return e;
  };

  const clearConfirm = (e: Entry) => {
    if (e.confirmTimer) clearTimeout(e.confirmTimer);
    e.confirmTimer = null;
  };

  const drop = (e: Entry) => {
    clearConfirm(e);
    entries.delete(e.uuid);
    remember(e.uuid);
  };

  const guard = (fn: () => void) => {
    try {
      fn();
    } catch (e) {
      report(e);
    }
  };

  /** The controller's current call, if it is the one with this uuid. */
  const currentFor = (uuid: string): CallState | null => {
    const s = controller?.getState();
    return s?.callId && callIdToUuid(s.callId) === uuid ? s : null;
  };

  // ---- controller -> native ----

  function show(e: Entry, peer: CallParty, media: CallMedia) {
    guard(() =>
      callKeep.displayIncomingCall(e.uuid, peer.id, peer.name ?? peer.id, 'generic', media === 'video'),
    );
    e.shown = true;
  }

  function answer(e: Entry) {
    const c = controller;
    if (!c || !ctx) return;
    ctx.actions.accept().catch((err) => {
      report(err);
      // We could not join (microphone refused...). Don't leave the caller ringing or the system UI up.
      e.endedNatively = true;
      guard(() => callKeep.reportEndCallWithUUID(e.uuid, END_REASON.FAILED));
      void c.hangup();
    });
  }

  function onState(state: CallState) {
    if (!state.callId) return;
    const uuid = callIdToUuid(state.callId);
    const { status, peer, media } = state;

    switch (status) {
      case 'incoming': {
        if (!peer || !media) return;
        // The call is real and live again (e.g. its invite arrived after a push was dismissed as missed):
        // native events for it must not be mistaken for echoes of an earlier end.
        terminated.delete(uuid);
        const e = entry(uuid);
        e.callId = state.callId;
        e.peer = peer;
        e.media = media;
        e.confirmed = true;
        clearConfirm(e);
        if (!e.shown && (options.shouldShowIncomingUi?.({ callId: state.callId, peer, media }) ?? true)) {
          show(e, peer, media);
        }
        const pending = e.pending;
        e.pending = null;
        if (pending === 'answer') answer(e);
        else if (pending === 'end') {
          e.endedNatively = true;
          void controller?.decline();
        }
        break;
      }
      case 'outgoing': {
        if (!peer || !media || entries.has(uuid)) return;
        terminated.delete(uuid);
        const e = entry(uuid);
        e.callId = state.callId;
        e.peer = peer;
        e.media = media;
        e.outgoing = true;
        e.confirmed = true;
        e.shown = true;
        guard(() => {
          callKeep.startCall(uuid, peer.id, peer.name ?? peer.id, 'generic', media === 'video');
          callKeep.reportConnectingOutgoingCallWithUUID(uuid);
        });
        break;
      }
      case 'active': {
        const e = entries.get(uuid);
        if (!e?.shown) return;
        guard(() => {
          callKeep.setCurrentCallActive(uuid);
          if (e.outgoing) callKeep.reportConnectedOutgoingCallWithUUID(uuid);
        });
        break;
      }
      case 'ended': {
        const e = entries.get(uuid);
        if (!e) {
          remember(uuid);
          return;
        }
        if (e.shown && !e.endedNatively) {
          const code = endCodeFor(state.endReason, state.direction);
          guard(() =>
            code === 'local' ? callKeep.endCall(uuid) : callKeep.reportEndCallWithUUID(uuid, code),
          );
        }
        drop(e);
        break;
      }
      default:
        break;
    }
  }

  // ---- native -> controller ----

  const handlers: { [E in CallKeepEventName]: (p: CallKeepEventPayloads[E]) => void } = {
    answerCall({ callUUID }) {
      if (terminated.has(callUUID)) return;
      const e = entry(callUUID);
      e.shown = true; // the user is looking at it
      const s = currentFor(callUUID);
      if (s?.status === 'incoming') answer(e);
      else if (s && s.status !== 'ended') return; // already connecting or connected
      else {
        // The invite has not reached us yet (cold start from the lock screen). Apply it when it does.
        e.pending = 'answer';
        armConfirmTimer(e);
      }
    },

    endCall({ callUUID }) {
      if (terminated.has(callUUID)) return; // echo of an end we reported ourselves
      const e = entry(callUUID);
      e.endedNatively = true;
      const s = currentFor(callUUID);
      if (s && s.status !== 'ended') {
        void ctx?.actions.hangup();
        return;
      }
      if (s?.status === 'ended') return;
      e.pending = 'end';
      armConfirmTimer(e);
    },

    didPerformSetMutedCallAction({ muted, callUUID }) {
      const e = entries.get(callUUID);
      if (!e) return;
      e.muted = muted; // so the media update this causes is not echoed back
      const t = ctx?.media.getTransport();
      t?.setMicrophoneEnabled(!muted).catch(report);
    },

    didActivateAudioSession() {
      if (options.audioSession) Promise.resolve(options.audioSession.start()).catch(report);
    },

    didDeactivateAudioSession() {
      if (options.audioSession) Promise.resolve(options.audioSession.stop()).catch(report);
    },

    didDisplayIncomingCall({ errorCode, error, callUUID }) {
      if (!errorCode && !error) return;
      if (errorCode === 'CallUUIDAlreadyExists') return; // duplicate push, the first one is showing
      const e = entries.get(callUUID);
      if (e) e.shown = false; // e.g. filtered by Do Not Disturb: the system never showed it
      report(new Error(`Incoming call could not be shown: ${errorCode ?? error}`));
    },

    didReceiveStartCallAction({ handle, name, callUUID }) {
      if (callUUID && (entries.has(callUUID) || terminated.has(callUUID))) return; // a call we started ourselves
      options.onStartCallFromSystem?.({ handle, name });
    },

    didResetProvider() {
      // The system dropped all calls (e.g. the provider was reset): nothing native is left.
      for (const e of entries.values()) e.endedNatively = true;
      void controller?.hangup();
    },
  };

  function armConfirmTimer(e: Entry) {
    if (e.confirmed || e.confirmTimer) return;
    e.confirmTimer = setTimeout(() => {
      e.confirmTimer = null;
      if (e.confirmed || !entries.has(e.uuid)) return;
      // No invite ever arrived: the caller gave up while the app was starting. Dismiss the ghost call.
      if (e.pending === 'answer') report(new Error('Answered a call whose invite never arrived'));
      if (e.shown && !e.endedNatively) guard(() => callKeep.reportEndCallWithUUID(e.uuid, END_REASON.MISSED));
      drop(e);
    }, confirmMs);
  }

  const listeners = (Object.keys(handlers) as CallKeepEventName[]).map((name) =>
    callKeep.addEventListener(name, handlers[name] as (p: any) => void),
  );

  // Events that fired before JavaScript started (answer/decline from the lock screen).
  callKeep
    .getInitialEvents()
    .then((events) => {
      if (disposed) return;
      for (const ev of events ?? []) {
        const name = INITIAL_EVENT_NAMES[ev.name];
        if (name) (handlers[name] as (p: any) => void)(ev.data);
      }
      callKeep.clearInitialEvents();
    })
    .catch(report);

  // ---- public API ----

  const plugin: CallPlugin = (c, context) => {
    controller = c;
    ctx = context;
    const offState = c.subscribe(() => onState(c.getState()));
    onState(c.getState()); // a call may already be in progress (push woke the app first)

    // Native mute button <-> in-app mute.
    const offMedia = context.media.subscribe(() => {
      const s = c.getState();
      if (!s.callId) return;
      const e = entries.get(callIdToUuid(s.callId));
      if (!e?.shown || s.status === 'incoming' || s.status === 'outgoing') return;
      const muted = !context.media.getSnapshot().micEnabled;
      if (e.muted === muted) return;
      e.muted = muted;
      guard(() => callKeep.setMutedCall(e.uuid, muted));
    });

    return () => {
      offState();
      offMedia();
      if (controller === c) {
        controller = null;
        ctx = null;
      }
    };
  };

  return {
    plugin,

    handleIncomingPush(push) {
      if (disposed) return;
      const uuid = callIdToUuid(push.callId);
      if (terminated.has(uuid)) return; // late or duplicate push for a finished call
      const e = entry(uuid);
      e.callId = push.callId;
      e.peer = push.from;
      e.media = push.media;
      const stale = push.expiresAt !== undefined && push.expiresAt <= now();

      if (stale) {
        // On iOS the native side has already reported it (the system requires that), so dismiss it.
        if (e.shown) guard(() => callKeep.reportEndCallWithUUID(uuid, END_REASON.MISSED));
        drop(e);
        return;
      }

      if (!e.shown) show(e, push.from, push.media);

      // If the controller already knows the call, the push is redundant; otherwise wait for the invite.
      const s = currentFor(uuid);
      if (s && s.status !== 'ended') {
        e.confirmed = true;
        clearConfirm(e);
      } else {
        armConfirmTimer(e);
      }
    },

    isNativeUiShown(callId) {
      const e = entries.get(callIdToUuid(callId));
      return !!e?.shown && !e.endedNatively;
    },

    dispose() {
      if (disposed) return;
      disposed = true;
      for (const l of listeners) guard(() => l.remove());
      for (const e of [...entries.values()]) {
        if (e.shown && !e.endedNatively) guard(() => callKeep.endCall(e.uuid));
        clearConfirm(e);
      }
      entries.clear();
      controller = null;
      ctx = null;
    },
  };
}
