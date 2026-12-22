// Offline PDF <-> Image tools powered by locally vendored pdf.js, JSZip, and jsPDF.

import {
  FORMAT_META,
  normalizeFormat,
  stripExtension,
  loadImageFromFile,
  drawImageToCanvas,
  canvasToBlob
} from './converter.js';
import {
  saveExportFile,
  shareExportFile,
  openExportFile
} from './native-files.js';

export { saveExportFile, shareExportFile, openExportFile };

let pdfjsPromise = null;

async function getPdfJs() {
  if (!pdfjsPromise) {
    pdfjsPromise = import('../vendor/pdf.min.js').then((mod) => {
      const pdfjsLib = mod.default || mod;
      pdfjsLib.GlobalWorkerOptions.workerSrc = new URL(
        '../vendor/pdf.worker.min.js',
        import.meta.url
      ).href;
      return pdfjsLib;
    });
  }
  return pdfjsPromise;
}

const PDF_PRESETS = {
  standard: { label: 'Standard (~144 DPI)', scale: 1.5, quality: 0.82 },
  high: { label: 'High (~216 DPI)', scale: 2.25, quality: 0.92 }
};

export async function pdfToImages(file, options = {}, onProgress = () => {}) {
  const format = normalizeFormat(options.format || 'jpg');
  const meta = FORMAT_META[format];
  if (!meta || (format !== 'jpg' && format !== 'png' && format !== 'webp')) {
    throw new Error(`Unsupported PDF export format: ${format}`);
  }

  const presetKey = options.preset === 'high' ? 'high' : 'standard';
  const preset = PDF_PRESETS[presetKey];

  const pdfjsLib = await getPdfJs();
  const data = new Uint8Array(await file.arrayBuffer());
  const loadingTask = pdfjsLib.getDocument({ data });
  const pdf = await loadingTask.promise;

  const baseName = stripExtension(file.name);
  const pages = [];
  let totalBytes = 0;

  try {
    for (let pageNum = 1; pageNum <= pdf.numPages; pageNum++) {
      const page = await pdf.getPage(pageNum);
      const rawVp = page.getViewport({ scale: preset.scale });
      // Cap maximum rendered edge to 2600px so huge PDF pages never OOM Android WebView.
      const maxEdge = Math.max(rawVp.width, rawVp.height);
      const safeScale = maxEdge > 2600 ? preset.scale * (2600 / maxEdge) : preset.scale;
      const viewport = safeScale === preset.scale ? rawVp : page.getViewport({ scale: safeScale });

      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.floor(viewport.width));
      canvas.height = Math.max(1, Math.floor(viewport.height));
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);

      await page.render({ canvasContext: ctx, viewport }).promise;
      page.cleanup();

      const blob = await canvasToBlob(canvas, format, preset.quality);
      const outW = canvas.width;
      const outH = canvas.height;
      // Release backing bitmap immediately after encoding Blob.
      canvas.width = 0;
      canvas.height = 0;
      const padded = String(pageNum).padStart(String(pdf.numPages).length, '0');
      const filename = `${baseName}_page_${padded}.${meta.ext}`;
      const previewUrl = URL.createObjectURL(blob);

      const pageResult = {
        pageNumber: pageNum,
        blob,
        filename,
        mimeType: meta.mime,
        width: outW,
        height: outH,
        size: blob.size,
        previewUrl
      };

      pages.push(pageResult);
      totalBytes += blob.size;
      onProgress({ current: pageNum, total: pdf.numPages, pageResult });
    }
  } finally {
    await pdf.destroy();
  }

  return {
    fileName: file.name,
    baseName,
    originalSize: file.size,
    pageCount: pages.length,
    totalBytes,
    format: meta.label,
    presetLabel: preset.label,
    pages
  };
}

export async function bundlePagesAsZip(pages, baseName = 'pdf-pages') {
  const JSZip = window.JSZip;
  if (!JSZip) {
    throw new Error('JSZip library failed to load offline.');
  }

  const zip = new JSZip();
  for (const page of pages) {
    zip.file(page.filename, page.blob);
  }

  const safeBase = String(baseName || 'pdf-pages').replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').trim();
  const blob = await zip.generateAsync({
    type: 'blob',
    compression: 'DEFLATE',
    compressionOptions: { level: 6 }
  });

  return {
    blob,
    filename: `${safeBase}_pages.zip`,
    size: blob.size
  };
}

function blobToDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(new Error('Failed to read image data for PDF embedding.'));
    reader.readAsDataURL(blob);
  });
}

export async function imagesToPdf(files, options = {}, onProgress = () => {}) {
  const jspdfNs = window.jspdf;
  if (!jspdfNs || !jspdfNs.jsPDF) {
    throw new Error('jsPDF library failed to load offline.');
  }

  if (!files || files.length === 0) {
    throw new Error('Select at least one image to combine into a PDF.');
  }

  const { jsPDF } = jspdfNs;
  const pageSizeMode = options.pageSize === 'fit' ? 'fit' : 'a4';
  const marginMm = Math.max(0, Math.min(30, Number(options.marginMm ?? 10)));
  const pxToMm = 25.4 / 96;

  let doc = null;
  let totalInputSize = 0;

  for (let i = 0; i < files.length; i++) {
    const file = files[i];
    totalInputSize += file.size;

    const { image, width, height, sourceFormat } = await loadImageFromFile(file);
    const keepPng = sourceFormat === 'png';
    const canvas = drawImageToCanvas(image, width, height, keepPng ? null : '#ffffff');
    const encodedBlob = await canvasToBlob(canvas, keepPng ? 'png' : 'jpg', 0.92);
    const dataUrl = await blobToDataUrl(encodedBlob);
    const imgType = keepPng ? 'PNG' : 'JPEG';

    let pageW;
    let pageH;
    let drawX;
    let drawY;
    let drawW;
    let drawH;

    if (pageSizeMode === 'fit') {
      const contentW = Math.max(10, width * pxToMm);
      const contentH = Math.max(10, height * pxToMm);
      pageW = contentW + marginMm * 2;
      pageH = contentH + marginMm * 2;
      drawX = marginMm;
      drawY = marginMm;
      drawW = contentW;
      drawH = contentH;
    } else {
      // A4 with orientation matching each image so mixed portrait/landscape stays crisp.
      const isLandscape = width > height;
      pageW = isLandscape ? 297 : 210;
      pageH = isLandscape ? 210 : 297;
      const availW = Math.max(20, pageW - marginMm * 2);
      const availH = Math.max(20, pageH - marginMm * 2);
      const scale = Math.min(availW / width, availH / height);
      drawW = width * scale;
      drawH = height * scale;
      drawX = (pageW - drawW) / 2;
      drawY = (pageH - drawH) / 2;
    }

    const orientation = pageW > pageH ? 'landscape' : 'portrait';
    if (i === 0) {
      doc = new jsPDF({
        orientation,
        unit: 'mm',
        format: [pageW, pageH],
        compress: true
      });
    } else {
      doc.addPage([pageW, pageH], orientation);
    }

    doc.addImage(dataUrl, imgType, drawX, drawY, drawW, drawH, undefined, 'FAST');
    onProgress({ current: i + 1, total: files.length, fileName: file.name });
  }

  const blob = doc.output('blob');
  const firstBase = stripExtension(files[0].name).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').trim();
  const filename = files.length === 1 ? `${firstBase}.pdf` : `${firstBase}_merged_${files.length}.pdf`;

  return {
    blob,
    filename,
    size: blob.size,
    totalInputSize,
    pageCount: files.length
  };
}

/**
 * Renders a PDF Blob / ArrayBuffer into responsive canvas pages inside `containerEl`
 * using locally vendored pdf.js (used for the embedded web/desktop preview modal).
 */
