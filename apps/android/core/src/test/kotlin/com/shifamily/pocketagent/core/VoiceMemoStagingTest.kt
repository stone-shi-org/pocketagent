package com.shifamily.pocketagent.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File
import java.nio.file.Files

class VoiceMemoStagingTest {

    @get:Rule
    val tempFolder = TemporaryFolder()

    private fun makeStore(maxBytes: Int = 1024): Pair<File, VoiceMemoStagingStore> {
        val stagingDir = File(tempFolder.root, "voice-memo-staging-${System.nanoTime()}")
        return stagingDir to VoiceMemoStagingStore(stagingDirectory = stagingDir, maxBytes = maxBytes)
    }

    @Test
    fun stagingLifecycleUploadCleanupAndDiscardAllActive() {
        val (stagingDir, store) = makeStore(maxBytes = 2048)

        val target = store.prepareRecordingTarget(nowEpochMs = 1_750_000_000_000L)
        assertEquals(stagingDir.canonicalFile, target.file.parentFile?.canonicalFile)
        assertTrue(target.fileName.startsWith("voice-memo-"))
        assertTrue(target.fileName.endsWith(".m4a"))
        assertEquals(1, store.activeStagedFileCount)

        val fakeM4a = byteArrayOf(0x00, 0x00, 0x00, 0x20, 0x66, 0x74, 0x79, 0x70, 0x4D, 0x34, 0x41, 0x20)
        target.file.writeBytes(fakeM4a)

        val memo = store.finalizeRecording(
            id = target.id,
            file = target.file,
            fileName = target.fileName,
            durationSeconds = 12.4,
            nowEpochMs = 1_750_000_012_400L,
        )
        assertEquals(fakeM4a.size, memo.byteCount)
        assertEquals("audio/mp4", memo.mimeType)
        assertEquals(12.4, memo.durationSeconds, 0.01)

        val payload = store.readAttachmentPayload(memo)
        assertTrue(fakeM4a.contentEquals(payload.bytes))
        assertEquals("audio/mp4", payload.mimeType)
        assertEquals(memo.sanitizedFileName, payload.fileName)

        // Immediate cleanup on confirmed upload / queue handoff
        store.cleanup(memo)
        assertFalse(memo.file.exists())
        assertEquals(0, store.activeStagedFileCount)

        // Cancel / App Lock discardAllActive deletes every active file immediately
        val targetA = store.prepareRecordingTarget()
        val targetB = store.prepareRecordingTarget()
        targetA.file.writeBytes(fakeM4a)
        targetB.file.writeBytes(fakeM4a)
        assertEquals(2, store.activeStagedFileCount)

        store.discardAllActive()
        assertEquals(0, store.activeStagedFileCount)
        assertFalse(targetA.file.exists())
        assertFalse(targetB.file.exists())
    }

