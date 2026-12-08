"use strict";
// AI Voice Bridge PWA controller. All conversation flow goes through the
// deterministic ConversationMachine (conversation-machine.js).
const $ = id => document.getElementById(id);

const API = Object.freeze({
  translate: "/.netlify/functions/translate-turn",
  speech: "/.netlify/functions/synthesize-speech",
  health: "/.netlify/functions/health"
});
const MAX_TURN_MS = 20000;            // hard cap per spoken turn
const REQUEST_TIMEOUT_MS = 25000;     // client-side bound for each backend call
const POST_PLAYBACK_GUARD_MS = 350;   // let speaker output decay before reopening the mic
const RECOVERY_DELAY_MS = 2000;
const MAX_HISTORY = 50;
const CONTEXT_TURNS = 4;
// Errors that need the owner to fix setup; hands-free mode must not loop on them.
const FATAL_CODES = new Set(["access", "config", "provider_auth", "provider_config", "origin", "method", "http_404"]);
const VAD = Object.freeze({ intervalMs: 50, minThreshold: 0.02, noiseFactor: 3, minSpeechMs: 250 });

const LANGUAGE_NAMES = {
  "en-US": "English", "ar-SA": "Arabic", "ar": "Arabic", "fil-PH": "Filipino",
  "hi-IN": "Hindi", "ur-PK": "Urdu", "zh-CN": "Chinese", "fr-FR": "French"
};
const STATE_LABELS = {
  IDLE: "Ready", LISTENING: "Listening", PROCESSING: "Processing", TRANSLATING: "Translating",
  SPEAKING: "Speaking", ERROR: "Needs attention", CANCELLED: "Stopped", RECOVERY: "Reconnecting"
};

const machine = ConversationMachine.create({ continuous: false });
const session = {
  stream: null, recorder: null, vad: null, turnTimer: null, controller: null,
  stopPlayback: null, wakeLock: null, recoveryTimer: null, forceSend: false,
  lastSpeech: null, history: [], contextStart: 0, outputDeviceId: "", lastError: null,
  backend: null
};

class StaleError extends Error {}
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const isStale = gen => gen !== machine.generation;
const languageLabel = code => LANGUAGE_NAMES[code] || code;

// ---------- storage (settings and optional history; never API keys) ----------
const store = {
  get(key, fallback) { try { const v = localStorage.getItem(key); return v === null ? fallback : JSON.parse(v); } catch { return fallback; } },
  set(key, value) { try { localStorage.setItem(key, JSON.stringify(value)); } catch {} },
  remove(key) { try { localStorage.removeItem(key); } catch {} }
};

function accessCode() { return ($("accessCode").value || "").trim(); }

// ---------- UI ----------
function setHint(message) { $("hint").textContent = message; }

function render() {
  const state = machine.state;
  $("status").textContent = "● " + STATE_LABELS[state];
  $("status").dataset.state = state;
  document.body && (document.body.dataset.state = state);
  $("micstatus").textContent = session.stream ? "MIC ON" : "MIC OFF";
  const active = machine.isActive();
  $("start").innerHTML = active
    ? "<span>■</span><strong>STOP</strong>"
    : `<span>🎙</span><strong>${$("continuous").checked ? "START CONVERSATION" : "SPEAK ONE TURN"}</strong>`;
  $("start").classList.toggle("active", active);
  $("start").disabled = false;
  $("test").disabled = state !== "LISTENING" || !session.recorder;
  $("skip").disabled = state !== "SPEAKING";
  $("stop").disabled = state === "IDLE";
  $("play").disabled = active || !session.lastSpeech;
  $("errorPanel").hidden = state !== "ERROR";
  $("resume").disabled = state !== "ERROR";
  $("direction").disabled = $("autoDetect").checked;
  $("directionRow").hidden = $("autoDetect").checked;
}

