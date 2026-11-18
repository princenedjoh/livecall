import type { InviteParams, SignalingAdapter, SignalMessage } from './signaling';
import type {
  CallTransport,
  TransportConnectInfo,
  TransportEvent,
} from './transport';
import type { CallParty } from './types';

// ---------------------------------------------------------------------------
// In-memory signaling: routes messages between "devices" inside one process.
// ---------------------------------------------------------------------------

export interface MemoryEndpoint extends SignalingAdapter {
  readonly user: CallParty;
  /** Queue incoming messages instead of delivering them (simulates being offline). */
  hold(): void;
  /** Deliver everything queued, in order. */
  release(): void;
  /** Messages delivered or queued so far, for assertions. */
  readonly received: SignalMessage[];
  /** Make the next calls of this method reject. */
  failNext(method: 'invite' | 'accept' | 'decline' | 'cancel' | 'hangup', error?: Error): void;
}

interface CallRecord {
  caller: MemoryEndpoint;
  calleeUserId: string;
  /** Endpoint that accepted; hangups route to it. */
  answeredBy: MemoryEndpoint | null;
}

export function createMemorySignalingHub() {
  const endpoints = new Set<MemoryEndpoint>();
  const calls = new Map<string, CallRecord>();

  function connect(user: CallParty): MemoryEndpoint {
    const handlers = new Set<(m: SignalMessage) => void>();
    const queue: SignalMessage[] = [];
    const received: SignalMessage[] = [];
    const failures = new Map<string, Error>();
    let held = false;

    const deliver = (m: SignalMessage) => {
      received.push(m);
      if (held) {
        queue.push(m);
        return;
      }
      // Async like a real network hop; also avoids re-entrancy.
      queueMicrotask(() => handlers.forEach((h) => h(m)));
    };

    const maybeFail = async (method: string) => {
      const err = failures.get(method);
      if (err) {
        failures.delete(method);
        throw err;
      }
    };

    const devicesOf = (userId: string) => [...endpoints].filter((e) => e.user.id === userId);
    const send = (to: MemoryEndpoint, m: SignalMessage) =>
      (to as unknown as { _deliver(m: SignalMessage): void })._deliver(m);

    const endpoint: MemoryEndpoint & { _deliver(m: SignalMessage): void } = {
      user,
      received,
      _deliver: deliver,
      hold() {
        held = true;
      },
      release() {
        held = false;
        for (const m of queue.splice(0)) queueMicrotask(() => handlers.forEach((h) => h(m)));
      },
      failNext(method, error = new Error(`${method} failed`)) {
        failures.set(method, error);
      },
      async invite(p: InviteParams) {
        await maybeFail('invite');
        calls.set(p.callId, { caller: endpoint, calleeUserId: p.to.id, answeredBy: null });
        for (const d of devicesOf(p.to.id)) {
          send(d, {
            type: 'invite',
            callId: p.callId,
            from: user,
            media: p.media,
            expiresAt: p.expiresAt,
          });
        }
      },
      async accept(callId) {
        await maybeFail('accept');
        const c = calls.get(callId);
        if (!c) return;
        c.answeredBy = endpoint;
        send(c.caller, { type: 'accepted', callId });
        for (const d of devicesOf(c.calleeUserId)) {
          if (d !== endpoint) send(d, { type: 'answered-elsewhere', callId });
        }
      },
      async decline(callId, reason) {
        await maybeFail('decline');
        const c = calls.get(callId);
        if (!c) return;
        send(c.caller, { type: reason === 'busy' ? 'busy' : 'declined', callId });
        if (reason === 'declined') {
          for (const d of devicesOf(c.calleeUserId)) {
            if (d !== endpoint) send(d, { type: 'answered-elsewhere', callId });
          }
        }
      },
      async cancel(callId) {
        await maybeFail('cancel');
        const c = calls.get(callId);
        if (!c) return;
        for (const d of devicesOf(c.calleeUserId)) send(d, { type: 'cancelled', callId });
      },
      async hangup(callId) {
        await maybeFail('hangup');
        const c = calls.get(callId);
        if (!c) return;
        const other = endpoint === c.caller ? c.answeredBy : c.caller;
        if (other) send(other, { type: 'hangup', callId });
      },
      subscribe(handler) {
        handlers.add(handler);
        return () => handlers.delete(handler);
      },
    };

    endpoints.add(endpoint);
    return endpoint;
  }

  return {
    connect,
    disconnect(e: MemoryEndpoint) {
      endpoints.delete(e);
    },
  };
}

// ---------------------------------------------------------------------------
// Fake transport: you decide when media connects, drops, or recovers.
// ---------------------------------------------------------------------------

export class FakeTransport implements CallTransport {
  connectInfo: TransportConnectInfo | null = null;
  connectCalls = 0;
  disconnectCalls = 0;
  private handlers = new Set<(e: TransportEvent) => void>();
  private pending: { resolve(r: { peerPresent: boolean }): void; reject(e: Error): void } | null = null;

  constructor(private opts: { autoConnect?: boolean; peerPresent?: boolean } = {}) {}

  connect(info: TransportConnectInfo): Promise<{ peerPresent: boolean }> {
    this.connectCalls++;
    this.connectInfo = info;
    if (this.opts.autoConnect) {
      return Promise.resolve({ peerPresent: this.opts.peerPresent ?? true });
    }
    return new Promise((resolve, reject) => {
      this.pending = { resolve, reject };
    });
  }

  resolveConnect(peerPresent = true): void {
    this.pending?.resolve({ peerPresent });
    this.pending = null;
  }

  rejectConnect(error = new Error('connect failed')): void {
    this.pending?.reject(error);
    this.pending = null;
  }

  async disconnect(): Promise<void> {
    this.disconnectCalls++;
  }

  subscribe(handler: (e: TransportEvent) => void): () => void {
    this.handlers.add(handler);
    return () => this.handlers.delete(handler);
  }

  emit(event: TransportEvent): void {
    this.handlers.forEach((h) => h(event));
  }
}
