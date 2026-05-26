/* =============================================
   NextDrop — Main App Controller (app.js)
   =============================================
   Entry-point ES module. Coordinates auth,
   dashboard, file-transfer, and chat modules.
   ============================================= */

import { initAuth, getToken, getUsername } from './auth.js';
import { initFileTransfer } from './fileTransfer.js';
import { initChat, getActiveChatTarget } from './chat.js';
import { initDashboard } from './dashboard.js';

// ── State ──────────────────────────────────────
let socket = null;

// ── Constants ──────────────────────────────────
const NOTIFICATION_DEFAULT_MS = 4000;

// ── View Management ────────────────────────────

/**
 * Switch between 'auth' and 'dashboard' views.
 */
export function showView(viewName) {
  document.querySelectorAll('.view').forEach((v) => v.classList.remove('active'));
  const target = document.getElementById(`${viewName}-view`);
  if (target) target.classList.add('active');
}

// ── Socket.IO Management ───────────────────────

/**
 * Create and configure the Socket.IO connection.
 * The JWT travels in the auth handshake.
 */
function connectSocket() {
  const token = getToken();
  if (!token) return null;

  socket = io({
    auth: { token },
    reconnectionAttempts: 10,
    reconnectionDelay: 1000,
  });

  socket.on('connect', () => {
    updateConnectionStatus(true);
  });

  socket.on('connect_error', (err) => {
    console.error('[Socket] connect_error:', err.message);
    if (
      err.message === 'Authentication required' ||
      err.message === 'Authentication error' ||
      err.message === 'jwt expired'
    ) {
      showNotification('Session expired — please sign in again', 'error');
      handleLogout();
    }
  });

  socket.on('disconnect', (reason) => {
    console.warn('[Socket] disconnected:', reason);
    updateConnectionStatus(false);
    // Only show toast for unexpected disconnects, not graceful logout
    if (reason !== 'io client disconnect') {
      showNotification('Connection lost — reconnecting…', 'error');
    }
  });

  socket.on('reconnect', () => {
    showNotification('Reconnected', 'success');
    updateConnectionStatus(true);
  });

  // Server is shutting down — let the user know
  socket.on('server:shutdown', () => {
    showNotification('Server is shutting down', 'error', 8000);
    updateConnectionStatus(false);
  });

  return socket;
}

function disconnectSocket() {
  if (socket) {
    socket.disconnect();
    socket = null;
  }
}

export function getSocket() {
  return socket;
}

// ── Connection Status ──────────────────────────

function updateConnectionStatus(online) {
  const dot = document.getElementById('status-dot');
  const label = document.getElementById('connection-label');
  if (dot) {
    dot.classList.toggle('online', online);
    dot.classList.toggle('offline', !online);
  }
  if (label) {
    label.textContent = online ? 'Connected' : 'Offline';
  }
}

// ── Notifications ──────────────────────────────

/**
 * Show a toast in the top-right corner.
 *
 * @param {string} message
 * @param {'info'|'success'|'error'} type
 * @param {number} duration  ms; 0 = sticky
 * @param {{ desktop?: boolean }} [opts]  desktop = also fire OS notification
 */
export function showNotification(message, type = 'info', duration = NOTIFICATION_DEFAULT_MS, opts = {}) {
  const container = document.getElementById('notification-container');
  if (!container) return;

  const icons = { success: '✓', error: '✕', info: 'i' };
  const icon = icons[type] || icons.info;

  const el = document.createElement('div');
  el.className = `notification ${type}`;
  el.innerHTML = `
    <span class="notification-icon">${icon}</span>
    <span class="notification-text"></span>
  `;
  // textContent assignment is XSS-safe and faster than the old DOM-escape trick
  el.querySelector('.notification-text').textContent = message;

  container.appendChild(el);

  if (duration > 0) {
    setTimeout(() => {
      el.classList.add('dismissing');
      el.addEventListener('animationend', () => el.remove(), { once: true });
    }, duration);
  }

  // Browser notification — only when the document is hidden AND the caller
  // explicitly opted in. (Previously fired for every toast → spammy.)
  if (
    opts.desktop &&
    document.visibilityState === 'hidden' &&
    typeof Notification !== 'undefined' &&
    Notification.permission === 'granted'
  ) {
    try {
      new Notification('NextDrop', { body: message, silent: true });
    } catch (_) {
      /* ignore */
    }
  }
}

/**
 * Helper for chat-toast routing: only show chat-related toast when the
 * sender is NOT the currently-open chat target.
 */
