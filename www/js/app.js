// FileMorph main application controller (offline-first).

import {
  detectSourceFormat,
  formatBytes,
  convertImageFile
} from './converter.js';
import { compressImageFile } from './compressor.js';
import {
  pdfToImages,
  bundlePagesAsZip,
  imagesToPdf,
  renderPdfPreview,
  loadPdfPagesForEditing,
  buildEditedPdf,
  extractPdfRange,
  mergePdfFiles,
  saveExportFile,
  shareExportFile,
  openExportFile
} from './pdf-tools.js';
import {
  defaultCorners,
  rotateCanvas90,
  loadScanSource,
  detectAutoBounds,
  detectAutoBoundsAsync,
  warpPerspective,
  applyScanPreset,
  applyScanPresetAsync,
  scanCanvasToBlob,
  scanPagesToPdf,
  tryNativeDocumentScan,
  SCAN_PRESETS
} from './scanner.js';
import {
  openPdfForTextEdit,
  loadPdfPageTextSpans,
  applyPdfTextEdits,
  findUnsupportedWinAnsiChars
} from './pdf-text-edit.js';
import { isNativeAndroid } from './native-files.js';
import {
  isHapticsEnabled,
  setHapticsEnabled,
  hapticTap,
  hapticNotify
} from './haptics.js';

const HISTORY_KEY = 'filemorph.history.v1';
const THEME_KEY = 'color-scheme';
const MAX_HISTORY = 100;

// Bounded session-only blob store (max 8 entries) so web History can preview PDFs without growing RAM unbounded.
const MAX_SESSION_ARTIFACTS = 8;
const sessionArtifacts = new Map();

function sanitizeHistoryEntry(entry) {
  // Never persist base64, data URLs, or Blob instances in localStorage History.
  return {
    id: entry.id,
    timestamp: entry.timestamp,
    category: entry.category,
    filename: entry.filename,
    from: entry.from,
    to: entry.to,
    mimeType: entry.mimeType || '',
    originalSize: Number(entry.originalSize || 0),
    outputSize: Number(entry.outputSize || 0),
    savedBytes: Number(entry.savedBytes || 0),
    savedPercent: Number(entry.savedPercent || 0),
    note: entry.note || '',
    uri: entry.uri && !String(entry.uri).startsWith('data:') ? entry.uri : null,
    path: entry.path || null,
    directory: entry.directory || null,
    locationLabel: entry.locationLabel || ''
  };
}

let idCounter = 1;
const nextId = (prefix) => `${prefix}-${Date.now()}-${idCounter++}`;

const state = {
  activeTab: 'convert',

  convert: {
    targetFormat: 'png',
    quality: 0.92,
    stripExif: true,
    items: [] // { id, file, thumbUrl, sourceFormat, status, result, error }
  },

  scan: {
    sourceCanvas: null,
    originalName: 'scan.jpg',
    corners: defaultCorners(0.08),
    preset: 'bw',
    showBefore: false,
    warpedBaseCanvas: null, // cached preview warp
    pendingFiles: [],
    pages: [] // { id, blob, thumbUrl, width, height, preset, filename }
  },

  compress: {
    mode: 'manual', // 'manual' | 'target'
    targetFormat: 'original',
    quality: 0.78,
    targetKb: 100,
    maxWidth: 0,
    maxHeight: 0,
    stripExif: true,
    items: [] // { id, file, thumbUrl, sourceFormat, status, result, error }
  },

  pdf: {
    mode: 'pdf2img', // 'pdf2img' | 'img2pdf' | 'pagetools' | 'textedit'
    pdfFile: null,
    pdfFormat: 'jpg',
    pdfPreset: 'standard',
    pdfResult: null,
    img2pdfPageSize: 'a4',
    img2pdfMargin: 10,
    img2pdfItems: [], // { id, file, thumbUrl }
    img2pdfResult: null,
    pageTools: {
      sourceBuffer: null,
      baseName: '',
      fileName: '',
      originalSize: 0,
      pages: [], // { id, pageIndex, originalPageNumber, rotation, thumbUrl }
      mergeItems: [] // { id, file }
    },
    textEdit: {
      sourceBuffer: null,
      baseName: '',
      fileName: '',
      originalSize: 0,
      pageCount: 0,
      currentPage: 1,
      pageSpans: [], // spans on active page
      editsMap: new Map(), // spanId -> edited span object
      selectedSpanId: null
    }
  },

  history: {
    filter: 'all',
    confirmClear: false,
    entries: []
  }
};

// ==================== SMALL HELPERS ====================

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

