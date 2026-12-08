package com.aivoicebridge.app

import android.content.Context

/**
 * App settings in private SharedPreferences. The access code is stored only if
 * the user opts in; the app has android:allowBackup="false" so it is never
 * included in cloud backups. AI provider keys never reach the device.
 */
class Settings(context: Context) {
    private val prefs = context.getSharedPreferences("voice_bridge", Context.MODE_PRIVATE)

    var backendUrl: String
        get() = prefs.getString("backendUrl", BuildConfig.DEFAULT_BACKEND_URL) ?: BuildConfig.DEFAULT_BACKEND_URL
        set(v) = prefs.edit().putString("backendUrl", v.trim()).apply()
    var rememberCode: Boolean
        get() = prefs.getBoolean("rememberCode", false)
        set(v) { prefs.edit().putBoolean("rememberCode", v).apply(); if (!v) prefs.edit().remove("accessCode").apply() }
    var accessCode: String
        get() = prefs.getString("accessCode", "") ?: ""
        set(v) { if (rememberCode) prefs.edit().putString("accessCode", v).apply() }
    var myLanguage: String
        get() = prefs.getString("myLanguage", "en-US") ?: "en-US"
        set(v) = prefs.edit().putString("myLanguage", v).apply()
    var otherLanguage: String
        get() = prefs.getString("otherLanguage", "ar-SA") ?: "ar-SA"
        set(v) = prefs.edit().putString("otherLanguage", v).apply()
    var handsFree: Boolean
        get() = prefs.getBoolean("handsFree", true)
        set(v) = prefs.edit().putBoolean("handsFree", v).apply()
    var micMode: MicMode
        get() = runCatching { MicMode.valueOf(prefs.getString("micMode", "PHONE_MIC")!!) }.getOrDefault(MicMode.PHONE_MIC)
        set(v) = prefs.edit().putString("micMode", v.name).apply()
    var voice: VoiceMode
        get() = runCatching { VoiceMode.valueOf(prefs.getString("voice", "DEVICE")!!) }.getOrDefault(VoiceMode.DEVICE)
        set(v) = prefs.edit().putString("voice", v.name).apply()
    var meOutput: OutputTarget
        get() = runCatching { OutputTarget.valueOf(prefs.getString("meOutput", "HEADSET")!!) }.getOrDefault(OutputTarget.HEADSET)
        set(v) = prefs.edit().putString("meOutput", v.name).apply()
    var otherOutput: OutputTarget
        get() = runCatching { OutputTarget.valueOf(prefs.getString("otherOutput", "SPEAKER")!!) }.getOrDefault(OutputTarget.SPEAKER)
        set(v) = prefs.edit().putString("otherOutput", v.name).apply()
    var pauseMs: Int
        get() = prefs.getInt("pauseMs", 1200)
        set(v) = prefs.edit().putInt("pauseMs", v).apply()
}
