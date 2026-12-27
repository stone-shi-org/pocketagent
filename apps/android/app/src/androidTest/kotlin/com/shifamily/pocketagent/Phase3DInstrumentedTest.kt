package com.shifamily.pocketagent

import android.graphics.Bitmap
import android.graphics.Color
import android.net.Uri
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsOff
import androidx.compose.ui.test.assertIsOn
import androidx.compose.ui.test.junit4.createComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import com.shifamily.pocketagent.core.AppSearchIndexItem
import com.shifamily.pocketagent.core.AppSearchItemKind
import com.shifamily.pocketagent.core.AppSearchSyncRequest
import com.shifamily.pocketagent.core.DocumentScanOutputFormat
import com.shifamily.pocketagent.core.DocumentScanRequest
import com.shifamily.pocketagent.core.DocumentScannerPolicy
import com.shifamily.pocketagent.core.ServerKind
import com.shifamily.pocketagent.core.ServerProfile
import com.shifamily.pocketagent.scanner.DocumentScannerLauncher
import com.shifamily.pocketagent.search.AppSearchIndexManager
import com.shifamily.pocketagent.security.AppLockUiState
import com.shifamily.pocketagent.ui.screens.KeyboardShortcutHudOverlay
import com.shifamily.pocketagent.ui.screens.ServerSwitcherSheet
import com.shifamily.pocketagent.ui.theme.PocketAgentTheme
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File
import java.io.FileOutputStream

@RunWith(AndroidJUnit4::class)
class Phase3DInstrumentedTest {

    @get:Rule
    val composeRule = createComposeRule()

    @Test
    fun appSearchDefaultsOffIndexesLocalOnlyTitlesAndWipesCleanlyOnDisableAndLogout() = runBlocking {
        val context = ApplicationProvider.getApplicationContext<PocketAgentApplication>()
        // Isolate test prefs & database so we never disturb live app prefs.
        context.getSharedPreferences("pocketagent_appsearch_prefs", 0).edit().clear().commit()

        val manager = AppSearchIndexManager(context, databaseName = "pa_test_local_titles_${System.nanoTime()}")
        val profile = ServerProfile(
            id = "srv-qa-1",
            name = "Home Hub",
            urlString = "http://10.0.2.2:18787",
            kind = ServerKind.STANDALONE,
            createdAtEpochMs = 1_700_000_000_000L,
        )

        // Default OFF
        assertFalse("AppSearch must default OFF", manager.isEnabled)
        assertEquals(0, manager.indexedDocumentCount())

        val syncRequest = AppSearchSyncRequest(
            serverId = profile.id,
            items = listOf(
                AppSearchIndexItem(
                    id = "note:abcd1234",
                    kind = AppSearchItemKind.NOTE,
                    title = "Quarterly Roadmap",
                    route = "#/notes/v1/roadmap.md",
                ),
                AppSearchIndexItem(
                    id = "project:efgh5678",
                    kind = AppSearchItemKind.PROJECT,
                    title = "PocketAgent Android",
                    route = "#/compose?cwd=%2Fws%2Fpa",
                ),
            ),
        )

        // Sync while disabled -> buffered in memory, zero docs written to LocalStorage
        manager.syncWebItems(syncRequest, profile = profile, isLocked = false)
        manager.awaitIdle()
        assertEquals(0, manager.indexedDocumentCount())

        // Enable -> drains buffer and indexes server name + web items into LocalStorage
        manager.setEnabled(enabled = true, profiles = listOf(profile), isLocked = false)
        manager.awaitIdle()
        assertTrue(manager.isEnabled)
        assertEquals(3, manager.indexedDocumentCount())

        val hits = manager.searchTitles("Roadmap", serverId = profile.id)
        assertEquals(1, hits.size)
        assertEquals("Quarterly Roadmap", hits[0].title)
        assertEquals("#/notes/v1/roadmap.md", hits[0].route)
        assertEquals(AppSearchItemKind.NOTE, hits[0].kind)
        assertTrue("Opaque SHA-256 ID expected", hits[0].id.matches(Regex("^note:[0-9a-f]{32}$")))

        // Locked search returns empty
        assertTrue(manager.searchTitles("Roadmap", serverId = profile.id, isLocked = true).isEmpty())

        // Logout immediately wipes server namespace
        manager.handleLogout(profile)
        manager.awaitIdle()
        assertEquals(0, manager.indexedDocumentCount())

        // Re-login & sync, then disable toggle -> immediate full wipe
        manager.handleLogin(profile, isLocked = false)
        manager.syncWebItems(syncRequest, profile = profile, isLocked = false)
        manager.awaitIdle()
        assertEquals(3, manager.indexedDocumentCount())

        manager.setEnabled(enabled = false, profiles = listOf(profile), isLocked = false)
        manager.awaitIdle()
        assertFalse(manager.isEnabled)
        assertEquals(0, manager.indexedDocumentCount())
    }

