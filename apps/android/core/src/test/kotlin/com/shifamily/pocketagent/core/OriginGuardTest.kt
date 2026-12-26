package com.shifamily.pocketagent.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class OriginGuardTest {

    @Test
    fun canonicalizesDefaultPortsAndIpv6() {
        val httpsDefault = Origin.fromUrlString("HTTPS://Hub.Example.COM:443/path")
        assertNotNull(httpsDefault)
        assertEquals("https", httpsDefault!!.scheme)
        assertEquals("hub.example.com", httpsDefault.host)
        assertEquals(443, httpsDefault.port)
        assertEquals("https://hub.example.com", httpsDefault.serialized)

        val httpCustom = Origin.fromUrlString("http://192.168.1.50:8787/")
        assertNotNull(httpCustom)
        assertEquals("http://192.168.1.50:8787", httpCustom!!.serialized)

        val ipv6 = Origin.fromUrlString("http://[fd7a:115c:a1e0::1]:8788")
        assertNotNull(ipv6)
        assertEquals("fd7a:115c:a1e0::1", ipv6!!.host)
        assertEquals(8788, ipv6.port)
        assertEquals("http://[fd7a:115c:a1e0::1]:8788", ipv6.serialized)
    }

    @Test
    fun rejectsUnsafeSchemesAndInvalidPorts() {
        assertNull(Origin.fromUrlString("javascript:alert(1)"))
        assertNull(Origin.fromUrlString("file:///etc/passwd"))
        assertNull(Origin.fromUrlString("ftp://example.com"))
        assertNull(Origin.create("https", "example.com", 0))
        assertNull(Origin.create("https", "example.com", 70000))
        assertNull(Origin.create("https", "evil.com/path", 443))
    }

    @Test
    fun enforcesExactOriginAndMainFrameBoundary() {
        val guard = OriginGuard.fromUrlString("https://hub.example.com:8443/app")!!
        assertEquals(setOf("https://hub.example.com:8443"), guard.allowedOriginRules())

        // Exact main-frame origin matches
        assertTrue(guard.isAllowed("https://hub.example.com:8443/#/agents", isMainFrame = true))
        assertTrue(guard.isAllowedOriginString("https://hub.example.com:8443", isMainFrame = true))
        assertTrue(
            guard.isAllowedOriginString(
                originString = "https://hub.example.com:8443",
                isMainFrame = true,
                frameUrl = "https://hub.example.com:8443/#/s/1",
            ),
        )

        // Subframes are strictly rejected even on the exact origin
        assertFalse(guard.isAllowed("https://hub.example.com:8443/#/agents", isMainFrame = false))
        assertFalse(guard.isAllowedOriginString("https://hub.example.com:8443", isMainFrame = false))

        // Mismatched scheme, host, subdomain, port, or opaque origin rejected
        assertFalse(guard.isAllowed("http://hub.example.com:8443/", isMainFrame = true))
        assertFalse(guard.isAllowed("https://hub.example.com/", isMainFrame = true))
        assertFalse(guard.isAllowed("https://sub.hub.example.com:8443/", isMainFrame = true))
        assertFalse(guard.isAllowed("https://hub.example.com.evil.test:8443/", isMainFrame = true))
        assertFalse(guard.isAllowedOriginString("null", isMainFrame = true))
        assertFalse(
            guard.isAllowedOriginString(
                originString = "https://hub.example.com:8443",
                isMainFrame = true,
                frameUrl = "about:blank",
            ),
        )

        // Same-origin navigation works regardless of frame
        assertTrue(guard.isSameOriginNavigation("https://hub.example.com:8443/code/"))
        assertFalse(guard.isSameOriginNavigation("https://github.com/org/repo"))
    }
}
