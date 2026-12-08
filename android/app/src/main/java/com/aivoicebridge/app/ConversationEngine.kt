package com.aivoicebridge.app

import android.content.Context
import android.os.Handler
import android.os.Looper
import java.io.File
import java.util.concurrent.TimeUnit
import java.util.concurrent.locks.ReentrantLock
import kotlin.concurrent.withLock

enum class MicMode { PHONE_MIC, ALTERNATE }
enum class VoiceMode { DEVICE, SERVER }

data class SessionConfig(
    val backendUrl: String,
    val accessCode: String,
    val myLanguage: String,
    val otherLanguage: String,
    val handsFree: Boolean,
    val micMode: MicMode,
    val voice: VoiceMode,
    val meOutput: OutputTarget,
    val otherOutput: OutputTarget,
    val pauseMs: Int
)

data class TurnRecord(val original: String, val translated: String, val source: String?, val target: String?, val latencyMs: Long)

interface EngineListener {
    fun onState(state: State) {}
    fun onHint(message: String) {}
    fun onTurn(turn: TurnRecord) {}
    fun onRoute(report: PlaybackReport, decision: RouteDecision?) {}
    fun onError(message: String) {}
    fun onSessionEnded() {}
}

/**
 * Native conversation loop. One worker thread per session; every step goes
 * through ConversationMachine so behaviour matches the PWA. The microphone is
 * released before playback and reopened only after playback completes plus a
 * short guard interval, so translated speech is never captured as new input.
 */
class ConversationEngine private constructor(private val context: Context) {
    val machine = ConversationMachine()
    val router = AudioRouter(context)
    private val recorder = TurnRecorder()
    private val player = RoutedPlayer(router)
    private val tts by lazy { DeviceTts(context) }
    private val main = Handler(Looper.getMainLooper())
    private val lock = ReentrantLock()
    private val wake = lock.newCondition()
    @Volatile private var listener: EngineListener? = null
    @Volatile private var client: BackendClient? = null
    @Volatile private var paused = false
    @Volatile private var autoRecoverAt = 0L
    @Volatile private var skipRequested = false
    @Volatile private var worker: Thread? = null
    private val history = ArrayDeque<ContextTurn>()

    init { machine.onChange { t -> post { listener?.onState(t.to) } } }

    fun setListener(l: EngineListener?) { listener = l }
    private fun wakeWorker() = lock.withLock { wake.signalAll() }
    val inputLevel: Double get() = recorder.level

    private fun post(block: () -> Unit) = main.post(block)
    private fun hint(message: String) = post { listener?.onHint(message) }
    private fun stale(gen: Int) = gen != machine.generation

    fun start(config: SessionConfig) {
        if (machine.isActive()) return
        val backend = try { BackendClient(config.backendUrl, config.accessCode) } catch (e: IllegalArgumentException) {
            post { listener?.onError(e.message ?: "Invalid backend URL") }; return
        }
        client = backend
        machine.continuous = config.handsFree
        paused = false
        history.clear()
        if (!machine.send(Event.START)) return
        router.requestFocus(onLoss = { interrupt("Paused: another app is using audio (call or alarm).", pause = true) }, onGain = { resumeAfterPause() })
        router.watchDevices { onDevicesChanged() }
        worker = Thread({ runSession(config) }, "vb-session").also { it.start() }
    }

    fun stop() {
        machine.send(Event.STOP)
        cancelInFlight()
        wakeWorker()
    }

    fun finishTurn() = recorder.finishNow()
    fun skipSpeaking() { if (machine.state == State.SPEAKING) { skipRequested = true; player.cancel() } }
    fun resume() { if (machine.state == State.ERROR) { machine.send(Event.RETRY); wakeWorker() } }

    /** App backgrounded / audio focus lost / input device lost: abandon current step, wait for recovery. */
    fun interrupt(reason: String, pause: Boolean) {
        if (!machine.isActive()) return
        paused = paused || pause
        cancelInFlight()
        machine.send(Event.INTERRUPT)
        hint(reason)
        wakeWorker()
    }

    fun resumeAfterPause() { paused = false; wakeWorker() }

