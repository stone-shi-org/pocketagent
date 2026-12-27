package com.shifamily.pocketagent.notifications

import android.content.Context
import com.google.firebase.FirebaseApp
import com.google.firebase.FirebaseOptions
import com.google.firebase.messaging.FirebaseMessaging
import com.shifamily.pocketagent.BuildConfig
import com.shifamily.pocketagent.core.FcmClientConfig

/**
 * Abstraction over Firebase Cloud Messaging SDK calls so credential-free debug builds and
 * instrumented tests never require real Firebase credentials or network access.
 */
interface FcmPushBridge {
    val isConfigured: Boolean
    fun initializeIfConfigured(context: Context): Boolean
    fun fetchToken(
        context: Context,
        onToken: (String) -> Unit,
        onFailure: (String) -> Unit,
    )
    fun disableAndDeleteToken(context: Context)
}

/**
 * Compile-safe optional Firebase Cloud Messaging manager (PA-371).
 *
 * `FirebaseInitProvider` is removed from `AndroidManifest.xml` and
 * `firebase_messaging_auto_init_enabled` is `false`, so default/debug builds with no
 * committed `google-services.json` or `POCKETAGENT_FCM_*` env vars compile cleanly, never
 * initialize Firebase, and make zero requests to Google.
 *
 * When a self-hoster builds a personal APK with their own Firebase project parameters
 * (`POCKETAGENT_FCM_APP_ID`, `POCKETAGENT_FCM_API_KEY`, `POCKETAGENT_FCM_PROJECT_ID`,
 * `POCKETAGENT_FCM_SENDER_ID`, or an untracked gitignored `apps/android/app/google-services.json`),
 * this manager initializes `FirebaseApp` manually via [FirebaseOptions] and fetches the FCM
 * registration token on user opt-in.
 */
object FcmPushManager : FcmPushBridge {

    val clientConfig: FcmClientConfig?
        get() = FcmClientConfig.fromBuildFields(
            applicationId = BuildConfig.FCM_APP_ID,
            apiKey = BuildConfig.FCM_API_KEY,
            projectId = BuildConfig.FCM_PROJECT_ID,
            gcmSenderId = BuildConfig.FCM_SENDER_ID,
        )

    override val isConfigured: Boolean
        get() = clientConfig != null

    override fun initializeIfConfigured(context: Context): Boolean {
        val cfg = clientConfig ?: return false
        return try {
            if (FirebaseApp.getApps(context.applicationContext).isEmpty()) {
                val options = FirebaseOptions.Builder()
                    .setApplicationId(cfg.applicationId)
                    .setApiKey(cfg.apiKey)
                    .setProjectId(cfg.projectId)
                    .setGcmSenderId(cfg.gcmSenderId)
                    .build()
                FirebaseApp.initializeApp(context.applicationContext, options)
            }
            true
        } catch (_: Exception) {
            false
        }
    }

    override fun fetchToken(
        context: Context,
        onToken: (String) -> Unit,
        onFailure: (String) -> Unit,
    ) {
        if (!initializeIfConfigured(context)) {
            onFailure("FCM not configured in this build")
            return
        }
        try {
            val messaging = FirebaseMessaging.getInstance()
            messaging.isAutoInitEnabled = true
            messaging.token
                .addOnSuccessListener { token ->
                    if (!token.isNullOrBlank()) {
                        onToken(token)
                    } else {
                        onFailure("Empty FCM token")
                    }
                }
                .addOnFailureListener {
                    onFailure("FCM token unavailable")
                }
        } catch (_: Exception) {
            onFailure("FCM unavailable on device")
        }
    }

    override fun disableAndDeleteToken(context: Context) {
        if (!isConfigured) return
        try {
            if (FirebaseApp.getApps(context.applicationContext).isNotEmpty()) {
                val messaging = FirebaseMessaging.getInstance()
                messaging.isAutoInitEnabled = false
                messaging.deleteToken()
            }
        } catch (_: Exception) {
        }
    }
}
