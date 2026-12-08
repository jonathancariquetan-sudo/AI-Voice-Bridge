import { createHash, timingSafeEqual } from "node:crypto";
import { ProviderError } from "./provider-error.mjs";
import { resolveConfig } from "./config.mjs";

export function json(status, body, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...extraHeaders }
  });
}

export function errorResponse(error) {
  if (error instanceof ProviderError) {
    const status = error.status === 499 ? 503 : error.status;
    const headers = error.retryAfter != null ? { "Retry-After": String(error.retryAfter) } : {};
    return json(status, { error: error.message, code: error.code, retryable: [429, 503, 504].includes(status), retryAfter: error.retryAfter ?? undefined }, headers);
  }
  console.error("Unexpected function error:", error?.name, error?.message);
  return json(500, { error: "The translation service could not complete this turn. Please try again.", code: "internal" });
}

const digest = value => createHash("sha256").update(String(value)).digest();
export const accessCodeMatches = (provided, expected) =>
  typeof provided === "string" && !!expected && timingSafeEqual(digest(provided), digest(expected));

/**
 * Common request guard. Returns { config } on success or { response } to return immediately.
 * The origin check limits casual cross-site use; the access code is the actual credential.
 */
export function guard(request, { method = "POST", env = process.env } = {}) {
  if (request.method !== method) return { response: json(405, { error: `Use ${method} for this endpoint.`, code: "method" }) };
  const origin = request.headers.get("origin");
  const host = request.headers.get("host");
  let originHost = null;
  try { originHost = origin ? new URL(origin).host : null; } catch { originHost = null; }
  if (!originHost || !host || originHost !== host) {
    return { response: json(403, { error: "Requests must come from the AI Voice Bridge site.", code: "origin" }) };
  }
  const config = resolveConfig(env);
  if (!config.accessCode) {
    return { response: json(503, { error: "Backend setup is incomplete: APP_ACCESS_CODE is not set.", code: "config" }) };
  }
  if (!accessCodeMatches(request.headers.get("x-app-access-code"), config.accessCode)) {
    return { response: json(401, { error: "App access code is missing or incorrect.", code: "access" }) };
  }
  if (!config.ok) {
    // Variable names only; never values.
    return { response: json(503, { error: "Backend setup is incomplete: " + config.errors.join("; ") + ".", code: "config" }) };
  }
  return { config };
}

export async function readJson(request, maxBytes) {
  const length = Number(request.headers.get("content-length") || 0);
  if (length && length > maxBytes) throw new ProviderError("too_large", "Request is too large. Record a shorter turn.", { status: 413 });
  try { return await request.json(); } catch {
    throw new ProviderError("bad_request", "Invalid request body.", { status: 400 });
  }
}
