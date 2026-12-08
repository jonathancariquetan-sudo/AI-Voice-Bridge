package voicebridge.audio

import org.junit.Assert.assertEquals
import org.junit.Test

class RoutePolicyTest {
    @Test
    fun allRoutePolicyCases() {
        val both = Output.values().toSet()
        var cases = 0
        for (target in both) {
            for (available in listOf(emptySet(), setOf(Output.HEADSET), setOf(Output.SPEAKER), both)) {
                for (actual in listOf(null, Output.HEADSET, Output.SPEAKER)) {
                    val expected = if (target !in available) RouteState.UNAVAILABLE
                    else if (actual == null) RouteState.UNVERIFIED
                    else if (actual == target) RouteState.READY else RouteState.MISMATCH
                    assertEquals(expected, RoutePolicy.evaluate(target, available, actual))
                    cases++
                }
            }
        }
        assertEquals(24, cases)
    }
}

class DeviceGateTest {
    @Test
    fun exactDeviceGateCases() {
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
                            assertEquals(expected, DeviceGate.mayQueueSpeech(id, connected, routed, accepted, playing))
                            cases++
                        }
        assertEquals(192, cases)
    }
}
