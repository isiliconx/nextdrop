/* =============================================
   NextDrop — File Transfer Engine (fileTransfer.js)
   =============================================
   Drag-drop, chunked upload/download via Socket.IO
   binary events, progress tracking with speed+ETA,
   transfer queue, cancel support, and file preview.
   ============================================= */

import {
  showNotification,
  formatFileSize,
  formatRate,
  formatEta,
  escapeHtml,
} from './app.js';
import { addActivityItem } from './dashboard.js';

// ── Constants ──────────────────────────────────
const CHUNK_SIZE = 2 * 1024 * 1024; // 2 MiB per chunk — must match server config
const PROGRESS_UI_THROTTLE_MS = 80;

// ── State ──────────────────────────────────────
let socket = null;
let selectedUser = null;

/** transferId → { file, totalChunks, sentChunks, startedAt, lastTickAt, lastTickBytes } */
const outgoingTransfers = new Map();

/** transferId → { fileName, fileSize, fileType, chunks, totalChunks, received, startedAt, lastTickAt, lastTickBytes } */
const incomingTransfers = new Map();

/** Outbound queue: items pending socket initiation */
const transferQueue = [];

/** correlationId → file (so we don't lose context if multiple requests go out) */
const pendingByCorrelation = new Map();
let nextCorrelation = 1;

/** Ack waiting from server for our most recent request */
let waitingInitiatedFor = null;

let isSending = false;

// Preview blob references
let previewBlob = null;
let previewFileName = null;

// Throttle UI updates
const lastUiUpdateAt = new Map();

// ── Initialisation ─────────────────────────────

export function initFileTransfer(sock) {
  socket = sock;
  setupDropZone();
  setupGlobalDragOverlay();
  setupSocketListeners();
  setupModalButtons();
  setupPreviewModal();
}

/**
 * Called from dashboard when a user is selected.
 */
export function setSelectedUser(username) {
  selectedUser = username;
  const helper = document.getElementById('drop-zone-helper');
  if (helper) {
    helper.textContent = username
      ? `Sending to ${username}`
      : 'Select a recipient to begin';
  }
}

// ── Drop Zone ──────────────────────────────────

function setupDropZone() {
  const zone = document.getElementById('drop-zone');
  const fileInput = document.getElementById('file-input');
  if (!zone || !fileInput) return;

  zone.addEventListener('click', (e) => {
    if (e.target.closest('.drop-zone-active')) return;
    fileInput.click();
  });

  fileInput.addEventListener('change', () => {
    if (fileInput.files.length) {
      handleFiles(fileInput.files);
      fileInput.value = '';
    }
  });

  // The zone itself is just a click target — global page-wide DnD overlay
  // (below) handles the actual file drops.
}

/**
 * Page-wide drag overlay. Drop anywhere on the dashboard to send.
 */
function setupGlobalDragOverlay() {
  const dashboard = document.getElementById('dashboard-view');
  const zone = document.getElementById('drop-zone');
  if (!dashboard || !zone) return;

  let dragDepth = 0;
  const setActive = (active) => {
    dashboard.classList.toggle('page-drag-over', active);
    zone.classList.toggle('drag-over', active);
  };

  window.addEventListener('dragenter', (e) => {
    if (!dashboard.classList.contains('active')) return;
    if (!e.dataTransfer || !Array.from(e.dataTransfer.types || []).includes('Files')) return;
    dragDepth++;
    setActive(true);
  });

  window.addEventListener('dragover', (e) => {
    if (!dashboard.classList.contains('active')) return;
    e.preventDefault();
  });

  window.addEventListener('dragleave', () => {
    if (!dashboard.classList.contains('active')) return;
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) setActive(false);
  });

  window.addEventListener('drop', (e) => {
    if (!dashboard.classList.contains('active')) return;
    e.preventDefault();
    dragDepth = 0;
    setActive(false);
    if (e.dataTransfer?.files?.length) {
      handleFiles(e.dataTransfer.files);
    }
  });
}

function handleFiles(fileList) {
  if (!selectedUser) {
    showNotification('Select a recipient first', 'error');
    return;
  }
  for (const file of fileList) {
    transferQueue.push({ file, targetUser: selectedUser });
  }
  startNextTransfer();
}

// ── Transfer Queue ─────────────────────────────

