package com.sam.filemorph;

import android.content.ClipData;
import android.content.ContentResolver;
import android.content.Intent;
import android.database.Cursor;
import android.net.Uri;
import android.os.Build;
import android.provider.OpenableColumns;
import android.util.Base64;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.util.ArrayList;
import java.util.List;

/**
 * Receives Android ACTION_SEND / ACTION_SEND_MULTIPLE intents for images and PDFs,
 * reads content:// streams safely via ContentResolver, and hands them to FileMorph's JS layer.
 */
@CapacitorPlugin(name = "ShareIntent")
public class ShareIntentPlugin extends Plugin {

    private static final int MAX_BYTES_PER_FILE = 25 * 1024 * 1024; // 25 MB safety cap
    private final List<JSObject> pendingFiles = new ArrayList<>();

    @Override
    public void load() {
        Intent launchIntent = getActivity() != null ? getActivity().getIntent() : null;
        if (launchIntent != null) {
            captureIntent(launchIntent, false);
        }
    }

    @Override
    protected void handleOnNewIntent(Intent intent) {
        super.handleOnNewIntent(intent);
        if (intent != null) {
            boolean captured = captureIntent(intent, true);
            if (captured && getActivity() != null) {
                getActivity().setIntent(intent);
            }
        }
    }

    @PluginMethod
    public void getPendingFiles(PluginCall call) {
        JSArray arr = new JSArray();
        synchronized (pendingFiles) {
            for (JSObject item : pendingFiles) {
                arr.put(item);
            }
            pendingFiles.clear();
        }
        JSObject res = new JSObject();
        res.put("files", arr);
        call.resolve(res);
    }

    private boolean captureIntent(Intent intent, boolean notify) {
        String action = intent.getAction();
        if (!Intent.ACTION_SEND.equals(action) && !Intent.ACTION_SEND_MULTIPLE.equals(action)) {
            return false;
        }

        List<Uri> uris = extractUris(intent, action);
        if (uris.isEmpty()) return false;

        List<JSObject> loaded = new ArrayList<>();
        ContentResolver resolver = getContext().getContentResolver();
        String fallbackType = intent.getType() != null ? intent.getType() : "application/octet-stream";

        for (Uri uri : uris) {
            JSObject entry = readUriToJsObject(resolver, uri, fallbackType);
            if (entry != null) {
                loaded.add(entry);
            }
        }

        if (loaded.isEmpty()) return false;

        synchronized (pendingFiles) {
            pendingFiles.addAll(loaded);
        }

        if (notify) {
            JSArray arr = new JSArray();
            for (JSObject obj : loaded) arr.put(obj);
            JSObject payload = new JSObject();
            payload.put("files", arr);
            notifyListeners("sharedFiles", payload, true);
        }

        // Prevent re-processing the same share intent on configuration changes.
        intent.setAction(Intent.ACTION_MAIN);
        return true;
    }

    private List<Uri> extractUris(Intent intent, String action) {
        List<Uri> uris = new ArrayList<>();
        if (Intent.ACTION_SEND.equals(action)) {
            Uri single = getParcelableExtraCompat(intent, Intent.EXTRA_STREAM, Uri.class);
            if (single != null) uris.add(single);
        } else {
            ArrayList<Uri> multi = getParcelableArrayListExtraCompat(intent, Intent.EXTRA_STREAM, Uri.class);
            if (multi != null) uris.addAll(multi);
        }

        if (uris.isEmpty() && intent.getClipData() != null) {
            ClipData clip = intent.getClipData();
            for (int i = 0; i < clip.getItemCount(); i++) {
                Uri u = clip.getItemAt(i).getUri();
                if (u != null) uris.add(u);
            }
        }
        return uris;
    }

    @SuppressWarnings("deprecation")
    private <T extends android.os.Parcelable> T getParcelableExtraCompat(Intent intent, String key, Class<T> clazz) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            return intent.getParcelableExtra(key, clazz);
        }
        return intent.getParcelableExtra(key);
    }

    @SuppressWarnings("deprecation")
    private <T extends android.os.Parcelable> ArrayList<T> getParcelableArrayListExtraCompat(Intent intent, String key, Class<T> clazz) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            return intent.getParcelableArrayListExtra(key, clazz);
        }
        return intent.getParcelableArrayListExtra(key);
    }

    private JSObject readUriToJsObject(ContentResolver resolver, Uri uri, String fallbackMime) {
        try (InputStream in = resolver.openInputStream(uri)) {
            if (in == null) return null;

            ByteArrayOutputStream out = new ByteArrayOutputStream();
            byte[] buf = new byte[16384];
            int total = 0;
            int n;
            while ((n = in.read(buf)) != -1) {
                total += n;
                if (total > MAX_BYTES_PER_FILE) {
                    return null;
                }
                out.write(buf, 0, n);
            }

            String mime = resolver.getType(uri);
            if (mime == null || mime.trim().isEmpty()) {
                mime = fallbackMime;
            }
            String name = queryDisplayName(resolver, uri, mime);

            JSObject obj = new JSObject();
            obj.put("name", name);
            obj.put("mimeType", mime);
            obj.put("size", total);
            obj.put("base64", Base64.encodeToString(out.toByteArray(), Base64.NO_WRAP));
            return obj;
        } catch (Exception e) {
            return null;
        }
    }

    private String queryDisplayName(ContentResolver resolver, Uri uri, String mime) {
        try (Cursor cursor = resolver.query(uri, new String[]{OpenableColumns.DISPLAY_NAME}, null, null, null)) {
            if (cursor != null && cursor.moveToFirst()) {
                int idx = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME);
                if (idx >= 0) {
                    String val = cursor.getString(idx);
                    if (val != null && !val.trim().isEmpty()) {
                        return val;
                    }
                }
            }
        } catch (Exception ignored) {
        }
        String ext = "bin";
        if (mime != null) {
            if (mime.contains("pdf")) ext = "pdf";
            else if (mime.contains("png")) ext = "png";
            else if (mime.contains("webp")) ext = "webp";
            else if (mime.contains("bmp")) ext = "bmp";
            else if (mime.contains("gif")) ext = "gif";
            else if (mime.contains("svg")) ext = "svg";
            else if (mime.contains("jpeg") || mime.contains("jpg")) ext = "jpg";
        }
        return "shared_file." + ext;
    }
}
