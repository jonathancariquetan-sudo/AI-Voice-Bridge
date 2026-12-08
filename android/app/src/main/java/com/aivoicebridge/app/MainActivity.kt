package com.aivoicebridge.app

import android.Manifest
import android.app.Activity
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.view.View
import android.view.WindowManager
import android.widget.AdapterView
import android.widget.ArrayAdapter
import android.widget.Button
import android.widget.CheckBox
import android.widget.EditText
import android.widget.ProgressBar
import android.widget.Spinner
import android.widget.Switch
import android.widget.TextView
import android.widget.Toast
import voicebridge.audio.RouteState

class MainActivity : Activity(), EngineListener {
    private lateinit var settings: Settings
    private lateinit var engine: ConversationEngine
    private val main = Handler(Looper.getMainLooper())
    private val turns = ArrayDeque<TurnRecord>()
    private val levelTicker = object : Runnable {
        override fun run() {
            findViewById<ProgressBar>(R.id.level).progress = (engine.inputLevel * 400).toInt().coerceIn(0, 100)
            main.postDelayed(this, 80)
        }
    }

    private val outputLabels by lazy { listOf(getString(R.string.out_headset) to OutputTarget.HEADSET, getString(R.string.out_speaker) to OutputTarget.SPEAKER) }
    private val micLabels by lazy { listOf(getString(R.string.mic_phone) to MicMode.PHONE_MIC, getString(R.string.mic_alternate) to MicMode.ALTERNATE) }
    private val voiceLabels by lazy { listOf(getString(R.string.voice_device) to VoiceMode.DEVICE, getString(R.string.voice_server) to VoiceMode.SERVER) }
    private val pauseLabels = listOf("0.8 s" to 800, "1.2 s" to 1200, "2 s" to 2000)

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_main)
        settings = Settings(this)
        engine = ConversationEngine.get(this)

        bindSpinner(R.id.myLanguage, Languages.ALL.map { it.label to it.code }, settings.myLanguage) { settings.myLanguage = it }
        bindSpinner(R.id.otherLanguage, Languages.ALL.map { it.label to it.code }, settings.otherLanguage) { settings.otherLanguage = it }
        bindSpinner(R.id.meOutput, outputLabels, settings.meOutput) { settings.meOutput = it }
        bindSpinner(R.id.otherOutput, outputLabels, settings.otherOutput) { settings.otherOutput = it }
        bindSpinner(R.id.micMode, micLabels, settings.micMode) { settings.micMode = it }
        bindSpinner(R.id.voice, voiceLabels, settings.voice) { settings.voice = it }
        bindSpinner(R.id.pause, pauseLabels, settings.pauseMs) { settings.pauseMs = it }

        val handsFree = findViewById<Switch>(R.id.handsFree)
        handsFree.isChecked = settings.handsFree
        handsFree.setOnCheckedChangeListener { _, checked -> settings.handsFree = checked; engine.machine.continuous = checked; render(engine.machine.state) }
        findViewById<EditText>(R.id.backendUrl).setText(settings.backendUrl)
        val remember = findViewById<CheckBox>(R.id.rememberCode)
        remember.isChecked = settings.rememberCode
        if (settings.rememberCode) findViewById<EditText>(R.id.accessCode).setText(settings.accessCode)
        remember.setOnCheckedChangeListener { _, checked -> settings.rememberCode = checked; if (checked) settings.accessCode = accessCode() }

        findViewById<Button>(R.id.start).setOnClickListener { if (engine.machine.isActive() || engine.machine.state == State.ERROR) endConversation() else startConversation() }
        findViewById<Button>(R.id.finish).setOnClickListener { engine.finishTurn() }
        findViewById<Button>(R.id.skip).setOnClickListener { engine.skipSpeaking() }
        findViewById<Button>(R.id.resume).setOnClickListener { engine.resume() }
        findViewById<Button>(R.id.clear).setOnClickListener { turns.clear(); renderHistory() }
        findViewById<Button>(R.id.testRoute).setOnClickListener { engine.testRouting() }
        findViewById<Button>(R.id.testConnection).setOnClickListener { saveConnection(); engine.testConnection(settings.backendUrl, accessCode()) }
        render(engine.machine.state)
    }

    override fun onStart() {
        super.onStart()
        engine.setListener(this)
        render(engine.machine.state)
        renderDevices()
        main.post(levelTicker)
    }

    override fun onStop() {
        main.removeCallbacks(levelTicker)
        engine.setListener(null)
        super.onStop()
    }

    private fun accessCode() = findViewById<EditText>(R.id.accessCode).text.toString().trim()

    private fun saveConnection() {
        settings.backendUrl = findViewById<EditText>(R.id.backendUrl).text.toString()
        settings.accessCode = accessCode()
    }

    private fun startConversation() {
        saveConnection()
        if (accessCode().isEmpty()) { onError(getString(R.string.need_code)); findViewById<EditText>(R.id.accessCode).requestFocus(); return }
        val needed = buildList {
            add(Manifest.permission.RECORD_AUDIO)
            if (Build.VERSION.SDK_INT >= 31) add(Manifest.permission.BLUETOOTH_CONNECT)
            if (Build.VERSION.SDK_INT >= 33) add(Manifest.permission.POST_NOTIFICATIONS)
        }.filter { checkSelfPermission(it) != PackageManager.PERMISSION_GRANTED }
        if (needed.isNotEmpty()) { requestPermissions(needed.toTypedArray(), REQUEST_PERMISSIONS); return }
        ConversationService.start(this)
        engine.start(SessionConfig(settings.backendUrl, accessCode(), settings.myLanguage, settings.otherLanguage, settings.handsFree,
            settings.micMode, settings.voice, settings.meOutput, settings.otherOutput, settings.pauseMs))
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
    }

    private fun endConversation() {
        engine.stop()
        ConversationService.stop(this)
        window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        onHint(getString(R.string.ended))
    }

    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<out String>, grantResults: IntArray) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        if (requestCode != REQUEST_PERMISSIONS) return
        if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) startConversation()
        else onError(getString(R.string.mic_denied))
    }

    // ---- EngineListener (main thread) ----
    override fun onState(state: State) = render(state)
    override fun onHint(message: String) { findViewById<TextView>(R.id.hint).text = message }
    override fun onError(message: String) { findViewById<TextView>(R.id.hint).text = message; Toast.makeText(this, message, Toast.LENGTH_SHORT).show() }
    override fun onTurn(turn: TurnRecord) {
        findViewById<TextView>(R.id.original).text = "${Languages.label(turn.source)}: ${turn.original}"
        findViewById<TextView>(R.id.translated).text = "${Languages.label(turn.target)}: ${turn.translated}"
        turns.addLast(turn)
        while (turns.size > 50) turns.removeFirst()
        renderHistory()
    }
    override fun onRoute(report: PlaybackReport, decision: RouteDecision?) {
        val mark = when {
            report.exactDeviceVerified -> "✓ verified"
            report.routeState == RouteState.READY -> "✓ category matches"
            report.routeState == RouteState.MISMATCH -> "✗ MISMATCH"
            report.routeState == RouteState.UNAVAILABLE -> "✗ requested device not connected"
            else -> "? not verifiable"
        }
        val who = when (decision?.listener) { Listener.ME -> "for you, "; Listener.OTHER_PERSON -> "for the other person, "; null -> "test, " }
        findViewById<TextView>(R.id.route).text = "Output $who requested ${report.requestedDevice}, routed to ${report.routedDevice} $mark (${report.outcome.name.lowercase()})"
        renderDevices()
    }
    override fun onSessionEnded() { window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON); ConversationService.stop(this); render(engine.machine.state) }

    private fun render(state: State) {
        val status = findViewById<TextView>(R.id.status)
        status.text = getString(when (state) {
            State.IDLE -> R.string.state_idle; State.LISTENING -> R.string.state_listening; State.PROCESSING -> R.string.state_processing
            State.TRANSLATING -> R.string.state_translating; State.SPEAKING -> R.string.state_speaking; State.ERROR -> R.string.state_error
            State.CANCELLED -> R.string.state_cancelled; State.RECOVERY -> R.string.state_recovery
        })
        val active = engine.machine.isActive()
        findViewById<Button>(R.id.start).text = getString(if (active || state == State.ERROR) R.string.stop else if (settings.handsFree) R.string.start else R.string.start_turn)
        findViewById<Button>(R.id.finish).isEnabled = state == State.LISTENING
        findViewById<Button>(R.id.skip).isEnabled = state == State.SPEAKING
        findViewById<Button>(R.id.resume).visibility = if (state == State.ERROR) View.VISIBLE else View.GONE
        findViewById<Button>(R.id.testRoute).isEnabled = !active
    }

    private fun renderHistory() {
        findViewById<TextView>(R.id.history).text = turns.reversed().joinToString("\n\n") {
            "${Languages.label(it.source)} → ${Languages.label(it.target)} (${it.latencyMs} ms)\n${it.original}\n${it.translated}"
        }
    }

    private fun renderDevices() {
        val r = engine.router
        findViewById<TextView>(R.id.devices).text = "Headset: ${r.headsetOutput()?.let { r.describe(it) } ?: "not connected"} · Speaker: ${if (r.speakerOutput() != null) "available" else "missing"}"
    }

    private fun <T> bindSpinner(id: Int, items: List<Pair<String, T>>, selected: T, onSelect: (T) -> Unit) {
        val spinner = findViewById<Spinner>(id)
        spinner.adapter = ArrayAdapter(this, android.R.layout.simple_spinner_dropdown_item, items.map { it.first })
        spinner.setSelection(items.indexOfFirst { it.second == selected }.coerceAtLeast(0))
        spinner.onItemSelectedListener = object : AdapterView.OnItemSelectedListener {
            override fun onItemSelected(parent: AdapterView<*>?, view: View?, position: Int, id: Long) = onSelect(items[position].second)
            override fun onNothingSelected(parent: AdapterView<*>?) {}
        }
    }

    companion object { private const val REQUEST_PERMISSIONS = 7 }
}
