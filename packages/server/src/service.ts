import type { CallMedia, CallParty, SignalMessage } from '@princenedjoh/livecall-core';

export type CallServiceErrorCode =
  | 'bad-request'
  | 'forbidden'
  | 'not-found'
  | 'conflict'
  | 'gone';

export const HTTP_STATUS: Record<CallServiceErrorCode, number> = {
  'bad-request': 400,
  forbidden: 403,
  'not-found': 404,
  conflict: 409,
  gone: 410,
};

export class CallServiceError extends Error {
  constructor(
    readonly code: CallServiceErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'CallServiceError';
  }
}

/** The authenticated caller of an operation. `deviceId` tells a user's phone from their laptop. */
export interface Actor {
  userId: string;
  deviceId: string;
}

export type StoredStatus = 'ringing' | 'accepted' | 'ended';

export interface CallRecord {
  id: string;
  callerId: string;
  callerDeviceId: string;
  calleeId: string;
  media: CallMedia;
  status: StoredStatus;
  createdAt: number;
  /** Ringing stops being valid after this. */
  expiresAt: number;
  acceptedAt: number | null;
  answeredDeviceId: string | null;
  endedAt: number | null;
  endReason: string | null;
}

export interface CallStore {
  get(id: string): Promise<CallRecord | null>;
  /** Insert a new call. Returns false (and stores nothing) if the id already exists. */
  create(record: CallRecord): Promise<boolean>;
  /**
   * Atomically apply `patch` only if the call's current status is one of `from`;
   * returns the updated record, or null if the status did not match (someone else got there first).
   * In SQL this is `UPDATE ... WHERE id = ? AND status IN (...)`. Atomicity is what stops two
   * devices from both answering the same call.
   */
  transition(id: string, from: StoredStatus[], patch: Partial<CallRecord>): Promise<CallRecord | null>;
  /** A call this user is currently part of that has not ended. May include stale ones; the service checks. */
  findOpenForUser(userId: string): Promise<CallRecord[]>;
  /** Ringing calls whose ring time ran out. Used by `sweep()`. */
  findRingingExpired(now: number): Promise<CallRecord[]>;
}

export interface Notifier {
  /**
   * Deliver `message` to the user's connected devices (websocket, SSE...) and/or push it.
   * `onlyDeviceId` / `excludeDeviceId` narrow the devices for multi-device accounts.
   */
  notify(
    userId: string,
    message: SignalMessage,
    target?: { onlyDeviceId?: string; excludeDeviceId?: string },
  ): Promise<void>;
}

export interface CallServiceOptions {
  store: CallStore;
  notifier: Notifier;
  /** Name/avatar shown on the callee's incoming-call screen. Default: just the id. */
  resolveParty?(userId: string): Promise<CallParty>;
  /** Default 45s. */
  ringTimeoutMs?: number;
  /** Safety net so a crashed client cannot leave users "busy" forever. Default 4h. */
  maxCallDurationMs?: number;
  now?(): number;
  generateId?(): string;
  /** Notifier failures never fail a request; they land here. */
  onError?(error: unknown): void;
}

const ID_RE = /^[A-Za-z0-9_-]{8,128}$/;
const USER_ID_RE = /^.{1,256}$/s;

export interface InviteResult {
  callId: string;
  /** `busy`: the callee is already in a call and the caller was told. */
  status: 'ringing' | 'busy';
}

export class CallService {
  private readonly ringTimeoutMs: number;
  private readonly maxCallDurationMs: number;
  private readonly now: () => number;
  private readonly generateId: () => string;

  constructor(private readonly o: CallServiceOptions) {
    this.ringTimeoutMs = o.ringTimeoutMs ?? 45_000;
    this.maxCallDurationMs = o.maxCallDurationMs ?? 4 * 3_600_000;
    this.now = o.now ?? Date.now;
    this.generateId = o.generateId ?? (() => globalThis.crypto.randomUUID());
  }