export async function renderPdfPreview(blobOrBuffer, containerEl, options = {}) {
  const pdfjsLib = await getPdfJs();
  const buffer = blobOrBuffer instanceof Blob
    ? await blobOrBuffer.arrayBuffer()
    : blobOrBuffer;

  const data = new Uint8Array(buffer);
  const pdf = await pdfjsLib.getDocument({ data }).promise;
  const maxPages = Math.min(pdf.numPages, Number(options.maxPages || 30));
  const targetWidth = Math.max(240, Math.min(580, Number(options.targetWidth || 540)));

  containerEl.innerHTML = '';

  try {
    for (let pageNum = 1; pageNum <= maxPages; pageNum++) {
      const page = await pdf.getPage(pageNum);
      const baseViewport = page.getViewport({ scale: 1 });
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      const scale = (targetWidth / baseViewport.width) * dpr;
      const viewport = page.getViewport({ scale });

      const card = document.createElement('div');
      card.className = 'preview-page-card';

      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.floor(viewport.width));
      canvas.height = Math.max(1, Math.floor(viewport.height));

      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);

      await page.render({ canvasContext: ctx, viewport }).promise;
      page.cleanup();

      const label = document.createElement('span');
      label.className = 'preview-page-label';
      label.textContent = `Page ${pageNum} of ${pdf.numPages}`;

      card.append(canvas, label);
      containerEl.append(card);
    }

    return {
      pageCount: pdf.numPages,
      renderedPages: maxPages
    };
  } finally {
    await pdf.destroy();
  }
}

// ==================== LOSSLESS PDF PAGE TOOLS (pdf-lib) ====================

function getPdfLib() {
  if (!window.PDFLib?.PDFDocument) {
    throw new Error('pdf-lib failed to load offline. Run "npm run build" and refresh.');
  }
  return window.PDFLib;
}

/**
 * Parses a human page range string such as "1-3, 5, 7-9" into a deduplicated,
 * order-preserving 0-based page index list validated against `pageCount`.
 */
export function parsePageRange(rangeText, pageCount) {
  const raw = String(rangeText || '').trim();
  if (!raw) {
    throw new Error('Enter a page range, e.g. 1-3, 5.');
  }
  const indices = [];
  const seen = new Set();
  const parts = raw.split(',');

  for (const part of parts) {
    const token = part.trim();
    if (!token) continue;
    const match = token.match(/^(\d+)(?:\s*-\s*(\d+))?$/);
    if (!match) {
      throw new Error(`Invalid page token: "${token}". Use format like 1-3, 5.`);
    }
    const start = Number(match[1]);
    const end = match[2] ? Number(match[2]) : start;
    if (start < 1 || end < 1 || start > pageCount || end > pageCount) {
      throw new Error(`Page numbers must be between 1 and ${pageCount}.`);
    }
    const step = start <= end ? 1 : -1;
    for (let p = start; step > 0 ? p <= end : p >= end; p += step) {
      const idx = p - 1;
      if (!seen.has(idx)) {
        seen.add(idx);
        indices.push(idx);
      }
    }
  }

  if (!indices.length) {
    throw new Error('No valid pages found in that range.');
  }
  return indices;
}

/**
 * Loads lightweight thumbnails for each page of a PDF so the user can
 * rotate, reorder, remove, or extract ranges visually before saving.
 */
export async function loadPdfPagesForEditing(file, onProgress = () => {}) {
  const pdfjsLib = await getPdfJs();
  const arrayBuffer = await file.arrayBuffer();
  const pdf = await pdfjsLib.getDocument({ data: new Uint8Array(arrayBuffer.slice(0)) }).promise;
  const pages = [];

  try {
    for (let pageNum = 1; pageNum <= pdf.numPages; pageNum++) {
      const page = await pdf.getPage(pageNum);
      const baseVp = page.getViewport({ scale: 1 });
      const scale = Math.min(0.45, 160 / Math.max(baseVp.width, baseVp.height));
      const viewport = page.getViewport({ scale });

      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.floor(viewport.width));
      canvas.height = Math.max(1, Math.floor(viewport.height));
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);

      await page.render({ canvasContext: ctx, viewport }).promise;
      page.cleanup();

      const thumbBlob = await canvasToBlob(canvas, 'jpg', 0.72);
      const thumbUrl = URL.createObjectURL(thumbBlob);

      pages.push({
        pageIndex: pageNum - 1,
        originalPageNumber: pageNum,
        rotation: 0, // additional clockwise degrees: 0 | 90 | 180 | 270
        thumbUrl,
        widthPt: Math.round(baseVp.width),
        heightPt: Math.round(baseVp.height)
      });

      onProgress({ current: pageNum, total: pdf.numPages });
    }
  } finally {
    await pdf.destroy();
  }

  return {
    fileName: file.name,
    baseName: stripExtension(file.name),
    originalSize: file.size,
    pageCount: pages.length,
    arrayBuffer,
    pages
  };
}

