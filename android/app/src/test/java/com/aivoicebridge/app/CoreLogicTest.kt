package com.aivoicebridge.app

import org.json.JSONObject
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import java.nio.ByteBuffer
import java.nio.ByteOrder
import kotlin.math.PI
import kotlin.math.sin

class ConversationMachineTest {
    // Independent spec, identical to tests/conversation-machine.test.mjs: [state, event, auto target, manual target]
    private val spec = listOf(
        Triple(State.IDLE, Event.START, State.LISTENING to State.LISTENING),
        Triple(State.LISTENING, Event.SPEECH_ENDED, State.PROCESSING to State.PROCESSING),
        Triple(State.LISTENING, Event.FAIL, State.ERROR to State.ERROR),
        Triple(State.LISTENING, Event.CANCEL, State.CANCELLED to State.CANCELLED),
        Triple(State.LISTENING, Event.INTERRUPT, State.RECOVERY to State.RECOVERY),
        Triple(State.PROCESSING, Event.AUDIO_READY, State.TRANSLATING to State.TRANSLATING),
        Triple(State.PROCESSING, Event.NOTHING_CAPTURED, State.LISTENING to State.IDLE),
        Triple(State.PROCESSING, Event.FAIL, State.ERROR to State.ERROR),
        Triple(State.PROCESSING, Event.CANCEL, State.CANCELLED to State.CANCELLED),
        Triple(State.PROCESSING, Event.INTERRUPT, State.RECOVERY to State.RECOVERY),
        Triple(State.TRANSLATING, Event.TRANSLATED, State.SPEAKING to State.SPEAKING),
        Triple(State.TRANSLATING, Event.NO_SPEECH, State.LISTENING to State.IDLE),
        Triple(State.TRANSLATING, Event.FAIL, State.ERROR to State.ERROR),
        Triple(State.TRANSLATING, Event.CANCEL, State.CANCELLED to State.CANCELLED),
        Triple(State.TRANSLATING, Event.INTERRUPT, State.RECOVERY to State.RECOVERY),
        Triple(State.SPEAKING, Event.PLAYBACK_DONE, State.LISTENING to State.IDLE),
        Triple(State.SPEAKING, Event.PLAYBACK_FAILED, State.ERROR to State.ERROR),
        Triple(State.SPEAKING, Event.CANCEL, State.CANCELLED to State.CANCELLED),
        Triple(State.SPEAKING, Event.INTERRUPT, State.RECOVERY to State.RECOVERY),
        Triple(State.ERROR, Event.RETRY, State.RECOVERY to State.RECOVERY),
        Triple(State.ERROR, Event.START, State.LISTENING to State.LISTENING),
        Triple(State.CANCELLED, Event.START, State.LISTENING to State.LISTENING),
        Triple(State.RECOVERY, Event.RECOVERED, State.LISTENING to State.LISTENING),
        Triple(State.RECOVERY, Event.FAIL, State.ERROR to State.ERROR),
        Triple(State.RECOVERY, Event.CANCEL, State.CANCELLED to State.CANCELLED),
        Triple(State.RECOVERY, Event.INTERRUPT, State.RECOVERY to State.RECOVERY)
    ) + State.values().filter { it != State.IDLE }.map { Triple(it, Event.STOP, State.IDLE to State.IDLE) }

    @Test fun everyTransitionMatchesSpecification() {
        var allowed = 0
        for (continuous in listOf(true, false)) for (s in State.values()) for (e in Event.values()) {
            val row = spec.firstOrNull { it.first == s && it.second == e }
            val expected = row?.let { if (continuous) it.third.first else it.third.second }
            assertEquals("$s + $e", expected, ConversationMachine.next(s, e, continuous))
            if (expected != null) allowed++
        }
        assertEquals(spec.size * 2, allowed)
    }

    @Test fun handsFreeLoopAndGeneration() {
        val m = ConversationMachine(continuous = true)
        assertTrue(m.send(Event.START))
        repeat(50) { listOf(Event.SPEECH_ENDED, Event.AUDIO_READY, Event.TRANSLATED, Event.PLAYBACK_DONE).forEach { assertTrue(m.send(it)) } }
        assertEquals(State.LISTENING, m.state)
        assertEquals(1, m.generation)
        val g = m.generation
        m.send(Event.STOP)
        assertTrue(m.generation > g)
        assertFalse("late event after STOP rejected", m.send(Event.TRANSLATED))
        assertEquals(State.IDLE, m.state)
    }

