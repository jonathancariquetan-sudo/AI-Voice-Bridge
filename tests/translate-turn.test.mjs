// Endpoint regression for netlify/functions/*. Mocked network only: no external requests.
import test from 'node:test';
import assert from 'node:assert/strict';
import translateTurn from '../netlify/functions/translate-turn.mjs';
import synthesizeSpeech from '../netlify/functions/synthesize-speech.mjs';
import health from '../netlify/functions/health.mjs';
import { resolveConfig } from '../netlify/lib/config.mjs';

const KEYS = ['OPENAI_API_KEY', 'APP_ACCESS_CODE', 'TRANSLATION_PROVIDER', 'SPEECH_PROVIDER', 'GEMINI_API_KEY', 'GEMINI_MODEL', 'GEMINI_TTS_MODEL', 'GEMINI_TTS_VOICE', 'TRANSLATION_TIMEOUT_MS', 'SPEECH_TIMEOUT_MS'];
const SECRET_VALUES = ['test-openai-secret', 'test-gemini-secret'];

async function withEnv(env, mock, fn) {
  const saved = Object.fromEntries(KEYS.map(k => [k, process.env[k]]));
  const originalFetch = globalThis.fetch;
  for (const k of KEYS) delete process.env[k];
  Object.assign(process.env, env);
  const calls = [];
  globalThis.fetch = async (url, options) => { calls.push({ url, options }); return mock(url, options, calls); };
  try { await fn(calls); } finally {
    globalThis.fetch = originalFetch;
    for (const k of KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  }
}

const geminiText = (obj) => Response.json({ candidates: [{ content: { parts: [{ text: JSON.stringify(obj) }] } }] });
const geminiAudio = () => Response.json({ candidates: [{ content: { parts: [{ inlineData: { mimeType: 'audio/L16;codec=pcm;rate=24000', data: Buffer.from([1, 0, 2, 0]).toString('base64') } }] } }] });
const isTts = options => JSON.parse(options.body).generationConfig?.responseModalities?.[0] === 'AUDIO';

function standardMock({ translation = { originalText: 'Hello', translatedText: 'مرحبا' } } = {}) {
  return (url, options) => {
    if (url.includes('generativelanguage.googleapis.com')) {
      assert.equal(options.headers['x-goog-api-key'], 'test-gemini-secret');
      return isTts(options) ? geminiAudio() : geminiText(translation);
    }
    if (url === 'https://api.openai.com/v1/audio/speech') return new Response(new Uint8Array([1, 2, 3]));
    if (url === 'https://api.openai.com/v1/audio/transcriptions') return Response.json({ text: 'Hello' });
    if (url === 'https://api.openai.com/v1/responses') return Response.json({ output_text: 'مرحبا' });
    assert.fail('unexpected URL ' + url);
  };
}

const request = (body = { audioBase64: 'AA==', mimeType: 'audio/wav', sourceLanguage: 'en-US', targetLanguage: 'ar-SA' }, headers = {}, method = 'POST', path = 'translate') =>
  new Request('https://example.test/' + path, { method, headers: { origin: 'https://example.test', host: 'example.test', 'x-app-access-code': 'test-access', ...headers }, body: method === 'GET' ? undefined : JSON.stringify(body) });

const GEMINI_DEVICE = { APP_ACCESS_CODE: 'test-access', TRANSLATION_PROVIDER: 'gemini', SPEECH_PROVIDER: 'device', GEMINI_API_KEY: 'test-gemini-secret', GEMINI_MODEL: 'test-model' };
const GEMINI_ONLY = { ...GEMINI_DEVICE, SPEECH_PROVIDER: 'gemini', GEMINI_TTS_MODEL: 'test-tts' };
const LEGACY_GEMINI = { APP_ACCESS_CODE: 'test-access', TRANSLATION_PROVIDER: 'gemini', OPENAI_API_KEY: 'test-openai-secret', GEMINI_API_KEY: 'test-gemini-secret', GEMINI_MODEL: 'test-model' };
const LEGACY_OPENAI = { APP_ACCESS_CODE: 'test-access', OPENAI_API_KEY: 'test-openai-secret' };

test('Gemini translation with on-device speech needs no OpenAI credentials', () => withEnv(GEMINI_DEVICE, standardMock(), async calls => {
  const response = await translateTurn(request());
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.deepEqual(body, { originalText: 'Hello', translatedText: 'مرحبا', sourceLanguage: 'en-US', targetLanguage: 'ar-SA', translationProvider: 'gemini', speechProvider: 'device' });
  assert.equal(calls.length, 1);
  assert.ok(calls.every(c => !c.url.includes('openai.com')));
}));

test('Gemini translation with Gemini speech needs no OpenAI credentials and returns playable WAV', () => withEnv(GEMINI_ONLY, standardMock(), async calls => {
  const response = await translateTurn(request());
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.speechProvider, 'gemini');
  assert.equal(body.audioMimeType, 'audio/wav');
  assert.equal(Buffer.from(body.audioBase64, 'base64').subarray(0, 4).toString(), 'RIFF');
  assert.equal(calls.length, 2);
  assert.ok(calls.every(c => c.url.includes('generativelanguage.googleapis.com')));
}));

