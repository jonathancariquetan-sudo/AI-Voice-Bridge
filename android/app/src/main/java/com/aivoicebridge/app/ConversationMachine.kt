package com.aivoicebridge.app

/**
 * Kotlin port of conversation-machine.js (same table, same generation rule).
 *   IDLE → LISTENING → PROCESSING → TRANSLATING → SPEAKING → LISTENING (hands-free) / IDLE (manual)
 * plus ERROR, CANCELLED and RECOVERY. STOP returns to IDLE from any state.
 */
enum class State { IDLE, LISTENING, PROCESSING, TRANSLATING, SPEAKING, ERROR, CANCELLED, RECOVERY }

enum class Event {
    START, SPEECH_ENDED, AUDIO_READY, NOTHING_CAPTURED, TRANSLATED, NO_SPEECH,
    PLAYBACK_DONE, PLAYBACK_FAILED, FAIL, CANCEL, INTERRUPT, RETRY, RECOVERED, STOP
}

class ConversationMachine(@Volatile var continuous: Boolean = true) {
    data class Transition(val from: State, val event: Event, val to: State, val generation: Int)

    @Volatile var state: State = State.IDLE
        private set
    @Volatile var generation: Int = 0
        private set
    private val listeners = mutableListOf<(Transition) -> Unit>()

    fun onChange(listener: (Transition) -> Unit) { synchronized(listeners) { listeners += listener } }

    @Synchronized
    fun send(event: Event): Boolean {
        val target = next(state, event, continuous) ?: return false
        val from = state
        if (event in ABANDONS) generation++
        state = target
        val t = Transition(from, event, target, generation)
        val snapshot = synchronized(listeners) { listeners.toList() }
        snapshot.forEach { runCatching { it(t) } }
        return true
    }

    fun isActive(): Boolean = state in ACTIVE

    companion object {
        private const val NEXT = "NEXT"
        private val TABLE: Map<State, Map<Event, Any>> = mapOf(
            State.IDLE to mapOf(Event.START to State.LISTENING),
            State.LISTENING to mapOf(Event.SPEECH_ENDED to State.PROCESSING, Event.FAIL to State.ERROR,
                Event.CANCEL to State.CANCELLED, Event.INTERRUPT to State.RECOVERY),
            State.PROCESSING to mapOf(Event.AUDIO_READY to State.TRANSLATING, Event.NOTHING_CAPTURED to NEXT,
                Event.FAIL to State.ERROR, Event.CANCEL to State.CANCELLED, Event.INTERRUPT to State.RECOVERY),
            State.TRANSLATING to mapOf(Event.TRANSLATED to State.SPEAKING, Event.NO_SPEECH to NEXT,
                Event.FAIL to State.ERROR, Event.CANCEL to State.CANCELLED, Event.INTERRUPT to State.RECOVERY),
            State.SPEAKING to mapOf(Event.PLAYBACK_DONE to NEXT, Event.PLAYBACK_FAILED to State.ERROR,
                Event.CANCEL to State.CANCELLED, Event.INTERRUPT to State.RECOVERY),
            State.ERROR to mapOf(Event.RETRY to State.RECOVERY, Event.START to State.LISTENING),
            State.CANCELLED to mapOf(Event.START to State.LISTENING),
            State.RECOVERY to mapOf(Event.RECOVERED to State.LISTENING, Event.FAIL to State.ERROR,
                Event.CANCEL to State.CANCELLED, Event.INTERRUPT to State.RECOVERY)
        )
        private val ABANDONS = setOf(Event.START, Event.STOP, Event.CANCEL, Event.INTERRUPT, Event.FAIL, Event.RETRY, Event.PLAYBACK_FAILED)
        private val ACTIVE = setOf(State.LISTENING, State.PROCESSING, State.TRANSLATING, State.SPEAKING, State.RECOVERY)

        /** Pure transition function; null = event not allowed in this state. */
        fun next(state: State, event: Event, continuous: Boolean): State? {
            if (event == Event.STOP) return if (state == State.IDLE) null else State.IDLE
            return when (val target = TABLE[state]?.get(event)) {
                null -> null
                NEXT -> if (continuous) State.LISTENING else State.IDLE
                else -> target as State
            }
        }
    }
}