function startNextTransfer() {
  if (isSending || transferQueue.length === 0) return;

  const { file, targetUser } = transferQueue.shift();
  const correlation = nextCorrelation++;
  pendingByCorrelation.set(correlation, file);
  waitingInitiatedFor = correlation;
  isSending = true;

  socket.emit('transfer:request', {
    to: targetUser,
    fileName: file.name,
    fileSize: file.size,
    fileType: file.type,
  });
}

// ── Socket Listeners ───────────────────────────

function setupSocketListeners() {
  // Server assigned a transfer id for our request
  socket.on('transfer:initiated', ({ transferId }) => {
    if (waitingInitiatedFor == null) return;
    const file = pendingByCorrelation.get(waitingInitiatedFor);
    pendingByCorrelation.delete(waitingInitiatedFor);
    waitingInitiatedFor = null;
    if (!file) return;

    const totalChunks = Math.max(1, Math.ceil(file.size / CHUNK_SIZE));
    outgoingTransfers.set(transferId, {
      file,
      totalChunks,
      sentChunks: 0,
      startedAt: 0, // set when first chunk is actually sent
      lastTickAt: 0,
      lastTickBytes: 0,
    });

    createTransferElement(transferId, file.name, file.size, 'out', selectedUser);
    updateTransferStatus(transferId, 'Awaiting acceptance', 'waiting');
  });

  socket.on('transfer:error', ({ message }) => {
    showNotification(message || 'Transfer error', 'error');
    // The error came back before we got transfer:initiated — clear our pending
    if (waitingInitiatedFor != null) {
      pendingByCorrelation.delete(waitingInitiatedFor);
      waitingInitiatedFor = null;
      isSending = false;
      startNextTransfer();
    }
  });

  socket.on('transfer:accepted', ({ transferId }) => {
    const tr = outgoingTransfers.get(transferId);
    if (!tr) return;
    tr.startedAt = Date.now();
    tr.lastTickAt = tr.startedAt;
    tr.lastTickBytes = 0;
    updateTransferStatus(transferId, 'Sending', 'sending');
    sendChunks(transferId);
  });

  socket.on('transfer:rejected', ({ transferId }) => {
    showNotification('Transfer was declined', 'error');
    outgoingTransfers.delete(transferId);
    removeTransferElement(transferId);
    isSending = false;
    startNextTransfer();
  });

  // Incoming request — we are the receiver
  socket.on('transfer:incoming', ({ transferId, from, fileName, fileSize, fileType }) => {
    queueIncomingPrompt({ transferId, from, fileName, fileSize, fileType });
  });

  // Receive a chunk
  socket.on('transfer:chunk', ({ transferId, chunkIndex, totalChunks, chunk }) => {
    const tr = incomingTransfers.get(transferId);
    if (!tr) return;

    tr.chunks[chunkIndex] = chunk;
    tr.received++;

    const now = Date.now();
    const bytesReceived = sumChunkBytes(tr.chunks);
    updateRateAndEta(transferId, tr, bytesReceived, now);

    const progress = Math.round((tr.received / totalChunks) * 100);
    updateTransferProgress(transferId, progress);
  });

  // Outgoing progress (server echoing receiver-side count)
  socket.on('transfer:progress', ({ transferId, progress }) => {
    updateTransferProgress(transferId, progress);
  });

  socket.on('transfer:complete', ({ transferId }) => {
    const incoming = incomingTransfers.get(transferId);
    if (incoming) {
      completeIncomingTransfer(transferId, incoming);
      return;
    }
    const outgoing = outgoingTransfers.get(transferId);
    if (outgoing) {
      showNotification(`Sent ${outgoing.file.name}`, 'success');
      updateTransferProgress(transferId, 100);
      updateTransferStatus(transferId, 'Complete', 'complete');
      addActivityItem(
        'sent',
        `Sent ${outgoing.file.name}`,
        formatFileSize(outgoing.file.size),
        Date.now(),
      );
      setTimeout(() => {
        outgoingTransfers.delete(transferId);
        removeTransferElement(transferId);
      }, 3000);
      isSending = false;
      startNextTransfer();
    }
  });

  socket.on('transfer:cancelled', ({ transferId, reason }) => {
    const wasOutgoing = outgoingTransfers.delete(transferId);
    const wasIncoming = incomingTransfers.delete(transferId);
    removeTransferElement(transferId);

    if (wasOutgoing || wasIncoming) {
      const msg =
        reason === 'idle_timeout'
          ? 'Transfer cancelled (idle timeout)'
          : reason === 'peer_disconnected'
          ? 'Transfer cancelled (peer disconnected)'
          : 'Transfer was cancelled';
      showNotification(msg, 'error');
    }

    if (wasOutgoing) {
      isSending = false;
      startNextTransfer();
    }
  });
}