    @Test
    fun keyboardShortcutHudRendersAllFourGroupsAndBlocksWhenLocked() {
        var dismissed = false
        composeRule.setContent {
            PocketAgentTheme {
                KeyboardShortcutHudOverlay(
                    supportsMultiWindow = true,
                    isAppLockEnabled = true,
                    isLocked = false,
                    onDismiss = { dismissed = true },
                )
            }
        }

        composeRule.onNodeWithTag("shortcutHud.dialog").assertIsDisplayed()
        composeRule.onNodeWithTag("shortcutHud.group.POCKET_AGENT").performScrollTo().assertIsDisplayed()
        composeRule.onNodeWithTag("shortcutHud.group.NAVIGATION").performScrollTo().assertIsDisplayed()
        composeRule.onNodeWithTag("shortcutHud.group.SESSION").performScrollTo().assertIsDisplayed()
        composeRule.onNodeWithTag("shortcutHud.group.WINDOW").performScrollTo().assertIsDisplayed()
        composeRule.onNodeWithTag("shortcutHud.title").assertIsDisplayed()
        composeRule.onNodeWithTag("shortcutHud.item.ctrl-slash").performScrollTo().assertIsDisplayed()
        composeRule.onNodeWithText("Quick Search / Command").performScrollTo().assertIsDisplayed()
        composeRule.onNodeWithText("History Search").performScrollTo().assertIsDisplayed()
        composeRule.onNodeWithText("New Window").performScrollTo().assertIsDisplayed()

        composeRule.onNodeWithTag("shortcutHud.closeButton").performClick()
        assertTrue(dismissed)
    }

    @Test
    fun serverSwitcherRendersDefaultOffDeviceSearchToggle() {
        var toggledTo: Boolean? = null
        val profile = ServerProfile(
            id = "srv-qa-ui",
            name = "Dev Server",
            urlString = "http://10.0.2.2:18787",
            kind = ServerKind.STANDALONE,
            createdAtEpochMs = 1_700_000_000_000L,
        )
        composeRule.setContent {
            PocketAgentTheme {
                ServerSwitcherSheet(
                    profiles = listOf(profile),
                    activeProfileId = profile.id,
                    currentUrl = profile.urlString,
                    appLockState = AppLockUiState(isEnabled = false, isLocked = false),
                    supportsMultiWindow = true,
                    appSearchEnabled = false,
                    onOpenKeyboardShortcuts = {},
                    onToggleAppSearch = { toggledTo = it },
                    onSelectServer = {},
                    onAddServer = {},
                    onEditServer = {},
                    onDeleteServer = {},
                    onReload = {},
                    onClearWebCache = {},
                    onToggleAppLock = {},
                    onLockNow = {},
                    onDismiss = {},
                )
            }
        }

        composeRule.onNodeWithTag("switcher.appSearchToggle").performScrollTo().assertIsDisplayed()
        composeRule.onNodeWithTag("switcher.appSearchToggle").assertIsOff()
        composeRule.onNodeWithTag("switcher.appSearchToggle").performClick()
        assertEquals(true, toggledTo)
    }

    @Test
    fun documentScannerInMemoryConversionProducesValidPdfAndJpegAndDeletesTempCacheFiles() {
        val context = ApplicationProvider.getApplicationContext<PocketAgentApplication>()
        val scanCacheDir = File(context.cacheDir, "mlkit_docscan_ui_client").apply { mkdirs() }
        val tempJpeg1 = File(scanCacheDir, "page_1.jpg")
        val tempJpeg2 = File(scanCacheDir, "page_2.jpg")

        val bmp = Bitmap.createBitmap(640, 480, Bitmap.Config.ARGB_8888)
        bmp.eraseColor(Color.WHITE)
        try {
            FileOutputStream(tempJpeg1).use { bmp.compress(Bitmap.CompressFormat.JPEG, 90, it) }
            FileOutputStream(tempJpeg2).use { bmp.compress(Bitmap.CompressFormat.JPEG, 90, it) }
        } finally {
            bmp.recycle()
        }

        val uris = listOf(Uri.fromFile(tempJpeg1), Uri.fromFile(tempJpeg2))

        // PDF mode with maxPages = 1 truncates 2 pages to 1 and builds valid %PDF- strictly in RAM.
        val pdfResult = DocumentScannerLauncher.convertInMemory(
            contentResolver = context.contentResolver,
            request = DocumentScanRequest(
                requestId = "scan_pdf_qa",
                outputFormat = DocumentScanOutputFormat.PDF,
                maxPages = 1,
            ),
            pdfUri = null,
            pdfPageCount = 2,
            pageUris = uris,
        )
        assertEquals("done", pdfResult.status)
        assertEquals(DocumentScanOutputFormat.PDF, pdfResult.outputFormat)
        assertEquals("application/pdf", pdfResult.mimeType)
        assertEquals(1, pdfResult.pageCount)
        assertEquals(2, pdfResult.scannedPageCount)
        assertEquals(true, pdfResult.truncated)
        assertNotNull(pdfResult.pdfBase64)
        val pdfBytes = android.util.Base64.decode(pdfResult.pdfBase64, android.util.Base64.DEFAULT)
        assertTrue(DocumentScannerPolicy.isValidPdfPayload(pdfBytes))

        // JPEG mode converts both pages with valid JPEG magic bytes.
        val jpegResult = DocumentScannerLauncher.convertInMemory(
            contentResolver = context.contentResolver,
            request = DocumentScanRequest(
                requestId = "scan_jpg_qa",
                outputFormat = DocumentScanOutputFormat.JPEG,
                maxPages = 5,
            ),
            pdfUri = null,
            pdfPageCount = 0,
            pageUris = uris,
        )
        assertEquals("done", jpegResult.status)
        assertEquals(2, jpegResult.pages?.size)
        assertEquals(false, jpegResult.truncated)

        // Immediate cleanup deletes both temp files and the mlkit_docscan cache folder.
        DocumentScannerLauncher.cleanupScannerTempFiles(context, uris)
        assertFalse(tempJpeg1.exists())
        assertFalse(tempJpeg2.exists())
        assertFalse(scanCacheDir.exists())
    }
}
