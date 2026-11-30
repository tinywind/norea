import org.jetbrains.kotlin.gradle.tasks.KotlinCompile

buildscript {
    repositories {
        google()
        mavenCentral()
    }
    dependencies {
        classpath("com.android.tools.build:gradle:9.5.1")
        classpath("org.jetbrains.kotlin:kotlin-gradle-plugin:2.4.21")
    }
}

allprojects {
    repositories {
        google()
        mavenCentral()
    }
}

subprojects {
    // Keep Kotlin compiler warnings enabled for :app; restrict suppression to
    // upstream Tauri Android runtime/plugin subprojects included via
    // tauri.settings.gradle, which are external dependencies outside Norea's
    // Kotlin sources and emit toolchain deprecation warnings on Kotlin 2.4 / AGP 9.x.
    if (name != "app") {
        tasks.withType<KotlinCompile>().configureEach {
            compilerOptions {
                suppressWarnings.set(true)
            }
        }
    }
}

tasks.register("clean").configure {
    delete("build")
}
