import { CallError, errorMessage } from './errors';
import type { SignalingAdapter, SignalMessage } from './signaling';
import { callReducer, initialCallState, type CallEvent } from './state-machine';
import type { CallTransport } from './transport';
import type { CallMedia, CallParty, CallState } from './types';

export interface MissedCall {
  callId: string;
  peer: CallParty;
  media: CallMedia;
  reason: 'unanswered' | 'cancelled' | 'expired' | 'busy';
}

export interface CallControllerOptions {
  signaling: SignalingAdapter;
  /** Called once per call; each call gets its own transport. */
  createTransport: () => CallTransport;
  /** How long a call may ring before it is given up on. Default 45s. */
  ringTimeoutMs?: number;
  /** Max time to join the room after accepting. Default 30s. */
  connectTimeoutMs?: number;
  /** Max time spent reconnecting before the call is dropped. Default 30s. */
  reconnectTimeoutMs?: number;
  /** Max time to wait for the peer to appear in the room once connected. Default 30s. */
  peerJoinTimeoutMs?: number;
  /** Return from 'ended' to 'idle' after this long. `null` disables (call `reset()` yourself). Default 2s. */
  autoResetAfterMs?: number | null;
  generateId?: () => string;
  now?: () => number;
  onError?: (error: CallError) => void;
  onMissedCall?: (call: MissedCall) => void;
}

type TimerName = 'ring' | 'connect' | 'reconnect' | 'peerJoin' | 'reset';

const TERMINATED_CAP = 200;

const defaultGenerateId = (): string => {
  const c = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  if (c?.randomUUID) return c.randomUUID();
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
};

export class CallController {
  private state: CallState = initialCallState;
  private readonly listeners = new Set<() => void>();
  private readonly timers = new Map<TimerName, ReturnType<typeof setTimeout>>();
  /** Calls that already finished. Late, duplicate or out-of-order signals for them are dropped. */
  private readonly terminated = new Set<string>();
  private readonly unsubscribeSignaling: () => void;
  private transport: CallTransport | null = null;
  private unsubscribeTransport: (() => void) | null = null;
  private peerPresent = false;
  private disposed = false;

  private readonly o: Required<
    Pick<
      CallControllerOptions,
      | 'ringTimeoutMs'
      | 'connectTimeoutMs'
      | 'reconnectTimeoutMs'
      | 'peerJoinTimeoutMs'
      | 'autoResetAfterMs'
      | 'generateId'
      | 'now'
    >
  > &
    CallControllerOptions;

  constructor(options: CallControllerOptions) {
    this.o = {
      ringTimeoutMs: 45_000,
      connectTimeoutMs: 30_000,
      reconnectTimeoutMs: 30_000,
      peerJoinTimeoutMs: 30_000,
      autoResetAfterMs: 2_000,
      generateId: defaultGenerateId,
      now: Date.now,
      ...options,
    };
    this.unsubscribeSignaling = options.signaling.subscribe((m) => this.handleSignal(m));
  }

  // ---- observable state (shaped for React's useSyncExternalStore) ----

  getState = (): CallState => this.state;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  // ---- commands ----

  async startCall(params: { peer: CallParty; media: CallMedia; callId?: string }): Promise<string> {
    this.assertAlive();
    this.dropEndedCall();
    if (this.state.status !== 'idle') {
      throw new CallError('busy', 'A call is already in progress');
    }
    const callId = params.callId ?? this.o.generateId();
    this.dispatch({ type: 'START_OUTGOING', callId, peer: params.peer, media: params.media });
    try {
      await this.o.signaling.invite({
        callId,
        to: params.peer,
        media: params.media,
        expiresAt: this.o.now() + this.o.ringTimeoutMs,
      });
    } catch (e) {
      const err = new CallError('signaling-failed', `Could not place call: ${errorMessage(e)}`, e);
      if (this.isCurrent(callId)) this.dispatch({ type: 'FAILED', error: err.message, code: err.code });
      throw err;
    }
    return callId;
  }

