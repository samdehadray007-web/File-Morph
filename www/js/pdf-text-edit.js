// Bounded, layout-safe PDF Text Edit engine powered by locally vendored pdf.js + pdf-lib.
// - Extracts selectable text spans with PDF transforms & bounding boxes via pdf.js
// - Warns clearly if a PDF is scanned/image-only or uses subsetted/embedded fonts
// - Validates WinAnsi glyph encodability before redrawing with pdf-lib standard fonts
// - Covers original span bbox with background fill and redraws matched-size text (shrink-to-fit safe)

import { stripExtension } from './converter.js';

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

function getPdfLib() {
  if (!window.PDFLib?.PDFDocument) {
    throw new Error('pdf-lib failed to load offline. Run "npm run build" and refresh.');
  }
  return window.PDFLib;
}

/**
 * Checks whether every character in `text` can be encoded in WinAnsi (standard pdf-lib fonts).
 * Returns array of unsupported characters (empty if safe).
 */
export function findUnsupportedWinAnsiChars(text) {
  const unsupported = new Set();
  const str = String(text || '');
  // WinAnsi printable coverage: ASCII 0x20..0x7E, Latin-1 0xA0..0xFF, plus common CP1252 punctuation.
  const cp1252Extras = new Set([
    0x20ac, 0x201a, 0x0192, 0x201e, 0x2026, 0x2020, 0x2021, 0x02c6,
    0x2030, 0x0160, 0x2039, 0x0152, 0x017d, 0x2018, 0x2019, 0x201c,
    0x201d, 0x2022, 0x2013, 0x2014, 0x02dc, 0x2122, 0x0161, 0x203a,
    0x0153, 0x017e, 0x0178
  ]);

  for (const ch of str) {
    const code = ch.codePointAt(0);
    if (code === 0x09 || code === 0x0a || code === 0x0d) continue;
    if ((code >= 0x20 && code <= 0x7e) || (code >= 0xa0 && code <= 0xff) || cp1252Extras.has(code)) {
      continue;
    }
    unsupported.add(ch);
  }
  return Array.from(unsupported);
}

/**
 * Maps pdf.js font metadata to the closest pdf-lib StandardFont key.
 */
function detectFontMatch(rawFontName, styleObj) {
  const combined = `${rawFontName || ''} ${styleObj?.fontFamily || ''}`.toLowerCase();
  // Subsetted fonts typically look like "ABCDEF+Roboto-Regular" or "g_d0_f1"
  const isSubsetted = /^[a-z]{6}\+/.test(String(rawFontName || '').toLowerCase())
    || /^g_d\d+_f\d+/.test(String(rawFontName || '').toLowerCase());

  const isBold = /bold|black|heavy|semibold|demi/.test(combined);
  const isItalic = /italic|oblique/.test(combined);
  const isMono = /mono|courier|consolas|menlo/.test(combined);
  const isSerif = !isMono && /times|serif|georgia|garamond|cambria|palatino/.test(combined);

  let standardKey = 'Helvetica';
  let label = 'Helvetica';
  if (isMono) {
    if (isBold && isItalic) { standardKey = 'CourierBoldOblique'; label = 'Courier Bold Oblique'; }
    else if (isBold) { standardKey = 'CourierBold'; label = 'Courier Bold'; }
    else if (isItalic) { standardKey = 'CourierOblique'; label = 'Courier Oblique'; }
    else { standardKey = 'Courier'; label = 'Courier'; }
  } else if (isSerif) {
    if (isBold && isItalic) { standardKey = 'TimesRomanBoldItalic'; label = 'Times Bold Italic'; }
    else if (isBold) { standardKey = 'TimesRomanBold'; label = 'Times Bold'; }
    else if (isItalic) { standardKey = 'TimesRomanItalic'; label = 'Times Italic'; }
    else { standardKey = 'TimesRoman'; label = 'Times Roman'; }
  } else {
    if (isBold && isItalic) { standardKey = 'HelveticaBoldOblique'; label = 'Helvetica Bold Oblique'; }
    else if (isBold) { standardKey = 'HelveticaBold'; label = 'Helvetica Bold'; }
    else if (isItalic) { standardKey = 'HelveticaOblique'; label = 'Helvetica Oblique'; }
    else { standardKey = 'Helvetica'; label = 'Helvetica'; }
  }

  return {
    standardKey,
    label,
    isSubsetted
  };
}

/**
 * Samples median RGB color right around a span's corners on the rendered canvas
 * so the cover patch blends cleanly into tinted or cream paper backgrounds.
 */
