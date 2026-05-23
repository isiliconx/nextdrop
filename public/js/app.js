/* =============================================
   NextDrop — Main App Controller (app.js)
   =============================================
   Entry-point ES module. Coordinates auth,
   dashboard, file-transfer, and chat modules.
   ============================================= */

import { initAuth, logout, getToken, getUsername } from './auth.js';
import { initFileTransfer } from './fileTransfer.js';
import { initChat } from './chat.js';
import { initDashboard } from './dashboard.js';

// ── State ──────────────────────────────────────
let socket = null;
let currentView = 'auth';

// ── View Management ────────────────────────────

/**
 * Switch between 'auth' and 'dashboard' views.
 * Hides all .view elements and activates the target.
 * @param {'auth'|'dashboard'} viewName
 */
export function showView(viewName) {
  document.querySelectorAll('.view').forEach(v => v.classList.remove('active'));
  const target = document.getElementById(`${viewName}-view`);
  if (target) {
    target.classList.add('active');
    currentView = viewName;
  }
}

// ── Socket.IO Management ───────────────────────

/**
 * Create and configure the Socket.IO connection.
 * The JWT is sent in the auth handshake so the
 * server can identify the user on every reconnect.
 */
function connectSocket() {
  const token = getToken();
  if (!token) return null;

  // Connect with auth token
  socket = io({
    auth: { token },
    reconnectionAttempts: 10,
    reconnectionDelay: 1000,
  });

  socket.on('connect', () => {
    showNotification('Connected to NextDrop', 'success');
    updateConnectionStatus(true);
  });

  socket.on('connect_error', (err) => {
    console.error('[Socket] connect_error:', err.message);
    // If the server rejects our token, log out
    if (err.message === 'Authentication error' || err.message === 'jwt expired') {
      showNotification('Session expired — please sign in again', 'error');
      handleLogout();
    }
  });

  socket.on('disconnect', (reason) => {
    console.warn('[Socket] disconnected:', reason);
    showNotification('Disconnected from server', 'error');
    updateConnectionStatus(false);
  });

  socket.on('reconnect', () => {
    showNotification('Reconnected', 'success');
    updateConnectionStatus(true);
  });

  return socket;
}

/**
 * Tear down the socket connection cleanly.
 */
function disconnectSocket() {
  if (socket) {
    socket.disconnect();
    socket = null;
  }
}

/**
 * Getter so other modules can access the live socket.
 */
export function getSocket() {
  return socket;
}

// ── Connection Status ──────────────────────────

/**
 * Toggle the green/red dot + label in the top bar.
 */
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
 * Show a toast notification in the top-right corner.
 * Also fires a browser Notification if permitted.
 *
 * @param {string}  message   Text to display
 * @param {'info'|'success'|'error'} type  Visual style
 * @param {number}  duration  ms before auto-dismiss (0 = sticky)
 */
export function showNotification(message, type = 'info', duration = 4000) {
  const container = document.getElementById('notification-container');
  if (!container) return;

  // Choose icon per type
  const icons = { success: '✓', error: '✕', info: 'ℹ' };
  const icon = icons[type] || icons.info;

  // Build element
  const el = document.createElement('div');
  el.className = `notification ${type}`;
  el.innerHTML = `
    <span class="notification-icon">${icon}</span>
    <span class="notification-text">${escapeHtml(message)}</span>
  `;

  container.appendChild(el);

  // Auto-dismiss
  if (duration > 0) {
    setTimeout(() => {
      el.classList.add('dismissing');
      el.addEventListener('animationend', () => el.remove());
    }, duration);
  }

  // Browser notification (non-blocking)
  if (typeof Notification !== 'undefined' && Notification.permission === 'granted') {
    try {
      new Notification('NextDrop', { body: message, silent: true });
    } catch (_) { /* ignore */ }
  }
}

/**
 * Ask the browser for notification permission.
 */
function requestNotificationPermission() {
  if (typeof Notification !== 'undefined' && Notification.permission === 'default') {
    Notification.requestPermission();
  }
}

// ── Utility Helpers ────────────────────────────

/**
 * Convert byte count to human-readable string.
 * @param {number} bytes
 * @returns {string}
 */
export function formatFileSize(bytes) {
  if (bytes === 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.floor(Math.log(bytes) / Math.log(1024));
  const value = bytes / Math.pow(1024, i);
  return `${value.toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
}

/**
 * Format an ISO timestamp into a short local time string.
 * @param {string|number} timestamp
 * @returns {string}
 */
export function formatTime(timestamp) {
  const date = new Date(timestamp);
  const now = new Date();
  const hours = date.getHours().toString().padStart(2, '0');
  const mins = date.getMinutes().toString().padStart(2, '0');
  const time = `${hours}:${mins}`;

  // Same day → just time; otherwise include date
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
 * Basic HTML entity escape to prevent XSS in dynamic strings.
 */
export function escapeHtml(str) {
  const div = document.createElement('div');
  div.textContent = str;
  return div.innerHTML;
}

// ── Auth Callbacks ─────────────────────────────

/**
 * Called by auth module after a successful login.
 */
function onLoginSuccess(token, username) {
  localStorage.setItem('token', token);
  localStorage.setItem('username', username);
  connectSocket();
  showView('dashboard');
  const userBadge = document.getElementById('current-user');
  if (userBadge) userBadge.textContent = `👤 ${username}`;
  initDashboard(socket);
  initFileTransfer(socket);
  initChat(socket);
}

/**
 * Called by auth module (or connect_error) to log out.
 */
function handleLogout() {
  disconnectSocket();
  localStorage.removeItem('token');
  localStorage.removeItem('username');
  showView('auth');
}

// ── Initialisation ─────────────────────────────

/**
 * Boot the application on DOMContentLoaded.
 * Checks for an existing token, validates it,
 * and resumes the session or shows the login screen.
 */
async function init() {
  requestNotificationPermission();

  // Wire up auth UI (tabs, forms, logout button)
  initAuth(onLoginSuccess, handleLogout);

  const token = getToken();
  const username = getUsername();

  if (token && username) {
    // Try to validate the existing session
    try {
      const res = await fetch('/api/auth/me', {
        headers: { Authorization: `Bearer ${token}` },
      });

      if (res.ok) {
        // Session is still valid — resume
        connectSocket();
        showView('dashboard');
        const userBadge = document.getElementById('current-user');
        if (userBadge) userBadge.textContent = `👤 ${username}`;
        initDashboard(socket);
        initFileTransfer(socket);
        initChat(socket);
        return;
      }
    } catch (_) {
      /* network error — fall through to auth */
    }

    // Token invalid — clean up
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
    toggleBtn.addEventListener('click', () => {
      chatPanel.classList.toggle('visible');
    });
  }
});

// ── Boot ────────────────────────────────────────
document.addEventListener('DOMContentLoaded', init);
