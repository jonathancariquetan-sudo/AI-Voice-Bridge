# AI Voice Bridge — Engineering Handover

Branch: `rd/gemini-backend` (development). Production branch `feature/ai-turn-translation` is **untouched**.
Status and maturity: see `PROJECT_STATUS.md`. Open owner actions: `BLOCKERS.md`. Test results: `TEST_EVIDENCE.md`.

## 1. What the product is

Two people speaking different languages (English ↔ Arabic, English ↔ Filipino; Hindi, Urdu, Chinese and French also selectable) talk naturally. The app:

1. Listens.
2. Ends the turn when the speaker pauses.
3. Detects which of the two languages was spoken.
4. Translates into the other language.
5. Speaks the translation.
6. Waits for playback to finish (plus a 350 ms feedback guard).
7. Listens again, until the user taps End.

There are two clients sharing one backend:

| Client | Use it for | Audio routing |
|---|---|---|
| **PWA** (`index.html`, `app.js`, `conversation-machine.js`) | Quick use from Chrome; install to home screen | Follows Android's current output. A browser cannot pick headset vs. speaker per utterance (`setSinkId` is not available in Chrome for Android, and `speechSynthesis` cannot be routed). |
| **Android app** (`android/`) | Real conversations with a headset | Per-turn routing. Translations **for you** (the other person spoke) go to the **headset**; translations **for the other person** (you spoke) go to the **phone speaker**. Configurable, and verified after each playback. |

## 2. Architecture

```
 PWA / Android app ──HTTPS──▶ Netlify Functions (netlify/functions)
                               ├─ translate-turn     audio → transcript + translation (+ optional speech)
                               ├─ synthesize-speech  text → audio (server voice)
                               └─ health             provider readiness (no AI calls)
                                   │
                                   ├─ netlify/lib/config.mjs          provider selection + validation
                                   ├─ netlify/lib/gemini-translation  Gemini multimodal STT+translate (structured JSON)
                                   ├─ netlify/lib/gemini-speech       Gemini TTS → WAV
                                   ├─ netlify/lib/openai-provider     legacy OpenAI path (unchanged behaviour)
                                   └─ netlify/lib/http, provider-error guard, structured errors, deadlines
```

Conversation state machine (identical in `conversation-machine.js` and `android/.../ConversationMachine.kt`):

```
IDLE → LISTENING → PROCESSING → TRANSLATING → SPEAKING → LISTENING   (hands-free)
                                                       → IDLE        (manual)
ERROR ⇄ RECOVERY → LISTENING;  CANCELLED;  STOP → IDLE from anywhere
```

## 3. Server configuration (Netlify → Project configuration → Environment variables)

Set scope to **Functions**, mark keys as **secret**, then redeploy.

