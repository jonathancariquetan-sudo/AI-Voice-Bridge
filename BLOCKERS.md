# BLOCKERS — items that need the owner

Last updated: 2026-12-08 (development branch `rd/gemini-backend`).

Everything below is outside what the development environment can do on its own. Each item lists the exact action needed.

| # | Blocker | Impact | Owner action |
|---|---------|--------|--------------|
| B1 | **No live Gemini credentials in the development environment.** A request for a test key was declined on 2026-12-08. | Live translation quality, real latency, and Gemini TTS language support (Arabic, Filipino) are **unverified**. All provider tests use mocks. | Run the live test procedure in `HANDOVER.md` §6 on a Netlify preview with your own key, or provide a test key through a secure channel. |
| B2 | **Gemini TTS language coverage not confirmable from documentation.** `ai.google.dev` is blocked from this environment. The Google cookbook confirms the models (`gemini-3.8-flash-tts`, `gemini-3.8-flash-lite-tts`) and output format (24 kHz mono 16-bit PCM/WAV), but not Arabic or Filipino support. | `SPEECH_PROVIDER=gemini` may produce poor or no Filipino speech. | Keep the default `SPEECH_PROVIDER=device` until a live check passes (HANDOVER §6, step 5). |
| B3 | **No physical Samsung device or Bluetooth headset available to the developer.** | Headset/speaker routing, Bluetooth mic, audio focus, real echo behaviour and device TTS voices are **implemented but not demonstrated on hardware**. The Definition of Completion requires that demonstration. | Run the owner acceptance test (`HANDOVER.md` §7), including **Test routing**, and record the route report lines. |
| B4 | **Netlify site `ai-voice-bridge-v2` returns HTTP 401 to anonymous requests**, which suggests site password / visitor access control is on. No branch deploy exists for `rd/gemini-backend` (HTTP 404). | (a) No preview deployment could be verified from here. (b) The **native Android app cannot pass Netlify visitor password protection**: its requests to `/.netlify/functions/*` would get 401 before reaching the app's own access-code check. | Choose one: enable branch deploys for `rd/gemini-backend` and test the preview; **or** turn off Netlify visitor password protection and rely on the app's `APP_ACCESS_CODE` (already enforced server-side with constant-time comparison); **or** host the functions on an unprotected site/URL just for the Android app. |
| B5 | **Production branch promotion needs owner approval.** | Nothing on `feature/ai-turn-translation` has changed. | After acceptance, follow `HANDOVER.md` §8 (promotion) — owner only. |
| B6 | **APK signing for distribution.** CI produces a **debug-signed** APK, which can be sideloaded for testing only. | Not suitable for Play Store or long-term installs (debug keys differ per build machine, so reinstalling may require uninstalling first). | Generate a release keystore you control and add signing secrets to CI (HANDOVER §9). |

## Resolved during this cycle
- **Mandatory OpenAI dependency in the Gemini path:** resolved. Gemini translation works with `SPEECH_PROVIDER=device` or `gemini` and no `OPENAI_API_KEY` (endpoint tests confirm zero OpenAI calls).
- **Android SDK unavailable:** resolved. The environment network now allows `dl.google.com`; SDK platform 35 and build-tools 35 are installed.
- **Maven Central HTTP 429 through the proxy:** worked around with single-worker Gradle and retries. CI builds on GitHub-hosted runners do not go through this proxy.
