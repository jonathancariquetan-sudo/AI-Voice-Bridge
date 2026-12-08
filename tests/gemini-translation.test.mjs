import test from 'node:test';
import assert from 'node:assert/strict';
import { translateAudio } from '../netlify/lib/gemini-translation.mjs';
import { ProviderError } from '../netlify/lib/provider-error.mjs';

const base = { apiKey: 'synthetic-test-key', model: 'test-model', audioBase64: 'AA==', mimeType: 'audio/wav', sourceLanguage: 'ar-SA', targetLanguage: 'en-US' };
const reply = obj => async () => ({ ok: true, json: async () => ({ candidates: [{ content: { parts: [{ text: JSON.stringify(obj) }] } }] }) });

for (const [sourceLanguage, targetLanguage, originalText, translatedText] of [
  ['ar-SA', 'en-US', 'مرحبا', 'Hello'], ['en-US', 'ar-SA', 'Hello', 'مرحبا'],
  ['fil-PH', 'en-US', 'Salamat', 'Thank you'], ['en-US', 'fil-PH', 'Thank you', 'Salamat']]) {
  test(`${sourceLanguage} to ${targetLanguage} mocked response`, async () => {
    const result = await translateAudio({ ...base, sourceLanguage, targetLanguage, fetchImpl: async (url, options) => {
      assert.equal(url, 'https://generativelanguage.googleapis.com/v1beta/models/test-model:generateContent');
      assert.equal(options.headers['x-goog-api-key'], base.apiKey);
      assert.ok(!url.includes(base.apiKey));
      assert.ok(options.signal instanceof AbortSignal);
      const body = JSON.parse(options.body);
      assert.equal(body.contents[0].parts[1].inlineData.data, base.audioBase64);
      assert.ok(body.contents[0].parts[0].text.includes(targetLanguage));
      assert.ok(body.contents[0].parts[0].text.includes(sourceLanguage));
      return reply({ originalText, translatedText })();
    } });
    assert.deepEqual(result, { originalText, translatedText, sourceLanguage, targetLanguage });
  });
}

for (const [pair, detected, expectedTarget] of [
  [['en-US', 'ar-SA'], 'ar-SA', 'en-US'], [['en-US', 'ar-SA'], 'en-US', 'ar-SA'],
  [['fil-PH', 'en-US'], 'fil-PH', 'en-US'], [['fil-PH', 'en-US'], 'en-US', 'fil-PH']]) {
  test(`automatic detection ${pair.join('<->')} detects ${detected}`, async () => {
    const result = await translateAudio({ ...base, sourceLanguage: 'auto', targetLanguage: undefined, languagePair: pair, fetchImpl: async (url, options) => {
      const body = JSON.parse(options.body);
      assert.deepEqual(body.generationConfig.responseSchema.properties.detectedLanguage.enum, pair);
      assert.ok(body.generationConfig.responseSchema.required.includes('detectedLanguage'));
      return reply({ detectedLanguage: detected, originalText: 'x', translatedText: 'y' })();
    } });
    assert.equal(result.sourceLanguage, detected);
    assert.equal(result.targetLanguage, expectedTarget);
  });
}

test('automatic detection rejects a language outside the pair', async () => {
  await assert.rejects(translateAudio({ ...base, sourceLanguage: 'auto', languagePair: ['en-US', 'ar-SA'],
    fetchImpl: reply({ detectedLanguage: 'fr-FR', originalText: 'Bonjour', translatedText: 'Hello' }) }),
  e => e instanceof ProviderError && e.code === 'unsupported_language' && e.status === 422);
});
test('automatic detection with silence returns empty texts', async () => {
  const r = await translateAudio({ ...base, sourceLanguage: 'auto', languagePair: ['en-US', 'ar-SA'], fetchImpl: reply({ detectedLanguage: '', originalText: '', translatedText: '' }) });
  assert.equal(r.originalText, '');
});
test('automatic detection requires a valid distinct pair before any network call', async () => {
  for (const languagePair of [undefined, ['en-US'], ['en-US', 'en-US'], ['en-US', 'xx']]) {
    await assert.rejects(translateAudio({ ...base, sourceLanguage: 'auto', languagePair, fetchImpl: async () => assert.fail('unexpected call') }),
      e => e.code === 'bad_request');
  }
});
test('conversation context is included as non-instructional data and bounded', async () => {
  await translateAudio({ ...base, context: [{ original: 'Where is the clinic?', translated: 'أين العيادة؟', sourceLanguage: 'en-US' }], fetchImpl: async (url, options) => {
    const text = JSON.parse(options.body).contents[0].parts[0].text;
    assert.match(text, /do NOT translate or repeat them/);
    assert.match(text, /Where is the clinic\?/);
    return reply({ originalText: 'a', translatedText: 'b' })();
  } });
});

