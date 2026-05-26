/* =============================================
   NextDrop — Dashboard & Online Users (dashboard.js)
   =============================================
   Online-users sidebar, stats, activity feed,
   user selection.
   ============================================= */

import { formatFileSize, formatTime, escapeHtml } from './app.js';
import { getUsername } from './auth.js';
import { setSelectedUser } from './fileTransfer.js';
import { setChatTarget } from './chat.js';

// ── State ──────────────────────────────────────
let socket = null;
let onlineUsers = [];
let selectedUser = null;

// ── Refined avatar palette — restrained, cohesive with the new theme ───────
const AVATAR_GRADIENTS = [
  'linear-gradient(135deg, #8b7355, #d4af7f)', // bronze → champagne
  'linear-gradient(135deg, #1e3a5f, #4a6fa5)', // navy → steel
  'linear-gradient(135deg, #4a3f5f, #8e7cc3)', // plum → lavender
  'linear-gradient(135deg, #2d5f5d, #6dab9a)', // teal → sage
  'linear-gradient(135deg, #6b4226, #c69963)', // walnut → caramel
  'linear-gradient(135deg, #3a3a4e, #7d7e96)', // graphite → silver
  'linear-gradient(135deg, #5a3a52, #b07a9e)', // mauve → rose
  'linear-gradient(135deg, #2c3e50, #95a5b8)', // midnight → mist
  'linear-gradient(135deg, #4f4536, #b8a274)', // bronze → gold
  'linear-gradient(135deg, #1a3a4f, #5d8aa8)', // ocean → ice
];

// ── Public API ─────────────────────────────────

export function initDashboard(sock) {
  socket = sock;
  socket.on('users:update', updateUsersList);
  socket.on('stats:update', updateStats);
  socket.emit('stats:request');
}

/**
 * Add an item to the activity feed.
 *
 * Two call shapes are supported (back-compat with older callers):
 *   addActivityItem(kind, primaryText, secondaryText, timestamp)
 *   addActivityItem(legacyIcon, text, timestamp)
 */
export function addActivityItem(...args) {
  let kind = 'event';
  let primary = '';
  let secondary = '';
  let timestamp = Date.now();

  if (args.length >= 4) {
    [kind, primary, secondary, timestamp] = args;
  } else if (args.length === 3) {
    // legacy: (icon, text, timestamp)
    [, primary, timestamp] = args;
    kind = 'event';
  } else {
    primary = args[0] || '';
  }

  const feed = document.getElementById('activity-feed');
  if (!feed) return;

  const empty = document.getElementById('activity-empty');
  if (empty) empty.remove();

  const glyph = kind === 'sent' ? '↑' : kind === 'received' ? '↓' : '·';
  const el = document.createElement('div');
  el.className = `activity-item activity-${kind}`;
  el.innerHTML = `
    <span class="activity-glyph" aria-hidden="true">${glyph}</span>
    <div class="activity-text">
      <span class="activity-primary"></span>
      <span class="activity-meta">
        <span class="activity-secondary"></span>
        <span class="activity-time"></span>
      </span>
    </div>
  `;
  el.querySelector('.activity-primary').textContent = primary;
  el.querySelector('.activity-secondary').textContent = secondary;
  el.querySelector('.activity-time').textContent = formatTime(timestamp);

  feed.prepend(el);

  while (feed.children.length > 50) feed.removeChild(feed.lastChild);
}

export function selectUser(username) {
  handleSelectUser(username);
}

// ── Internal Handlers ──────────────────────────

function updateUsersList(users) {
  const me = getUsername();
  onlineUsers = (users || []).filter((u) => {
    const name = typeof u === 'string' ? u : u.username;
    return name !== me;
  });

  const countBadge = document.getElementById('online-count');
  const statOnline = document.getElementById('stat-online');
  if (countBadge) countBadge.textContent = String(onlineUsers.length);
  if (statOnline) statOnline.textContent = String(onlineUsers.length);

  if (selectedUser) {
    const stillOnline = onlineUsers.some((u) => {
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
      <div class="user-avatar" style="background: ${gradient}"></div>
      <div class="user-info">
        <span class="user-name"></span>
        <span class="user-status"><span class="user-status-dot"></span>Online</span>
      </div>
    `;
    el.querySelector('.user-avatar').textContent = initial;
    el.querySelector('.user-name').textContent = username;

    el.addEventListener('click', () => handleSelectUser(username));
    list.appendChild(el);
  }
}

function handleSelectUser(username) {
  selectedUser = username;
  document.querySelectorAll('.user-item').forEach((el) => {
    el.classList.toggle('selected', el.dataset.username === username);
  });
  setSelectedUser(username);
  setChatTarget(username);
}

function updateStats({ totalTransfers, totalBytes } = {}) {
  const transfers = document.getElementById('stat-transfers');
  const data = document.getElementById('stat-data');
  if (transfers && totalTransfers !== undefined) {
    transfers.textContent = String(totalTransfers);
  }
  if (data && totalBytes !== undefined) {
    data.textContent = formatFileSize(totalBytes);
  }
}

// ── Helpers ────────────────────────────────────

function getUserGradient(username) {
  let hash = 0;
  for (let i = 0; i < username.length; i++) {
    hash = username.charCodeAt(i) + ((hash << 5) - hash);
    hash = hash & hash;
  }
  const index = Math.abs(hash) % AVATAR_GRADIENTS.length;
  return AVATAR_GRADIENTS[index];
}