  async invite(
    actor: Actor,
    input: { to: string; media: CallMedia; callId?: string },
  ): Promise<InviteResult> {
    if (!USER_ID_RE.test(input.to ?? '')) throw new CallServiceError('bad-request', '`to` is required');
    if (input.media !== 'audio' && input.media !== 'video') {
      throw new CallServiceError('bad-request', '`media` must be "audio" or "video"');
    }
    if (input.to === actor.userId) throw new CallServiceError('bad-request', 'You cannot call yourself');
    if (input.callId !== undefined && !ID_RE.test(input.callId)) {
      throw new CallServiceError('bad-request', '`callId` must be 8-128 characters of A-Z a-z 0-9 _ -');
    }
    const callId = input.callId ?? this.generateId();
    if (await this.o.store.get(callId)) throw new CallServiceError('conflict', 'That callId is already in use');

    if (await this.openCallOf(actor.userId)) {
      throw new CallServiceError('conflict', 'You are already in a call');
    }

    const t = this.now();
    const record: CallRecord = {
      id: callId,
      callerId: actor.userId,
      callerDeviceId: actor.deviceId,
      calleeId: input.to,
      media: input.media,
      status: 'ringing',
      createdAt: t,
      expiresAt: t + this.ringTimeoutMs,
      acceptedAt: null,
      answeredDeviceId: null,
      endedAt: null,
      endReason: null,
    };

    const busy = !!(await this.openCallOf(input.to));
    const created = await this.o.store.create(
      busy ? { ...record, status: 'ended', endedAt: t, endReason: 'busy' } : record,
    );
    if (!created) throw new CallServiceError('conflict', 'That callId is already in use');
    if (busy) {
      await this.send(actor.userId, { type: 'busy', callId }, { onlyDeviceId: actor.deviceId });
      return { callId, status: 'busy' };
    }
    const from = await this.party(actor.userId);
    await this.send(input.to, {
      type: 'invite',
      callId,
      from,
      media: input.media,
      expiresAt: record.expiresAt,
    });
    return { callId, status: 'ringing' };
  }

  async accept(actor: Actor, callId: string): Promise<void> {
    const rec = await this.mustGet(callId);
    if (actor.userId !== rec.calleeId) throw new CallServiceError('forbidden', 'Only the callee can accept');

    // Retrying the same accept from the same device is fine.
    if (rec.status === 'accepted' && rec.answeredDeviceId === actor.deviceId) return;
    if (!this.isRinging(rec)) {
      throw new CallServiceError('gone', rec.status === 'accepted' ? 'Answered on another device' : 'This call has ended');
    }

    const won = await this.o.store.transition(callId, ['ringing'], {
      status: 'accepted',
      acceptedAt: this.now(),
      answeredDeviceId: actor.deviceId,
    });
    if (!won) {
      // Lost a race with another device, or with a cancel. A retry from the winner is fine.
      const now = await this.o.store.get(callId);
      if (now?.status === 'accepted' && now.answeredDeviceId === actor.deviceId) return;
      throw new CallServiceError('gone', now?.status === 'accepted' ? 'Answered on another device' : 'This call has ended');
    }
    await this.send(rec.callerId, { type: 'accepted', callId }, { onlyDeviceId: rec.callerDeviceId });
    await this.send(rec.calleeId, { type: 'answered-elsewhere', callId }, { excludeDeviceId: actor.deviceId });
  }

  async decline(actor: Actor, callId: string, reason: 'declined' | 'busy' = 'declined'): Promise<void> {
    const rec = await this.mustGet(callId);
    if (actor.userId !== rec.calleeId) throw new CallServiceError('forbidden', 'Only the callee can decline');
    if (rec.status === 'ended') return; // retry / race
    if (rec.status === 'accepted') {
      // Only the device that answered may end it. A late decline from another device must not kill the call.
      return rec.answeredDeviceId === actor.deviceId ? this.hangup(actor, callId) : undefined;
    }

    if (!(await this.end(rec, reason === 'busy' ? 'busy' : 'declined'))) return this.afterLostRace(actor, callId);
    await this.send(rec.callerId, { type: reason === 'busy' ? 'busy' : 'declined', callId }, { onlyDeviceId: rec.callerDeviceId });
    await this.send(rec.calleeId, { type: 'answered-elsewhere', callId }, { excludeDeviceId: actor.deviceId });
  }