test('legacy Gemini + OpenAI-key configuration keeps OpenAI speech (backward compatible)', () => withEnv(LEGACY_GEMINI, standardMock(), async calls => {
  const response = await translateTurn(request());
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.audioBase64, 'AQID');
  assert.equal(body.audioMimeType, 'audio/mpeg');
  assert.equal(body.speechProvider, 'openai');
  assert.deepEqual(calls.map(c => new URL(c.url).host), ['generativelanguage.googleapis.com', 'api.openai.com']);
  assert.equal(JSON.parse(calls[1].options.body).input, 'مرحبا');
  assert.ok(calls[1].options.signal instanceof AbortSignal);
}));

test('legacy OpenAI-only configuration still works end to end', () => withEnv(LEGACY_OPENAI, standardMock(), async calls => {
  const response = await translateTurn(request());
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.translatedText, 'مرحبا');
  assert.equal(body.translationProvider, 'openai');
  assert.equal(calls.length, 3);
  assert.equal(calls[0].options.body.get('language'), 'en');
}));

test('both language pairs route bidirectionally through Gemini', () => withEnv(GEMINI_DEVICE, standardMock(), async calls => {
  for (const [sourceLanguage, targetLanguage] of [['en-US', 'ar-SA'], ['ar-SA', 'en-US'], ['fil-PH', 'en-US'], ['en-US', 'fil-PH']]) {
    const r = await translateTurn(request({ audioBase64: 'AA==', mimeType: 'audio/wav', sourceLanguage, targetLanguage }));
    assert.equal(r.status, 200);
    const b = await r.json();
    assert.equal(b.sourceLanguage, sourceLanguage);
    assert.equal(b.targetLanguage, targetLanguage);
  }
  assert.equal(calls.length, 4);
}));

test('automatic language detection resolves direction from the detected language', () => withEnv(GEMINI_DEVICE, standardMock({ translation: { detectedLanguage: 'fil-PH', originalText: 'Salamat po', translatedText: 'Thank you' } }), async () => {
  const r = await translateTurn(request({ audioBase64: 'AA==', mimeType: 'audio/webm;codecs=opus', sourceLanguage: 'auto', languagePair: ['en-US', 'fil-PH'], context: [{ original: 'Hi', translated: 'Kumusta', sourceLanguage: 'en-US' }] }));
  assert.equal(r.status, 200);
  const b = await r.json();
  assert.equal(b.sourceLanguage, 'fil-PH');
  assert.equal(b.targetLanguage, 'en-US');
}));

test('deferred speech returns text only, then synthesize-speech returns the audio', () => withEnv(GEMINI_ONLY, standardMock(), async calls => {
  const r = await translateTurn(request({ audioBase64: 'AA==', mimeType: 'audio/wav', sourceLanguage: 'en-US', targetLanguage: 'ar-SA', deferSpeech: true }));
  const b = await r.json();
  assert.equal(b.audioBase64, undefined);
  assert.equal(b.speechProvider, 'gemini');
  assert.equal(calls.length, 1);
  const s = await synthesizeSpeech(request({ text: b.translatedText, language: b.targetLanguage }));
  assert.equal(s.status, 200);
  const sb = await s.json();
  assert.equal(sb.audioMimeType, 'audio/wav');
  assert.equal(calls.length, 2);
}));