    private fun onDevicesChanged() {
        post { listener?.onHint("Audio devices changed: headset ${if (router.headsetAvailable()) "connected" else "not connected"}.") }
        if (machine.state == State.LISTENING) interrupt("Audio device changed. Reconnecting…", pause = false)
    }

    private fun cancelInFlight() {
        recorder.cancel(); client?.cancel(); player.cancel(); runCatching { tts.stop() }
    }

    private fun runSession(config: SessionConfig) {
        var expectMe = false // ALTERNATE mode: the other person speaks first, on the phone mic
        try {
            while (true) {
                when (machine.state) {
                    State.LISTENING -> expectMe = doTurn(config, expectMe)
                    State.RECOVERY -> lock.withLock {
                        if (paused) wake.await(1000, TimeUnit.MILLISECONDS)
                        else { wake.await(300, TimeUnit.MILLISECONDS); if (machine.state == State.RECOVERY && !paused) machine.send(Event.RECOVERED) }
                    }
                    State.ERROR -> lock.withLock {
                        val now = System.currentTimeMillis()
                        if (autoRecoverAt in 1..now) { autoRecoverAt = 0; machine.send(Event.RETRY) } else wake.await(250, TimeUnit.MILLISECONDS)
                    }
                    else -> break // IDLE / CANCELLED: session over
                }
            }
        } catch (_: InterruptedException) {
        } finally {
            router.abandonFocus()
            router.unwatchDevices()
            post { listener?.onSessionEnded() }
        }
    }

    private fun fail(message: String, transient: Boolean, gen: Int) {
        if (stale(gen)) return
        autoRecoverAt = if (transient && machine.continuous) System.currentTimeMillis() + 2000 else 0
        machine.send(Event.FAIL)
        post { listener?.onError(message) }
    }

    /** One LISTENING→…→LISTENING/IDLE cycle. Returns who is expected to speak next. */
    private fun doTurn(config: SessionConfig, expectMe: Boolean): Boolean {
        val gen = machine.generation
        val backend = client ?: return expectMe
        val useHeadsetMic = config.micMode == MicMode.ALTERNATE && expectMe
        hint(if (useHeadsetMic) "Your turn — speak into the headset." else if (config.micMode == MicMode.ALTERNATE) "Other person's turn — speak to the phone." else "Listening…")
        var communication = false
        val input = if (useHeadsetMic) {
            router.enableHeadsetMic()?.also { communication = true } ?: run { hint("Headset microphone unavailable — using the phone microphone."); router.phoneMic() }
        } else router.phoneMic()
        val turn = try {
            recorder.record(input, communication, config.pauseMs, shouldStop = { stale(gen) })
        } catch (e: Exception) {
            fail(e.message ?: "Recording failed.", transient = true, gen = gen); return expectMe
        } finally {
            if (communication) router.disableHeadsetMic()
        }
        if (turn == null || stale(gen)) return expectMe
        machine.send(Event.SPEECH_ENDED)
        if (!turn.heardSpeech) { machine.send(Event.NOTHING_CAPTURED); return expectMe }
        machine.send(Event.AUDIO_READY)
        val speechEnded = System.currentTimeMillis()
        hint("Translating…")

        val result = try {
            withRetry(gen) { backend.translate(WavEncoder.encode(turn.pcm, turn.length), config.myLanguage to config.otherLanguage, history.toList()) }
        } catch (e: BackendException) {
            if (stale(gen)) return expectMe
            if (e.code == "no_speech") { machine.send(Event.NO_SPEECH); hint("No speech recognised."); return expectMe }
            fail(e.message ?: "Translation failed.", transient = !e.fatal, gen = gen); return expectMe
        }
        if (stale(gen)) return expectMe
        history.addLast(ContextTurn(result.originalText, result.translatedText, result.sourceLanguage))
        while (history.size > 4) history.removeFirst()
        machine.send(Event.TRANSLATED)

        val decision = RoutePlanner.decide(result.sourceLanguage, config.myLanguage, config.meOutput, config.otherOutput, router.headsetAvailable())
        if (decision.fallback) hint("Headset not connected — playing on the phone speaker.")
        val file = try { produceSpeech(result, config, backend, gen) } catch (e: Exception) {
            if (stale(gen)) return expectMe
            autoRecoverAt = if (machine.continuous) System.currentTimeMillis() + 2000 else 0
            machine.send(Event.PLAYBACK_FAILED)
            post { listener?.onError(e.message ?: "Translated speech could not be produced.") }
            return expectMe
        }
        val latency = System.currentTimeMillis() - speechEnded
        post { listener?.onTurn(TurnRecord(result.originalText, result.translatedText, result.sourceLanguage, result.targetLanguage, latency)) }
        skipRequested = false
        val report = try { player.play(file, decision.target, shouldStop = { stale(gen) }) } finally { file.delete() }
        post { listener?.onRoute(report, decision) }
        if (stale(gen)) return expectMe
        val outcome = if (report.outcome == PlaybackOutcome.CANCELLED && skipRequested) PlaybackOutcome.COMPLETED else report.outcome
        when (outcome) {
            PlaybackOutcome.COMPLETED -> {
                Thread.sleep(350) // feedback guard before reopening the microphone
                if (stale(gen)) return expectMe
                machine.send(Event.PLAYBACK_DONE)
                return !expectMe
            }
            PlaybackOutcome.FAILED -> {
                autoRecoverAt = if (machine.continuous) System.currentTimeMillis() + 2000 else 0
                machine.send(Event.PLAYBACK_FAILED)
                post { listener?.onError("Translated speech could not be played on ${report.requestedDevice}.") }
            }
            PlaybackOutcome.CANCELLED -> {}
        }
        return expectMe
    }