// ── Sending Chunks ─────────────────────────────

async function sendChunks(transferId) {
  const tr = outgoingTransfers.get(transferId);
  if (!tr) return;

  const { file, totalChunks } = tr;

  for (let i = 0; i < totalChunks; i++) {
    if (!outgoingTransfers.has(transferId)) {
      // Cancelled mid-stream
      return;
    }
    const start = i * CHUNK_SIZE;
    const slice = file.slice(start, start + CHUNK_SIZE);
    const buffer = await slice.arrayBuffer();

    socket.emit('transfer:chunk', {
      transferId,
      chunkIndex: i,
      totalChunks,
      chunk: buffer,
    });

    tr.sentChunks = i + 1;
    const bytesSent = Math.min(file.size, tr.sentChunks * CHUNK_SIZE);
    updateRateAndEta(transferId, tr, bytesSent, Date.now());

    const progress = Math.round((tr.sentChunks / totalChunks) * 100);
    updateTransferProgress(transferId, progress);

    if (i % 10 === 9) await sleep(10);
  }

  if (outgoingTransfers.has(transferId)) {
    socket.emit('transfer:complete', { transferId });
  }
}

// ── Speed / ETA tracking ───────────────────────

/**
 * Compute and render rolling rate + ETA for a transfer record.
 */
function updateRateAndEta(transferId, tr, bytesSoFar, now) {
  if (!tr.lastTickAt) {
    tr.lastTickAt = now;
    tr.lastTickBytes = bytesSoFar;
    return;
  }
  const dt = (now - tr.lastTickAt) / 1000;
  if (dt < 0.5) return; // sample at most ~2 Hz to avoid jitter

  const dBytes = bytesSoFar - tr.lastTickBytes;
  const rate = dt > 0 ? dBytes / dt : 0;
  tr.lastTickAt = now;
  tr.lastTickBytes = bytesSoFar;

  const fileSize = tr.fileSize ?? tr.file?.size ?? 0;
  const remaining = Math.max(0, fileSize - bytesSoFar);
  const eta = rate > 0 ? remaining / rate : Infinity;

  const rateEl = document.getElementById(`rate-${transferId}`);
  const etaEl = document.getElementById(`eta-${transferId}`);
  if (rateEl) rateEl.textContent = formatRate(rate);
  if (etaEl) etaEl.textContent = formatEta(eta);
}

function sumChunkBytes(chunks) {
  let total = 0;
  for (const c of chunks) {
    if (!c) continue;
    if (c.byteLength != null) total += c.byteLength;
    else if (c.length != null) total += c.length;
  }
  return total;
}

// ── Completing an Incoming Transfer ────────────

function completeIncomingTransfer(transferId, tr) {
  const blob = new Blob(tr.chunks, { type: tr.fileType || 'application/octet-stream' });

  showNotification(`Received ${tr.fileName}`, 'success');
  updateTransferProgress(transferId, 100);
  updateTransferStatus(transferId, 'Complete', 'complete');
  addActivityItem(
    'received',
    `Received ${tr.fileName}`,
    formatFileSize(tr.fileSize),
    Date.now(),
  );

  triggerDownload(blob, tr.fileName);

  if (isPreviewable(tr.fileType)) {
    showPreview(tr.fileName, blob, tr.fileType);
  }

  setTimeout(() => {
    incomingTransfers.delete(transferId);
    removeTransferElement(transferId);
  }, 3000);
}

// ── Incoming Modal Queue ───────────────────────
// Multiple files dropped in quick succession could fire several
// transfer:incoming events. Queue them so each gets its own modal.

const incomingQueue = [];
let activeIncoming = null;

function queueIncomingPrompt(meta) {
  incomingQueue.push(meta);
  showNotification(`Incoming file from ${meta.from}: ${meta.fileName}`, 'info', 6000, {
    desktop: true,
  });
  if (!activeIncoming) showNextIncoming();
}

