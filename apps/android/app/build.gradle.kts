import groovy.json.JsonSlurper
import java.time.Instant
import java.time.ZoneOffset
import java.time.format.DateTimeFormatter

plugins {
  alias(libs.plugins.android.application)
  alias(libs.plugins.compose.compiler)
  alias(libs.plugins.kotlin.serialization)
}

android {
  namespace = "com.shifamily.pocketagent"
  compileSdk = 37

  val envVersionCode = providers.environmentVariable("POCKETAGENT_VERSION_CODE").orNull?.trim()?.toIntOrNull()
    ?: (findProperty("pocketagent.versionCode") as? String)?.trim()?.toIntOrNull()
  val envVersionName = providers.environmentVariable("POCKETAGENT_VERSION_NAME").orNull?.trim()?.takeIf { it.isNotEmpty() }
    ?: (findProperty("pocketagent.versionName") as? String)?.trim()?.takeIf { it.isNotEmpty() }
  val resolvedVersionName = envVersionName ?: "0.1.0"

  // PA-464: Compute 7-char git SHA (fallback "dev") and UTC build timestamp at Gradle
  // configure/build time (configuration-cache-safe via providers.exec / env overrides).
  val rawGitSha: String = providers.environmentVariable("POCKETAGENT_GIT_SHA").orNull?.trim()?.takeIf { it.isNotEmpty() }
    ?: providers.gradleProperty("pocketagent.gitSha").orNull?.trim()?.takeIf { it.isNotEmpty() }
    ?: providers.environmentVariable("bamboo_repository_revision_number").orNull?.trim()?.takeIf { it.isNotEmpty() }
    ?: try {
      val gitExec = providers.exec {
        workingDir = rootProject.projectDir
        commandLine("git", "rev-parse", "--short=7", "HEAD")
        isIgnoreExitValue = true
      }
      if (gitExec.result.get().exitValue == 0) {
        gitExec.standardOutput.asText.get().trim().ifEmpty { "dev" }
      } else {
        "dev"
      }
    } catch (_: Exception) {
      "dev"
    }
  val resolvedGitSha: String = when {
    Regex("^[0-9a-fA-F]{7,40}$").matches(rawGitSha) -> rawGitSha.take(7).lowercase()
    rawGitSha.isNotEmpty() -> rawGitSha
    else -> "dev"
  }
  val resolvedBuildTime: String = providers.environmentVariable("POCKETAGENT_BUILD_TIME").orNull?.trim()?.takeIf { it.isNotEmpty() }
    ?: providers.gradleProperty("pocketagent.buildTime").orNull?.trim()?.takeIf { it.isNotEmpty() }
    ?: DateTimeFormatter.ofPattern("yyyy-MM-dd HH:mm 'UTC'").withZone(ZoneOffset.UTC).format(Instant.now())
  val resolvedDisplayVersion: String = if (resolvedBuildTime.isNotEmpty()) {
    "$resolvedVersionName ($resolvedGitSha · $resolvedBuildTime)"
  } else {
    "$resolvedVersionName ($resolvedGitSha)"
  }

  // PA-371: Optional build-time Firebase client config (NEVER committed).
  // Free/debug builds compile with empty strings and disable Firebase auto-init,
  // while self-hosters building a personal APK can supply POCKETAGENT_FCM_* env vars
  // or drop an untracked (gitignored) google-services.json in apps/android/app/.
  fun escapeBuildConfig(value: String): String =
    "\"" + value.replace("\\", "\\\\").replace("\"", "\\\"") + "\""

  var fcmAppId = providers.environmentVariable("POCKETAGENT_FCM_APP_ID").orNull?.trim().orEmpty()
    .ifEmpty { providers.gradleProperty("pocketagent.fcmAppId").orNull?.trim().orEmpty() }
  var fcmApiKey = providers.environmentVariable("POCKETAGENT_FCM_API_KEY").orNull?.trim().orEmpty()
    .ifEmpty { providers.gradleProperty("pocketagent.fcmApiKey").orNull?.trim().orEmpty() }
  var fcmProjectId = providers.environmentVariable("POCKETAGENT_FCM_PROJECT_ID").orNull?.trim().orEmpty()
    .ifEmpty { providers.gradleProperty("pocketagent.fcmProjectId").orNull?.trim().orEmpty() }
  var fcmSenderId = providers.environmentVariable("POCKETAGENT_FCM_SENDER_ID").orNull?.trim().orEmpty()
    .ifEmpty { providers.gradleProperty("pocketagent.fcmSenderId").orNull?.trim().orEmpty() }

  val localGoogleServices = file("google-services.json")
  if (localGoogleServices.isFile && (fcmAppId.isEmpty() || fcmApiKey.isEmpty() || fcmProjectId.isEmpty() || fcmSenderId.isEmpty())) {
    try {
      @Suppress("UNCHECKED_CAST")
      val root = JsonSlurper().parse(localGoogleServices) as? Map<String, Any?>
      @Suppress("UNCHECKED_CAST")
      val projectInfo = root?.get("project_info") as? Map<String, Any?>
      @Suppress("UNCHECKED_CAST")
      val clients = root?.get("client") as? List<Map<String, Any?>>
      val matchingClient = clients?.firstOrNull { client ->
        @Suppress("UNCHECKED_CAST")
        val clientInfo = client["client_info"] as? Map<String, Any?>
        @Suppress("UNCHECKED_CAST")
        val androidInfo = clientInfo?.get("android_client_info") as? Map<String, Any?>
        androidInfo?.get("package_name") == "com.shifamily.pocketagent"
      } ?: clients?.firstOrNull()
      @Suppress("UNCHECKED_CAST")
      val clientInfo = matchingClient?.get("client_info") as? Map<String, Any?>
      @Suppress("UNCHECKED_CAST")
      val apiKeys = matchingClient?.get("api_key") as? List<Map<String, Any?>>

      if (fcmProjectId.isEmpty()) fcmProjectId = (projectInfo?.get("project_id") as? String)?.trim().orEmpty()
      if (fcmSenderId.isEmpty()) fcmSenderId = (projectInfo?.get("project_number") as? String)?.trim().orEmpty()
      if (fcmAppId.isEmpty()) fcmAppId = (clientInfo?.get("mobilesdk_app_id") as? String)?.trim().orEmpty()
      if (fcmApiKey.isEmpty()) fcmApiKey = (apiKeys?.firstOrNull()?.get("current_key") as? String)?.trim().orEmpty()
    } catch (_: Exception) {
      // Ignore malformed local google-services.json so credential-free builds keep working.
    }
  }

  defaultConfig {
    applicationId = "com.shifamily.pocketagent"
    minSdk = 31
    targetSdk = 37
    versionCode = envVersionCode ?: 1
    versionName = resolvedVersionName
    testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"

    buildConfigField("String", "GIT_SHA", escapeBuildConfig(resolvedGitSha))
    buildConfigField("String", "BUILD_TIME", escapeBuildConfig(resolvedBuildTime))
    buildConfigField("String", "DISPLAY_VERSION", escapeBuildConfig(resolvedDisplayVersion))
    buildConfigField("String", "FCM_APP_ID", escapeBuildConfig(fcmAppId))
    buildConfigField("String", "FCM_API_KEY", escapeBuildConfig(fcmApiKey))
    buildConfigField("String", "FCM_PROJECT_ID", escapeBuildConfig(fcmProjectId))
    buildConfigField("String", "FCM_SENDER_ID", escapeBuildConfig(fcmSenderId))
  }

  buildTypes {
    release {
      // Shared signingConfigs.release and isMinifyEnabled are configured in root build.gradle.kts
      // strictly from POCKETAGENT_KEYSTORE_* / POCKETAGENT_RELEASE_MINIFY env vars so :app and
      // :wear always share the exact same release signing certificate.
      proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
    }
  }

  compileOptions {
    sourceCompatibility = JavaVersion.VERSION_17
    targetCompatibility = JavaVersion.VERSION_17
  }

  buildFeatures {
    compose = true
    aidl = false
    buildConfig = true
    shaders = false
  }

  packaging {
    resources {
      excludes += "/META-INF/{AL2.0,LGPL2.1}"
    }
  }
}

