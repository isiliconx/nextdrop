/* =============================================
   NextDrop — File Transfer Engine (fileTransfer.js)
   =============================================
   Handles drag-drop, chunked upload/download via
   Socket.IO binary events, progress tracking,
   transfer queue, and file preview.
   ============================================= */

import { showNotification, formatFileSize, formatTime, escapeHtml } from './app.js';
import { addActivityItem } from './dashboard.js';

// ── Constants ──────────────────────────────────
const CHUNK_SIZE = 2 * 1024 * 1024; // 2 MB per chunk

// ── State ──────────────────────────────────────
let socket = null;
let selectedUser = null;

/** @type {Map<string, {file: File, totalChunks: number, sent: number}>} */
const outgoingTransfers = new Map();

/** @type {Map<string, {fileName:string, fileSize:number, fileType:string, chunks:ArrayBuffer[], totalChunks:number, received:number}>} */
const incomingTransfers = new Map();

/** @type {{file: File, targetUser: string}[]} */
const transferQueue = [];

/** Pending transfer request waiting for the server to assign an id */
let pendingFile = null;

/** The transfer id shown in the incoming modal right now */
let pendingIncomingTransferId = null;
let pendingIncomingMeta = null;

// Track whether we are currently sending
let isSending = false;

// Preview blob reference (for download button)
let previewBlob = null;
let previewFileName = null;

// ── Initialisation ─────────────────────────────

/**
 * Wire up drop-zone, file-input, modal buttons,
 * and all socket listeners related to transfers.
 */
export function initFileTransfer(sock) {
  socket = sock;

  setupDropZone();
  setupSocketListeners();
  setupModalButtons();
  setupPreviewModal();
}

/**
 * Called from the dashboard when a user is selected.
 */
export function setSelectedUser(username) {
  selectedUser = username;

  // Update drop zone helper text
  const p = document.querySelector('#drop-zone-content p');
  if (p) {
    p.textContent = username
      ? `or click to browse • Sending to ${username}`
      : 'or click to browse • Select a user first';
  }
}

// ── Drop Zone ──────────────────────────────────

function setupDropZone() {
  const zone = document.getElementById('drop-zone');
  const fileInput = document.getElementById('file-input');
  if (!zone || !fileInput) return;

  // Click to browse
  zone.addEventListener('click', (e) => {
    // Don't trigger if clicking the active overlay (shouldn't happen, but safe)
    if (e.target.closest('.drop-zone-active')) return;
    fileInput.click();
  });

  fileInput.addEventListener('change', () => {
    if (fileInput.files.length) {
      handleFiles(fileInput.files);
      fileInput.value = ''; // reset so same file can be re-selected
    }
  });

  // Drag-and-drop events
  zone.addEventListener('dragenter', (e) => {
    e.preventDefault();
    zone.classList.add('drag-over');
  });

  zone.addEventListener('dragover', (e) => {
    e.preventDefault();
    zone.classList.add('drag-over');
  });

  zone.addEventListener('dragleave', (e) => {
    e.preventDefault();
    // Only remove if we actually left the zone (not a child)
    if (!zone.contains(e.relatedTarget)) {
      zone.classList.remove('drag-over');
    }
  });

  zone.addEventListener('drop', (e) => {
    e.preventDefault();
    zone.classList.remove('drag-over');
    if (e.dataTransfer.files.length) {
      handleFiles(e.dataTransfer.files);
    }
  });
}

/**
 * Process a FileList from either the input or drag event.
 */
function handleFiles(fileList) {
  if (!selectedUser) {
    showNotification('Select a user first', 'error');
    return;
  }

  for (const file of fileList) {
    transferQueue.push({ file, targetUser: selectedUser });
  }

  startNextTransfer();
}

// ── Transfer Queue ─────────────────────────────

/**
 * Kick off the next queued transfer if we're idle.
 */
