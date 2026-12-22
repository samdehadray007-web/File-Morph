package com.sam.filemorph;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

/**
 * Optional Google ML Kit Document Scanner bridge hook for Capacitor Android.
 *
 * Uses a runtime reflection check so the project compiles cleanly on JVM 21 / offline
 * without requiring Google Play Services ML Kit in Gradle. To enable native ML Kit
 * scanning later, add the dependency below to `android/app/build.gradle`:
 *
 *   implementation "com.google.android.gms:play-services-mlkit-document-scanner:16.0.0-beta1"
 *
 * When the dependency is absent, `isAvailable()` returns `{ available: false }` and
 * the web layer seamlessly falls back to the built-in offline JS 4-corner homography scanner.
 */
@CapacitorPlugin(name = "DocumentScanner")
public class DocumentScannerPlugin extends Plugin {

    private static final String MLKIT_CLASS = "com.google.mlkit.vision.documentscanner.GmsDocumentScanning";

    private boolean hasMlKitDependency() {
        try {
            Class.forName(MLKIT_CLASS);
            return true;
        } catch (ClassNotFoundException e) {
            return false;
        }
    }

    @PluginMethod
    public void isAvailable(PluginCall call) {
        JSObject result = new JSObject();
        boolean present = hasMlKitDependency();
        result.put("available", false);
        result.put("dependencyPresent", present);
        result.put("provider", present ? "mlkit-detected" : "js-fallback");
        result.put(
            "reason",
            present
                ? "ML Kit dependency detected; wire GmsDocumentScanner ActivityResult launcher in DocumentScannerPlugin.java to activate."
                : "ML Kit Document Scanner dependency not bundled. Using built-in offline JS scanner."
        );
        call.resolve(result);
    }

    @PluginMethod
    public void scan(PluginCall call) {
        boolean present = hasMlKitDependency();
        if (!present) {
            call.reject("ML Kit Document Scanner not bundled; falling back to JS scanner.", "UNAVAILABLE");
            return;
        }
        call.reject("Native ML Kit ActivityResult launcher not yet configured; falling back to JS scanner.", "UNIMPLEMENTED");
    }
}