export function shouldNotifyForChat(fromUsername) {
  return getActiveChatTarget() !== fromUsername;
}

function requestNotificationPermission() {
  if (typeof Notification !== 'undefined' && Notification.permission === 'default') {
    Notification.requestPermission().catch(() => {});
  }
}

// ── Utility Helpers ────────────────────────────

/**
 * Convert byte count to human-readable string.
 */
export function formatFileSize(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  const value = bytes / Math.pow(1024, i);
  return `${value.toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
}

/**
 * Format a transfer rate (bytes per second).
 */
export function formatRate(bytesPerSecond) {
  if (!Number.isFinite(bytesPerSecond) || bytesPerSecond <= 0) return '—';
  return `${formatFileSize(bytesPerSecond)}/s`;
}

/**
 * Format an ETA in seconds as a short string.
 */
export function formatEta(seconds) {
  if (!Number.isFinite(seconds) || seconds <= 0) return '—';
  if (seconds < 60) return `${Math.ceil(seconds)}s`;
  if (seconds < 3600) {
    const m = Math.floor(seconds / 60);
    const s = Math.round(seconds % 60);
    return `${m}m ${s}s`;
  }
  const h = Math.floor(seconds / 3600);
  const m = Math.round((seconds % 3600) / 60);
  return `${h}h ${m}m`;
}

/**
 * Format an ISO timestamp into a short local time string.
 */
export function formatTime(timestamp) {
  const date = new Date(timestamp);
  const now = new Date();
  const hours = date.getHours().toString().padStart(2, '0');
  const mins = date.getMinutes().toString().padStart(2, '0');
  const time = `${hours}:${mins}`;

  if (
    date.getDate() === now.getDate() &&
    date.getMonth() === now.getMonth() &&
    date.getFullYear() === now.getFullYear()
  ) {
    return time;
  }
  return `${date.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })} ${time}`;
}

/**
 * Fast HTML entity escape using a small lookup table (no DOM allocation).
 */
const HTML_ESCAPE_MAP = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};
const HTML_ESCAPE_RE = /[&<>"']/g;
export function escapeHtml(str) {
  return String(str).replace(HTML_ESCAPE_RE, (ch) => HTML_ESCAPE_MAP[ch]);
}

// ── Auth Callbacks ─────────────────────────────

function bootDashboard(username) {
  showView('dashboard');
  const userBadge = document.getElementById('current-user');
  if (userBadge) userBadge.textContent = username;
  initDashboard(socket);
  initFileTransfer(socket);
  initChat(socket);
}

function onLoginSuccess(token, username) {
  localStorage.setItem('token', token);
  localStorage.setItem('username', username);
  connectSocket();
  bootDashboard(username);
}

function handleLogout() {
  disconnectSocket();
  localStorage.removeItem('token');
  localStorage.removeItem('username');
  showView('auth');
}

// ── Initialisation ─────────────────────────────

async function init() {
  requestNotificationPermission();

  // Wire up auth UI; pass showNotification so auth.js doesn't need a
  // dynamic import workaround for a circular dependency.
  initAuth({ onLogin: onLoginSuccess, onLogout: handleLogout, showNotification });

  const token = getToken();
  const username = getUsername();

  if (token && username) {
    try {
      const res = await fetch('/api/auth/me', {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (res.ok) {
        connectSocket();
        bootDashboard(username);
        return;
      }
    } catch (_) {
      /* network error — fall through to auth */
    }
    localStorage.removeItem('token');
    localStorage.removeItem('username');
  }

  showView('auth');
}

// ── Button ripple effect (global) ──────────────
document.addEventListener('click', (e) => {
  const btn = e.target.closest('.btn');
  if (!btn) return;
  const rect = btn.getBoundingClientRect();
  btn.style.setProperty('--ripple-x', `${((e.clientX - rect.left) / rect.width) * 100}%`);
  btn.style.setProperty('--ripple-y', `${((e.clientY - rect.top) / rect.height) * 100}%`);
});

// ── Mobile chat toggle ─────────────────────────
document.addEventListener('DOMContentLoaded', () => {
  const toggleBtn = document.getElementById('mobile-chat-toggle');
  const chatPanel = document.getElementById('chat-panel');
  if (toggleBtn && chatPanel) {
    toggleBtn.addEventListener('click', () => chatPanel.classList.toggle('visible'));
  }
});

// ── Boot ────────────────────────────────────────
document.addEventListener('DOMContentLoaded', init);
