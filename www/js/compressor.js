// Image compression, aspect-ratio resize, and Target-KB binary search engine.

import {
  FORMAT_META,
  normalizeFormat,
  buildOutputName,
  formatSavedPercent,
  loadImageFromFile,
  drawImageToCanvas,
  canvasToBlob
} from './converter.js';

function resolveCompressionFormat(sourceFormat, requestedFormat) {
  const req = String(requestedFormat || 'original').toLowerCase();
  if (req !== 'original') {
    const norm = normalizeFormat(req);
    if (norm === 'jpg' || norm === 'webp' || norm === 'png') return norm;
  }
  if (sourceFormat === 'jpg' || sourceFormat === 'webp' || sourceFormat === 'png') {
    return sourceFormat;
  }
  // Formats like BMP, GIF, SVG default to JPG for effective compression.
  return 'jpg';
}

function computeTargetDimensions(srcW, srcH, maxWidth, maxHeight) {
  const capW = Number(maxWidth) > 0 ? Number(maxWidth) : Infinity;
  const capH = Number(maxHeight) > 0 ? Number(maxHeight) : Infinity;
  // Never upscale!
  const scale = Math.min(1, capW / srcW, capH / srcH);
  return {
    width: Math.max(1, Math.round(srcW * scale)),
    height: Math.max(1, Math.round(srcH * scale)),
    scale
  };
}

async function binarySearchQuality(canvas, format, targetBytes, minQ = 0.1, maxQ = 0.95, maxIter = 9) {
  let iterations = 0;

  // Check top quality first to avoid unnecessary quality loss.
  iterations++;
  const topBlob = await canvasToBlob(canvas, format, maxQ);
  if (topBlob.size <= targetBytes) {
    return { blob: topBlob, quality: maxQ, met: true, iterations };
  }

  let low = minQ;
  let high = maxQ;
  let bestUnder = null;
  let bestOver = { blob: topBlob, quality: maxQ };

  // Check minimum quality so we can bail early into dimension step-down if needed.
  iterations++;
  const minBlob = await canvasToBlob(canvas, format, minQ);
  if (minBlob.size > targetBytes) {
    return { blob: minBlob, quality: minQ, met: false, iterations };
  }
  bestUnder = { blob: minBlob, quality: minQ };

  for (let i = 0; i < maxIter - 2; i++) {
    const mid = (low + high) / 2;
    iterations++;
    const blob = await canvasToBlob(canvas, format, mid);

    if (blob.size <= targetBytes) {
      bestUnder = { blob, quality: mid };
      low = mid;
      if (targetBytes - blob.size < Math.max(512, targetBytes * 0.02)) {
        break; // Close enough to target ceiling.
      }
    } else {
      bestOver = { blob, quality: mid };
      high = mid;
    }

    if (high - low < 0.015) break;
  }

  return {
    blob: bestUnder ? bestUnder.blob : bestOver.blob,
    quality: bestUnder ? bestUnder.quality : bestOver.quality,
    met: Boolean(bestUnder),
    iterations
  };
}

