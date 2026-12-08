// Structured, client-safe provider errors. Messages never include credentials
// or raw upstream bodies; `code` is stable for clients and tests.
export class ProviderError extends Error {
  constructor(code, message, { status = 502, retryAfter = null, provider = null, cause } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = "ProviderError";
    this.code = code;
    this.status = status;
    this.retryAfter = retryAfter;
    this.provider = provider;
  }
}

function parseRetryAfter(response) {
  const raw = response?.headers?.get?.("retry-after");
  if (!raw) return null;
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(Math.ceil(seconds), 120);
  const date = Date.parse(raw);
  if (Number.isFinite(date)) return Math.max(0, Math.min(120, Math.ceil((date - Date.now()) / 1000)));
  return null;
}

/** Map a non-OK upstream HTTP response to a ProviderError. */
export function upstreamError(provider, stage, response) {
  const status = response?.status ?? 0;
  if (status === 429) {
    return new ProviderError("rate_limited", `The ${provider} ${stage} service is rate limited. Wait a moment and try again.`,
      { status: 429, retryAfter: parseRetryAfter(response) ?? 5, provider });
  }
  if (status === 401 || status === 403) {
    return new ProviderError("provider_auth", `The ${provider} ${stage} credentials were rejected. Check the server API key.`,
      { status: 502, provider });
  }
  if (status === 400 || status === 404) {
    return new ProviderError("provider_config", `The ${provider} ${stage} request was rejected (HTTP ${status}). Check the configured model.`,
      { status: 502, provider });
  }
  if (status >= 500) {
    return new ProviderError("provider_unavailable", `The ${provider} ${stage} service is temporarily unavailable (HTTP ${status}).`,
      { status: 503, retryAfter: parseRetryAfter(response) ?? 3, provider });
  }
  return new ProviderError("provider_error", `The ${provider} ${stage} request failed (HTTP ${status}).`, { status: 502, provider });
}

/** Normalise fetch rejections (timeout / abort / network) into ProviderErrors. */
export function fetchFailure(provider, stage, error) {
  if (error instanceof ProviderError) return error;
  if (error?.name === "TimeoutError") {
    return new ProviderError("timeout", `The ${provider} ${stage} request timed out.`, { status: 504, retryAfter: 1, provider, cause: error });
  }
  if (error?.name === "AbortError") {
    return new ProviderError("cancelled", `The ${provider} ${stage} request was cancelled.`, { status: 499, provider, cause: error });
  }
  return new ProviderError("network", `The ${provider} ${stage} service could not be reached.`, { status: 503, retryAfter: 2, provider, cause: error });
}

/**
 * Run `fn(signal)` with a deadline and optional caller cancellation.
 * Uses a referenced timer that is always cleared (AbortSignal.timeout() is
 * unref'd in Node and cannot be cleared, which leaves stalled requests
 * without a live timer).
 */
export async function withDeadline(timeoutMs, signal, fn) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new DOMException("Deadline exceeded", "TimeoutError")), timeoutMs);
  const onAbort = () => controller.abort(signal.reason ?? new DOMException("Cancelled", "AbortError"));
  if (signal?.aborted) onAbort(); else signal?.addEventListener("abort", onAbort, { once: true });
  try {
    return await fn(controller.signal);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
}