function startNextTransfer() {
  if (isSending || transferQueue.length === 0) return;

  const { file, targetUser } = transferQueue.shift();
  pendingFile = file;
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
    if (!pendingFile) return;

    const file = pendingFile;
    pendingFile = null;

    const totalChunks = Math.ceil(file.size / CHUNK_SIZE);
    outgoingTransfers.set(transferId, { file, totalChunks, sent: 0 });

    createTransferElement(transferId, file.name, file.size, 'out', selectedUser);
    updateTransferStatus(transferId, 'Waiting', 'waiting');
  });

  // Recipient accepted — start sending chunks
  socket.on('transfer:accepted', ({ transferId }) => {
    updateTransferStatus(transferId, 'Sending', 'sending');
    sendChunks(transferId);
  });

  // Recipient rejected
  socket.on('transfer:rejected', ({ transferId }) => {
    showNotification('Transfer was declined', 'error');
    outgoingTransfers.delete(transferId);
    removeTransferElement(transferId);
    isSending = false;
    startNextTransfer();
  });

  // Incoming transfer request (we are the receiver)
  socket.on('transfer:incoming', ({ transferId, from, fileName, fileSize, fileType }) => {
    pendingIncomingTransferId = transferId;
    pendingIncomingMeta = { from, fileName, fileSize, fileType };

    // Populate the modal
    const info = document.getElementById('transfer-modal-info');
    const fname = document.getElementById('transfer-modal-filename');
    const fsize = document.getElementById('transfer-modal-size');
    if (info) info.textContent = `${from} wants to send you a file`;
    if (fname) fname.textContent = fileName;
    if (fsize) fsize.textContent = formatFileSize(fileSize);

    // Show modal
    document.getElementById('transfer-modal').classList.remove('hidden');

    // Browser notification
    showNotification(`📨 Incoming file from ${from}: ${fileName}`, 'info', 6000);
  });

  // Receive a chunk
  socket.on('transfer:chunk', ({ transferId, chunkIndex, totalChunks, chunk }) => {
    const tr = incomingTransfers.get(transferId);
    if (!tr) return;

    tr.chunks[chunkIndex] = chunk;
    tr.received++;

    const progress = Math.round((tr.received / totalChunks) * 100);
    updateTransferProgress(transferId, progress);
  });

  // Outgoing progress (server relaying receiver's ack)
  socket.on('transfer:progress', ({ transferId, progress }) => {
    updateTransferProgress(transferId, progress);
  });

  // Transfer is complete
  socket.on('transfer:complete', ({ transferId }) => {
    // Check if this is an incoming transfer we just finished receiving
    const incoming = incomingTransfers.get(transferId);
    if (incoming) {
      completeIncomingTransfer(transferId, incoming);
      return;
    }

    // Otherwise it's our outgoing transfer confirmed done
    const outgoing = outgoingTransfers.get(transferId);
    if (outgoing) {
      showNotification(`✓ Sent ${outgoing.file.name} successfully`, 'success');
      updateTransferProgress(transferId, 100);
      updateTransferStatus(transferId, 'Complete', 'complete');
      addActivityItem('📤', `Sent ${outgoing.file.name} (${formatFileSize(outgoing.file.size)})`, Date.now());

      // Clean up after a short delay so user sees 100%
      setTimeout(() => {
        outgoingTransfers.delete(transferId);
        removeTransferElement(transferId);
      }, 3000);

      isSending = false;
      startNextTransfer();
    }
  });

  // Transfer cancelled
  socket.on('transfer:cancelled', ({ transferId }) => {
    showNotification('Transfer was cancelled', 'error');
    outgoingTransfers.delete(transferId);
    incomingTransfers.delete(transferId);
    removeTransferElement(transferId);
    isSending = false;
    startNextTransfer();
  });
}

// ── Sending Chunks ─────────────────────────────

/**
 * Read the file in CHUNK_SIZE slices and emit each
 * as a binary event. A small delay every 10 chunks
 * prevents back-pressure from overwhelming the socket.
 */
async function sendChunks(transferId) {
  const tr = outgoingTransfers.get(transferId);
  if (!tr) return;

  const { file, totalChunks } = tr;

  for (let i = 0; i < totalChunks; i++) {
    const start = i * CHUNK_SIZE;
    const slice = file.slice(start, start + CHUNK_SIZE);
    const buffer = await slice.arrayBuffer();

    socket.emit('transfer:chunk', {
      transferId,
      chunkIndex: i,
      totalChunks,
      chunk: buffer,
    });

    tr.sent = i + 1;
    const progress = Math.round((tr.sent / totalChunks) * 100);
    updateTransferProgress(transferId, progress);

    // Yield every 10 chunks to keep UI responsive
    if (i % 10 === 9) {
      await sleep(10);
    }
  }

  socket.emit('transfer:complete', { transferId });
}

// ── Completing an Incoming Transfer ────────────

