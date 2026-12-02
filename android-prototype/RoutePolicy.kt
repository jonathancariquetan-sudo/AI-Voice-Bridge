package voicebridge.audio

/** Pure policy: platform adapter must verify actual route while playing. */
enum class Output { HEADSET, SPEAKER }
enum class RouteState { READY, UNAVAILABLE, UNVERIFIED, MISMATCH }
object RoutePolicy {
    fun evaluate(target: Output, available: Set<Output>, actual: Output?): RouteState =
        when {
            target !in available -> RouteState.UNAVAILABLE
            actual == null -> RouteState.UNVERIFIED
            actual != target -> RouteState.MISMATCH
            else -> RouteState.READY
        }
}
