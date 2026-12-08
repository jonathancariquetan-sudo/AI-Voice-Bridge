import { synthesize } from "../lib/speech.mjs";
import { isSupportedLanguage } from "../lib/languages.mjs";
import { json, guard, readJson, errorResponse } from "../lib/http.mjs";

/** Server text-to-speech for one translated turn. */
export default async (request) => {
  const { config, response } = guard(request);
  if (response) return response;
  try {
    const { text, language } = (await readJson(request, 16 * 1024)) || {};
    if (!isSupportedLanguage(language)) return json(400, { error: "A supported language is required.", code: "bad_request" });
    if (config.speechProvider === "device") {
      return json(409, { error: "Speech is generated on the device for this deployment.", code: "device_speech", speechProvider: "device" });
    }
    const speech = await synthesize(config, { text, language, signal: request.signal });
    return json(200, { audioBase64: speech.audio.toString("base64"), audioMimeType: speech.mimeType, speechProvider: config.speechProvider });
  } catch (error) {
    return errorResponse(error);
  }
};
