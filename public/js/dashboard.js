/* =============================================
   NextDrop — Dashboard & Online Users (dashboard.js)
   =============================================
   Manages the users list, stats display,
   activity feed, and user selection.
   ============================================= */

import { formatFileSize, formatTime, escapeHtml } from './app.js';
import { getUsername } from './auth.js';
import { setSelectedUser } from './fileTransfer.js';
import { setChatTarget } from './chat.js';

// ── State ──────────────────────────────────────
let socket = null;

/** @type {Array<{username: string}>} */
let onlineUsers = [];

/** Currently highlighted user */
let selectedUser = null;

// ── Colour Palette for Avatars ─────────────────
const AVATAR_GRADIENTS = [
  'linear-gradient(135deg, #667eea, #764ba2)',
  'linear-gradient(135deg, #f093fb, #f5576c)',
  'linear-gradient(135deg, #4facfe, #00f2fe)',
  'linear-gradient(135deg, #43e97b, #38f9d7)',
  'linear-gradient(135deg, #fa709a, #fee140)',
  'linear-gradient(135deg, #a18cd1, #fbc2eb)',
  'linear-gradient(135deg, #fccb90, #d57eeb)',
  'linear-gradient(135deg, #e0c3fc, #8ec5fc)',
  'linear-gradient(135deg, #f5576c, #ff6f91)',
  'linear-gradient(135deg, #00d4ff, #7c3aed)',
];

// ── Public API ─────────────────────────────────

/**
 * Initialise socket listeners and request initial data.
 */
export function initDashboard(sock) {
  socket = sock;

  socket.on('users:update', updateUsersList);
  socket.on('stats:update', updateStats);

  // Request initial stats
  socket.emit('stats:request');
}

/**
 * Add a line to the activity feed (capped at 50).
 *
 * @param {string} icon   Emoji icon
 * @param {string} text   Description text
 * @param {number|string} timestamp
 */
export function addActivityItem(icon, text, timestamp) {
  const feed = document.getElementById('activity-feed');
  if (!feed) return;

  // Remove empty state
  const empty = document.getElementById('activity-empty');
  if (empty) empty.remove();

  const el = document.createElement('div');
  el.className = 'activity-item';
  el.innerHTML = `
    <span class="activity-icon">${icon}</span>
    <div class="activity-text">
      <span>${escapeHtml(text)}</span>
      <span class="activity-time">${formatTime(timestamp)}</span>
    </div>
  `;

  // Newest first
  feed.prepend(el);

  // Cap at 50 items
  while (feed.children.length > 50) {
    feed.removeChild(feed.lastChild);
  }
}

/**
 * Programmatic user selection (e.g. from outside).
 */
export function selectUser(username) {
  handleSelectUser(username);
}

// ── Internal Handlers ──────────────────────────

/**
 * Receive the updated users list from the server
 * and re-render the sidebar.
 */
function updateUsersList(users) {
  const me = getUsername();
  onlineUsers = (users || []).filter(u => {
    const name = typeof u === 'string' ? u : u.username;
    return name !== me;
  });

  // Update counters
  const countBadge = document.getElementById('online-count');
  const statOnline = document.getElementById('stat-online');
  if (countBadge) countBadge.textContent = onlineUsers.length;
  if (statOnline) statOnline.textContent = onlineUsers.length;

  // If the selected user went offline, deselect
  if (selectedUser) {
    const stillOnline = onlineUsers.some(u => {
      const name = typeof u === 'string' ? u : u.username;
      return name === selectedUser;
    });
    if (!stillOnline) {
      selectedUser = null;
      setSelectedUser(null);
      setChatTarget(null);
    }
  }

  renderUsers();
}

/**
 * Render the online-users sidebar list.
 */
function renderUsers() {
  const list = document.getElementById('users-list');
  if (!list) return;
  list.innerHTML = '';

  if (onlineUsers.length === 0) {
    list.innerHTML = '<div class="empty-state"><span>No other devices online</span></div>';
    return;
  }

  for (const user of onlineUsers) {
    const username = typeof user === 'string' ? user : user.username;
    const initial = username.charAt(0).toUpperCase();
    const gradient = getUserGradient(username);
    const isSelected = username === selectedUser;

    const el = document.createElement('div');
    el.className = `user-item${isSelected ? ' selected' : ''}`;
    el.dataset.username = username;
    el.innerHTML = `
      <div class="user-avatar" style="background: ${gradient}">${initial}</div>
      <div class="user-info">
        <span class="user-name">${escapeHtml(username)}</span>
        <span class="user-status"><span class="user-status-dot"></span> Online</span>
      </div>
    `;

    el.addEventListener('click', () => handleSelectUser(username));
    list.appendChild(el);
  }
}

/**
 * Select a user for file transfer + chat.
 */
function handleSelectUser(username) {
  selectedUser = username;

  // Update UI highlights
  document.querySelectorAll('.user-item').forEach(el => {
    el.classList.toggle('selected', el.dataset.username === username);
  });

  // Propagate to other modules
  setSelectedUser(username);
  setChatTarget(username);
}

/**
 * Update the stats bar with server-provided data.
 */
function updateStats({ totalTransfers, totalBytes } = {}) {
  const transfers = document.getElementById('stat-transfers');
  const data = document.getElementById('stat-data');
  if (transfers && totalTransfers !== undefined) {
    transfers.textContent = totalTransfers;
  }
  if (data && totalBytes !== undefined) {
    data.textContent = formatFileSize(totalBytes);
  }
}

// ── Helpers ────────────────────────────────────

/**
 * Deterministic gradient from a username string.
 * Hashes the characters to pick from the palette.
 */
function getUserGradient(username) {
  let hash = 0;
  for (let i = 0; i < username.length; i++) {
    hash = username.charCodeAt(i) + ((hash << 5) - hash);
    hash = hash & hash; // Convert to 32-bit int
  }
  const index = Math.abs(hash) % AVATAR_GRADIENTS.length;
  return AVATAR_GRADIENTS[index];
}
