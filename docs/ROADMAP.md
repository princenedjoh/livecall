# Roadmap, open work and test plan

Where the project stands and what to do next. Written at the end of the first build session (2026-11-18) so work can resume cold.

**State:** all 8 packages plus `examples/node-server` build; 361 automated tests pass; typecheck is clean; the built tarballs install and run (ESM + CJS). Nothing has been published to npm. **No real call has ever been made**: media is faked in every test.

Legend: 🔴 do before any public release · 🟡 should do soon · 🟢 later / nice to have

---

## 1. Real-world verification (the biggest gap)

Everything below is unverified because it needs real LiveKit, browsers or devices.

### Web
- [ ] 🔴 One real call on Chrome ↔ Chrome using a LiveKit Cloud project (audio, then video).
- [ ] 🔴 Safari (macOS + iOS) and Firefox: autoplay blocking (`canPlayAudio` / `startAudio`), device pickers, `setSinkId` absence on Safari/Firefox (speaker selection should degrade gracefully).
- [ ] 🔴 Permission flows in real browsers: first prompt, "block" then retry, insecure `http://` origin (`navigator.mediaDevices` undefined → `unavailable`).
- [ ] 🟡 Tab backgrounding / laptop sleep during a call; network switch Wi-Fi ↔ cellular (watch `reconnecting` → recover/timeout).
- [ ] 🟡 Browser E2E suite (Playwright with fake media devices: `--use-fake-device-for-media-stream`).

### React Native
- [ ] 🔴 One real call iOS ↔ Android with `@livekit/react-native`. Confirm audio session ordering (configure → start before first mic capture) and that the `prepare` gate in `LiveKitTransport` is enough.
- [ ] 🔴 Android runtime permissions flow, including `never_ask_again` → `blocked` → `openAppSettings()`.
- [ ] 🟡 Speaker/earpiece/Bluetooth routing on both platforms. iOS only exposes `default` / `force_speaker`; there's no route-change event, so `useSpeakerphone` can be stale if the user plugs in headphones.
- [ ] 🟡 Render-test or manually test `ui-native` `CallScreen` (only typechecked so far). Check safe-area `insets`, emoji glyph icons on both OSes (replace with real icons).
- [ ] 🟡 Verify adaptive-stream behaviour with the (upstream-deprecated) `VideoView`.
- [ ] 🟡 Expo: dev build + config plugin setup documented and tried. Expo Go can't run WebRTC.

### Native calling (CallKit / ConnectionService / push)
Follow the checklist at the bottom of [native-calling.md](native-calling.md). Highlights:
- [ ] 🔴 Ring a **killed** iPhone via VoIP push; answer from lock screen; confirm the audio session is activated by CallKit and LiveKit starts it in `didActivateAudioSession`.
- [ ] 🔴 Same on Android (FCM data message → headless task → `handleIncomingPush`), including Android 14 foreground-service-type `microphone` requirements for a call that continues in the background.
- [ ] 🔴 Confirm the exact `AppDelegate` PushKit code works with the `uuid` from our payload (`callIdToUuid`).
- [ ] 🟡 Ghost-call dismissal: caller cancels while the app is waking; confirm ~15s `pushConfirmTimeoutMs` feels right.
- [ ] 🟡 OEM battery restrictions (Xiaomi / Oppo / Huawei / Samsung) killing the app.
- [ ] 🟡 Carrier call interrupting and resuming a livecall call; Do Not Disturb behaviour.

### Server
- [ ] 🔴 Run `examples/node-server` against a real LiveKit project and make real calls through it.
- [ ] 🟡 Load / abuse testing of the token route (rate limiting does not exist yet, see below).

---

## 2. Known issues and risks (found while building, not yet fixed)

- 🔴 **In-app Accept while the system call screen is showing (iOS).** If `shouldShowIncomingUi` returns true (the default is "always") and the user accepts through *your* UI instead of the system screen, the plugin does not tell CallKit the call was answered, so the native screen can stay in the ringing state. Mitigation today: docs recommend `shouldShowIncomingUi: onlyWhenInBackground`. Proper fix: answer the CallKit call when `accept()` is called in-app (verify what `RNCallKeep.answerIncomingCall` does on iOS) and add a test.
- 🟡 **No WebSocket heartbeat.** `websocketEvents` reconnects on close/error but cannot detect a half-open socket (NAT drop without a FIN). Add ping/pong or a server heartbeat + client watchdog.
- 🟡 **Only invites are replayed on reconnect.** A `hangup`/`cancelled` sent while a device was disconnected is lost. The call still ends via LiveKit `peer-left`/room events, or `pushConfirmTimeoutMs` for ghost calls, but a server-side "recent terminal events" replay would be more deterministic.
- 🟡 **`MemoryCallStore` / `MemoryDeviceRegistry` only.** Need a reference SQL (Postgres) or Redis implementation of `CallStore` with the atomic `transition` (`UPDATE … WHERE status IN (…)`), and a test suite any implementation can run (a shared "store contract" test).
- 🟡 **No rate limiting** on `/calls/invite` and `/calls/:id/token`. Add per-user limits (and document that the host app must add them for serverless).
- 🟡 **No LiveKit webhook route.** `service.forceEnd(callId)` exists, but nothing verifies and routes `room_finished` / `participant_left` webhooks into it.
- 🟡 **`ui-web` accessibility:** `aria-modal` is set but there is no focus trap, and Escape does nothing. Add a focus trap and keyboard handling, and respect `prefers-reduced-motion` further.
- 🟡 **Peer identity = user id.** The token identity is `userId`. If the same user is in a room twice (should be prevented by the answering-device check), LiveKit kicks the older connection. Re-check for reconnect-after-app-restart on the same device.
- 🟢 `Notifier` errors for the *caller's* device (e.g. `accepted` never delivered) leave the caller ringing until the 45s timeout. Acceptable, but a delivery-ack could shorten it.
- 🟢 Audio → video upgrade mid-call works through the camera toggle, but there's no UI affordance or peer notification beyond the track appearing.