function sampleBackgroundHex(ctx, canvasW, canvasH, x, y, w, h) {
  const pts = [
    [Math.max(0, Math.round(x - 2)), Math.max(0, Math.round(y + h / 2))],
    [Math.min(canvasW - 1, Math.round(x + w + 2)), Math.max(0, Math.round(y + h / 2))],
    [Math.min(canvasW - 1, Math.max(0, Math.round(x + w / 2))), Math.max(0, Math.round(y - 2))],
    [Math.min(canvasW - 1, Math.max(0, Math.round(x + w / 2))), Math.min(canvasH - 1, Math.round(y + h + 2))]
  ];
  let r = 0, g = 0, b = 0, n = 0;
  for (const [px, py] of pts) {
    try {
      const data = ctx.getImageData(px, py, 1, 1).data;
      r += data[0];
      g += data[1];
      b += data[2];
      n++;
    } catch {}
  }
  if (!n) return '#ffffff';
  const toHex = (v) => Math.round(v / n).toString(16).padStart(2, '0');
  return `#${toHex(r)}${toHex(g)}${toHex(b)}`;
}

function hexToPdfRgb(hex, rgbFn) {
  const clean = String(hex || '#ffffff').replace('#', '');
  if (clean.length !== 6) return rgbFn(1, 1, 1);
  const r = parseInt(clean.slice(0, 2), 16) / 255;
  const g = parseInt(clean.slice(2, 4), 16) / 255;
  const b = parseInt(clean.slice(4, 6), 16) / 255;
  return rgbFn(
    Number.isFinite(r) ? r : 1,
    Number.isFinite(g) ? g : 1,
    Number.isFinite(b) ? b : 1
  );
}

/**
 * Loads a PDF file for bounded text editing: returns page count, arrayBuffer, and metadata.
 */
export async function openPdfForTextEdit(file) {
  const pdfjsLib = await getPdfJs();
  const arrayBuffer = await file.arrayBuffer();
  const pdf = await pdfjsLib.getDocument({ data: new Uint8Array(arrayBuffer.slice(0)) }).promise;
  try {
    return {
      fileName: file.name,
      baseName: stripExtension(file.name),
      originalSize: file.size,
      pageCount: pdf.numPages,
      arrayBuffer
    };
  } finally {
    await pdf.destroy();
  }
}

/**
 * Renders a single PDF page onto `canvas` and extracts selectable text spans with
 * both PDF coordinates (for pdf-lib drawing) and normalized viewport boxes (for overlay taps).
 */
export async function loadPdfPageTextSpans(arrayBuffer, pageNumber, canvas, targetWidth = 520) {
  const pdfjsLib = await getPdfJs();
  const pdf = await pdfjsLib.getDocument({ data: new Uint8Array(arrayBuffer.slice(0)) }).promise;

  try {
    const page = await pdf.getPage(pageNumber);
    const baseVp = page.getViewport({ scale: 1 });
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const scale = (Math.max(260, targetWidth) / baseVp.width) * dpr;
    const viewport = page.getViewport({ scale });

    canvas.width = Math.max(1, Math.floor(viewport.width));
    canvas.height = Math.max(1, Math.floor(viewport.height));
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    await page.render({ canvasContext: ctx, viewport }).promise;

    const textContent = await page.getTextContent({ includeMarkedContent: false });
    const styles = textContent.styles || {};
    const spans = [];
    let hasSubsettedFonts = false;
    let rotatedSkipped = 0;

    for (let i = 0; i < textContent.items.length; i++) {
      const item = textContent.items[i];
      if (!item || typeof item.str !== 'string' || item.str.trim() === '') continue;

      const t = item.transform || [1, 0, 0, 1, 0, 0];
      const [a, b, c, d, tx, ty] = t;
      const fontSize = Math.max(5, Math.hypot(a, b) || Math.hypot(c, d) || 11);
      const isRotated = Math.abs(b) > 0.25 || Math.abs(c) > 0.25;
      if (isRotated) {
        rotatedSkipped++;
        continue; // Keep v1 layout-safe for horizontal editable text spans.
      }

      const pdfW = Math.max(6, Number(item.width || item.str.length * fontSize * 0.52));
      const pdfH = Math.max(fontSize, Number(item.height || fontSize));

      // Transform PDF coordinates into rendered canvas pixels.
      const vt = pdfjsLib.Util.transform(viewport.transform, t);
      const vx = vt[4];
      const vyBaseline = vt[5];
      const vHeight = Math.max(6, Math.hypot(vt[2], vt[3]) || pdfH * scale);
      const vWidth = Math.max(8, pdfW * scale);
      const vTop = vyBaseline - vHeight * 0.86;
      const bgHex = sampleBackgroundHex(ctx, canvas.width, canvas.height, vx, vTop, vWidth, vHeight);

      const fontInfo = detectFontMatch(item.fontName, styles[item.fontName]);
      if (fontInfo.isSubsetted) hasSubsettedFonts = true;

      spans.push({
        id: `p${pageNumber}-s${i}`,
        pageIndex: pageNumber - 1,
        originalText: item.str,
        text: item.str,
        fontName: item.fontName || '',
        fontKey: fontInfo.standardKey,
        fontLabel: fontInfo.label,
        isSubsetted: fontInfo.isSubsetted,
        bgColor: bgHex,
        textColor: '#111827',
        // PDF coordinate space (origin bottom-left, points)
        pdfX: tx,
        pdfY: ty,
        pdfW,
        pdfH,
        fontSizePt: Number(fontSize.toFixed(1)),
        sizeDeltaPt: 0,
        // Normalized [0..1] box relative to rendered canvas for responsive tap overlays
        normBox: {
          x: Math.max(0, Math.min(1, vx / canvas.width)),
          y: Math.max(0, Math.min(1, vTop / canvas.height)),
          w: Math.max(0.01, Math.min(1, vWidth / canvas.width)),
          h: Math.max(0.01, Math.min(1, vHeight / canvas.height))
        }
      });
    }

    page.cleanup();

    return {
      pageNumber,
      pageCount: pdf.numPages,
      widthPt: Math.round(baseVp.width),
      heightPt: Math.round(baseVp.height),
      spans,
      isScannedLike: spans.length === 0,
      hasSubsettedFonts,
      rotatedSkipped
    };
  } finally {
    await pdf.destroy();
  }
}

