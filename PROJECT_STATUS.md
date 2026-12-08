# PROJECT STATUS — AI Voice Bridge

Updated: 2026-12-08 · Branch: `rd/gemini-backend` · Production branch `feature/ai-turn-translation`: unchanged.

## Maturity (cumulative gates; evidence-based)

| Gate | Status | Evidence |
|---|---|---|
| Requirements verified (10%) | ✅ | Traceability matrix below |
| Feasibility verified (20%) | ✅ | Provider options compared; PWA routing limit identified; native routing approach selected |
| Architecture completed (30%) | ✅ | Independent providers, two-endpoint flow, shared state machine, native audio layer |
| Core functionality implemented (50%) | ✅ | Backend, PWA and Android app implemented; automated tests pass (see `TEST_EVIDENCE.md`) |
| System integration completed (65%) | ⛔ not reached | Integration verified only with a **mocked** AI provider in emulated Chromium. Live Gemini (B1) and on-device integration (B3) are not done |
| Automated verification (75%) | partial | Unit, endpoint, browser e2e and Android unit tests run in CI. No live-provider or instrumented-device tests |
| Real-world validation (90%) | ⛔ | Requires a physical Samsung + headset and live keys (B1, B3) |
| Release readiness (95%) | ⛔ | Signing (B6), Netlify access (B4) |
| Owner acceptance (100%) | ⛔ | `HANDOVER.md` §7 |

**Current maturity: 50%** (core functionality implemented and automatically verified against mocks). The project is **not complete**: the Definition of Completion requires live-provider verification, hardware-demonstrated routing and owner acceptance.

## Requirements traceability matrix

Legend: **A** automated test (mocked provider), **E** emulated browser test (real Chromium, fake mic, real handlers, mocked Gemini), **U** Android JVM unit test, **B** build/CI verified, **—** not verified (needs live provider or hardware).

| Requirement | Implementation | Verification |
|---|---|---|
| EN↔AR, EN↔FIL bidirectional | `languages.mjs`, `gemini-translation.mjs`; UI pickers | A (4 directions adapter + endpoint), E (alternating AR/EN 10 & 50 turns) · live — (B1) |
| Automatic speech recognition | Gemini multimodal transcription in the same request | A (mocked) · live — |
| Context-aware translation | Last ≤4 turns sent as non-instructional context (`sanitizeContext`, `contextBlock`) | A, E (turn 6 carries turns 2–5, not 1) |
| Speaker/language detection | `sourceLanguage:"auto"` + JSON-schema enum of the pair | A (4 cases + outside-pair + silence), E |
| Natural translated speech | `SPEECH_PROVIDER` device/gemini/openai; Gemini PCM→WAV | A (WAV header/rate tests), E (real WAV playback in Chromium) · audibility on device — |
| No mandatory OpenAI for Gemini | `config.mjs` independent selection | A (zero OpenAI calls with gemini+device and gemini+gemini) |
| Backward compatibility with OpenAI config | default rules in `resolveConfig` | A (legacy OpenAI-only and Gemini+OpenAI-key paths) |
| Provider-specific credential validation | `resolveConfig` errors; 503 naming variables after auth | A (7 misconfiguration cases, no secret leakage) |
| Configurable models | `GEMINI_MODEL`, `GEMINI_TTS_MODEL`, `GEMINI_TTS_VOICE`, OpenAI vars | A |
| Structured errors | `ProviderError` codes; HTTP mapping | A (429/401/404/5xx/timeout/network/malformed/blocked) |
| Cancellation & timeout recovery | `withDeadline` (cleared, referenced timer); client AbortController; Android `shouldStop` | A (timeout, caller cancel), E (stop during translation) , U (machine) |
| Rate-limit handling | 429 + Retry-After → one client retry | A, E (429 then success, no error state) |
| Duplicate request prevention | Single in-flight via state machine + generation | E (double-tap start: max 1 in-flight, one live mic) |
| Mic permission management | PWA getUserMedia errors; Android runtime permissions | E (permission flow via fake UI) · denial UX on device — |
| Speech activity / end-of-speech | Adaptive-noise-floor VAD (JS + Kotlin) | E (fake speech-like signal), U (silence, click, noisy room) |
| Playback completion events | `ended` / utterance `end` / MediaPlayer completion | E (real `<audio>` ended; device-TTS stub), U — device — |
| Auto mic reactivation | PLAYBACK_DONE → LISTENING after 350 ms guard | E (10/50 turns) |
| No overlapping speech / no self-capture | Mic released before SPEAKING; guard delay | E (asserted: mic never live at SPEAKING, 60 turns) · acoustic check on device — |
| Interrupted playback recovery | PLAYBACK_FAILED → ERROR → auto RETRY | E |
| Bluetooth disconnection recovery | PWA track `ended` → RECOVERY; Android AudioDeviceCallback + fallback | E (simulated track end) · hardware — |
| Background/foreground lifecycle | PWA visibility pause/resume; Android foreground service | E (simulated visibility) · device — |
| Deterministic state machine incl. ERROR/CANCELLED/RECOVERY | `conversation-machine.js`, `ConversationMachine.kt` | A (all 224 state×event×mode pairs), U (same spec) |
| Manual turn control fallback | Finish turn, manual mode, direction selector, Replay, Skip | E |
| Android routing headset ↔ speaker | `RoutePlanner`, `RoutedPlayer.setPreferredDevice`, `DeviceGate`/`RoutePolicy` verification, **Test routing** | U (planner, gate 192 cases, policy 24 cases), B (APK) · hardware — (B3) |
| Bluetooth headset mic | `AudioRouter.enableHeadsetMic` (setCommunicationDevice / SCO), Alternate mode | B · hardware — |
| Audio focus | `AudioRouter.requestFocus` → interrupt/resume | B · device — |
| Native TTS fallback | `DeviceTts.synthesizeToFile` → routed playback; missing-voice guidance | B · device — |
| PWA manifest/icons/SW/offline shell/update | `manifest.webmanifest`, `service-worker.js` v05, update banner | A (build/icons), E (SW install, offline reload, offline status) · home-screen install on device — |
| Secure credential management | Server-only keys; constant-time code check; opt-in local code storage; Android `allowBackup=false`, HTTPS-only | A, E (code not stored by default) |
| History with privacy controls | Off by default; local only; Clear | E |
| Connection status / error recovery UI | Health pill, error panel + Resume | E |
| Installable APK + automated build | `android/`, CI `android` job | B (see TEST_EVIDENCE) |

