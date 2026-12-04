const $ = id => document.getElementById(id);

const MAX_RECORDING_MS = 20000;
const API_ENDPOINT = "/.netlify/functions/translate-turn";

let mediaStream = null;
let mediaRecorder = null;
let recordingTimer = null;
let recordingMimeType = "audio/webm";
let lastAudioUrl = null;
let isProcessing = false;
let translationController = null;
let activeAudio = null;
let cancelPlayback = null;
let requestingMic = false;
let microphoneRequestGeneration = 0;
let stopSilenceMonitor = null;

// Local amplitude-based endpointing; manual finish remains available.
function monitorSpeechEnd(stream, recorder, generation) {
  const Context = window.AudioContext || window.webkitAudioContext;
  if (!Context) return;
  let context, source, timer, cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    if (stopSilenceMonitor === cleanup) stopSilenceMonitor = null;
    clearInterval(timer);
    try { source?.disconnect(); } catch {}
    try { context?.close().catch(() => {}); } catch {}
  };
  try {
    context = new Context();
    source = context.createMediaStreamSource(stream);
    const analyser = context.createAnalyser();
    analyser.fftSize = 1024;
    source.connect(analyser);
    const samples = new Float32Array(analyser.fftSize);
    let voicedFrames = 0, lastVoice = 0;
    stopSilenceMonitor = cleanup;
    context.resume().catch(() => {});
    timer = setInterval(() => {
      if (generation !== microphoneRequestGeneration || recorder.state !== "recording") { cleanup(); return; }
      if (context.state !== "running") return;
      analyser.getFloatTimeDomainData(samples);
      const rms = Math.sqrt(samples.reduce((sum, x) => sum + x * x, 0) / samples.length);
      const now = performance.now();
      if (rms >= 0.025) { voicedFrames++; lastVoice = now; }
      else if (voicedFrames >= 5 && now - lastVoice >= 1500) finishRecording();
    }, 100);
  } catch { cleanup(); }
}

function setStatus(message, micOn = false) {
  $("status").textContent = "● " + message;
  $("micstatus").textContent = micOn ? "MIC ON" : "MIC OFF";
}

function setHint(message) {
  $("hint").textContent = message;
}

function setRecordingUi(recording) {
  $("start").disabled = recording || isProcessing || !!activeAudio || requestingMic;
  $("test").disabled = !recording || isProcessing;
  $("stop").disabled = !mediaStream && !recording && !activeAudio && !requestingMic && !isProcessing;
  $("play").disabled = !lastAudioUrl || recording || !!mediaStream || requestingMic || isProcessing || !!activeAudio;
  $("start").innerHTML = recording
    ? "<span>🎙</span><strong>RECORDING</strong>"
    : "<span>🎙</span><strong>RECORD TURN</strong>";
  $("start").classList.toggle("active", recording);
}

function releaseMicrophone() {
  if (stopSilenceMonitor) { stopSilenceMonitor(); stopSilenceMonitor = null; }
  if (recordingTimer) {
    clearTimeout(recordingTimer);
    recordingTimer = null;
  }
  if (mediaStream) {
    mediaStream.getTracks().forEach(track => track.stop());
    mediaStream = null;
  }
  mediaRecorder = null;
  setRecordingUi(false);
}

function getPreferredMimeType() {
  if (!window.MediaRecorder) return "";
  const choices = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4", "audio/ogg;codecs=opus"];
  return choices.find(type => MediaRecorder.isTypeSupported(type)) || "";
}