  async cancel(actor: Actor, callId: string): Promise<void> {
    const rec = await this.mustGet(callId);
    if (actor.userId !== rec.callerId) throw new CallServiceError('forbidden', 'Only the caller can cancel');
    if (rec.status === 'ended') return;
    if (rec.status === 'accepted') return this.hangup(actor, callId); // the callee answered just as we gave up

    if (!(await this.end(rec, 'cancelled'))) return this.afterLostRace(actor, callId);
    await this.send(rec.calleeId, { type: 'cancelled', callId });
  }

  async hangup(actor: Actor, callId: string): Promise<void> {
    const rec = await this.mustGet(callId);
    const isCaller = actor.userId === rec.callerId;
    if (!isCaller && actor.userId !== rec.calleeId) throw new CallServiceError('forbidden', 'Not your call');
    if (rec.status === 'ended') return;
    if (rec.status === 'ringing') return isCaller ? this.cancel(actor, callId) : this.decline(actor, callId);

    if (!(await this.end(rec, isCaller ? 'caller-hangup' : 'callee-hangup'))) return; // already ended by the other side
    if (isCaller) {
      await this.send(rec.calleeId, { type: 'hangup', callId }, rec.answeredDeviceId ? { onlyDeviceId: rec.answeredDeviceId } : undefined);
    } else {
      await this.send(rec.callerId, { type: 'hangup', callId }, { onlyDeviceId: rec.callerDeviceId });
    }
  }

  /**
   * Is this actor allowed to join the call's media room right now? Returns the call if so.
   * This is the gate in front of LiveKit tokens: without it, anyone with a call id could listen in.
   */
  async authorizeJoin(actor: Actor, callId: string): Promise<CallRecord> {
    const rec = await this.mustGet(callId);
    const isCaller = actor.userId === rec.callerId;
    if (!isCaller && actor.userId !== rec.calleeId) throw new CallServiceError('forbidden', 'Not your call');
    // The callee asks for a token while their "accept" is still in flight, so ringing is allowed.
    const live = rec.status === 'accepted' ? !this.isOverdue(rec) : this.isRinging(rec);
    if (!live) throw new CallServiceError('gone', 'This call has ended');
    if (!isCaller && rec.answeredDeviceId && rec.answeredDeviceId !== actor.deviceId) {
      throw new CallServiceError('forbidden', 'This call was answered on another device');
    }
    return rec;
  }

  /**
   * Invites still ringing for this user. Replay them when a device (re)connects its realtime channel:
   * a device woken by a push connects *after* the invite was sent and would otherwise never see it.
   */
  async pendingInvites(userId: string): Promise<SignalMessage[]> {
    const open = await this.o.store.findOpenForUser(userId);
    const out: SignalMessage[] = [];
    for (const rec of open) {
      if (rec.calleeId !== userId || !this.isRinging(rec)) continue;
      out.push({
        type: 'invite',
        callId: rec.id,
        from: await this.party(rec.callerId),
        media: rec.media,
        expiresAt: rec.expiresAt,
      });
    }
    return out;
  }

  /** For LiveKit webhooks (room_finished, participant_left): end a call the clients failed to end. */
  async forceEnd(callId: string, reason = 'room-closed'): Promise<void> {
    const rec = await this.o.store.get(callId);
    if (!rec || rec.status === 'ended') return;
    if (!(await this.end(rec, reason))) return;
    await this.send(rec.callerId, { type: 'hangup', callId });
    await this.send(rec.calleeId, { type: 'hangup', callId });
  }