    @Test fun manualModeEndsInIdle() {
        val m = ConversationMachine(continuous = false)
        listOf(Event.START, Event.SPEECH_ENDED, Event.AUDIO_READY, Event.TRANSLATED, Event.PLAYBACK_DONE).forEach { m.send(it) }
        assertEquals(State.IDLE, m.state)
    }
}

class VoiceActivityDetectorTest {
    private fun frame(amplitude: Double, n: Int = 800): ShortArray =
        ShortArray(n) { i -> (sin(2 * PI * 200 * i / 16000.0) * amplitude * 32767).toInt().toShort() }

    @Test fun ignoresSilenceThenEndsAfterSpeechAndPause() {
        val vad = VoiceActivityDetector(pauseMs = 1000)
        repeat(40) { assertFalse(vad.feed(frame(0.001), 800)) }            // 2 s of near silence
        assertFalse(vad.heardSpeech)
        repeat(10) { assertFalse(vad.feed(frame(0.3), 800)) }              // 0.5 s speech
        assertTrue(vad.heardSpeech)
        repeat(19) { assertFalse(vad.feed(frame(0.001), 800)) }            // 0.95 s pause
        assertTrue(vad.feed(frame(0.001), 800))                            // 1.0 s → end
    }

    @Test fun shortClickIsNotSpeech() {
        val vad = VoiceActivityDetector(pauseMs = 500)
        vad.feed(frame(0.001), 800)
        vad.feed(frame(0.5, 1600 / 10), 160)                               // 10 ms click
        repeat(30) { assertFalse(vad.feed(frame(0.001), 800)) }
        assertFalse(vad.heardSpeech)
    }

    @Test fun adaptsToSteadyBackgroundNoise() {
        val vad = VoiceActivityDetector(pauseMs = 600)
        repeat(20) { vad.feed(frame(0.03), 800) }                          // noisy room becomes the floor
        assertFalse("steady noise is not speech", vad.heardSpeech)
        repeat(10) { vad.feed(frame(0.4), 800) }
        assertTrue(vad.heardSpeech)
        var ended = false
        repeat(15) { ended = ended || vad.feed(frame(0.03), 800) }
        assertTrue("pause detected above the noise floor", ended)
    }
}

class WavEncoderTest {
    @Test fun headerAndSamples() {
        val pcm = shortArrayOf(1, -2, 300, Short.MIN_VALUE)
        val wav = WavEncoder.encode(pcm, 3)
        val b = ByteBuffer.wrap(wav).order(ByteOrder.LITTLE_ENDIAN)
        assertEquals("RIFF", String(wav, 0, 4)); assertEquals("WAVE", String(wav, 8, 4)); assertEquals("data", String(wav, 36, 4))
        assertEquals(36 + 6, b.getInt(4)); assertEquals(1, b.getShort(20).toInt()); assertEquals(1, b.getShort(22).toInt())
        assertEquals(16000, b.getInt(24)); assertEquals(16, b.getShort(34).toInt()); assertEquals(6, b.getInt(40))
        assertEquals(44 + 6, wav.size)
        assertArrayEquals(shortArrayOf(1, -2, 300), shortArrayOf(b.getShort(44), b.getShort(46), b.getShort(48)))
    }
}

class RoutePlannerTest {
    @Test fun otherPersonSpeechGoesToMyHeadsetAndMineToSpeaker() {
        val forMe = RoutePlanner.decide("ar-SA", "en-US", OutputTarget.HEADSET, OutputTarget.SPEAKER, headsetAvailable = true)
        assertEquals(RouteDecision(OutputTarget.HEADSET, Listener.ME, false), forMe)
        val forOther = RoutePlanner.decide("en-US", "en-US", OutputTarget.HEADSET, OutputTarget.SPEAKER, headsetAvailable = true)
        assertEquals(RouteDecision(OutputTarget.SPEAKER, Listener.OTHER_PERSON, false), forOther)
        val filipino = RoutePlanner.decide("fil-PH", "en-US", OutputTarget.HEADSET, OutputTarget.SPEAKER, headsetAvailable = true)
        assertEquals(Listener.ME, filipino.listener)
    }

