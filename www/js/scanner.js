// Offline Document Scanner:
// - 4-corner perspective warp (3x3 homography + bilinear sampling)
// - Auto-corner detection (grayscale -> 3x3 Gaussian blur -> Sobel edges -> convex hull -> 4-point quad scoring)
// - 6 Scan presets including Sauvola local adaptive Magic B&W and illumination-normalized Document Clean
// - Capacitor native ML Kit Document Scanner bridge hook (with seamless JS fallback)

import { canvasToBlob, drawImageToCanvas, loadImageFromFile } from './converter.js';

export const SCAN_PRESETS = [
  { id: 'original', label: 'Original' },
  { id: 'clean', label: 'Doc Clean' },
  { id: 'grayscale', label: 'Grayscale' },
  { id: 'contrast', label: 'High Contrast' },
  { id: 'bw', label: 'Magic B&W' },
  { id: 'photo', label: 'Photo' }
];

// Lazy offline Web Worker with transferable buffers & reusable typed-array scratch memory.
let _imageWorker = null;
let _workerDisabled = false;
let _workerReqId = 1;
const _workerPending = new Map();

function getImageWorker() {
  if (_workerDisabled || typeof Worker === 'undefined') return null;
  if (!_imageWorker) {
    try {
      _imageWorker = new Worker(new URL('./image-worker.js', import.meta.url));
      _imageWorker.onmessage = (event) => {
        const { id, ok, result, error } = event.data || {};
        const pending = _workerPending.get(id);
        if (!pending) return;
        _workerPending.delete(id);
        if (ok) pending.resolve(result);
        else pending.reject(new Error(error || 'Worker task failed'));
      };
      _imageWorker.onerror = () => {
        _workerDisabled = true;
        for (const [, p] of _workerPending) p.reject(new Error('Worker unavailable'));
        _workerPending.clear();
        try { _imageWorker?.terminate(); } catch {}
        _imageWorker = null;
      };
    } catch {
      _workerDisabled = true;
      return null;
    }
  }
  return _imageWorker;
}

function runWorkerTask(task, payload, transfer = []) {
  const worker = getImageWorker();
  if (!worker) return Promise.reject(new Error('Worker unavailable'));
  return new Promise((resolve, reject) => {
    const id = _workerReqId++;
    _workerPending.set(id, { resolve, reject });
    worker.postMessage({ id, task, payload }, transfer);
  });
}

/**
 * Worker-offloaded auto-corner detection (falls back to main thread if Worker fails).
 */
export async function detectAutoBoundsAsync(sourceCanvas) {
  const maxSample = 220;
  const scale = Math.min(1, maxSample / Math.max(sourceCanvas.width, sourceCanvas.height));
  const sw = Math.max(32, Math.round(sourceCanvas.width * scale));
  const sh = Math.max(32, Math.round(sourceCanvas.height * scale));
  const tmp = document.createElement('canvas');
  tmp.width = sw;
  tmp.height = sh;
  tmp.getContext('2d', { willReadFrequently: true }).drawImage(sourceCanvas, 0, 0, sw, sh);
  const imgData = tmp.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, sw, sh);
  tmp.width = 0;
  tmp.height = 0;

  try {
    const res = await runWorkerTask(
      'detectBounds',
      { buffer: imgData.data.buffer, width: sw, height: sh },
      [imgData.data.buffer]
    );
    return Array.isArray(res?.corners) ? res.corners : defaultCorners(0.08);
  } catch {
    return detectAutoBounds(sourceCanvas);
  }
}

/**
 * Worker-offloaded scan preset pass (Sauvola Magic B&W, Doc Clean, Contrast, Grayscale, Photo).
 * Falls back cleanly to synchronous `applyScanPreset` if Worker is unavailable.
 */
export async function applyScanPresetAsync(inputCanvas, preset = 'original') {
  if (preset === 'original') {
    const copy = document.createElement('canvas');
    copy.width = inputCanvas.width;
    copy.height = inputCanvas.height;
    copy.getContext('2d').drawImage(inputCanvas, 0, 0);
    return copy;
  }
  const w = inputCanvas.width;
  const h = inputCanvas.height;
  const imgData = inputCanvas.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, w, h);

  try {
    const res = await runWorkerTask(
      'applyPreset',
      { buffer: imgData.data.buffer, width: w, height: h, preset },
      [imgData.data.buffer]
    );
    const out = document.createElement('canvas');
    out.width = w;
    out.height = h;
    out.getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(res.buffer), w, h), 0, 0);
    return out;
  } catch {
    return applyScanPreset(inputCanvas, preset);
  }
}