test('request guards: method, origin, access code, body validation — no provider calls', () => withEnv(GEMINI_DEVICE, standardMock(), async calls => {
  assert.equal((await translateTurn(request(undefined, {}, 'GET'))).status, 405);
  assert.equal((await translateTurn(request(undefined, { origin: 'https://other.test' }))).status, 403);
  assert.equal((await translateTurn(request(undefined, { origin: 'not a url' }))).status, 403);
  assert.equal((await translateTurn(request(undefined, { 'x-app-access-code': 'wrong' }))).status, 401);
  assert.equal((await translateTurn(request(undefined, { 'x-app-access-code': '' }))).status, 401);
  assert.equal((await translateTurn(request({}))).status, 400);
  assert.equal((await translateTurn(request({ audioBase64: 'AA==', sourceLanguage: 'en-US', targetLanguage: 'en-US' }))).status, 400);
  assert.equal((await translateTurn(request({ audioBase64: 'AA==', sourceLanguage: 'auto', languagePair: ['en-US', 'xx'] }))).status, 400);
  assert.equal((await translateTurn(new Request('https://example.test/t', { method: 'POST', headers: { origin: 'https://example.test', host: 'example.test', 'x-app-access-code': 'test-access' }, body: '{' }))).status, 400);
  assert.equal(calls.length, 0);
}));

test('missing credentials produce clear 503 errors naming variables, never values', async () => {
  const cases = [
    [{ ...GEMINI_DEVICE, GEMINI_API_KEY: '' }, /GEMINI_API_KEY/],
    [{ ...GEMINI_DEVICE, GEMINI_MODEL: '' }, /GEMINI_MODEL/],
    [{ ...GEMINI_ONLY, GEMINI_TTS_MODEL: '' }, /GEMINI_TTS_MODEL/],
    [{ ...GEMINI_DEVICE, SPEECH_PROVIDER: 'openai' }, /OPENAI_API_KEY/],
    [{ ...LEGACY_OPENAI, OPENAI_API_KEY: '', SPEECH_PROVIDER: 'device' }, /OPENAI_API_KEY/],
    [{ ...GEMINI_DEVICE, TRANSLATION_PROVIDER: 'other' }, /TRANSLATION_PROVIDER/],
    [{ ...GEMINI_DEVICE, SPEECH_PROVIDER: 'other' }, /SPEECH_PROVIDER/]
  ];
  for (const [env, pattern] of cases) {
    await withEnv(env, standardMock(), async calls => {
      const r = await translateTurn(request());
      assert.equal(r.status, 503);
      const text = await r.text();
      assert.match(text, pattern);
      for (const secret of SECRET_VALUES) assert.ok(!text.includes(secret));
      assert.equal(calls.length, 0);
    });
  }
  await withEnv({ ...GEMINI_DEVICE, APP_ACCESS_CODE: '' }, standardMock(), async () => {
    assert.equal((await translateTurn(request())).status, 503);
  });
});

test('configuration details are hidden from callers without the access code', () => withEnv({ ...GEMINI_DEVICE, GEMINI_API_KEY: '' }, standardMock(), async () => {
  const r = await translateTurn(request(undefined, { 'x-app-access-code': 'wrong' }));
  assert.equal(r.status, 401);
  assert.ok(!(await r.text()).includes('GEMINI'));
}));

test('upstream rate limiting is returned as 429 with Retry-After', () => withEnv(GEMINI_DEVICE, () => new Response('{}', { status: 429, headers: { 'retry-after': '4' } }), async () => {
  const r = await translateTurn(request());
  assert.equal(r.status, 429);
  assert.equal(r.headers.get('retry-after'), '4');
  const b = await r.json();
  assert.equal(b.code, 'rate_limited');
  assert.equal(b.retryable, true);
}));

test('translation timeout returns 504 and is retryable', () => withEnv({ ...GEMINI_DEVICE, TRANSLATION_TIMEOUT_MS: '1000' }, (url, options) => new Promise((_, reject) => {
  options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true });
}), async () => {
  const started = Date.now();
  const r = await translateTurn(request());
  assert.equal(r.status, 504);
  assert.equal((await r.json()).code, 'timeout');
  assert.ok(Date.now() - started < 3000);
}));

test('network failure returns 503 and is retryable', () => withEnv(GEMINI_DEVICE, () => { throw new TypeError('fetch failed'); }, async () => {
  const r = await translateTurn(request());
  assert.equal(r.status, 503);
  assert.equal((await r.json()).code, 'network');
}));