function renderHistory() {
  const list = $("history");
  list.textContent = "";
  for (const turn of session.history.slice().reverse()) {
    const item = document.createElement("li");
    item.className = "turn";
    const head = document.createElement("small");
    head.textContent = `${languageLabel(turn.sourceLanguage)} → ${languageLabel(turn.targetLanguage)}`;
    const original = document.createElement("p");
    original.className = "original";
    original.textContent = turn.original;
    original.lang = turn.sourceLanguage || "";
    original.dir = "auto";
    const translated = document.createElement("p");
    translated.className = "translated";
    translated.textContent = turn.translated;
    translated.lang = turn.targetLanguage || "";
    translated.dir = "auto";
    item.append(head, original, translated);
    list.append(item);
  }
  const latest = session.history[session.history.length - 1];
  $("original").textContent = latest ? latest.original : "Waiting for speech…";
  $("translated").textContent = latest ? latest.translated : "Translation will appear here.";
  $("original").classList.toggle("muted", !latest);
  $("translated").classList.toggle("muted", !latest);
  if (latest) { $("original").dir = "auto"; $("translated").dir = "auto"; }
}

function setConnection(text, ok) {
  $("connection").textContent = text;
  $("connection").dataset.ok = ok === undefined ? "" : String(ok);
}

machine.onChange(() => render());

// ---------- languages ----------
function currentLanguages() {
  const you = $("target").value, other = $("source").value;
  if ($("autoDetect").checked) return { auto: true, pair: [you, other] };
  const reply = $("direction").value === "reply";
  return { auto: false, sourceLanguage: reply ? you : other, targetLanguage: reply ? other : you };
}

// ---------- microphone & voice activity detection ----------
function preferredMimeType() {
  if (!window.MediaRecorder || typeof MediaRecorder.isTypeSupported !== "function") return "";
  return ["audio/webm;codecs=opus", "audio/webm", "audio/mp4", "audio/ogg;codecs=opus"].find(t => MediaRecorder.isTypeSupported(t)) || "";
}

function releaseMicrophone() {
  if (session.vad) { session.vad.stop(); session.vad = null; }
  if (session.turnTimer) { clearTimeout(session.turnTimer); session.turnTimer = null; }
  const recorder = session.recorder;
  session.recorder = null; // detach first: late recorder events are ignored
  if (recorder && recorder.state === "recording") { try { recorder.stop(); } catch {} }
  if (session.stream) { session.stream.getTracks().forEach(track => track.stop()); session.stream = null; }
}

/**
 * Energy-based endpointing with an adaptive noise floor. Ends the turn after
 * `pauseMs` of silence following at least VAD.minSpeechMs of voiced audio.
 */
function startVoiceDetector(stream, onEnd) {
  const detector = { heardSpeech: false, stop() {} };
  const Context = window.AudioContext || window.webkitAudioContext;
  if (!Context) return detector;
  let context, source, timer, stopped = false;
  detector.stop = () => {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
    try { source && source.disconnect(); } catch {}
    try { context && context.close().catch(() => {}); } catch {}
  };
  try {
    context = new Context();
    source = context.createMediaStreamSource(stream);
    const analyser = context.createAnalyser();
    analyser.fftSize = 1024;
    source.connect(analyser);
    const samples = new Float32Array(analyser.fftSize);
    const pauseMs = Number($("pause").value) || 1200;
    let noiseFloor = null, voicedMs = 0, lastVoice = 0;
    if (context.resume) context.resume().catch(() => {});
    timer = setInterval(() => {
      if (stopped || context.state !== "running") return;
      analyser.getFloatTimeDomainData(samples);
      let sum = 0;
      for (let i = 0; i < samples.length; i++) sum += samples[i] * samples[i];
      const rms = Math.sqrt(sum / samples.length);
      if (noiseFloor === null) noiseFloor = rms;
      const threshold = Math.max(VAD.minThreshold, noiseFloor * VAD.noiseFactor);
      const now = performance.now();
      if (rms >= threshold) {
        voicedMs += VAD.intervalMs;
        lastVoice = now;
        if (voicedMs >= VAD.minSpeechMs) detector.heardSpeech = true;
      } else {
        noiseFloor = noiseFloor * 0.95 + rms * 0.05; // track background noise only while quiet
        if (detector.heardSpeech && now - lastVoice >= pauseMs) { detector.stop(); onEnd("pause"); }
      }
      if ($("level")) $("level").style.width = Math.min(100, Math.round(rms * 400)) + "%";
    }, VAD.intervalMs);
  } catch { detector.stop(); }
  return detector;
}

