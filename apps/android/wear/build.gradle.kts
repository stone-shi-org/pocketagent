plugins {
  alias(libs.plugins.android.application)
  alias(libs.plugins.compose.compiler)
  alias(libs.plugins.kotlin.serialization)
}

android {
  namespace = "com.shifamily.pocketagent.wear"
  compileSdk = 37

  val envVersionCode = providers.environmentVariable("POCKETAGENT_VERSION_CODE").orNull?.trim()?.toIntOrNull()
    ?: (findProperty("pocketagent.versionCode") as? String)?.trim()?.toIntOrNull()
  val envVersionName = providers.environmentVariable("POCKETAGENT_VERSION_NAME").orNull?.trim()?.takeIf { it.isNotEmpty() }
    ?: (findProperty("pocketagent.versionName") as? String)?.trim()?.takeIf { it.isNotEmpty() }

  defaultConfig {
    // Must match :app's applicationId so Wearable Data Layer (DataClient / MessageClient)
    // routes messages cleanly between phone and paired Wear OS watch.
    applicationId = "com.shifamily.pocketagent"
    // Wear OS 4 = Android 13 (API 33).
    minSdk = 33
    targetSdk = 37
    versionCode = envVersionCode ?: 1
    versionName = envVersionName ?: "0.1.0"
  }

  buildTypes {
    release {
      // Shared signingConfigs.release and isMinifyEnabled are configured in root build.gradle.kts
      // strictly from POCKETAGENT_KEYSTORE_* / POCKETAGENT_RELEASE_MINIFY env vars so :wear and
      // :app always share the exact same release signing certificate for Wearable Data Layer pairing.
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

dependencies {
  implementation(project(":core"))

  val composeBom = platform(libs.androidx.compose.bom)
  implementation(composeBom)

  // Core Wear OS & Lifecycle (zero WebView, zero OkHttp, zero credentials on watch)
  implementation(libs.androidx.core.ktx)
  implementation(libs.androidx.activity.compose)
  implementation(libs.androidx.lifecycle.runtime.ktx)
  implementation(libs.androidx.lifecycle.runtime.compose)
  implementation(libs.kotlinx.coroutines.android)
  implementation(libs.kotlinx.coroutines.guava)
  implementation(libs.kotlinx.coroutines.play.services)
  implementation(libs.kotlinx.serialization.json)

  // Compose for Wear OS
  implementation(libs.androidx.compose.ui)
  implementation(libs.androidx.compose.ui.tooling.preview)
  implementation(libs.androidx.compose.material.icons.extended)
  implementation(libs.androidx.wear.compose.foundation)
  implementation(libs.androidx.wear.compose.material)
  implementation(libs.androidx.wear.compose.navigation)
  debugImplementation(libs.androidx.compose.ui.tooling)

  // Wear Tiles & ProtoLayout
  implementation(libs.androidx.wear.tiles)
  implementation(libs.androidx.wear.protolayout)
  implementation(libs.androidx.wear.protolayout.expression)
  implementation(libs.androidx.wear.protolayout.material)

  // Watch Face Complications
  implementation(libs.androidx.wear.watchface.complications.data)
  implementation(libs.androidx.wear.watchface.complications.data.source.ktx)

  // Wearable Data Layer (DataClient / MessageClient / CapabilityClient)
  implementation(libs.play.services.wearable)

  testImplementation(libs.junit)
  testImplementation(libs.kotlinx.coroutines.test)
}
