// Offline Image & Scanner Processing Web Worker
// Offloads heavy pixel passes (Sauvola Magic B&W, Document Clean, Sobel quad detection,
// and perspective homography warp) with reusable typed-array scratch buffers.

const scratch = {
  lum: null,
  lumSq: null,
  blur: null,
  edge: null,
  intSum: null,
  intSq: null,
  hist: new Uint32Array(256)
};

function ensureFloat32(key, len) {
  if (!scratch[key] || scratch[key].length < len) {
    scratch[key] = new Float32Array(len);
  }
  return scratch[key].subarray(0, len);
}

function ensureFloat64(key, len) {
  if (!scratch[key] || scratch[key].length < len) {
    scratch[key] = new Float64Array(len);
  }
  return scratch[key].subarray(0, len);
}

function fillIntegral(values, w, h, targetKey) {
  const stride = w + 1;
  const intArr = ensureFloat64(targetKey, stride * (h + 1));
  // Clear first row (reusable buffer may hold prior values)
  intArr.fill(0, 0, stride);
  for (let y = 0; y < h; y++) {
    let rowSum = 0;
    const iRow = (y + 1) * stride;
    const pRow = y * stride;
    const vRow = y * w;
    intArr[iRow] = 0;
    for (let x = 0; x < w; x++) {
      rowSum += values[vRow + x];
      intArr[iRow + x + 1] = intArr[pRow + x + 1] + rowSum;
    }
  }
  return { arr: intArr, stride };
}

function boxSum(integral, stride, x0, y0, x1, y1) {
  const r0 = y0 * stride;
  const r1 = (y1 + 1) * stride;
  return integral[r1 + x1 + 1] - integral[r0 + x1 + 1] - integral[r1 + x0] + integral[r0 + x0];
}

// ==================== GEOMETRY & QUAD DETECTION ====================

function cross2d(o, a, b) {
  return (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
}

function isValidConvexQuad(pts) {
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

function orderQuadCorners(pts) {
  const cx = pts.reduce((s, p) => s + p.x, 0) / 4;
  const cy = pts.reduce((s, p) => s + p.y, 0) / 4;
  const sorted = pts.slice().sort((a, b) => Math.atan2(a.y - cy, a.x - cx) - Math.atan2(b.y - cy, b.x - cx));
  let tlIdx = 0;
  let minSum = Infinity;
  for (let i = 0; i < 4; i++) {
    const sum = sorted[i].x + sorted[i].y;
    if (sum < minSum) {
      minSum = sum;
      tlIdx = i;
    }
  }
  return [sorted[tlIdx], sorted[(tlIdx + 1) % 4], sorted[(tlIdx + 2) % 4], sorted[(tlIdx + 3) % 4]];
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
    if (cos > 0.78) return 0;
    errSum += cos;
  }
  return Math.max(0, 1 - errSum / 2.2);
}

function simplifyHull(hull, maxVerts = 13) {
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

function detectBoundsInWorker(rgbaBuffer, sw, sh) {
  const data = new Uint8ClampedArray(rgbaBuffer);
  const n = sw * sh;
  const gray = ensureFloat32('lum', n);
  for (let i = 0; i < n; i++) {
    const p = i * 4;
    gray[i] = 0.299 * data[p] + 0.587 * data[p + 1] + 0.114 * data[p + 2];
  }

  const blur = ensureFloat32('blur', n);
  blur.fill(0);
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

  const edge = ensureFloat32('edge', n);
  edge.fill(0);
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

  for (let i = 0; i < n; i++) edge[i] /= maxMag;
  const mean = sum / Math.max(1, count);
  const std = Math.sqrt(Math.max(0, sumSq / Math.max(1, count) - mean * mean));
  const thresh = Math.min(0.65, Math.max(0.16, (mean + std * 1.15) / maxMag));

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

  const candidates = [];
  const marginX = Math.max(2, Math.round(sw * 0.02));
  const marginY = Math.max(2, Math.round(sh * 0.02));
  for (let y = marginY; y < sh - marginY; y++) {
    const r = y * sw;
    for (let x = marginX; x < sw - marginX; x++) {
      const i = r + x;
      const isStrongEdge = edge[i] >= thresh;
      const isPaperBorder = borderMean < 185 && gray[i] - borderMean > 42 && gray[i] > 115 && edge[i] >= thresh * 0.45;
      if (isStrongEdge || isPaperBorder) candidates.push({ x, y });
    }
  }

  const fallback = [
    { x: 0.08, y: 0.08 },
    { x: 0.92, y: 0.08 },
    { x: 0.92, y: 0.92 },
    { x: 0.08, y: 0.92 }
  ];
  if (candidates.length < 16) return fallback;

  const hull = convexHull(candidates);
  if (hull.length < 4) return fallback;

  const verts = simplifyHull(hull, 13);
  const frameArea = sw * sh;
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
          const totalScore = Math.pow(areaRatio, 0.7) * (0.35 + 1.65 * edgeScore) * (0.4 + 0.6 * rectScore);
          if (totalScore > bestScore) {
            bestScore = totalScore;
            bestQuad = quad;
          }
        }
      }
    }
  }

  if (!bestQuad) return fallback;
  const clamp01 = (v) => Math.min(0.985, Math.max(0.015, v));
  return bestQuad.map((p) => ({ x: clamp01(p.x / sw), y: clamp01(p.y / sh) }));
}