async function startRecording() {
  if (mediaStream || isProcessing || activeAudio || requestingMic) return;

  if (!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder) {
    setHint("This browser does not support microphone recording. Open the site in current Chrome over HTTPS.");
    return;
  }

  if (!$("accessCode").value.trim()) {
    setHint("Enter the private app access code first.");
    $("accessCode").focus();
    return;
  }

  const generation = ++microphoneRequestGeneration;
  try {
    requestingMic = true;
    setRecordingUi(false);
    setStatus("Requesting microphone");
    setHint("Allow microphone access if Chrome asks.");
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true }
    });

    if (generation !== microphoneRequestGeneration) {
      stream.getTracks().forEach(track => track.stop());
      return;
    }
    mediaStream = stream;
    requestingMic = false;
    recordingMimeType = getPreferredMimeType();
    mediaRecorder = new MediaRecorder(mediaStream, recordingMimeType ? { mimeType: recordingMimeType } : undefined);
    const recorder = mediaRecorder;
    const chunks = [];
    const mimeType = recordingMimeType;
    recorder.addEventListener("dataavailable", event => {
      if (generation === microphoneRequestGeneration && event.data && event.data.size) chunks.push(event.data);
    });
    // Fatal recorder errors may be followed by dataavailable and stop.
    // https://developer.mozilla.org/en-US/docs/Web/API/MediaRecorder/start
    recorder.addEventListener("error", () => {
      if (generation !== microphoneRequestGeneration || mediaRecorder !== recorder) return;
      ++microphoneRequestGeneration;
      if ($("continuous")) $("continuous").checked = false;
      releaseMicrophone();
      setStatus("Ready");
      setHint("Recording failed. Please start a new turn.");
    }, { once: true });
    recorder.addEventListener("stop", () => {
      if (generation === microphoneRequestGeneration && mediaRecorder === recorder) {
        void handleRecordingStopped(recorder, chunks, mimeType);
      }
    }, { once: true });
    mediaRecorder.start(500);
    monitorSpeechEnd(stream, recorder, generation);

    setStatus("Recording", true);
    setHint("Recording this speaker's turn. Pausing after speech finishes the turn automatically when supported; you can also tap Finish & translate.");
    setRecordingUi(true);
    recordingTimer = setTimeout(() => {
      if (generation === microphoneRequestGeneration && mediaRecorder === recorder && recorder.state === "recording") {
        setHint("20-second recording limit reached. Processing this turn.");
        recorder.stop();
      }
    }, MAX_RECORDING_MS);
  } catch (error) {
    if (generation !== microphoneRequestGeneration) return;
    requestingMic = false;
    releaseMicrophone();
    setStatus("Ready");
    if (error.name === "NotAllowedError" || error.name === "PermissionDeniedError") {
      setHint("Microphone permission denied. Allow microphone access in Chrome site settings.");
    } else {
      setHint(error.message || "Could not start microphone recording.");
    }
  }
}

function finishRecording() {
  if (stopSilenceMonitor) { stopSilenceMonitor(); stopSilenceMonitor = null; }
  if (mediaRecorder?.state === "recording") {
    mediaRecorder.stop();
    setStatus("Preparing audio");
    setHint("Recording stopped. Preparing your translation…");
  }
}

function endSession() {
  if ($("continuous")) $("continuous").checked = false;
  ++microphoneRequestGeneration;
  if (translationController) translationController.abort();
  requestingMic = false;
  if (cancelPlayback) cancelPlayback();
  if (mediaRecorder?.state === "recording") {
    mediaRecorder.stop();
  }
  releaseMicrophone();
  setStatus("Ready");
  setHint("Session ended. Your microphone is off.");
}

function blobToBase64(blob) {
  return blob.arrayBuffer().then(buffer => {
    const bytes = new Uint8Array(buffer);
    let binary = "";
    const chunkSize = 0x8000;
    for (let i = 0; i < bytes.length; i += chunkSize) {
      binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
    }
    return btoa(binary);
  });
}

async function handleRecordingStopped(recorder, chunks, fallbackMimeType) {
  if (recordingTimer) {
    clearTimeout(recordingTimer);
    recordingTimer = null;
  }
  const mimeType = recorder.mimeType || chunks.find(chunk => chunk.type)?.type || fallbackMimeType || "audio/webm";
  const audioBlob = new Blob(chunks, { type: mimeType });
  releaseMicrophone();

  if (!audioBlob.size) {
    setStatus("Ready");
    setHint("No audio was captured. Please try again.");
    return;
  }

  await sendForTranslation(audioBlob, mimeType);
}

