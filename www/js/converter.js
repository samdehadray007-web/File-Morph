// Client-side image conversion & encoding utilities (100% offline).

export const FORMAT_META = {
  jpg: { label: 'JPG', mime: 'image/jpeg', ext: 'jpg', lossy: true, alpha: false },
  jpeg: { label: 'JPG', mime: 'image/jpeg', ext: 'jpg', lossy: true, alpha: false },
  png: { label: 'PNG', mime: 'image/png', ext: 'png', lossy: false, alpha: true },
  webp: { label: 'WEBP', mime: 'image/webp', ext: 'webp', lossy: true, alpha: true },
  bmp: { label: 'BMP', mime: 'image/bmp', ext: 'bmp', lossy: false, alpha: false },
  gif: { label: 'GIF', mime: 'image/gif', ext: 'gif', lossy: false, alpha: true },
  svg: { label: 'SVG', mime: 'image/svg+xml', ext: 'svg', lossy: false, alpha: true }
};

export function normalizeFormat(format) {
  const f = String(format || '').toLowerCase().replace(/^\./, '');
  if (f === 'jpeg' || f === 'image/jpeg') return 'jpg';
  if (f === 'image/png') return 'png';
  if (f === 'image/webp') return 'webp';
  if (f === 'image/bmp' || f === 'image/x-ms-bmp') return 'bmp';
  if (f === 'image/gif') return 'gif';
  if (f === 'image/svg+xml') return 'svg';
  return f;
}

export function getExtension(filename) {
  const name = String(filename || '');
  const idx = name.lastIndexOf('.');
  return idx >= 0 ? name.slice(idx + 1).toLowerCase() : '';
}

export function stripExtension(filename) {
  const name = String(filename || 'file');
  const idx = name.lastIndexOf('.');
  return idx > 0 ? name.slice(0, idx) : name;
}

export function detectSourceFormat(file) {
  const fromMime = normalizeFormat(file?.type);
  if (fromMime && FORMAT_META[fromMime]) return fromMime;
  const fromExt = normalizeFormat(getExtension(file?.name));
  if (fromExt && FORMAT_META[fromExt]) return fromExt;
  return fromExt || 'unknown';
}

export function buildOutputName(originalName, targetExt, suffix = '') {
  const base = stripExtension(originalName).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').trim() || 'output';
  const ext = normalizeFormat(targetExt);
  return `${base}${suffix}.${ext}`;
}