async function listen() {
  const gen = machine.generation;
  if (machine.state !== "LISTENING" || session.recorder || session.stream) return;
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia || !window.MediaRecorder) {
    return fail("This browser cannot record audio. Open the app in current Chrome over HTTPS.", { retryable: false });
  }
  setHint($("continuous").checked ? "Listening… speak naturally; the turn ends when you pause." : "Listening… pause or tap Finish turn when done.");
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
  } catch (error) {
    if (isStale(gen)) return;
    const denied = error && (error.name === "NotAllowedError" || error.name === "PermissionDeniedError");
    return fail(denied ? "Microphone permission denied. Allow microphone access in Chrome site settings, then tap Resume."
      : (error && error.message) || "Could not start the microphone.", { retryable: !denied });
  }
  if (isStale(gen) || machine.state !== "LISTENING") { stream.getTracks().forEach(t => t.stop()); return; }
  session.stream = stream;
  stream.getAudioTracks().forEach(track => track.addEventListener("ended", () => onInputLost(gen), { once: true }));

  const mimeType = preferredMimeType();
  let recorder;
  try { recorder = new MediaRecorder(stream, mimeType ? { mimeType } : undefined); } catch (error) {
    releaseMicrophone();
    return fail("Could not start recording on this device.", { retryable: true });
  }
  const chunks = [];
  let detector = { heardSpeech: false, stop() {} };
  session.recorder = recorder;
  recorder.addEventListener("dataavailable", event => {
    if (!isStale(gen) && event.data && event.data.size) chunks.push(event.data);
  });
  recorder.addEventListener("error", () => {
    if (isStale(gen) || session.recorder !== recorder) return;
    fail("Recording failed. Tap Resume to try again.", { retryable: true });
  }, { once: true });
  recorder.addEventListener("stop", () => {
    if (isStale(gen) || machine.state !== "PROCESSING") return;
    void onRecordingStopped(gen, recorder, chunks, mimeType, detector.heardSpeech);
  }, { once: true });
  recorder.start(250);
  detector = startVoiceDetector(stream, () => endTurn(gen));
  session.vad = detector;
  session.turnTimer = setTimeout(() => endTurn(gen), MAX_TURN_MS);
  render();
}

/** End the current spoken turn (pause detected, manual finish or time limit). */
function endTurn(gen) {
  if (isStale(gen) || machine.state !== "LISTENING" || !session.recorder) return;
  const recorder = session.recorder;
  if (!machine.send("SPEECH_ENDED")) return;
  if (session.vad) session.vad.stop();
  if (session.turnTimer) { clearTimeout(session.turnTimer); session.turnTimer = null; }
  setHint("Processing your speech…");
  if (recorder.state === "recording") recorder.stop();
}

function finishTurnNow() {
  if (machine.state !== "LISTENING") return;
  session.forceSend = true;
  endTurn(machine.generation);
}

async function onRecordingStopped(gen, recorder, chunks, fallbackType, heardSpeech) {
  const forced = session.forceSend;
  session.forceSend = false;
  const type = recorder.mimeType || (chunks.find(c => c.type) || {}).type || fallbackType || "audio/webm";
  const blob = new Blob(chunks, { type });
  releaseMicrophone();
  if (!blob.size || (!heardSpeech && !forced)) {
    machine.send("NOTHING_CAPTURED");
    setHint(machine.state === "LISTENING" ? "No speech heard. Still listening…" : "No speech was heard. Tap to try again.");
    return continueListening(gen);
  }
  machine.send("AUDIO_READY");
  await translateTurn(gen, blob, type);
}

function onInputLost(gen) {
  // Microphone track ended (e.g. Bluetooth headset disconnected): restart on the current default input.
  if (isStale(gen) || machine.state !== "LISTENING") return;
  interrupt("The microphone input changed. Reconnecting…");
}

