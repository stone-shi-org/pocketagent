package com.shifamily.pocketagent.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

class NsdDiscoveryTest {

    @Test
    fun parsesStandardMdnsTxtKeysAndNormalizesUrl() {
        val server = NsdDiscoveryParser.makeServer(
            serviceName = "homesrv (8787)",
            domain = "local.",
            host = "homesrv.local.",
            srvPort = 8787,
            txt = mapOf(
                NsdDiscoveryConstants.TXT_KEY_VERSION_FORMAT to "1",
                NsdDiscoveryConstants.TXT_KEY_ROLE to "server",
                NsdDiscoveryConstants.TXT_KEY_VERSION to "1.2.3",
                NsdDiscoveryConstants.TXT_KEY_PROTOCOL to "14-14",
                NsdDiscoveryConstants.TXT_KEY_SCHEME to "http",
                NsdDiscoveryConstants.TXT_KEY_LABEL to "  Home\tLab\nServer  ",
            ),
        )

        assertEquals("http://homesrv.local:8787", server.urlString)
        assertEquals(ServerKind.STANDALONE, server.role)
        assertEquals("Home Lab Server", server.displayName)
        assertEquals("1.2.3", server.version)
        assertEquals("14-14", server.protocolRange)
        assertEquals("http", server.scheme)
        assertEquals(8787, server.port)
    }

    @Test
    fun parsesHubRoleStripsDefaultHttpsPortBracketsIpv6AndSupportsTxtPortFallback() {
        val hub = NsdDiscoveryParser.makeServer(
            serviceName = "office-hub",
            host = "hub.local.",
            srvPort = 443,
            txt = mapOf(
                "role" to "hub",
                "scheme" to "HTTPS",
                "version" to "2.0.0",
            ),
        )
        assertEquals("https://hub.local", hub.urlString)
        assertEquals(ServerKind.HUB, hub.role)
        assertEquals("office-hub", hub.displayName)

        val ipv6 = NsdDiscoveryParser.makeServer(
            serviceName = "ipv6-box",
            host = "fd7a:115c:a1e0::1",
            srvPort = 8788,
            txt = mapOf("role" to "hub", "scheme" to "http"),
        )
        assertEquals("http://[fd7a:115c:a1e0::1]:8788", ipv6.urlString)

        val txtPortServer = NsdDiscoveryParser.makeServer(
            serviceName = "lan-box",
            host = "192.168.1.42",
            srvPort = null,
            txt = mapOf("port" to "8787"),
        )
        assertEquals("http://192.168.1.42:8787", txtPortServer.urlString)
        assertEquals(8787, txtPortServer.port)
    }

    @Test
    fun parsesByteTxtAttributesSafelyAndIgnoresMalformedUtf8OrNullValues() {
        val parsed = NsdTxtRecordParser.parseBytes(
            mapOf(
                "role" to "hub".toByteArray(Charsets.UTF_8),
                "scheme" to "https".toByteArray(Charsets.UTF_8),
                "label" to "Studio Hub".toByteArray(Charsets.UTF_8),
                "version" to "1.5.0".toByteArray(Charsets.UTF_8),
                "proto" to "14-15".toByteArray(Charsets.UTF_8),
                "txtvers" to byteArrayOf(0xFF.toByte(), 0xFE.toByte()), // malformed UTF-8 ignored
                "emptyflag" to null,
            ),
        )
        assertEquals(ServerKind.HUB, parsed.role)
        assertEquals("https", parsed.scheme)
        assertEquals("Studio Hub", parsed.label)
        assertEquals("1.5.0", parsed.version)
        assertEquals("14-15", parsed.protocolRange)
        assertNull(parsed.txtVersion)
    }

