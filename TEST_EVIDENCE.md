# TEST EVIDENCE — AI Voice Bridge

Updated: 2026-12-08 · Branch `rd/gemini-backend`.

**Test categories used below:**

- **[UNIT]** Pure logic, no I/O.
- **[MOCK]** Automated, AI provider HTTP mocked.
- **[EMU-BROWSER]** Real headless Chromium 1243 with a fake microphone fed a synthetic speech-like WAV; real PWA build; real Netlify function handlers. Only the Gemini HTTP API is mocked.
- **[ANDROID-UNIT]** JVM unit tests of the Android app's logic.
- **[BUILD]** Compiles, lints and packages.
- **[LIVE]** Real AI provider: **none performed** (BLOCKERS B1).
- **[DEVICE]** Physical Samsung and headset: **none performed** (BLOCKERS B3).
- **Emulator:** no Android emulator tests were run.

## 1. Baseline at takeover (independently verified)
- `rd/gemini-backend` was 51 commits ahead of `feature/ai-turn-translation` and 0 behind.
- Last CI run 47776036162: success.
- Local `node --test` on the baseline: **33/33 passed**.
- Defects found in the code at takeover:
  - `OPENAI_API_KEY` was required even with Gemini selected.
  - Speech was OpenAI-only.
  - The Gemini call had no timeout.
  - All upstream errors became 502 (no 429 handling).
  - No state machine and no native Android code (only two pure policy files).

## 2. Node suites — `node --test tests/*.test.mjs` (Node 22.23.5): **57/57 pass**

| File | Category | Tests | Covers |
|---|---|---|---|
| `gemini-translation.test.mjs` | MOCK | 26 | 4 fixed directions (en↔ar, en↔fil); 4 auto-detect cases; outside-pair language; silence; invalid pair; context bounded and non-instructional; missing/invalid config makes no network call; 429 with Retry-After; 401/404/5xx/418 mapping with no upstream detail leaked; timeout; caller cancel; network failure; empty/malformed/blocked/non-string/unreadable output; thought-part filtering |
| `gemini-speech.test.mjs` | MOCK | 6 | AUDIO modality and voice request shape; key only in header; PCM→WAV header fields; rate parsed from MIME; no double-wrapping; empty/missing/truncated/unsupported audio; config validation; 429; timeout |
| `translate-turn.test.mjs` | MOCK | 18 | **Gemini + device speech: 1 call, zero OpenAI calls**; Gemini + Gemini speech: WAV, zero OpenAI calls; legacy Gemini + OpenAI-key path keeps OpenAI speech; legacy OpenAI-only path; 4 directions; auto-detect with context; deferred speech then `synthesize-speech`; guards (405/403/401/400, malformed JSON) with zero provider calls; 7 misconfiguration cases → 503 naming the variable, never the secret; config hidden from unauthenticated callers; 429 passthrough; 504 timeout within 3 s; 503 network; 422 no speech; 502 malformed/empty translation; speech failure, empty audio and speech timeout keep the text with `speechError`; `synthesize-speech` device/validation/OpenAI; health (POST only, no secrets, no provider calls); defaults never select a paid voice |
| `conversation-machine.test.mjs` | UNIT | 6 | All **224** state×event×mode combinations against an independently written spec; 50-turn loop; manual mode; stale-work detection; error/recovery; listener isolation |
| `pwa-build.test.mjs` | BUILD | 1 | Netlify build command emits manifest, valid 192/512 PNG icons and all app files |

## 3. Browser conversation suite — `npm run test:e2e`: **17/17 pass** (run 2026-12-08 in this environment)

| Scenario | Result | Key assertions |
|---|---|---|
| 10 consecutive hands-free turns, auto-detect, Gemini server voice (real WAV playback) | PASS | Exact path `LISTENING>(PROCESSING>TRANSLATING>SPEAKING>LISTENING)×10`; AR/EN alternation; one provider request per turn; max 1 in flight; context carries turns n−4…n−1 only; **mic never live when SPEAKING starts**; mic released after End |
| **50 consecutive** hands-free turns, device voice | PASS | 50 clean cycles; every utterance spoken with the mic closed; Arabic voice selected from an `ar_SA` locale; zero server TTS calls; history bounded |
| Rate limit (429, Retry-After 1) | PASS | Transparent single retry; never enters ERROR |
| Network interruption (browser offline) | PASS | LISTENING → RECOVERY with the mic released; stays paused while offline; resumes and completes the next turn when online |
| Stop during translation (slow provider) | PASS | Request aborted; late response neither shown nor spoken; mic off |
| Double/triple-tap Start | PASS | One live mic; max 1 request in flight |
| Playback failure | PASS | `SPEAKING>ERROR>RECOVERY>LISTENING` automatically (hands-free) |
| Server voice failure (TTS HTTP 500) | PASS | Falls back to device voice; turn completes |
| Undecodable server audio | PASS | Real Chromium decode error → ERROR → recovers |
| No recognised speech (422) | PASS | Returns to LISTENING without speaking |
| Malformed AI output | PASS | `TRANSLATING>ERROR>RECOVERY>LISTENING` (**this test found a defect**, now fixed) |
| Rejected provider credentials (403 upstream) | PASS | ERROR with "credentials were rejected"; **no automatic retry loop** (1 request) |
| Wrong access code | PASS | Connection pill shows "Wrong access code"; first turn errors; zero provider calls |
| Input track ended (Bluetooth-style loss) + background/foreground | PASS | `LISTENING>RECOVERY>LISTENING`; mic released while hidden; resumes when visible |
| Manual mode, explicit direction | PASS | One turn per tap, ends IDLE, direction alternates, manual Finish turn, Replay works |
| History privacy | PASS | Not persisted by default; access code not stored by default; persisted only when enabled; Clear removes it |
| PWA offline | PASS | Service worker installs; interface and scripts load offline from cache; app reports Offline and pauses translation |