// ---------- backend ----------
function blobToBase64(blob) {
  return blob.arrayBuffer().then(buffer => {
    const bytes = new Uint8Array(buffer);
    let binary = "";
    for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(binary);
  });
}

function requestError(message, extra) { return Object.assign(new Error(message), extra); }

/** POST/GET JSON with timeout, cancellation and at most one retry for retryable failures. */
async function callBackend(url, body, gen, { attempts = 2, method = "POST" } = {}) {
  for (let attempt = 1; ; attempt++) {
    const controller = new AbortController();
    session.controller = controller;
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; controller.abort(); }, REQUEST_TIMEOUT_MS);
    let response = null, data = {}, error = null;
    try {
      response = await fetch(url, {
        method, signal: controller.signal,
        headers: { "Content-Type": "application/json", "x-app-access-code": accessCode() },
        body: method === "POST" ? JSON.stringify(body) : undefined
      });
      data = await response.json().catch(() => ({}));
    } catch (cause) {
      error = requestError(timedOut ? "The server took too long to respond." : navigator.onLine === false ? "You are offline." : "Could not reach the translation server.",
        { code: timedOut ? "timeout" : "network", retryable: true, retryAfter: 1 });
    } finally {
      clearTimeout(timer);
      if (session.controller === controller) session.controller = null;
    }
    if (gen !== undefined && isStale(gen)) throw new StaleError();
    if (response && response.ok) return data;
    if (!error) {
      const status = response.status;
      const header = response.headers && typeof response.headers.get === "function" ? Number(response.headers.get("retry-after")) : NaN;
      error = requestError(status === 404 ? "The AI backend is not deployed on this site." : data.error || `Request failed (HTTP ${status}).`, {
        status, code: data.code || "http_" + status,
        retryable: data.retryable === true || [429, 503, 504].includes(status),
        retryAfter: Number.isFinite(header) && header >= 0 ? header : (data.retryAfter || 2)
      });
    }
    if (!error.retryable || attempt >= attempts) throw error;
    const wait = Math.min(Math.max(error.retryAfter || 1, 1), 8);
    setHint(`${error.code === "rate_limited" ? "Service busy" : "Connection problem"} — retrying in ${wait}s…`);
    await delay(wait * 1000);
    if (gen !== undefined && isStale(gen)) throw new StaleError();
  }
}

function contextTurns() {
  return session.history.slice(Math.max(session.contextStart, session.history.length - CONTEXT_TURNS))
    .map(t => ({ original: t.original, translated: t.translated, sourceLanguage: t.sourceLanguage }));
}

async function translateTurn(gen, blob, mimeType) {
  setHint("Translating…");
  const languages = currentLanguages();
  let result;
  try {
    const audioBase64 = await blobToBase64(blob);
    if (isStale(gen)) return;
    const body = { audioBase64, mimeType, deferSpeech: true, context: contextTurns() };
    if (languages.auto) Object.assign(body, { sourceLanguage: "auto", languagePair: languages.pair });
    else Object.assign(body, { sourceLanguage: languages.sourceLanguage, targetLanguage: languages.targetLanguage });
    result = await callBackend(API.translate, body, gen);
  } catch (error) {
    if (error instanceof StaleError || isStale(gen)) return;
    if (error.code === "no_speech") {
      machine.send("NO_SPEECH");
      setHint(machine.state === "LISTENING" ? "No speech recognised. Still listening…" : "No speech was recognised. Try again closer to the microphone.");
      return continueListening(gen);
    }
    if (error.status === 401 || error.code === "access") $("settings").open = true;
    // Transient failures (timeouts, malformed AI output, unsupported language, …) let a
    // hands-free session continue with the next utterance; setup problems stop it.
    return fail(error.message || "Could not complete this translation.", { retryable: !FATAL_CODES.has(error.code) });
  }
  if (isStale(gen)) return;
  const turn = {
    id: Date.now() + "-" + Math.random().toString(36).slice(2, 8),
    original: String(result.originalText || ""), translated: String(result.translatedText || ""),
    sourceLanguage: result.sourceLanguage || languages.sourceLanguage,
    targetLanguage: result.targetLanguage || languages.targetLanguage,
    speechProvider: result.speechProvider, at: new Date().toISOString()
  };
  if (!turn.translated) return fail("The translation was empty. Please repeat.", { retryable: true });
  addHistory(turn);
  machine.send("TRANSLATED");
  setHint(`Speaking ${languageLabel(turn.targetLanguage)} translation…`);
  const outcome = await speak(turn, gen);
  if (isStale(gen)) return;
  if (outcome === "completed") {
    await delay(POST_PLAYBACK_GUARD_MS); // feedback guard: never reopen the mic while output may still be audible
    if (isStale(gen) || machine.state !== "SPEAKING") return;
    if (!languages.auto) $("direction").value = $("direction").value === "reply" ? "incoming" : "reply";
    machine.send("PLAYBACK_DONE");
    if (machine.state === "IDLE") setHint("Turn complete. Tap to speak the next turn, or Replay.");
    return continueListening(machine.generation);
  }
  if (outcome === "failed") {
    machine.send("PLAYBACK_FAILED");
    session.lastError = { retryable: true };
    $("errorText").textContent = "Translated speech could not be played.";
    setHint("Translated speech could not be played. Tap Replay, or Resume to keep talking.");
    scheduleAutoRecovery(machine.generation, true);
  }
}

