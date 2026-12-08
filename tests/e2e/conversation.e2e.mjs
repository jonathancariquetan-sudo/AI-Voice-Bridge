// Emulated-browser integration tests: real Chromium (fake microphone fed by a
// synthetic speech-like WAV), real PWA build, real Netlify function handlers.
// Only the Gemini HTTP API is mocked. These do NOT prove real speech
// recognition quality, real Android audio routing or real provider behaviour.
//
// Run: node --test tests/e2e/conversation.e2e.mjs   (E2E_REPORT=path.json to save metrics)
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import { buildSite, startServer } from "./server.mjs";
import { speechLikeWav } from "./fake-speech.mjs";

const { chromium } = createRequire(import.meta.url)("playwright");

const ENV = { APP_ACCESS_CODE: "e2e-code", TRANSLATION_PROVIDER: "gemini", SPEECH_PROVIDER: "gemini", GEMINI_API_KEY: "e2e-fake-key", GEMINI_MODEL: "mock-model", GEMINI_TTS_MODEL: "mock-tts", TRANSLATION_TIMEOUT_MS: "4000", SPEECH_TIMEOUT_MS: "4000" };
const report = { generatedAt: new Date().toISOString(), environment: "headless Chromium + fake microphone + mocked Gemini", scenarios: {} };

let site, server, browser, workDir;