    @Test
    fun rejectsAndDeletesEmptyOrOversizedFilesAndEnforcesPathContainment() {
        val (stagingDir, store) = makeStore(maxBytes = 1024)

        // 1. Empty recording -> deleted immediately & throws EmptyRecording
        val emptyTarget = store.prepareRecordingTarget()
        emptyTarget.file.writeBytes(ByteArray(0))
        var caughtEmpty = false
        try {
            store.finalizeRecording(emptyTarget.id, emptyTarget.file, emptyTarget.fileName, 1.0)
        } catch (_: VoiceMemoStagingError.EmptyRecording) {
            caughtEmpty = true
        }
        assertTrue(caughtEmpty)
        assertFalse(emptyTarget.file.exists())
        assertEquals(0, store.activeStagedFileCount)

        // 2. Oversized recording -> deleted immediately & throws ExceedsSizeLimit
        val bigTarget = store.prepareRecordingTarget()
        bigTarget.file.writeBytes(ByteArray(2048) { 0x55 })
        var caughtBig: VoiceMemoStagingError.ExceedsSizeLimit? = null
        try {
            store.finalizeRecording(bigTarget.id, bigTarget.file, bigTarget.fileName, 5.0)
        } catch (err: VoiceMemoStagingError.ExceedsSizeLimit) {
            caughtBig = err
        }
        assertEquals(1024, caughtBig?.maxBytes)
        assertFalse(bigTarget.file.exists())

        // 3. Outside path and traversal path cannot be finalized, read, or deleted
        val outsideFile = File(tempFolder.root, "important-outside.txt").apply { writeText("keep") }
        var caughtOutside = false
        try {
            store.finalizeRecording("id-outside", outsideFile, "important.txt", 2.0)
        } catch (_: VoiceMemoStagingError.UnsafePath) {
            caughtOutside = true
        }
        assertTrue(caughtOutside)

        val traversalFile = File(stagingDir, "../important-outside.txt")
        var caughtTraversal = false
        try {
            store.finalizeRecording("id-trav", traversalFile, "important.txt", 2.0)
        } catch (_: VoiceMemoStagingError.UnsafePath) {
            caughtTraversal = true
        }
        assertTrue(caughtTraversal)

        // Cleanup refuses outside paths and leaves outsideFile untouched
        store.cleanup(outsideFile)
        store.cleanup(traversalFile)
        assertTrue(outsideFile.exists())

        // 4. Symlink inside staging pointing outside is refused on finalize & read
        val symlinkPath = File(stagingDir, "escape.m4a").toPath()
        Files.createSymbolicLink(symlinkPath, outsideFile.toPath())
        var caughtSymlink = false
        try {
            store.finalizeRecording("id-sym", symlinkPath.toFile(), "escape.m4a", 1.0)
        } catch (_: VoiceMemoStagingError.UnsafePath) {
            caughtSymlink = true
        }
        assertTrue(caughtSymlink)
        assertTrue(outsideFile.exists())
    }

    @Test
    fun prunesStaleOrphansWhilePreservingActiveRecordingAndFreshFiles() {
        val (stagingDir, store) = makeStore(maxBytes = 4096)

        val active = store.prepareRecordingTarget()
        active.file.writeBytes("active-audio".toByteArray())

        val staleOrphan = File(stagingDir, "orphan-old.m4a").apply {
            writeBytes("stale".toByteArray())
            setLastModified(1_000_000L)
        }
        val freshOrphan = File(stagingDir, "orphan-fresh.m4a").apply {
            writeBytes("fresh".toByteArray())
            setLastModified(5_000_000L)
        }

        val removed = store.pruneStaleFiles(nowEpochMs = 5_100_000L, maxAgeMs = 3_600_000L)
        assertEquals(1, removed)
        assertFalse(staleOrphan.exists())
        assertTrue(freshOrphan.exists())
        assertTrue(active.file.exists())
    }

    @Test
    fun normalizesAmplitudeDecibelsAndFormatsDurations() {
        assertEquals(0.0, VoiceMemoLevelNormalizer.normalizeAmplitude(0), 0.0001)
        assertEquals(0.0, VoiceMemoLevelNormalizer.normalizeAmplitude(-5), 0.0001)
        assertEquals(1.0, VoiceMemoLevelNormalizer.normalizeAmplitude(32_767), 0.0001)
        val midAmp = VoiceMemoLevelNormalizer.normalizeAmplitude(4_096)
        assertTrue("Expected mid amplitude between 0.3 and 0.8, got $midAmp", midAmp in 0.3..0.8)

        assertEquals(0.0, VoiceMemoLevelNormalizer.normalizeDecibels(-160f), 0.0001)
        assertEquals(0.0, VoiceMemoLevelNormalizer.normalizeDecibels(-60f), 0.0001)
        assertEquals(1.0, VoiceMemoLevelNormalizer.normalizeDecibels(0f), 0.0001)
        assertEquals(0.0, VoiceMemoLevelNormalizer.normalizeDecibels(Float.NaN), 0.0001)

        assertEquals("0:00", VoiceMemoLevelNormalizer.formatDuration(0.0))
        assertEquals("0:00", VoiceMemoLevelNormalizer.formatDuration(-5.0))
        assertEquals("0:09", VoiceMemoLevelNormalizer.formatDuration(9.8))
        assertEquals("1:05", VoiceMemoLevelNormalizer.formatDuration(65.2))
        assertEquals("15:00", VoiceMemoLevelNormalizer.formatDuration(900.0))
    }
}
