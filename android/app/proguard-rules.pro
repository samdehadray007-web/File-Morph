# Add project specific ProGuard / R8 rules here.
# Enable release minification in android/app/build.gradle (`minifyEnabled true`)
# once verified against a signed release build on a real device.

# Preserve Capacitor plugin classes and annotated methods discovered via reflection.
-keep @com.getcapacitor.annotation.CapacitorPlugin class * { *; }
-keepclassmembers class * {
    @com.getcapacitor.PluginMethod <methods>;
    @com.getcapacitor.annotation.ActivityCallback <methods>;
    @com.getcapacitor.annotation.PermissionCallback <methods>;
}

# FileMorph native plugins (FileOpenerPlugin, DocumentScannerPlugin, ShareIntentPlugin).
-keep class com.sam.filemorph.MainActivity { *; }
-keep class com.sam.filemorph.FileOpenerPlugin { *; }
-keep class com.sam.filemorph.DocumentScannerPlugin { *; }
-keep class com.sam.filemorph.ShareIntentPlugin { *; }

# Keep AndroidX FileProvider used by SharePlugin and FileOpenerPlugin.
-keep class androidx.core.content.FileProvider { *; }

# Optional: uncomment if enabling Google ML Kit Document Scanner in build.gradle later.
# -keep class com.google.mlkit.vision.documentscanner.** { *; }

# Preserve source line numbers for cleaner crash stack traces.
-keepattributes SourceFile,LineNumberTable
-renamesourcefileattribute SourceFile
