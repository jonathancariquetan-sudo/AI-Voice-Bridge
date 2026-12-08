package com.aivoicebridge.app

import android.annotation.SuppressLint
import android.media.AudioDeviceInfo
import android.media.AudioFormat
import android.media.AudioRecord
import android.media.MediaRecorder
import android.media.audiofx.AcousticEchoCanceler
import android.media.audiofx.NoiseSuppressor
import kotlin.math.max

data class CapturedTurn(val pcm: ShortArray, val length: Int, val heardSpeech: Boolean, val endedBy: String)

/**
 * Records one spoken turn with AudioRecord and ends it at the first pause after
 * speech (or the time limit / manual finish). The recorder is always released
 * before returning, so the microphone is never open during translated playback.
 */
class TurnRecorder(private val sampleRate: Int = 16000) {
    @Volatile private var cancelled = false
    @Volatile private var finishRequested = false
    @Volatile var level = 0.0
        private set

    fun cancel() { cancelled = true }
    fun finishNow() { finishRequested = true }

    /** Returns null if cancelled. */
    @SuppressLint("MissingPermission") // RECORD_AUDIO is checked by MainActivity before a session starts.
    fun record(input: AudioDeviceInfo?, communication: Boolean, pauseMs: Int, maxTurnMs: Int = 20000, listenTimeoutMs: Int = 30000,
               shouldStop: () -> Boolean = { false }): CapturedTurn? {
        cancelled = false
        finishRequested = false
        val minBuf = AudioRecord.getMinBufferSize(sampleRate, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT)
        if (minBuf <= 0) throw IllegalStateException("Microphone format not supported on this device.")
        // VOICE_RECOGNITION is tuned for speech-to-text; VOICE_COMMUNICATION is needed for a Bluetooth (SCO) mic.
        val source = if (communication) MediaRecorder.AudioSource.VOICE_COMMUNICATION else MediaRecorder.AudioSource.VOICE_RECOGNITION
        val recorder = AudioRecord(source, sampleRate, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT, max(minBuf, sampleRate / 5 * 2) * 2)
        if (recorder.state != AudioRecord.STATE_INITIALIZED) { recorder.release(); throw IllegalStateException("The microphone could not be opened.") }
        val effects = mutableListOf<android.media.audiofx.AudioEffect>()
        try {
            if (input != null) recorder.setPreferredDevice(input)
            if (communication && AcousticEchoCanceler.isAvailable()) AcousticEchoCanceler.create(recorder.audioSessionId)?.let { it.enabled = true; effects += it }
            if (NoiseSuppressor.isAvailable()) NoiseSuppressor.create(recorder.audioSessionId)?.let { it.enabled = true; effects += it }
            val vad = VoiceActivityDetector(sampleRate, pauseMs)
            val frame = ShortArray(sampleRate / 20) // 50 ms
            var pcm = ShortArray(sampleRate * 4)
            var length = 0
            var heardAt = -1
            recorder.startRecording()
            var elapsedMs = 0
            var endedBy = "limit"
            while (true) {
                if (cancelled || shouldStop()) return null
                val n = recorder.read(frame, 0, frame.size)
                if (n < 0) throw IllegalStateException("Microphone read failed ($n). The input device may have disconnected.")
                if (n == 0) continue
                elapsedMs += n * 1000 / sampleRate
                val ended = vad.feed(frame, n)
                level = vad.lastLevel
                if (vad.heardSpeech && heardAt < 0) heardAt = elapsedMs
                // Keep a short pre-roll only until speech starts; afterwards keep everything.
                if (!vad.heardSpeech && length > sampleRate / 2) {
                    System.arraycopy(pcm, length - sampleRate / 2, pcm, 0, sampleRate / 2); length = sampleRate / 2
                }
                if (length + n > pcm.size) pcm = pcm.copyOf(pcm.size * 2)
                System.arraycopy(frame, 0, pcm, length, n)
                length += n
                if (ended) { endedBy = "pause"; break }
                if (finishRequested) { endedBy = "manual"; break }
                if (heardAt >= 0 && elapsedMs - heardAt >= maxTurnMs) { endedBy = "limit"; break }
                if (heardAt < 0 && elapsedMs >= listenTimeoutMs) { endedBy = "silence"; break }
            }
            return CapturedTurn(pcm, length, vad.heardSpeech || finishRequested, endedBy)
        } finally {
            runCatching { recorder.stop() }
            effects.forEach { runCatching { it.release() } }
            recorder.release()
            level = 0.0
        }
    }
}