/**
 * Checks if an optional native ML Kit Document Scanner Capacitor plugin is registered and available.
 * If available, callers can invoke `tryNativeDocumentScan()`; otherwise falls back to JS capture + warp.
 */
export async function checkNativeScannerAvailable() {
  const cap = window.Capacitor;
  const plugin = cap?.Plugins?.DocumentScanner;
  if (!cap?.isNativePlatform?.() || cap?.getPlatform?.() !== 'android' || !plugin?.isAvailable) {
    return { available: false, provider: 'js-fallback' };
  }
  try {
    const res = await plugin.isAvailable();
    return {
      available: Boolean(res?.available),
      provider: res?.provider || (res?.available ? 'mlkit' : 'js-fallback'),
      reason: res?.reason || ''
    };
  } catch {
    return { available: false, provider: 'js-fallback' };
  }
}

/**
 * Attempts to launch the native Android ML Kit Document Scanner when available.
 * Returns `{ handled: true, files: File[] }` or `{ handled: false, reason }`.
 */
export async function tryNativeDocumentScan(options = {}) {
  const status = await checkNativeScannerAvailable();
  if (!status.available) {
    return { handled: false, reason: status.reason || 'ML Kit scanner not installed' };
  }
  try {
    const plugin = window.Capacitor.Plugins.DocumentScanner;
    const res = await plugin.scan({ pageLimit: Number(options.pageLimit || 10) });
    if (res?.canceled) {
      return { handled: true, canceled: true, files: [] };
    }
    const pages = Array.isArray(res?.pages) ? res.pages : [];
    const files = [];
    for (let i = 0; i < pages.length; i++) {
      const p = pages[i];
      if (!p?.base64) continue;
      const bin = atob(p.base64);
      const bytes = new Uint8Array(bin.length);
      for (let j = 0; j < bin.length; j++) bytes[j] = bin.charCodeAt(j);
      const mime = p.mimeType || 'image/jpeg';
      const ext = mime.includes('png') ? 'png' : 'jpg';
      files.push(new File([bytes], `mlkit_scan_${i + 1}.${ext}`, { type: mime }));
    }
    return { handled: true, provider: 'mlkit', files };
  } catch (err) {
    return { handled: false, reason: err?.message || 'Native scanner unavailable' };
  }
}

/**
 * Default inset corners in normalized [0..1] image coordinates (TL, TR, BR, BL).
 */
export function defaultCorners(inset = 0.08) {
  const m = Math.min(0.25, Math.max(0.02, inset));
  return [
    { x: m, y: m },
    { x: 1 - m, y: m },
    { x: 1 - m, y: 1 - m },
    { x: m, y: 1 - m }
  ];
}

/**
 * Rotates an image canvas by 90-degree clockwise steps.
 */
export function rotateCanvas90(sourceCanvas, turns = 1) {
  const norm = ((turns % 4) + 4) % 4;
  if (norm === 0) return sourceCanvas;
  const out = document.createElement('canvas');
  if (norm === 1 || norm === 3) {
    out.width = sourceCanvas.height;
    out.height = sourceCanvas.width;
  } else {
    out.width = sourceCanvas.width;
    out.height = sourceCanvas.height;
  }
  const ctx = out.getContext('2d');
  ctx.translate(out.width / 2, out.height / 2);
  ctx.rotate((norm * Math.PI) / 2);
  ctx.drawImage(sourceCanvas, -sourceCanvas.width / 2, -sourceCanvas.height / 2);
  return out;
}

/**
 * Loads an image file onto a capped working canvas (preserving aspect ratio).
 */
export async function loadScanSource(file, maxEdge = 1800) {
  const { image, width, height } = await loadImageFromFile(file);
  const scale = Math.min(1, maxEdge / Math.max(width, height));
  const w = Math.max(1, Math.round(width * scale));
  const h = Math.max(1, Math.round(height * scale));
  const canvas = drawImageToCanvas(image, w, h, '#ffffff');
  return {
    canvas,
    width: w,
    height: h,
    originalName: file.name || 'scan.jpg'
  };
}

// ==================== AUTO CORNER DETECTION (Blur -> Sobel -> Hull -> Quad Scoring) ====================

