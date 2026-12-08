package com.aivoicebridge.app

import java.util.Locale

data class Language(val code: String, val label: String, val ttsLocales: List<Locale>)

object Languages {
    val ALL = listOf(
        Language("en-US", "English", listOf(Locale("en", "US"), Locale("en"))),
        Language("ar-SA", "Arabic", listOf(Locale("ar", "SA"), Locale("ar"))),
        Language("fil-PH", "Filipino", listOf(Locale("fil", "PH"), Locale("fil"), Locale("tl", "PH"), Locale("tl"))),
        Language("hi-IN", "Hindi", listOf(Locale("hi", "IN"), Locale("hi"))),
        Language("ur-PK", "Urdu", listOf(Locale("ur", "PK"), Locale("ur"))),
        Language("zh-CN", "Chinese", listOf(Locale.SIMPLIFIED_CHINESE, Locale("zh"))),
        Language("fr-FR", "French", listOf(Locale.FRANCE, Locale("fr")))
    )
    fun byCode(code: String?): Language? = ALL.firstOrNull { it.code == code }
    fun label(code: String?): String = byCode(code)?.label ?: (code ?: "?")
}

/** Who should hear a translated turn, decided from the detected spoken language. */
enum class Listener { ME, OTHER_PERSON }
enum class OutputTarget { HEADSET, SPEAKER }

data class RouteDecision(val target: OutputTarget, val listener: Listener, val fallback: Boolean)

object RoutePlanner {
    /**
     * If the other person spoke, the translation is for me (default: headset).
     * If I spoke, it is for the other person (default: phone speaker).
     * When the preferred device is not connected, fall back to what exists.
     */
    fun decide(detectedSource: String?, myLanguage: String, meOutput: OutputTarget, otherOutput: OutputTarget,
               headsetAvailable: Boolean): RouteDecision {
        val listener = if (detectedSource == myLanguage) Listener.OTHER_PERSON else Listener.ME
        val wanted = if (listener == Listener.ME) meOutput else otherOutput
        return if (wanted == OutputTarget.HEADSET && !headsetAvailable) RouteDecision(OutputTarget.SPEAKER, listener, true)
        else RouteDecision(wanted, listener, false)
    }
}