/**
 * Produces a new vector-preserving PDF from an edited page list
 * (`[{ pageIndex, rotation }]`) using pdf-lib.
 */
export async function buildEditedPdf(sourceBuffer, pageSpecs, outputBaseName = 'edited') {
  const { PDFDocument, degrees } = getPdfLib();
  if (!pageSpecs || !pageSpecs.length) {
    throw new Error('Keep at least one page before saving the PDF.');
  }

  const srcDoc = await PDFDocument.load(sourceBuffer);
  const outDoc = await PDFDocument.create();
  const indices = pageSpecs.map((s) => s.pageIndex);
  const copied = await outDoc.copyPages(srcDoc, indices);

  copied.forEach((page, i) => {
    const extraRot = Number(pageSpecs[i].rotation || 0);
    if (extraRot !== 0) {
      const current = page.getRotation().angle || 0;
      page.setRotation(degrees((current + extraRot) % 360));
    }
    outDoc.addPage(page);
  });

  const pdfBytes = await outDoc.save();
  const blob = new Blob([pdfBytes], { type: 'application/pdf' });
  const safeBase = String(outputBaseName || 'document').replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').trim();
  const filename = `${safeBase}_edited_${pageSpecs.length}p.pdf`;

  return {
    blob,
    filename,
    size: blob.size,
    pageCount: pageSpecs.length
  };
}

/**
 * Extracts a page range (e.g. "1-2, 4") from a PDF into a new vector-preserving PDF.
 */
export async function extractPdfRange(sourceBuffer, rangeText, outputBaseName = 'document') {
  const { PDFDocument } = getPdfLib();
  const srcDoc = await PDFDocument.load(sourceBuffer);
  const total = srcDoc.getPageCount();
  const indices = parsePageRange(rangeText, total);

  const outDoc = await PDFDocument.create();
  const copied = await outDoc.copyPages(srcDoc, indices);
  for (const page of copied) {
    outDoc.addPage(page);
  }

  const pdfBytes = await outDoc.save();
  const blob = new Blob([pdfBytes], { type: 'application/pdf' });
  const safeBase = String(outputBaseName || 'document').replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').trim();
  const filename = `${safeBase}_extract_${indices.length}p.pdf`;

  return {
    blob,
    filename,
    size: blob.size,
    pageCount: indices.length,
    indices
  };
}

/**
 * Losslessly merges multiple PDF File objects into one PDF via pdf-lib.
 */
export async function mergePdfFiles(files, onProgress = () => {}) {
  const { PDFDocument } = getPdfLib();
  if (!files || files.length < 2) {
    throw new Error('Select at least 2 PDF files to merge.');
  }

  const merged = await PDFDocument.create();
  let totalInputSize = 0;

  for (let i = 0; i < files.length; i++) {
    const file = files[i];
    totalInputSize += file.size;
    const bytes = await file.arrayBuffer();
    const src = await PDFDocument.load(bytes);
    const indices = src.getPageIndices();
    const copied = await merged.copyPages(src, indices);
    for (const page of copied) {
      merged.addPage(page);
    }
    onProgress({ current: i + 1, total: files.length, fileName: file.name });
  }

  const pdfBytes = await merged.save();
  const blob = new Blob([pdfBytes], { type: 'application/pdf' });
  const firstBase = stripExtension(files[0].name).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').trim();
  const filename = `${firstBase}_merged_${files.length}pdfs.pdf`;

  return {
    blob,
    filename,
    size: blob.size,
    totalInputSize,
    pageCount: merged.getPageCount(),
    fileCount: files.length
  };
}