  async accept(): Promise<void> {
    this.assertAlive();
    if (this.state.status !== 'incoming') {
      throw new CallError('invalid-state', `Cannot accept a call while ${this.state.status}`);
    }
    const callId = this.state.callId!;
    this.dispatch({ type: 'ACCEPT_LOCAL' });
    // Join the room while the accept message is in flight; saves a round trip.
    void this.connectTransport(callId);
    try {
      await this.o.signaling.accept(callId);
    } catch (e) {
      const err = new CallError('signaling-failed', `Could not accept call: ${errorMessage(e)}`, e);
      if (this.isCurrent(callId)) this.dispatch({ type: 'FAILED', error: err.message, code: err.code });
      throw err;
    }
  }

  /** Declines an incoming call. */
  async decline(): Promise<void> {
    if (this.state.status === 'incoming') await this.hangup();
  }

  /**
   * Ends the call whatever its stage: cancels while ringing out, declines
   * while ringing in, hangs up once connecting or connected. The local state
   * changes immediately; signaling is best effort and never blocks it.
   */
  async hangup(): Promise<void> {
    const { status, callId } = this.state;
    if (!callId) return;
    const { signaling } = this.o;
    switch (status) {
      case 'outgoing':
        this.dispatch({ type: 'CANCEL_LOCAL' });
        await this.safe(() => signaling.cancel(callId));
        break;
      case 'incoming':
        this.dispatch({ type: 'DECLINE_LOCAL' });
        await this.safe(() => signaling.decline(callId, 'declined'));
        break;
      case 'connecting':
      case 'active':
      case 'reconnecting':
        this.dispatch({ type: 'HANGUP_LOCAL' });
        await this.safe(() => signaling.hangup(callId));
        break;
      default:
        break;
    }
  }

  /** Leaves the 'ended' screen and returns to idle. No-op in any other state. */
  reset(): void {
    this.dispatch({ type: 'RESET' });
  }

  /** Tears everything down. The controller is unusable afterwards. */
  dispose(): void {
    if (this.disposed) return;
    const { status, callId } = this.state;
    if (callId) {
      // Don't leave the peer ringing or connected to nobody.
      if (status === 'outgoing') void this.safe(() => this.o.signaling.cancel(callId));
      else if (status === 'incoming') void this.safe(() => this.o.signaling.decline(callId, 'declined'));
      else if (status === 'connecting' || status === 'active' || status === 'reconnecting') {
        void this.safe(() => this.o.signaling.hangup(callId));
      }
    }
    this.disposed = true;
    this.clearAllTimers();
    this.detachTransport();
    this.unsubscribeSignaling();
    this.listeners.clear();
  }

  // ---- internals ----

  private assertAlive(): void {
    if (this.disposed) throw new CallError('disposed', 'CallController has been disposed');
  }

  private isCurrent(callId: string, status?: CallState['status']): boolean {
    return this.state.callId === callId && (status === undefined || this.state.status === status);
  }

  private dropEndedCall(): void {
    if (this.state.status === 'ended') this.dispatch({ type: 'RESET' });
  }

  private report(err: CallError): void {
    this.o.onError?.(err);
  }

  /** Runs a signaling call that must not affect local state if it fails. */
  private async safe(fn: () => Promise<void>): Promise<void> {
    try {
      await fn();
    } catch (e) {
      this.report(new CallError('signaling-failed', errorMessage(e), e));
    }
  }

  private dispatch(event: CallEvent): boolean {
    if (this.disposed) return false;
    const prev = this.state;
    const next = callReducer(prev, event);
    if (next === prev) return false;
    this.state = next;
    this.onTransition(prev, next);
    for (const l of [...this.listeners]) l();
    return true;
  }

  private onTransition(prev: CallState, next: CallState): void {
    if (prev.status !== next.status) this.syncTimers(next);

    if (next.status === 'ended') {
      const wasInCall =
        prev.status === 'connecting' || prev.status === 'active' || prev.status === 'reconnecting';
      this.rememberTerminated(next.callId!);
      this.detachTransport();
      // We dropped the call ourselves; tell the peer so it doesn't hang on a dead room.
      if (wasInCall && next.endReason === 'connection-failed') {
        void this.safe(() => this.o.signaling.hangup(next.callId!));
      }
      const unanswered = this.timersFired.delete(next.callId!);
      if (next.endReason === 'missed' && next.peer && next.media) {
        this.o.onMissedCall?.({
          callId: next.callId!,
          peer: next.peer,
          media: next.media,
          reason: unanswered ? 'unanswered' : 'cancelled',
        });
      }
    }
  }

