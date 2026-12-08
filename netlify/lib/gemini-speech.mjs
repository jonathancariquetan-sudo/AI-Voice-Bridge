// Gemini text-to-speech adapter. Gemini TTS models return 16-bit mono PCM
// (raw `audio/L16;rate=24000` or an already wrapped WAV). Browsers cannot play
// raw PCM in <audio>, so raw PCM is wrapped in a RIFF/WAV header here.
import { ProviderError, upstreamError, fetchFailure, withDeadline } from "./provider-error.mjs";
import { GEMINI_BASE_URL, MODEL_PATTERN } from "./gemini-translation.mjs";
import { languageName } from "./languages.mjs";

const VOICE_PATTERN = /^[A-Za-z][A-Za-z0-9_-]{0,40}$/;

export function pcmToWav(pcm, { sampleRate = 24000, channels = 1, bitsPerSample = 16 } = {}) {
  const header = Buffer.alloc(44);
  const byteRate = sampleRate * channels * bitsPerSample / 8;
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write("WAVE", 8, "ascii");
  header.write("fmt ", 12, "ascii");
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(channels * bitsPerSample / 8, 32);
  header.writeUInt16LE(bitsPerSample, 34);
  header.write("data", 36, "ascii");
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

export function parseRate(mimeType) {
  const match = /rate=(\d{4,6})/i.exec(mimeType || "");
  const rate = match ? Number(match[1]) : 24000;
  return rate >= 8000 && rate <= 96000 ? rate : 24000;
}

export async function synthesizeSpeech({ apiKey, model, voice = "Kore", text, language, timeoutMs = 9000, signal, fetchImpl = fetch }) {
  if (!apiKey || !model || !MODEL_PATTERN.test(model) || !VOICE_PATTERN.test(voice)) {
    throw new ProviderError("config", "Gemini speech configuration incomplete", { status: 503, provider: "gemini" });
  }
  let result;
  try {
    result = await withDeadline(timeoutMs, signal, async deadline => {
      const response = await fetchImpl(GEMINI_BASE_URL + model + ":generateContent", {
      method: "POST",
      signal: deadline,
      headers: { "x-goog-api-key": apiKey, "Content-Type": "application/json" },
      body: JSON.stringify({
        // Only the text to be spoken: style directives risk being read aloud.
        contents: [{ role: "user", parts: [{ text }] }],
        generationConfig: {
          responseModalities: ["AUDIO"],
          speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } } }
        }
      })
      });
      if (!response.ok) throw upstreamError("gemini", "speech", response);
      try { return await response.json(); } catch (cause) {
        if (deadline.aborted) throw cause;
        throw new ProviderError("invalid_response", "Invalid Gemini speech response: unreadable body.", { status: 502, provider: "gemini", cause });
      }
    });
  } catch (error) {
    throw fetchFailure("gemini", "speech", error);
  }
  const part = result?.candidates?.[0]?.content?.parts?.find(p => p?.inlineData?.data);
  if (!part) throw new ProviderError("invalid_response", `Gemini returned no ${languageName(language)} audio.`, { status: 502, provider: "gemini" });
  const bytes = Buffer.from(part.inlineData.data, "base64");
  if (!bytes.length) throw new ProviderError("empty_audio", "Gemini returned empty audio.", { status: 502, provider: "gemini" });
  const mime = String(part.inlineData.mimeType || "");
  if (bytes.subarray(0, 4).toString("ascii") === "RIFF") return { audio: bytes, mimeType: "audio/wav" };
  if (/^audio\/(l16|pcm)/i.test(mime) || !mime) {
    if (bytes.length % 2) throw new ProviderError("invalid_response", "Gemini returned truncated PCM audio.", { status: 502, provider: "gemini" });
    return { audio: pcmToWav(bytes, { sampleRate: parseRate(mime) }), mimeType: "audio/wav" };
  }
  if (/^audio\/(wav|mpeg|mp3|ogg|webm)/i.test(mime)) return { audio: bytes, mimeType: mime.split(";")[0] };
  throw new ProviderError("invalid_response", "Gemini returned an unsupported audio format.", { status: 502, provider: "gemini" });
}