The browser suite also found a second defect: **GET `health` failed the origin guard** because browsers omit `Origin` on same-origin GET. Fixed by moving `health` to POST.

### Measured (emulated, mocked provider — app overhead only)

From `E2E_REPORT`:

| Scenario | Turns | Speech end → SPEAKING (p50 / p95 / max) | Wall clock | JS heap at end |
|---|---|---|---|---|
| 10 turns, server voice | 10 | 9 / 12 / 12 ms | — | — |
| 50 turns, device voice | 50 | 10 / 12 / 17 ms | 126 s (≈2.5 s per turn including 0.9 s synthetic speech + 0.8 s pause setting) | ~10 MB, no growth failure |

These numbers measure the client and server code path with an **instant mock provider**. They are **not** real translation latency. Real latency = provider time (unmeasured, B1) + network + this overhead. The 2–3 s target therefore remains **unverified**.

## 4. Android — see §4a for results

| Suite | Category | Tests |
|---|---|---|
| `RoutePolicyTest` | ANDROID-UNIT | 24 route-policy cases (ported from the prototype) |
| `DeviceGateTest` | ANDROID-UNIT | 192 exact-device gate cases (ported) |
| `ConversationMachineTest` | ANDROID-UNIT | Full state×event×mode spec (same as JS), 50-turn loop, stale rejection, manual mode |
| `VoiceActivityDetectorTest` | ANDROID-UNIT | Initial silence ignored; end after pause; click not speech; adapts to steady room noise |
| `WavEncoderTest` | ANDROID-UNIT | Header fields and sample payload |
| `RoutePlannerTest` | ANDROID-UNIT | Other person's speech → my headset; mine → speaker; headset missing → speaker with notice; swapped routes; Filipino has `fil` and `tl` TTS locales |
| `BackendParsingTest` | ANDROID-UNIT | Request body matches the server contract (auto, WAV, deferSpeech, context ≤4); success parsing; 429/401/config/422/404/504 classification; empty translation; unreadable body; HTTPS policy |

### 4a. Android results
**Category: ANDROID-UNIT + build (GitHub Actions, ubuntu runner, JDK 21). Not run on an emulator or a phone.**

| Run | Commit | Job | Result |
|---|---|---|---|
| 48052845107 | 2134d8b | Android app: `testDebugUnitTest` | BUILD SUCCESSFUL in 1m 12s. Gradle fails this task if any test fails, so every suite in the table above passed. Per-test counts are in the `android-test-reports` artifact, which could not be downloaded here because the artifact host is blocked by this environment's proxy. |
| 48052845107 | 2134d8b | Android app: `lintDebug` | BUILD SUCCESSFUL in 29s |
| 48052845107 | 2134d8b | Android app: `assembleDebug` | BUILD SUCCESSFUL in 17s. Artifact `ai-voice-bridge-debug-apk` is 946,568 bytes, debug-signed, and not for distribution (see B6). |
| 48052845107 | 2134d8b | Browser conversation tests (e2e) | success |
| 48052845107 | 2134d8b | Unit + endpoint tests | success |

The compiler reported two warnings in this run:
- `BackendClient.kt:108`: unnecessary `!!`
- `ConversationEngine.kt:48`: `java.lang.Object` used as a lock

Both are fixed in commit 3fb0235 (`ReentrantLock` + `Condition`).

**Run 48053949058 (commit 3fb0235):** all three jobs succeeded. The Android compile step reported **no warnings**. `testDebugUnitTest` succeeded in 1m 28s, `lintDebug` in 37s and `assembleDebug` in 23s. Artifact `ai-voice-bridge-debug-apk` is 946,696 bytes.

**Local build: not completed.** Maven Central returned HTTP 429 (Too Many Requests) through this environment's proxy on every attempt (11 attempts in total). The CI runner is the only place the app has been compiled.

**Not done:** instrumented tests, emulator runs, and any physical-device test. Headset/speaker routing is **unverified on hardware** (B3).

## 5. Not tested (honest gaps)
- Any real Gemini/OpenAI call (B1). Real transcription accuracy for Arabic/Filipino, mixed-language speech, long sentences and background noise: **unverified**.
- Physical device (B3): microphone quality, speaker/headset audibility, Bluetooth HFP/A2DP behaviour, `setPreferredDevice` honouring on Samsung, Bluetooth mic, audio focus with real calls, screen-off foreground service, 30-minute session, battery.
- Android emulator or instrumented tests.
- Netlify preview deployment (B4).