test.before(async () => {
  workDir = mkdtempSync(join(tmpdir(), "vb-e2e-"));
  const wav = speechLikeWav(join(workDir, "speech.wav"));
  site = buildSite();
  server = await startServer({ env: ENV, publicDir: site.publicDir });
  browser = await chromium.launch({ args: ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream", `--use-file-for-fake-audio-capture=${wav}`] });
});
test.after(async () => {
  await browser?.close();
  await server?.close();
  site?.cleanup();
  if (workDir) rmSync(workDir, { recursive: true, force: true });
  if (process.env.E2E_REPORT) writeFileSync(process.env.E2E_REPORT, JSON.stringify(report, null, 2));
});

// Tracks every microphone track and records each state transition with the mic status at that moment.
const INSTRUMENT = () => {
  window.__tracks = [];
  window.__log = [];
  window.__pageErrors = [];
  const original = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
  navigator.mediaDevices.getUserMedia = async constraints => {
    const stream = await original(constraints);
    window.__tracks.push(...stream.getTracks());
    return stream;
  };
  window.__micLive = () => window.__tracks.some(t => t.readyState === "live");
  window.addEventListener("error", e => window.__pageErrors.push(String(e.message)));
};
// Deterministic stand-in for Android/Chrome text-to-speech (not available headless).
const FAKE_DEVICE_TTS = () => {
  window.__spoken = [];
  class FakeUtterance { constructor(text) { this.text = text; this.lang = ""; } }
  const synth = {
    speaking: false, pending: false,
    getVoices: () => [{ lang: "en-US", name: "en" }, { lang: "ar_SA", name: "ar" }, { lang: "fil-PH", name: "fil" }],
    speak(u) {
      window.__spoken.push({ text: u.text, lang: u.lang, voice: u.voice && u.voice.name, micLive: window.__micLive() });
      this.speaking = true;
      setTimeout(() => { this.speaking = false; if (window.__ttsFail) u.onerror?.({ error: "synthesis-failed" }); else u.onend?.({}); }, 150);
    },
    cancel() { this.speaking = false; }
  };
  Object.defineProperty(window, "speechSynthesis", { value: synth, configurable: true });
  window.SpeechSynthesisUtterance = FakeUtterance;
};

async function openApp({ voice = "server", continuous = true, autoDetect = true, deviceTts = false, code = ENV.APP_ACCESS_CODE } = {}) {
  const context = await browser.newContext({ permissions: ["microphone"] });
  await context.addInitScript(INSTRUMENT);
  if (deviceTts) await context.addInitScript(FAKE_DEVICE_TTS);
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  await page.goto(server.origin + "/");
  await page.evaluate(({ voice, continuous, autoDetect, code }) => {
    const set = (id, value) => {
      const el = document.getElementById(id);
      if (el.type === "checkbox") el.checked = value; else el.value = value;
      el.dispatchEvent(new Event("change"));
    };
    set("target", "en-US"); set("source", "ar-SA"); set("voice", voice); set("pause", "800");
    set("continuous", continuous); set("autoDetect", autoDetect); set("accessCode", code);
    machine.onChange(e => window.__log.push({ ...e, t: performance.now(), micLive: window.__micLive() }));
  }, { voice, continuous, autoDetect, code });
  return { page, context, errors };
}

const resetProvider = () => { Object.assign(server.provider.state, { mode: {}, requests: [], translations: 0, speeches: 0, maxInFlight: 0, delayMs: 0 }); };
const waitTurns = (page, n, timeout = 60000) => page.waitForFunction(n => session.history.length >= n && machine.state === "LISTENING", n, { timeout, polling: 50 });
const waitState = (page, state, timeout = 15000) => page.waitForFunction(s => machine.state === s, state, { timeout, polling: 25 });

function analyse(log) {
  const turns = [];
  let current = null;
  for (const e of log) {
    if (e.from === "LISTENING" && e.to === "PROCESSING") current = { speechEnded: e.t };
    if (current && e.to === "SPEAKING") current.speaking = e.t;
    if (current && e.from === "SPEAKING" && e.to === "LISTENING") { current.relisten = e.t; turns.push(current); current = null; }
  }
  const latency = turns.map(t => t.speaking - t.speechEnded).sort((a, b) => a - b);
  const pct = p => latency.length ? Math.round(latency[Math.min(latency.length - 1, Math.floor(p * latency.length))]) : null;
  return { turns: turns.length, speechEndToSpeakingMs: { p50: pct(0.5), p95: pct(0.95), max: latency.length ? Math.round(latency[latency.length - 1]) : null } };
}

function assertCleanLoop(log, expectedTurns) {
  assert.ok(!log.some(e => e.to === "ERROR"), "no ERROR transitions: " + JSON.stringify(log.filter(e => e.to === "ERROR")));
  assert.ok(!log.some(e => e.to === "SPEAKING" && e.micLive), "microphone must be closed before translated speech starts");
  const path = log.map(e => e.to).join(">");
  assert.match(path, /^LISTENING>(PROCESSING>TRANSLATING>SPEAKING>LISTENING>)+/);
  const completed = log.filter(e => e.from === "SPEAKING" && e.to === "LISTENING").length;
  assert.ok(completed >= expectedTurns, `completed ${completed} turns`);
}

test("10 consecutive hands-free turns with automatic language detection and server (Gemini) voice", { timeout: 120000 }, async () => {
  resetProvider();
  const { page, context, errors } = await openApp();
  await page.click("#start");
  await waitTurns(page, 10, 100000);
  const log = await page.evaluate(() => window.__log);
  const history = await page.evaluate(() => session.history.map(t => [t.sourceLanguage, t.targetLanguage, t.original, t.translated]));
  await page.click("#stop");
  await waitState(page, "IDLE");
  assert.equal(await page.evaluate(() => window.__micLive()), false, "mic released after End");
  assertCleanLoop(log, 10);
  // Speaker alternation via language detection: other person (Arabic) first, then English.
  for (let i = 0; i < 10; i++) assert.deepEqual(history[i].slice(0, 2), i % 2 === 0 ? ["ar-SA", "en-US"] : ["en-US", "ar-SA"]);
  const translateRequests = server.provider.state.requests.filter(r => r.kind === "translate");
  assert.equal(translateRequests.length, server.provider.state.translations);
  assert.ok(translateRequests.length >= 10 && translateRequests.length <= 11, "one request per turn, no duplicates");
  assert.ok(translateRequests.every(r => r.auto && r.audioBytes > 1000 && /^audio\//.test(r.mimeType)));
  assert.equal(server.provider.state.maxInFlight, 1, "never more than one provider request at a time");
  // Context: turn n carries the previous (up to 4) turns, never itself.
  assert.ok(!/utterance/.test(translateRequests[0].prompt));
  assert.match(translateRequests[5].prompt, /utterance 5/);
  assert.match(translateRequests[5].prompt, /utterance 2/);
  assert.ok(!/utterance 1"/.test(translateRequests[5].prompt), "context bounded to 4 turns");
  assert.deepEqual(errors, []);
  report.scenarios.tenTurnsServerVoice = analyse(log);
  await context.close();
});

test("50 consecutive hands-free turns with device voice", { timeout: 400000 }, async () => {
  resetProvider();
  const { page, context, errors } = await openApp({ voice: "device", deviceTts: true });
  const started = Date.now();
  await page.click("#start");
  await waitTurns(page, 50, 380000);
  const log = await page.evaluate(() => window.__log);
  const spoken = await page.evaluate(() => window.__spoken);
  const memory = await page.evaluate(() => performance.memory ? performance.memory.usedJSHeapSize : null);
  await page.click("#stop");
  assertCleanLoop(log, 50);
  assert.ok(spoken.length >= 50);
  assert.ok(spoken.every(s => s.micLive === false), "device TTS never speaks while the mic is open");
  assert.equal(spoken[0].lang, "en-US");
  assert.equal(spoken[1].lang, "ar-SA");
  assert.equal(spoken[1].voice, "ar", "Arabic voice selected despite underscore locale");
  assert.equal(server.provider.state.speeches, 0, "device voice never calls server TTS");
  assert.ok(await page.evaluate(() => session.history.length) <= 50, "history bounded");
  assert.deepEqual(errors, []);
  report.scenarios.fiftyTurnsDeviceVoice = { ...analyse(log), wallClockSeconds: Math.round((Date.now() - started) / 1000), jsHeapBytesAtEnd: memory };
  await context.close();
});

test("rate limiting is retried once transparently", { timeout: 60000 }, async () => {
  resetProvider();
  server.provider.state.mode.translate = "rate-once";
  const { page, context } = await openApp({ voice: "device", deviceTts: true });
  await page.click("#start");
  await waitTurns(page, 1, 30000);
  const log = await page.evaluate(() => window.__log);
  assert.ok(!log.some(e => e.to === "ERROR"));
  assert.equal(server.provider.state.translations, 2, "429 then one retry");
  await context.close();
});

test("network interruption: offline pauses in RECOVERY, reconnect resumes listening", { timeout: 60000 }, async () => {
  resetProvider();
  const { page, context } = await openApp({ voice: "device", deviceTts: true });
  await page.click("#start");
  await waitTurns(page, 1, 30000);
  await context.setOffline(true);
  await waitState(page, "RECOVERY");
  assert.equal(await page.evaluate(() => window.__micLive()), false, "mic released while offline");
  await page.waitForTimeout(500);
  assert.equal(await page.evaluate(() => machine.state), "RECOVERY");
  await context.setOffline(false);
  await waitTurns(page, 2, 30000);
  await context.close();
});

test("stop during translation aborts the request and ignores the late response", { timeout: 60000 }, async () => {
  resetProvider();
  server.provider.state.delayMs = 2500;
  const { page, context } = await openApp({ voice: "device", deviceTts: true });
  await page.click("#start");
  await waitState(page, "TRANSLATING", 20000);
  await page.click("#stop");
  await waitState(page, "IDLE");
  await page.waitForTimeout(3000);
  assert.equal(await page.evaluate(() => machine.state), "IDLE");
  assert.equal(await page.evaluate(() => session.history.length), 0, "late response not shown");
  assert.equal(await page.evaluate(() => window.__spoken.length), 0, "late response not spoken");
  assert.equal(await page.evaluate(() => window.__micLive()), false);
  await context.close();
});

test("double-tapping Start creates one session and one request per turn", { timeout: 60000 }, async () => {
  resetProvider();
  const { page, context } = await openApp({ voice: "device", deviceTts: true });
  await page.evaluate(() => { document.getElementById("start").click(); document.getElementById("start").click(); document.getElementById("start").click(); });
  // Third click while active toggles to stop; start again cleanly.
  await page.waitForTimeout(300);
  if (await page.evaluate(() => machine.state) === "IDLE") await page.click("#start");
  await waitTurns(page, 2, 30000);
  assert.equal(server.provider.state.maxInFlight, 1);
  assert.equal(await page.evaluate(() => window.__tracks.filter(t => t.readyState === "live").length), 1, "single live microphone");
  await context.close();
});

test("playback failure enters ERROR then recovers automatically in hands-free mode", { timeout: 60000 }, async () => {
  resetProvider();
  const { page, context } = await openApp({ voice: "device", deviceTts: true });
  await page.evaluate(() => { window.__ttsFail = true; });
  await page.click("#start");
  await waitState(page, "ERROR", 20000);
  assert.equal(await page.evaluate(() => document.getElementById("errorPanel").hidden), false);
  await page.evaluate(() => { window.__ttsFail = false; });
  await waitTurns(page, 2, 30000);
  const log = await page.evaluate(() => window.__log.map(e => e.to).join(">"));
  assert.match(log, /SPEAKING>ERROR>RECOVERY>LISTENING/);
  await context.close();
});

test("server voice failure falls back to the device voice", { timeout: 60000 }, async () => {
  resetProvider();
  server.provider.state.mode.tts = "fail";
  const { page, context } = await openApp({ voice: "server", deviceTts: true });
  await page.click("#start");
  await waitTurns(page, 1, 30000);
  assert.ok((await page.evaluate(() => window.__spoken.length)) >= 1);
  await context.close();
});

test("undecodable server audio is reported and does not stall the conversation", { timeout: 60000 }, async () => {
  resetProvider();
  server.provider.state.mode.tts = "garbage";
  const { page, context } = await openApp({ voice: "server" });
  await page.click("#start");
  await waitState(page, "ERROR", 20000);
  server.provider.state.mode.tts = undefined;
  await waitTurns(page, 2, 30000);
  await context.close();
});

test("no recognised speech returns to listening without speaking", { timeout: 60000 }, async () => {
  resetProvider();
  server.provider.state.mode.translate = "silence-once";
  const { page, context } = await openApp({ voice: "device", deviceTts: true });
  await page.click("#start");
  await waitTurns(page, 1, 30000);
  const path = await page.evaluate(() => window.__log.map(e => e.to).join(">"));
  assert.match(path, /^LISTENING>PROCESSING>TRANSLATING>LISTENING>PROCESSING/);
  await context.close();
});

test("malformed AI output surfaces a retryable error and the session recovers", { timeout: 60000 }, async () => {
  resetProvider();
  server.provider.state.mode.translate = "malformed-once";
  const { page, context } = await openApp({ voice: "device", deviceTts: true });
  await page.click("#start");
  await waitTurns(page, 1, 30000);
  const path = await page.evaluate(() => window.__log.map(e => e.to).join(">"));
  assert.match(path, /TRANSLATING>ERROR>RECOVERY>LISTENING/);
  await context.close();
});

test("rejected provider credentials stop the session with a clear, non-retrying error", { timeout: 60000 }, async () => {
  resetProvider();
  server.provider.state.mode.translate = "unauthorized";
  const { page, context } = await openApp({ voice: "device", deviceTts: true });
  await page.click("#start");
  await waitState(page, "ERROR", 20000);
  await page.waitForTimeout(3000);
  assert.equal(await page.evaluate(() => machine.state), "ERROR", "no automatic retry for credential errors");
  assert.match(await page.textContent("#errorText"), /credentials were rejected/);
  assert.equal(server.provider.state.translations, 1);
  await context.close();
});

test("wrong access code is reported by the connection check and the first turn", { timeout: 60000 }, async () => {
  resetProvider();
  const { page, context } = await openApp({ voice: "device", deviceTts: true, code: "wrong" });
  await page.waitForFunction(() => /Wrong access code/.test(document.getElementById("connection").textContent));
  await page.click("#start");
  await waitState(page, "ERROR", 20000);
  assert.match(await page.textContent("#errorText"), /access code/);
  assert.equal(server.provider.state.translations, 0);
  await context.close();
});

test("Bluetooth-style input loss and background/foreground transitions recover", { timeout: 60000 }, async () => {
  resetProvider();
  const { page, context } = await openApp({ voice: "device", deviceTts: true });
  await page.click("#start");
  await waitState(page, "LISTENING");
  await page.waitForFunction(() => session.stream);
  await page.evaluate(() => session.stream.getAudioTracks()[0].dispatchEvent(new Event("ended")));
  await waitTurns(page, 1, 30000);
  await page.evaluate(() => { Object.defineProperty(document, "hidden", { value: true, configurable: true }); document.dispatchEvent(new Event("visibilitychange")); });
  await waitState(page, "RECOVERY");
  assert.equal(await page.evaluate(() => window.__micLive()), false, "mic released in background");
  await page.evaluate(() => { Object.defineProperty(document, "hidden", { value: false, configurable: true }); document.dispatchEvent(new Event("visibilitychange")); });
  await waitTurns(page, 2, 30000);
  const path = await page.evaluate(() => window.__log.map(e => e.to).join(">"));
  assert.match(path, /^LISTENING>RECOVERY>LISTENING>/);
  await context.close();
});

test("manual mode: one turn per tap, explicit direction alternates", { timeout: 60000 }, async () => {
  resetProvider();
  const { page, context } = await openApp({ voice: "device", deviceTts: true, continuous: false, autoDetect: false });
  await page.selectOption("#direction", "incoming");
  await page.click("#start");
  await page.waitForFunction(() => session.history.length === 1 && machine.state === "IDLE", null, { timeout: 30000 });
  assert.equal(await page.inputValue("#direction"), "reply");
  assert.equal(await page.evaluate(() => window.__micLive()), false);
  const first = server.provider.state.requests.find(r => r.kind === "translate");
  assert.equal(first.auto, false);
  await page.click("#start");
  await page.waitForTimeout(400);
  await page.click("#test"); // manual finish
  await page.waitForFunction(() => session.history.length === 2 && machine.state === "IDLE", null, { timeout: 30000 });
  const turns = await page.evaluate(() => session.history.map(t => [t.sourceLanguage, t.targetLanguage]));
  assert.deepEqual(turns, [["ar-SA", "en-US"], ["en-US", "ar-SA"]]);
  await page.click("#play"); // replay last translation
  await page.waitForFunction(() => window.__spoken.length === 3);
  await context.close();
});

test("history privacy: off by default, persisted only when enabled, cleared on request", { timeout: 60000 }, async () => {
  resetProvider();
  const { page, context } = await openApp({ voice: "device", deviceTts: true });
  await page.click("#start");
  await waitTurns(page, 1, 30000);
  await page.click("#stop");
  assert.equal(await page.evaluate(() => localStorage.getItem("vb-history")), null);
  assert.equal(await page.evaluate(() => localStorage.getItem("vb-code")), null, "access code not stored by default");
  await page.evaluate(() => { const el = document.getElementById("keepHistory"); el.checked = true; el.dispatchEvent(new Event("change")); });
  assert.ok(JSON.parse(await page.evaluate(() => localStorage.getItem("vb-history"))).length >= 1);
  await page.reload();
  assert.ok(await page.evaluate(() => session.history.length) >= 1, "history restored when enabled");
  await page.evaluate(() => document.getElementById("clear").click());
  assert.equal(await page.evaluate(() => localStorage.getItem("vb-history")), null);
  assert.equal(await page.evaluate(() => session.history.length), 0);
  await context.close();
});

test("PWA: service worker installs, interface loads offline, translation reports offline", { timeout: 60000 }, async () => {
  resetProvider();
  const { page, context } = await openApp({ voice: "device", deviceTts: true });
  await page.waitForFunction(() => navigator.serviceWorker.controller || navigator.serviceWorker.ready.then(() => true), null, { timeout: 15000 });
  await page.evaluate(() => navigator.serviceWorker.ready);
  const manifest = await page.evaluate(async () => (await fetch("manifest.webmanifest")).json());
  assert.equal(manifest.display, "standalone");
  await page.reload(); // now controlled by the service worker
  await context.setOffline(true);
  await page.reload();
  assert.equal(await page.title(), "AI Voice Bridge");
  assert.equal(await page.evaluate(() => typeof machine), "object", "app scripts served from cache");
  assert.match(await page.textContent("#connection"), /Offline/);
  await page.evaluate(() => { const el = document.getElementById("accessCode"); el.value = "e2e-code"; });
  await page.click("#start");
  await waitState(page, "RECOVERY");
  assert.match(await page.textContent("#hint"), /offline/i);
  await context.setOffline(false);
  await context.close();
});
