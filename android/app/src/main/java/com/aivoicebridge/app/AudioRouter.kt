package com.aivoicebridge.app

import android.content.Context
import android.media.AudioAttributes
import android.media.AudioDeviceCallback
import android.media.AudioDeviceInfo
import android.media.AudioFocusRequest
import android.media.AudioManager
import android.os.Build
import android.os.Handler
import android.os.Looper
import voicebridge.audio.Output

/**
 * Android audio device selection. Uses explicit per-player/per-recorder device
 * preferences (setPreferredDevice) and, for a Bluetooth headset microphone, the
 * communication-device API (API 31+) or Bluetooth SCO (older releases).
 * Every routing decision is verified after the fact with getRoutedDevice().
 */
class AudioRouter(context: Context) {
    private val audio = context.getSystemService(Context.AUDIO_SERVICE) as AudioManager
    private var focusRequest: AudioFocusRequest? = null
    private var deviceCallback: AudioDeviceCallback? = null
    private var savedMode = AudioManager.MODE_NORMAL

    fun outputs(): List<AudioDeviceInfo> = audio.getDevices(AudioManager.GET_DEVICES_OUTPUTS).toList()
    fun inputs(): List<AudioDeviceInfo> = audio.getDevices(AudioManager.GET_DEVICES_INPUTS).toList()

    fun speakerOutput(): AudioDeviceInfo? = outputs().firstOrNull { it.type == AudioDeviceInfo.TYPE_BUILTIN_SPEAKER }

    /** Media-capable headset sink, best first: wired/USB, Bluetooth LE audio, Bluetooth A2DP, SCO. */
    fun headsetOutput(): AudioDeviceInfo? {
        val order = buildList {
            add(AudioDeviceInfo.TYPE_WIRED_HEADSET); add(AudioDeviceInfo.TYPE_WIRED_HEADPHONES); add(AudioDeviceInfo.TYPE_USB_HEADSET)
            if (Build.VERSION.SDK_INT >= 31) add(AudioDeviceInfo.TYPE_BLE_HEADSET)
            add(AudioDeviceInfo.TYPE_BLUETOOTH_A2DP); add(AudioDeviceInfo.TYPE_BLUETOOTH_SCO)
        }
        val outs = outputs()
        return order.firstNotNullOfOrNull { type -> outs.firstOrNull { it.type == type } }
    }

    fun phoneMic(): AudioDeviceInfo? = inputs().firstOrNull { it.type == AudioDeviceInfo.TYPE_BUILTIN_MIC }

    fun headsetMic(): AudioDeviceInfo? {
        val types = buildSet {
            add(AudioDeviceInfo.TYPE_BLUETOOTH_SCO); add(AudioDeviceInfo.TYPE_WIRED_HEADSET); add(AudioDeviceInfo.TYPE_USB_HEADSET)
            if (Build.VERSION.SDK_INT >= 31) add(AudioDeviceInfo.TYPE_BLE_HEADSET)
        }
        return inputs().firstOrNull { it.type in types }
    }

    fun headsetAvailable() = headsetOutput() != null

    fun classify(device: AudioDeviceInfo?): Output? = when (device?.type) {
        null -> null
        AudioDeviceInfo.TYPE_BUILTIN_SPEAKER -> Output.SPEAKER
        AudioDeviceInfo.TYPE_BUILTIN_EARPIECE -> null
        else -> if (isHeadsetType(device.type)) Output.HEADSET else null
    }

    private fun isHeadsetType(type: Int): Boolean = type in setOf(
        AudioDeviceInfo.TYPE_WIRED_HEADSET, AudioDeviceInfo.TYPE_WIRED_HEADPHONES, AudioDeviceInfo.TYPE_USB_HEADSET,
        AudioDeviceInfo.TYPE_BLUETOOTH_A2DP, AudioDeviceInfo.TYPE_BLUETOOTH_SCO
    ) || (Build.VERSION.SDK_INT >= 31 && type == AudioDeviceInfo.TYPE_BLE_HEADSET)