function cross2d(o, a, b) {
  return (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
}

/**
 * Andrew's monotone chain convex hull in CCW order.
 */
function convexHull(points) {
  if (points.length <= 3) return points.slice();
  const sorted = points.slice().sort((a, b) => (a.x !== b.x ? a.x - b.x : a.y - b.y));
  const lower = [];
  for (const p of sorted) {
    while (lower.length >= 2 && cross2d(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) {
      lower.pop();
    }
    lower.push(p);
  }
  const upper = [];
  for (let i = sorted.length - 1; i >= 0; i--) {
    const p = sorted[i];
    while (upper.length >= 2 && cross2d(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) {
      upper.pop();
    }
    upper.push(p);
  }
  lower.pop();
  upper.pop();
  return lower.concat(upper);
}

/**
 * Orders 4 points strictly clockwise starting at top-left (TL, TR, BR, BL).
 */
function orderQuadCorners(pts) {
  const cx = pts.reduce((s, p) => s + p.x, 0) / 4;
  const cy = pts.reduce((s, p) => s + p.y, 0) / 4;
  const sorted = pts.slice().sort((a, b) => Math.atan2(a.y - cy, a.x - cx) - Math.atan2(b.y - cy, b.x - cx));
  // Rotate so TL (smallest x+y) is index 0.
  let tlIdx = 0;
  let minSum = Infinity;
  for (let i = 0; i < 4; i++) {
    const sum = sorted[i].x + sorted[i].y;
    if (sum < minSum) {
      minSum = sum;
      tlIdx = i;
    }
  }
  return [
    sorted[tlIdx],
    sorted[(tlIdx + 1) % 4],
    sorted[(tlIdx + 2) % 4],
    sorted[(tlIdx + 3) % 4]
  ];
}

function quadArea(pts) {
  let area = 0;
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % pts.length];
    area += a.x * b.y - b.x * a.y;
  }
  return Math.abs(area) * 0.5;
}

/**
 * Measures average Sobel edge magnitude near a quad's 4 line segments.
 */
function scoreEdgeSupport(quad, edgeMap, w, h) {
  let support = 0;
  let total = 0;
  for (let i = 0; i < 4; i++) {
    const a = quad[i];
    const b = quad[(i + 1) % 4];
    const steps = Math.max(8, Math.round(Math.hypot(b.x - a.x, b.y - a.y) / 2));
    for (let s = 1; s < steps; s++) {
      const t = s / steps;
      const px = Math.round(a.x + (b.x - a.x) * t);
      const py = Math.round(a.y + (b.y - a.y) * t);
      // Sample max in 3x3 neighborhood so minor curve/blur doesn't penalize real borders.
      let localMax = 0;
      for (let dy = -1; dy <= 1; dy++) {
        const ny = py + dy;
        if (ny < 0 || ny >= h) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const nx = px + dx;
          if (nx < 0 || nx >= w) continue;
          const v = edgeMap[ny * w + nx];
          if (v > localMax) localMax = v;
        }
      }
      support += localMax;
      total++;
    }
  }
  return total > 0 ? support / total : 0;
}

/**
 * Returns 0..1 score for how close a quad's 4 interior angles are to 90 degrees.
 */
function scoreRectangularity(quad) {
  let errSum = 0;
  for (let i = 0; i < 4; i++) {
    const prev = quad[(i + 3) % 4];
    const curr = quad[i];
    const next = quad[(i + 1) % 4];
    const v1x = prev.x - curr.x;
    const v1y = prev.y - curr.y;
    const v2x = next.x - curr.x;
    const v2y = next.y - curr.y;
    const m1 = Math.hypot(v1x, v1y);
    const m2 = Math.hypot(v2x, v2y);
    if (m1 < 1e-4 || m2 < 1e-4) return 0;
    const cos = Math.abs((v1x * v2x + v1y * v2y) / (m1 * m2));
    if (cos > 0.78) return 0; // Reject overly acute/obtuse slivers (<38 deg).
    errSum += cos;
  }
  return Math.max(0, 1 - errSum / 2.2);
}

/**
 * Reduces a dense convex hull polygon to at most `maxVerts` salient vertices
 * by iteratively removing the point with minimum perpendicular triangle area.
 */
function simplifyHull(hull, maxVerts = 14) {
  const pts = hull.slice();
  while (pts.length > maxVerts) {
    let minArea = Infinity;
    let dropIdx = 0;
    for (let i = 0; i < pts.length; i++) {
      const a = pts[(i + pts.length - 1) % pts.length];
      const b = pts[i];
      const c = pts[(i + 1) % pts.length];
      const area = Math.abs(cross2d(a, b, c)) * 0.5;
      if (area < minArea) {
        minArea = area;
        dropIdx = i;
      }
    }
    pts.splice(dropIdx, 1);
  }
  return pts;
}

/**
 * Quad-contour / edge-scoring auto corner detector:
 * Grayscale -> 3x3 Gaussian blur -> Sobel edge map -> adaptive threshold ->
 * convex hull -> simplified salient vertices -> best-scoring 4-point convex quad.
 */
