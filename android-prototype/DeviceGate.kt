package voicebridge.audio

/** A preference is not proof. Require one exact sink, not merely its category. */
object DeviceGate {
    fun mayQueueSpeech(requestedId: Int?, connectedIds: Set<Int>, routedIds: Set<Int>,
                       preferenceAccepted: Boolean, playing: Boolean): Boolean =
        requestedId != null && preferenceAccepted && playing &&
            requestedId in connectedIds && routedIds == setOf(requestedId)
}

fun main() {
    var cases = 0
    for (id in listOf(null, 1, 2))
        for (connected in listOf(emptySet(), setOf(1), setOf(2), setOf(1, 2)))
            for (routed in listOf(emptySet(), setOf(1), setOf(2), setOf(1, 2)))
                for (accepted in listOf(false, true))
                    for (playing in listOf(false, true)) {
                        val expected = when {
                            !accepted || !playing || id == null -> false
                            connected.contains(id) && routed.size == 1 && routed.first() == id -> true
                            else -> false
                        }
                        check(DeviceGate.mayQueueSpeech(id, connected, routed, accepted, playing) == expected)
                        cases++
                    }
    println("$cases exact-device gate cases passed")
}