  /** callIds whose ring timer elapsed, to tell "unanswered" from "caller cancelled". */
  private readonly timersFired = new Set<string>();

  private syncTimers(s: CallState): void {
    this.clearTimer('ring');
    this.clearTimer('connect');
    this.clearTimer('reconnect');
    if (s.status !== 'active' && s.status !== 'reconnecting') this.clearTimer('peerJoin');
    if (s.status !== 'ended') this.clearTimer('reset');
    const callId = s.callId!;

    switch (s.status) {
      case 'outgoing':
      case 'incoming':
        this.setTimer('ring', this.o.ringTimeoutMs, () => {
          if (!this.isCurrent(callId, s.status)) return;
          this.timersFired.add(callId);
          if (s.status === 'outgoing') void this.safe(() => this.o.signaling.cancel(callId));
          this.dispatch({ type: 'RING_TIMEOUT' });
        });
        break;
      case 'connecting':
        this.setTimer('connect', this.o.connectTimeoutMs, () =>
          this.fail(callId, 'Timed out connecting to the call'),
        );
        break;
      case 'reconnecting':
        this.setTimer('reconnect', this.o.reconnectTimeoutMs, () =>
          this.fail(callId, 'Timed out reconnecting'),
        );
        break;
      case 'ended':
        if (this.o.autoResetAfterMs !== null) {
          this.setTimer('reset', this.o.autoResetAfterMs, () => this.dispatch({ type: 'RESET' }));
        }
        break;
      default:
        break;
    }
  }

  private fail(callId: string, error: string, code?: CallError['code']): void {
    if (this.isCurrent(callId)) this.dispatch({ type: 'FAILED', error, code });
  }

  private setTimer(name: TimerName, ms: number, fn: () => void): void {
    this.clearTimer(name);
    this.timers.set(name, setTimeout(fn, ms));
  }

  private clearTimer(name: TimerName): void {
    const t = this.timers.get(name);
    if (t !== undefined) clearTimeout(t);
    this.timers.delete(name);
  }

  private clearAllTimers(): void {
    for (const name of [...this.timers.keys()]) this.clearTimer(name);
  }

  private rememberTerminated(callId: string): void {
    this.terminated.add(callId);
    if (this.terminated.size > TERMINATED_CAP) {
      this.terminated.delete(this.terminated.values().next().value as string);
    }
  }

  // ---- transport ----

  private detachTransport(): void {
    const t = this.transport;
    this.unsubscribeTransport?.();
    this.unsubscribeTransport = null;
    this.transport = null;
    if (t) {
      t.disconnect().catch((e) =>
        this.report(new CallError('transport-failed', `Disconnect failed: ${errorMessage(e)}`, e)),
      );
    }
  }