export function detectAutoBounds(sourceCanvas) {
  const maxSample = 220;
  const scale = Math.min(1, maxSample / Math.max(sourceCanvas.width, sourceCanvas.height));
  const sw = Math.max(32, Math.round(sourceCanvas.width * scale));
  const sh = Math.max(32, Math.round(sourceCanvas.height * scale));

  const tmp = document.createElement('canvas');
  tmp.width = sw;
  tmp.height = sh;
  const ctx = tmp.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(sourceCanvas, 0, 0, sw, sh);
  const { data } = ctx.getImageData(0, 0, sw, sh);

  // 1. Grayscale
  const gray = new Float32Array(sw * sh);
  for (let i = 0; i < sw * sh; i++) {
    const p = i * 4;
    gray[i] = 0.299 * data[p] + 0.587 * data[p + 1] + 0.114 * data[p + 2];
  }

  // 2. 3x3 Gaussian blur ([1,2,1; 2,4,2; 1,2,1] / 16)
  const blur = new Float32Array(sw * sh);
  for (let y = 1; y < sh - 1; y++) {
    const r = y * sw;
    for (let x = 1; x < sw - 1; x++) {
      const i = r + x;
      blur[i] = (
        gray[i - sw - 1] + 2 * gray[i - sw] + gray[i - sw + 1] +
        2 * gray[i - 1] + 4 * gray[i] + 2 * gray[i + 1] +
        gray[i + sw - 1] + 2 * gray[i + sw] + gray[i + sw + 1]
      ) / 16;
    }
  }

  // 3. Sobel edge magnitude + stats for adaptive threshold
  const edge = new Float32Array(sw * sh);
  let sum = 0;
  let sumSq = 0;
  let count = 0;
  let maxMag = 1;

  for (let y = 2; y < sh - 2; y++) {
    const r = y * sw;
    for (let x = 2; x < sw - 2; x++) {
      const i = r + x;
      const gx =
        -blur[i - sw - 1] + blur[i - sw + 1] -
        2 * blur[i - 1] + 2 * blur[i + 1] -
        blur[i + sw - 1] + blur[i + sw + 1];
      const gy =
        -blur[i - sw - 1] - 2 * blur[i - sw] - blur[i - sw + 1] +
        blur[i + sw - 1] + 2 * blur[i + sw] + blur[i + sw + 1];
      const mag = Math.hypot(gx, gy);
      edge[i] = mag;
      if (mag > maxMag) maxMag = mag;
      sum += mag;
      sumSq += mag * mag;
      count++;
    }
  }

  // Normalize edge map to 0..1 for scoring
  for (let i = 0; i < edge.length; i++) {
    edge[i] /= maxMag;
  }

  const mean = sum / Math.max(1, count);
  const std = Math.sqrt(Math.max(0, sumSq / Math.max(1, count) - mean * mean));
  const thresh = Math.min(0.65, Math.max(0.16, (mean + std * 1.15) / maxMag));

  // Border luminance reference to detect bright paper on darker desks too.
  let borderSum = 0;
  let borderCount = 0;
  for (let x = 0; x < sw; x++) {
    borderSum += gray[x] + gray[(sh - 1) * sw + x];
    borderCount += 2;
  }
  for (let y = 1; y < sh - 1; y++) {
    borderSum += gray[y * sw] + gray[y * sw + sw - 1];
    borderCount += 2;
  }
  const borderMean = borderSum / Math.max(1, borderCount);

  // 4. Candidate boundary points (strong Sobel edges, or bright paper edges vs dark border)
  const candidates = [];
  const marginX = Math.max(2, Math.round(sw * 0.02));
  const marginY = Math.max(2, Math.round(sh * 0.02));
  for (let y = marginY; y < sh - marginY; y++) {
    const r = y * sw;
    for (let x = marginX; x < sw - marginX; x++) {
      const i = r + x;
      const isStrongEdge = edge[i] >= thresh;
      const isPaperBorder = borderMean < 185 && gray[i] - borderMean > 42 && gray[i] > 115 && edge[i] >= thresh * 0.45;
      if (isStrongEdge || isPaperBorder) {
        candidates.push({ x, y });
      }
    }
  }

  if (candidates.length < 16) {
    return defaultCorners(0.08);
  }

  // 5. Convex hull & salient vertex simplification
  const hull = convexHull(candidates);
  if (hull.length < 4) {
    return defaultCorners(0.08);
  }
  const verts = simplifyHull(hull, 13);
  const frameArea = sw * sh;

  // 6. Search all 4-vertex combinations of simplified hull for the highest-scoring convex quad.
  let bestQuad = null;
  let bestScore = -1;
  const m = verts.length;

  for (let a = 0; a < m - 3; a++) {
    for (let b = a + 1; b < m - 2; b++) {
      for (let c = b + 1; c < m - 1; c++) {
        for (let d = c + 1; d < m; d++) {
          const quad = orderQuadCorners([verts[a], verts[b], verts[c], verts[d]]);
          if (!isValidConvexQuad(quad)) continue;

          const areaRatio = quadArea(quad) / frameArea;
          if (areaRatio < 0.16 || areaRatio > 0.98) continue;

          const rectScore = scoreRectangularity(quad);
          if (rectScore <= 0.15) continue;

          const edgeScore = scoreEdgeSupport(quad, edge, sw, sh);
          // Favor large, well-supported, near-rectangular quads inside the frame.
          const totalScore = Math.pow(areaRatio, 0.7) * (0.35 + 1.65 * edgeScore) * (0.4 + 0.6 * rectScore);

          if (totalScore > bestScore) {
            bestScore = totalScore;
            bestQuad = quad;
          }
        }
      }
    }
  }

  if (!bestQuad) {
    return defaultCorners(0.08);
  }

  const clamp01 = (v) => Math.min(0.985, Math.max(0.015, v));
  return bestQuad.map((p) => ({
    x: clamp01(p.x / sw),
    y: clamp01(p.y / sh)
  }));
}

