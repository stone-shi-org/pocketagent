package com.shifamily.pocketagent.meeting

import android.content.Context
import android.media.MediaCodec
import android.media.MediaExtractor
import android.media.MediaFormat
import com.shifamily.pocketagent.core.DecodedPcmAudio
import com.shifamily.pocketagent.core.MeetingAudioChunk
import com.shifamily.pocketagent.core.MeetingAudioTranscoder
import com.shifamily.pocketagent.core.MeetingEmptySegmentClassifier
import com.shifamily.pocketagent.core.MeetingRecorderError
import com.shifamily.pocketagent.core.MeetingRecorderLimits
import com.shifamily.pocketagent.core.MeetingRecorderStore
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.FileOutputStream
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.UUID
import kotlin.math.max
import kotlin.math.min

/**
 * Decodes staged `.aac` (ADTS) or `.m4a` (MP4/AAC) audio chunks strictly into raw
 * 16 kHz mono signed 16-bit little-endian PCM bytes expected by `POST /api/voice/transcribe` (`PA-389`).
 *
 * - Decrypts AEAD-encrypted chunks into a transient app-private temp file inside
 *   `cacheDir/meeting-transcode-tmp/` that is unconditionally deleted in `finally`.
 * - Preserves already-decoded PCM frames if a crash-truncated ADTS stream fails near EOF.
 * - Classifies file-open/permission/keystore errors as retryable [MeetingRecorderError.FileAccessUnavailable],
 *   header-only zero-frame containers (`<= 32 KiB`) as [MeetingRecorderError.EmptyAudioSegment],
 *   and damaged/undecodable audio streams as [MeetingRecorderError.CorruptAudioSegment].
 */
