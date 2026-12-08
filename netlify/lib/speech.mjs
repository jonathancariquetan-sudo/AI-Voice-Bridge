import * as openai from "./openai-provider.mjs";
import * as gemini from "./gemini-speech.mjs";
import { ProviderError } from "./provider-error.mjs";

export const MAX_SPEECH_CHARS = 1200;

/** Server-side speech synthesis for the configured provider. "device" never reaches here. */
export async function synthesize(config, { text, language, signal, fetchImpl = fetch }) {
  if (typeof text !== "string" || !text.trim()) throw new ProviderError("bad_request", "Text to speak is required.", { status: 400 });
  if (text.length > MAX_SPEECH_CHARS) throw new ProviderError("too_large", "Text to speak is too long.", { status: 413 });
  if (config.speechProvider === "openai") {
    return openai.synthesizeSpeech({ apiKey: config.openai.apiKey, model: config.openai.ttsModel, voice: config.openai.ttsVoice, text, timeoutMs: config.speechTimeoutMs, signal, fetchImpl });
  }
  if (config.speechProvider === "gemini") {
    return gemini.synthesizeSpeech({ apiKey: config.gemini.apiKey, model: config.gemini.ttsModel, voice: config.gemini.ttsVoice, text, language, timeoutMs: config.speechTimeoutMs, signal, fetchImpl });
  }
  throw new ProviderError("device_speech", "Speech is generated on the device for this deployment.", { status: 409 });
}
