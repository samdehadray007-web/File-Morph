// Native Capacitor Android save / share / open helpers with web fallbacks.

import { triggerDownload } from './converter.js';

export function isNativeAndroid() {
  const cap = window.Capacitor;
  if (!cap) return false;
  try {
    const isNative = typeof cap.isNativePlatform === 'function' ? cap.isNativePlatform() : false;
    const platform = typeof cap.getPlatform === 'function' ? cap.getPlatform() : '';
    return isNative && platform === 'android';
  } catch {
    return false;
  }
}

export function getCapacitorPlugins() {
  const plugins = window.Capacitor?.Plugins || {};
  return {
    Filesystem: plugins.Filesystem || null,
    Share: plugins.Share || null,
    FileOpener: plugins.FileOpener || null
  };
}

export function sanitizeExportFilename(name, fallbackExt = '') {
  const raw = String(name || 'filemorph_export').trim();
  // Replace whitespace and unsafe characters so Android MimeTypeMap reads extension cleanly.
  const cleaned = raw
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
    .replace(/\s+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^[._]+/, '');
  if (!cleaned) {
    return fallbackExt ? `filemorph_export.${fallbackExt}` : 'filemorph_export';
  }
  return cleaned;
}

export function inferMimeType(filename, explicitMime = '') {
  if (explicitMime) return explicitMime;
  const lower = String(filename || '').toLowerCase();
  if (lower.endsWith('.pdf')) return 'application/pdf';
  if (lower.endsWith('.zip')) return 'application/zip';
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.webp')) return 'image/webp';
  if (lower.endsWith('.bmp')) return 'image/bmp';
  if (lower.endsWith('.gif')) return 'image/gif';
  if (lower.endsWith('.svg')) return 'image/svg+xml';
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  return 'application/octet-stream';
}

export async function blobOrBufferToBase64(data) {
  if (data instanceof Blob) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onloadend = () => {
        const result = String(reader.result || '');
        const commaIdx = result.indexOf(',');
        resolve(commaIdx >= 0 ? result.slice(commaIdx + 1) : result);
      };
      reader.onerror = () => reject(new Error('Failed to encode file data as base64.'));
      reader.readAsDataURL(data);
    });
  }

  const bytes = data instanceof ArrayBuffer
    ? new Uint8Array(data)
    : ArrayBuffer.isView(data)
      ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
      : null;

  if (!bytes) {
    throw new Error('Unsupported binary input for base64 conversion.');
  }

  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const chunk = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode.apply(null, chunk);
  }
  return btoa(binary);
}

/**
 * Saves a Blob/ArrayBuffer using Capacitor Filesystem on Android
 * (preferring visible Documents/FileMorph, falling back to Cache/exports),
 * or falls back to `<a download>` on desktop/web browsers.
 */
export async function saveExportFile(blob, filename, options = {}) {
  const safeName = sanitizeExportFilename(filename);
  const mimeType = inferMimeType(safeName, options.mimeType || blob?.type);

  if (!isNativeAndroid()) {
    if (options.triggerWebDownload !== false) {
      triggerDownload(blob, safeName);
    }
    return {
      mode: 'web',
      filename: safeName,
      mimeType,
      uri: null,
      path: null,
      directory: null,
      locationLabel: 'Browser Downloads'
    };
  }

  const { Filesystem } = getCapacitorPlugins();
  if (!Filesystem) {
    throw new Error('Capacitor Filesystem plugin is not available. Run "npx cap sync android" and rebuild.');
  }

  const base64Data = await blobOrBufferToBase64(blob);
  const candidates = options.preferCache
    ? [
        { directory: 'CACHE', path: `exports/${safeName}`, label: `Cache/${safeName}` },
        { directory: 'DOCUMENTS', path: `FileMorph/${safeName}`, label: `Documents/FileMorph/${safeName}` }
      ]
    : [
        { directory: 'DOCUMENTS', path: `FileMorph/${safeName}`, label: `Documents/FileMorph/${safeName}` },
        { directory: 'CACHE', path: `exports/${safeName}`, label: `Cache/${safeName}` }
      ];

  let lastError = null;
  for (const target of candidates) {
    try {
      const writeResult = await Filesystem.writeFile({
        path: target.path,
        data: base64Data,
        directory: target.directory,
        recursive: true
      });

      let uri = writeResult?.uri || null;
      if (!uri) {
        const uriResult = await Filesystem.getUri({
          path: target.path,
          directory: target.directory
        });
        uri = uriResult?.uri || null;
      }

      if (!uri) {
        throw new Error('Filesystem did not return a file URI.');
      }

      return {
        mode: 'android',
        filename: safeName,
        mimeType,
        uri,
        path: target.path,
        directory: target.directory,
        locationLabel: target.label
      };
    } catch (err) {
      lastError = err;
    }
  }

  throw lastError || new Error(`Unable to save ${safeName} on Android storage.`);
}