test('missing configuration prevents network call', async () => {
  await assert.rejects(translateAudio({ ...base, apiKey: '', fetchImpl: async () => assert.fail('unexpected call') }), /configuration/);
});
test('invalid model identifier prevents network request', async () => {
  await assert.rejects(translateAudio({ ...base, model: '../invalid', fetchImpl: async () => assert.fail('unexpected call') }), /configuration/);
});
test('upstream 429 becomes a retryable rate-limit error with Retry-After', async () => {
  await assert.rejects(translateAudio({ ...base, fetchImpl: async () => new Response('{}', { status: 429, headers: { 'retry-after': '7' } }) }),
    e => e.code === 'rate_limited' && e.status === 429 && e.retryAfter === 7 && !e.message.includes(base.apiKey));
});
test('upstream 401/404/500 map to auth, config and unavailable errors', async () => {
  for (const [status, code] of [[401, 'provider_auth'], [404, 'provider_config'], [500, 'provider_unavailable'], [418, 'provider_error']]) {
    await assert.rejects(translateAudio({ ...base, fetchImpl: async () => new Response('{"error":{"message":"secret detail"}}', { status }) }),
      e => e.code === code && !e.message.includes('secret detail'));
  }
});
test('timeout aborts the request and becomes a timeout error', async () => {
  await assert.rejects(translateAudio({ ...base, timeoutMs: 20, fetchImpl: (url, options) => new Promise((resolve, reject) => {
    options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true });
  }) }), e => e.code === 'timeout' && e.status === 504);
});
test('caller cancellation aborts the request', async () => {
  const controller = new AbortController();
  const pending = translateAudio({ ...base, signal: controller.signal, fetchImpl: (url, options) => new Promise((resolve, reject) => {
    options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true });
  }) });
  controller.abort();
  await assert.rejects(pending, e => e.code === 'cancelled');
});
test('network failure becomes a retryable network error', async () => {
  await assert.rejects(translateAudio({ ...base, fetchImpl: async () => { throw new TypeError('fetch failed'); } }), e => e.code === 'network' && e.status === 503);
});
test('invalid response rejected', async () => {
  await assert.rejects(translateAudio({ ...base, fetchImpl: async () => ({ ok: true, json: async () => ({}) }) }), /Invalid Gemini response/);
});
test('thought parts are excluded and translated text is trimmed', async () => {
  const result = await translateAudio({ ...base, fetchImpl: async () => ({ ok: true, json: async () => ({ candidates: [{ content: { parts: [{ thought: true, text: 'internal reasoning' }, { text: '{"originalText":"  Hello  ",' }, { text: '"translatedText":"  مرحبا  "}' }] } }] }) }) });
  assert.equal(result.originalText, 'Hello');
  assert.equal(result.translatedText, 'مرحبا');
});
test('non-string translation is rejected', async () => {
  await assert.rejects(translateAudio({ ...base, fetchImpl: reply({ originalText: 'Hello', translatedText: 42 }) }), /Invalid Gemini response/);
});
test('silent audio returns empty transcript and translation', async () => {
  const result = await translateAudio({ ...base, fetchImpl: reply({ originalText: '  ', translatedText: '' }) });
  assert.equal(result.originalText, '');
  assert.equal(result.translatedText, '');
});
test('malformed upstream JSON rejects with a structured invalid_response error', async () => {
  await assert.rejects(translateAudio({ ...base, fetchImpl: async () => ({ ok: true, json: async () => ({ candidates: [{ content: { parts: [{ text: 'not JSON' }] } }] }) }) }),
    e => e instanceof ProviderError && e.code === 'invalid_response');
});
test('blocked response without candidates cannot produce a translation', async () => {
  await assert.rejects(translateAudio({ ...base, fetchImpl: async () => ({ ok: true, json: async () => ({ promptFeedback: { blockReason: 'SAFETY' } }) }) }), e => e.code === 'blocked');
});
test('unreadable response body is rejected', async () => {
  await assert.rejects(translateAudio({ ...base, fetchImpl: async () => ({ ok: true, json: async () => { throw new SyntaxError('bad'); } }) }), e => e.code === 'invalid_response');
});
