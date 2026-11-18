# livecall

Voice and video calling for **React** and **React Native**, built on [LiveKit](https://livekit.io).

LiveKit gives you rooms. A *call* is more than a room: someone has to **ring**, the other person has to **answer, decline or miss it**, two devices shouldn't both pick up, the app has to cope with a dead network, a denied microphone, a late push and a cancelled call that arrives before its invite. livecall is that layer, with the same API on web and mobile.

> The package names (`@princenedjoh/livecall-*`) and the repo URL are placeholders. Rename before the first publish.

## What you get

| Package | What it is |
|---|---|
| [`core`](packages/core) | The call engine. State machine, signaling contract, `CallController`, HTTP/WebSocket client helpers. No React, no LiveKit. |
| [`livekit`](packages/livekit) | The LiveKit transport shared by web and mobile: joining, mute/camera, device switching, autoplay handling. |
| [`react`](packages/react) | `<CallProvider>` and hooks for the web: `useCall`, `useCallControls`, `useCallMedia`, `useCallTimer`, `useAudioOutput`, `useInputDevices`, plus `describeCall` for status text. |
| [`react-native`](packages/react-native) | The same hooks and provider for React Native, plus permissions, audio session and routing, `useSpeakerphone`, native video views. |
| [`native-calling`](packages/native-calling) | CallKit (iOS) and ConnectionService (Android) via `react-native-callkeep`: the phone rings when the app is closed. |
| [`server`](packages/server) | Backend: the call service, LiveKit token issuing (with the authorization check), push notifier, and a Fetch-API handler. |
| [`ui-web`](packages/ui-web) | Optional drop-in `<CallUI />`, themeable with CSS variables. |
| [`ui-native`](packages/ui-native) | Optional drop-in `<CallScreen />`. |

Everything is headless-first: the UI packages are optional and every piece of them can be replaced.

## How the pieces fit

```
 your app (web / RN)                         your backend
┌──────────────────────────┐   HTTP    ┌───────────────────────────────┐
│ CallProvider + hooks     │ ────────► │ createCallsHandler            │
│   CallController         │           │   CallService  (who may do    │
│   (state machine)        │ ◄──────── │   what, atomically)           │
│   LiveKitTransport       │ WebSocket │   Notifier  ──► push (APNs/   │
└────────────┬─────────────┘  events   │                  FCM)         │
             │ media                   │   createTokenIssuer           │
             ▼                         └───────────────┬───────────────┘
        LiveKit server ◄───── token (only for the two people on the call)
```

Ringing goes over **your** backend (LiveKit rooms can't ring someone who isn't in one). Media goes over **LiveKit**. The backend hands out a LiveKit token only to the two participants of a live call.

## Quick start: web

```bash
npm i @princenedjoh/livecall-react @princenedjoh/livecall-ui-web livekit-client
```

```tsx
import {
  createHttpSignaling,
  createTokenFetcher,
  websocketEvents,
} from '@princenedjoh/livecall-core';
import { CallProvider, useCall } from '@princenedjoh/livecall-react';
import { CallUI } from '@princenedjoh/livecall-ui-web';

// Create these once (module scope or useMemo). A new `signaling` object rebuilds the call engine.
const http = {
  baseUrl: 'https://api.example.com/calls',
  deviceId: getStableDeviceId(), // persist it (localStorage)
  getHeaders: async () => ({ authorization: `Bearer ${await getSessionToken()}` }),
};
const signaling = createHttpSignaling({
  ...http,
  events: websocketEvents({
    url: async () => `wss://api.example.com/events?token=${await getSessionToken()}&deviceId=${http.deviceId}`,
  }),
});
const getCredentials = createTokenFetcher(http);

export function App() {
  return (
    <CallProvider signaling={signaling} getCredentials={getCredentials}>
      <YourApp />
      <CallUI ringtoneSrc="/ring.mp3" />   {/* renders only while a call exists */}
    </CallProvider>
  );
}

function CallButton({ user }: { user: { id: string; name: string } }) {
  const { startCall } = useCall();
  return (
    <button onClick={() => startCall({ peer: user, media: 'video' }).catch(showError)}>
      Video call
    </button>
  );
}
```

Don't want the prebuilt screen? Skip `ui-web` and build your own from `useCall()`, `useCallControls()`, `useCallMedia()`, `useCallTimer()`, `describeCall()`, `<RemoteVideo />`, `<LocalVideo />` and `<CallAudio />`. (`<CallAudio />` is what makes the other person audible in a browser; the prebuilt UI includes it.)

## Quick start: React Native

```bash
npm i @princenedjoh/livecall-react-native @princenedjoh/livecall-ui-native \
      @livekit/react-native @livekit/react-native-webrtc livekit-client
```

```tsx
import { setupLiveCall, CallProvider } from '@princenedjoh/livecall-react-native';
import { CallScreen } from '@princenedjoh/livecall-ui-native';

setupLiveCall(); // in your index.js, before anything else

<CallProvider signaling={signaling} getCredentials={getCredentials}>
  <YourApp />
  <CallScreen />
</CallProvider>
```

Permissions, the iOS/Android audio session, speaker/earpiece routing and keep-awake are handled for you. For the native config (microphone/camera usage strings, the `@livekit/react-native` Expo/bare setup) follow [LiveKit's React Native guide](https://docs.livekit.io/home/quickstarts/react-native/).

## Ringing a closed app (CallKit / ConnectionService)

Add `native-calling` for the system call screen, lock-screen answering and call-in-progress status. It's an optional plugin on the provider. **It needs native setup on both platforms and real devices to test**: see [docs/native-calling.md](docs/native-calling.md).

## Backend

```bash
npm i @princenedjoh/livecall-server livekit-server-sdk
```

```ts
import {
  CallService, MemoryCallStore, createCallsHandler, createTokenIssuer,
} from '@princenedjoh/livecall-server';

