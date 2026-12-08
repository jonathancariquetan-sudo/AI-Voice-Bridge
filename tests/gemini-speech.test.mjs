import test from 'node:test';
import assert from 'node:assert/strict';
import { synthesizeSpeech, pcmToWav, parseRate } from '../netlify/lib/gemini-speech.mjs';

const base = { apiKey: 'synthetic-test-key', model: 'test-tts', voice: 'Kore', text: 'مرحبا', language: 'ar-SA' };
const audioReply = (data, mimeType) => async () => Response.json({ candidates: [{ content: { parts: [{ inlineData: { mimeType, data } }] } }] });

test('request uses audio modality, prebuilt voice, header key and only the text to speak', async () => {
  const pcm = Buffer.from([1, 0, 2, 0, 3, 0, 4, 0]);
  const result = await synthesizeSpeech({ ...base, fetchImpl: async (url, options) => {
    assert.equal(url, 'https://generativelanguage.googleapis.com/v1beta/models/test-tts:generateContent');
    assert.equal(options.headers['x-goog-api-key'], base.apiKey);
    assert.ok(!url.includes(base.apiKey));
    assert.ok(options.signal instanceof AbortSignal);
    const body = JSON.parse(options.body);
    assert.deepEqual(body.generationConfig.responseModalities, ['AUDIO']);
    assert.equal(body.generationConfig.speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName, 'Kore');
    assert.equal(body.contents[0].parts[0].text, 'مرحبا');
    return audioReply(pcm.toString('base64'), 'audio/L16;codec=pcm;rate=24000')();
  } });
  assert.equal(result.mimeType, 'audio/wav');
  const wav = result.audio;
  assert.equal(wav.subarray(0, 4).toString(), 'RIFF');
  assert.equal(wav.subarray(8, 12).toString(), 'WAVE');
  assert.equal(wav.readUInt16LE(20), 1);      // PCM
  assert.equal(wav.readUInt16LE(22), 1);      // mono
  assert.equal(wav.readUInt32LE(24), 24000);  // sample rate
  assert.equal(wav.readUInt16LE(34), 16);     // bits
  assert.equal(wav.readUInt32LE(40), pcm.length);
  assert.deepEqual(wav.subarray(44), pcm);
});
test('sample rate is taken from the returned MIME type', async () => {
  const r = await synthesizeSpeech({ ...base, fetchImpl: audioReply(Buffer.alloc(4).toString('base64'), 'audio/L16;rate=16000') });
  assert.equal(r.audio.readUInt32LE(24), 16000);
  assert.equal(parseRate('audio/L16'), 24000);
  assert.equal(parseRate('audio/L16;rate=1'), 24000);
});
test('already wrapped WAV is not double-wrapped', async () => {
  const wav = pcmToWav(Buffer.alloc(8));
  const r = await synthesizeSpeech({ ...base, fetchImpl: audioReply(wav.toString('base64'), 'audio/wav') });
  assert.deepEqual(r.audio, wav);
});
test('empty, missing, truncated and unsupported audio are rejected', async () => {
  await assert.rejects(synthesizeSpeech({ ...base, fetchImpl: audioReply('', 'audio/L16;rate=24000') }), e => ['invalid_response', 'empty_audio'].includes(e.code));
  await assert.rejects(synthesizeSpeech({ ...base, fetchImpl: async () => Response.json({ candidates: [{ content: { parts: [{ text: 'no audio' }] } }] }) }), e => e.code === 'invalid_response');
  await assert.rejects(synthesizeSpeech({ ...base, fetchImpl: audioReply(Buffer.alloc(3).toString('base64'), 'audio/L16;rate=24000') }), /truncated/);
  await assert.rejects(synthesizeSpeech({ ...base, fetchImpl: audioReply(Buffer.alloc(4).toString('base64'), 'video/mp4') }), /unsupported/);
});
test('configuration is validated before any network call', async () => {
  for (const override of [{ apiKey: '' }, { model: '' }, { model: 'a/b' }, { voice: 'bad voice!' }]) {
    await assert.rejects(synthesizeSpeech({ ...base, ...override, fetchImpl: async () => assert.fail('unexpected call') }), e => e.code === 'config');
  }
});
test('rate limit and timeout are structured', async () => {
  await assert.rejects(synthesizeSpeech({ ...base, fetchImpl: async () => new Response('{}', { status: 429 }) }), e => e.code === 'rate_limited' && e.retryAfter === 5);
  await assert.rejects(synthesizeSpeech({ ...base, timeoutMs: 20, fetchImpl: (u, o) => new Promise((_, reject) => o.signal.addEventListener('abort', () => reject(o.signal.reason))) }), e => e.code === 'timeout');
});