| Variable | Required | Meaning |
|---|---|---|
| `APP_ACCESS_CODE` | always | Private code users type into the app. Choose a long random value. |
| `TRANSLATION_PROVIDER` | optional, default `openai` | `gemini` or `openai` (speech recognition + translation). |
| `SPEECH_PROVIDER` | optional | `device` (phone's own TTS, free), `gemini` or `openai`. Default: `openai` if `OPENAI_API_KEY` is set (backward compatible), otherwise `device`. A paid provider is never selected silently. |
| `GEMINI_API_KEY` | if any Gemini provider is selected | Google AI Studio key. Server-side only. |
| `GEMINI_MODEL` | if `TRANSLATION_PROVIDER=gemini` | e.g. `gemini-3.8-flash` (must support audio input + JSON schema output). |
| `GEMINI_TTS_MODEL` | if `SPEECH_PROVIDER=gemini` | e.g. `gemini-3.8-flash-tts`. |
| `GEMINI_TTS_VOICE` | optional, default `Kore` | Prebuilt Gemini voice name. |
| `OPENAI_API_KEY` | only if an OpenAI provider is selected | Legacy path. |
| `OPENAI_TRANSLATION_MODEL`, `OPENAI_TRANSCRIPTION_MODEL`, `OPENAI_TTS_MODEL`, `OPENAI_TTS_VOICE` | optional | Unchanged from before. |
| `TRANSLATION_TIMEOUT_MS`, `SPEECH_TIMEOUT_MS` | optional, default 9000 each | Upstream deadlines (1000–60000). They are kept under Netlify's synchronous function limit; clients call translation and speech separately for the same reason. |

**Recommended no-OpenAI configuration:**
```
APP_ACCESS_CODE=<long random>
TRANSLATION_PROVIDER=gemini
GEMINI_API_KEY=<secret>
GEMINI_MODEL=gemini-3.8-flash
SPEECH_PROVIDER=device
```
Change `SPEECH_PROVIDER` to `gemini` (plus `GEMINI_TTS_MODEL`) only after the live check in §6 passes for Arabic **and** Filipino.

**Credential security:**
- Keys never reach the browser or phone.
- Missing or invalid settings return HTTP 503 naming the variable (never its value), and **only to callers that already passed the access-code check**.
- The access code is compared in constant time.
- Rotate `APP_ACCESS_CODE` by changing it in Netlify and redeploying.
- Set a usage budget for your Google/OpenAI keys.

## 4. Install

**PWA:**
1. Deploy, then open the site in Chrome on the Samsung.
2. Enter the access code under *Settings & connection*. The pill should read `Connected · gemini · device voice`.
3. Chrome menu → *Add to Home screen* / *Install app*.

The interface opens offline. Translation always needs a connection, and the app says so.

**Android app:**
1. GitHub → Actions → *Voice regression* → latest run on `rd/gemini-backend` → artifact **ai-voice-bridge-debug-apk**.
2. Download, unzip, copy the `.apk` to the phone.
3. Open it and allow *Install unknown apps* for your file manager.
4. In the app's *Connection* card, set the backend URL and access code, then tap **Test connection**.
5. On first Start, grant Microphone, Nearby devices (Bluetooth) and Notifications.

The app is `com.aivoicebridge.app.debug`. A foreground notification with an **End** action keeps the session alive with the screen off.

**Device voices (for `device` speech):**
1. Samsung Settings → *General management* → *Text-to-speech output*.
2. Select **Speech Services by Google**.
3. Under the gear icon → *Install voice data*, install **Arabic** and **Filipino**.

If a voice is missing, the app says which one and how to install it.

## 5. Developer commands

```
npm test                      # unit + endpoint tests (Node 22)
npm install && npx playwright install chromium && npm run test:e2e   # browser conversation tests
cd android && ./gradlew testDebugUnitTest lintDebug assembleDebug     # Android (JDK 17+, Android SDK 35)
```
CI (`.github/workflows/voice-regression.yml`) runs all three on every push to `rd/gemini-backend` and uploads the APK and an e2e metrics report.

## 6. Live provider verification (owner, ~10 minutes, small API cost)

1. Set the recommended configuration (§3) on a branch deploy or preview, with `SPEECH_PROVIDER=gemini` and `GEMINI_TTS_MODEL=gemini-3.8-flash-tts` **temporarily**.
2. Open the PWA, enter the code, set **You speak = English**, **Other person = Arabic**, *Translated voice = Server setting*.
3. Say "Where is the nearest pharmacy?", then have an Arabic speaker reply "الصيدلية في نهاية الشارع". Check both transcripts, translations and that the speech is intelligible.
4. Repeat with **Other person = Filipino** ("Salamat po, saan po ang banyo?").
5. Record whether Gemini TTS speaks **Filipino** and **Arabic** intelligibly. If not, set `SPEECH_PROVIDER=device`.
6. Note the time from the end of speaking to the start of the translated voice for 5 turns. The target is 2–3 s.

## 7. Owner acceptance test (Samsung phone + Bluetooth headset)

Record PASS/FAIL for each line.

| # | Step | Expected |
|---|---|---|
| A1 | Install APK, open, Test connection | "Connected · gemini translation · … voice" |
| A2 | Connect the BT headset, tap **Test routing** | Two phrases. Route lines read `requested phone speaker, routed to phone speaker ✓` and `requested Bluetooth …, routed to Bluetooth … ✓`. **Any ✗ MISMATCH means independent routing failed on this device**: report it. |
| A3 | Hands-free, English ↔ Arabic: the other person speaks Arabic near the phone | You hear English **in the headset** only |
| A4 | You answer in English | The Arabic translation plays on the **phone speaker** |
| A5 | 10 consecutive turns without touching the phone | No repeated or self-translated playback, no stalls |
| A6 | Repeat A3–A5 with Filipino | Same |
| A7 | Switch *Microphone* to "Alternate" (you speak into the headset mic) | Your turns use the headset mic; the other person's turns use the phone mic |
| A8 | Turn the headset off mid-session | Hint shows the device change; translations for you fall back to the speaker with a notice; the session continues |
| A9 | Lock the screen during a session; take a phone call | Session continues with the screen off. During the call it pauses (Reconnecting) and resumes afterwards |
| A10 | Airplane mode for 10 s, then off | Error/Reconnecting, then listening resumes |
| A11 | 30-minute conversation | No crash. Note battery % used |
| A12 | PWA: install from Chrome, run A3–A5 (routing follows the system) | Works; audio follows the current Android route |

## 8. Promotion and rollback (owner approval required)

**Promote** (only after acceptance):
1. Open a PR `rd/gemini-backend → feature/ai-turn-translation` and review it.
2. Merge.
3. Set the Netlify environment variables **before** the production deploy. Unset `TRANSLATION_PROVIDER` means OpenAI behaves exactly as before.

**Rollback:**
- **Configuration-only rollback.** Set `TRANSLATION_PROVIDER=openai` and `SPEECH_PROVIDER=openai` with `OPENAI_API_KEY`. This restores the previous provider behaviour without code changes.
- **Deploy rollback.** Netlify → Deploys → pick the last good production deploy → *Publish deploy* (instant).
- **Code rollback.** `git revert -m 1 <merge-commit>` on `feature/ai-turn-translation`, then push. Development history stays on `rd/gemini-backend`.
- **Android.** Uninstall the debug app; nothing is stored server-side.

The service worker cache is versioned (`voice-bridge-v05`). Any rollback deploy that changes `service-worker.js` refreshes clients automatically ("A new version is ready" banner).

## 9. Release signing (when ready to distribute)

Create a keystore (`keytool -genkeypair -v -keystore release.jks -alias voicebridge -keyalg RSA -keysize 4096 -validity 9125`). Store it base64-encoded plus its passwords as GitHub Actions secrets, then add a `signingConfigs.release` block that reads them from environment variables. Never commit the keystore.

## 10. Known limitations

- **PWA routing.** The PWA cannot route per utterance (browser platform limit). Use the Android app for headset/speaker separation.
- **Turn-based interpretation.** Not simultaneous; one person at a time. Overlapping speech in one turn is translated as one utterance.
- **Language detection.** Detection chooses between the two selected languages only. Speech in a third language returns "not one of the selected languages" and the session continues.
- **Endpointing.** Energy-based end-of-speech detection can end a turn early in very noisy places. Choose the 2 s pause setting, or use **Finish turn**.
- **Background PWA.** The PWA pauses when backgrounded (Android suspends background microphones). The Android app keeps running through its foreground service.
- **Echo.** Self-capture is prevented structurally: the mic is closed during playback and reopened 350 ms after playback completes. No acoustic echo canceller runs on the phone-mic path (it is not needed while the mic is closed).
