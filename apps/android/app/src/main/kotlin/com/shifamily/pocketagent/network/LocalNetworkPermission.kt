package com.shifamily.pocketagent.network

import android.Manifest
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.provider.Settings
import androidx.core.content.ContextCompat

/**
 * Android 17 (API 37+) Local Network Protection runtime permission helpers.
 *
 * When targeting API 37+, Android blocks sockets to RFC 1918 / private LAN IP addresses
 * (including split-horizon domains like `*.local.example.com` resolving to `10.x`/`192.168.x`)
 * across `HttpURLConnection`, `OkHttp`, and Chromium `WebView` until
 * [Manifest.permission.ACCESS_LOCAL_NETWORK] is granted at runtime.
 */
object LocalNetworkPermission {
    const val MIN_API_LEVEL = 37

    fun isRequiredOnThisDevice(): Boolean = Build.VERSION.SDK_INT >= MIN_API_LEVEL

    fun isGranted(context: Context): Boolean {
        if (!isRequiredOnThisDevice()) return true
        return ContextCompat.checkSelfPermission(
            context,
            Manifest.permission.ACCESS_LOCAL_NETWORK,
        ) == PackageManager.PERMISSION_GRANTED
    }

    fun buildAppSettingsIntent(context: Context): Intent = Intent(
        Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
        Uri.fromParts("package", context.packageName, null),
    ).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
}