---

## 3. Not built (out of scope for v0.1)

- 🟡 Group calls (the controller and state machine are strictly 1:1; rooms with many participants need a different model).
- 🟡 Screen sharing.
- 🟡 Picture-in-picture (web and iOS).
- 🟢 End-to-end encryption wiring (`@livekit/react-native` has `RNKeyProvider`).
- 🟢 Call recording, transfer, hold, DTMF.
- 🟢 Real icon set for `ui-native`; dark/light theme presets; more locales (labels are overridable but only English ships).
- 🟢 Noise suppression / Krisp, background blur.

---

## 4. Release readiness

- [ ] 🔴 **Pick the real package name/scope** and replace the placeholders: `@princenedjoh/livecall-*` and `github.com/princenedjoh/livecall` appear in every `package.json`, the README, and the workflows. Check npm availability first (see the staged-publishing and similar-name rejections in your other packages).
- [ ] 🔴 Configure **npm Trusted Publishing** for each package (the `release.yml` workflow uses OIDC + provenance; no `NPM_TOKEN`).
- [ ] 🔴 Confirm the first **GitHub Actions run is green** (`npm ci --legacy-peer-deps` against the committed lockfile, Node 20 and 22). It has never run.
- [ ] 🟡 Remove the need for `--legacy-peer-deps`: tighten the peer ranges of the React Native dev dependencies so a plain `npm install` works.
- [ ] 🟡 Run `npm audit` and triage (warnings were reported on install; they were not looked at). Likely dev-dependency only.
- [ ] 🟡 Run a types-correctness check (`@arethetypeswrong/cli`) on the packed tarballs. It was skipped because the sandbox blocked the one-off download. A manual Node16 check of ESM and CJS consumers passed.
- [ ] 🟡 Consumers need TypeScript ≥ 5.7 when `skipLibCheck` is off, because `livekit-client`'s own types require it. Mention in the README.
- [ ] 🟡 Add `CHANGELOG.md`, a versioning tool (Changesets), `CONTRIBUTING.md`, issue/PR templates, a security policy.
- [ ] 🟡 Add a test-coverage report to CI.
- [ ] 🟢 Decide per-package READMEs (each npm page currently shows no README; the root README is the only doc).
- [ ] 🟢 API reference docs (generated from TSDoc) and a "recipes" page (custom UI, custom signaling over Pusher/Ably/Firebase, Next.js route handler, Express adapter).

---

## 5. Demo (next planned task)

Discussed but not started. Plan:
1. `examples/web-demo`: a small React app using `<CallProvider>` + `<CallUI />` against `examples/node-server`. Pick a name, share a link, the other person rings you.
2. Host the demo server on a Node-capable host (Fly / Railway); serverless can't hold the WebSocket channel (or switch the channel to SSE).
3. Guard the public token endpoint: per-IP rate limits, short max call duration (~5 min), disposable names, a dedicated LiveKit project with a spending cap, secrets only in the host's environment.
4. React Native: no live link (Expo Go can't run WebRTC). Record a short screen capture from real phones for the README instead.
5. Add a "Try it" section to the README linking the live demo plus a one-command local run.

Doing the demo is also the quickest route to the first real call (section 1).

---

## 6. Dev environment notes

- `pnpm` on the author's machine is a broken corepack shim; the repo uses **npm workspaces**.
- Install with `npm install --legacy-peer-deps`.
- `npm run build` builds in dependency order (core → livekit → react → react-native → …). A stale `dist` in a dependency causes confusing typecheck errors in dependents; rebuild first.
- Tests resolve workspace packages to **source** via aliases in `vitest.config.ts`, so tests don't need a build, but typecheck does.
- `packages/native-calling` tests import `../src/plugin` and `../src/callkeep` directly, because the package index pulls in `react-native`, which Vite can't parse (Flow syntax).
- `callIdToUuid` output is pinned by an inline snapshot. Changing it breaks deployed native code; don't.
