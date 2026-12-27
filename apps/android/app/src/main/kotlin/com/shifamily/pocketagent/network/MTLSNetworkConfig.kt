package com.shifamily.pocketagent.network

import android.os.Handler
import android.os.Looper
import android.webkit.WebView
import com.shifamily.pocketagent.core.ClientIdentityLookup
import com.shifamily.pocketagent.core.ClientIdentityStore
import com.shifamily.pocketagent.core.MTLSChallengeHandler
import com.shifamily.pocketagent.core.MTLSClientCredential
import com.shifamily.pocketagent.core.MTLSClientIdentityMetadata
import com.shifamily.pocketagent.core.Origin
import com.shifamily.pocketagent.core.OriginGuard
import okhttp3.ConnectionPool
import okhttp3.Interceptor
import okhttp3.OkHttpClient
import okhttp3.Response
import java.lang.ref.WeakReference
import java.util.Collections
import java.util.concurrent.TimeUnit

/**
 * Thread-scoped [OriginGuard] carrier populated around every OkHttp call so
 * `OriginBoundMTLSKeyManager` always verifies the TLS peer's exact `(https, host, port)`
 * against the active request's [OriginGuard] during synchronous TLS handshakes.
 */
object MTLSRequestOriginContext {
    private val currentGuard = ThreadLocal<OriginGuard?>()

    fun current(): OriginGuard? = currentGuard.get()

    fun <T> withOriginGuard(guard: OriginGuard?, block: () -> T): T {
        val previous = currentGuard.get()
        currentGuard.set(guard)
        return try {
            block()
        } finally {
            if (previous == null) {
                currentGuard.remove()
            } else {
                currentGuard.set(previous)
            }
        }
    }
}

/**
 * Process-scoped mTLS identity registry & OkHttp TLS configuration helper (PA-391).
 *
 * Security invariants:
 * - Wires `MTLSChallengeHandler.createOriginScopedSSLContext(...)` into all native OkHttp
 *   clients while ALWAYS retaining the platform default `X509TrustManager` (never weakening
 *   OS TLS server-certificate validation; preserves Android User Certificates from
 *   `network_security_config.xml`).
 * - Immediately evicts all registered OkHttp [ConnectionPool]s and clears Chromium's cached
 *   client-certificate decisions (`WebView.clearClientCertPreferences`) whenever an identity
 *   is imported, revoked, or removed on server deletion / origin edit.
 */
object MTLSClientRegistry {
    private val emptyLookup = object : ClientIdentityLookup {
        override fun hasIdentity(origin: Origin): Boolean = false
        override fun credentialForOrigin(origin: Origin): MTLSClientCredential? = null
        override fun metadataForProfile(profileId: String): MTLSClientIdentityMetadata? = null
        override fun metadataForOrigin(origin: Origin): MTLSClientIdentityMetadata? = null
    }

    @Volatile
    private var activeStore: ClientIdentityStore? = null

    @Volatile
    private var lockedProvider: () -> Boolean = { false }

    private val pools = Collections.synchronizedList(ArrayList<WeakReference<ConnectionPool>>())

    val lookup: ClientIdentityLookup
        get() = activeStore ?: emptyLookup

    val store: ClientIdentityStore?
        get() = activeStore

    fun isLocked(): Boolean = lockedProvider()

    fun install(
        store: ClientIdentityStore,
        isLockedProvider: () -> Boolean,
    ) {
        activeStore = store
        lockedProvider = isLockedProvider
    }

    fun registerConnectionPool(pool: ConnectionPool) {
        synchronized(pools) {
            pools.removeAll { it.get() == null }
            pools.add(WeakReference(pool))
        }
    }

    /**
     * Evicts idle TLS connections across every registered OkHttp pool and clears Chromium's
     * in-memory client-certificate cache so revocations and new imports take effect immediately.
     */
    fun notifyIdentitiesChanged() {
        val snapshot = synchronized(pools) {
            pools.removeAll { it.get() == null }
            pools.mapNotNull { it.get() }
        }
        for (pool in snapshot) {
            runCatching { pool.evictAll() }
        }
        clearWebViewClientCertCache()
    }

    private fun clearWebViewClientCertCache() {
        val clear = Runnable {
            runCatching { WebView.clearClientCertPreferences(null) }
        }
        if (Looper.myLooper() == Looper.getMainLooper()) {
            clear.run()
        } else {
            runCatching { Handler(Looper.getMainLooper()).post(clear) }
        }
    }

    private val originContextInterceptor = Interceptor { chain ->
        val request = chain.request()
        val guard = OriginGuard.fromUrlString(request.url.toString())
        MTLSRequestOriginContext.withOriginGuard(guard) {
            chain.proceed(request)
        }
    }

    /**
     * Configures an [OkHttpClient.Builder] with origin-bound mTLS client-certificate support
     * while preserving standard Android OS TLS server-trust verification.
     */
    fun applyMtls(builder: OkHttpClient.Builder): OkHttpClient.Builder {
        val pool = ConnectionPool(5, 5, TimeUnit.MINUTES)
        registerConnectionPool(pool)
        val delegatingLookup = object : ClientIdentityLookup {
            override fun hasIdentity(origin: Origin): Boolean = lookup.hasIdentity(origin)
            override fun credentialForOrigin(origin: Origin): MTLSClientCredential? =
                lookup.credentialForOrigin(origin)

            override fun metadataForProfile(profileId: String): MTLSClientIdentityMetadata? =
                lookup.metadataForProfile(profileId)

            override fun metadataForOrigin(origin: Origin): MTLSClientIdentityMetadata? =
                lookup.metadataForOrigin(origin)
        }
        val (sslContext, trustManager) = MTLSChallengeHandler.createOriginScopedSSLContext(
            identityLookup = delegatingLookup,
            originGuardProvider = { MTLSRequestOriginContext.current() },
            isLockedProvider = { isLocked() },
        )
        return builder
            .connectionPool(pool)
            .addInterceptor(originContextInterceptor)
            .sslSocketFactory(sslContext.socketFactory, trustManager)
    }
}