/**
 * Applies all user-modified spans onto a copy of `sourceBuffer` using pdf-lib,
 * covering each original bbox with its matched background fill and redrawing
 * replacement text (auto-shrinking slightly if wider than the original span bbox).
 */
export async function applyPdfTextEdits(sourceBuffer, modifiedSpans, baseName = 'document') {
  const { PDFDocument, StandardFonts, rgb } = getPdfLib();

  if (!modifiedSpans || !modifiedSpans.length) {
    throw new Error('Edit at least one text span before saving.');
  }

  // Validate glyph safety up front before modifying the document.
  const badGlyphs = new Set();
  for (const span of modifiedSpans) {
    for (const ch of findUnsupportedWinAnsiChars(span.text)) {
      badGlyphs.add(ch);
    }
  }
  if (badGlyphs.size > 0) {
    const sample = Array.from(badGlyphs).slice(0, 6).join(' ');
    throw new Error(
      `Unsupported glyph(s) for standard PDF fallback fonts: ${sample}. Use basic Latin characters.`
    );
  }

  const pdfDoc = await PDFDocument.load(sourceBuffer);
  const pages = pdfDoc.getPages();
  const fontCache = new Map();

  async function getEmbeddedFont(key) {
    if (!fontCache.has(key)) {
      const enumVal = StandardFonts[key] || StandardFonts.Helvetica;
      fontCache.set(key, await pdfDoc.embedFont(enumVal));
    }
    return fontCache.get(key);
  }

  let appliedCount = 0;
  let subsetFallbackCount = 0;

  for (const span of modifiedSpans) {
    const page = pages[span.pageIndex];
    if (!page) continue;

    if (span.isSubsetted) subsetFallbackCount++;
    const font = await getEmbeddedFont(span.fontKey);
    const padX = 1.2;
    const descent = span.fontSizePt * 0.24;
    const ascent = span.fontSizePt * 0.9;

    // 1. Cover original span bbox with matched background color patch.
    page.drawRectangle({
      x: Math.max(0, span.pdfX - padX),
      y: span.pdfY - descent,
      width: span.pdfW + padX * 2,
      height: ascent + descent + 1,
      color: hexToPdfRgb(span.bgColor || '#ffffff', rgb),
      borderWidth: 0
    });

    // 2. Redraw replacement text if non-empty, shrink-to-fit inside bbox width if wider.
    const nextText = String(span.text ?? '');
    if (nextText.length > 0) {
      let drawSize = Math.max(5, span.fontSizePt + Number(span.sizeDeltaPt || 0));
      const measured = font.widthOfTextAtSize(nextText, drawSize);
      const maxAllowWidth = span.pdfW * 1.18 + 6;
      if (measured > maxAllowWidth && measured > 0) {
        drawSize = Math.max(5, drawSize * (maxAllowWidth / measured));
      }

      page.drawText(nextText, {
        x: span.pdfX,
        y: span.pdfY,
        size: drawSize,
        font,
        color: hexToPdfRgb(span.textColor || '#111827', rgb)
      });
    }

    appliedCount++;
  }

  const pdfBytes = await pdfDoc.save();
  const blob = new Blob([pdfBytes], { type: 'application/pdf' });
  const safeBase = String(baseName || 'document').replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').trim();
  const filename = `${safeBase}_text_edited.pdf`;

  return {
    blob,
    filename,
    size: blob.size,
    pageCount: pdfDoc.getPageCount(),
    appliedCount,
    subsetFallbackCount
  };
}