    @Test fun missingHeadsetFallsBackToSpeakerAndSaysSo() {
        val d = RoutePlanner.decide("ar-SA", "en-US", OutputTarget.HEADSET, OutputTarget.SPEAKER, headsetAvailable = false)
        assertEquals(OutputTarget.SPEAKER, d.target); assertTrue(d.fallback)
    }

    @Test fun userCanSwapRoutes() {
        val d = RoutePlanner.decide("en-US", "en-US", OutputTarget.SPEAKER, OutputTarget.HEADSET, headsetAvailable = true)
        assertEquals(OutputTarget.HEADSET, d.target)
    }

    @Test fun filipinoHasTagalogFallbackLocales() {
        val locales = Languages.byCode("fil-PH")!!.ttsLocales.map { it.language }
        assertTrue(locales.contains("fil") && locales.contains("tl"))
        assertEquals("Arabic", Languages.label("ar-SA"))
    }
}

class BackendParsingTest {
    @Test fun translateBodyMatchesServerContract() {
        val body = BackendClient.buildTranslateBody("AAA=", "en-US" to "ar-SA",
            (1..6).map { ContextTurn("o$it", "t$it", "en-US") })
        assertEquals("auto", body.getString("sourceLanguage"))
        assertEquals("audio/wav", body.getString("mimeType"))
        assertEquals("en-US", body.getJSONArray("languagePair").getString(0))
        assertTrue(body.getBoolean("deferSpeech"))
        assertEquals(4, body.getJSONArray("context").length())
        assertEquals("o3", body.getJSONArray("context").getJSONObject(0).getString("original"))
    }

    @Test fun successfulTurnParses() {
        val json = BackendClient.parseResponse(200, """{"originalText":" مرحبا ","translatedText":"Hello","sourceLanguage":"ar-SA","targetLanguage":"en-US","speechProvider":"device"}""", null)
        val turn = BackendClient.parseTurn(json)
        assertEquals("مرحبا", turn.originalText); assertEquals("ar-SA", turn.sourceLanguage); assertEquals("device", turn.speechProvider)
    }

    @Test fun errorsAreStructured() {
        fun err(status: Int, body: String, retryAfter: Int? = null): BackendException =
            try { BackendClient.parseResponse(status, body, retryAfter); fail("expected error"); throw AssertionError() } catch (e: BackendException) { e }
        val rate = err(429, """{"error":"busy","code":"rate_limited","retryable":true}""", 4)
        assertTrue(rate.retryable); assertEquals(4, rate.retryAfterSeconds); assertFalse(rate.fatal)
        val access = err(401, """{"error":"App access code is missing or incorrect.","code":"access"}""")
        assertTrue(access.fatal); assertFalse(access.retryable)
        val config = err(503, """{"error":"Backend setup is incomplete: GEMINI_API_KEY","code":"config"}""")
        assertTrue(config.fatal)
        val noSpeech = err(422, """{"error":"No speech","code":"no_speech"}""")
        assertEquals("no_speech", noSpeech.code); assertFalse(noSpeech.fatal)
        val notDeployed = err(404, "<html>")
        assertTrue(notDeployed.fatal); assertEquals("http_404", notDeployed.code)
        val gateway = err(504, "")
        assertTrue(gateway.retryable)
    }

    @Test fun emptyTranslationAndUnreadableBodyRejected() {
        try { BackendClient.parseTurn(JSONObject("""{"originalText":"x","translatedText":"  "}""")); fail() } catch (e: BackendException) { assertEquals("invalid_response", e.code) }
        try { BackendClient.parseResponse(200, "not json", null); fail() } catch (e: BackendException) { assertTrue(e.retryable) }
        assertNull(BackendClient.parseTurn(JSONObject("""{"originalText":"a","translatedText":"b","sourceLanguage":null}""")).sourceLanguage)
    }

    @Test fun onlyHttpsBackends() {
        assertTrue(BackendClient.isLocalDev("http://10.0.2.2:8888"))
        assertFalse(BackendClient.isLocalDev("http://example.com"))
    }
}