    private fun <T> withRetry(gen: Int, block: () -> T): T {
        try { return block() } catch (e: BackendException) {
            if (!e.retryable || stale(gen)) throw e
            hint(if (e.code == "rate_limited") "Service busy — retrying in ${e.retryAfterSeconds}s…" else "Connection problem — retrying…")
            Thread.sleep(e.retryAfterSeconds.coerceIn(1, 8) * 1000L)
            if (stale(gen)) throw e
            return block()
        }
    }

    private fun produceSpeech(result: TurnResult, config: SessionConfig, backend: BackendClient, gen: Int): File {
        val language = result.targetLanguage ?: config.myLanguage
        if (config.voice == VoiceMode.SERVER && result.speechProvider != "device") {
            try {
                val audio = withRetry(gen) { backend.speech(result.translatedText, language) }
                val ext = when { audio.mimeType.contains("wav") -> "wav"; audio.mimeType.contains("ogg") -> "ogg"; else -> "mp3" }
                return File(context.cacheDir, "srv-${System.nanoTime()}.$ext").apply { writeBytes(audio.bytes) }
            } catch (e: BackendException) {
                if (stale(gen)) throw e
                hint("Server voice unavailable — using the device voice.")
            }
        }
        return tts.synthesize(result.translatedText, language)
    }

    /** Owner acceptance aid: speak a phrase on the speaker, then on the headset, and report actual routes. */
    fun testRouting() {
        if (machine.isActive()) { hint("End the conversation before testing audio routes."); return }
        Thread({
            for ((phrase, target) in listOf("This is the phone speaker." to OutputTarget.SPEAKER, "This is the headset." to OutputTarget.HEADSET)) {
                try {
                    val file = tts.synthesize(phrase, "en-US")
                    val report = try { player.play(file, target) } finally { file.delete() }
                    post { listener?.onRoute(report, null) }
                } catch (e: Exception) { post { listener?.onError(e.message ?: "Route test failed") } }
            }
        }, "vb-route-test").start()
    }

    fun testConnection(url: String, code: String) {
        Thread({
            try {
                val health = BackendClient(url, code).health()
                hint("Connected · ${health.optString("translationProvider")} translation · ${health.optString("speechProvider")} voice")
            } catch (e: Exception) { post { listener?.onError(e.message ?: "Connection failed") } }
        }, "vb-health").start()
    }

    companion object {
        @Volatile private var instance: ConversationEngine? = null
        fun get(context: Context): ConversationEngine =
            instance ?: synchronized(this) { instance ?: ConversationEngine(context.applicationContext).also { instance = it } }
    }
}