/**
 * Reassemble received chunks into a Blob, trigger
 * download, and optionally show a preview.
 */
function completeIncomingTransfer(transferId, tr) {
  const blob = new Blob(tr.chunks, { type: tr.fileType || 'application/octet-stream' });

  showNotification(`✓ Received ${tr.fileName}`, 'success');
  updateTransferProgress(transferId, 100);
  updateTransferStatus(transferId, 'Complete', 'complete');
  addActivityItem('📥', `Received ${tr.fileName} (${formatFileSize(tr.fileSize)})`, Date.now());

  // Auto-download
  triggerDownload(blob, tr.fileName);

  // Show preview if we can
  if (isPreviewable(tr.fileType)) {
    showPreview(tr.fileName, blob, tr.fileType);
  }

  // Clean up after a brief moment
  setTimeout(() => {
    incomingTransfers.delete(transferId);
    removeTransferElement(transferId);
  }, 3000);
}

// ── Modal Handlers ─────────────────────────────

function setupModalButtons() {
  const acceptBtn = document.getElementById('transfer-accept-btn');
  const rejectBtn = document.getElementById('transfer-reject-btn');
  const modal = document.getElementById('transfer-modal');

  acceptBtn.addEventListener('click', () => {
    if (!pendingIncomingTransferId || !pendingIncomingMeta) return;

    const { from, fileName, fileSize, fileType } = pendingIncomingMeta;
    const totalChunks = Math.ceil(fileSize / CHUNK_SIZE);

    incomingTransfers.set(pendingIncomingTransferId, {
      fileName,
      fileSize,
      fileType,
      chunks: new Array(totalChunks),
      totalChunks,
      received: 0,
    });

    createTransferElement(pendingIncomingTransferId, fileName, fileSize, 'in', from);
    updateTransferStatus(pendingIncomingTransferId, 'Receiving', 'receiving');

    socket.emit('transfer:accept', { transferId: pendingIncomingTransferId });

    pendingIncomingTransferId = null;
    pendingIncomingMeta = null;
    modal.classList.add('hidden');
  });

  rejectBtn.addEventListener('click', () => {
    if (pendingIncomingTransferId) {
      socket.emit('transfer:reject', { transferId: pendingIncomingTransferId });
    }
    pendingIncomingTransferId = null;
    pendingIncomingMeta = null;
    modal.classList.add('hidden');
  });

  // Close on overlay click
  const overlay = document.getElementById('transfer-modal-overlay');
  if (overlay) {
    overlay.addEventListener('click', () => {
      // Treat overlay click as reject
      if (pendingIncomingTransferId) {
        socket.emit('transfer:reject', { transferId: pendingIncomingTransferId });
      }
      pendingIncomingTransferId = null;
      pendingIncomingMeta = null;
      modal.classList.add('hidden');
    });
  }
}

// ── File Preview Modal ─────────────────────────

function setupPreviewModal() {
  const closeBtn = document.getElementById('preview-close-btn');
  const downloadBtn = document.getElementById('preview-download-btn');
  const modal = document.getElementById('preview-modal');
  const overlay = document.getElementById('preview-modal-overlay');

  const close = () => {
    modal.classList.add('hidden');
    // Revoke object URLs to free memory
    const body = document.getElementById('preview-body');
    body.querySelectorAll('img, video, audio, iframe').forEach(el => {
      if (el.src && el.src.startsWith('blob:')) URL.revokeObjectURL(el.src);
    });
    body.innerHTML = '';
    previewBlob = null;
    previewFileName = null;
  };

  closeBtn.addEventListener('click', close);
  overlay.addEventListener('click', close);

  downloadBtn.addEventListener('click', () => {
    if (previewBlob && previewFileName) {
      triggerDownload(previewBlob, previewFileName);
    }
  });
}

/**
 * Determine if a MIME type can be previewed in-browser.
 */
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

/**
 * Show the preview modal with appropriate content.
 */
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
    video.autoplay = false;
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
    // Read as text
    const reader = new FileReader();
    reader.onload = () => {
      const pre = document.createElement('pre');
      pre.textContent = reader.result;
      body.appendChild(pre);
    };
    reader.readAsText(blob);
  } else {
    // Generic file icon
    body.innerHTML = `
      <div class="preview-file-icon">
        <span class="icon">📄</span>
        <p>${escapeHtml(fileName)}</p>
        <p style="color: var(--text-tertiary)">${formatFileSize(blob.size)}</p>
      </div>
    `;
  }

  modal.classList.remove('hidden');
}

