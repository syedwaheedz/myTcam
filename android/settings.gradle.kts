pluginManagement {
    repositories {
        google()
        mavenCentral()
        gradlePluginPortal()
    }
}
dependencyResolutionManagement {
    repositories {
        google()
        mavenCentral()
    }
}
rootProject.name = "myTShare"
include(":core")
// `-PcoreOnly` lets the core module be built and tested without the Android SDK.
if (!providers.gradleProperty("coreOnly").isPresent) include(":app")
