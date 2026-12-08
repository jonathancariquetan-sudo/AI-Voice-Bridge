package com.aivoicebridge.app

import kotlin.math.max
import kotlin.math.sqrt

/**
 * Energy-based end-of-speech detector with an adaptive noise floor (same rules
 * as the PWA). Feed 16-bit PCM frames; it reports when a turn has ended.
 */
class VoiceActivityDetector(
    private val sampleRate: Int = 16000,
    private val pauseMs: Int = 1200,
    private val minSpeechMs: Int = 250,
    private val minThreshold: Double = 0.02,
    private val noiseFactor: Double = 3.0
) {
    var heardSpeech = false
        private set
    private var noiseFloor = -1.0
    private var voicedMs = 0.0
    private var silenceSinceVoiceMs = 0.0
    var lastLevel = 0.0
        private set

    /** Returns true when speech was heard and has now been followed by `pauseMs` of silence. */
    fun feed(samples: ShortArray, count: Int): Boolean {
        if (count <= 0) return false
        var sum = 0.0
        for (i in 0 until count) { val v = samples[i] / 32768.0; sum += v * v }
        val rms = sqrt(sum / count)
        lastLevel = rms
        val frameMs = count * 1000.0 / sampleRate
        if (noiseFloor < 0) noiseFloor = rms
        val threshold = max(minThreshold, noiseFloor * noiseFactor)
        if (rms >= threshold) {
            voicedMs += frameMs
            silenceSinceVoiceMs = 0.0
            if (voicedMs >= minSpeechMs) heardSpeech = true
        } else {
            noiseFloor = noiseFloor * 0.95 + rms * 0.05
            if (voicedMs > 0) silenceSinceVoiceMs += frameMs
            if (heardSpeech && silenceSinceVoiceMs >= pauseMs) return true
        }
        return false
    }
}