export function isValidConvexQuad(pts) {
  if (!Array.isArray(pts) || pts.length !== 4) return false;
  let pos = 0;
  let neg = 0;
  for (let i = 0; i < 4; i++) {
    const cr = cross2d(pts[i], pts[(i + 1) % 4], pts[(i + 2) % 4]);
    if (cr > 1e-6) pos++;
    else if (cr < -1e-6) neg++;
  }
  return pos === 4 || neg === 4;
}

// ==================== HOMOGRAPHY & PERSPECTIVE WARP ====================

function solveLinearSystem8(A, b) {
  const n = 8;
  const M = A.map((row, i) => [...row, b[i]]);

  for (let col = 0; col < n; col++) {
    let pivotRow = col;
    let maxAbs = Math.abs(M[col][col]);
    for (let r = col + 1; r < n; r++) {
      const v = Math.abs(M[r][col]);
      if (v > maxAbs) {
        maxAbs = v;
        pivotRow = r;
      }
    }
    if (maxAbs < 1e-12) return null;

    if (pivotRow !== col) {
      const tmp = M[col];
      M[col] = M[pivotRow];
      M[pivotRow] = tmp;
    }

    const pivot = M[col][col];
    for (let j = col; j <= n; j++) M[col][j] /= pivot;

    for (let r = 0; r < n; r++) {
      if (r === col) continue;
      const factor = M[r][col];
      for (let j = col; j <= n; j++) M[r][j] -= factor * M[col][j];
    }
  }
  return M.map((row) => row[n]);
}

export function computeHomography(dstPts, srcPts) {
  const A = [];
  const b = [];
  for (let i = 0; i < 4; i++) {
    const x = dstPts[i].x;
    const y = dstPts[i].y;
    const u = srcPts[i].x;
    const v = srcPts[i].y;
    A.push([x, y, 1, 0, 0, 0, -u * x, -u * y]);
    b.push(u);
    A.push([0, 0, 0, x, y, 1, -v * x, -v * y]);
    b.push(v);
  }
  const h = solveLinearSystem8(A, b);
  return h ? [...h, 1] : null;
}