// ==================== PRESET PIXEL PASSES ====================

function applyPresetInWorker(rgbaBuffer, w, h, preset) {
  const d = new Uint8ClampedArray(rgbaBuffer);
  if (preset === 'original') return d.buffer;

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
    return d.buffer;
  }

  if (preset === 'photo') {
    const sat = 1.18;
    for (let i = 0; i < n; i++) {
      const p = i * 4;
      let r = Math.min(255, Math.max(0, (d[p] - 128) * 1.07 + 131));
      let g = Math.min(255, Math.max(0, (d[p + 1] - 128) * 1.07 + 130));
      let b = Math.min(255, Math.max(0, (d[p + 2] - 128) * 1.07 + 130));
      const l = 0.299 * r + 0.587 * g + 0.114 * b;
      d[p] = Math.min(255, Math.max(0, l + (r - l) * sat));
      d[p + 1] = Math.min(255, Math.max(0, l + (g - l) * sat));
      d[p + 2] = Math.min(255, Math.max(0, l + (b - l) * sat));
    }
    return d.buffer;
  }

  if (preset === 'contrast') {
    const hist = scratch.hist;
    hist.fill(0);
    for (let i = 0; i < n; i++) {
      const p = i * 4;
      const g = Math.min(255, Math.max(0, Math.round(0.299 * d[p] + 0.587 * d[p + 1] + 0.114 * d[p + 2])));
      hist[g]++;
    }
    const lowCut = Math.floor(n * 0.02);
    const highCut = Math.floor(n * 0.98);
    let acc = 0, lo = 0, hi = 255;
    for (let v = 0; v < 256; v++) { acc += hist[v]; if (acc >= lowCut) { lo = v; break; } }
    acc = 0;
    for (let v = 0; v < 256; v++) { acc += hist[v]; if (acc >= highCut) { hi = v; break; } }
    const span = Math.max(20, hi - lo);
    for (let i = 0; i < n; i++) {
      const p = i * 4;
      for (let c = 0; c < 3; c++) {
        let v = ((d[p + c] - lo) / span) * 255;
        v = (v - 128) * 1.25 + 135;
        d[p + c] = Math.min(255, Math.max(0, v));
      }
    }
    return d.buffer;
  }

  if (preset === 'clean') {
    const lum = ensureFloat32('lum', n);
    for (let i = 0; i < n; i++) {
      const p = i * 4;
      lum[i] = 0.299 * d[p] + 0.587 * d[p + 1] + 0.114 * d[p + 2];
    }
    const { arr: intLum, stride } = fillIntegral(lum, w, h, 'intSum');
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
        const gain = Math.min(2.2, 248 / localBg);
        const p = (pRow + x) * 4;
        for (let c = 0; c < 3; c++) {
          let v = d[p + c] * gain;
          if (v > 224) v = 224 + (v - 224) * 1.45;
          else if (v < 90) v = v * 0.88;
          d[p + c] = Math.min(255, Math.max(0, v));
        }
      }
    }
    return d.buffer;
  }

  // 'bw' — True Sauvola local adaptive thresholding with reusable Float64Array integral tables.
  const lum = ensureFloat32('lum', n);
  const lumSq = ensureFloat32('lumSq', n);
  for (let i = 0; i < n; i++) {
    const p = i * 4;
    const g = 0.299 * d[p] + 0.587 * d[p + 1] + 0.114 * d[p + 2];
    lum[i] = g;
    lumSq[i] = g * g;
  }
  const { arr: intSum, stride } = fillIntegral(lum, w, h, 'intSum');
  const { arr: intSq } = fillIntegral(lumSq, w, h, 'intSq');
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
      const std = Math.sqrt(Math.max(0, meanSq - mean * mean));
      const sauvolaT = mean * (1 + k * (std / R - 1));
      const val = lum[pRow + x] < sauvolaT ? 16 : 255;
      const p = (pRow + x) * 4;
      d[p] = val;
      d[p + 1] = val;
      d[p + 2] = val;
    }
  }
  return d.buffer;
}

// ==================== WORKER MESSAGE DISPATCH ====================

self.onmessage = (event) => {
  const { id, task, payload } = event.data || {};
  try {
    if (task === 'applyPreset') {
      const outBuffer = applyPresetInWorker(payload.buffer, payload.width, payload.height, payload.preset);
      self.postMessage({ id, ok: true, result: { buffer: outBuffer, width: payload.width, height: payload.height } }, [outBuffer]);
      return;
    }
    if (task === 'detectBounds') {
      const corners = detectBoundsInWorker(payload.buffer, payload.width, payload.height);
      self.postMessage({ id, ok: true, result: { corners } });
      return;
    }
    throw new Error(`Unknown worker task: ${task}`);
  } catch (err) {
    self.postMessage({ id, ok: false, error: err?.message || 'Worker processing error' });
  }
};