let toastTimer = null;
function showToast(message) {
  const el = $('#toast');
  if (!el) return;
  el.textContent = message;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.hidden = true;
  }, 2800);
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatTime(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const diffSec = Math.round((Date.now() - d.getTime()) / 1000);
  if (diffSec < 45) return 'Just now';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h ago`;
  return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

function formatDeltaBadge(originalSize, outputSize) {
  if (!originalSize) return { text: '—', cls: '' };
  const diff = originalSize - outputSize;
  const pct = (diff / originalSize) * 100;
  if (diff > 0) {
    return { text: `−${pct.toFixed(pct < 10 ? 1 : 0)}%`, cls: 'is-good' };
  }
  if (diff < 0) {
    return { text: `+${Math.abs(pct).toFixed(Math.abs(pct) < 10 ? 1 : 0)}%`, cls: 'is-warn' };
  }
  return { text: '0%', cls: '' };
}

function syncSlider(slider) {
  if (!slider) return;
  slider.style.setProperty('--attr-min', slider.min || '0');
  slider.style.setProperty('--attr-max', slider.max || '100');
  slider.style.setProperty('--control-value', slider.value);
}

function isImageFile(file) {
  if (!file) return false;
  if (file.type && file.type.startsWith('image/')) return true;
  return /\.(jpe?g|png|webp|bmp|gif|svg)$/i.test(file.name || '');
}

function isPdfFile(file) {
  if (!file) return false;
  return file.type === 'application/pdf' || /\.pdf$/i.test(file.name || '');
}

// ==================== THEME TOGGLE (dark-mode-toggle guide) ====================

function initThemeToggle() {
  const meta = $('meta[name="color-scheme"]');
  const btn = $('#theme-toggle');
  const label = $('.theme-action-label', btn);
  const mq = window.matchMedia('(prefers-color-scheme: dark)');

  function getStored() {
    try {
      const val = localStorage.getItem(THEME_KEY);
      return val === 'light' || val === 'dark' ? val : null;
    } catch {
      return null;
    }
  }

  function getRenderedScheme() {
    const stored = getStored();
    if (stored) return stored;
    return mq.matches ? 'dark' : 'light';
  }

  function applyLabel() {
    const current = getRenderedScheme();
    const next = current === 'dark' ? 'light' : 'dark';
    label.textContent = `Switch to ${next} theme`;
    btn.setAttribute('aria-label', `Switch to ${next} theme`);
  }

  btn.addEventListener('click', () => {
    const current = getRenderedScheme();
    const target = current === 'dark' ? 'light' : 'dark';
    const system = mq.matches ? 'dark' : 'light';

    try {
      if (target === system) {
        localStorage.removeItem(THEME_KEY);
      } else {
        localStorage.setItem(THEME_KEY, target);
      }
    } catch {
      // Proceed even if storage is blocked.
    }

    meta.content = target === system ? 'light dark' : target;
    applyLabel();
    showToast(`Theme: ${target === 'dark' ? 'Dark' : 'Light'}${target === system ? ' (System)' : ''}`);
  });

  mq.addEventListener('change', applyLabel);
  window.addEventListener('storage', (e) => {
    if (e.key === THEME_KEY) {
      meta.content = e.newValue === 'light' || e.newValue === 'dark' ? e.newValue : 'light dark';
      applyLabel();
    }
  });

  applyLabel();
}

// ==================== BOTTOM TABS ====================

function initTabs() {
  const tabButtons = $$('[role="tab"]');
  const panels = $$('[role="tabpanel"]');

  function selectTab(targetId, focusTab = false) {
    state.activeTab = targetId.replace('tab-', '');
    for (const tab of tabButtons) {
      const active = tab.id === targetId;
      tab.setAttribute('aria-selected', String(active));
      tab.tabIndex = active ? 0 : -1;
      if (active && focusTab) tab.focus();
    }
    for (const panel of panels) {
      const matches = panel.getAttribute('aria-labelledby') === targetId;
      if (matches) {
        panel.hidden = false;
        panel.tabIndex = 0;
      } else {
        panel.hidden = 'until-found';
        panel.removeAttribute('tabindex');
      }
    }
  }

  for (const tab of tabButtons) {
    tab.addEventListener('click', () => {
      hapticTap('light');
      selectTab(tab.id, false);
    });
    tab.addEventListener('keydown', (e) => {
      const idx = tabButtons.indexOf(tab);
      let nextIdx = -1;
      if (e.key === 'ArrowRight') nextIdx = (idx + 1) % tabButtons.length;
      else if (e.key === 'ArrowLeft') nextIdx = (idx - 1 + tabButtons.length) % tabButtons.length;
      else if (e.key === 'Home') nextIdx = 0;
      else if (e.key === 'End') nextIdx = tabButtons.length - 1;
      if (nextIdx >= 0) {
        e.preventDefault();
        selectTab(tabButtons[nextIdx].id, true);
      }
    });
  }

  for (const panel of panels) {
    panel.addEventListener('beforematch', () => {
      const tabId = panel.getAttribute('aria-labelledby');
      if (tabId) selectTab(tabId, false);
    });
  }

  return selectTab;
}

// ==================== DROPZONE & SEGMENTED BINDINGS ====================

function bindDropzone(zoneEl, inputEl, onFiles) {
  const triggerPicker = () => inputEl.click();

  zoneEl.addEventListener('click', (e) => {
    if (e.target === inputEl) return;
    triggerPicker();
  });

  zoneEl.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      triggerPicker();
    }
  });

  inputEl.addEventListener('change', () => {
    const files = Array.from(inputEl.files || []);
    if (files.length) onFiles(files);
    inputEl.value = '';
  });

  ['dragenter', 'dragover'].forEach((evt) => {
    zoneEl.addEventListener(evt, (e) => {
      e.preventDefault();
      e.stopPropagation();
      zoneEl.classList.add('is-dragover');
    });
  });

  ['dragleave', 'drop'].forEach((evt) => {
    zoneEl.addEventListener(evt, (e) => {
      e.preventDefault();
      e.stopPropagation();
      zoneEl.classList.remove('is-dragover');
    });
  });

  zoneEl.addEventListener('drop', (e) => {
    const files = Array.from(e.dataTransfer?.files || []);
    if (files.length) onFiles(files);
  });
}

function bindRadioGroup(containerEl, onChange) {
  const buttons = $$('[role="radio"]', containerEl);
  buttons.forEach((btn) => {
    btn.addEventListener('click', () => {
      hapticTap('light');
      buttons.forEach((b) => b.setAttribute('aria-checked', String(b === btn)));
      onChange(btn);
    });
  });
}

// ==================== HISTORY STORAGE ====================

function loadHistory() {
  try {
    const raw = localStorage.getItem(HISTORY_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function saveHistory() {
  try {
    const lean = state.history.entries.slice(0, MAX_HISTORY).map(sanitizeHistoryEntry);
    localStorage.setItem(HISTORY_KEY, JSON.stringify(lean));
  } catch {
    // Ignore storage quota errors cleanly.
  }
}

function addHistoryEntry(entry, sessionBlob = null) {
  const id = nextId('hist');
  if (sessionBlob instanceof Blob && !isNativeAndroid()) {
    sessionArtifacts.set(id, {
      blob: sessionBlob,
      filename: entry.filename,
      mimeType: entry.mimeType || sessionBlob.type || 'application/octet-stream'
    });
    // Evict oldest cached session blobs cleanly.
    while (sessionArtifacts.size > MAX_SESSION_ARTIFACTS) {
      const oldestKey = sessionArtifacts.keys().next().value;
      sessionArtifacts.delete(oldestKey);
    }
  }
  state.history.entries.unshift(sanitizeHistoryEntry({
    id,
    timestamp: new Date().toISOString(),
    ...entry
  }));
  if (state.history.entries.length > MAX_HISTORY) {
    const removed = state.history.entries.splice(MAX_HISTORY);
    for (const r of removed) sessionArtifacts.delete(r.id);
  }
  saveHistory();
  renderHistory();
  return id;
}

function getHistoryFileRef(entry) {
  const mem = sessionArtifacts.get(entry.id);
  return {
    blob: mem?.blob || null,
    filename: entry.filename,
    mimeType: entry.mimeType || mem?.mimeType || '',
    uri: entry.uri || null,
    path: entry.path || null,
    directory: entry.directory || null,
    locationLabel: entry.locationLabel || ''
  };
}

function attachHistoryExportMeta(historyId, exported) {
  if (!historyId || !exported) return;
  const entry = state.history.entries.find((e) => e.id === historyId);
  if (!entry) return;
  entry.uri = exported.uri || entry.uri || null;
  entry.path = exported.path || entry.path || null;
  entry.directory = exported.directory || entry.directory || null;
  entry.locationLabel = exported.locationLabel || entry.locationLabel || '';
  entry.mimeType = exported.mimeType || entry.mimeType || '';
  saveHistory();
  renderHistory();
}

async function handleExportAction(blob, filename, options = {}) {
  try {
    const exported = await saveExportFile(blob, filename, options);
    if (options.historyId && exported.mode === 'android') {
      attachHistoryExportMeta(options.historyId, exported);
    }
    if (exported.mode === 'android') {
      showToast(`Saved to ${exported.locationLabel}`);
    } else if (options.triggerWebDownload !== false) {
      showToast(`Saved ${exported.filename}`);
    }
    hapticNotify('success');
    return exported;
  } catch (err) {
    hapticNotify('error');
    showToast(err?.message || `Failed to save ${filename}`);
    throw err;
  }
}

async function handleShareAction(fileRef) {
  try {
    const res = await shareExportFile(fileRef);
    if (res.canceled) {
      return res;
    }
    if (res.mode === 'android') {
      if (fileRef.historyId && res.exported) {
        attachHistoryExportMeta(fileRef.historyId, res.exported);
      }
      showToast(`Shared ${fileRef.filename}`);
    } else if (res.downloaded) {
      showToast(`Downloaded ${fileRef.filename}`);
    }
    return res;
  } catch (err) {
    showToast(err?.message || `Could not share ${fileRef.filename}`);
    return null;
  }
}

async function handleOpenPdfAction(fileRef) {
  try {
    const res = await openExportFile(fileRef, openWebPdfPreview);
    if (res?.reason === 'NO_APP_FOUND') {
      showToast('No PDF viewer app found — opened Share sheet.');
    } else if (res?.reason === 'NO_OPENER_PLUGIN') {
      showToast('Opened Share sheet to view PDF.');
    }
    if (fileRef.historyId && res?.exported) {
      attachHistoryExportMeta(fileRef.historyId, res.exported);
    }
  } catch (err) {
    showToast(err?.message || `Unable to open ${fileRef.filename}`);
  }
}

// ==================== WEB PDF PREVIEW MODAL (<dialog>) ====================

let currentPreviewRef = null;

function initPdfPreviewDialog() {
  const dialog = $('#pdf-preview-dialog');
  const closeBtn = $('#pdf-preview-close');
  const shareBtn = $('#pdf-preview-share');
  const downloadBtn = $('#pdf-preview-download');
  if (!dialog) return;

  closeBtn.addEventListener('click', () => dialog.close('close'));
  dialog.addEventListener('close', () => {
    dialog.returnValue = '';
    const pagesEl = $('#pdf-preview-pages');
    if (pagesEl) {
      // Zero out canvas dimensions to immediately free GPU/bitmap backing stores on Android WebView.
      $$('canvas', pagesEl).forEach((c) => {
        c.width = 0;
        c.height = 0;
      });
      pagesEl.innerHTML = '';
    }
    currentPreviewRef = null;
  });

  // Fallback light-dismiss when <dialog closedby="any"> is unsupported.
  if (!('closedBy' in HTMLDialogElement.prototype)) {
    const isOutside = (e) => {
      const r = dialog.getBoundingClientRect();
      return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
    };
    let pressedOutside = false;
    dialog.addEventListener('pointerdown', (e) => {
      pressedOutside = isOutside(e);
    });
    dialog.addEventListener('pointerup', (e) => {
      if (pressedOutside && isOutside(e)) dialog.close('dismiss');
    });
  }

  shareBtn.addEventListener('click', async () => {
    if (!currentPreviewRef) return;
    await handleShareAction(currentPreviewRef);
  });

  downloadBtn.addEventListener('click', async () => {
    if (!currentPreviewRef?.blob) return;
    await handleExportAction(currentPreviewRef.blob, currentPreviewRef.filename, {
      mimeType: 'application/pdf',
      historyId: currentPreviewRef.historyId
    });
  });
}

async function openWebPdfPreview(fileRef) {
  const dialog = $('#pdf-preview-dialog');
  const titleEl = $('#pdf-preview-title');
  const metaEl = $('#pdf-preview-meta');
  const statusEl = $('#pdf-preview-status');
  const pagesEl = $('#pdf-preview-pages');
  if (!dialog || !fileRef?.blob) {
    showToast('Preview is unavailable for this PDF.');
    return;
  }

  currentPreviewRef = fileRef;
  titleEl.textContent = fileRef.filename || 'PDF Preview';
  metaEl.textContent = formatBytes(fileRef.blob.size);
  statusEl.hidden = false;
  statusEl.textContent = 'Rendering PDF preview…';
  pagesEl.innerHTML = '';

  if (!dialog.open) {
    dialog.showModal();
  }

  try {
    const containerWidth = Math.max(260, Math.min(560, dialog.clientWidth - 40));
    const rendered = await renderPdfPreview(fileRef.blob, pagesEl, {
      targetWidth: containerWidth
    });
    statusEl.hidden = true;
    const capNote = rendered.pageCount > rendered.renderedPages ? ` (showing first ${rendered.renderedPages})` : '';
    metaEl.textContent = `${rendered.pageCount} page${rendered.pageCount === 1 ? '' : 's'} · ${formatBytes(fileRef.blob.size)}${capNote}`;
  } catch (err) {
    statusEl.hidden = false;
    statusEl.textContent = err?.message || 'Unable to render PDF preview.';
  }
}

function renderHistory() {
  const listEl = $('#history-list');
  const clearBtn = $('#history-clear-btn');
  const totalJobsEl = $('#stat-total-jobs');
  const totalSavedEl = $('#stat-total-saved');

  const all = state.history.entries;
  const totalSaved = all.reduce((sum, e) => sum + (e.savedBytes > 0 ? e.savedBytes : 0), 0);
  totalJobsEl.textContent = String(all.length);
  totalSavedEl.textContent = formatBytes(totalSaved);

  clearBtn.hidden = all.length === 0;
  clearBtn.textContent = state.history.confirmClear ? 'Confirm Clear?' : 'Clear All';
  clearBtn.classList.toggle('btn-danger-soft', state.history.confirmClear);
  clearBtn.classList.toggle('btn-ghost', !state.history.confirmClear);

  const filter = state.history.filter;
  const filtered = filter === 'all' ? all : all.filter((e) => e.category === filter);

  if (filtered.length === 0) {
    listEl.innerHTML = `
      <div class="empty-state">
        <svg viewBox="0 0 24 24" width="32" height="32" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" style="color: var(--text-muted)">
          <circle cx="12" cy="12" r="10"></circle>
          <polyline points="12 6 12 12 16 14"></polyline>
        </svg>
        <h3>${all.length === 0 ? 'No conversions yet' : 'No matching history'}</h3>
        <p>${all.length === 0 ? 'Convert, compress, or merge a PDF — your local log will appear right here.' : 'Try switching the filter chip above.'}</p>
      </div>
    `;
    return;
  }

  listEl.innerHTML = filtered
    .map((entry) => {
      const delta = entry.originalSize > 0
        ? formatDeltaBadge(entry.originalSize, entry.outputSize)
        : { text: `${entry.note || 'PDF'}`, cls: '' };
      const ref = getHistoryFileRef(entry);
      const isPdf = entry.to === 'PDF' || String(entry.filename || '').toLowerCase().endsWith('.pdf');
      const hasFile = Boolean(ref.blob || ref.uri || (ref.path && ref.directory));
      const canPreview = isPdf && hasFile;

      return `
        <article class="history-card" data-history-id="${escapeHtml(entry.id)}">
          <div class="history-top">
            <h3 class="history-name" title="${escapeHtml(entry.filename)}">${escapeHtml(entry.filename)}</h3>
            <span class="route-badge">${escapeHtml(entry.from)} &rarr; ${escapeHtml(entry.to)}</span>
          </div>
          <div class="history-bottom">
            <span>
              ${entry.originalSize > 0 ? `${formatBytes(entry.originalSize)} &rarr; ${formatBytes(entry.outputSize)}` : formatBytes(entry.outputSize)}
              ${delta.text ? ` · <strong class="${delta.cls === 'is-good' ? 'receipt-value is-good' : delta.cls === 'is-warn' ? 'receipt-value is-warn' : ''}" style="font-size:inherit">${escapeHtml(delta.text)}</strong>` : ''}
            </span>
            <span>${escapeHtml(formatTime(entry.timestamp))}</span>
          </div>
          ${entry.locationLabel ? `<p class="saved-path-note">Saved: ${escapeHtml(entry.locationLabel)}</p>` : ''}
          <div class="history-actions">
            ${canPreview ? `<button type="button" class="btn btn-secondary btn-sm" data-action="hist-preview">${isNativeAndroid() ? 'Open' : 'Preview'}</button>` : ''}
            ${hasFile ? `<button type="button" class="btn btn-ghost btn-sm" data-action="hist-share">Share</button>` : ''}
            <button type="button" class="btn btn-ghost btn-sm history-delete-btn" data-action="hist-delete" aria-label="Delete ${escapeHtml(entry.filename)} from history">Delete</button>
          </div>
        </article>
      `;
    })
    .join('');

  $$('[data-action="hist-preview"]', listEl).forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = btn.closest('.history-card').dataset.historyId;
      const entry = state.history.entries.find((e) => e.id === id);
      if (!entry) return;
      const ref = getHistoryFileRef(entry);
      await handleOpenPdfAction({ ...ref, historyId: entry.id, mimeType: 'application/pdf' });
    });
  });

  $$('[data-action="hist-share"]', listEl).forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = btn.closest('.history-card').dataset.historyId;
      const entry = state.history.entries.find((e) => e.id === id);
      if (!entry) return;
      const ref = getHistoryFileRef(entry);
      await handleShareAction({ ...ref, historyId: entry.id });
    });
  });

  $$('[data-action="hist-delete"]', listEl).forEach((btn) => {
    btn.addEventListener('click', () => {
      const id = btn.closest('.history-card').dataset.historyId;
      const idx = state.history.entries.findIndex((e) => e.id === id);
      if (idx >= 0) {
        state.history.entries.splice(idx, 1);
        sessionArtifacts.delete(id);
        saveHistory();
        renderHistory();
        showToast('Removed item from history.');
      }
    });
  });
}

// ==================== TAB 1: CONVERT ====================

function initConvertTab() {
  const dropzone = $('#convert-dropzone');
  const fileInput = $('#convert-file-input');
  const formatGroup = $('#convert-format-group');
  const qualityWrap = $('#convert-quality-wrap');
  const qualityInput = $('#convert-quality');
  const qualityOut = $('#convert-quality-out');
  const losslessNote = $('#convert-lossless-note');
  const runBtn = $('#convert-run-btn');
  const zipBtn = $('#convert-zip-btn');
  const clearBtn = $('#convert-clear-btn');

  function updateQualityVisibility() {
    const lossy = state.convert.targetFormat === 'jpg' || state.convert.targetFormat === 'webp';
    qualityWrap.hidden = !lossy;
    losslessNote.hidden = lossy;
  }

  bindDropzone(dropzone, fileInput, (files) => {
    const valid = files.filter(isImageFile);
    const skipped = files.length - valid.length;
    for (const file of valid) {
      state.convert.items.push({
        id: nextId('conv'),
        file,
        thumbUrl: URL.createObjectURL(file),
        sourceFormat: detectSourceFormat(file).toUpperCase(),
        status: 'ready',
        result: null,
        error: ''
      });
    }
    if (skipped > 0) showToast(`Skipped ${skipped} non-image file(s).`);
    renderConvertList();
  });

  bindRadioGroup(formatGroup, (btn) => {
    state.convert.targetFormat = btn.dataset.format;
    updateQualityVisibility();
    // Reset finished states so users can re-convert to the new format easily.
    for (const item of state.convert.items) {
      item.status = 'ready';
      item.result = null;
      item.error = '';
    }
    renderConvertList();
  });

  qualityInput.addEventListener('input', () => {
    const val = Number(qualityInput.value);
    state.convert.quality = val;
    qualityOut.textContent = `${Math.round(val * 100)}%`;
    syncSlider(qualityInput);
  });
  syncSlider(qualityInput);
  updateQualityVisibility();

  runBtn.addEventListener('click', async () => {
    if (!state.convert.items.length) return;
    runBtn.disabled = true;
    const targetLabel = state.convert.targetFormat.toUpperCase();
    let doneCount = 0;

    for (const item of state.convert.items) {
      item.status = 'working';
      item.error = '';
      renderConvertList();
      try {
        const res = await convertImageFile(item.file, {
          targetFormat: state.convert.targetFormat,
          quality: state.convert.quality
        });
        item.result = res;
        item.status = res.warning ? 'warn' : 'done';
        doneCount++;
        addHistoryEntry({
          category: 'convert',
          filename: res.filename,
          from: res.sourceFormat,
          to: res.targetFormat,
          originalSize: res.originalSize,
          outputSize: res.outputSize,
          savedBytes: res.savedBytes,
          savedPercent: res.savedPercent
        });
      } catch (err) {
        item.status = 'error';
        item.error = err?.message || 'Conversion failed.';
      }
      renderConvertList();
    }

    runBtn.disabled = false;
    if (doneCount > 0) {
      showToast(`Converted ${doneCount} file(s) to ${targetLabel}.`);
    }
  });

  zipBtn.addEventListener('click', async () => {
    const done = state.convert.items.filter((i) => i.result);
    if (!done.length || !window.JSZip) return;
    zipBtn.disabled = true;
    try {
      const zip = new window.JSZip();
      for (const item of done) {
        zip.file(item.result.filename, item.result.blob);
      }
      const blob = await zip.generateAsync({ type: 'blob', compression: 'DEFLATE' });
      const zipName = `filemorph_${state.convert.targetFormat}_batch.zip`;
      const exported = await handleExportAction(blob, zipName, { mimeType: 'application/zip' });
      if (exported.mode === 'android') {
        await handleShareAction({ ...exported, blob, filename: zipName, mimeType: 'application/zip' });
      }
    } catch (err) {
      showToast(err?.message || 'Could not create ZIP archive.');
    } finally {
      zipBtn.disabled = false;
    }
  });

  clearBtn.addEventListener('click', () => {
    for (const item of state.convert.items) {
      if (item.thumbUrl) URL.revokeObjectURL(item.thumbUrl);
    }
    state.convert.items = [];
    renderConvertList();
  });

  renderConvertList();
}

function renderConvertList() {
  const listEl = $('#convert-list');
  const runBtn = $('#convert-run-btn');
  const zipBtn = $('#convert-zip-btn');
  const clearBtn = $('#convert-clear-btn');

  const items = state.convert.items;
  const targetLabel = state.convert.targetFormat.toUpperCase();
  const doneItems = items.filter((i) => i.result);

  runBtn.disabled = items.length === 0;
  runBtn.textContent = items.length > 0 ? `Convert All (${items.length})` : 'Convert All';
  zipBtn.hidden = doneItems.length < 2;
  clearBtn.hidden = items.length === 0;

  if (items.length === 0) {
    listEl.innerHTML = '';
    return;
  }

  listEl.innerHTML = items
    .map((item) => {
      const statusMap = {
        ready: ['status-ready', 'Ready'],
        working: ['status-working', 'Converting…'],
        done: ['status-done', 'Done'],
        warn: ['status-warn', 'Done · Note'],
        error: ['status-error', 'Error']
      };
      const [statusCls, statusText] = statusMap[item.status] || statusMap.ready;
      const res = item.result;
      const delta = res ? formatDeltaBadge(res.originalSize, res.outputSize) : null;

      return `
        <article class="file-card" data-id="${escapeHtml(item.id)}">
          <div class="file-card-top">
            <img class="thumb" src="${escapeHtml(item.thumbUrl)}" alt="">
            <div class="file-meta">
              <h3 class="file-name" title="${escapeHtml(item.file.name)}">${escapeHtml(item.file.name)}</h3>
              <div class="file-sub">
                <span class="route-badge">${escapeHtml(item.sourceFormat)} &rarr; ${escapeHtml(targetLabel)}</span>
                <span>${formatBytes(item.file.size)}${res ? ` &rarr; <strong>${formatBytes(res.outputSize)}</strong>` : ''}</span>
                <span class="status-pill ${statusCls}">${statusText}</span>
              </div>
              ${res ? `<div class="file-sub">${res.width}&times;${res.height}px · <span class="receipt-value ${delta.cls}" style="font-size:inherit">${escapeHtml(delta.text)}</span>${state.convert.stripExif ? ' · <span class="status-pill status-done">EXIF stripped</span>' : ''}</div>` : ''}
            </div>
            <div class="file-actions">
              ${res ? `<button type="button" class="btn btn-secondary btn-sm" data-action="save">Save</button>` : ''}
              <button type="button" class="btn-icon" data-action="remove" aria-label="Remove ${escapeHtml(item.file.name)}">&times;</button>
            </div>
          </div>
          ${res?.warning ? `<div class="warning-banner">${escapeHtml(res.warning)}</div>` : ''}
          ${item.error ? `<div class="error-banner">${escapeHtml(item.error)}</div>` : ''}
        </article>
      `;
    })
    .join('');

  $$('[data-action="save"]', listEl).forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = btn.closest('.file-card').dataset.id;
      const item = state.convert.items.find((i) => i.id === id);
      if (item?.result) {
        try {
          await handleExportAction(item.result.blob, item.result.filename, {
            mimeType: item.result.mimeType
          });
        } catch {}
      }
    });
  });

  $$('[data-action="remove"]', listEl).forEach((btn) => {
    btn.addEventListener('click', () => {
      const id = btn.closest('.file-card').dataset.id;
      const idx = state.convert.items.findIndex((i) => i.id === id);
      if (idx >= 0) {
        const [removed] = state.convert.items.splice(idx, 1);
        if (removed.thumbUrl) URL.revokeObjectURL(removed.thumbUrl);
        renderConvertList();
      }
    });
  });
}

// ==================== TAB 2: COMPRESS ====================

function initCompressTab() {
  const dropzone = $('#compress-dropzone');
  const fileInput = $('#compress-file-input');
  const modeGroup = $('#compress-mode-group');
  const formatGroup = $('#compress-format-group');
  const manualWrap = $('#compress-manual-wrap');
  const targetWrap = $('#compress-target-wrap');
  const qualityInput = $('#compress-quality');
  const qualityOut = $('#compress-quality-out');
  const targetKbInput = $('#compress-target-kb');
  const targetPresets = $$('#target-kb-presets .chip-btn');
  const maxDimPresets = $$('#max-dim-presets .chip-btn');
  const maxWInput = $('#compress-max-w');
  const maxHInput = $('#compress-max-h');
  const runBtn = $('#compress-run-btn');
  const zipBtn = $('#compress-zip-btn');
  const clearBtn = $('#compress-clear-btn');

  function syncModeUI() {
    const isTarget = state.compress.mode === 'target';
    manualWrap.hidden = isTarget;
    targetWrap.hidden = !isTarget;
  }

  bindDropzone(dropzone, fileInput, (files) => {
    const valid = files.filter(isImageFile);
    const skipped = files.length - valid.length;
    for (const file of valid) {
      state.compress.items.push({
        id: nextId('cmp'),
        file,
        thumbUrl: URL.createObjectURL(file),
        sourceFormat: detectSourceFormat(file).toUpperCase(),
        status: 'ready',
        result: null,
        error: ''
      });
    }
    if (skipped > 0) showToast(`Skipped ${skipped} non-image file(s).`);
    renderCompressList();
  });

  bindRadioGroup(modeGroup, (btn) => {
    state.compress.mode = btn.dataset.mode;
    syncModeUI();
  });

  bindRadioGroup(formatGroup, (btn) => {
    state.compress.targetFormat = btn.dataset.format;
  });

  qualityInput.addEventListener('input', () => {
    const val = Number(qualityInput.value);
    state.compress.quality = val;
    qualityOut.textContent = val.toFixed(2);
    syncSlider(qualityInput);
  });
  syncSlider(qualityInput);

  targetPresets.forEach((chip) => {
    chip.addEventListener('click', () => {
      hapticTap('light');
      const kb = Number(chip.dataset.kb);
      state.compress.targetKb = kb;
      targetKbInput.value = String(kb);
      targetPresets.forEach((c) => c.classList.toggle('is-active', c === chip));
    });
  });

  targetKbInput.addEventListener('input', () => {
    const kb = Math.max(5, Number(targetKbInput.value) || 100);
    state.compress.targetKb = kb;
    targetPresets.forEach((c) => c.classList.toggle('is-active', Number(c.dataset.kb) === kb));
  });

  // One-tap quick size-target chips inside Manual mode jump straight to Target-KB mode.
  $$('#quick-target-chips .chip-btn').forEach((chip) => {
    chip.addEventListener('click', () => {
      hapticTap('light');
      const kb = Number(chip.dataset.quickKb) || 100;
      state.compress.mode = 'target';
      state.compress.targetKb = kb;
      targetKbInput.value = String(kb);
      $$('#compress-mode-group [role="radio"]').forEach((r) => {
        r.setAttribute('aria-checked', String(r.dataset.mode === 'target'));
      });
      targetPresets.forEach((c) => c.classList.toggle('is-active', Number(c.dataset.kb) === kb));
      syncModeUI();
      showToast(`Target set to <= ${kb} KB`);
    });
  });

  maxDimPresets.forEach((chip) => {
    chip.addEventListener('click', () => {
      hapticTap('light');
      const dim = Number(chip.dataset.dim) || 0;
      state.compress.maxWidth = dim;
      state.compress.maxHeight = dim;
      maxWInput.value = dim > 0 ? String(dim) : '';
      maxHInput.value = dim > 0 ? String(dim) : '';
      maxDimPresets.forEach((c) => c.classList.toggle('is-active', c === chip));
    });
  });

  function syncCustomDims() {
    state.compress.maxWidth = Math.max(0, Number(maxWInput.value) || 0);
    state.compress.maxHeight = Math.max(0, Number(maxHInput.value) || 0);
    maxDimPresets.forEach((c) => {
      const dim = Number(c.dataset.dim) || 0;
      c.classList.toggle('is-active', dim === state.compress.maxWidth && dim === state.compress.maxHeight);
    });
  }
  maxWInput.addEventListener('input', syncCustomDims);
  maxHInput.addEventListener('input', syncCustomDims);

  runBtn.addEventListener('click', async () => {
    if (!state.compress.items.length) return;
    runBtn.disabled = true;
    let doneCount = 0;

    for (const item of state.compress.items) {
      item.status = 'working';
      item.error = '';
      renderCompressList();
      try {
        const res = await compressImageFile(item.file, {
          mode: state.compress.mode,
          targetFormat: state.compress.targetFormat,
          quality: state.compress.quality,
          targetKb: state.compress.targetKb,
          maxWidth: state.compress.maxWidth,
          maxHeight: state.compress.maxHeight
        });
        item.result = res;
        item.status = res.warning ? 'warn' : 'done';
        doneCount++;
        addHistoryEntry({
          category: 'compress',
          filename: res.filename,
          from: res.sourceFormat,
          to: res.targetFormat,
          originalSize: res.originalSize,
          outputSize: res.outputSize,
          savedBytes: res.savedBytes,
          savedPercent: res.savedPercent
        });
      } catch (err) {
        item.status = 'error';
        item.error = err?.message || 'Compression failed.';
      }
      renderCompressList();
    }

    runBtn.disabled = false;
    if (doneCount > 0) {
      showToast(`Compressed ${doneCount} image(s).`);
    }
  });

  zipBtn.addEventListener('click', async () => {
    const done = state.compress.items.filter((i) => i.result);
    if (!done.length || !window.JSZip) return;
    zipBtn.disabled = true;
    try {
      const zip = new window.JSZip();
      for (const item of done) {
        zip.file(item.result.filename, item.result.blob);
      }
      const blob = await zip.generateAsync({ type: 'blob', compression: 'DEFLATE' });
      const exported = await handleExportAction(blob, 'filemorph_compressed.zip', {
        mimeType: 'application/zip'
      });
      if (exported.mode === 'android') {
        await handleShareAction({ ...exported, blob, filename: 'filemorph_compressed.zip', mimeType: 'application/zip' });
      }
    } catch (err) {
      showToast(err?.message || 'Could not create ZIP archive.');
    } finally {
      zipBtn.disabled = false;
    }
  });

  clearBtn.addEventListener('click', () => {
    for (const item of state.compress.items) {
      if (item.thumbUrl) URL.revokeObjectURL(item.thumbUrl);
    }
    state.compress.items = [];
    renderCompressList();
  });

  syncModeUI();
  renderCompressList();
}

function renderCompressList() {
  const listEl = $('#compress-list');
  const runBtn = $('#compress-run-btn');
  const zipBtn = $('#compress-zip-btn');
  const clearBtn = $('#compress-clear-btn');

  const items = state.compress.items;
  const doneItems = items.filter((i) => i.result);

  runBtn.disabled = items.length === 0;
  runBtn.textContent = items.length > 0 ? `Compress (${items.length})` : 'Compress Images';
  zipBtn.hidden = doneItems.length < 2;
  clearBtn.hidden = items.length === 0;

  if (!items.length) {
    listEl.innerHTML = '';
    return;
  }

  listEl.innerHTML = items
    .map((item) => {
      const res = item.result;
      const statusMap = {
        ready: ['status-ready', 'Ready'],
        working: ['status-working', 'Optimizing…'],
        done: ['status-done', 'Optimized'],
        warn: ['status-warn', 'Warning'],
        error: ['status-error', 'Error']
      };
      const [statusCls, statusText] = statusMap[item.status] || statusMap.ready;
      const delta = res ? formatDeltaBadge(res.originalSize, res.outputSize) : null;

      let receiptHtml = '';
      if (res) {
        const targetChip =
          res.mode === 'target'
            ? res.targetMet
              ? `<span class="status-pill status-done">&le; ${res.targetKb} KB ✓</span>`
              : `<span class="status-pill status-warn">&gt; ${res.targetKb} KB</span>`
            : '';

        receiptHtml = `
          <div class="receipt-grid" aria-label="Before and after comparison">
            <div class="receipt-cell">
              <span class="receipt-label">Before &rarr; After</span>
              <span class="receipt-value">${formatBytes(res.originalSize)} &rarr; ${formatBytes(res.outputSize)}</span>
            </div>
            <div class="receipt-cell">
              <span class="receipt-label">${res.largerThanInput ? 'Size Change' : 'Saved'}</span>
              <span class="receipt-value ${delta.cls}">${escapeHtml(delta.text)} ${targetChip}</span>
            </div>
            <div class="receipt-cell">
              <span class="receipt-label">Dimensions</span>
              <span class="receipt-value">${res.originalWidth}&times;${res.originalHeight} &rarr; ${res.outputWidth}&times;${res.outputHeight}</span>
            </div>
            <div class="receipt-cell">
              <span class="receipt-label">Settings Used</span>
              <span class="receipt-value">${escapeHtml(res.targetFormat)} · Q ${res.qualityUsed.toFixed(2)}${res.mode === 'target' ? ` (${res.iterations} tries)` : ''}${state.compress.stripExif ? ' · No EXIF' : ''}</span>
            </div>
          </div>
        `;
      }

      return `
        <article class="file-card" data-id="${escapeHtml(item.id)}">
          <div class="file-card-top">
            <img class="thumb" src="${escapeHtml(item.thumbUrl)}" alt="">
            <div class="file-meta">
              <h3 class="file-name" title="${escapeHtml(item.file.name)}">${escapeHtml(item.file.name)}</h3>
              <div class="file-sub">
                <span class="route-badge">${escapeHtml(item.sourceFormat)}${res ? ` &rarr; ${escapeHtml(res.targetFormat)}` : ''}</span>
                <span>${formatBytes(item.file.size)}</span>
                <span class="status-pill ${statusCls}">${statusText}</span>
              </div>
            </div>
            <div class="file-actions">
              ${res ? `<button type="button" class="btn btn-secondary btn-sm" data-action="save">Save</button>` : ''}
              <button type="button" class="btn-icon" data-action="remove" aria-label="Remove ${escapeHtml(item.file.name)}">&times;</button>
            </div>
          </div>
          ${receiptHtml}
          ${res?.warning ? `<div class="warning-banner">${escapeHtml(res.warning)}</div>` : ''}
          ${item.error ? `<div class="error-banner">${escapeHtml(item.error)}</div>` : ''}
        </article>
      `;
    })
    .join('');

  $$('[data-action="save"]', listEl).forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = btn.closest('.file-card').dataset.id;
      const item = state.compress.items.find((i) => i.id === id);
      if (item?.result) {
        try {
          await handleExportAction(item.result.blob, item.result.filename, {
            mimeType: item.result.mimeType
          });
        } catch {}
      }
    });
  });

  $$('[data-action="remove"]', listEl).forEach((btn) => {
    btn.addEventListener('click', () => {
      const id = btn.closest('.file-card').dataset.id;
      const idx = state.compress.items.findIndex((i) => i.id === id);
      if (idx >= 0) {
        const [removed] = state.compress.items.splice(idx, 1);
        if (removed.thumbUrl) URL.revokeObjectURL(removed.thumbUrl);
        renderCompressList();
      }
    });
  });
}

// ==================== TAB 3: PDF TOOLS ====================

function initPdfTab() {
  const modeGroup = $('#pdf-mode-group');
  const pdf2imgSection = $('#pdf2img-section');
  const img2pdfSection = $('#img2pdf-section');
  const pageToolsSection = $('#pagetools-section');
  const textEditSection = $('#textedit-section');

  bindRadioGroup(modeGroup, (btn) => {
    state.pdf.mode = btn.dataset.pdfmode;
    pdf2imgSection.hidden = state.pdf.mode !== 'pdf2img';
    img2pdfSection.hidden = state.pdf.mode !== 'img2pdf';
    pageToolsSection.hidden = state.pdf.mode !== 'pagetools';
    textEditSection.hidden = state.pdf.mode !== 'textedit';
  });

  initPdfToImages();
  initImagesToPdf();
  initPdfPageTools();
  initPdfTextEdit();
}

function initPdfToImages() {
  const dropzone = $('#pdf2img-dropzone');
  const fileInput = $('#pdf2img-file-input');
  const dropTitle = $('#pdf2img-drop-title');
  const dropSub = $('#pdf2img-drop-sub');
  const formatGroup = $('#pdf2img-format-group');
  const presetGroup = $('#pdf2img-preset-group');
  const progressWrap = $('#pdf2img-progress-wrap');
  const progressText = $('#pdf2img-progress-text');
  const progressPct = $('#pdf2img-progress-pct');
  const progressBar = $('#pdf2img-progress');
  const runBtn = $('#pdf2img-run-btn');
  const zipBtn = $('#pdf2img-zip-btn');
  const resultsEl = $('#pdf2img-results');

  function clearOldPdfUrls() {
    if (state.pdf.pdfResult?.pages) {
      for (const p of state.pdf.pdfResult.pages) {
        if (p.previewUrl) URL.revokeObjectURL(p.previewUrl);
      }
    }
    state.pdf.pdfResult = null;
  }

  bindDropzone(dropzone, fileInput, (files) => {
    const pdf = files.find(isPdfFile);
    if (!pdf) {
      showToast('Please select a valid .pdf file.');
      return;
    }
    clearOldPdfUrls();
    state.pdf.pdfFile = pdf;
    dropTitle.textContent = pdf.name;
    dropSub.textContent = `${formatBytes(pdf.size)} · Ready to extract pages`;
    runBtn.disabled = false;
    zipBtn.hidden = true;
    resultsEl.innerHTML = '';
  });

  bindRadioGroup(formatGroup, (btn) => {
    state.pdf.pdfFormat = btn.dataset.format;
  });

  bindRadioGroup(presetGroup, (btn) => {
    state.pdf.pdfPreset = btn.dataset.preset;
  });

  runBtn.addEventListener('click', async () => {
    if (!state.pdf.pdfFile) return;
    clearOldPdfUrls();
    resultsEl.innerHTML = '';
    zipBtn.hidden = true;
    runBtn.disabled = true;
    progressWrap.hidden = false;
    progressBar.value = 0;
    progressPct.textContent = '0%';
    progressText.textContent = 'Opening PDF…';

    try {
      const result = await pdfToImages(
        state.pdf.pdfFile,
        { format: state.pdf.pdfFormat, preset: state.pdf.pdfPreset },
        ({ current, total }) => {
          const pct = Math.round((current / total) * 100);
          progressBar.value = pct;
          progressPct.textContent = `${pct}%`;
          progressText.textContent = `Rendered page ${current} of ${total}`;
        }
      );

      state.pdf.pdfResult = result;
      zipBtn.hidden = result.pageCount === 0;
      renderPdf2ImgResults(result);

      addHistoryEntry({
        category: 'pdf',
        filename: `${result.baseName} (${result.pageCount}p)`,
        from: 'PDF',
        to: result.format,
        originalSize: result.originalSize,
        outputSize: result.totalBytes,
        savedBytes: 0,
        note: `${result.pageCount} page(s)`
      });

      showToast(`Extracted ${result.pageCount} page(s) to ${result.format}.`);
    } catch (err) {
      resultsEl.innerHTML = `<div class="error-banner">${escapeHtml(err?.message || 'Failed to convert PDF.')}</div>`;
      showToast('PDF conversion failed.');
    } finally {
      runBtn.disabled = false;
      setTimeout(() => {
        progressWrap.hidden = true;
      }, 600);
    }
  });

  zipBtn.addEventListener('click', async () => {
    const res = state.pdf.pdfResult;
    if (!res?.pages?.length) return;
    zipBtn.disabled = true;
    try {
      const zip = await bundlePagesAsZip(res.pages, res.baseName);
      const exported = await handleExportAction(zip.blob, zip.filename, {
        mimeType: 'application/zip'
      });
      if (exported.mode === 'android') {
        await handleShareAction({ ...exported, blob: zip.blob, filename: zip.filename, mimeType: 'application/zip' });
      }
    } catch (err) {
      showToast(err?.message || 'Could not bundle ZIP.');
    } finally {
      zipBtn.disabled = false;
    }
  });

  function renderPdf2ImgResults(result) {
    const summary = `
      <div class="summary-bar">
        <span>${result.pageCount} page${result.pageCount === 1 ? '' : 's'} ready (${escapeHtml(result.format)})</span>
        <span>${formatBytes(result.totalBytes)} total</span>
      </div>
    `;
    const cards = result.pages
      .map(
        (page) => `
          <article class="file-card" data-page="${page.pageNumber}">
            <div class="file-card-top">
              <img class="thumb thumb-pdf" src="${escapeHtml(page.previewUrl)}" alt="Page ${page.pageNumber} preview">
              <div class="file-meta">
                <h3 class="file-name">${escapeHtml(page.filename)}</h3>
                <div class="file-sub">
                  <span class="route-badge">Page ${page.pageNumber}/${result.pageCount}</span>
                  <span>${page.width}&times;${page.height}px</span>
                  <span>${formatBytes(page.size)}</span>
                </div>
              </div>
              <div class="file-actions">
                <button type="button" class="btn btn-secondary btn-sm" data-action="save-page">Save</button>
              </div>
            </div>
          </article>
        `
      )
      .join('');

    resultsEl.innerHTML = summary + cards;

    $$('[data-action="save-page"]', resultsEl).forEach((btn) => {
      btn.addEventListener('click', async () => {
        const pageNum = Number(btn.closest('.file-card').dataset.page);
        const page = result.pages.find((p) => p.pageNumber === pageNum);
        if (page) {
          try {
            await handleExportAction(page.blob, page.filename, {
              mimeType: page.mimeType
            });
          } catch {}
        }
      });
    });
  }
}

function initImagesToPdf() {
  const dropzone = $('#img2pdf-dropzone');
  const fileInput = $('#img2pdf-file-input');
  const pageSizeGroup = $('#img2pdf-pagesize-group');
  const marginGroup = $('#img2pdf-margin-group');
  const progressWrap = $('#img2pdf-progress-wrap');
  const progressText = $('#img2pdf-progress-text');
  const progressPct = $('#img2pdf-progress-pct');
  const progressBar = $('#img2pdf-progress');
  const runBtn = $('#img2pdf-run-btn');
  const clearBtn = $('#img2pdf-clear-btn');
  const receiptEl = $('#img2pdf-receipt');
  const listEl = $('#img2pdf-list');
  const announcer = $('#reorder-announcer');

  let announceTimer = null;
  function announce(msg) {
    announcer.textContent = '';
    clearTimeout(announceTimer);
    announceTimer = setTimeout(() => {
      announcer.textContent = msg;
    }, 120);
  }

  function moveNodeBefore(container, item, refNode) {
    if ('moveBefore' in Element.prototype && typeof container.moveBefore === 'function') {
      container.moveBefore(item, refNode || null);
    } else if (refNode) {
      refNode.before(item);
    } else {
      container.append(item);
    }
  }

  function flipAnimate(beforeRects) {
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    for (const el of $$('.reorder-item', listEl)) {
      const oldRect = beforeRects.get(el);
      if (!oldRect) continue;
      const newRect = el.getBoundingClientRect();
      const dx = oldRect.left - newRect.left;
      const dy = oldRect.top - newRect.top;
      if (Math.abs(dx) < 1 && Math.abs(dy) < 1) continue;
      el.animate(
        [{ translate: `${dx}px ${dy}px` }, { translate: '0px 0px' }],
        { duration: 190, easing: 'cubic-bezier(0.2, 0, 0, 1)' }
      );
    }
  }

  function syncOrderFromDom() {
    const ids = $$('.reorder-item', listEl).map((el) => el.dataset.id);
    const map = new Map(state.pdf.img2pdfItems.map((it) => [it.id, it]));
    state.pdf.img2pdfItems = ids.map((id) => map.get(id)).filter(Boolean);
    refreshOrderNumbersAndButtons();
  }

  function refreshOrderNumbersAndButtons() {
    const rows = $$('.reorder-item', listEl);
    rows.forEach((row, idx) => {
      const num = $('.order-num', row);
      if (num) num.textContent = String(idx + 1);
      const upBtn = $('[data-action="move-up"]', row);
      const downBtn = $('[data-action="move-down"]', row);
      if (upBtn) upBtn.disabled = idx === 0;
      if (downBtn) downBtn.disabled = idx === rows.length - 1;
    });
    runBtn.disabled = rows.length === 0;
    runBtn.textContent = rows.length > 0 ? `Create PDF (${rows.length})` : 'Create PDF';
    clearBtn.hidden = rows.length === 0;
  }

  // Pointer drag-and-drop reorder (per modern-web-guidance drag-and-drop guide)
  let dragState = null;

  function clearDropMarker() {
    delete listEl.dataset.drop;
    listEl.style.removeProperty('--drop-x');
    listEl.style.removeProperty('--drop-y');
    listEl.style.removeProperty('--drop-w');
  }

  function updateDropTarget(clientY) {
    if (!dragState) return null;
    const rows = $$('.reorder-item', listEl).filter((r) => r !== dragState.item);
    let refNode = null;
    let markerY = 0;

    if (rows.length > 0) {
      for (let i = 0; i < rows.length; i++) {
        const rect = rows[i].getBoundingClientRect();
        const mid = rect.top + rect.height / 2;
        if (clientY < mid) {
          refNode = rows[i];
          const prev = rows[i - 1];
          markerY = prev
            ? (prev.getBoundingClientRect().bottom + rect.top) / 2
            : rect.top - 4;
          break;
        }
      }
      if (!refNode) {
        const lastRect = rows[rows.length - 1].getBoundingClientRect();
        markerY = lastRect.bottom + 4;
      }
    }

    const isNoOp =
      refNode === dragState.origNext ||
      (!refNode && dragState.item === listEl.lastElementChild);

    if (isNoOp || rows.length === 0) {
      clearDropMarker();
    } else {
      const listRect = listEl.getBoundingClientRect();
      listEl.dataset.drop = 'true';
      listEl.style.setProperty('--drop-x', `${listRect.left + 8}px`);
      listEl.style.setProperty('--drop-y', `${markerY}px`);
      listEl.style.setProperty('--drop-w', `${Math.max(40, listRect.width - 16)}px`);
    }

    return refNode;
  }

  function finishDrag(cancelled) {
    if (!dragState) return;
    const { item, handle, pointerId, refNode } = dragState;
    dragState = null;

    document.documentElement.classList.remove('is-dragging-global');
    clearDropMarker();
    item.classList.remove('is-dragging');
    item.style.translate = '';

    try {
      if (handle.hasPointerCapture(pointerId)) {
        handle.releasePointerCapture(pointerId);
      }
    } catch {}

    if (cancelled) {
      announce('Reorder cancelled.');
      return;
    }

    const beforeRects = new Map(
      $$('.reorder-item', listEl).map((el) => [el, el.getBoundingClientRect()])
    );
    const currentNext = item.nextElementSibling;
    if (refNode !== currentNext) {
      moveNodeBefore(listEl, item, refNode);
      syncOrderFromDom();
      flipAnimate(beforeRects);
      const pos = $$('.reorder-item', listEl).indexOf(item) + 1;
      const name = $('.file-name', item)?.textContent || 'Image';
      announce(`Moved ${name} to position ${pos}.`);
    }
  }

  document.addEventListener('pointermove', (e) => {
    if (!dragState || e.pointerId !== dragState.pointerId) return;
    const dy = e.clientY - dragState.startY;
    dragState.item.style.translate = `0px ${dy}px`;
    dragState.refNode = updateDropTarget(e.clientY);
  });

  document.addEventListener('pointerup', (e) => {
    if (!dragState || e.pointerId !== dragState.pointerId) return;
    finishDrag(false);
  });

  document.addEventListener('pointercancel', (e) => {
    if (!dragState || e.pointerId !== dragState.pointerId) return;
    finishDrag(true);
  });

  document.addEventListener('keydown', (e) => {
    if (dragState && e.key === 'Escape') {
      e.preventDefault();
      finishDrag(true);
    }
  });

  function renderImg2PdfList() {
    const items = state.pdf.img2pdfItems;
    if (!items.length) {
      listEl.innerHTML = '';
      refreshOrderNumbersAndButtons();
      return;
    }

    listEl.innerHTML = items
      .map(
        (item, idx) => `
          <div class="reorder-item" data-id="${escapeHtml(item.id)}">
            <button type="button" class="drag-handle" aria-label="Drag to reorder ${escapeHtml(item.file.name)}" title="Drag to reorder">
              <svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor" aria-hidden="true">
                <circle cx="9" cy="6" r="1.5"></circle><circle cx="15" cy="6" r="1.5"></circle>
                <circle cx="9" cy="12" r="1.5"></circle><circle cx="15" cy="12" r="1.5"></circle>
                <circle cx="9" cy="18" r="1.5"></circle><circle cx="15" cy="18" r="1.5"></circle>
              </svg>
            </button>
            <span class="order-num">${idx + 1}</span>
            <img class="thumb" src="${escapeHtml(item.thumbUrl)}" alt="" style="width:42px;height:42px;">
            <div class="file-meta">
              <h3 class="file-name" title="${escapeHtml(item.file.name)}">${escapeHtml(item.file.name)}</h3>
              <div class="file-sub"><span>${formatBytes(item.file.size)}</span></div>
            </div>
            <div class="reorder-controls">
              <button type="button" class="btn-icon" data-action="move-up" aria-label="Move ${escapeHtml(item.file.name)} up" ${idx === 0 ? 'disabled' : ''}>
                <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="18 15 12 9 6 15"></polyline></svg>
              </button>
              <button type="button" class="btn-icon" data-action="move-down" aria-label="Move ${escapeHtml(item.file.name)} down" ${idx === items.length - 1 ? 'disabled' : ''}>
                <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="6 9 12 15 18 9"></polyline></svg>
              </button>
              <button type="button" class="btn-icon" data-action="remove" aria-label="Remove ${escapeHtml(item.file.name)}">&times;</button>
            </div>
          </div>
        `
      )
      .join('');

    $$('.reorder-item', listEl).forEach((row) => {
      const handle = $('.drag-handle', row);
      handle.addEventListener('pointerdown', (e) => {
        if (e.button !== 0 || dragState) return;
        e.preventDefault();
        try {
          handle.setPointerCapture(e.pointerId);
        } catch {}
        dragState = {
          item: row,
          handle,
          pointerId: e.pointerId,
          startY: e.clientY,
          origNext: row.nextElementSibling,
          refNode: row.nextElementSibling
        };
        row.classList.add('is-dragging');
        document.documentElement.classList.add('is-dragging-global');
      });

      const upBtn = $('[data-action="move-up"]', row);
      const downBtn = $('[data-action="move-down"]', row);
      const removeBtn = $('[data-action="remove"]', row);

      upBtn.addEventListener('click', () => {
        const prev = row.previousElementSibling;
        if (!prev) return;
        const beforeRects = new Map(
          $$('.reorder-item', listEl).map((el) => [el, el.getBoundingClientRect()])
        );
        moveNodeBefore(listEl, row, prev);
        syncOrderFromDom();
        flipAnimate(beforeRects);
        const pos = $$('.reorder-item', listEl).indexOf(row) + 1;
        announce(`Moved to page ${pos}.`);
        (upBtn.disabled ? downBtn : upBtn).focus({ preventScroll: true });
      });

      downBtn.addEventListener('click', () => {
        const next = row.nextElementSibling;
        if (!next) return;
        const beforeRects = new Map(
          $$('.reorder-item', listEl).map((el) => [el, el.getBoundingClientRect()])
        );
        moveNodeBefore(listEl, row, next.nextElementSibling);
        syncOrderFromDom();
        flipAnimate(beforeRects);
        const pos = $$('.reorder-item', listEl).indexOf(row) + 1;
        announce(`Moved to page ${pos}.`);
        (downBtn.disabled ? upBtn : downBtn).focus({ preventScroll: true });
      });

      removeBtn.addEventListener('click', () => {
        const id = row.dataset.id;
        const idx = state.pdf.img2pdfItems.findIndex((i) => i.id === id);
        if (idx >= 0) {
          const [removed] = state.pdf.img2pdfItems.splice(idx, 1);
          if (removed.thumbUrl) URL.revokeObjectURL(removed.thumbUrl);
          row.remove();
          refreshOrderNumbersAndButtons();
          announce(`Removed ${removed.file.name}.`);
        }
      });
    });

    refreshOrderNumbersAndButtons();
  }

  bindDropzone(dropzone, fileInput, (files) => {
    const valid = files.filter(isImageFile);
    const skipped = files.length - valid.length;
    for (const file of valid) {
      state.pdf.img2pdfItems.push({
        id: nextId('i2p'),
        file,
        thumbUrl: URL.createObjectURL(file)
      });
    }
    if (skipped > 0) showToast(`Skipped ${skipped} non-image file(s).`);
    receiptEl.innerHTML = '';
    renderImg2PdfList();
  });

  bindRadioGroup(pageSizeGroup, (btn) => {
    state.pdf.img2pdfPageSize = btn.dataset.pagesize;
  });

  bindRadioGroup(marginGroup, (btn) => {
    state.pdf.img2pdfMargin = Number(btn.dataset.margin) || 0;
  });

  clearBtn.addEventListener('click', () => {
    for (const item of state.pdf.img2pdfItems) {
      if (item.thumbUrl) URL.revokeObjectURL(item.thumbUrl);
    }
    state.pdf.img2pdfItems = [];
    state.pdf.img2pdfResult = null;
    receiptEl.innerHTML = '';
    renderImg2PdfList();
  });

  runBtn.addEventListener('click', async () => {
    if (!state.pdf.img2pdfItems.length) return;
    runBtn.disabled = true;
    progressWrap.hidden = false;
    progressBar.value = 0;
    progressPct.textContent = '0%';
    progressText.textContent = 'Building PDF…';

    try {
      const files = state.pdf.img2pdfItems.map((i) => i.file);
      const res = await imagesToPdf(
        files,
        { pageSize: state.pdf.img2pdfPageSize, marginMm: state.pdf.img2pdfMargin },
        ({ current, total }) => {
          const pct = Math.round((current / total) * 100);
          progressBar.value = pct;
          progressPct.textContent = `${pct}%`;
          progressText.textContent = `Added image ${current} of ${total}`;
        }
      );

      const customBase = ($('#img2pdf-export-name')?.value || '').trim().replace(/\.pdf$/i, '').replace(/[<>:"/\\|?*\x00-\x1f]/g, '_');
      if (customBase) {
        res.filename = `${customBase}.pdf`;
      }

      // On Android, persist right away so it's visible in storage & reopenable from History.
      let exported = null;
      if (isNativeAndroid()) {
        try {
          exported = await saveExportFile(res.blob, res.filename, {
            mimeType: 'application/pdf',
            triggerWebDownload: false
          });
        } catch (saveErr) {
          showToast(saveErr?.message || 'PDF created, tap Share / Save to export.');
        }
      }

      const historyId = addHistoryEntry(
        {
          category: 'pdf',
          filename: exported?.filename || res.filename,
          from: `${res.pageCount} IMG`,
          to: 'PDF',
          mimeType: 'application/pdf',
          originalSize: res.totalInputSize,
          outputSize: res.size,
          savedBytes: res.totalInputSize - res.size,
          note: `${res.pageCount} page(s)`,
          uri: exported?.uri || null,
          path: exported?.path || null,
          directory: exported?.directory || null,
          locationLabel: exported?.locationLabel || ''
        },
        res.blob
      );

      state.pdf.img2pdfResult = { ...res, exported, historyId };
      receiptEl.innerHTML = `
        <article class="file-card">
          <div class="file-card-top">
            <div class="dropzone-icon" style="margin:0;width:44px;height:44px;border-radius:11px;" aria-hidden="true">
              <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"></path><polyline points="14 2 14 8 20 8"></polyline></svg>
            </div>
            <div class="file-meta">
              <h3 class="file-name">${escapeHtml(exported?.filename || res.filename)}</h3>
              <div class="file-sub">
                <span class="route-badge">${res.pageCount} page${res.pageCount === 1 ? '' : 's'}</span>
                <span>${formatBytes(res.size)}</span>
                <span class="status-pill status-done">${exported ? 'Saved' : 'Ready'}</span>
              </div>
              ${exported?.locationLabel ? `<p class="saved-path-note">Saved to ${escapeHtml(exported.locationLabel)}</p>` : ''}
            </div>
          </div>
          <div class="receipt-actions-row">
            <button type="button" id="img2pdf-preview-btn" class="btn btn-secondary btn-sm">${isNativeAndroid() ? 'Open PDF' : 'Preview'}</button>
            <button type="button" id="img2pdf-share-btn" class="btn btn-ghost btn-sm">Share / Save</button>
            <button type="button" id="img2pdf-save-btn" class="btn btn-primary btn-sm">${isNativeAndroid() ? 'Save Copy' : 'Download'}</button>
          </div>
        </article>
      `;

      const buildFileRef = () => ({
        blob: res.blob,
        filename: exported?.filename || res.filename,
        mimeType: 'application/pdf',
        uri: exported?.uri || null,
        path: exported?.path || null,
        directory: exported?.directory || null,
        historyId
      });

      $('#img2pdf-preview-btn').addEventListener('click', async () => {
        await handleOpenPdfAction(buildFileRef());
      });

      $('#img2pdf-share-btn').addEventListener('click', async () => {
        const shareRes = await handleShareAction(buildFileRef());
        if (shareRes?.exported) {
          exported = shareRes.exported;
        }
      });

      $('#img2pdf-save-btn').addEventListener('click', async () => {
        try {
          const saved = await handleExportAction(res.blob, res.filename, {
            mimeType: 'application/pdf',
            historyId
          });
          if (saved?.mode === 'android') exported = saved;
        } catch {}
      });

      showToast(
        exported?.locationLabel
          ? `Saved ${exported.filename} to ${exported.locationLabel}`
          : `Created ${res.filename} (${res.pageCount} page${res.pageCount === 1 ? '' : 's'}).`
      );
    } catch (err) {
      receiptEl.innerHTML = `<div class="error-banner">${escapeHtml(err?.message || 'Failed to create PDF.')}</div>`;
      showToast('PDF creation failed.');
    } finally {
      runBtn.disabled = false;
      setTimeout(() => {
        progressWrap.hidden = true;
      }, 600);
    }
  });

  renderImg2PdfList();
}

// ==================== SHARED PDF RECEIPT HELPER ====================

async function renderAndPersistPdfReceipt({ containerEl, res, fromLabel }) {
  let exported = null;
  if (isNativeAndroid()) {
    try {
      exported = await saveExportFile(res.blob, res.filename, {
        mimeType: 'application/pdf',
        triggerWebDownload: false
      });
    } catch (saveErr) {
      showToast(saveErr?.message || 'PDF created — tap Share / Save to export.');
    }
  }

  const totalInput = Number(res.totalInputSize || 0);
  const historyId = addHistoryEntry(
    {
      category: 'pdf',
      filename: exported?.filename || res.filename,
      from: fromLabel,
      to: 'PDF',
      mimeType: 'application/pdf',
      originalSize: totalInput,
      outputSize: res.size,
      savedBytes: totalInput > 0 ? totalInput - res.size : 0,
      note: `${res.pageCount} page(s)`,
      uri: exported?.uri || null,
      path: exported?.path || null,
      directory: exported?.directory || null,
      locationLabel: exported?.locationLabel || ''
    },
    res.blob
  );

  const uid = nextId('pdfr');
  containerEl.innerHTML = `
    <article class="file-card" id="${uid}">
      <div class="file-card-top">
        <div class="dropzone-icon" style="margin:0;width:44px;height:44px;border-radius:11px;" aria-hidden="true">
          <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"></path><polyline points="14 2 14 8 20 8"></polyline></svg>
        </div>
        <div class="file-meta">
          <h3 class="file-name">${escapeHtml(exported?.filename || res.filename)}</h3>
          <div class="file-sub">
            <span class="route-badge">${res.pageCount} page${res.pageCount === 1 ? '' : 's'}</span>
            <span>${formatBytes(res.size)}</span>
            <span class="status-pill status-done">${exported ? 'Saved' : 'Ready'}</span>
          </div>
          ${exported?.locationLabel ? `<p class="saved-path-note">Saved to ${escapeHtml(exported.locationLabel)}</p>` : ''}
        </div>
      </div>
      <div class="receipt-actions-row">
        <button type="button" class="btn btn-secondary btn-sm" data-role="preview">${isNativeAndroid() ? 'Open PDF' : 'Preview'}</button>
        <button type="button" class="btn btn-ghost btn-sm" data-role="share">Share / Save</button>
        <button type="button" class="btn btn-primary btn-sm" data-role="download">${isNativeAndroid() ? 'Save Copy' : 'Download'}</button>
      </div>
    </article>
  `;

  const card = document.getElementById(uid);
  const buildRef = () => ({
    blob: res.blob,
    filename: exported?.filename || res.filename,
    mimeType: 'application/pdf',
    uri: exported?.uri || null,
    path: exported?.path || null,
    directory: exported?.directory || null,
    historyId
  });

  $('[data-role="preview"]', card).addEventListener('click', () => handleOpenPdfAction(buildRef()));
  $('[data-role="share"]', card).addEventListener('click', async () => {
    const shareRes = await handleShareAction(buildRef());
    if (shareRes?.exported) exported = shareRes.exported;
  });
  $('[data-role="download"]', card).addEventListener('click', async () => {
    try {
      const saved = await handleExportAction(res.blob, res.filename, {
        mimeType: 'application/pdf',
        historyId
      });
      if (saved?.mode === 'android') exported = saved;
    } catch {}
  });

  showToast(
    exported?.locationLabel
      ? `Saved ${exported.filename} to ${exported.locationLabel}`
      : `Created ${res.filename} (${res.pageCount} page${res.pageCount === 1 ? '' : 's'}).`
  );
  hapticNotify('success');

  return { exported, historyId };
}

// ==================== TAB: DOCUMENT SCANNER ====================

function initScanTab() {
  const cameraInput = $('#scan-camera-input');
  const galleryInput = $('#scan-gallery-input');
  const cameraBtn = $('#scan-camera-btn');
  const galleryBtn = $('#scan-gallery-btn');
  const editorCard = $('#scan-editor-card');
  const sourceMeta = $('#scan-source-meta');
  const stage = $('#scan-stage');
  const sourceCanvas = $('#scan-source-canvas');
  const quadPoly = $('#scan-quad-poly');
  const cornerHandles = $$('.scan-corner-handle', stage);
  const autoBtn = $('#scan-auto-btn');
  const resetBtn = $('#scan-reset-btn');
  const rotateBtn = $('#scan-rotate-btn');
  const presetGroup = $('#scan-preset-group');
  const previewCanvas = $('#scan-preview-canvas');
  const previewDims = $('#scan-preview-dims');
  const addPageBtn = $('#scan-add-page-btn');
  const discardBtn = $('#scan-discard-btn');
  const queueCard = $('#scan-queue-card');
  const queueTitle = $('#scan-queue-title');
  const queueList = $('#scan-queue-list');
  const clearQueueBtn = $('#scan-clear-queue-btn');
  const exportPdfBtn = $('#scan-export-pdf-btn');
  const exportZipBtn = $('#scan-export-zip-btn');
  const receiptEl = $('#scan-receipt');
  const loupeCanvas = $('#scan-loupe');

  cameraBtn.addEventListener('click', async () => {
    if (isNativeAndroid()) {
      const nativeRes = await tryNativeDocumentScan({ pageLimit: 12 });
      if (nativeRes.handled) {
        if (nativeRes.files?.length) {
          await handlePickedFiles(nativeRes.files);
        }
        return;
      }
    }
    cameraInput.click();
  });
  galleryBtn.addEventListener('click', () => galleryInput.click());

  function updateLoupe(cornerIdx) {
    const src = state.scan.sourceCanvas;
    if (!loupeCanvas || !src) return;
    const pt = state.scan.corners[cornerIdx];
    if (!pt) return;

    const size = loupeCanvas.width;
    const zoom = 2.6;
    const sampleSize = Math.max(24, Math.min(src.width, src.height) / (4.5 * zoom));
    const cx = pt.x * src.width;
    const cy = pt.y * src.height;

    const lctx = loupeCanvas.getContext('2d');
    lctx.clearRect(0, 0, size, size);
    lctx.fillStyle = '#0f172a';
    lctx.fillRect(0, 0, size, size);

    lctx.drawImage(
      src,
      cx - sampleSize / 2,
      cy - sampleSize / 2,
      sampleSize,
      sampleSize,
      0,
      0,
      size,
      size
    );

    // Draw crisp center crosshair
    const mid = size / 2;
    lctx.strokeStyle = 'rgba(255,255,255,0.9)';
    lctx.lineWidth = 2.5;
    lctx.beginPath();
    lctx.moveTo(mid - 14, mid); lctx.lineTo(mid + 14, mid);
    lctx.moveTo(mid, mid - 14); lctx.lineTo(mid, mid + 14);
    lctx.stroke();

    lctx.strokeStyle = '#2563eb';
    lctx.lineWidth = 1.4;
    lctx.beginPath();
    lctx.moveTo(mid - 13, mid); lctx.lineTo(mid + 13, mid);
    lctx.moveTo(mid, mid - 13); lctx.lineTo(mid, mid + 13);
    lctx.stroke();

    // Position above handle, flipping below if near top edge so it never clips.
    const clampedLeft = Math.min(0.86, Math.max(0.14, pt.x));
    loupeCanvas.style.left = `${(clampedLeft * 100).toFixed(2)}%`;
    loupeCanvas.style.top = `${(pt.y * 100).toFixed(2)}%`;
    loupeCanvas.classList.toggle('is-below', pt.y < 0.28);
    loupeCanvas.hidden = false;
  }

  function hideLoupe() {
    if (loupeCanvas) loupeCanvas.hidden = true;
  }

  let warpTimer = null;
  let previewSeq = 0;

  function drawSourceToEditor() {
    const src = state.scan.sourceCanvas;
    if (!src) return;
    sourceCanvas.width = src.width;
    sourceCanvas.height = src.height;
    const ctx = sourceCanvas.getContext('2d');
    ctx.drawImage(src, 0, 0);
    sourceMeta.textContent = `${src.width}×${src.height}px`;
  }

  function renderCornerOverlay() {
    const pts = state.scan.corners;
    quadPoly.setAttribute(
      'points',
      pts.map((p) => `${(p.x * 100).toFixed(2)},${(p.y * 100).toFixed(2)}`).join(' ')
    );
    cornerHandles.forEach((handle, i) => {
      handle.style.left = `${(pts[i].x * 100).toFixed(2)}%`;
      handle.style.top = `${(pts[i].y * 100).toFixed(2)}%`;
    });
  }

  function updatePreview(immediate = false) {
    const seq = ++previewSeq;
    const run = async () => {
      const src = state.scan.sourceCanvas;
      if (!src) return;
      // Use capped preview resolution (640px) during interactive drag/preset switching.
      const warped = warpPerspective(src, state.scan.corners, { maxOutputDim: 640 });
      if (seq !== previewSeq) {
        warped.width = 0;
        warped.height = 0;
        return;
      }
      if (state.scan.warpedBaseCanvas && state.scan.warpedBaseCanvas !== warped) {
        state.scan.warpedBaseCanvas.width = 0;
        state.scan.warpedBaseCanvas.height = 0;
      }
      state.scan.warpedBaseCanvas = warped;
      if (state.scan.showBefore) {
        previewCanvas.width = warped.width;
        previewCanvas.height = warped.height;
        previewCanvas.getContext('2d').drawImage(warped, 0, 0);
        previewDims.textContent = `${warped.width}×${warped.height}`;
        return;
      }
      const filtered = await applyScanPresetAsync(warped, state.scan.preset);
      if (seq !== previewSeq) {
        filtered.width = 0;
        filtered.height = 0;
        return;
      }
      previewCanvas.width = filtered.width;
      previewCanvas.height = filtered.height;
      previewCanvas.getContext('2d').drawImage(filtered, 0, 0);
      previewDims.textContent = `${filtered.width}×${filtered.height}`;
      filtered.width = 0;
      filtered.height = 0;
    };

    clearTimeout(warpTimer);
    if (immediate) run();
    else warpTimer = setTimeout(run, 65);
  }

  async function applyPresetPreviewOnly() {
    if (!state.scan.warpedBaseCanvas) {
      updatePreview(true);
      return;
    }
    const seq = ++previewSeq;
    const filtered = await applyScanPresetAsync(state.scan.warpedBaseCanvas, state.scan.preset);
    if (seq !== previewSeq) {
      filtered.width = 0;
      filtered.height = 0;
      return;
    }
    previewCanvas.width = filtered.width;
    previewCanvas.height = filtered.height;
    previewCanvas.getContext('2d').drawImage(filtered, 0, 0);
    filtered.width = 0;
    filtered.height = 0;
  }

  async function loadFileIntoEditor(file) {
    try {
      const loaded = await loadScanSource(file, 1600);
      state.scan.sourceCanvas = loaded.canvas;
      state.scan.originalName = loaded.originalName;
      state.scan.corners = await detectAutoBoundsAsync(loaded.canvas);
      state.scan.warpedBaseCanvas = null;
      editorCard.hidden = false;
      drawSourceToEditor();
      renderCornerOverlay();
      updatePreview(true);
    } catch (err) {
      showToast(err?.message || 'Could not load image for scanning.');
    }
  }

  async function handlePickedFiles(files) {
    const imgs = Array.from(files || []).filter(isImageFile);
    if (!imgs.length) {
      showToast('Please select a valid image.');
      return;
    }
    const [first, ...rest] = imgs;
    if (rest.length > 0) {
      state.scan.pendingFiles.push(...rest);
      showToast(`Loaded 1 of ${imgs.length} — tap Add Page to continue.`);
    }
    await loadFileIntoEditor(first);
  }

  cameraInput.addEventListener('change', () => {
    handlePickedFiles(cameraInput.files);
    cameraInput.value = '';
  });

  galleryInput.addEventListener('change', () => {
    handlePickedFiles(galleryInput.files);
    galleryInput.value = '';
  });

  // Draggable 4-corner handles with pointer capture
  let activeCorner = null;

  cornerHandles.forEach((handle) => {
    const idx = Number(handle.dataset.corner);

    handle.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 || !state.scan.sourceCanvas) return;
      e.preventDefault();
      try { handle.setPointerCapture(e.pointerId); } catch {}
      activeCorner = { idx, handle, pointerId: e.pointerId };
      handle.classList.add('is-active');
      updateLoupe(idx);
    });

    handle.addEventListener('pointermove', (e) => {
      if (!activeCorner || activeCorner.pointerId !== e.pointerId || activeCorner.idx !== idx) return;
      const rect = stage.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      const x = Math.min(0.99, Math.max(0.01, (e.clientX - rect.left) / rect.width));
      const y = Math.min(0.99, Math.max(0.01, (e.clientY - rect.top) / rect.height));
      state.scan.corners[idx] = { x, y };
      renderCornerOverlay();
      updateLoupe(idx);
      updatePreview(false);
    });

    const endCornerDrag = (e) => {
      if (!activeCorner || activeCorner.pointerId !== e.pointerId || activeCorner.idx !== idx) return;
      handle.classList.remove('is-active');
      activeCorner = null;
      hideLoupe();
      updatePreview(true);
    };
    handle.addEventListener('pointerup', endCornerDrag);
    handle.addEventListener('pointercancel', endCornerDrag);

    // Keyboard nudging for accessibility
    handle.addEventListener('keydown', (e) => {
      const step = e.shiftKey ? 0.05 : 0.01;
      const p = state.scan.corners[idx];
      if (!p) return;
      let changed = false;
      if (e.key === 'ArrowLeft') { p.x = Math.max(0.01, p.x - step); changed = true; }
      else if (e.key === 'ArrowRight') { p.x = Math.min(0.99, p.x + step); changed = true; }
      else if (e.key === 'ArrowUp') { p.y = Math.max(0.01, p.y - step); changed = true; }
      else if (e.key === 'ArrowDown') { p.y = Math.min(0.99, p.y + step); changed = true; }
      if (changed) {
        e.preventDefault();
        renderCornerOverlay();
        updatePreview(false);
      }
    });
  });

  autoBtn.addEventListener('click', async () => {
    if (!state.scan.sourceCanvas) return;
    hapticTap('light');
    state.scan.corners = await detectAutoBoundsAsync(state.scan.sourceCanvas);
    renderCornerOverlay();
    updatePreview(true);
    showToast('Auto-detected document bounds.');
  });

  resetBtn.addEventListener('click', () => {
    if (!state.scan.sourceCanvas) return;
    hapticTap('light');
    state.scan.corners = defaultCorners(0.04);
    renderCornerOverlay();
    updatePreview(true);
  });

  rotateBtn.addEventListener('click', () => {
    if (!state.scan.sourceCanvas) return;
    hapticTap('light');
    state.scan.sourceCanvas = rotateCanvas90(state.scan.sourceCanvas, 1);
    state.scan.corners = defaultCorners(0.06);
    drawSourceToEditor();
    renderCornerOverlay();
    updatePreview(true);
  });

  bindRadioGroup(presetGroup, (btn) => {
    state.scan.preset = btn.dataset.preset;
    state.scan.showBefore = false;
    syncBeforeAfterUI();
    applyPresetPreviewOnly();
  });

  const viewAfterBtn = $('#scan-view-after');
  const viewBeforeBtn = $('#scan-view-before');
  const viewCaption = $('#scan-view-caption');
  const scanNavBadge = $('#scan-nav-badge');
  const scanExportNameInput = $('#scan-export-name');

  if (scanExportNameInput && !scanExportNameInput.value) {
    scanExportNameInput.value = `FileMorph_Scan_${new Date().toISOString().slice(0, 10)}`;
  }

  function syncBeforeAfterUI() {
    const showingBefore = Boolean(state.scan.showBefore);
    viewAfterBtn?.classList.toggle('is-active', !showingBefore);
    viewAfterBtn?.setAttribute('aria-pressed', String(!showingBefore));
    viewBeforeBtn?.classList.toggle('is-active', showingBefore);
    viewBeforeBtn?.setAttribute('aria-pressed', String(showingBefore));
    if (viewCaption) {
      const label = SCAN_PRESETS.find((x) => x.id === state.scan.preset)?.label || state.scan.preset;
      viewCaption.textContent = showingBefore ? 'Original perspective-corrected' : `${label} preset preview`;
    }
  }

  viewAfterBtn?.addEventListener('click', () => {
    state.scan.showBefore = false;
    syncBeforeAfterUI();
    applyPresetPreviewOnly();
  });

  viewBeforeBtn?.addEventListener('click', () => {
    state.scan.showBefore = true;
    syncBeforeAfterUI();
    if (state.scan.warpedBaseCanvas) {
      previewCanvas.width = state.scan.warpedBaseCanvas.width;
      previewCanvas.height = state.scan.warpedBaseCanvas.height;
      previewCanvas.getContext('2d').drawImage(state.scan.warpedBaseCanvas, 0, 0);
    }
  });

  syncBeforeAfterUI();

  function renderScanQueue() {
    const pages = state.scan.pages;
    queueCard.hidden = pages.length === 0;
    queueTitle.textContent = `Scanned Pages (${pages.length})`;

    if (scanNavBadge) {
      scanNavBadge.hidden = pages.length === 0;
      scanNavBadge.textContent = String(pages.length);
    }

    if (!pages.length) {
      queueList.innerHTML = '';
      return;
    }

    queueList.innerHTML = pages
      .map((p, idx) => {
        const presetLabel = SCAN_PRESETS.find((x) => x.id === p.preset)?.label || p.preset;
        return `
          <article class="file-card" data-id="${escapeHtml(p.id)}">
            <div class="file-card-top">
              <span class="order-num">${idx + 1}</span>
              <img class="thumb thumb-pdf" src="${escapeHtml(p.thumbUrl)}" alt="Scanned page ${idx + 1}">
              <div class="file-meta">
                <h3 class="file-name">${escapeHtml(p.filename)}</h3>
                <div class="file-sub">
                  <span class="route-badge">${escapeHtml(presetLabel)}</span>
                  <span>${p.width}&times;${p.height}px</span>
                  <span>${formatBytes(p.blob.size)}</span>
                </div>
              </div>
              <div class="reorder-controls">
                <button type="button" class="btn-icon" data-action="up" aria-label="Move page ${idx + 1} up" ${idx === 0 ? 'disabled' : ''}>
                  <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.2"><polyline points="18 15 12 9 6 15"></polyline></svg>
                </button>
                <button type="button" class="btn-icon" data-action="down" aria-label="Move page ${idx + 1} down" ${idx === pages.length - 1 ? 'disabled' : ''}>
                  <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.2"><polyline points="6 9 12 15 18 9"></polyline></svg>
                </button>
                <button type="button" class="btn-icon" data-action="remove" aria-label="Remove page ${idx + 1}">&times;</button>
              </div>
            </div>
          </article>
        `;
      })
      .join('');

    $$('.file-card', queueList).forEach((card) => {
      const id = card.dataset.id;
      const idx = state.scan.pages.findIndex((x) => x.id === id);
      $('[data-action="up"]', card)?.addEventListener('click', () => {
        if (idx <= 0) return;
        const tmp = state.scan.pages[idx - 1];
        state.scan.pages[idx - 1] = state.scan.pages[idx];
        state.scan.pages[idx] = tmp;
        renderScanQueue();
      });
      $('[data-action="down"]', card)?.addEventListener('click', () => {
        if (idx < 0 || idx >= state.scan.pages.length - 1) return;
        const tmp = state.scan.pages[idx + 1];
        state.scan.pages[idx + 1] = state.scan.pages[idx];
        state.scan.pages[idx] = tmp;
        renderScanQueue();
      });
      $('[data-action="remove"]', card)?.addEventListener('click', () => {
        if (idx < 0) return;
        const [removed] = state.scan.pages.splice(idx, 1);
        if (removed.thumbUrl) URL.revokeObjectURL(removed.thumbUrl);
        renderScanQueue();
      });
    });
  }

  addPageBtn.addEventListener('click', async () => {
    if (!state.scan.sourceCanvas) return;
    addPageBtn.disabled = true;
    try {
      const fullWarped = warpPerspective(state.scan.sourceCanvas, state.scan.corners, { maxOutputDim: 1600 });
      const filtered = await applyScanPresetAsync(fullWarped, state.scan.preset);
      fullWarped.width = 0;
      fullWarped.height = 0;
      const format = state.scan.preset === 'bw' ? 'png' : 'jpg';
      const blob = await scanCanvasToBlob(filtered, state.scan.preset, format);
      const outW = filtered.width;
      const outH = filtered.height;
      filtered.width = 0;
      filtered.height = 0;
      const num = state.scan.pages.length + 1;
      const filename = `scan_page_${String(num).padStart(2, '0')}.${format}`;

      state.scan.pages.push({
        id: nextId('scnp'),
        blob,
        thumbUrl: URL.createObjectURL(blob),
        width: outW,
        height: outH,
        preset: state.scan.preset,
        filename
      });

      renderScanQueue();
      hapticTap('medium');
      showToast(`Added page ${num} (${formatBytes(blob.size)})`);

      if (state.scan.pendingFiles.length > 0) {
        const nextFile = state.scan.pendingFiles.shift();
        await loadFileIntoEditor(nextFile);
      } else {
        state.scan.sourceCanvas = null;
        state.scan.warpedBaseCanvas = null;
        editorCard.hidden = true;
      }
    } catch (err) {
      showToast(err?.message || 'Could not process scanned page.');
    } finally {
      addPageBtn.disabled = false;
    }
  });

  discardBtn.addEventListener('click', async () => {
    if (state.scan.pendingFiles.length > 0) {
      const nextFile = state.scan.pendingFiles.shift();
      await loadFileIntoEditor(nextFile);
    } else {
      state.scan.sourceCanvas = null;
      state.scan.warpedBaseCanvas = null;
      editorCard.hidden = true;
    }
  });

  clearQueueBtn.addEventListener('click', () => {
    for (const p of state.scan.pages) {
      if (p.thumbUrl) URL.revokeObjectURL(p.thumbUrl);
    }
    state.scan.pages = [];
    receiptEl.innerHTML = '';
    renderScanQueue();
  });

  exportPdfBtn.addEventListener('click', async () => {
    if (!state.scan.pages.length) return;
    exportPdfBtn.disabled = true;
    try {
      const customName = ($('#scan-export-name')?.value || '').trim().replace(/\.(pdf|zip)$/i, '');
      const res = await scanPagesToPdf(state.scan.pages, customName || 'FileMorph_Scan');
      await renderAndPersistPdfReceipt({
        containerEl: receiptEl,
        res,
        fromLabel: `SCAN (${res.pageCount}p)`
      });
    } catch (err) {
      hapticNotify('error');
      receiptEl.innerHTML = `<div class="error-banner">${escapeHtml(err?.message || 'Scan PDF export failed.')}</div>`;
      showToast('Scan PDF export failed.');
    } finally {
      exportPdfBtn.disabled = false;
    }
  });

  exportZipBtn.addEventListener('click', async () => {
    if (!state.scan.pages.length || !window.JSZip) return;
    exportZipBtn.disabled = true;
    try {
      const zip = new window.JSZip();
      for (const p of state.scan.pages) {
        zip.file(p.filename, p.blob);
      }
      const blob = await zip.generateAsync({ type: 'blob', compression: 'DEFLATE' });
      const customName = ($('#scan-export-name')?.value || '').trim().replace(/\.(pdf|zip)$/i, '').replace(/[<>:"/\\|?*\x00-\x1f]/g, '_');
      const zipName = `${customName || 'filemorph_scan'}_${state.scan.pages.length}p.zip`;
      const exported = await handleExportAction(blob, zipName, { mimeType: 'application/zip' });
      if (exported.mode === 'android') {
        await handleShareAction({ ...exported, blob, filename: zipName, mimeType: 'application/zip' });
      }
    } catch (err) {
      showToast(err?.message || 'Could not export scan ZIP.');
    } finally {
      exportZipBtn.disabled = false;
    }
  });

  renderScanQueue();
}

// ==================== PDF PAGE TOOLS (pdf-lib) ====================

function initPdfPageTools() {
  const editDropzone = $('#pt-edit-dropzone');
  const editInput = $('#pt-edit-file-input');
  const editTitle = $('#pt-edit-drop-title');
  const editSub = $('#pt-edit-drop-sub');
  const editControls = $('#pt-edit-controls');
  const rangeInput = $('#pt-range-input');
  const extractBtn = $('#pt-extract-btn');
  const saveEditedBtn = $('#pt-save-edited-btn');
  const clearEditedBtn = $('#pt-clear-edited-btn');
  const pagesList = $('#pt-pages-list');

  const mergeDropzone = $('#pt-merge-dropzone');
  const mergeInput = $('#pt-merge-file-input');
  const mergeList = $('#pt-merge-list');
  const mergeRunBtn = $('#pt-merge-run-btn');
  const mergeClearBtn = $('#pt-merge-clear-btn');
  const receiptEl = $('#pagetools-receipt');

  const pt = state.pdf.pageTools;

  function clearEditUrls() {
    for (const p of pt.pages) {
      if (p.thumbUrl) URL.revokeObjectURL(p.thumbUrl);
    }
    pt.pages = [];
    pt.sourceBuffer = null;
    pt.baseName = '';
    pt.fileName = '';
    pt.originalSize = 0;
  }

  function renderPtPages() {
    if (!pt.pages.length) {
      pagesList.innerHTML = '';
      editControls.hidden = true;
      return;
    }
    editControls.hidden = false;
    pagesList.innerHTML = pt.pages
      .map(
        (p, idx) => `
          <article class="file-card" data-id="${escapeHtml(p.id)}">
            <div class="file-card-top">
              <span class="order-num">${idx + 1}</span>
              <img class="thumb thumb-pdf thumb-rotated" src="${escapeHtml(p.thumbUrl)}" alt="Page ${p.originalPageNumber}" style="transform: rotate(${p.rotation}deg)">
              <div class="file-meta">
                <h3 class="file-name">Page ${p.originalPageNumber}</h3>
                <div class="file-sub">
                  <span class="route-badge">${p.rotation}&deg; rot</span>
                  <span>${p.widthPt}&times;${p.heightPt} pt</span>
                </div>
              </div>
            </div>
            <div class="receipt-actions-row" style="justify-content:flex-end;">
              <button type="button" class="btn btn-secondary btn-sm" data-action="rot" aria-label="Rotate page ${p.originalPageNumber} 90 degrees" title="Rotate 90°">
                <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="23 4 23 10 17 10"></polyline><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"></path></svg>
                Rotate
              </button>
              <button type="button" class="btn-icon" data-action="up" aria-label="Move up" ${idx === 0 ? 'disabled' : ''}>
                <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.2"><polyline points="18 15 12 9 6 15"></polyline></svg>
              </button>
              <button type="button" class="btn-icon" data-action="down" aria-label="Move down" ${idx === pt.pages.length - 1 ? 'disabled' : ''}>
                <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.2"><polyline points="6 9 12 15 18 9"></polyline></svg>
              </button>
              <button type="button" class="btn-icon" data-action="remove" aria-label="Remove page">&times;</button>
            </div>
          </article>
        `
      )
      .join('');

    $$('.file-card', pagesList).forEach((card) => {
      const id = card.dataset.id;
      const idx = pt.pages.findIndex((p) => p.id === id);
      $('[data-action="rot"]', card)?.addEventListener('click', () => {
        if (idx < 0) return;
        pt.pages[idx].rotation = (pt.pages[idx].rotation + 90) % 360;
        renderPtPages();
      });
      $('[data-action="up"]', card)?.addEventListener('click', () => {
        if (idx <= 0) return;
        const tmp = pt.pages[idx - 1];
        pt.pages[idx - 1] = pt.pages[idx];
        pt.pages[idx] = tmp;
        renderPtPages();
      });
      $('[data-action="down"]', card)?.addEventListener('click', () => {
        if (idx < 0 || idx >= pt.pages.length - 1) return;
        const tmp = pt.pages[idx + 1];
        pt.pages[idx + 1] = pt.pages[idx];
        pt.pages[idx] = tmp;
        renderPtPages();
      });
      $('[data-action="remove"]', card)?.addEventListener('click', () => {
        if (idx < 0) return;
        const [removed] = pt.pages.splice(idx, 1);
        if (removed.thumbUrl) URL.revokeObjectURL(removed.thumbUrl);
        renderPtPages();
      });
    });
  }

  bindDropzone(editDropzone, editInput, async (files) => {
    const pdf = files.find(isPdfFile);
    if (!pdf) {
      showToast('Please select a valid .pdf file.');
      return;
    }
    clearEditUrls();
    editTitle.textContent = 'Loading pages…';
    editSub.textContent = pdf.name;
    receiptEl.innerHTML = '';

    try {
      const loaded = await loadPdfPagesForEditing(pdf, ({ current, total }) => {
        editTitle.textContent = `Loading page ${current}/${total}…`;
      });
      pt.sourceBuffer = loaded.arrayBuffer;
      pt.baseName = loaded.baseName;
      pt.fileName = loaded.fileName;
      pt.originalSize = loaded.originalSize;
      pt.pages = loaded.pages.map((p) => ({ ...p, id: nextId('ptp') }));
      editTitle.textContent = loaded.fileName;
      editSub.textContent = `${loaded.pageCount} page(s) · ${formatBytes(loaded.originalSize)}`;
      renderPtPages();
    } catch (err) {
      editTitle.textContent = 'Tap to pick a PDF';
      editSub.textContent = 'Lossless vector edits via pdf-lib';
      showToast(err?.message || 'Could not load PDF pages.');
    }
  });

  saveEditedBtn.addEventListener('click', async () => {
    if (!pt.sourceBuffer || !pt.pages.length) return;
    saveEditedBtn.disabled = true;
    try {
      const res = await buildEditedPdf(pt.sourceBuffer, pt.pages, pt.baseName);
      await renderAndPersistPdfReceipt({
        containerEl: receiptEl,
        res: { ...res, totalInputSize: pt.originalSize },
        fromLabel: 'PDF EDIT'
      });
    } catch (err) {
      receiptEl.innerHTML = `<div class="error-banner">${escapeHtml(err?.message || 'Failed to save edited PDF.')}</div>`;
    } finally {
      saveEditedBtn.disabled = false;
    }
  });

  extractBtn.addEventListener('click', async () => {
    if (!pt.sourceBuffer) return;
    extractBtn.disabled = true;
    try {
      const res = await extractPdfRange(pt.sourceBuffer, rangeInput.value, pt.baseName);
      await renderAndPersistPdfReceipt({
        containerEl: receiptEl,
        res: { ...res, totalInputSize: pt.originalSize },
        fromLabel: 'PDF EXTRACT'
      });
    } catch (err) {
      receiptEl.innerHTML = `<div class="error-banner">${escapeHtml(err?.message || 'Invalid page range.')}</div>`;
      showToast(err?.message || 'Invalid page range.');
    } finally {
      extractBtn.disabled = false;
    }
  });

  clearEditedBtn.addEventListener('click', () => {
    clearEditUrls();
    editTitle.textContent = 'Tap to pick a PDF';
    editSub.textContent = 'Lossless vector edits via pdf-lib';
    rangeInput.value = '';
    renderPtPages();
  });

  // Merge multiple PDFs
  function renderMergeList() {
    mergeRunBtn.disabled = pt.mergeItems.length < 2;
    mergeRunBtn.textContent = pt.mergeItems.length >= 2 ? `Merge PDFs (${pt.mergeItems.length})` : 'Merge PDFs';
    mergeClearBtn.hidden = pt.mergeItems.length === 0;

    if (!pt.mergeItems.length) {
      mergeList.innerHTML = '';
      return;
    }

    mergeList.innerHTML = pt.mergeItems
      .map(
        (it, idx) => `
          <article class="file-card" data-id="${escapeHtml(it.id)}">
            <div class="file-card-top">
              <span class="order-num">${idx + 1}</span>
              <div class="file-meta">
                <h3 class="file-name" title="${escapeHtml(it.file.name)}">${escapeHtml(it.file.name)}</h3>
                <div class="file-sub"><span>${formatBytes(it.file.size)}</span></div>
              </div>
              <div class="reorder-controls">
                <button type="button" class="btn-icon" data-action="up" aria-label="Move up" ${idx === 0 ? 'disabled' : ''}>
                  <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.2"><polyline points="18 15 12 9 6 15"></polyline></svg>
                </button>
                <button type="button" class="btn-icon" data-action="down" aria-label="Move down" ${idx === pt.mergeItems.length - 1 ? 'disabled' : ''}>
                  <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.2"><polyline points="6 9 12 15 18 9"></polyline></svg>
                </button>
                <button type="button" class="btn-icon" data-action="remove" aria-label="Remove">&times;</button>
              </div>
            </div>
          </article>
        `
      )
      .join('');

    $$('.file-card', mergeList).forEach((card) => {
      const id = card.dataset.id;
      const idx = pt.mergeItems.findIndex((x) => x.id === id);
      $('[data-action="up"]', card)?.addEventListener('click', () => {
        if (idx <= 0) return;
        const tmp = pt.mergeItems[idx - 1];
        pt.mergeItems[idx - 1] = pt.mergeItems[idx];
        pt.mergeItems[idx] = tmp;
        renderMergeList();
      });
      $('[data-action="down"]', card)?.addEventListener('click', () => {
        if (idx < 0 || idx >= pt.mergeItems.length - 1) return;
        const tmp = pt.mergeItems[idx + 1];
        pt.mergeItems[idx + 1] = pt.mergeItems[idx];
        pt.mergeItems[idx] = tmp;
        renderMergeList();
      });
      $('[data-action="remove"]', card)?.addEventListener('click', () => {
        if (idx < 0) return;
        pt.mergeItems.splice(idx, 1);
        renderMergeList();
      });
    });
  }

  bindDropzone(mergeDropzone, mergeInput, (files) => {
    const pdfs = files.filter(isPdfFile);
    if (!pdfs.length) {
      showToast('Please select .pdf files.');
      return;
    }
    for (const file of pdfs) {
      pt.mergeItems.push({ id: nextId('ptm'), file });
    }
    renderMergeList();
  });

  mergeRunBtn.addEventListener('click', async () => {
    if (pt.mergeItems.length < 2) return;
    mergeRunBtn.disabled = true;
    try {
      const res = await mergePdfFiles(pt.mergeItems.map((x) => x.file));
      await renderAndPersistPdfReceipt({
        containerEl: receiptEl,
        res,
        fromLabel: `${res.fileCount} PDF`
      });
    } catch (err) {
      receiptEl.innerHTML = `<div class="error-banner">${escapeHtml(err?.message || 'Failed to merge PDFs.')}</div>`;
    } finally {
      mergeRunBtn.disabled = pt.mergeItems.length < 2;
    }
  });

  mergeClearBtn.addEventListener('click', () => {
    pt.mergeItems = [];
    renderMergeList();
  });

  renderPtPages();
  renderMergeList();
}

// ==================== PDF TEXT EDIT (Bounded, Layout-Safe) ====================

function initPdfTextEdit() {
  const dropzone = $('#te-dropzone');
  const fileInput = $('#te-file-input');
  const dropTitle = $('#te-drop-title');
  const dropSub = $('#te-drop-sub');
  const pageNav = $('#te-page-nav');
  const prevBtn = $('#te-prev-btn');
  const nextBtn = $('#te-next-btn');
  const pageLabel = $('#te-page-label');
  const warningsEl = $('#te-warnings');
  const stageWrap = $('#te-stage-wrap');
  const canvas = $('#te-page-canvas');
  const overlay = $('#te-overlay');

  const editorCard = $('#te-span-editor');
  const fontBadge = $('#te-span-font-badge');
  const subsetWarn = $('#te-span-subset-warn');
  const spanInput = $('#te-span-input');
  const glyphWarn = $('#te-glyph-warn');
  const bgColorInput = $('#te-bg-color');
  const fgColorInput = $('#te-fg-color');
  const sizeMinus = $('#te-size-minus');
  const sizePlus = $('#te-size-plus');
  const sizeVal = $('#te-size-val');
  const applySpanBtn = $('#te-apply-span-btn');
  const revertSpanBtn = $('#te-revert-span-btn');

  const saveCard = $('#te-save-card');
  const editsCountEl = $('#te-edits-count');
  const clearEditsBtn = $('#te-clear-edits-btn');
  const savePdfBtn = $('#te-save-pdf-btn');
  const receiptEl = $('#textedit-receipt');

  const te = state.pdf.textEdit;

  function syncSaveCard() {
    const count = te.editsMap.size;
    saveCard.hidden = !te.sourceBuffer;
    editsCountEl.textContent = `${count} edited span${count === 1 ? '' : 's'}`;
    savePdfBtn.disabled = count === 0;
    clearEditsBtn.hidden = count === 0;
  }

  function renderOverlayBoxes() {
    overlay.innerHTML = '';
    for (const span of te.pageSpans) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'te-span-box';
      if (span.id === te.selectedSpanId) btn.classList.add('is-selected');
      if (te.editsMap.has(span.id)) btn.classList.add('is-edited');

      const edited = te.editsMap.get(span.id);
      const displayText = edited ? edited.text : span.originalText;
      btn.title = displayText;
      btn.setAttribute('aria-label', `Edit text: ${displayText}`);
      btn.style.left = `${(span.normBox.x * 100).toFixed(3)}%`;
      btn.style.top = `${(span.normBox.y * 100).toFixed(3)}%`;
      btn.style.width = `${(span.normBox.w * 100).toFixed(3)}%`;
      btn.style.height = `${(span.normBox.h * 100).toFixed(3)}%`;

      btn.addEventListener('click', () => selectSpan(span.id));
      overlay.append(btn);
    }
  }

  function validateLiveGlyphs() {
    const bad = findUnsupportedWinAnsiChars(spanInput.value);
    if (bad.length > 0) {
      glyphWarn.hidden = false;
      glyphWarn.textContent = `Unsupported glyph(s) for standard PDF fallback fonts: ${bad.slice(0, 6).join(' ')}. Replace with basic Latin characters.`;
      applySpanBtn.disabled = true;
    } else {
      glyphWarn.hidden = true;
      glyphWarn.textContent = '';
      applySpanBtn.disabled = false;
    }
  }

  function selectSpan(spanId) {
    const base = te.pageSpans.find((s) => s.id === spanId);
    if (!base) return;
    te.selectedSpanId = spanId;
    const active = te.editsMap.get(spanId) || base;

    editorCard.hidden = false;
    fontBadge.textContent = `${active.fontLabel}${active.isSubsetted ? ' (fallback)' : ''}`;
    if (active.isSubsetted) {
      subsetWarn.hidden = false;
      subsetWarn.textContent = `Original font "${active.fontName}" is subsetted/embedded. Replacement text will redraw with ${active.fontLabel}.`;
    } else {
      subsetWarn.hidden = true;
    }

    spanInput.value = active.text;
    bgColorInput.value = active.bgColor || '#ffffff';
    fgColorInput.value = active.textColor || '#111827';
    sizeVal.textContent = `${(base.fontSizePt + Number(active.sizeDeltaPt || 0)).toFixed(1)}pt`;
    sizeVal.dataset.delta = String(Number(active.sizeDeltaPt || 0));
    validateLiveGlyphs();
    renderOverlayBoxes();
  }

  async function renderCurrentPage(pageNum) {
    if (!te.sourceBuffer) return;
    te.currentPage = pageNum;
    te.selectedSpanId = null;
    editorCard.hidden = true;
    warningsEl.innerHTML = '';

    pageNav.hidden = te.pageCount <= 1;
    pageLabel.textContent = `Page ${pageNum} / ${te.pageCount}`;
    prevBtn.disabled = pageNum <= 1;
    nextBtn.disabled = pageNum >= te.pageCount;

    try {
      const targetWidth = Math.max(280, Math.min(540, (stageWrap.clientWidth || 340)));
      const info = await loadPdfPageTextSpans(te.sourceBuffer, pageNum, canvas, targetWidth);
      te.pageSpans = info.spans;
      stageWrap.hidden = false;

      const banners = [];
      if (info.isScannedLike) {
        banners.push(
          '<div class="warning-banner">This page appears scanned or image-only (no selectable text layer found). Text editing requires selectable PDF text.</div>'
        );
      } else {
        if (info.hasSubsettedFonts) {
          banners.push(
            '<div class="warning-banner">This PDF uses subsetted/embedded fonts. Edited spans will cover the original box and redraw with the closest standard fallback font.</div>'
          );
        }
        if (info.rotatedSkipped > 0) {
          banners.push(
            `<div class="warning-banner">${info.rotatedSkipped} rotated text span(s) were skipped to keep layout safe.</div>`
          );
        }
      }
      warningsEl.innerHTML = banners.join('');
      renderOverlayBoxes();
      syncSaveCard();
    } catch (err) {
      warningsEl.innerHTML = `<div class="error-banner">${escapeHtml(err?.message || 'Could not inspect page text.')}</div>`;
    }
  }

  bindDropzone(dropzone, fileInput, async (files) => {
    const pdf = files.find(isPdfFile);
    if (!pdf) {
      showToast('Please select a valid .pdf file.');
      return;
    }
    dropTitle.textContent = 'Loading PDF…';
    dropSub.textContent = pdf.name;
    receiptEl.innerHTML = '';
    te.editsMap.clear();
    te.selectedSpanId = null;
    editorCard.hidden = true;

    try {
      const meta = await openPdfForTextEdit(pdf);
      te.sourceBuffer = meta.arrayBuffer;
      te.baseName = meta.baseName;
      te.fileName = meta.fileName;
      te.originalSize = meta.originalSize;
      te.pageCount = meta.pageCount;
      dropTitle.textContent = meta.fileName;
      dropSub.textContent = `${meta.pageCount} page(s) · ${formatBytes(meta.originalSize)}`;
      await renderCurrentPage(1);
    } catch (err) {
      dropTitle.textContent = 'Tap to pick a PDF';
      dropSub.textContent = 'Tap any highlighted text span to edit safely';
      showToast(err?.message || 'Could not open PDF for text editing.');
    }
  });

  prevBtn.addEventListener('click', () => {
    if (te.currentPage > 1) renderCurrentPage(te.currentPage - 1);
  });

  nextBtn.addEventListener('click', () => {
    if (te.currentPage < te.pageCount) renderCurrentPage(te.currentPage + 1);
  });

  spanInput.addEventListener('input', validateLiveGlyphs);

  sizeMinus.addEventListener('click', () => {
    const base = te.pageSpans.find((s) => s.id === te.selectedSpanId);
    if (!base) return;
    const nextDelta = Math.max(-8, Number(sizeVal.dataset.delta || 0) - 0.5);
    sizeVal.dataset.delta = String(nextDelta);
    sizeVal.textContent = `${Math.max(5, base.fontSizePt + nextDelta).toFixed(1)}pt`;
  });

  sizePlus.addEventListener('click', () => {
    const base = te.pageSpans.find((s) => s.id === te.selectedSpanId);
    if (!base) return;
    const nextDelta = Math.min(12, Number(sizeVal.dataset.delta || 0) + 0.5);
    sizeVal.dataset.delta = String(nextDelta);
    sizeVal.textContent = `${(base.fontSizePt + nextDelta).toFixed(1)}pt`;
  });

  applySpanBtn.addEventListener('click', () => {
    const base = te.pageSpans.find((s) => s.id === te.selectedSpanId);
    if (!base) return;
    if (findUnsupportedWinAnsiChars(spanInput.value).length > 0) {
      validateLiveGlyphs();
      return;
    }

    const updated = {
      ...base,
      text: spanInput.value,
      bgColor: bgColorInput.value || '#ffffff',
      textColor: fgColorInput.value || '#111827',
      sizeDeltaPt: Number(sizeVal.dataset.delta || 0)
    };
    te.editsMap.set(base.id, updated);
    renderOverlayBoxes();
    syncSaveCard();
    hapticTap('medium');
    showToast('Span edit queued. Tap Save Edited PDF when ready.');
  });

  revertSpanBtn.addEventListener('click', () => {
    if (!te.selectedSpanId) return;
    te.editsMap.delete(te.selectedSpanId);
    selectSpan(te.selectedSpanId);
    syncSaveCard();
  });

  clearEditsBtn.addEventListener('click', () => {
    te.editsMap.clear();
    if (te.selectedSpanId) selectSpan(te.selectedSpanId);
    else renderOverlayBoxes();
    syncSaveCard();
  });

  savePdfBtn.addEventListener('click', async () => {
    const mods = Array.from(te.editsMap.values());
    if (!te.sourceBuffer || !mods.length) return;
    savePdfBtn.disabled = true;
    try {
      const res = await applyPdfTextEdits(te.sourceBuffer, mods, te.baseName);
      await renderAndPersistPdfReceipt({
        containerEl: receiptEl,
        res: { ...res, totalInputSize: te.originalSize },
        fromLabel: `TEXT EDIT (${res.appliedCount})`
      });
    } catch (err) {
      hapticNotify('error');
      receiptEl.innerHTML = `<div class="error-banner">${escapeHtml(err?.message || 'Failed to save edited PDF.')}</div>`;
      showToast(err?.message || 'PDF text edit failed.');
    } finally {
      syncSaveCard();
    }
  });
}

// ==================== TAB 4: HISTORY ====================

function initHistoryTab() {
  state.history.entries = loadHistory();
  const filterChips = $$('#history-filter-group .chip-btn');
  const clearBtn = $('#history-clear-btn');

  filterChips.forEach((chip) => {
    chip.addEventListener('click', () => {
      hapticTap('light');
      state.history.filter = chip.dataset.filter;
      filterChips.forEach((c) => c.classList.toggle('is-active', c === chip));
      renderHistory();
    });
  });

  let confirmTimer = null;
  clearBtn.addEventListener('click', () => {
    if (!state.history.confirmClear) {
      state.history.confirmClear = true;
      renderHistory();
      clearTimeout(confirmTimer);
      confirmTimer = setTimeout(() => {
        state.history.confirmClear = false;
        renderHistory();
      }, 4000);
      return;
    }

    clearTimeout(confirmTimer);
    state.history.confirmClear = false;
    state.history.entries = [];
    sessionArtifacts.clear();
    saveHistory();
    renderHistory();
    showToast('History cleared.');
  });

  renderHistory();
}

// ==================== BOOT ====================

initThemeToggle();
const selectAppTab = initTabs();
initPdfPreviewDialog();
initConvertTab();
initScanTab();
initCompressTab();
initPdfTab();
initHistoryTab();

// Hardware / gesture back-button handler invoked from MainActivity.java OnBackPressedCallback.
window.__filemorphHandleBack = function () {
  const previewDialog = $('#pdf-preview-dialog');
  if (previewDialog && previewDialog.open) {
    previewDialog.close('back');
    return true;
  }
  const loupe = $('#scan-loupe');
  if (loupe && !loupe.hidden) {
    loupe.hidden = true;
    return true;
  }
  const shareBanner = $('#share-route-banner');
  if (shareBanner && !shareBanner.hidden) {
    shareBanner.hidden = true;
    return true;
  }
  if (state.activeTab !== 'convert') {
    selectAppTab('tab-convert', false);
    return true;
  }
  return false;
};

// Android ACTION_SEND / ACTION_SEND_MULTIPLE share-in receiver.
(function initShareIntentRouter() {
  const banner = $('#share-route-banner');
  const bannerText = $('#share-banner-text');
  const closeBtn = $('#share-banner-close');
  const routeBtns = $$('#share-route-actions .chip-btn');
  let lastSharedFiles = [];

  closeBtn?.addEventListener('click', () => {
    if (banner) banner.hidden = true;
  });

  function base64ToFile(item) {
    const bin = atob(item.base64 || '');
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new File([bytes], item.name || 'shared_file', {
      type: item.mimeType || 'application/octet-stream'
    });
  }

  function routeFiles(files, targetRoute) {
    if (!files.length) return;
    if (targetRoute === 'scan') {
      selectAppTab('tab-scan', false);
      const dt = new DataTransfer();
      files.forEach((f) => dt.items.add(f));
      const inp = $('#scan-gallery-input');
      if (inp) {
        inp.files = dt.files;
        inp.dispatchEvent(new Event('change'));
      }
    } else if (targetRoute === 'compress') {
      selectAppTab('tab-compress', false);
      const dt = new DataTransfer();
      files.forEach((f) => dt.items.add(f));
      const inp = $('#compress-file-input');
      if (inp) {
        inp.files = dt.files;
        inp.dispatchEvent(new Event('change'));
      }
    } else if (targetRoute === 'img2pdf') {
      selectAppTab('tab-pdf', false);
      $('[data-pdfmode="img2pdf"]')?.click();
      const dt = new DataTransfer();
      files.forEach((f) => dt.items.add(f));
      const inp = $('#img2pdf-file-input');
      if (inp) {
        inp.files = dt.files;
        inp.dispatchEvent(new Event('change'));
      }
    } else if (targetRoute === 'pdf') {
      selectAppTab('tab-pdf', false);
      if (files.length >= 2) {
        $('[data-pdfmode="pagetools"]')?.click();
        const dt = new DataTransfer();
        files.forEach((f) => dt.items.add(f));
        const inp = $('#pt-merge-file-input');
        if (inp) {
          inp.files = dt.files;
          inp.dispatchEvent(new Event('change'));
        }
      } else {
        $('[data-pdfmode="pdf2img"]')?.click();
        const dt = new DataTransfer();
        dt.items.add(files[0]);
        const inp = $('#pdf2img-file-input');
        if (inp) {
          inp.files = dt.files;
          inp.dispatchEvent(new Event('change'));
        }
      }
    } else {
      selectAppTab('tab-convert', false);
      const dt = new DataTransfer();
      files.forEach((f) => dt.items.add(f));
      const inp = $('#convert-file-input');
      if (inp) {
        inp.files = dt.files;
        inp.dispatchEvent(new Event('change'));
      }
    }
  }

  function handleIncomingShare(payload) {
    const raw = Array.isArray(payload?.files) ? payload.files : [];
    if (!raw.length) return;
    const files = raw.map(base64ToFile);
    const pdfs = files.filter(isPdfFile);
    const imgs = files.filter(isImageFile);
    lastSharedFiles = imgs;

    if (pdfs.length && !imgs.length) {
      routeFiles(pdfs, 'pdf');
      showToast(`Imported ${pdfs.length} shared PDF${pdfs.length === 1 ? '' : 's'}.`);
      return;
    }

    if (imgs.length) {
      routeFiles(imgs, 'convert');
      if (banner && bannerText) {
        bannerText.textContent = `${imgs.length} shared image${imgs.length === 1 ? '' : 's'} — send to:`;
        banner.hidden = false;
      }
      showToast(`Imported ${imgs.length} shared image${imgs.length === 1 ? '' : 's'}.`);
    }
  }

  routeBtns.forEach((btn) => {
    btn.addEventListener('click', () => {
      if (!lastSharedFiles.length) return;
      routeBtns.forEach((b) => b.classList.toggle('is-active', b === btn));
      routeFiles(lastSharedFiles, btn.dataset.route);
      if (banner) banner.hidden = true;
    });
  });

  const sharePlugin = window.Capacitor?.Plugins?.ShareIntent;
  if (isNativeAndroid() && sharePlugin) {
    sharePlugin.getPendingFiles?.().then(handleIncomingShare).catch(() => {});
    sharePlugin.addListener?.('sharedFiles', handleIncomingShare);
  }
})();

// Bind explicit EXIF privacy checkboxes (canvas re-encoding strips EXIF/GPS on export).
const convertExif = $('#convert-strip-exif');
if (convertExif) {
  convertExif.addEventListener('change', () => {
    state.convert.stripExif = convertExif.checked;
    if (!convertExif.checked) {
      showToast('Note: Canvas conversion always strips EXIF/GPS tags for privacy.');
    }
    renderConvertList();
  });
}
const compressExif = $('#compress-strip-exif');
if (compressExif) {
  compressExif.addEventListener('change', () => {
    state.compress.stripExif = compressExif.checked;
    if (!compressExif.checked) {
      showToast('Note: Canvas compression always strips EXIF/GPS tags for privacy.');
    }
    renderCompressList();
  });
}

// Clean up any remaining object URLs when leaving the page.
window.addEventListener('pagehide', () => {
  for (const item of state.convert.items) if (item.thumbUrl) URL.revokeObjectURL(item.thumbUrl);
  for (const item of state.compress.items) if (item.thumbUrl) URL.revokeObjectURL(item.thumbUrl);
  for (const item of state.scan.pages) if (item.thumbUrl) URL.revokeObjectURL(item.thumbUrl);
  for (const item of state.pdf.img2pdfItems) if (item.thumbUrl) URL.revokeObjectURL(item.thumbUrl);
  for (const p of state.pdf.pageTools.pages) if (p.thumbUrl) URL.revokeObjectURL(p.thumbUrl);
  if (state.pdf.pdfResult?.pages) {
    for (const p of state.pdf.pdfResult.pages) if (p.previewUrl) URL.revokeObjectURL(p.previewUrl);
  }
});
const hapticsToggle = $('#haptics-toggle');
if (hapticsToggle) {
  hapticsToggle.checked = isHapticsEnabled();
  hapticsToggle.addEventListener('change', () => {
    setHapticsEnabled(hapticsToggle.checked);
    if (hapticsToggle.checked) {
      hapticTap('light');
    }
    showToast(`Haptic feedback ${hapticsToggle.checked ? 'enabled' : 'disabled'}.`);
  });
}
