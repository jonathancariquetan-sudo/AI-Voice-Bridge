package com.aivoicebridge.app

import java.nio.ByteBuffer
import java.nio.ByteOrder

/** 16-bit little-endian mono PCM → RIFF/WAV (accepted by the translate-turn endpoint as audio/wav). */
object WavEncoder {
    fun encode(pcm: ShortArray, length: Int = pcm.size, sampleRate: Int = 16000): ByteArray {
        val dataBytes = length * 2
        val buffer = ByteBuffer.allocate(44 + dataBytes).order(ByteOrder.LITTLE_ENDIAN)
        buffer.put("RIFF".toByteArray(Charsets.US_ASCII)).putInt(36 + dataBytes)
        buffer.put("WAVE".toByteArray(Charsets.US_ASCII))
        buffer.put("fmt ".toByteArray(Charsets.US_ASCII)).putInt(16).putShort(1).putShort(1)
        buffer.putInt(sampleRate).putInt(sampleRate * 2).putShort(2).putShort(16)
        buffer.put("data".toByteArray(Charsets.US_ASCII)).putInt(dataBytes)
        for (i in 0 until length) buffer.putShort(pcm[i])
        return buffer.array()
    }
}