kotlin {
  jvmToolchain(17)
}

// PA-451: Optional offline Mermaid/KaTeX renderer staging task (gitignored under
// src/main/assets/rich-renderers/). Builds remain self-contained and succeed with
// graceful monospaced source fallback when assets are not staged.
val stageRichRenderers by tasks.registering(Exec::class) {
  group = "pocketagent"
  description = "Stages gitignored offline Mermaid/KaTeX assets from apps/web/node_modules if available."
  workingDir = rootProject.projectDir
  commandLine("bash", "scripts/stage-android-renderers.sh", "--if-available")
}

val shouldAutoStageRichRenderers =
  providers.gradleProperty("pocketagent.stageRenderers").orNull?.equals("true", ignoreCase = true) == true ||
    providers.environmentVariable("POCKETAGENT_STAGE_RENDERERS").orNull == "1"

if (shouldAutoStageRichRenderers) {
  tasks.named("preBuild").configure {
    dependsOn(stageRichRenderers)
  }
}

dependencies {
  implementation(project(":core"))

  val composeBom = platform(libs.androidx.compose.bom)
  implementation(composeBom)
  androidTestImplementation(composeBom)

  // Core Android & AppCompat (FragmentActivity required for BiometricPrompt)
  implementation(libs.androidx.core.ktx)
  implementation(libs.androidx.appcompat)
  implementation(libs.androidx.lifecycle.runtime.ktx)
  implementation(libs.androidx.lifecycle.process)
  implementation(libs.androidx.activity.compose)
  implementation(libs.androidx.lifecycle.runtime.compose)
  implementation(libs.androidx.lifecycle.viewmodel.compose)
  implementation(libs.kotlinx.coroutines.android)
  implementation(libs.kotlinx.serialization.json)

  // Security, WebView, Custom Tabs, Foldable/Tablet Window Metrics, Jetpack Ink (PA-370),
  // WorkManager & Jetpack Glance AppWidgets (PA-372), ML Kit Document Scanner & Local AppSearch (PA-376)
  implementation(libs.androidx.appsearch)
  implementation(libs.androidx.appsearch.local.storage)
  implementation(libs.androidx.biometric)
  implementation(libs.androidx.browser)
  implementation(libs.androidx.camera.core)
  implementation(libs.androidx.camera.camera2)
  implementation(libs.androidx.camera.lifecycle)
  implementation(libs.androidx.camera.view)
  implementation(libs.androidx.glance.appwidget)
  implementation(libs.androidx.glance.material3)
  implementation(libs.androidx.webkit)
  implementation(libs.androidx.window)
  implementation(libs.androidx.work.runtime.ktx)
  implementation(libs.androidx.ink.authoring)
  implementation(libs.androidx.ink.brush)
  implementation(libs.androidx.ink.geometry)
  implementation(libs.androidx.ink.nativeloader)
  implementation(libs.androidx.ink.rendering)
  implementation(libs.androidx.ink.strokes)
  implementation(libs.androidx.input.motionprediction)
  implementation(libs.mlkit.barcode.scanning)
  implementation(libs.mlkit.document.scanner)
  implementation(libs.mlkit.genai.summarization)
  implementation(libs.mlkit.text.recognition)
  implementation(libs.kotlinx.coroutines.guava)
  implementation(libs.okhttp)
  implementation(libs.firebase.messaging)
  implementation(libs.unifiedpush.connector) {
    // UnifiedPush pulls JVM `tink`; :app already includes `tink-android` (with Android Keystore).
    exclude(group = "com.google.crypto.tink", module = "tink")
  }
  implementation(libs.play.services.auth.blockstore)
  implementation(libs.play.services.wearable)
  implementation(libs.kotlinx.coroutines.play.services)
  implementation(libs.tink.android)

  // Jetpack Compose + Material 3
  implementation(libs.androidx.compose.ui)
  implementation(libs.androidx.compose.ui.tooling.preview)
  implementation(libs.androidx.compose.material3)
  implementation(libs.androidx.compose.material.icons.extended)
  debugImplementation(libs.androidx.compose.ui.tooling)
  debugImplementation(libs.androidx.compose.ui.test.manifest)

  // Unit & instrumented tests
  testImplementation(libs.junit)
  testImplementation(libs.kotlinx.coroutines.test)
  androidTestImplementation(libs.androidx.compose.ui.test.junit4)
  androidTestImplementation(libs.androidx.test.core)
  androidTestImplementation(libs.androidx.test.ext.junit)
  androidTestImplementation(libs.androidx.test.runner)
  androidTestImplementation(libs.androidx.test.espresso.core)
}
