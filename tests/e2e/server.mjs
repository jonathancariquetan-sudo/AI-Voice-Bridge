// Local integration server for browser tests: serves the real Netlify build
// output and runs the real Netlify function handlers. Only the upstream AI
// provider (Gemini HTTP API) is replaced by a deterministic mock.
import http from "node:http";
import { readFileSync, existsSync, mkdtempSync, copyFileSync, rmSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, extname, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".webmanifest": "application/manifest+json", ".svg": "image/svg+xml", ".png": "image/png" };

export function buildSite() {
  const dir = mkdtempSync(join(tmpdir(), "vb-site-"));
  for (const f of ["index.html", "app.js", "conversation-machine.js", "styles.css", "manifest.webmanifest", "service-worker.js", "icon.svg", "generate-icons.cjs"]) copyFileSync(join(ROOT, f), join(dir, f));
  const command = readFileSync(join(ROOT, "netlify.toml"), "utf8").match(/^\s*command\s*=\s*"([^"]+)"/m)[1];
  execFileSync("sh", ["-c", command], { cwd: dir });
  return { dir, publicDir: join(dir, "public"), cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

export function pcmTone(seconds = 0.25, rate = 24000, freq = 440) {
  const samples = Math.round(seconds * rate);
  const pcm = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i++) pcm.writeInt16LE(Math.round(Math.sin(2 * Math.PI * freq * i / rate) * 6000), i * 2);
  return pcm;
}

/** Deterministic Gemini mock with switchable failure modes. */
export function createMockProvider() {
  const state = { mode: {}, requests: [], translations: 0, speeches: 0, inFlight: 0, maxInFlight: 0, delayMs: 0, ttsSeconds: 0.25 };
  const respond = (body, status = 200, headers = {}) => new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  async function fetchMock(url, options) {
    if (!String(url).startsWith("https://generativelanguage.googleapis.com/")) throw new Error("Unexpected outbound request: " + url);
    const body = JSON.parse(options.body);
    const isTts = body.generationConfig?.responseModalities?.[0] === "AUDIO";
    state.inFlight++; state.maxInFlight = Math.max(state.maxInFlight, state.inFlight);
    try {
      if (state.delayMs) {
        await new Promise((resolve, reject) => {
          const t = setTimeout(resolve, state.delayMs);
          options.signal?.addEventListener("abort", () => { clearTimeout(t); reject(options.signal.reason); }, { once: true });
        });
      }
      if (isTts) {
        state.speeches++;
        state.requests.push({ kind: "tts", text: body.contents[0].parts[0].text });
        const m = state.mode.tts;
        if (m === "fail") return respond({ error: { message: "upstream" } }, 500);
        if (m === "garbage") return respond({ candidates: [{ content: { parts: [{ inlineData: { mimeType: "audio/wav", data: Buffer.from("RIFFnotreallyaudio").toString("base64") } }] } }] });
        return respond({ candidates: [{ content: { parts: [{ inlineData: { mimeType: "audio/L16;codec=pcm;rate=24000", data: pcmTone(state.ttsSeconds).toString("base64") } }] } }] });
      }
      const n = ++state.translations;
      const prompt = body.contents[0].parts[0].text;
      const schemaEnum = body.generationConfig.responseSchema.properties.detectedLanguage?.enum;
      state.requests.push({ kind: "translate", n, prompt, auto: !!schemaEnum, audioBytes: Buffer.from(body.contents[0].parts[1].inlineData.data, "base64").length, mimeType: body.contents[0].parts[1].inlineData.mimeType });
      const m = state.mode.translate;
      if (m === "rate-once") { state.mode.translate = undefined; return respond({ error: { message: "quota" } }, 429, { "retry-after": "1" }); }
      if (m === "unauthorized") return respond({ error: { message: "API key not valid" } }, 403);
      if (m === "silence-once") { state.mode.translate = undefined; return respond({ candidates: [{ content: { parts: [{ text: JSON.stringify({ detectedLanguage: schemaEnum?.[0] ?? "", originalText: "", translatedText: "" }) }] } }] }); }
      if (m === "malformed-once") { state.mode.translate = undefined; return respond({ candidates: [{ content: { parts: [{ text: "not json" }] } }] }); }
      const detected = schemaEnum ? schemaEnum[n % 2] : undefined; // pair is [you, other]: other person speaks first
      const result = { originalText: `utterance ${n}`, translatedText: `translation ${n}` };
      if (schemaEnum) result.detectedLanguage = detected;
      return respond({ candidates: [{ content: { parts: [{ text: JSON.stringify(result) }] } }] });
    } finally { state.inFlight--; }
  }
  return { state, fetchMock };
}

export async function startServer({ env, publicDir }) {
  const provider = createMockProvider();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = provider.fetchMock; // handlers run in this process
  Object.assign(process.env, env);
  const handlers = {};
  for (const name of ["translate-turn", "synthesize-speech", "health"]) {
    handlers[name] = (await import(join(ROOT, "netlify/functions", name + ".mjs"))).default;
  }
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://" + req.headers.host);
    if (url.pathname.startsWith("/.netlify/functions/")) {
      const handler = handlers[url.pathname.split("/").pop()];
      if (!handler) { res.writeHead(404).end(); return; }
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const controller = new AbortController();
      res.on("close", () => { if (!res.writableEnded) controller.abort(); });
      const request = new Request(url, { method: req.method, headers: req.headers, body: ["GET", "HEAD"].includes(req.method) ? undefined : Buffer.concat(chunks), signal: controller.signal });
      const response = await handler(request);
      res.writeHead(response.status, Object.fromEntries(response.headers));
      res.end(Buffer.from(await response.arrayBuffer()));
      return;
    }
    let path = url.pathname === "/" ? "/index.html" : url.pathname;
    const file = join(publicDir, path);
    if (!file.startsWith(publicDir) || !existsSync(file)) { res.writeHead(404).end("not found"); return; }
    res.writeHead(200, { "content-type": TYPES[extname(file)] || "application/octet-stream", "cache-control": "no-cache" });
    res.end(readFileSync(file));
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://localhost:${server.address().port}`;
  return {
    origin, provider,
    close: () => new Promise(resolve => { globalThis.fetch = originalFetch; server.close(resolve); server.closeAllConnections?.(); })
  };
}
