package com.aivoicebridge.app

import android.content.Context
import android.media.AudioAttributes
import android.media.AudioDeviceInfo
import android.media.MediaPlayer
import android.os.Build
import android.os.Bundle
import android.speech.tts.TextToSpeech
import android.speech.tts.UtteranceProgressListener
import voicebridge.audio.DeviceGate
import voicebridge.audio.Output
import voicebridge.audio.RoutePolicy
import voicebridge.audio.RouteState
import java.io.File
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference

class SpeechUnavailable(message: String) : Exception(message)

/**
 * Android text-to-speech, rendered to a WAV file so it can be played through an
 * explicitly selected device (TextToSpeech itself cannot target a device).
 */
class DeviceTts(context: Context) {
    private val ready = CountDownLatch(1)
    @Volatile private var initStatus = TextToSpeech.ERROR
    private val pending = mutableMapOf<String, CountDownLatch>()
    private val failures = mutableSetOf<String>()
    private val cacheDir = context.cacheDir
    private val tts: TextToSpeech = TextToSpeech(context.applicationContext) { status -> initStatus = status; ready.countDown() }

    init {
        tts.setOnUtteranceProgressListener(object : UtteranceProgressListener() {
            override fun onStart(id: String) {}
            override fun onDone(id: String) { synchronized(pending) { pending.remove(id) }?.countDown() }
            @Deprecated("Deprecated in Java")
            override fun onError(id: String) { synchronized(pending) { failures += id; pending.remove(id) }?.countDown() }
            override fun onError(id: String, errorCode: Int) { synchronized(pending) { failures += id; pending.remove(id) }?.countDown() }
            override fun onStop(id: String, interrupted: Boolean) { synchronized(pending) { failures += id; pending.remove(id) }?.countDown() }
        })
    }

    /** Pick the first installed voice for the language; explain how to install one if missing. */
    fun selectLanguage(language: String) {
        if (!ready.await(5, TimeUnit.SECONDS) || initStatus != TextToSpeech.SUCCESS) throw SpeechUnavailable("Android text-to-speech is not available on this device.")
        val lang = Languages.byCode(language) ?: throw SpeechUnavailable("Unsupported language $language")
        val locale = lang.ttsLocales.firstOrNull { tts.isLanguageAvailable(it) >= TextToSpeech.LANG_AVAILABLE }
            ?: throw SpeechUnavailable("No ${lang.label} voice is installed. Install it in Android Settings › Text-to-speech output, or choose the server voice.")
        tts.language = locale
    }

    fun synthesize(text: String, language: String, timeoutMs: Long = 20000): File {
        selectLanguage(language)
        val id = "vb-" + System.nanoTime()
        val file = File(cacheDir, "$id.wav")
        val latch = CountDownLatch(1)
        synchronized(pending) { pending[id] = latch }
        val params = Bundle().apply { putString(TextToSpeech.Engine.KEY_PARAM_UTTERANCE_ID, id) }
        if (tts.synthesizeToFile(text, params, file, id) != TextToSpeech.SUCCESS) {
            synchronized(pending) { pending.remove(id) }
            throw SpeechUnavailable("Android text-to-speech could not start.")
        }
        if (!latch.await(timeoutMs, TimeUnit.MILLISECONDS)) { synchronized(pending) { pending.remove(id) }; throw SpeechUnavailable("Android text-to-speech timed out.") }
        val failed = synchronized(pending) { failures.remove(id) }
        if (failed || !file.exists() || file.length() <= 44) { file.delete(); throw SpeechUnavailable("Android text-to-speech failed for this sentence.") }
        return file
    }

    fun stop() { runCatching { tts.stop() } }
    fun shutdown() { runCatching { tts.shutdown() } }
}

enum class PlaybackOutcome { COMPLETED, CANCELLED, FAILED }