test('no speech returns 422; malformed provider output returns 502', async () => {
  await withEnv(GEMINI_DEVICE, standardMock({ translation: { originalText: '', translatedText: '' } }), async () => {
    const r = await translateTurn(request());
    assert.equal(r.status, 422);
    assert.equal((await r.json()).code, 'no_speech');
  });
  await withEnv(GEMINI_DEVICE, () => Response.json({ candidates: [{ content: { parts: [{ text: 'not json' }] } }] }), async () => {
    const r = await translateTurn(request());
    assert.equal(r.status, 502);
    assert.equal((await r.json()).code, 'invalid_response');
  });
  await withEnv(GEMINI_DEVICE, standardMock({ translation: { originalText: 'Hello', translatedText: '' } }), async () => {
    assert.equal((await translateTurn(request())).status, 502);
  });
});

test('speech failure, empty audio and speech timeout keep the translated text with a speechError', async () => {
  const modes = {
    failure: () => new Response('{}', { status: 503 }),
    empty: () => new Response(new Uint8Array()),
    timeout: (options) => new Promise((_, reject) => options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true }))
  };
  for (const [mode, speech] of Object.entries(modes)) {
    await withEnv({ ...LEGACY_GEMINI, SPEECH_TIMEOUT_MS: '1000' }, (url, options) => url.includes('openai.com') ? speech(options) : standardMock()(url, options), async calls => {
      const r = await translateTurn(request());
      assert.equal(r.status, 200, mode);
      const b = await r.json();
      assert.equal(b.translatedText, 'مرحبا');
      assert.equal(b.audioBase64, undefined);
      assert.ok(b.speechError?.code, mode);
      assert.equal(calls.length, 2);
    });
  }
});

test('synthesize-speech: device mode, validation and OpenAI provider', async () => {
  await withEnv(GEMINI_DEVICE, standardMock(), async calls => {
    const r = await synthesizeSpeech(request({ text: 'Hi', language: 'en-US' }));
    assert.equal(r.status, 409);
    assert.equal((await r.json()).speechProvider, 'device');
    assert.equal(calls.length, 0);
  });
  await withEnv(LEGACY_GEMINI, standardMock(), async calls => {
    assert.equal((await synthesizeSpeech(request({ text: 'Hi', language: 'xx' }))).status, 400);
    assert.equal((await synthesizeSpeech(request({ text: '', language: 'en-US' }))).status, 400);
    assert.equal((await synthesizeSpeech(request({ text: 'x'.repeat(1201), language: 'en-US' }))).status, 413);
    assert.equal((await synthesizeSpeech(request({ text: 'Hi', language: 'en-US' }, { 'x-app-access-code': 'nope' }))).status, 401);
    assert.equal(calls.length, 0);
    const r = await synthesizeSpeech(request({ text: 'Hi', language: 'en-US' }));
    assert.equal(r.status, 200);
    assert.equal((await r.json()).audioMimeType, 'audio/mpeg');
  });
});

test('health reports selected providers without secrets or provider calls', () => withEnv(GEMINI_ONLY, standardMock(), async calls => {
  const r = await health(request({}, {}, 'POST', 'health'));
  assert.equal(r.status, 200);
  const text = await r.text();
  for (const secret of SECRET_VALUES) assert.ok(!text.includes(secret));
  const b = JSON.parse(text);
  assert.equal(b.translationProvider, 'gemini');
  assert.equal(b.speechProvider, 'gemini');
  assert.ok(b.languages.includes('fil-PH'));
  assert.equal(calls.length, 0);
  assert.equal((await health(request({}, { 'x-app-access-code': 'x' }, 'POST', 'health'))).status, 401);
  assert.equal((await health(request(undefined, {}, 'GET', 'health'))).status, 405);
}));

test('config defaults never silently select a paid speech provider', () => {
  assert.equal(resolveConfig({ APP_ACCESS_CODE: 'a', TRANSLATION_PROVIDER: 'gemini', GEMINI_API_KEY: 'k', GEMINI_MODEL: 'm' }).speechProvider, 'device');
  assert.equal(resolveConfig({ APP_ACCESS_CODE: 'a', OPENAI_API_KEY: 'k' }).speechProvider, 'openai');
  assert.equal(resolveConfig({ APP_ACCESS_CODE: 'a', TRANSLATION_PROVIDER: 'gemini', GEMINI_API_KEY: 'k', GEMINI_MODEL: 'm', GEMINI_TTS_MODEL: 't' }).speechProvider, 'device');
  const c = resolveConfig({ APP_ACCESS_CODE: 'a', TRANSLATION_TIMEOUT_MS: '999999', SPEECH_TIMEOUT_MS: 'abc' });
  assert.equal(c.translationTimeoutMs, 9000);
  assert.equal(c.speechTimeoutMs, 9000);
});
