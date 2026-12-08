# AI Voice Bridge

Real-time, two-way voice interpretation between two people: **English ↔ Arabic** and **English ↔ Filipino** (plus Hindi, Urdu, Chinese and French).

The app does the following without button presses, until you tap End:

- Listens to whoever is speaking.
- Ends the turn when they pause.
- Detects which language was spoken.
- Translates it.
- Speaks the translation.
- Resumes listening.

| Part | Location | Notes |
|---|---|---|
| Backend (Netlify Functions) | `netlify/functions`, `netlify/lib` | Gemini or OpenAI for recognition + translation; on-device, Gemini or OpenAI voice, each selected independently |
| PWA | `index.html`, `app.js`, `conversation-machine.js` | Installable; hands-free loop; offline interface only |
| Android app | `android/` | Per-turn routing: translations for you → headset, for the other person → phone speaker, verified after each playback |

## Quick start (no OpenAI account needed)

In Netlify → Environment variables (Functions scope, secrets marked secret):

```
APP_ACCESS_CODE=<long random code>
TRANSLATION_PROVIDER=gemini
GEMINI_API_KEY=<your key>
GEMINI_MODEL=gemini-3.8-flash
SPEECH_PROVIDER=device
```

Redeploy, open the site on the phone, enter the access code and tap **Start conversation**.

Existing OpenAI-only deployments keep working unchanged.

## Documentation

- `HANDOVER.md`: configuration reference, credentials, install (PWA and APK), live verification, owner acceptance test, promotion and rollback.
- `PROJECT_STATUS.md`: maturity, requirements traceability, reviews, design decisions.
- `TEST_EVIDENCE.md`: what was tested, how, and results.
- `BLOCKERS.md`: items that need the owner.

## Tests

```
npm test             # unit + endpoint tests
npm run test:e2e     # Chromium conversation tests (after npm install && npx playwright install chromium)
cd android && ./gradlew testDebugUnitTest assembleDebug
```

## Privacy

- Audio leaves the device only after a turn ends, and goes only to your backend and the AI provider you configured.
- Nothing is stored on the server.
- History is off by default and stays on the device.
- Review provider data-retention terms before confidential use.