export async function compressImageFile(file, options = {}) {
  const mode = options.mode === 'target' ? 'target' : 'manual';
  const qualityInput = Math.min(1, Math.max(0.1, Number(options.quality ?? 0.8)));
  const maxWidth = Number(options.maxWidth) > 0 ? Number(options.maxWidth) : 0;
  const maxHeight = Number(options.maxHeight) > 0 ? Number(options.maxHeight) : 0;
  const targetKb = Math.max(5, Number(options.targetKb ?? 100));
  const targetBytes = Math.round(targetKb * 1024);

  const { image, width: originalWidth, height: originalHeight, sourceFormat } = await loadImageFromFile(file);
  const targetFormat = resolveCompressionFormat(sourceFormat, options.targetFormat);
  const meta = FORMAT_META[targetFormat];
  const bgColor = meta.alpha ? null : '#ffffff';

  const startDims = computeTargetDimensions(originalWidth, originalHeight, maxWidth, maxHeight);

  let outputBlob = null;
  let outputWidth = startDims.width;
  let outputHeight = startDims.height;
  let qualityUsed = meta.lossy ? qualityInput : 1;
  let iterations = 0;
  let dimensionSteps = 0;
  let targetMet = true;

  if (mode === 'manual') {
    const canvas = drawImageToCanvas(image, outputWidth, outputHeight, bgColor);
    outputBlob = await canvasToBlob(canvas, targetFormat, qualityInput);
    iterations = 1;
  } else {
    // Target-KB mode: bounded binary search + fallback dimension step-down.
    const minDimension = 160;
    const maxDimSteps = 8;

    if (meta.lossy) {
      let curW = startDims.width;
      let curH = startDims.height;

      for (let step = 0; step <= maxDimSteps; step++) {
        // Yield briefly to keep UI responsive during iterative binary search passes.
        if (step > 0) await new Promise((r) => setTimeout(r, 0));
        const canvas = drawImageToCanvas(image, curW, curH, bgColor);
        const result = await binarySearchQuality(
          canvas,
          targetFormat,
          targetBytes,
          0.1,
          step === 0 ? 0.95 : 0.85,
          step === 0 ? 9 : 7
        );
        // Release GPU/bitmap memory promptly after encoding.
        canvas.width = 0;
        canvas.height = 0;
        iterations += result.iterations;
        outputBlob = result.blob;
        outputWidth = curW;
        outputHeight = curH;
        qualityUsed = result.quality;
        targetMet = result.met;
        dimensionSteps = step;

        if (result.met) break;
        if (Math.max(curW, curH) <= minDimension) break;

        curW = Math.max(1, Math.round(curW * 0.82));
        curH = Math.max(1, Math.round(curH * 0.82));
      }
    } else {
      // Lossless PNG: quality parameter has no effect; step down dimensions only.
      let curW = startDims.width;
      let curH = startDims.height;

      for (let step = 0; step <= maxDimSteps; step++) {
        const canvas = drawImageToCanvas(image, curW, curH, bgColor);
        const blob = await canvasToBlob(canvas, targetFormat, 1);
        iterations++;
        outputBlob = blob;
        outputWidth = curW;
        outputHeight = curH;
        qualityUsed = 1;
        dimensionSteps = step;
        targetMet = blob.size <= targetBytes;

        if (targetMet) break;
        if (Math.max(curW, curH) <= minDimension) break;

        curW = Math.max(1, Math.round(curW * 0.8));
        curH = Math.max(1, Math.round(curH * 0.8));
      }
    }
  }

  const originalSize = file.size;
  const outputSize = outputBlob.size;
  const savedBytes = originalSize - outputSize;
  const savedPercent = formatSavedPercent(originalSize, outputSize);
  const largerThanInput = outputSize > originalSize;

  const warnings = [];
  if (largerThanInput) {
    if (!meta.lossy) {
      warnings.push(
        `Lossless ${meta.label} output is larger than the original file. Switch to JPG or WEBP for significant size savings.`
      );
    } else {
      warnings.push(
        `Output is larger than the original file. Try lowering quality, reducing max dimensions, or switching to WEBP.`
      );
    }
  }
  if (mode === 'target' && !targetMet) {
    warnings.push(
      `Could not reach <= ${targetKb} KB without shrinking below ${minDimensionLabel(outputWidth, outputHeight)}. Try WEBP or JPG.`
    );
  } else if (mode === 'target' && !meta.lossy) {
    warnings.push(`PNG is lossless, so Target-KB mode resized dimensions instead of lowering quality.`);
  }

  const suffix = mode === 'target' ? `_${targetKb}kb` : '_compressed';

  return {
    blob: outputBlob,
    filename: buildOutputName(file.name, meta.ext, suffix),
    mimeType: meta.mime,
    sourceFormat: sourceFormat.toUpperCase(),
    targetFormat: meta.label,
    originalSize,
    outputSize,
    originalWidth,
    originalHeight,
    outputWidth,
    outputHeight,
    savedBytes,
    savedPercent,
    largerThanInput,
    warning: warnings.join(' '),
    qualityUsed: Number(qualityUsed.toFixed(2)),
    mode,
    targetKb: mode === 'target' ? targetKb : null,
    targetMet,
    dimensionSteps,
    iterations
  };
}

function minDimensionLabel(w, h) {
  return `${w}×${h}px`;
}
