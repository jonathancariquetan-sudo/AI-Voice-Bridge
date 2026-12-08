// Provider configuration. Translation (speech recognition + translation) and
// speech synthesis are selected independently. No provider is ever switched
// to implicitly when its credentials are missing: misconfiguration is reported.
import { MODEL_PATTERN } from "./gemini-translation.mjs";

export const TRANSLATION_PROVIDERS = ["openai", "gemini"];
export const SPEECH_PROVIDERS = ["openai", "gemini", "device"];

const num = (value, fallback, min, max) => {
  const n = Number(value);
  return Number.isFinite(n) && n >= min && n <= max ? n : fallback;
};

export function resolveConfig(env = process.env) {
  const errors = [];
  const translationProvider = (env.TRANSLATION_PROVIDER || "openai").trim().toLowerCase();
  // Backward compatible default: existing deployments with an OpenAI key keep OpenAI speech.
  // Without an OpenAI key the default is on-device speech (free, no extra credentials).
  const speechProvider = (env.SPEECH_PROVIDER || (env.OPENAI_API_KEY ? "openai" : "device")).trim().toLowerCase();

  if (!env.APP_ACCESS_CODE) errors.push("APP_ACCESS_CODE is not set");
  if (!TRANSLATION_PROVIDERS.includes(translationProvider)) errors.push(`TRANSLATION_PROVIDER must be one of ${TRANSLATION_PROVIDERS.join(", ")}`);
  if (!SPEECH_PROVIDERS.includes(speechProvider)) errors.push(`SPEECH_PROVIDER must be one of ${SPEECH_PROVIDERS.join(", ")}`);

  const needsOpenAI = translationProvider === "openai" || speechProvider === "openai";
  const needsGemini = translationProvider === "gemini" || speechProvider === "gemini";
  if (needsOpenAI && !env.OPENAI_API_KEY) errors.push("OPENAI_API_KEY is required for the selected OpenAI provider");
  if (needsGemini && !env.GEMINI_API_KEY) errors.push("GEMINI_API_KEY is required for the selected Gemini provider");
  if (translationProvider === "gemini" && !MODEL_PATTERN.test(env.GEMINI_MODEL || "")) errors.push("GEMINI_MODEL must name a Gemini model for translation");
  if (speechProvider === "gemini" && !MODEL_PATTERN.test(env.GEMINI_TTS_MODEL || "")) errors.push("GEMINI_TTS_MODEL must name a Gemini text-to-speech model");

  return {
    ok: errors.length === 0,
    errors,
    accessCode: env.APP_ACCESS_CODE || "",
    translationProvider,
    speechProvider,
    openai: {
      apiKey: env.OPENAI_API_KEY || "",
      transcriptionModel: env.OPENAI_TRANSCRIPTION_MODEL || "gpt-4o-mini-transcribe",
      translationModel: env.OPENAI_TRANSLATION_MODEL || "gpt-6.1-sol",
      ttsModel: env.OPENAI_TTS_MODEL || "gpt-4o-mini-tts",
      ttsVoice: env.OPENAI_TTS_VOICE || "alloy"
    },
    gemini: {
      apiKey: env.GEMINI_API_KEY || "",
      model: env.GEMINI_MODEL || "",
      ttsModel: env.GEMINI_TTS_MODEL || "",
      ttsVoice: env.GEMINI_TTS_VOICE || "Kore"
    },
    translationTimeoutMs: num(env.TRANSLATION_TIMEOUT_MS, 9000, 1000, 60000),
    speechTimeoutMs: num(env.SPEECH_TIMEOUT_MS, 9000, 1000, 60000)
  };
}
