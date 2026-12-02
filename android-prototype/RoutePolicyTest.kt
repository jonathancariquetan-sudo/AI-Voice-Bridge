package voicebridge.audio
fun main() {
    val both = Output.values().toSet()
    for (target in both) {
        for (available in listOf(emptySet(), setOf(Output.HEADSET), setOf(Output.SPEAKER), both)) {
            for (actual in listOf(null, Output.HEADSET, Output.SPEAKER)) {
                val expected = if (target !in available) RouteState.UNAVAILABLE else if (actual == null) RouteState.UNVERIFIED else if (actual == target) RouteState.READY else RouteState.MISMATCH
                check(RoutePolicy.evaluate(target, available, actual) == expected)
            }
        }
    }
    println("24 route policy cases passed")
}