function continueListening(gen) {
  if (!isStale(gen) && machine.state === "LISTENING") void listen();
}

function addHistory(turn) {
  session.history.push(turn);
  if (session.history.length > MAX_HISTORY) {
    session.history.splice(0, session.history.length - MAX_HISTORY);
    session.contextStart = Math.max(0, session.contextStart - 1);
  }
  if ($("keepHistory").checked) store.set("vb-history", session.history.map(({ speechProvider, ...t }) => t));
  renderHistory();
}

// ---------- speech output ----------
function base64ToBlob(base64, type) {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new Blob([bytes], { type });
}

function rememberSpeech(speech) {
  if (session.lastSpeech && session.lastSpeech.url && session.lastSpeech.url !== speech.url) URL.revokeObjectURL(session.lastSpeech.url);
  session.lastSpeech = speech;
}

function deviceSpeechAvailable() {
  return !!(window.speechSynthesis && window.SpeechSynthesisUtterance);
}

async function speak(turn, gen) {
  const useDevice = $("voice").value === "device" || turn.speechProvider === "device";
  if (!useDevice) {
    try {
      const data = await callBackend(API.speech, { text: turn.translated, language: turn.targetLanguage }, gen);
      if (typeof data.audioBase64 !== "string" || !data.audioBase64) throw requestError("Server voice returned no audio.", { code: "empty_audio" });
      const url = URL.createObjectURL(base64ToBlob(data.audioBase64, data.audioMimeType || "audio/mpeg"));
      rememberSpeech({ url, text: turn.translated, language: turn.targetLanguage });
      return await playAudio(url, gen);
    } catch (error) {
      if (error instanceof StaleError || isStale(gen)) return "canceled";
      if (!deviceSpeechAvailable()) return "failed";
      setHint(error.code === "device_speech" ? "Using the device voice…" : "Server voice unavailable — using the device voice.");
    }
  }
  rememberSpeech({ url: null, text: turn.translated, language: turn.targetLanguage });
  return speakOnDevice(turn.translated, turn.targetLanguage, gen);
}

/** Resolve with "completed" only after the audio element reports `ended`. */
function playAudio(url, gen) {
  return new Promise(resolve => {
    const audio = new Audio(url);
    let settled = false, watchdog = null;
    const finish = outcome => {
      if (settled) return;
      settled = true;
      clearTimeout(watchdog);
      if (session.stopPlayback === stop) session.stopPlayback = null;
      audio.removeEventListener("ended", ended);
      audio.removeEventListener("error", failed);
      try { audio.pause(); } catch {}
      resolve(outcome);
    };
    const ended = () => finish("completed");
    const failed = () => finish("failed");
    const stop = (outcome = "canceled") => finish(outcome);
    session.stopPlayback = stop;
    audio.addEventListener("ended", ended, { once: true });
    audio.addEventListener("error", failed, { once: true });
    audio.addEventListener("loadedmetadata", () => {
      if (Number.isFinite(audio.duration) && audio.duration > 0) {
        clearTimeout(watchdog);
        watchdog = setTimeout(failed, audio.duration * 1000 + 5000);
      }
    }, { once: true });
    watchdog = setTimeout(failed, 120000);
    const sinkReady = session.outputDeviceId && typeof audio.setSinkId === "function"
      ? audio.setSinkId(session.outputDeviceId).catch(() => {}) : Promise.resolve();
    sinkReady.then(() => {
      if (settled || isStale(gen)) return finish("canceled");
      return audio.play();
    }).catch(failed);
  });
}

