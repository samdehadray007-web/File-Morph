package com.sam.filemorph;

import android.content.ActivityNotFoundException;
import android.content.ClipData;
import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.webkit.MimeTypeMap;
import androidx.core.content.FileProvider;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.File;

@CapacitorPlugin(name = "FileOpener")
public class FileOpenerPlugin extends Plugin {

    @PluginMethod
    public void open(PluginCall call) {
        String rawPath = call.getString("filePath");
        if (rawPath == null || rawPath.trim().isEmpty()) {
            call.reject("Missing filePath.", "INVALID_ARGUMENT");
            return;
        }

        String requestedMime = call.getString("contentType");
        Context context = getContext();

        try {
            Uri contentUri;
            String mimeType = requestedMime;

            if (rawPath.startsWith("content://")) {
                contentUri = Uri.parse(rawPath);
                if (mimeType == null || mimeType.trim().isEmpty()) {
                    mimeType = context.getContentResolver().getType(contentUri);
                }
            } else {
                String fsPath = rawPath.startsWith("file://") ? Uri.parse(rawPath).getPath() : rawPath;
                if (fsPath == null || fsPath.trim().isEmpty()) {
                    call.reject("Invalid file path.", "INVALID_ARGUMENT");
                    return;
                }

                File file = new File(fsPath);
                if (!file.exists()) {
                    call.reject("File not found: " + file.getName(), "FILE_NOT_FOUND");
                    return;
                }

                contentUri = FileProvider.getUriForFile(
                    context,
                    context.getPackageName() + ".fileprovider",
                    file
                );

                if (mimeType == null || mimeType.trim().isEmpty()) {
                    mimeType = resolveMimeType(file.getName());
                }
            }

            if (mimeType == null || mimeType.trim().isEmpty()) {
                mimeType = "*/*";
            }

            Intent intent = new Intent(Intent.ACTION_VIEW);
            intent.setDataAndType(contentUri, mimeType);
            intent.setClipData(ClipData.newRawUri("", contentUri));
            intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);

            context.startActivity(intent);

            JSObject result = new JSObject();
            result.put("opened", true);
            result.put("uri", contentUri.toString());
            result.put("mimeType", mimeType);
            call.resolve(result);
        } catch (ActivityNotFoundException e) {
            call.reject("No app installed to open this file type.", "NO_APP_FOUND", e);
        } catch (IllegalArgumentException e) {
            call.reject("FileProvider could not access this file path.", "URI_ERROR", e);
        } catch (Exception e) {
            call.reject(e.getLocalizedMessage() != null ? e.getLocalizedMessage() : "Unable to open file.", "OPEN_ERROR", e);
        }
    }

    private String resolveMimeType(String filename) {
        int dot = filename.lastIndexOf('.');
        if (dot >= 0 && dot < filename.length() - 1) {
            String ext = filename.substring(dot + 1).toLowerCase();
            String detected = MimeTypeMap.getSingleton().getMimeTypeFromExtension(ext);
            if (detected != null) return detected;
            if ("pdf".equals(ext)) return "application/pdf";
            if ("zip".equals(ext)) return "application/zip";
            if ("webp".equals(ext)) return "image/webp";
            if ("bmp".equals(ext)) return "image/bmp";
        }
        return "*/*";
    }
}
