import { json, guard } from "../lib/http.mjs";
import { LANGUAGES } from "../lib/languages.mjs";

/**
 * Access-code-protected readiness check. Reports which providers are selected
 * (never credentials) so the client can verify setup before a conversation.
 * Makes no AI provider calls and incurs no usage charges.
 */
export default async (request) => {
  // POST: browsers omit the Origin header on same-origin GET requests.
  const { config, response } = guard(request);
  if (response) return response;
  return json(200, {
    ok: true,
    translationProvider: config.translationProvider,
    speechProvider: config.speechProvider,
    languages: Object.keys(LANGUAGES)
  });
};