class MediaCodecMeetingAudioTranscoder(
    context: Context,
    private val storeProvider: () -> MeetingRecorderStore,
) : MeetingAudioTranscoder {

    private val tempDir = File(context.applicationContext.cacheDir, TRANSCODE_TMP_DIR)

    fun cleanupStaleTempFiles() {
        try {
            tempDir.deleteRecursively()
        } catch (_: Exception) {
        }
    }

    override suspend fun decodeToPCM16Mono16kHz(
        file: File,
        sessionId: String,
        chunk: MeetingAudioChunk,
    ): DecodedPcmAudio = withContext(Dispatchers.IO) {
        val rawBytes = storeProvider().readDecryptedChunkBytes(sessionId, chunk)
        val fileSizeBytes = rawBytes.size.toLong()
        if (rawBytes.isEmpty()) {
            throw MeetingRecorderError.EmptyAudioSegment
        }

        // Write decrypted audio to a short-lived temp file for MediaExtractor; always delete in finally.
        if (!tempDir.exists()) tempDir.mkdirs()
        val ext = file.extension.ifBlank { MeetingRecorderLimits.FILE_EXTENSION }
        val tmpFile = File(tempDir, "dec-${UUID.randomUUID()}.$ext")
        try {
            FileOutputStream(tmpFile).use { fos ->
                fos.write(rawBytes)
                fos.flush()
            }
            decodeFileWithMediaCodec(tmpFile, fileSizeBytes)
        } finally {
            try {
                tmpFile.delete()
            } catch (_: Exception) {
            }
        }
    }

    private fun decodeFileWithMediaCodec(sourceFile: File, originalSizeBytes: Long): DecodedPcmAudio {
        val extractor = MediaExtractor()
        var codec: MediaCodec? = null
        try {
            try {
                extractor.setDataSource(sourceFile.absolutePath)
            } catch (err: Exception) {
                if (MeetingRecorderError.isRetryableFileAccessError(err)) {
                    throw MeetingRecorderError.FileAccessUnavailable(err.message.orEmpty())
                }
                if (MeetingEmptySegmentClassifier.isHeaderOnly(originalSizeBytes)) {
                    throw MeetingRecorderError.EmptyAudioSegment
                }
                throw MeetingRecorderError.CorruptAudioSegment("Could not parse audio container: ${err.message}")
            }

            var audioTrackIndex = -1
            var inputFormat: MediaFormat? = null
            var mime: String? = null
            for (i in 0 until extractor.trackCount) {
                val fmt = extractor.getTrackFormat(i)
                val trackMime = fmt.getString(MediaFormat.KEY_MIME)
                if (trackMime != null && trackMime.startsWith("audio/")) {
                    audioTrackIndex = i
                    inputFormat = fmt
                    mime = trackMime
                    break
                }
            }
            if (audioTrackIndex < 0 || inputFormat == null || mime == null) {
                if (MeetingEmptySegmentClassifier.isHeaderOnly(originalSizeBytes)) {
                    throw MeetingRecorderError.EmptyAudioSegment
                }
                throw MeetingRecorderError.CorruptAudioSegment("No audio track found in segment.")
            }

            extractor.selectTrack(audioTrackIndex)
            var sampleRate = inputFormat.getIntegerSafe(MediaFormat.KEY_SAMPLE_RATE, MeetingRecorderLimits.SAMPLE_RATE)
            var channelCount = inputFormat.getIntegerSafe(MediaFormat.KEY_CHANNEL_COUNT, 1).coerceAtLeast(1)

            codec = try {
                MediaCodec.createDecoderByType(mime).also {
                    it.configure(inputFormat, null, null, 0)
                    it.start()
                }
            } catch (err: Exception) {
                throw MeetingRecorderError.CorruptAudioSegment("Could not initialize audio decoder: ${err.message}")
            }

            val rawMonoPcm = ByteArrayOutputStream()
            val bufferInfo = MediaCodec.BufferInfo()
            var inputDone = false
            var outputDone = false
            var decodeError: Throwable? = null

            while (!outputDone) {
                if (!inputDone) {
                    val inputIndex = codec.dequeueInputBuffer(TIMEOUT_US)
                    if (inputIndex >= 0) {
                        val inputBuffer = codec.getInputBuffer(inputIndex)
                        if (inputBuffer != null) {
                            val sampleSize = try {
                                extractor.readSampleData(inputBuffer, 0)
                            } catch (err: Exception) {
                                decodeError = err
                                -1
                            }
                            if (sampleSize < 0) {
                                codec.queueInputBuffer(
                                    inputIndex,
                                    0,
                                    0,
                                    0L,
                                    MediaCodec.BUFFER_FLAG_END_OF_STREAM,
                                )
                                inputDone = true
                            } else {
                                val presentationTimeUs = max(0L, extractor.sampleTime)
                                codec.queueInputBuffer(inputIndex, 0, sampleSize, presentationTimeUs, 0)
                                extractor.advance()
                            }
                        }
                    }
                }

                val outputIndex = try {
                    codec.dequeueOutputBuffer(bufferInfo, TIMEOUT_US)
                } catch (err: Exception) {
                    decodeError = err
                    break
                }

                when {
                    outputIndex == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED -> {
                        val outFmt = codec.outputFormat
                        sampleRate = outFmt.getIntegerSafe(MediaFormat.KEY_SAMPLE_RATE, sampleRate)
                        channelCount = outFmt.getIntegerSafe(MediaFormat.KEY_CHANNEL_COUNT, channelCount).coerceAtLeast(1)
                    }

                    outputIndex >= 0 -> {
                        val outBuffer = codec.getOutputBuffer(outputIndex)
                        if (outBuffer != null && bufferInfo.size > 0) {
                            appendDownmixedMonoPcm16(
                                buffer = outBuffer,
                                offset = bufferInfo.offset,
                                size = bufferInfo.size,
                                channelCount = channelCount,
                                out = rawMonoPcm,
                            )
                        }
                        codec.releaseOutputBuffer(outputIndex, false)
                        if ((bufferInfo.flags and MediaCodec.BUFFER_FLAG_END_OF_STREAM) != 0) {
                            outputDone = true
                        }
                    }

                    outputIndex == MediaCodec.INFO_TRY_AGAIN_LATER && inputDone -> {
                        // Drain boundedly if decoder stalls on truncated tail
                        if (decodeError != null) break
                    }
                }
            }

            val monoBytes = rawMonoPcm.toByteArray()
            if (monoBytes.isEmpty()) {
                if (MeetingEmptySegmentClassifier.isHeaderOnly(originalSizeBytes)) {
                    throw MeetingRecorderError.EmptyAudioSegment
                }
                throw MeetingRecorderError.CorruptAudioSegment(
                    decodeError?.message ?: "Audio segment produced zero decodable PCM frames.",
                )
            }

            val pcm16k = resampleMonoPcm16(
                pcmLeBytes = monoBytes,
                fromRateHz = sampleRate,
                toRateHz = MeetingRecorderLimits.TRANSCRIBE_SAMPLE_RATE_HZ,
            )
            val durationMs = max(1, (pcm16k.size * 1000) / MeetingRecorderLimits.TRANSCRIBE_BYTES_PER_SECOND)
            return DecodedPcmAudio(pcmData = pcm16k, durationMs = durationMs)
        } finally {
            try {
                codec?.stop()
            } catch (_: Exception) {
            }
            try {
                codec?.release()
            } catch (_: Exception) {
            }
            try {
                extractor.release()
            } catch (_: Exception) {
            }
        }
    }

    private fun appendDownmixedMonoPcm16(
        buffer: ByteBuffer,
        offset: Int,
        size: Int,
        channelCount: Int,
        out: ByteArrayOutputStream,
    ) {
        val dup = buffer.duplicate().order(ByteOrder.LITTLE_ENDIAN)
        dup.position(offset)
        dup.limit(min(dup.capacity(), offset + size))

        if (channelCount == 1) {
            val chunk = ByteArray(dup.remaining())
            dup.get(chunk)
            out.write(chunk)
            return
        }

        val frameBytes = channelCount * 2
        val frameCount = dup.remaining() / frameBytes
        if (frameCount <= 0) return
        val monoBuf = ByteArray(frameCount * 2)
        var outPos = 0
        for (f in 0 until frameCount) {
            var sum = 0
            for (ch in 0 until channelCount) {
                sum += dup.short.toInt()
            }
            val avg = (sum / channelCount).coerceIn(Short.MIN_VALUE.toInt(), Short.MAX_VALUE.toInt())
            monoBuf[outPos++] = (avg and 0xFF).toByte()
            monoBuf[outPos++] = ((avg ushr 8) and 0xFF).toByte()
        }
        out.write(monoBuf, 0, outPos)
    }

    private fun resampleMonoPcm16(
        pcmLeBytes: ByteArray,
        fromRateHz: Int,
        toRateHz: Int,
    ): ByteArray {
        val safeFrom = max(1, fromRateHz)
        val safeTo = max(1, toRateHz)
        val inSamples = pcmLeBytes.size / 2
        if (inSamples <= 0) return ByteArray(0)
        if (safeFrom == safeTo) {
            return if (pcmLeBytes.size % 2 == 0) pcmLeBytes else pcmLeBytes.copyOf(inSamples * 2)
        }

        val outSamples = max(1, ((inSamples.toLong() * safeTo.toLong()) / safeFrom.toLong()).toInt())
        val out = ByteArray(outSamples * 2)
        val ratio = safeFrom.toDouble() / safeTo.toDouble()
        for (i in 0 until outSamples) {
            val srcPos = i * ratio
            val idx0 = srcPos.toInt().coerceIn(0, inSamples - 1)
            val idx1 = min(inSamples - 1, idx0 + 1)
            val frac = srcPos - idx0
            val s0 = readLeShort(pcmLeBytes, idx0 * 2)
            val s1 = readLeShort(pcmLeBytes, idx1 * 2)
            val interp = (s0 + (s1 - s0) * frac).toInt().coerceIn(Short.MIN_VALUE.toInt(), Short.MAX_VALUE.toInt())
            out[i * 2] = (interp and 0xFF).toByte()
            out[i * 2 + 1] = ((interp ushr 8) and 0xFF).toByte()
        }
        return out
    }

    private fun readLeShort(bytes: ByteArray, offset: Int): Int {
        val lo = bytes[offset].toInt() and 0xFF
        val hi = bytes[offset + 1].toInt()
        return (hi shl 8) or lo
    }

    private fun MediaFormat.getIntegerSafe(key: String, fallback: Int): Int =
        if (containsKey(key)) {
            try {
                getInteger(key)
            } catch (_: Exception) {
                fallback
            }
        } else {
            fallback
        }

    companion object {
        private const val TRANSCODE_TMP_DIR = "meeting-transcode-tmp"
        private const val TIMEOUT_US: Long = 10_000L
    }
}
