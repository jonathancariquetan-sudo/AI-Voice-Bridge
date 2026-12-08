// Deterministic conversation state machine (no I/O). Shared by the PWA and tests.
//
//   IDLE → LISTENING → PROCESSING → TRANSLATING → SPEAKING → LISTENING (automatic mode)
//                                                          → IDLE      (manual mode)
//   plus ERROR, CANCELLED and RECOVERY. STOP returns to IDLE from any state.
//
// `generation` increments whenever in-flight work is abandoned (START, STOP,
// CANCEL, INTERRUPT, FAIL, RETRY, PLAYBACK_FAILED) so late async callbacks can
// detect that they are stale.
(function (root) {
  "use strict";
  const STATES = Object.freeze(["IDLE", "LISTENING", "PROCESSING", "TRANSLATING", "SPEAKING", "ERROR", "CANCELLED", "RECOVERY"]);
  const EVENTS = Object.freeze(["START", "SPEECH_ENDED", "AUDIO_READY", "NOTHING_CAPTURED", "TRANSLATED", "NO_SPEECH",
    "PLAYBACK_DONE", "PLAYBACK_FAILED", "FAIL", "CANCEL", "INTERRUPT", "RETRY", "RECOVERED", "STOP"]);
  // "NEXT" = LISTENING in automatic (continuous) mode, IDLE in manual mode.
  const TABLE = Object.freeze({
    IDLE: { START: "LISTENING" },
    LISTENING: { SPEECH_ENDED: "PROCESSING", FAIL: "ERROR", CANCEL: "CANCELLED", INTERRUPT: "RECOVERY" },
    PROCESSING: { AUDIO_READY: "TRANSLATING", NOTHING_CAPTURED: "NEXT", FAIL: "ERROR", CANCEL: "CANCELLED", INTERRUPT: "RECOVERY" },
    TRANSLATING: { TRANSLATED: "SPEAKING", NO_SPEECH: "NEXT", FAIL: "ERROR", CANCEL: "CANCELLED", INTERRUPT: "RECOVERY" },
    SPEAKING: { PLAYBACK_DONE: "NEXT", PLAYBACK_FAILED: "ERROR", CANCEL: "CANCELLED", INTERRUPT: "RECOVERY" },
    ERROR: { RETRY: "RECOVERY", START: "LISTENING" },
    CANCELLED: { START: "LISTENING" },
    RECOVERY: { RECOVERED: "LISTENING", FAIL: "ERROR", CANCEL: "CANCELLED", INTERRUPT: "RECOVERY" }
  });
  const ABANDONS = new Set(["START", "STOP", "CANCEL", "INTERRUPT", "FAIL", "RETRY", "PLAYBACK_FAILED"]);
  const ACTIVE = new Set(["LISTENING", "PROCESSING", "TRANSLATING", "SPEAKING", "RECOVERY"]);

  /** Pure transition function: returns the next state, or null if the event is not allowed. */
  function next(state, event, continuous) {
    if (event === "STOP") return state === "IDLE" ? null : "IDLE";
    const target = TABLE[state] && TABLE[state][event];
    if (!target) return null;
    return target === "NEXT" ? (continuous ? "LISTENING" : "IDLE") : target;
  }

  function create(options) {
    const listeners = [];
    const machine = {
      state: "IDLE",
      continuous: !!(options && options.continuous),
      generation: 0,
      log: [],
      /** Apply an event. Invalid events are ignored (returns false) and never change state. */
      send(event, detail) {
        const target = next(machine.state, event, machine.continuous);
        if (target === null) return false;
        const from = machine.state;
        if (ABANDONS.has(event)) machine.generation++;
        machine.state = target;
        const entry = { from, event, to: target, generation: machine.generation };
        machine.log.push(entry);
        if (machine.log.length > 200) machine.log.shift();
        for (const fn of listeners.slice()) {
          try { fn(entry, detail); } catch (error) { if (root.console) root.console.error(error); }
        }
        return true;
      },
      can(event) { return next(machine.state, event, machine.continuous) !== null; },
      isActive() { return ACTIVE.has(machine.state); },
      onChange(fn) { listeners.push(fn); return () => { const i = listeners.indexOf(fn); if (i >= 0) listeners.splice(i, 1); }; }
    };
    return machine;
  }

  const api = Object.freeze({ STATES, EVENTS, TABLE, next, create });
  if (typeof module === "object" && module.exports) module.exports = api;
  root.ConversationMachine = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