## Specialist reviews (structured role-based reviews by the same engineer, not independent agents)

| Review | Findings that changed the code |
|---|---|
| Systems architecture | Split speech into `synthesize-speech` so each call fits the Netlify synchronous limit; on-device speech as the free default; one state machine shared by both clients. |
| R&D | Compared speech options (table below); found that per-utterance routing is impossible in a browser on Android, so pivoted routing to native instead of browser workarounds. |
| Software engineering | `AbortSignal.timeout()` is unref'd in Node: stalled requests had no live timer. Replaced with a cleared `withDeadline`. Fixed cancel races in Kotlin recorder/player (stop before start was lost). |
| AI integration | JSON-schema output with a language enum for detection; context labelled as data; malformed/blocked/empty outputs mapped to structured errors. |
| Audio & Android | Mic closed during playback plus a guard delay; TTS rendered to a file so it can be routed; post-playback route verification (`getRoutedDevice`); avoid `cancel()`-then-`speak()` on Android Chrome. |
| UI/UX | Settings auto-open on first run (access code was hidden); stage indicator; RTL text; large Start/Stop target; fallback notices. |
| Security & privacy | Constant-time access-code check; configuration details only after authentication; no keys on clients; HTTPS-only Android networking; history and code storage opt-in. |
| QA | Browser e2e harness found two real defects: (1) GET health failed the origin guard because browsers omit Origin on same-origin GET, fixed by switching to POST; (2) malformed AI output left hands-free mode stuck in ERROR, fixed by separating session recovery from request retry. |

## Speech synthesis options (weighted; security/legal are gates)

| Criterion (weight) | On-device TTS (Android / browser) | Gemini TTS | OpenAI TTS |
|---|---|---|---|
| Technical feasibility (25) | 4: Google TTS ships AR and FIL voices (must be installed) | 3: model confirmed; **AR/FIL support unverified** (B2) | 5: proven in previous builds |
| Project compatibility (25) | 5: no new credentials; routable in the native app | 4: same Gemini key | 3: keeps a second vendor |
| Security (20) | 5: text stays on device for speech | 4 | 4 |
| Implementation time (10) | 4 | 4 | 5 |
| Cost (10) | 5: free | 3: billed per use | 2: billed per use |
| Maintainability (10) | 4: voice quality varies by device | 4 | 4 |
| **Weighted score (out of 5)** | **4.55** | 3.65 | 3.90 |

Decision: on-device speech is the default; Gemini and OpenAI TTS remain selectable server voices.