data class PlaybackReport(
    val outcome: PlaybackOutcome,
    val requested: OutputTarget,
    val requestedDevice: String,
    val routedDevice: String,
    val routeState: RouteState,
    val exactDeviceVerified: Boolean,
    val durationMs: Long
)

/** Plays one audio file on a requested device and reports where Android actually routed it. */
class RoutedPlayer(private val router: AudioRouter) {
    private val current = AtomicReference<Pair<MediaPlayer, CountDownLatch>?>(null)
    @Volatile private var cancelled = false

    fun cancel() {
        cancelled = true
        current.get()?.let { (player, latch) -> runCatching { player.stop() }; latch.countDown() }
    }

    fun play(file: File, target: OutputTarget, shouldStop: () -> Boolean = { false }): PlaybackReport {
        cancelled = false
        val device: AudioDeviceInfo? = if (target == OutputTarget.HEADSET) router.headsetOutput() else router.speakerOutput()
        val available = buildSet { if (router.headsetOutput() != null) add(Output.HEADSET); if (router.speakerOutput() != null) add(Output.SPEAKER) }
        val latch = CountDownLatch(1)
        val failed = AtomicReference(false)
        val player = MediaPlayer()
        val started = System.currentTimeMillis()
        var routed: AudioDeviceInfo? = null
        var preferenceAccepted = false
        try {
            player.setAudioAttributes(AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_MEDIA).setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build())
            player.setDataSource(file.absolutePath)
            player.setOnCompletionListener { latch.countDown() }
            player.setOnErrorListener { _, _, _ -> failed.set(true); latch.countDown(); true }
            player.prepare()
            if (Build.VERSION.SDK_INT >= 28 && device != null) preferenceAccepted = player.setPreferredDevice(device)
            current.set(player to latch)
            if (cancelled || shouldStop()) return report(PlaybackOutcome.CANCELLED, target, device, null, available, false, started)
            player.start()
            // Routing is established shortly after start; sample it for verification.
            if (Build.VERSION.SDK_INT >= 28) {
                val deadline = System.currentTimeMillis() + 600
                while (System.currentTimeMillis() < deadline && latch.count > 0) {
                    routed = player.routedDevice
                    if (routed != null) break
                    Thread.sleep(40)
                }
            }
            val playing = runCatching { player.isPlaying }.getOrDefault(false) || latch.count == 0L
            val gate = Build.VERSION.SDK_INT >= 28 && DeviceGate.mayQueueSpeech(device?.id, (router.outputs().map { it.id }).toSet(),
                setOfNotNull(routed?.id), preferenceAccepted, playing)
            val timeout = (player.duration.takeIf { it > 0 } ?: 60000) + 5000L
            val deadline = System.currentTimeMillis() + timeout
            var done = false
            while (!done && System.currentTimeMillis() < deadline) {
                if (shouldStop()) { cancelled = true; runCatching { player.stop() }; break }
                done = latch.await(100, TimeUnit.MILLISECONDS)
            }
            val outcome = when {
                cancelled -> PlaybackOutcome.CANCELLED
                failed.get() || !done -> PlaybackOutcome.FAILED
                else -> PlaybackOutcome.COMPLETED
            }
            return report(outcome, target, device, routed, available, gate, started)
        } catch (e: Exception) {
            return report(PlaybackOutcome.FAILED, target, device, routed, available, false, started)
        } finally {
            current.set(null)
            runCatching { player.release() }
        }
    }

    private fun report(outcome: PlaybackOutcome, target: OutputTarget, device: AudioDeviceInfo?, routed: AudioDeviceInfo?,
                       available: Set<Output>, gate: Boolean, started: Long): PlaybackReport {
        val wanted = if (target == OutputTarget.HEADSET) Output.HEADSET else Output.SPEAKER
        return PlaybackReport(outcome, target, router.describe(device), router.describe(routed),
            RoutePolicy.evaluate(wanted, available, router.classify(routed)), gate, System.currentTimeMillis() - started)
    }
}