function pickVoice(language) {
  const voices = window.speechSynthesis.getVoices ? window.speechSynthesis.getVoices() : [];
  const norm = s => String(s || "").replace("_", "-").toLowerCase();
  const want = norm(language);
  const base = want.split("-")[0];
  const aliases = base === "fil" ? ["fil", "tl"] : [base];
  return voices.find(v => norm(v.lang) === want)
    || voices.find(v => aliases.includes(norm(v.lang).split("-")[0]))
    || null;
}

/** Device (Android/browser) text-to-speech. Completion comes from the utterance `end` event. */
function speakOnDevice(text, language, gen) {
  if (!deviceSpeechAvailable()) return Promise.resolve("failed");
  return new Promise(resolve => {
    const synth = window.speechSynthesis;
    const utterance = new SpeechSynthesisUtterance(text);
    utterance.lang = language === "ar" ? "ar-SA" : language;
    const voice = pickVoice(language);
    if (voice) utterance.voice = voice;
    utterance.rate = 1;
    let settled = false, watchdog = null;
    const finish = outcome => {
      if (settled) return;
      settled = true;
      clearTimeout(watchdog);
      if (session.stopPlayback === stop) session.stopPlayback = null;
      utterance.onend = utterance.onerror = null;
      resolve(outcome);
    };
    const stop = (outcome = "canceled") => { finish(outcome); try { synth.cancel(); } catch {} };
    session.stopPlayback = stop;
    utterance.onend = () => finish("completed");
    utterance.onerror = event => finish(event && (event.error === "interrupted" || event.error === "canceled") ? "canceled" : "failed");
    // Some Android engines occasionally omit `end`: poll `speaking` after the expected duration.
    const expectedMs = Math.min(60000, 1500 + text.length * 90);
    const check = () => {
      if (settled) return;
      if (synth.speaking) watchdog = setTimeout(check, 1000);
      else finish("completed");
    };
    watchdog = setTimeout(check, expectedMs);
    if (isStale(gen)) return finish("canceled");
    try {
      if (synth.speaking || synth.pending) synth.cancel();
      synth.speak(utterance);
    } catch { finish("failed"); }
  });
}

async function replayLast() {
  if (machine.isActive() || !session.lastSpeech) return;
  const gen = machine.generation;
  const speech = session.lastSpeech;
  $("play").disabled = true;
  setHint("Replaying the last translation…");
  const outcome = speech.url ? await playAudio(speech.url, gen) : await speakOnDevice(speech.text, speech.language, gen);
  if (isStale(gen)) return;
  setHint(outcome === "completed" ? "Replay finished." : "Replay could not be played.");
  render();
}

// ---------- session control ----------
function cancelInFlight() {
  if (session.controller) { session.controller.abort(); session.controller = null; }
  if (session.stopPlayback) session.stopPlayback("canceled");
  if (session.recoveryTimer) { clearTimeout(session.recoveryTimer); session.recoveryTimer = null; }
  session.forceSend = false;
  releaseMicrophone();
}

async function startConversation() {
  if (machine.isActive()) return stopConversation();
  if (!accessCode()) {
    $("settings").open = true;
    setHint("Enter the private app access code first.");
    $("accessCode").focus();
    return;
  }
  if (machine.state !== "IDLE" && machine.state !== "CANCELLED" && machine.state !== "ERROR") return;
  machine.continuous = $("continuous").checked;
  cancelInFlight();
  session.contextStart = session.history.length;
  if (!machine.send("START")) return;
  void acquireWakeLock();
  if (navigator.onLine === false) return interrupt("You are offline. Waiting for the connection…");
  await listen();
}