async function ensureNativeUri(fileRef) {
  const { Filesystem } = getCapacitorPlugins();

  if (fileRef.uri) {
    // Verify file still exists if we also know path + directory.
    if (Filesystem && fileRef.path && fileRef.directory) {
      try {
        await Filesystem.stat({ path: fileRef.path, directory: fileRef.directory });
        return fileRef;
      } catch {
        // Fall through to re-write from blob if available.
      }
    } else {
      return fileRef;
    }
  }

  if (Filesystem && fileRef.path && fileRef.directory) {
    try {
      const res = await Filesystem.getUri({ path: fileRef.path, directory: fileRef.directory });
      if (res?.uri) {
        return { ...fileRef, uri: res.uri };
      }
    } catch {
      // Fall through.
    }
  }

  if (fileRef.blob) {
    return saveExportFile(fileRef.blob, fileRef.filename, {
      mimeType: fileRef.mimeType,
      triggerWebDownload: false
    });
  }

  throw new Error('This file is no longer available on device storage.');
}

/**
 * Shares a file via Android native Share sheet (FileProvider content:// URI
 * handled by @capacitor/share from the file:// URI), or Web Share API / download fallback.
 */
export async function shareExportFile(fileRef) {
  const safeName = sanitizeExportFilename(fileRef.filename);
  const mimeType = inferMimeType(safeName, fileRef.mimeType || fileRef.blob?.type);

  if (!isNativeAndroid()) {
    if (fileRef.blob && typeof navigator.share === 'function') {
      try {
        const shareObj = new File([fileRef.blob], safeName, { type: mimeType });
        if (!navigator.canShare || navigator.canShare({ files: [shareObj] })) {
          await navigator.share({
            title: fileRef.title || safeName,
            files: [shareObj]
          });
          return { shared: true, mode: 'web-share' };
        }
      } catch (err) {
        if (err?.name === 'AbortError') {
          return { shared: false, canceled: true, mode: 'web-share' };
        }
      }
    }
    if (fileRef.blob) {
      triggerDownload(fileRef.blob, safeName);
      return { shared: false, downloaded: true, mode: 'web-download' };
    }
    throw new Error('No file data available to share.');
  }

  const { Share } = getCapacitorPlugins();
  if (!Share) {
    throw new Error('Capacitor Share plugin is not available. Run "npx cap sync android" and rebuild.');
  }

  const resolved = await ensureNativeUri({ ...fileRef, filename: safeName, mimeType });

  try {
    await Share.share({
      title: fileRef.title || safeName,
      text: fileRef.text || `Exported by FileMorph: ${safeName}`,
      files: [resolved.uri],
      dialogTitle: `Save or share ${safeName}`
    });
    return { shared: true, mode: 'android', exported: resolved };
  } catch (err) {
    const msg = String(err?.message || '').toLowerCase();
    if (msg.includes('cancel')) {
      return { shared: false, canceled: true, mode: 'android', exported: resolved };
    }
    throw err;
  }
}

/**
 * Opens a PDF or exported file with a native Android viewer (via FileOpenerPlugin + FileProvider).
 * Gracefully falls back to the Share sheet if no viewer app is installed.
 * On web/desktop, delegates to `onWebPreview`.
 */
export async function openExportFile(fileRef, onWebPreview) {
  const safeName = sanitizeExportFilename(fileRef.filename);
  const mimeType = inferMimeType(safeName, fileRef.mimeType || fileRef.blob?.type);

  if (!isNativeAndroid()) {
    if (typeof onWebPreview === 'function') {
      await onWebPreview({ ...fileRef, filename: safeName, mimeType });
      return { opened: true, mode: 'web-preview' };
    }
    if (fileRef.blob) {
      triggerDownload(fileRef.blob, safeName);
      return { opened: false, downloaded: true, mode: 'web-download' };
    }
    throw new Error('Preview is unavailable for this item.');
  }

  const resolved = await ensureNativeUri({ ...fileRef, filename: safeName, mimeType });
  const { FileOpener } = getCapacitorPlugins();

  if (!FileOpener) {
    // Fallback straight to Share sheet if native FileOpener isn't registered.
    await shareExportFile({ ...resolved, filename: safeName, mimeType });
    return { opened: false, fallback: 'share', reason: 'NO_OPENER_PLUGIN', exported: resolved };
  }

  try {
    await FileOpener.open({
      filePath: resolved.uri,
      contentType: mimeType,
      title: safeName
    });
    return { opened: true, mode: 'android-native', exported: resolved };
  } catch (err) {
    const code = String(err?.code || '');
    const msg = String(err?.message || '').toLowerCase();
    const noApp = code === 'NO_APP_FOUND' || msg.includes('no app installed') || msg.includes('activity not found');

    if (noApp) {
      await shareExportFile({
        ...resolved,
        filename: safeName,
        mimeType,
        text: `No PDF viewer found on device. Share or save ${safeName}:`
      });
      return { opened: false, fallback: 'share', reason: 'NO_APP_FOUND', exported: resolved };
    }

    throw err;
  }
}