function showNextIncoming() {
  const next = incomingQueue.shift();
  if (!next) {
    activeIncoming = null;
    return;
  }
  activeIncoming = next;

  const info = document.getElementById('transfer-modal-info');
  const fname = document.getElementById('transfer-modal-filename');
  const fsize = document.getElementById('transfer-modal-size');
  if (info) info.textContent = `${next.from} would like to send you a file`;
  if (fname) fname.textContent = next.fileName;
  if (fsize) fsize.textContent = formatFileSize(next.fileSize);

  document.getElementById('transfer-modal').classList.remove('hidden');
}

// ── Modal Buttons ──────────────────────────────

function setupModalButtons() {
  const acceptBtn = document.getElementById('transfer-accept-btn');
  const rejectBtn = document.getElementById('transfer-reject-btn');
  const modal = document.getElementById('transfer-modal');
  const overlay = document.getElementById('transfer-modal-overlay');

  const closeAndShowNext = () => {
    activeIncoming = null;
    modal.classList.add('hidden');
    showNextIncoming();
  };

  acceptBtn?.addEventListener('click', () => {
    if (!activeIncoming) return;
    const { transferId, from, fileName, fileSize, fileType } = activeIncoming;
    const totalChunks = Math.max(1, Math.ceil(fileSize / CHUNK_SIZE));

    incomingTransfers.set(transferId, {
      fileName,
      fileSize,
      fileType,
      chunks: new Array(totalChunks),
      totalChunks,
      received: 0,
      startedAt: Date.now(),
      lastTickAt: 0,
      lastTickBytes: 0,
    });

    createTransferElement(transferId, fileName, fileSize, 'in', from);
    updateTransferStatus(transferId, 'Receiving', 'receiving');
    socket.emit('transfer:accept', { transferId });

    closeAndShowNext();
  });

  rejectBtn?.addEventListener('click', () => {
    if (activeIncoming) {
      socket.emit('transfer:reject', { transferId: activeIncoming.transferId });
    }
    closeAndShowNext();
  });

  overlay?.addEventListener('click', () => {
    if (activeIncoming) {
      socket.emit('transfer:reject', { transferId: activeIncoming.transferId });
    }
    closeAndShowNext();
  });
}

// ── File Preview Modal ─────────────────────────

function setupPreviewModal() {
  const closeBtn = document.getElementById('preview-close-btn');
  const downloadBtn = document.getElementById('preview-download-btn');
  const modal = document.getElementById('preview-modal');
  const overlay = document.getElementById('preview-modal-overlay');

  const close = () => {
    modal.classList.add('hidden');
    const body = document.getElementById('preview-body');
    body.querySelectorAll('img, video, audio, iframe').forEach((el) => {
      if (el.src && el.src.startsWith('blob:')) URL.revokeObjectURL(el.src);
    });
    body.innerHTML = '';
    previewBlob = null;
    previewFileName = null;
  };

  closeBtn?.addEventListener('click', close);
  overlay?.addEventListener('click', close);

  downloadBtn?.addEventListener('click', () => {
    if (previewBlob && previewFileName) triggerDownload(previewBlob, previewFileName);
  });
}

function isPreviewable(fileType) {
  if (!fileType) return false;
  return (
    fileType.startsWith('image/') ||
    fileType.startsWith('video/') ||
    fileType.startsWith('audio/') ||
    fileType.startsWith('text/') ||
    fileType === 'application/pdf' ||
    fileType === 'application/json'
  );
}

function showPreview(fileName, blob, fileType) {
  const modal = document.getElementById('preview-modal');
  const title = document.getElementById('preview-title');
  const body = document.getElementById('preview-body');

  title.textContent = fileName;
  body.innerHTML = '';
  previewBlob = blob;
  previewFileName = fileName;

  const url = URL.createObjectURL(blob);

  if (fileType.startsWith('image/')) {
    const img = document.createElement('img');
    img.src = url;
    img.alt = fileName;
    body.appendChild(img);
  } else if (fileType.startsWith('video/')) {
    const video = document.createElement('video');
    video.src = url;
    video.controls = true;
    body.appendChild(video);
  } else if (fileType.startsWith('audio/')) {
    const audio = document.createElement('audio');
    audio.src = url;
    audio.controls = true;
    body.appendChild(audio);
  } else if (fileType === 'application/pdf') {
    const iframe = document.createElement('iframe');
    iframe.src = url;
    body.appendChild(iframe);
  } else if (fileType.startsWith('text/') || fileType === 'application/json') {
    const reader = new FileReader();
    reader.onload = () => {
      const pre = document.createElement('pre');
      pre.textContent = reader.result;
      body.appendChild(pre);
    };
    reader.readAsText(blob);
  } else {
    body.innerHTML = `
      <div class="preview-file-icon">
        <span class="icon">FILE</span>
        <p>${escapeHtml(fileName)}</p>
        <p class="muted">${formatFileSize(blob.size)}</p>
      </div>
    `;
  }

  modal.classList.remove('hidden');
}