function stopConversation(message) {
  cancelInFlight();
  machine.send("STOP");
  releaseWakeLock();
  setHint(message || "Conversation ended. The microphone is off.");
  render();
}

function skipSpeaking() {
  if (machine.state === "SPEAKING" && session.stopPlayback) session.stopPlayback("completed");
}

function fail(message, { retryable = true } = {}) {
  cancelInFlight();
  session.lastError = { message, retryable };
  if (!machine.send("FAIL")) return;
  $("errorText").textContent = message;
  setHint(message);
  scheduleAutoRecovery(machine.generation, retryable);
}

/** In automatic mode, transient failures resume listening without user action. */
function scheduleAutoRecovery(gen, retryable) {
  if (!retryable || !machine.continuous) return;
  session.recoveryTimer = setTimeout(() => {
    session.recoveryTimer = null;
    if (!isStale(gen) && machine.state === "ERROR") resume();
  }, RECOVERY_DELAY_MS);
}

function resume() {
  if (machine.state !== "ERROR" || !machine.send("RETRY")) return;
  tryRecover();
}

function interrupt(message) {
  if (!machine.isActive()) return;
  cancelInFlight();
  machine.send("INTERRUPT");
  setHint(message);
  tryRecover();
}

function tryRecover() {
  if (machine.state !== "RECOVERY") return;
  if (navigator.onLine === false) { setHint("Offline — translation needs a connection. Waiting…"); return; }
  if (document.hidden) { setHint("Paused while the app is in the background."); return; }
  const gen = machine.generation;
  if (session.recoveryTimer) clearTimeout(session.recoveryTimer);
  session.recoveryTimer = setTimeout(() => {
    session.recoveryTimer = null;
    if (isStale(gen) || machine.state !== "RECOVERY") return;
    if (machine.send("RECOVERED")) { setHint("Reconnected. Listening…"); void listen(); }
  }, 300);
}

async function acquireWakeLock() {
  try { if (navigator.wakeLock && !session.wakeLock) session.wakeLock = await navigator.wakeLock.request("screen"); } catch {}
}
function releaseWakeLock() {
  try { if (session.wakeLock) session.wakeLock.release(); } catch {}
  session.wakeLock = null;
}

async function checkBackend() {
  if (!accessCode()) { setConnection(navigator.onLine === false ? "Offline" : "Access code needed", false); return; }
  if (navigator.onLine === false) { setConnection("Offline", false); return; }
  try {
    const data = await callBackend(API.health, {}, undefined, { attempts: 1 });
    session.backend = data;
    setConnection(`Connected · ${data.translationProvider} · ${data.speechProvider === "device" ? "device voice" : data.speechProvider + " voice"}`, true);
  } catch (error) {
    session.backend = null;
    setConnection(error.status === 401 ? "Wrong access code" : error.message || "Backend unavailable", false);
  }
}

async function refreshOutputDevices() {
  const select = $("output");
  const supported = typeof HTMLMediaElement !== "undefined" && HTMLMediaElement.prototype && "setSinkId" in HTMLMediaElement.prototype;
  $("outputRow").hidden = !supported;
  if (!supported || !navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) return;
  try {
    const outputs = (await navigator.mediaDevices.enumerateDevices()).filter(d => d.kind === "audiooutput");
    select.textContent = "";
    const def = document.createElement("option");
    def.value = ""; def.textContent = "System default";
    select.append(def);
    outputs.filter(d => d.deviceId && d.deviceId !== "default").forEach((d, i) => {
      const option = document.createElement("option");
      option.value = d.deviceId; option.textContent = d.label || `Output ${i + 1}`;
      select.append(option);
    });
    select.value = outputs.some(d => d.deviceId === session.outputDeviceId) ? session.outputDeviceId : "";
    session.outputDeviceId = select.value;
  } catch {}
}

