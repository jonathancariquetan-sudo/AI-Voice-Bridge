package com.aivoicebridge.app

import android.util.Base64
import org.json.JSONArray
import org.json.JSONObject
import java.io.IOException
import java.net.HttpURLConnection
import java.net.SocketTimeoutException
import java.net.URL

data class TurnResult(
    val originalText: String, val translatedText: String,
    val sourceLanguage: String?, val targetLanguage: String?,
    val translationProvider: String?, val speechProvider: String?
)
data class SpeechAudio(val bytes: ByteArray, val mimeType: String)
data class ContextTurn(val original: String, val translated: String, val sourceLanguage: String?)

class BackendException(
    message: String, val code: String, val status: Int = 0,
    val retryable: Boolean = false, val retryAfterSeconds: Int = 2
) : IOException(message) {
    /** Setup problems that the owner must fix; hands-free mode must not loop on them. */
    val fatal: Boolean get() = code in FATAL_CODES || status == 404
    companion object { val FATAL_CODES = setOf("access", "config", "provider_auth", "provider_config", "origin", "method") }
}

/**
 * Talks to the existing Netlify functions (same API as the PWA). Sends the
 * site's own origin so the server's same-site guard accepts the request; the
 * private access code remains the credential.
 */
class BackendClient(baseUrl: String, private val accessCode: String,
                    private val timeoutMs: Int = 25000) {
    private val base = baseUrl.trimEnd('/')
    private val origin: String = URL(base).let { u -> u.protocol + "://" + u.host + (if (u.port != -1) ":" + u.port else "") }
    @Volatile private var active: HttpURLConnection? = null

    init { require(base.startsWith("https://") || isLocalDev(base)) { "Backend URL must use https://" } }

    fun cancel() { runCatching { active?.disconnect() } }

    fun health(): JSONObject = post("health", JSONObject())

    fun translate(wav: ByteArray, languagePair: Pair<String, String>, context: List<ContextTurn>): TurnResult {
        val body = buildTranslateBody(Base64.encodeToString(wav, Base64.NO_WRAP), languagePair, context)
        return parseTurn(post("translate-turn", body))
    }

    fun speech(text: String, language: String): SpeechAudio {
        val json = post("synthesize-speech", JSONObject().put("text", text).put("language", language))
        val b64 = json.optString("audioBase64")
        if (b64.isEmpty()) throw BackendException("Server voice returned no audio.", "empty_audio", retryable = true)
        return SpeechAudio(Base64.decode(b64, Base64.DEFAULT), json.optString("audioMimeType", "audio/mpeg"))
    }

    private fun post(function: String, body: JSONObject): JSONObject {
        val connection = (URL("$base/.netlify/functions/$function").openConnection() as HttpURLConnection).apply {
            requestMethod = "POST"
            connectTimeout = 10000
            readTimeout = timeoutMs
            doOutput = true
            setRequestProperty("Content-Type", "application/json")
            setRequestProperty("Origin", origin)
            setRequestProperty("x-app-access-code", accessCode)
        }
        active = connection
        try {
            connection.outputStream.use { it.write(body.toString().toByteArray(Charsets.UTF_8)) }
            val status = connection.responseCode
            val text = (if (status in 200..299) connection.inputStream else connection.errorStream)
                ?.bufferedReader(Charsets.UTF_8)?.use { it.readText() } ?: ""
            val retryAfter = connection.getHeaderField("Retry-After")?.toIntOrNull()
            return parseResponse(status, text, retryAfter)
        } catch (e: BackendException) {
            throw e
        } catch (e: SocketTimeoutException) {
            throw BackendException("The server took too long to respond.", "timeout", retryable = true, retryAfterSeconds = 1)
        } catch (e: IOException) {
            throw BackendException("Could not reach the translation server.", "network", retryable = true, retryAfterSeconds = 2)
        } finally {
            if (active === connection) active = null
            connection.disconnect()
        }
    }

    companion object {
        fun isLocalDev(url: String) = url.startsWith("http://10.0.2.2") || url.startsWith("http://localhost") || url.startsWith("http://127.0.0.1")

        fun buildTranslateBody(audioBase64: String, pair: Pair<String, String>, context: List<ContextTurn>): JSONObject =
            JSONObject()
                .put("audioBase64", audioBase64)
                .put("mimeType", "audio/wav")
                .put("sourceLanguage", "auto")
                .put("languagePair", JSONArray(listOf(pair.first, pair.second)))
                .put("deferSpeech", true)
                .put("context", JSONArray(context.takeLast(4).map {
                    JSONObject().put("original", it.original).put("translated", it.translated).put("sourceLanguage", it.sourceLanguage ?: JSONObject.NULL)
                }))

        fun parseResponse(status: Int, text: String, retryAfterHeader: Int?): JSONObject {
            val json = runCatching { JSONObject(text) }.getOrNull()
            if (status in 200..299) return json ?: throw BackendException("The server returned an unreadable response.", "invalid_response", status, retryable = true)
            val code = json?.optString("code")?.takeIf { it.isNotEmpty() } ?: "http_$status"
            val message = when {
                status == 404 -> "The AI backend is not deployed at this address."
                json?.optString("error").isNullOrEmpty() -> "Request failed (HTTP $status)."
                else -> json!!.optString("error")
            }
            val retryable = json?.optBoolean("retryable", false) == true || status in setOf(429, 503, 504)
            val retryAfter = retryAfterHeader ?: json?.optInt("retryAfter", 2) ?: 2
            throw BackendException(message, code, status, retryable, retryAfter.coerceIn(1, 30))
        }

        fun parseTurn(json: JSONObject): TurnResult {
            fun str(k: String) = if (json.isNull(k)) null else json.optString(k).takeIf { it.isNotEmpty() }
            val translated = json.optString("translatedText").trim()
            if (translated.isEmpty()) throw BackendException("The translation was empty.", "invalid_response", retryable = true)
            return TurnResult(json.optString("originalText").trim(), translated, str("sourceLanguage"), str("targetLanguage"),
                str("translationProvider"), str("speechProvider"))
        }
    }
}