export function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb < 10 ? kb.toFixed(1) : Math.round(kb)} KB`;
  const mb = kb / 1024;
  return `${mb.toFixed(2)} MB`;
}

export function formatSavedPercent(originalSize, outputSize) {
  if (!originalSize || originalSize <= 0) return 0;
  return ((originalSize - outputSize) / originalSize) * 100;
}

function parseSvgDimensions(svgText) {
  try {
    const parser = new DOMParser();
    const doc = parser.parseFromString(svgText, 'image/svg+xml');
    const svg = doc.querySelector('svg');
    if (!svg) return { width: 1024, height: 1024, text: svgText };

    const parseLen = (val) => {
      if (!val) return NaN;
      const num = parseFloat(val);
      return Number.isFinite(num) && num > 0 ? num : NaN;
    };

    let width = parseLen(svg.getAttribute('width'));
    let height = parseLen(svg.getAttribute('height'));
    const viewBoxAttr = svg.getAttribute('viewBox');

    if ((!width || !height) && viewBoxAttr) {
      const parts = viewBoxAttr.trim().split(/[\s,]+/).map(Number);
      if (parts.length === 4 && parts[2] > 0 && parts[3] > 0) {
        const vbW = parts[2];
        const vbH = parts[3];
        if (!width && !height) {
          const maxSide = 1024;
          const scale = vbW >= vbH ? maxSide / vbW : maxSide / vbH;
          width = Math.round(vbW * scale);
          height = Math.round(vbH * scale);
        } else if (!width) {
          width = Math.round((height * vbW) / vbH);
        } else {
          height = Math.round((width * vbH) / vbW);
        }
      }
    }

    if (!width || !height) {
      width = 1024;
      height = 1024;
    }

    // Clamp overly tiny or gigantic default SVGs into a sensible raster target.
    const maxDim = 4096;
    if (width > maxDim || height > maxDim) {
      const scale = Math.min(maxDim / width, maxDim / height);
      width = Math.max(1, Math.round(width * scale));
      height = Math.max(1, Math.round(height * scale));
    }

    if (!svg.getAttribute('width')) svg.setAttribute('width', String(width));
    if (!svg.getAttribute('height')) svg.setAttribute('height', String(height));
    if (!svg.getAttribute('xmlns')) svg.setAttribute('xmlns', 'http://www.w3.org/2000/svg');

    const serialized = new XMLSerializer().serializeToString(svg);
    return { width, height, text: serialized };
  } catch {
    return { width: 1024, height: 1024, text: svgText };
  }
}

function loadImageElement(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.decoding = 'async';
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('Could not decode this image file. It may be corrupted or unsupported.'));
    img.src = src;
  });
}

export async function loadImageFromFile(file) {
  const sourceFormat = detectSourceFormat(file);

  if (sourceFormat === 'svg') {
    const rawText = await file.text();
    const { width, height, text } = parseSvgDimensions(rawText);
    const svgBlob = new Blob([text], { type: 'image/svg+xml;charset=utf-8' });
    const url = URL.createObjectURL(svgBlob);
    try {
      const img = await loadImageElement(url);
      return {
        image: img,
        width: img.naturalWidth || width,
        height: img.naturalHeight || height,
        sourceFormat
      };
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  const url = URL.createObjectURL(file);
  try {
    const img = await loadImageElement(url);
    const width = img.naturalWidth || img.width;
    const height = img.naturalHeight || img.height;
    if (!width || !height) {
      throw new Error('Image reported invalid zero dimensions.');
    }
    return {
      image: img,
      width,
      height,
      sourceFormat
    };
  } finally {
    URL.revokeObjectURL(url);
  }
}

export function drawImageToCanvas(image, width, height, backgroundColor = null) {
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(width));
  canvas.height = Math.max(1, Math.round(height));
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas 2D context is unavailable.');

  if (backgroundColor) {
    ctx.fillStyle = backgroundColor;
    ctx.fillRect(0, 0, canvas.width, canvas.height);
  } else {
    ctx.clearRect(0, 0, canvas.width, canvas.height);
  }

  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
  return canvas;
}

/**
 * Spec-compliant 24-bit uncompressed Windows BMP encoder (BITMAPINFOHEADER).
 */
export function encodeBmpFromCanvas(canvas) {
  const { width, height } = canvas;
  const ctx = canvas.getContext('2d');
  const imageData = ctx.getImageData(0, 0, width, height);
  const src = imageData.data;

  const rowBytes = Math.ceil((width * 3) / 4) * 4;
  const pixelArraySize = rowBytes * height;
  const fileHeaderSize = 14;
  const infoHeaderSize = 40;
  const totalSize = fileHeaderSize + infoHeaderSize + pixelArraySize;

  const buffer = new ArrayBuffer(totalSize);
  const view = new DataView(buffer);
  const out = new Uint8Array(buffer);

  // BITMAPFILEHEADER
  view.setUint8(0, 0x42); // 'B'
  view.setUint8(1, 0x4d); // 'M'
  view.setUint32(2, totalSize, true);
  view.setUint32(6, 0, true); // reserved
  view.setUint32(10, fileHeaderSize + infoHeaderSize, true);

  // BITMAPINFOHEADER
  view.setUint32(14, infoHeaderSize, true);
  view.setInt32(18, width, true);
  view.setInt32(22, height, true); // positive = bottom-up rows
  view.setUint16(26, 1, true); // color planes
  view.setUint16(28, 24, true); // bits per pixel
  view.setUint32(30, 0, true); // BI_RGB (uncompressed)
  view.setUint32(34, pixelArraySize, true);
  view.setInt32(38, 2835, true); // ~72 DPI
  view.setInt32(42, 2835, true);
  view.setUint32(46, 0, true);
  view.setUint32(50, 0, true);

  // Bottom-up BGR rows, compositing alpha over white.
  let offsetBase = fileHeaderSize + infoHeaderSize;
  for (let y = height - 1; y >= 0; y--) {
    let rowOffset = offsetBase + (height - 1 - y) * rowBytes;
    const srcRow = y * width * 4;
    for (let x = 0; x < width; x++) {
      const i = srcRow + x * 4;
      const a = src[i + 3] / 255;
      const r = Math.round(src[i] * a + 255 * (1 - a));
      const g = Math.round(src[i + 1] * a + 255 * (1 - a));
      const b = Math.round(src[i + 2] * a + 255 * (1 - a));
      out[rowOffset++] = b;
      out[rowOffset++] = g;
      out[rowOffset++] = r;
    }
  }

  return new Blob([buffer], { type: 'image/bmp' });
}

export function canvasToBlob(canvas, targetFormat, quality = 0.92) {
  const norm = normalizeFormat(targetFormat);
  if (norm === 'bmp') {
    return Promise.resolve(encodeBmpFromCanvas(canvas));
  }

  const meta = FORMAT_META[norm];
  if (!meta) {
    return Promise.reject(new Error(`Unsupported output format: ${targetFormat}`));
  }

  const clampedQuality = Math.min(1, Math.max(0.1, Number(quality) || 0.92));

  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => {
        if (!blob) {
          reject(new Error(`Failed to encode image as ${meta.label}.`));
          return;
        }
        if (blob.type !== meta.mime) {
          reject(new Error(`${meta.label} encoding is not supported by this WebView.`));
          return;
        }
        resolve(blob);
      },
      meta.mime,
      meta.lossy ? clampedQuality : undefined
    );
  });
}

export async function convertImageFile(file, options = {}) {
  const targetFormat = normalizeFormat(options.targetFormat || 'png');
  const meta = FORMAT_META[targetFormat];
  if (!meta || targetFormat === 'gif' || targetFormat === 'svg') {
    throw new Error(`Unsupported target format: ${targetFormat}`);
  }

  const quality = Math.min(1, Math.max(0.1, Number(options.quality ?? 0.92)));
  const { image, width, height, sourceFormat } = await loadImageFromFile(file);
  const bgColor = meta.alpha ? null : (options.backgroundColor || '#ffffff');
  const canvas = drawImageToCanvas(image, width, height, bgColor);
  const blob = await canvasToBlob(canvas, targetFormat, quality);

  const originalSize = file.size;
  const outputSize = blob.size;
  const savedBytes = originalSize - outputSize;
  const savedPercent = formatSavedPercent(originalSize, outputSize);
  const largerThanInput = outputSize > originalSize;

  let warning = '';
  if (sourceFormat === 'gif') {
    warning = 'Animated GIFs are converted using their static first frame.';
  }
  if (largerThanInput && !meta.lossy) {
    const extra = `${meta.label} is lossless/uncompressed and ended up larger than the input.`;
    warning = warning ? `${warning} ${extra}` : extra;
  }

  return {
    blob,
    filename: buildOutputName(file.name, meta.ext),
    mimeType: meta.mime,
    sourceFormat: sourceFormat.toUpperCase(),
    targetFormat: meta.label,
    originalSize,
    outputSize,
    width,
    height,
    savedBytes,
    savedPercent,
    largerThanInput,
    warning
  };
}

export function triggerDownload(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}