    @Test
    fun rejectsUnsafeSchemesInTxtAndUrlNormalizer() {
        for (unsafeScheme in listOf("javascript", "file", "ftp", "data", "ws", "wss", "ssh")) {
            val txtErr = assertThrows(NsdDiscoveryError.UnsafeScheme::class.java) {
                NsdTxtRecordParser.parseStrings(mapOf("scheme" to unsafeScheme))
            }
            assertEquals(unsafeScheme, txtErr.scheme)

            val urlErr = assertThrows(NsdDiscoveryError.UnsafeScheme::class.java) {
                NsdUrlNormalizer.buildServerUrl(scheme = unsafeScheme, host = "192.168.1.5", port = 8787)
            }
            assertEquals(unsafeScheme, urlErr.scheme)
        }
    }

    @Test
    fun rejectsInvalidPortsAndHostileHosts() {
        for (badPort in listOf(-1, 0, 65536, 99999)) {
            val err = assertThrows(NsdDiscoveryError.InvalidPort::class.java) {
                NsdUrlNormalizer.buildServerUrl(scheme = "http", host = "192.168.1.5", port = badPort)
            }
            assertEquals(badPort, err.port)
        }

        for (badTxtPort in listOf("0", "70000", "-80", "8787/evil", "abc")) {
            val err = assertThrows(NsdDiscoveryError.InvalidPortValue::class.java) {
                NsdTxtRecordParser.parseStrings(mapOf("port" to badTxtPort))
            }
            assertEquals(badTxtPort, err.raw)
        }

        val hostileHosts = listOf(
            "",
            "   ",
            "user:pass@192.168.1.5",
            "192.168.1.5/admin",
            "192.168.1.5\\evil",
            "192.168.1.5?token=1",
            "192.168.1.5#frag",
            "fe80::1%wlan0",
            "fe80::1234:abcd",
            "bad host.local",
            "bad\nhost.local",
            "a..b.local",
        )
        for (host in hostileHosts) {
            assertThrows(NsdDiscoveryError.InvalidHost::class.java) {
                NsdUrlNormalizer.buildServerUrl(scheme = "http", host = host, port = 8787)
            }
        }
    }

    @Test
    fun selectsPreferredHostAddressMatchesServiceTypeDeduplicatesAndCapsLabelLength() {
        assertEquals(
            "192.168.1.25",
            NsdDiscoveryParser.selectPreferredHostAddress(
                listOf("127.0.0.1", "fe80::1%wlan0", "fd7a:115c::2", "192.168.1.25"),
            ),
        )
        assertEquals(
            "fd7a:115c::2",
            NsdDiscoveryParser.selectPreferredHostAddress(listOf("::1", "fe80::a", "fd7a:115c::2")),
        )
        assertNull(NsdDiscoveryParser.selectPreferredHostAddress(listOf("127.0.0.1", "fe80::1")))

        assertTrue(NsdDiscoveryParser.matchesServiceType("_pocketagent._tcp."))
        assertTrue(NsdDiscoveryParser.matchesServiceType("_pocketagent._tcp"))
        assertFalse(NsdDiscoveryParser.matchesServiceType("_http._tcp."))

        val longLabel = "😀".repeat(120)
        val parsed = NsdTxtRecordParser.parseStrings(mapOf("label" to longLabel))
        val label = parsed.label!!
        assertEquals(NsdDiscoveryConstants.MAX_DISPLAY_LABEL_LENGTH, label.codePointCount(0, label.length))

        val s1 = NsdDiscoveryParser.makeServer("z-box", host = "192.168.1.2", srvPort = 8787)
        val s2 = NsdDiscoveryParser.makeServer("a-box", host = "192.168.1.3", srvPort = 8787)
        val dup = NsdDiscoveryParser.makeServer("a-box-dup", host = "192.168.1.3", srvPort = 8787, txt = mapOf("label" to "Alpha"))
        val sorted = NsdDiscoveryParser.dedupeAndSort(listOf(s1, s2, dup))
        assertEquals(listOf("Alpha", "z-box"), sorted.map { it.displayName })
    }
}