// ── Transfer UI Elements ───────────────────────

/**
 * Build and insert a transfer progress card into #transfers-list.
 *
 * @param {string} transferId
 * @param {string} fileName
 * @param {number} fileSize
 * @param {'in'|'out'} direction
 * @param {string} peerUser
 */
function createTransferElement(transferId, fileName, fileSize, direction, peerUser) {
  const list = document.getElementById('transfers-list');

  // Remove empty state
  const empty = document.getElementById('transfers-empty');
  if (empty) empty.remove();

  const icon = getFileIcon(fileName);
  const dirLabel = direction === 'out'
    ? `↑ Sending to ${escapeHtml(peerUser)}`
    : `↓ Receiving from ${escapeHtml(peerUser)}`;

  const el = document.createElement('div');
  el.className = 'transfer-item';
  el.id = `transfer-${transferId}`;
  el.innerHTML = `
    <div class="transfer-header">
      <div class="transfer-file-info">
        <span class="transfer-file-icon">${icon}</span>
        <span class="transfer-file-name">${escapeHtml(fileName)}</span>
      </div>
      <span class="transfer-file-size">${formatFileSize(fileSize)}</span>
    </div>
    <div class="transfer-progress">
      <div class="transfer-progress-bar" id="progress-bar-${transferId}" style="width: 0%"></div>
    </div>
    <div class="transfer-footer">
      <div class="transfer-meta">
        <span class="transfer-direction">${dirLabel}</span>
        <span class="transfer-status waiting" id="status-${transferId}">Waiting</span>
      </div>
      <span class="transfer-percentage" id="percent-${transferId}">0%</span>
    </div>
  `;

  list.prepend(el);
}

/**
 * Update progress bar and percentage text.
 */
function updateTransferProgress(transferId, progress) {
  const bar = document.getElementById(`progress-bar-${transferId}`);
  const pct = document.getElementById(`percent-${transferId}`);
  if (bar) {
    bar.style.width = `${progress}%`;
    if (progress >= 100) bar.classList.add('complete');
  }
  if (pct) pct.textContent = `${progress}%`;
}

/**
 * Update the status badge text and colour class.
 */
function updateTransferStatus(transferId, text, className) {
  const el = document.getElementById(`status-${transferId}`);
  if (!el) return;
  el.textContent = text;
  el.className = `transfer-status ${className}`;
}

/**
 * Remove a transfer card from the DOM.
 */
function removeTransferElement(transferId) {
  const el = document.getElementById(`transfer-${transferId}`);
  if (el) {
    el.style.opacity = '0';
    el.style.transform = 'translateX(-20px)';
    setTimeout(() => {
      el.remove();
      // Re-add empty state if list is now empty
      const list = document.getElementById('transfers-list');
      if (list && list.children.length === 0) {
        list.innerHTML = '<div class="empty-state" id="transfers-empty"><span>No active transfers</span></div>';
      }
    }, 300);
  }
}

// ── Helpers ────────────────────────────────────

/**
 * Pick an emoji icon based on file extension.
 */
function getFileIcon(fileName) {
  const ext = (fileName.split('.').pop() || '').toLowerCase();
  const map = {
    jpg: '🖼️', jpeg: '🖼️', png: '🖼️', gif: '🖼️', webp: '🖼️', svg: '🖼️', bmp: '🖼️',
    mp4: '🎬', mov: '🎬', avi: '🎬', mkv: '🎬', webm: '🎬',
    mp3: '🎵', wav: '🎵', flac: '🎵', ogg: '🎵', aac: '🎵',
    pdf: '📕', doc: '📄', docx: '📄', txt: '📝', md: '📝',
    xls: '📊', xlsx: '📊', csv: '📊',
    ppt: '📐', pptx: '📐',
    zip: '📦', rar: '📦', '7z': '📦', tar: '📦', gz: '📦',
    js: '💻', ts: '💻', py: '💻', html: '💻', css: '💻', json: '💻',
    exe: '⚙️', dmg: '⚙️', msi: '⚙️',
  };
  return map[ext] || '📄';
}

/**
 * Programmatically trigger a file download.
 */
function triggerDownload(blob, fileName) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => {
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  }, 100);
}

/**
 * Promise-based sleep helper.
 */
function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}
