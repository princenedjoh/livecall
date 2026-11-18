import { callIdToUuid, type CallMedia, type CallParty, type SignalMessage } from '@princenedjoh/livecall-core';
import type { Notifier } from './service';

export interface PushDevice {
  userId: string;
  deviceId: string;
  platform: 'ios' | 'android' | 'web';
  /** PushKit token (iOS). Required for ringing a closed iOS app. */
  voipToken?: string;
  /** FCM registration token (Android). */
  fcmToken?: string;
}

export interface DeviceRegistry {
  register(device: PushDevice): Promise<void>;
  unregister(userId: string, deviceId: string): Promise<void>;
  listForUser(userId: string): Promise<PushDevice[]>;
}

/** What the app receives. `uuid` is what CallKit / ConnectionService use for the call. */
export interface IncomingCallPushPayload {
  type: 'incoming-call';
  callId: string;
  uuid: string;
  from: CallParty;
  /** For the system call screen: who is calling. */
  handle: string;
  callerName: string;
  media: CallMedia;
  hasVideo: boolean;
  expiresAt?: number;
}

/** Sent to Android only: dismiss a ringing notification. Never sent to iOS (see `createPushNotifier`). */
export interface CallEndedPushPayload {
  type: 'call-ended';
  callId: string;
  uuid: string;
  reason: 'cancelled' | 'answered-elsewhere' | 'hangup';
}

export type PushPayload = IncomingCallPushPayload | CallEndedPushPayload;

/**
 * FCM `data` messages (and similar) only carry a flat map of strings. Use this to encode a payload for
 * them; the app reads it back with `parseIncomingCallPush` from @princenedjoh/livecall-native-calling.
 */
export function toDataMessage(payload: PushPayload): Record<string, string> {
  return { payload: JSON.stringify(payload) };
}

/** Throw this from a sender when the provider says the token is dead; the device is then unregistered. */
export class InvalidPushTokenError extends Error {
  constructor(message = 'Invalid push token') {
    super(message);
    this.name = 'InvalidPushTokenError';
  }
}

/**
 * Wraps your APNs and FCM clients. Implement with `@parse/node-apn` / `apns2` and `firebase-admin`.
 *
 * - `sendVoip`: APNs with `apns-push-type: voip` and topic `<bundle id>.voip`.
 * - `sendData`: FCM with `priority: high` and a *data-only* message (a notification message would
 *   not wake the app's code in the background).
 */
export interface PushSender {
  sendVoip(token: string, payload: IncomingCallPushPayload): Promise<void>;
  sendData(token: string, payload: PushPayload): Promise<void>;
}

export interface PushNotifierOptions {
  /** Delivers to devices that are connected right now (websocket, SSE...). Optional. */
  realtime?: Notifier;
  devices: DeviceRegistry;
  sender: PushSender;
  onError?(error: unknown, device?: PushDevice): void;
}

type Target = { onlyDeviceId?: string; excludeDeviceId?: string };

const wanted = (d: PushDevice, t?: Target) =>
  (!t?.onlyDeviceId || d.deviceId === t.onlyDeviceId) && (!t?.excludeDeviceId || d.deviceId !== t.excludeDeviceId);

/**
 * A Notifier that also wakes closed apps.
 *
 * iOS rule that shapes this: every VoIP push MUST be shown to the user as an incoming call or
 * iOS terminates the app and eventually stops delivering VoIP pushes. So iOS devices only ever get
 * a VoIP push for a *new call*. Cancellations reach a woken app over its signaling connection, and
 * the client dismisses a call whose invite never arrives (see `pushConfirmTimeoutMs` in
 * @princenedjoh/livecall-native-calling).
 */
export function createPushNotifier(options: PushNotifierOptions): Notifier {
  const { devices, sender, realtime } = options;

  return {
    async notify(userId, message: SignalMessage, target) {
      const tasks: Array<Promise<unknown>> = [];
      if (realtime) tasks.push(realtime.notify(userId, message, target));

      const isInvite = message.type === 'invite';
      const endedReason =
        message.type === 'cancelled' ? 'cancelled'
        : message.type === 'answered-elsewhere' ? 'answered-elsewhere'
        : message.type === 'hangup' ? 'hangup'
        : null;

      if (isInvite || endedReason) {
        const list = (await devices.listForUser(userId)).filter((d) => wanted(d, target));
        for (const d of list) tasks.push(pushTo(d, message, endedReason));
      }

      const results = await Promise.allSettled(tasks);
      const failed = results.find((r) => r.status === 'rejected') as PromiseRejectedResult | undefined;
      // The realtime channel is the only failure worth surfacing to the service; push failures are logged.
      if (realtime && results[0]?.status === 'rejected') throw (results[0] as PromiseRejectedResult).reason;
      if (failed) options.onError?.(failed.reason);
    },
  };

  async function pushTo(d: PushDevice, message: SignalMessage, endedReason: CallEndedPushPayload['reason'] | null) {
    try {
      if (message.type === 'invite') {
        const payload: IncomingCallPushPayload = {
          type: 'incoming-call',
          callId: message.callId,
          uuid: callIdToUuid(message.callId),
          from: message.from,
          handle: message.from.id,
          callerName: message.from.name ?? message.from.id,
          media: message.media,
          hasVideo: message.media === 'video',
          expiresAt: message.expiresAt,
        };
        if (d.platform === 'ios' && d.voipToken) await sender.sendVoip(d.voipToken, payload);
        else if (d.platform === 'android' && d.fcmToken) await sender.sendData(d.fcmToken, payload);
      } else if (endedReason && d.platform === 'android' && d.fcmToken) {
        await sender.sendData(d.fcmToken, {
          type: 'call-ended',
          callId: message.callId,
          uuid: callIdToUuid(message.callId),
          reason: endedReason,
        });
      }
    } catch (e) {
      if (e instanceof InvalidPushTokenError) await devices.unregister(d.userId, d.deviceId).catch(() => undefined);
      options.onError?.(e, d);
    }
  }
}

/** In-memory registry for tests and single-process servers. */
export class MemoryDeviceRegistry implements DeviceRegistry {
  private readonly byUser = new Map<string, Map<string, PushDevice>>();

  async register(device: PushDevice) {
    if (!this.byUser.has(device.userId)) this.byUser.set(device.userId, new Map());
    this.byUser.get(device.userId)!.set(device.deviceId, { ...device });
  }

  async unregister(userId: string, deviceId: string) {
    this.byUser.get(userId)?.delete(deviceId);
  }

  async listForUser(userId: string) {
    return [...(this.byUser.get(userId)?.values() ?? [])];
  }
}
