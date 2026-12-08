package voicebridge.audio

/** A preference is not proof. Require one exact sink, not merely its category. */
object DeviceGate {
    fun mayQueueSpeech(requestedId: Int?, connectedIds: Set<Int>, routedIds: Set<Int>,
                       preferenceAccepted: Boolean, playing: Boolean): Boolean =
        requestedId != null && preferenceAccepted && playing &&
            requestedId in connectedIds && routedIds == setOf(requestedId)
}