// ── Transfer UI Elements ───────────────────────

/**
 * Build a transfer card.
 * @param {string} transferId
 * @param {string} fileName
 * @param {number} fileSize
 * @param {'in'|'out'} direction
 * @param {string} peerUser
 */
function createTransferElement(transferId, fileName, fileSize, direction, peerUser) {
  const list = document.getElementById('transfers-list');
  const empty = document.getElementById('transfers-empty');
  if (empty) empty.remove();

  const dirLabel =
    direction === 'out'
      ? `Sending to ${escapeHtml(peerUser)}`
      : `Receiving from ${escapeHtml(peerUser)}`;
  const dirGlyph = direction === 'out' ? '↑' : '↓';

  const el = document.createElement('div');
  el.className = `transfer-item transfer-${direction}`;
  el.id = `transfer-${transferId}`;
  el.innerHTML = `
    <div class="transfer-header">
      <div class="transfer-file-info">
        <span class="transfer-file-glyph" aria-hidden="true">${dirGlyph}</span>
        <span class="transfer-file-name"></span>
      </div>
      <div class="transfer-meta-right">
        <span class="transfer-file-size"></span>
        <button class="transfer-cancel-btn" type="button" title="Cancel transfer" aria-label="Cancel transfer">×</button>
      </div>
    </div>
    <div class="transfer-progress">
      <div class="transfer-progress-bar" id="progress-bar-${transferId}" style="width: 0%"></div>
    </div>
    <div class="transfer-footer">
      <div class="transfer-meta">
        <span class="transfer-direction"></span>
        <span class="transfer-status waiting" id="status-${transferId}">Waiting</span>
      </div>
      <div class="transfer-stats">
        <span class="transfer-rate" id="rate-${transferId}">—</span>
        <span class="transfer-eta" id="eta-${transferId}">—</span>
        <span class="transfer-percentage" id="percent-${transferId}">0%</span>
      </div>
    </div>
  `;

  // Safe text insertion
  el.querySelector('.transfer-file-name').textContent = fileName;
  el.querySelector('.transfer-file-size').textContent = formatFileSize(fileSize);
  el.querySelector('.transfer-direction').textContent = dirLabel;

  // Cancel button — only meaningful for in-progress transfers
  el.querySelector('.transfer-cancel-btn').addEventListener('click', () => {
    if (confirm('Cancel this transfer?')) {
      socket.emit('transfer:cancel', { transferId });
    }
  });

  list.prepend(el);
}

function updateTransferProgress(transferId, progress) {
  // Throttle DOM writes
  const last = lastUiUpdateAt.get(transferId) || 0;
  const now = performance.now();
  if (progress < 100 && now - last < PROGRESS_UI_THROTTLE_MS) return;
  lastUiUpdateAt.set(transferId, now);

  const bar = document.getElementById(`progress-bar-${transferId}`);
  const pct = document.getElementById(`percent-${transferId}`);
  if (bar) {
    bar.style.width = `${progress}%`;
    if (progress >= 100) bar.classList.add('complete');
  }
  if (pct) pct.textContent = `${progress}%`;
}

function updateTransferStatus(transferId, text, className) {
  const el = document.getElementById(`status-${transferId}`);
  if (!el) return;
  el.textContent = text;
  el.className = `transfer-status ${className}`;
}

function removeTransferElement(transferId) {
  lastUiUpdateAt.delete(transferId);
  const el = document.getElementById(`transfer-${transferId}`);
  if (!el) return;
  el.style.opacity = '0';
  el.style.transform = 'translateX(-20px)';
  setTimeout(() => {
    el.remove();
    const list = document.getElementById('transfers-list');
    if (list && list.children.length === 0) {
      list.innerHTML =
        '<div class="empty-state" id="transfers-empty"><span>No active transfers</span></div>';
    }
  }, 300);
}

// ── Helpers ────────────────────────────────────

function triggerDownload(blob, fileName) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => {
    a.remove();
    URL.revokeObjectURL(url);
  }, 100);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
