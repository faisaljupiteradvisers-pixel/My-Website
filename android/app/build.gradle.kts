import java.util.Properties

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

// Signing keys live outside the code folder (never in git).
val signingProps = Properties().apply {
    val f = file(System.getenv("FOLLOWFK_SIGNING") ?: "C:/FollowFK_Data/secrets/android_signing.properties")
    if (f.exists()) f.inputStream().use { load(it) }
}

android {
    namespace = "com.jupiter.callsync"
    compileSdk = 34

    defaultConfig {
        // Same id + same key as the old app, so it installs as an update.
        applicationId = "com.jupiter.callsync"
        minSdk = 26
        targetSdk = 34
        versionCode = 25
        versionName = "2.2.0"
    }

    signingConfigs {
        create("release") {
            if (signingProps.getProperty("storeFile") != null) {
                storeFile = file(signingProps.getProperty("storeFile"))
                storePassword = signingProps.getProperty("storePassword")
                keyAlias = signingProps.getProperty("keyAlias")
                keyPassword = signingProps.getProperty("keyPassword")
            }
        }
    }

    buildTypes {
        release {
            signingConfig = signingConfigs.getByName("release")
            isMinifyEnabled = false
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
        }
    }

    buildFeatures { buildConfig = true }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions { jvmTarget = "17" }
}

dependencies {
    implementation("androidx.core:core-ktx:1.13.1")
    implementation("androidx.appcompat:appcompat:1.7.0")
    implementation("com.google.android.material:material:1.12.0")
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.8.1")
}
