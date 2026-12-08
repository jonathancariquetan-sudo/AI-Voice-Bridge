import { translateAudio as geminiTranslate } from "../lib/gemini-translation.mjs";
import { translateAudio as openaiTranslate } from "../lib/openai-provider.mjs";
import { synthesize } from "../lib/speech.mjs";
import { isSupportedLanguage, sanitizeContext } from "../lib/languages.mjs";
import { ProviderError } from "../lib/provider-error.mjs";
import { json, guard, readJson, errorResponse } from "../lib/http.mjs";

const MAX_AUDIO_BYTES = 3 * 1024 * 1024;
const MAX_BODY_BYTES = Math.ceil(MAX_AUDIO_BYTES * 4 / 3) + 64 * 1024;

/**
 * One conversation turn: speech recognition + translation, plus server speech
 * unless the client defers it (`deferSpeech: true`, then it calls synthesize-speech)
 * or speech is produced on the device (`speechProvider: "device"`).
 */
export default async (request) => {
  const { config, response } = guard(request);
  if (response) return response;

  try {
    const body = await readJson(request, MAX_BODY_BYTES);
    const { audioBase64, mimeType, sourceLanguage, targetLanguage, languagePair, deferSpeech } = body || {};
    const auto = sourceLanguage === "auto";
    const languagesValid = auto
      ? Array.isArray(languagePair) && languagePair.length === 2 && languagePair.every(isSupportedLanguage) && languagePair[0] !== languagePair[1]
      : isSupportedLanguage(sourceLanguage) && isSupportedLanguage(targetLanguage) && sourceLanguage !== targetLanguage;
    if (typeof audioBase64 !== "string" || !audioBase64 || !languagesValid) {
      return json(400, { error: "Audio and supported source/target languages are required.", code: "bad_request" });
    }
    const audioBytes = Buffer.from(audioBase64, "base64");
    if (!audioBytes.length || audioBytes.length > MAX_AUDIO_BYTES) {
      return json(413, { error: "Audio is empty or exceeds the 3 MB limit. Record a shorter turn.", code: "too_large" });
    }
    const safeMime = typeof mimeType === "string" && /^audio\/(webm|mp4|ogg|mpeg|wav)/i.test(mimeType) ? mimeType.split(";")[0].toLowerCase() : "audio/webm";
    const context = sanitizeContext(body.context);
    const signal = request.signal;

    const common = { sourceLanguage, targetLanguage, languagePair, context, timeoutMs: config.translationTimeoutMs, signal };
    const turn = config.translationProvider === "gemini"
      ? await geminiTranslate({ ...common, apiKey: config.gemini.apiKey, model: config.gemini.model, audioBase64: audioBytes.toString("base64"), mimeType: safeMime })
      : await openaiTranslate({ ...common, apiKey: config.openai.apiKey, transcriptionModel: config.openai.transcriptionModel, translationModel: config.openai.translationModel, audioBytes, mimeType: safeMime });

    if (!turn.originalText) return json(422, { error: "No speech was detected. Try speaking closer to the microphone.", code: "no_speech" });
    if (!turn.translatedText) throw new ProviderError("invalid_response", "The translation service returned no translated text.", { status: 502 });

    const result = {
      originalText: turn.originalText,
      translatedText: turn.translatedText,
      sourceLanguage: turn.sourceLanguage,
      targetLanguage: turn.targetLanguage,
      translationProvider: config.translationProvider,
      speechProvider: config.speechProvider
    };
    if (config.speechProvider === "device" || deferSpeech === true) return json(200, result);

    try {
      const speech = await synthesize(config, { text: turn.translatedText, language: turn.targetLanguage, signal });
      return json(200, { ...result, audioBase64: speech.audio.toString("base64"), audioMimeType: speech.mimeType });
    } catch (error) {
      // Text is still useful: return it with a speech error so the client can retry speech only.
      const failure = error instanceof ProviderError ? error : new ProviderError("speech_failed", "Voice generation failed.");
      return json(200, { ...result, speechError: { error: "Translation is ready, but voice generation failed. " + failure.message, code: failure.code, retryAfter: failure.retryAfter ?? undefined } });
    }
  } catch (error) {
    return errorResponse(error);
  }
};