  /** Run periodically (cron): stops ringing on callee devices whose invite expired. */
  async sweep(): Promise<number> {
    const expired = await this.o.store.findRingingExpired(this.now());
    for (const rec of expired) {
      if (await this.end(rec, 'missed')) await this.send(rec.calleeId, { type: 'cancelled', callId: rec.id });
    }
    return expired.length;
  }

  // ---- helpers ----

  private async mustGet(callId: string): Promise<CallRecord> {
    const rec = await this.o.store.get(callId);
    if (!rec) throw new CallServiceError('not-found', 'No such call');
    return rec;
  }

  private isRinging(rec: CallRecord): boolean {
    return rec.status === 'ringing' && rec.expiresAt > this.now();
  }

  private isOverdue(rec: CallRecord): boolean {
    return (rec.acceptedAt ?? rec.createdAt) + this.maxCallDurationMs <= this.now();
  }

  private isOpen(rec: CallRecord): boolean {
    if (rec.status === 'ringing') return this.isRinging(rec);
    if (rec.status === 'accepted') return !this.isOverdue(rec);
    return false;
  }

  private async openCallOf(userId: string): Promise<CallRecord | null> {
    const recs = await this.o.store.findOpenForUser(userId);
    return recs.find((r) => this.isOpen(r)) ?? null;
  }

  /** True if this call ended the call; false if it was already ended or changed by someone else first. */
  private async end(rec: CallRecord, reason: string): Promise<boolean> {
    const done = await this.o.store.transition(rec.id, ['ringing', 'accepted'], {
      status: 'ended',
      endedAt: this.now(),
      endReason: reason,
    });
    return done !== null;
  }

  /** A cancel/decline lost a race: if the call was answered in the meantime, it becomes a hangup. */
  private async afterLostRace(actor: Actor, callId: string): Promise<void> {
    const now = await this.o.store.get(callId);
    if (now?.status !== 'accepted') return;
    const isCaller = actor.userId === now.callerId;
    if (isCaller || now.answeredDeviceId === actor.deviceId) return this.hangup(actor, callId);
  }

  private async party(userId: string): Promise<CallParty> {
    try {
      return (await this.o.resolveParty?.(userId)) ?? { id: userId };
    } catch (e) {
      this.o.onError?.(e);
      return { id: userId };
    }
  }

  private async send(
    userId: string,
    message: SignalMessage,
    target?: { onlyDeviceId?: string; excludeDeviceId?: string },
  ): Promise<void> {
    try {
      await this.o.notifier.notify(userId, message, target);
    } catch (e) {
      this.o.onError?.(e);
    }
  }
}

/** In-memory store for tests and single-process servers. Use a real database in production. */
export class MemoryCallStore implements CallStore {
  private readonly calls = new Map<string, CallRecord>();
  /** How long ended calls are kept so late retries still resolve. */
  constructor(private readonly retainEndedMs = 10 * 60_000, private readonly now: () => number = Date.now) {}

  async get(id: string) {
    return this.calls.get(id) ?? null;
  }

  async create(record: CallRecord) {
    if (this.calls.has(record.id)) return false;
    this.calls.set(record.id, { ...record });
    this.purge();
    return true;
  }

  async transition(id: string, from: StoredStatus[], patch: Partial<CallRecord>) {
    // No await between the check and the write, so this is atomic on a single thread.
    const cur = this.calls.get(id);
    if (!cur || !from.includes(cur.status)) return null;
    const next = { ...cur, ...patch };
    this.calls.set(id, next);
    return { ...next };
  }

  async findOpenForUser(userId: string) {
    return [...this.calls.values()].filter(
      (r) => r.status !== 'ended' && (r.callerId === userId || r.calleeId === userId),
    );
  }

  async findRingingExpired(now: number) {
    return [...this.calls.values()].filter((r) => r.status === 'ringing' && r.expiresAt <= now);
  }

  private purge() {
    const cutoff = this.now() - this.retainEndedMs;
    for (const [id, r] of this.calls) if (r.status === 'ended' && (r.endedAt ?? 0) < cutoff) this.calls.delete(id);
  }
}