  private async connectTransport(callId: string): Promise<void> {
    const { peer, media, direction } = this.state;
    if (!peer || !media || !direction) return;
    let transport: CallTransport;
    try {
      transport = this.o.createTransport();
    } catch (e) {
      const err = new CallError('transport-failed', `Could not create transport: ${errorMessage(e)}`, e);
      this.report(err);
      this.fail(callId, err.message, err.code);
      return;
    }
    this.transport = transport;
    this.peerPresent = false;
    this.unsubscribeTransport = transport.subscribe((e) => {
      if (this.transport !== transport || !this.isCurrent(callId)) return;
      switch (e.type) {
        case 'reconnecting':
          this.dispatch({ type: 'ROOM_RECONNECTING' });
          break;
        case 'reconnected':
          this.dispatch({ type: 'ROOM_RECONNECTED' });
          break;
        case 'disconnected':
          this.dispatch({ type: 'ROOM_DISCONNECTED' });
          break;
        case 'peer-joined':
          this.peerPresent = true;
          this.clearTimer('peerJoin');
          break;
        case 'peer-left':
          if (this.peerPresent) this.dispatch({ type: 'REMOTE_HANGUP', callId });
          break;
      }
    });

    try {
      const { peerPresent } = await transport.connect({ callId, media, direction, peer });
      if (this.transport !== transport || !this.isCurrent(callId, 'connecting')) {
        // The call ended (or was replaced) while we were connecting.
        await transport.disconnect().catch(() => undefined);
        return;
      }
      this.peerPresent = this.peerPresent || peerPresent;
      this.dispatch({ type: 'ROOM_CONNECTED', at: this.o.now() });
      if (!this.peerPresent) {
        this.setTimer('peerJoin', this.o.peerJoinTimeoutMs, () =>
          this.fail(callId, 'The other person did not join the call'),
        );
      }
    } catch (e) {
      if (this.transport !== transport || !this.isCurrent(callId)) return;
      // Keep a specific code (permission-denied, token-failed...) so the UI can react to it.
      const err =
        e instanceof CallError
          ? e
          : new CallError('transport-failed', `Could not connect: ${errorMessage(e)}`, e);
      this.report(err);
      this.dispatch({ type: 'FAILED', error: err.message, code: err.code });
    }
  }

  // ---- signaling ----

  private handleSignal(message: SignalMessage): void {
    if (this.disposed) return;
    const { callId } = message;

    if (message.type === 'invite') {
      this.handleInvite(message);
      return;
    }

    if (this.state.callId !== callId) {
      // A cancel can overtake its own invite; remember it so the invite never rings.
      if (message.type === 'cancelled' || message.type === 'hangup') this.rememberTerminated(callId);
      return;
    }

    const { status } = this.state;
    switch (message.type) {
      case 'accepted':
        if (status === 'outgoing') {
          if (this.dispatch({ type: 'REMOTE_ACCEPTED', callId })) void this.connectTransport(callId);
        } else if (status === 'incoming') {
          // Our own account picked up on another device.
          this.dispatch({ type: 'ANSWERED_ELSEWHERE', callId });
        }
        break;
      case 'declined':
        if (status === 'outgoing') this.dispatch({ type: 'REMOTE_DECLINED', callId });
        else if (status === 'incoming') this.dispatch({ type: 'ANSWERED_ELSEWHERE', callId });
        break;
      case 'busy':
        this.dispatch({ type: 'REMOTE_BUSY', callId });
        break;
      case 'answered-elsewhere':
        this.dispatch({ type: 'ANSWERED_ELSEWHERE', callId });
        break;
      case 'cancelled':
        if (status === 'incoming') this.dispatch({ type: 'REMOTE_CANCELLED', callId });
        else this.dispatch({ type: 'REMOTE_HANGUP', callId });
        break;
      case 'hangup':
        if (status === 'outgoing') {
          // They accepted and left before we saw the acceptance.
          this.dispatch({ type: 'REMOTE_DECLINED', callId });
        } else if (status === 'incoming') {
          this.dispatch({ type: 'REMOTE_CANCELLED', callId });
        } else {
          this.dispatch({ type: 'REMOTE_HANGUP', callId });
        }
        break;
    }
  }

  private handleInvite(m: Extract<SignalMessage, { type: 'invite' }>): void {
    const { callId } = m;
    // Duplicate (push + socket) or an invite for a call that already finished.
    if (this.state.callId === callId || this.terminated.has(callId)) return;

    if (m.expiresAt !== undefined && m.expiresAt <= this.o.now()) {
      this.rememberTerminated(callId);
      this.o.onMissedCall?.({ callId, peer: m.from, media: m.media, reason: 'expired' });
      return;
    }

    this.dropEndedCall();

    if (this.state.status !== 'idle') {
      this.rememberTerminated(callId);
      void this.safe(() => this.o.signaling.decline(callId, 'busy'));
      this.o.onMissedCall?.({ callId, peer: m.from, media: m.media, reason: 'busy' });
      return;
    }

    this.dispatch({ type: 'INCOMING', callId, peer: m.from, media: m.media });
  }
}