export function warpPerspective(sourceCanvas, normalizedCorners, options = {}) {
  const sw = sourceCanvas.width;
  const sh = sourceCanvas.height;
  const srcPts = normalizedCorners.map((p) => ({ x: p.x * sw, y: p.y * sh }));

  const dist = (a, b) => Math.hypot(b.x - a.x, b.y - a.y);
  const topW = dist(srcPts[0], srcPts[1]);
  const botW = dist(srcPts[3], srcPts[2]);
  const leftH = dist(srcPts[0], srcPts[3]);
  const rightH = dist(srcPts[1], srcPts[2]);

  let outW = Math.max(64, Math.round((topW + botW) / 2));
  let outH = Math.max(64, Math.round((leftH + rightH) / 2));

  const maxDim = Math.max(200, Number(options.maxOutputDim || 1600));
  if (Math.max(outW, outH) > maxDim) {
    const s = maxDim / Math.max(outW, outH);
    outW = Math.max(64, Math.round(outW * s));
    outH = Math.max(64, Math.round(outH * s));
  }

  const dstPts = [
    { x: 0, y: 0 },
    { x: outW - 1, y: 0 },
    { x: outW - 1, y: outH - 1 },
    { x: 0, y: outH - 1 }
  ];

  const H = computeHomography(dstPts, srcPts);
  const outCanvas = document.createElement('canvas');
  outCanvas.width = outW;
  outCanvas.height = outH;
  const outCtx = outCanvas.getContext('2d', { willReadFrequently: true });

  if (!H || !isValidConvexQuad(normalizedCorners)) {
    outCtx.drawImage(sourceCanvas, 0, 0, outW, outH);
    return outCanvas;
  }

  const srcData = sourceCanvas.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, sw, sh).data;
  const dstImg = outCtx.createImageData(outW, outH);
  const dstData = dstImg.data;

  const h0 = H[0], h1 = H[1], h2 = H[2];
  const h3 = H[3], h4 = H[4], h5 = H[5];
  const h6 = H[6], h7 = H[7];
  const maxSx = sw - 1;
  const maxSy = sh - 1;

  for (let y = 0; y < outH; y++) {
    let dstIdx = y * outW * 4;
    const h1y_h2 = h1 * y + h2;
    const h4y_h5 = h4 * y + h5;
    const h7y_1 = h7 * y + 1;

    for (let x = 0; x < outW; x++) {
      const denom = h6 * x + h7y_1;
      const sx = (h0 * x + h1y_h2) / denom;
      const sy = (h3 * x + h4y_h5) / denom;

      if (sx < 0 || sy < 0 || sx >= maxSx || sy >= maxSy) {
        const cx = Math.min(maxSx, Math.max(0, Math.round(sx)));
        const cy = Math.min(maxSy, Math.max(0, Math.round(sy)));
        const si = (cy * sw + cx) * 4;
        dstData[dstIdx++] = srcData[si];
        dstData[dstIdx++] = srcData[si + 1];
        dstData[dstIdx++] = srcData[si + 2];
        dstData[dstIdx++] = 255;
        continue;
      }

      const x0 = sx | 0;
      const y0 = sy | 0;
      const fx = sx - x0;
      const fy = sy - y0;
      const fx1 = 1 - fx;
      const fy1 = 1 - fy;

      const w00 = fx1 * fy1;
      const w10 = fx * fy1;
      const w01 = fx1 * fy;
      const w11 = fx * fy;

      const i00 = (y0 * sw + x0) * 4;
      const i10 = i00 + 4;
      const i01 = i00 + sw * 4;
      const i11 = i01 + 4;

      dstData[dstIdx++] = srcData[i00] * w00 + srcData[i10] * w10 + srcData[i01] * w01 + srcData[i11] * w11;
      dstData[dstIdx++] = srcData[i00 + 1] * w00 + srcData[i10 + 1] * w10 + srcData[i01 + 1] * w01 + srcData[i11 + 1] * w11;
      dstData[dstIdx++] = srcData[i00 + 2] * w00 + srcData[i10 + 2] * w10 + srcData[i01 + 2] * w01 + srcData[i11 + 2] * w11;
      dstData[dstIdx++] = 255;
    }
  }

  outCtx.putImageData(dstImg, 0, 0);
  return outCanvas;
}

// ==================== ENHANCED SCAN PRESETS (Sauvola Magic B&W, Doc Clean, Photo...) ====================

/**
 * Builds summed-area table (Float64Array) for a single channel of length w*h.
 */
function buildIntegral(values, w, h) {
  const stride = w + 1;
  const int = new Float64Array(stride * (h + 1));
  for (let y = 0; y < h; y++) {
    let rowSum = 0;
    const iRow = (y + 1) * stride;
    const pRow = y * stride;
    const vRow = y * w;
    for (let x = 0; x < w; x++) {
      rowSum += values[vRow + x];
      int[iRow + x + 1] = int[pRow + x + 1] + rowSum;
    }
  }
  return int;
}

function boxSum(integral, stride, x0, y0, x1, y1) {
  const r0 = y0 * stride;
  const r1 = (y1 + 1) * stride;
  return integral[r1 + x1 + 1] - integral[r0 + x1 + 1] - integral[r1 + x0] + integral[r0 + x0];
}

/**
 * Applies a scan enhancement preset onto a copy of `inputCanvas`.
 * Presets: 'original' | 'clean' | 'grayscale' | 'contrast' | 'bw' (Sauvola Magic B&W) | 'photo'
 */