const service = new CallService({
  store: new MemoryCallStore(),          // use a real database in production (see below)
  notifier,                              // delivers messages to a user's devices
  resolveParty: async (id) => ({ id, name: await lookupName(id) }),
});

export const handler = createCallsHandler({
  service,
  tokens: createTokenIssuer({ url: LIVEKIT_URL, apiKey: LIVEKIT_API_KEY, apiSecret: LIVEKIT_API_SECRET }),
  authenticate: async (req) => {
    const user = await verifySession(req);   // YOUR auth
    const deviceId = req.headers.get('x-livecall-device-id');
    return user && deviceId ? { userId: user.id, deviceId } : null;
  },
});

// Next.js: app/api/calls/[...path]/route.ts  ->  export const POST = handler;
```

`handler` is a plain `(Request) => Promise<Response>`, so it also drops into Hono, Cloudflare Workers, Deno, Bun, or Express via an adapter.

You provide two things:

- **`Notifier`**: how a message reaches a user's devices. A working WebSocket implementation is in [`examples/node-server`](examples/node-server) (run it: `LIVEKIT_URL=… LIVEKIT_API_KEY=… LIVEKIT_API_SECRET=… npm start -w livecall-example-node-server`). On serverless, use a hosted channel (Pusher, Ably, Firebase…) behind the same interface.
- **`CallStore` for production**: `MemoryCallStore` is for tests and single-process servers. A database implementation needs only `get`, `create` and an atomic `transition` (`UPDATE … WHERE id=? AND status IN (…)`). The atomicity is what stops two devices both answering one call.

Wire `service.pendingInvites(userId)` into your realtime channel so a device that connects *late* (an app woken by a push) is still rung for calls that are ringing. The example server does.

Optional: `service.sweep()` on a timer, and `service.forceEnd(callId)` from a LiveKit `room_finished` webhook, so crashed clients never leave anyone "busy".

## Edge cases it handles

The point of this library. Every one of these has a test.

**Signaling**
- Messages arriving late, duplicated, or out of order (a cancel that beats its own invite never rings).
- Stale invites (an expired push is reported as missed, never rung).
- Calling someone who is already on a call → the caller sees *busy*, the callee isn't disturbed.
- Two devices on one account: answering or declining on one stops the other; two devices accepting at the same instant → exactly one wins, server-side.
- A late "decline" from a device that didn't answer cannot kill the live call.
- A new call arriving while the "call ended" screen is still showing.

**Media**
- Microphone denied/blocked/missing: reported **before** the other person is rung, with a code the UI can act on. A camera refusal degrades to audio-only instead of failing.
- Joining aborted mid-flight (hang up while connecting): the late connection is torn down, nothing leaks.
- OS audio session fully configured **before** the first microphone capture; setup failure fails the call fast instead of connecting silently.
- Browser autoplay blocking, surfaced as `canPlayAudio` with a `startAudio()` to call from a click.
- Network drops: `reconnecting` state, a reconnect timeout, and the peer is told if you give up.
- The other person accepting but never appearing in the room; the peer leaving without a hangup signal; agents/recorders in the room are not mistaken for the peer.
- Each call gets its own transport, so a slow teardown can't touch the next call.

**Security (server)**
- A LiveKit token is issued only to the caller or callee of a live call, scoped to that one room, from the device that answered. A stranger with a call id gets a 403.
- Bounded request bodies, validated ids, no internal error details in responses.

**Native**
- Answering from the lock screen *before* the app finished starting (remembered, applied when the invite arrives).
- A pushed call whose invite never arrives is dismissed as missed (iOS requires every VoIP push to be shown, so a push can never be "cancelled" by another push).
- CallKit/ConnectionService end events echoing back, mute staying in sync both ways, the OS activating the audio session.

## Status: what is and isn't verified

**Automated (361 tests, all passing):** the state machine; the controller against an in-memory network with fake media; the LiveKit transport against a fake `Room`; React hooks and both UIs in jsdom; the server service and handler; the whole client↔server protocol, including over **real HTTP and WebSocket connections**; the native-calling plugin against a fake CallKeep; the built tarballs (ESM + CJS, types under Node16 resolution). Race tests were mutation-checked: breaking the guarded code makes them fail.

**Not verified here, so verify before you ship:**
- **Real LiveKit server and real browsers/phones.** Media is faked in tests. Do a real call on each platform you target.
- **CallKit, ConnectionService, PushKit and FCM.** These need physical devices and Apple/Firebase credentials. The orchestration is tested; the native wiring (see [docs/native-calling.md](docs/native-calling.md)) is yours to set up and test.
- **`ui-native`** is typechecked against React Native's real types but not render-tested.
- Safari/iOS WebKit quirks, Bluetooth routing, and Android OEM battery restrictions.

**Scope:** 1:1 calls. Group calls, screen sharing, end-to-end encryption wiring, call recording and call transfer are not included.

## Roadmap

Open work, known issues and the test plan for the next session are in [docs/ROADMAP.md](docs/ROADMAP.md).

## Development

```bash
npm install --legacy-peer-deps   # the React Native dev dependencies have loose peer ranges
npm run build                    # builds in dependency order
npm test
npm run typecheck
```