async function sendForTranslation(audioBlob, mimeType) {
  const generation = microphoneRequestGeneration;
  let restart = false;
  const controller = new AbortController();
  translationController = controller;
  isProcessing = true;
  $("start").disabled = true;
  $("test").disabled = true;
  $("stop").disabled = false;
  $("play").disabled = true;
  setStatus("Translating");
  setHint("Sending this short audio turn securely for speech recognition and translation…");

  try {
    const isReply = $("direction").value === "reply";
    const sourceLanguage = isReply ? $("target").value : $("source").value;
    const targetLanguage = isReply ? $("source").value : $("target").value;
    const audioBase64 = await blobToBase64(audioBlob);

    if (controller.signal.aborted) return;
    const response = await fetch(API_ENDPOINT, {
      signal: controller.signal,
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-app-access-code": $("accessCode").value.trim()
      },
      body: JSON.stringify({ audioBase64, mimeType, sourceLanguage, targetLanguage })
    });

    const result = await response.json().catch(() => ({}));
    if (controller.signal.aborted) return;
    if (!response.ok) {
      if (response.status === 404) {
        throw new Error("AI backend is not deployed on this website yet. The Netlify deployment is the next setup step.");
      }
      throw new Error(result.error || "Translation request failed.");
    }

    $("original").textContent = result.originalText;
    $("translated").textContent = result.translatedText;
    $("original").classList.remove("muted");
    $("translated").classList.remove("muted");

    if (lastAudioUrl) URL.revokeObjectURL(lastAudioUrl);
    lastAudioUrl = null;
    if (typeof result.audioBase64 !== "string" || !result.audioBase64.trim()) {
      throw new Error("Translation audio is unavailable. Please try again.");
    }
    const audioBytes = Uint8Array.from(atob(result.audioBase64), char => char.charCodeAt(0));
    if (!audioBytes.length) throw new Error("Translation audio is empty. Please try again.");
    const audioBlobResult = new Blob([audioBytes], { type: result.audioMimeType || "audio/mpeg" });
    lastAudioUrl = URL.createObjectURL(audioBlobResult);
    $("play").disabled = false;

    setStatus("Translation ready");
    setHint("Translation complete. Tap Play translation to hear the generated voice.");
    const outcome = await playTranslation();
    restart = outcome === "completed" && $("continuous")?.checked === true && !controller.signal.aborted && generation === microphoneRequestGeneration;
    if (restart) $("direction").value = isReply ? "incoming" : "reply";
  } catch (error) {
    if (controller.signal.aborted) return;
    setStatus("Ready");
    setHint(error.message || "Could not complete this translation.");
  } finally {
    translationController = null;
    isProcessing = false;
    setRecordingUi(false);
    if (restart && generation === microphoneRequestGeneration && $("continuous")?.checked === true) void startRecording();
  }
}

async function playTranslation() {
  if (!lastAudioUrl || activeAudio || mediaStream || requestingMic) return "unavailable";
  const audio = new Audio(lastAudioUrl);
  activeAudio = audio;
  setRecordingUi(false);
  setStatus("Playing translation");
  try {
    const outcome = await new Promise((resolve, reject) => {
      let settled = false;
      const finish = (error, outcome) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        audio.removeEventListener("ended", ended);
        audio.removeEventListener("error", failed);
        if (cancelPlayback === canceled) cancelPlayback = null;
        audio.pause();
        error ? reject(error) : resolve(outcome);
      };
      const ended = () => finish(null, "completed");
      const canceled = () => finish(null, "canceled");
      const failed = () => finish(new Error("Audio playback failed"));
      const timeout = setTimeout(() => failed(), 120000);
      cancelPlayback = canceled;
      audio.addEventListener("ended", ended, { once: true });
      audio.addEventListener("error", failed, { once: true });
      Promise.resolve().then(() => { if (cancelPlayback === canceled) return audio.play(); }).catch(finish);
    });
    if (outcome === "completed") setStatus("Ready");
    return outcome;
  } catch {
    setStatus("Ready");
    setHint("Translation is ready. Tap Play translation to start audio playback.");
    return "failed";
  } finally {
    activeAudio = null;
    setRecordingUi(false);
  }
}

$("start").addEventListener("click", startRecording);
$("test").addEventListener("click", finishRecording);
$("stop").addEventListener("click", endSession);
$("play").addEventListener("click", playTranslation);

$("clear").addEventListener("click", () => {
  if (isProcessing || requestingMic || mediaStream) return;
  if (cancelPlayback) cancelPlayback();
  $("original").textContent = "Waiting for speech…";
  $("translated").textContent = "Translation will appear here.";
  $("original").classList.add("muted");
  $("translated").classList.add("muted");
  $("play").disabled = true;
  if (lastAudioUrl) {
    URL.revokeObjectURL(lastAudioUrl);
    lastAudioUrl = null;
  }
});

if ("serviceWorker" in navigator && location.protocol.startsWith("http")) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("./service-worker.js").catch(error => {
      console.warn("Service worker registration failed:", error);
    });
  });
}
