import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const { STATES, EVENTS, next, create } = createRequire(import.meta.url)('../conversation-machine.js');

// Independent specification (written separately from the implementation table).
// [state, event, target in automatic mode, target in manual mode]
const SPEC = [
  ['IDLE', 'START', 'LISTENING', 'LISTENING'],
  ['LISTENING', 'SPEECH_ENDED', 'PROCESSING', 'PROCESSING'],
  ['LISTENING', 'FAIL', 'ERROR', 'ERROR'],
  ['LISTENING', 'CANCEL', 'CANCELLED', 'CANCELLED'],
  ['LISTENING', 'INTERRUPT', 'RECOVERY', 'RECOVERY'],
  ['PROCESSING', 'AUDIO_READY', 'TRANSLATING', 'TRANSLATING'],
  ['PROCESSING', 'NOTHING_CAPTURED', 'LISTENING', 'IDLE'],
  ['PROCESSING', 'FAIL', 'ERROR', 'ERROR'],
  ['PROCESSING', 'CANCEL', 'CANCELLED', 'CANCELLED'],
  ['PROCESSING', 'INTERRUPT', 'RECOVERY', 'RECOVERY'],
  ['TRANSLATING', 'TRANSLATED', 'SPEAKING', 'SPEAKING'],
  ['TRANSLATING', 'NO_SPEECH', 'LISTENING', 'IDLE'],
  ['TRANSLATING', 'FAIL', 'ERROR', 'ERROR'],
  ['TRANSLATING', 'CANCEL', 'CANCELLED', 'CANCELLED'],
  ['TRANSLATING', 'INTERRUPT', 'RECOVERY', 'RECOVERY'],
  ['SPEAKING', 'PLAYBACK_DONE', 'LISTENING', 'IDLE'],
  ['SPEAKING', 'PLAYBACK_FAILED', 'ERROR', 'ERROR'],
  ['SPEAKING', 'CANCEL', 'CANCELLED', 'CANCELLED'],
  ['SPEAKING', 'INTERRUPT', 'RECOVERY', 'RECOVERY'],
  ['ERROR', 'RETRY', 'RECOVERY', 'RECOVERY'],
  ['ERROR', 'START', 'LISTENING', 'LISTENING'],
  ['CANCELLED', 'START', 'LISTENING', 'LISTENING'],
  ['RECOVERY', 'RECOVERED', 'LISTENING', 'LISTENING'],
  ['RECOVERY', 'FAIL', 'ERROR', 'ERROR'],
  ['RECOVERY', 'CANCEL', 'CANCELLED', 'CANCELLED'],
  ['RECOVERY', 'INTERRUPT', 'RECOVERY', 'RECOVERY']
];
for (const s of STATES) if (s !== 'IDLE') SPEC.push([s, 'STOP', 'IDLE', 'IDLE']);
const ABANDONING = new Set(['START', 'STOP', 'CANCEL', 'INTERRUPT', 'FAIL', 'RETRY', 'PLAYBACK_FAILED']);

test('every state × event × mode transition matches the specification (all others rejected)', () => {
  assert.equal(STATES.length, 8);
  assert.equal(EVENTS.length, 14);
  let checked = 0, allowed = 0;
  for (const continuous of [true, false]) {
    for (const state of STATES) {
      for (const event of EVENTS) {
        const row = SPEC.find(r => r[0] === state && r[1] === event);
        const expected = row ? (continuous ? row[2] : row[3]) : null;
        assert.equal(next(state, event, continuous), expected, `${state} + ${event} (${continuous ? 'auto' : 'manual'})`);
        // Same through a live machine instance, including the generation rule.
        const m = create({ continuous });
        m.state = state;
        const before = m.generation;
        const ok = m.send(event);
        assert.equal(ok, expected !== null);
        assert.equal(m.state, expected ?? state, 'rejected events never change state');
        assert.equal(m.generation, before + (ok && ABANDONING.has(event) ? 1 : 0));
        checked++; if (ok) allowed++;
      }
    }
  }
  assert.equal(checked, 8 * 14 * 2);
  assert.equal(allowed, SPEC.length * 2);
});

test('automatic mode loops IDLE→LISTENING→PROCESSING→TRANSLATING→SPEAKING→LISTENING', () => {
  const m = create({ continuous: true });
  const seen = [];
  m.onChange(e => seen.push(e.to));
  m.send('START');
  for (let i = 0; i < 50; i++) ['SPEECH_ENDED', 'AUDIO_READY', 'TRANSLATED', 'PLAYBACK_DONE'].forEach(e => assert.ok(m.send(e)));
  assert.equal(m.state, 'LISTENING');
  assert.equal(seen.length, 1 + 50 * 4);
  assert.equal(m.generation, 1, 'normal pipeline progress never invalidates in-flight work');
  assert.ok(m.log.length <= 200, 'log is bounded');
});

test('manual mode ends each turn in IDLE', () => {
  const m = create({ continuous: false });
  ['START', 'SPEECH_ENDED', 'AUDIO_READY', 'TRANSLATED', 'PLAYBACK_DONE'].forEach(e => assert.ok(m.send(e)));
  assert.equal(m.state, 'IDLE');
});

test('stale work is detectable: STOP during TRANSLATING bumps generation; late TRANSLATED is rejected', () => {
  const m = create({ continuous: true });
  m.send('START'); m.send('SPEECH_ENDED'); m.send('AUDIO_READY');
  const gen = m.generation;
  m.send('STOP');
  assert.notEqual(m.generation, gen);
  assert.equal(m.send('TRANSLATED'), false);
  assert.equal(m.state, 'IDLE');
});

test('error and recovery paths', () => {
  const m = create({ continuous: true });
  m.send('START'); m.send('INTERRUPT');
  assert.equal(m.state, 'RECOVERY');
  assert.equal(m.isActive(), true);
  m.send('RECOVERED');
  assert.equal(m.state, 'LISTENING');
  m.send('FAIL');
  assert.equal(m.isActive(), false);
  assert.equal(m.can('RETRY'), true);
  m.send('RETRY'); m.send('RECOVERED');
  assert.equal(m.state, 'LISTENING');
  m.send('CANCEL');
  assert.equal(m.state, 'CANCELLED');
  m.send('START');
  assert.equal(m.state, 'LISTENING');
});

test('listener errors do not break transitions; unsubscribe works', () => {
  const m = create();
  const origError = console.error; console.error = () => {};
  try {
    m.onChange(() => { throw new Error('listener'); });
    let count = 0;
    const off = m.onChange(() => count++);
    m.send('START');
    off();
    m.send('STOP');
    assert.equal(count, 1);
    assert.equal(m.state, 'IDLE');
  } finally { console.error = origError; }
});