// ---------- settings persistence ----------
const SETTING_IDS = ["source", "target", "continuous", "autoDetect", "direction", "voice", "pause", "keepHistory", "rememberCode"];
function saveSettings() {
  const settings = {};
  for (const id of SETTING_IDS) settings[id] = $(id).type === "checkbox" ? $(id).checked : $(id).value;
  store.set("vb-settings", settings);
  if ($("rememberCode").checked) store.set("vb-code", accessCode()); else store.remove("vb-code");
  if (!$("keepHistory").checked) store.remove("vb-history");
  else store.set("vb-history", session.history.map(({ speechProvider, ...t }) => t));
  machine.continuous = $("continuous").checked;
  render();
}
function loadSettings() {
  const settings = store.get("vb-settings", null);
  if (settings) for (const id of SETTING_IDS) {
    if (!(id in settings)) continue;
    if ($(id).type === "checkbox") $(id).checked = !!settings[id]; else $(id).value = settings[id];
  }
  const code = store.get("vb-code", "");
  if ($("rememberCode").checked && code) $("accessCode").value = code;
  if ($("keepHistory").checked) {
    const saved = store.get("vb-history", []);
    if (Array.isArray(saved)) session.history = saved.filter(t => t && typeof t.original === "string" && typeof t.translated === "string").slice(-MAX_HISTORY);
  }
  machine.continuous = $("continuous").checked;
  if (!accessCode()) $("settings").open = true; // first run: show where the access code goes
}

function clearHistory() {
  session.history = [];
  session.contextStart = 0;
  store.remove("vb-history");
  if (!machine.isActive() && session.lastSpeech) { rememberSpeech({ url: null, text: "", language: "" }); session.lastSpeech = null; }
  renderHistory();
  render();
}

// ---------- wiring ----------
$("start").addEventListener("click", () => { void startConversation(); });
$("test").addEventListener("click", finishTurnNow);
$("stop").addEventListener("click", () => stopConversation());
$("skip").addEventListener("click", skipSpeaking);
$("play").addEventListener("click", () => { void replayLast(); });
$("resume").addEventListener("click", resume);
$("clear").addEventListener("click", event => { event.preventDefault(); clearHistory(); });
$("accessCode").addEventListener("change", () => { saveSettings(); void checkBackend(); });
$("output").addEventListener("change", () => { session.outputDeviceId = $("output").value; });
for (const id of SETTING_IDS) $(id).addEventListener("change", saveSettings);

window.addEventListener("online", () => { setConnection("Online", true); void checkBackend(); tryRecover(); });
window.addEventListener("offline", () => {
  setConnection("Offline", false);
  if (machine.state === "LISTENING" || machine.state === "PROCESSING" || machine.state === "TRANSLATING") interrupt("Offline — waiting for the connection…");
});
document.addEventListener("visibilitychange", () => {
  if (document.hidden) {
    // Android suspends background microphones and audio: pause cleanly, resume on return.
    if (machine.isActive() && machine.state !== "RECOVERY") interrupt("Paused while the app is in the background.");
  } else {
    if (machine.isActive()) void acquireWakeLock();
    tryRecover();
  }
});
if (navigator.mediaDevices && navigator.mediaDevices.addEventListener) {
  navigator.mediaDevices.addEventListener("devicechange", () => { void refreshOutputDevices(); });
}

loadSettings();
renderHistory();
render();
void refreshOutputDevices();
void checkBackend();
if (window.speechSynthesis && window.speechSynthesis.getVoices) window.speechSynthesis.getVoices(); // warm voice list

// ---------- service worker & updates ----------
if ("serviceWorker" in navigator && location.protocol.startsWith("http")) {
  window.addEventListener("load", () => {
    const hadController = !!navigator.serviceWorker.controller;
    navigator.serviceWorker.addEventListener("controllerchange", () => {
      if (hadController) $("updateBanner").hidden = false;
    });
    navigator.serviceWorker.register("./service-worker.js").then(registration => {
      document.addEventListener("visibilitychange", () => { if (!document.hidden) registration.update().catch(() => {}); });
    }).catch(error => console.warn("Service worker registration failed:", error));
  });
  $("reload").addEventListener("click", () => location.reload());
}
