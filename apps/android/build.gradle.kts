import com.android.build.api.dsl.ApplicationExtension

// Top-level build file where you can add configuration options common to all sub-projects/modules.
plugins {
  alias(libs.plugins.android.application) apply false
  alias(libs.plugins.compose.compiler) apply false
  alias(libs.plugins.kotlin.jvm) apply false
  alias(libs.plugins.kotlin.serialization) apply false
}

// Share environment-driven release signing strictly via POCKETAGENT_KEYSTORE_* env vars across
// both :app and :wear so Wear OS Data Layer pairing always verifies the exact same signing
// certificate. Never commit keystores or passwords; debug builds require zero env vars.
subprojects {
  pluginManager.withPlugin("com.android.application") {
    val keystorePath = providers.environmentVariable("POCKETAGENT_KEYSTORE_PATH").orNull?.trim()?.takeIf { it.isNotEmpty() }
    val keystorePassword = providers.environmentVariable("POCKETAGENT_KEYSTORE_PASSWORD").orNull?.takeIf { it.isNotEmpty() }
    val keyAlias = providers.environmentVariable("POCKETAGENT_KEY_ALIAS").orNull?.trim()?.takeIf { it.isNotEmpty() }
    val keyPassword = providers.environmentVariable("POCKETAGENT_KEY_PASSWORD").orNull?.takeIf { it.isNotEmpty() } ?: keystorePassword
    val hasReleaseSigning = keystorePath != null && keystorePassword != null && keyAlias != null && keyPassword != null

    extensions.configure<ApplicationExtension> {
      signingConfigs {
        if (hasReleaseSigning) {
          create("release") {
            storeFile = file(keystorePath)
            storePassword = keystorePassword
            this.keyAlias = keyAlias
            this.keyPassword = keyPassword
            enableV1Signing = false
            enableV2Signing = true
            enableV3Signing = true
            enableV4Signing = true
          }
        }
      }
      buildTypes {
        getByName("release") {
          isMinifyEnabled = providers.environmentVariable("POCKETAGENT_RELEASE_MINIFY").orNull
            ?.equals("true", ignoreCase = true) == true
          if (hasReleaseSigning) {
            signingConfig = signingConfigs.getByName("release")
          }
        }
      }
    }
  }
}