export function applyScanPreset(inputCanvas, preset = 'original') {
  const out = document.createElement('canvas');
  out.width = inputCanvas.width;
  out.height = inputCanvas.height;
  const ctx = out.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(inputCanvas, 0, 0);

  if (preset === 'original') return out;

  const w = out.width;
  const h = out.height;
  const imgData = ctx.getImageData(0, 0, w, h);
  const d = imgData.data;
  const n = w * h;

  if (preset === 'grayscale') {
    for (let i = 0; i < n; i++) {
      const p = i * 4;
      let g = 0.299 * d[p] + 0.587 * d[p + 1] + 0.114 * d[p + 2];
      g = Math.min(255, Math.max(0, (g - 128) * 1.1 + 136));
      d[p] = g;
      d[p + 1] = g;
      d[p + 2] = g;
    }
    ctx.putImageData(imgData, 0, 0);
    return out;
  }

  if (preset === 'photo') {
    // Subtle auto-contrast + gentle saturation boost for glossy photos / ID cards.
    const sat = 1.18;
    for (let i = 0; i < n; i++) {
      const p = i * 4;
      let r = d[p];
      let g = d[p + 1];
      let b = d[p + 2];
      // Slight S-curve warmth & clarity
      r = Math.min(255, Math.max(0, (r - 128) * 1.07 + 131));
      g = Math.min(255, Math.max(0, (g - 128) * 1.07 + 130));
      b = Math.min(255, Math.max(0, (b - 128) * 1.07 + 130));
      const l = 0.299 * r + 0.587 * g + 0.114 * b;
      d[p] = Math.min(255, Math.max(0, l + (r - l) * sat));
      d[p + 1] = Math.min(255, Math.max(0, l + (g - l) * sat));
      d[p + 2] = Math.min(255, Math.max(0, l + (b - l) * sat));
    }
    ctx.putImageData(imgData, 0, 0);
    return out;
  }

  if (preset === 'contrast') {
    // Auto-levels stretch using 2nd..98th luminance percentile + crisp contrast boost.
    const hist = new Uint32Array(256);
    for (let i = 0; i < n; i++) {
      const p = i * 4;
      const g = Math.min(255, Math.max(0, Math.round(0.299 * d[p] + 0.587 * d[p + 1] + 0.114 * d[p + 2])));
      hist[g]++;
    }
    const lowCut = Math.floor(n * 0.02);
    const highCut = Math.floor(n * 0.98);
    let acc = 0;
    let lo = 0;
    let hi = 255;
    for (let v = 0; v < 256; v++) {
      acc += hist[v];
      if (acc >= lowCut) { lo = v; break; }
    }
    acc = 0;
    for (let v = 0; v < 256; v++) {
      acc += hist[v];
      if (acc >= highCut) { hi = v; break; }
    }
    const span = Math.max(20, hi - lo);
    for (let i = 0; i < n; i++) {
      const p = i * 4;
      for (let c = 0; c < 3; c++) {
        let v = ((d[p + c] - lo) / span) * 255;
        v = (v - 128) * 1.25 + 135;
        d[p + c] = Math.min(255, Math.max(0, v));
      }
    }
    ctx.putImageData(imgData, 0, 0);
    return out;
  }

  if (preset === 'clean') {
    // Document Clean: illumination normalization / background whitening preserving color ink!
    const lum = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const p = i * 4;
      lum[i] = 0.299 * d[p] + 0.587 * d[p + 1] + 0.114 * d[p + 2];
    }
    const stride = w + 1;
    const intLum = buildIntegral(lum, w, h);
    const radius = Math.max(18, Math.round(Math.min(w, h) / 14));

    for (let y = 0; y < h; y++) {
      const y0 = Math.max(0, y - radius);
      const y1 = Math.min(h - 1, y + radius);
      const pRow = y * w;
      for (let x = 0; x < w; x++) {
        const x0 = Math.max(0, x - radius);
        const x1 = Math.min(w - 1, x + radius);
        const area = (x1 - x0 + 1) * (y1 - y0 + 1);
        const localBg = Math.max(48, boxSum(intLum, stride, x0, y0, x1, y1) / area);
        // Normalize paper luminance up to ~252 while keeping dark ink rich and colored stamps vivid.
        const gain = Math.min(2.2, 248 / localBg);
        const p = (pRow + x) * 4;
        for (let c = 0; c < 3; c++) {
          let v = d[p + c] * gain;
          // Gently push near-white paper grain straight to clean white.
          if (v > 224) v = 224 + (v - 224) * 1.45;
          // Slightly deepen dark ink strokes.
          else if (v < 90) v = v * 0.88;
          d[p + c] = Math.min(255, Math.max(0, v));
        }
      }
    }
    ctx.putImageData(imgData, 0, 0);
    return out;
  }

  // 'bw' — True Sauvola local adaptive thresholding (using integral & squared-integral tables).
  // Formula: T(x, y) = mean * (1 + k * (std / R - 1))
  // Eliminates pepper noise in blank paper regions while keeping shadowed text razor sharp!
  const lum = new Float32Array(n);
  const lumSq = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const p = i * 4;
    const g = 0.299 * d[p] + 0.587 * d[p + 1] + 0.114 * d[p + 2];
    lum[i] = g;
    lumSq[i] = g * g;
  }

  const stride = w + 1;
  const intSum = buildIntegral(lum, w, h);
  const intSq = buildIntegral(lumSq, w, h);
  const radius = Math.max(9, Math.round(Math.min(w, h) / 30));
  const k = 0.20;
  const R = 128;

  for (let y = 0; y < h; y++) {
    const y0 = Math.max(0, y - radius);
    const y1 = Math.min(h - 1, y + radius);
    const pRow = y * w;

    for (let x = 0; x < w; x++) {
      const x0 = Math.max(0, x - radius);
      const x1 = Math.min(w - 1, x + radius);
      const area = (x1 - x0 + 1) * (y1 - y0 + 1);

      const mean = boxSum(intSum, stride, x0, y0, x1, y1) / area;
      const meanSq = boxSum(intSq, stride, x0, y0, x1, y1) / area;
      const variance = Math.max(0, meanSq - mean * mean);
      const std = Math.sqrt(variance);

      // Sauvola threshold with Bradley safety floor against pure-white regions.
      const sauvolaT = mean * (1 + k * (std / R - 1));
      const g = lum[pRow + x];
      const val = g < sauvolaT ? 16 : 255;

      const p = (pRow + x) * 4;
      d[p] = val;
      d[p + 1] = val;
      d[p + 2] = val;
    }
  }

  ctx.putImageData(imgData, 0, 0);
  return out;
}

