# Native calling: CallKit and ConnectionService

This makes the phone ring when your app is closed, shows the system call screen, lets people answer from the lock screen, and puts the call in the OS's "call in progress" UI.

> **Read this first.** This part cannot be fully tested without **physical devices**, an Apple Developer account (VoIP push + the PushKit entitlement) and a Firebase project. The orchestration logic in `@princenedjoh/livecall-native-calling` is covered by automated tests against a fake CallKeep. The native wiring below is not, and the iOS Simulator cannot receive VoIP pushes. Budget real-device time.

## How it works

```
caller ──invite──► your server ──VoIP push (iOS) / FCM data (Android)──► closed app
                        │                                                  │
                        └──── also over WebSocket if the app is open       ▼
                                                                  system call screen
                                                                  (user taps Answer)
                                                                           │
   app starts → opens socket → server replays pending invites ──► plugin accepts → joins the call
```

Two rules shape the design:

1. **iOS requires every VoIP push to be shown as an incoming call**, immediately, or iOS kills your app and eventually stops delivering VoIP pushes. So the server only ever VoIP-pushes a *new call*, never a cancellation. If the caller hangs up while your app is waking, the app learns over its socket (or never sees the invite) and the plugin dismisses the ghost call as missed after `pushConfirmTimeoutMs` (15s default).
2. **CallKit identifies calls by UUID.** livecall maps any call id to a stable UUID with `callIdToUuid(callId)` (exported from `core`). The server puts it in the push as `uuid`; your native iOS push handler must report the call with **that** value so the native screen and the JS side agree.

## 1. JavaScript

```bash
npm i @princenedjoh/livecall-native-calling react-native-callkeep
```

```ts
// index.js: runs at app start, before React mounts
import { setupLiveCall } from '@princenedjoh/livecall-react-native';
import { createCallKeepNativeCalling, setupCallKeep, onlyWhenInBackground, parseIncomingCallPush } from '@princenedjoh/livecall-native-calling';
import { AudioSession } from '@livekit/react-native';

setupLiveCall();

// Metro has no top-level await in index.js, so don't await here; failures are reported, not fatal.
setupCallKeep({ appName: 'MyApp' /* , iosImageName: 'callkit-icon' */ }).catch((e) => console.warn('[callkeep setup]', e));

export const nativeCalling = createCallKeepNativeCalling({
  // Show the system screen only when the app isn't on screen; your in-app UI handles the foreground.
  shouldShowIncomingUi: onlyWhenInBackground,
  // CallKit owns the audio session: start LiveKit's only when CallKit activates it.
  audioSession: { start: () => AudioSession.startAudioSession(), stop: () => AudioSession.stopAudioSession() },
  onStartCallFromSystem: ({ handle }) => { /* the user tapped a contact in the Phone app's Recents */ },
  onError: (e) => console.warn('[native calling]', e),
});
```

```tsx
<CallProvider
  signaling={signaling}
  getCredentials={getCredentials}
  nativeOptions={{ manageAudioSession: false }}   {/* CallKit/ConnectionService own it */}
  plugins={[nativeCalling.plugin]}
>
```

Create `nativeCalling` **once at module scope**. It listens for native events from the moment it exists, which is how a lock-screen "Answer" that happens before React mounts is not lost.

Register push tokens with your server (it stores them in its `DeviceRegistry`):

```ts
// POST {baseUrl}/devices/register   { platform: 'ios'|'android', voipToken?, fcmToken? }
```

## 2. iOS

1. Xcode → your target → **Signing & Capabilities**: add **Push Notifications** and **Background Modes** (check *Voice over IP* and *Audio, AirPlay, and Picture in Picture*).
2. Add the camera and microphone usage strings to `Info.plist` (`NSMicrophoneUsageDescription`, `NSCameraUsageDescription`).
3. Install `react-native-callkeep` and a PushKit bridge (for example `react-native-voip-push-notification`) and follow **their** iOS setup. The key part is the PushKit delegate in `AppDelegate`: when a VoIP push arrives it must call CallKeep's `reportNewIncomingCall` **synchronously, in that delegate callback**, using the push's `uuid`, `handle`, `callerName` and `hasVideo`, and then forward the token/payload to JavaScript. Use their README for the exact Objective-C/Swift. [react-native-callkeep](https://github.com/react-native-webrtc/react-native-callkeep#ios)
4. In JS, forward the push so the plugin tracks it and can dismiss it if it goes stale:
   ```ts
   voipPush.addEventListener('notification', (n) => {
     const push = parseIncomingCallPush(n.getData?.() ?? n);
     if (push) nativeCalling.handleIncomingPush(push);
   });
   voipPush.addEventListener('register', (token) => registerVoipToken(token));
   ```
5. Server side, send APNs pushes with `apns-push-type: voip` and topic `<your.bundle.id>.voip`, via your own `PushSender` (see below).

## 3. Android

1. Follow `react-native-callkeep`'s Android setup (manifest permissions and the `VoiceConnectionService`). livecall configures it as **self-managed** so only your app's calls appear, never mixed into the carrier dialer. Android 13+ also needs the `POST_NOTIFICATIONS` permission.
2. Use Firebase Cloud Messaging. Send **data-only, high-priority** messages. A *notification* message would not run your code while the app is in the background.
3. Handle the message in a headless task:
   ```ts
   import messaging from '@react-native-firebase/messaging';
   messaging().setBackgroundMessageHandler(async (msg) => {
     const push = parseIncomingCallPush(msg.data);
     if (push) nativeCalling.handleIncomingPush(push);
   });
   ```
4. Request battery-optimisation exemptions where your target OEMs need them (Xiaomi, Oppo, Huawei and others aggressively kill background apps; this is outside any library's control).

## 4. Server push

Implement `PushSender` with your APNs and FCM clients (for example `@parse/node-apn` and `firebase-admin`) and wrap your realtime channel:

```ts
import { createPushNotifier, MemoryDeviceRegistry, toDataMessage, InvalidPushTokenError } from '@princenedjoh/livecall-server';

const notifier = createPushNotifier({
  realtime: yourWebSocketNotifier,
  devices,                                   // your DeviceRegistry
  sender: {
    sendVoip: (token, payload) => apns.send(token, payload),       // payload is a plain object
    sendData: (token, payload) => fcm.send({
      token,
      data: toDataMessage(payload),            // FCM data is strings only; this packs it as one JSON string
      android: { priority: 'high' },
    }),
  },
});
```

Throw `InvalidPushTokenError` from a sender when the provider says the token is dead and the device is unregistered automatically.

`createPushNotifier` sends iOS a VoIP push **only for new calls**, and sends Android additional data messages to dismiss a ringing notification when the call is cancelled, answered elsewhere, or ended.

## Checklist before shipping

- [ ] Ring a **killed** app on a real iPhone and a real Android phone; answer from the lock screen.
- [ ] Caller cancels while the app is still waking: no ghost ringing for more than ~15s.
- [ ] Decline from the lock screen: the caller sees "Declined".
- [ ] A call arrives during another call: the caller hears *busy*.
- [ ] Mute from the system UI and from your UI stay in sync.
- [ ] Bluetooth headset and speaker routing.
- [ ] Phone call (carrier) interrupting and resuming.
- [ ] Do Not Disturb: the call is recorded as missed rather than lost.