    fun describe(device: AudioDeviceInfo?): String = when (device?.type) {
        null -> "unknown"
        AudioDeviceInfo.TYPE_BUILTIN_SPEAKER -> "phone speaker"
        AudioDeviceInfo.TYPE_BUILTIN_EARPIECE -> "earpiece"
        AudioDeviceInfo.TYPE_BUILTIN_MIC -> "phone microphone"
        AudioDeviceInfo.TYPE_BLUETOOTH_A2DP -> "Bluetooth (media) ${device.productName}"
        AudioDeviceInfo.TYPE_BLUETOOTH_SCO -> "Bluetooth (call) ${device.productName}"
        AudioDeviceInfo.TYPE_WIRED_HEADSET, AudioDeviceInfo.TYPE_WIRED_HEADPHONES -> "wired headset"
        AudioDeviceInfo.TYPE_USB_HEADSET -> "USB headset"
        else -> if (Build.VERSION.SDK_INT >= 31 && device.type == AudioDeviceInfo.TYPE_BLE_HEADSET) "Bluetooth LE ${device.productName}" else "device type ${device.type}"
    }

    /**
     * Route the communication path to the headset so its microphone can be captured.
     * Returns the input device to prefer, or null if no headset microphone is usable.
     */
    @Suppress("DEPRECATION")
    fun enableHeadsetMic(timeoutMs: Long = 3000): AudioDeviceInfo? {
        savedMode = audio.mode
        audio.mode = AudioManager.MODE_IN_COMMUNICATION
        if (Build.VERSION.SDK_INT >= 31) {
            val wanted = setOf(AudioDeviceInfo.TYPE_BLUETOOTH_SCO, AudioDeviceInfo.TYPE_BLE_HEADSET, AudioDeviceInfo.TYPE_WIRED_HEADSET, AudioDeviceInfo.TYPE_USB_HEADSET)
            val device = audio.availableCommunicationDevices.firstOrNull { it.type in wanted }
            if (device == null || !audio.setCommunicationDevice(device)) { disableHeadsetMic(); return null }
        } else if (headsetMic()?.type == AudioDeviceInfo.TYPE_BLUETOOTH_SCO || inputs().none { it.type == AudioDeviceInfo.TYPE_WIRED_HEADSET }) {
            audio.startBluetoothSco()
            audio.isBluetoothScoOn = true
            val deadline = System.currentTimeMillis() + timeoutMs
            while (!audio.isBluetoothScoOn && System.currentTimeMillis() < deadline) Thread.sleep(100)
            if (!audio.isBluetoothScoOn) { disableHeadsetMic(); return null }
        }
        val deadline = System.currentTimeMillis() + timeoutMs
        var mic = headsetMic()
        while (mic == null && System.currentTimeMillis() < deadline) { Thread.sleep(100); mic = headsetMic() }
        return mic
    }

    @Suppress("DEPRECATION")
    fun disableHeadsetMic() {
        runCatching {
            if (Build.VERSION.SDK_INT >= 31) audio.clearCommunicationDevice()
            else { audio.isBluetoothScoOn = false; audio.stopBluetoothSco() }
        }
        audio.mode = savedMode
    }

    fun requestFocus(onLoss: () -> Unit, onGain: () -> Unit): Boolean {
        val request = AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT)
            .setAudioAttributes(AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_MEDIA).setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build())
            .setOnAudioFocusChangeListener({ change ->
                when (change) {
                    AudioManager.AUDIOFOCUS_LOSS, AudioManager.AUDIOFOCUS_LOSS_TRANSIENT -> onLoss()
                    AudioManager.AUDIOFOCUS_GAIN -> onGain()
                }
            }, Handler(Looper.getMainLooper()))
            .build()
        focusRequest = request
        return audio.requestAudioFocus(request) == AudioManager.AUDIOFOCUS_REQUEST_GRANTED
    }

    fun abandonFocus() { focusRequest?.let { audio.abandonAudioFocusRequest(it) }; focusRequest = null }

    fun watchDevices(onChange: () -> Unit) {
        val callback = object : AudioDeviceCallback() {
            override fun onAudioDevicesAdded(added: Array<out AudioDeviceInfo>) = onChange()
            override fun onAudioDevicesRemoved(removed: Array<out AudioDeviceInfo>) = onChange()
        }
        deviceCallback = callback
        audio.registerAudioDeviceCallback(callback, Handler(Looper.getMainLooper()))
    }

    fun unwatchDevices() { deviceCallback?.let { audio.unregisterAudioDeviceCallback(it) }; deviceCallback = null }
}