/**
 * Exports a processed scan canvas to a Blob (PNG for crisp Magic B&W, JPG for color/doc scans).
 */
export async function scanCanvasToBlob(canvas, preset = 'original', format = 'jpg') {
  return canvasToBlob(canvas, format, preset === 'photo' ? 0.92 : 0.88);
}

/**
 * Combines scanned pages ({ blob, width, height, filename }) into one clean PDF via jsPDF.
 */
export async function scanPagesToPdf(pages, baseName = 'FileMorph_Scan') {
  const jspdfNs = window.jspdf;
  if (!jspdfNs?.jsPDF) {
    throw new Error('jsPDF library failed to load offline.');
  }
  if (!pages || !pages.length) {
    throw new Error('Add at least one scanned page before exporting PDF.');
  }

  const { jsPDF } = jspdfNs;
  let doc = null;
  let totalInputSize = 0;

  for (let i = 0; i < pages.length; i++) {
    const page = pages[i];
    totalInputSize += page.blob.size;
    const dataUrl = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = () => reject(new Error('Failed to encode scan page for PDF.'));
      reader.readAsDataURL(page.blob);
    });

    const isLandscape = page.width > page.height;
    const pageW = isLandscape ? 297 : 210;
    const pageH = isLandscape ? 210 : 297;
    const margin = 4;
    const availW = pageW - margin * 2;
    const availH = pageH - margin * 2;
    const scale = Math.min(availW / page.width, availH / page.height);
    const drawW = page.width * scale;
    const drawH = page.height * scale;
    const drawX = (pageW - drawW) / 2;
    const drawY = (pageH - drawH) / 2;
    const orientation = isLandscape ? 'landscape' : 'portrait';
    const imgType = page.blob.type === 'image/png' ? 'PNG' : 'JPEG';

    if (i === 0) {
      doc = new jsPDF({ orientation, unit: 'mm', format: [pageW, pageH], compress: true });
    } else {
      doc.addPage([pageW, pageH], orientation);
    }
    doc.addImage(dataUrl, imgType, drawX, drawY, drawW, drawH, undefined, 'FAST');
  }

  const blob = doc.output('blob');
  const stamp = new Date().toISOString().slice(0, 10);
  const safeBase = String(baseName || 'FileMorph_Scan').replace(/[^a-zA-Z0-9_-]/g, '_');
  const hasDateSuffix = /_\d{4}-\d{2}-\d{2}$/.test(safeBase);
  const filename = `${safeBase}${hasDateSuffix ? '' : `_${stamp}`}_${pages.length}p.pdf`;

  return {
    blob,
    filename,
    size: blob.size,
    totalInputSize,
    pageCount: pages.length
  };
}
